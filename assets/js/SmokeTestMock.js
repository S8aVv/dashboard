// Simulated earphone for the smoke test panel: index.html?smokeMock=1, dual.html?smokeMock=1
//
// Stands in for the BLE transport only (write control / status notifications / data
// notifications); everything above it is the code that also runs with a real earphone.
//
// Extra URL parameters for the failure paths:
//   smokeDrop=N     lose the Nth data packet of the session (gap, then resume)
//   smokeMtu=N      ATT MTU: notifications are cut to N - 3 bytes (default 247, e.g. 23 or 100)
//   smokeCrc=bad    FILE_INFO carries a wrong CRC32
//   smokeWeak=1     the tone is recorded 10 times weaker than normal
//   smokeSilent=1   the recording contains no tone
//   smokeStall=N    the device goes quiet after the Nth data packet, until the next READ
//   smokeError=N    START_LOOPBACK fails with error code N (e.g. 2 = no SD card)
//   smokeOpenMs=N   time the device needs for the CRC after OPEN (default 30)
//   smokeLinkDrop=N the link drops after the Nth data packet and comes back 3 seconds later
//   smokeRate=N     link speed in kB/s (default 40; e.g. 3 for a slow link)
//
// On dual.html a switch applies to both earphones; with A or B at its end only to that one, e.g.
// smokeSilentB=1 or smokeLinkDropA=200. smokeOffA=1 / smokeOffB=1 leaves one unconnected.

const SmokeTestMock = (function () {
    'use strict';

    // SmokeTest.js is loaded after this file, so look it up when it is needed.
    const lib = () => typeof SmokeTest !== 'undefined' ? SmokeTest : require('./SmokeTest.js');
    const TICK_MS = 15;

    // The firmware goes on recording for a few blocks after the tone.
    const DRAIN_SAMPLES = 6 * 3072;

    function buildWav(p, withTone, extraSamples) {
        const toneEnd = Math.round((p.silenceMs + p.toneMs) * p.sampleRate / 1000);
        const frames = toneEnd + (extraSamples || 0);
        const bytes = new Uint8Array(44 + frames * 2);
        const v = new DataView(bytes.buffer);
        const text = (o, s) => { for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i); };
        text(0, 'RIFF'); v.setUint32(4, 36 + frames * 2, true); text(8, 'WAVE');
        text(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, p.sampleRate, true); v.setUint32(28, p.sampleRate * 2, true);
        v.setUint16(32, 2, true); v.setUint16(34, 16, true);
        text(36, 'data'); v.setUint32(40, frames * 2, true);
        const toneStart = (p.silenceMs + 30) * p.sampleRate / 1000; // playback latency
        // level per % measured on a real earphone; from about 10 % at 50 kHz it clips below
        const amplitude = withTone ? (p.level || 1) * p.amplitude * (p.sampleRate === 100000 ? 445 : 3380) : 0;
        let seed = 1;
        for (let i = 0; i < frames; i++) {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            let s = 25 + 40 * (seed / 2147483648 - 0.5);                // offset and noise
            s += 3000 * Math.exp(-i / (0.02 * p.sampleRate));           // microphone start-up
            if (i >= toneStart && i < toneEnd) s += amplitude * Math.sin(2 * Math.PI * p.toneHz * (i - toneStart) / p.sampleRate);
            v.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(s))), true);
        }
        return bytes;
    }

    class Device {
        constructor(options) {
            this.o = Object.assign({ drop: 0, linkDrop: 0, reconnectMs: 3000, mtu: 247, badCrc: false, silent: false, weak: false, stall: 0, error: 0, rate: 40, openMs: 30, timeScale: 1 }, options);
            this.onStatus = () => { };
            this.onData = () => { };
            this.onDisconnected = () => { };
            this.onReconnected = () => { };
            this.connected = true;
            this.smokeFile = null;  // /smoke_test.wav
            this.open = null;
            this.timers = [];       // running loopback test
            this.crcTimer = null;   // OPEN is computing the CRC
            this.reader = null;     // running READ
            this.packets = 0;       // data packets sent since the page was loaded
        }

        isConnected() { return this.connected; }

        describe() { return JSON.stringify(this.o); }

        async write(command) {
            const bytes = Uint8Array.from(command);
            await new Promise((r) => setTimeout(r, 10));
            if (!this.connected) throw new Error('GATT Server is disconnected');
            this._handle(bytes);
        }

        _status(size, type, fill) {
            const b = new Uint8Array(size);
            b[0] = type;
            fill(new DataView(b.buffer), b);
            setTimeout(() => { if (this.connected) this.onStatus(b.slice(0, 20)); }, 5);
        }

        _error(opcode, code) { this._status(3, lib().MSG.ERROR, (v, b) => { b[1] = opcode; b[2] = code; }); }
        _state(state, code) { this._status(3, lib().MSG.STATE, (v, b) => { b[1] = state; b[2] = code || 0; }); }

        _handle(cmd) {
            const { OP, ERR, STATE } = lib();
            const v = new DataView(cmd.buffer);
            const busy = this.timers.length > 0 || this.reader || this.crcTimer;
            switch (cmd[0]) {
                case OP.START_LOOPBACK:
                    if (cmd.length < 13) return this._error(cmd[0], ERR.BAD_PARAM);
                    return this._loopback(v);
                case OP.ABORT:
                    if (this.timers.length) {
                        this.timers.forEach(clearTimeout);
                        this.timers = [];
                        this._state(STATE.IDLE);
                    }
                    return this._cancelTransfer();
                case OP.OPEN: {
                    if (busy) return this._error(cmd[0], ERR.BUSY);
                    const index = v.getUint16(1, true);
                    const data = index === lib().SMOKE_FILE_INDEX ? this.smokeFile : null;
                    if (!data) return this._error(cmd[0], ERR.NOT_FOUND);
                    this.open = data;
                    const crc = lib().crc32(data) ^ (this.o.badCrc ? 1 : 0);
                    this.crcTimer = setTimeout(() => {
                        this.crcTimer = null;
                        this._status(11, lib().MSG.FILE_INFO, (d) => {
                            d.setUint16(1, index, true);
                            d.setUint32(3, data.length, true);
                            d.setUint32(7, crc >>> 0, true);
                        });
                    }, this.o.openMs);
                    return;
                }
                case OP.READ:
                    if (busy) return this._error(cmd[0], ERR.BUSY);
                    if (!this.open) return this._error(cmd[0], ERR.NOT_OPEN);
                    if (v.getUint32(1, true) > this.open.length) return this._error(cmd[0], ERR.BAD_PARAM);
                    return this._read(v.getUint32(1, true), v.getUint32(5, true), cmd[9] || 240);
                case OP.CLOSE:
                    this._cancelTransfer();
                    this.open = null;
            }
        }

        _cancelTransfer() {
            const { OP, ERR } = lib();
            if (this.reader) this._endRead(1);
            if (this.crcTimer) {
                clearTimeout(this.crcTimer);
                this.crcTimer = null;
                this.open = null;
                this._error(OP.OPEN, ERR.NOT_OPEN);
            }
        }

        _loopback(v) {
            const { OP, ERR, STATE, DEFAULTS, LIMITS, maxToneHz, defaultAmplitude } = lib();
            const p = {
                sampleRate: v.getUint32(1, true) || DEFAULTS.sampleRate,
                toneHz: v.getUint16(5, true) || DEFAULTS.toneHz,
                silenceMs: v.getUint16(7, true) || DEFAULTS.silenceMs,
                toneMs: v.getUint16(9, true) || DEFAULTS.toneMs,
                gain: v.getUint8(11) || DEFAULTS.gain,
                amplitude: v.getUint8(12) || defaultAmplitude(v.getUint32(1, true)),
                level: this.o.weak ? 0.1 : 1
            };
            if (p.silenceMs < LIMITS.minSilenceMs || p.toneMs < LIMITS.minToneMs || p.gain > 80 || p.amplitude > 100 ||
                p.toneHz < LIMITS.minToneHz || p.toneHz > maxToneHz(p.sampleRate)) {
                return this._error(OP.START_LOOPBACK, ERR.BAD_PARAM);
            }
            if (this.timers.length) return this._error(OP.START_LOOPBACK, ERR.BUSY);
            this._cancelTransfer();
            this.open = null;
            const at = (ms, fn) => this.timers.push(setTimeout(fn, ms * this.o.timeScale));
            this._state(STATE.SILENCE);
            if (this.o.error) return this._state(STATE.FAILED, this.o.error);
            at(p.silenceMs, () => this._state(STATE.TONE));
            at(p.silenceMs + p.toneMs, () => this._state(STATE.CHECKING));
            at(p.silenceMs + p.toneMs + 500, () => {
                this.timers = [];
                this.smokeFile = buildWav(p, !this.o.silent, DRAIN_SAMPLES);
                this._state(STATE.DONE);
                this._result(p);
            });
        }

        _result(p) {
            const wav = lib().parseWav(this.smokeFile);
            const a = lib().analyzeRecording(wav.samples, wav.sampleRate, p);
            const u16 = (x) => Math.min(65535, Math.round(x));
            this._status(20, lib().MSG.RESULT, (d) => {
                d.setUint8(1, 7 | (a.toneDetected ? 8 : 0));
                d.setUint32(2, p.sampleRate, true);
                d.setUint32(6, wav.dataBytes, true);
                [a.rmsSilence, a.rmsTone, a.ampSilence, a.ampTone, a.peak].forEach((x, i) => d.setUint16(10 + 2 * i, u16(x), true));
            });
        }

        _read(offset, length, payload) {
            const data = this.open;
            const end = length ? Math.min(data.length, offset + length) : data.length;
            const r = this.reader = { offset: offset, quiet: false };
            const startedAt = Date.now();
            r.timer = setInterval(() => {
                // send what the link would have carried by now (timers are not exact)
                const target = offset + (Date.now() - startedAt) * this.o.rate;
                while (this.reader === r && !r.quiet && r.offset < end && r.offset < target) {
                    const part = data.subarray(r.offset, Math.min(end, r.offset + payload));
                    const packet = new Uint8Array(4 + part.length);
                    new DataView(packet.buffer).setUint32(0, r.offset, true);
                    packet.set(part, 4);
                    r.offset += part.length;
                    this.packets++;
                    if (this.packets === this.o.stall) r.quiet = true;
                    if (this.packets !== this.o.drop) this.onData(packet.slice(0, this.o.mtu - 3));
                    if (this.packets === this.o.linkDrop) this._dropLink();
                }
                if (this.reader === r && r.offset >= end) this._endRead(0);
            }, TICK_MS);
        }

        // Like the firmware: stop the transfer and close the file.
        _dropLink() {
            this.connected = false;
            clearInterval(this.reader.timer);
            this.reader = null;
            this.open = null;
            this.onDisconnected();
            setTimeout(() => {
                this.connected = true;
                this.onReconnected();
            }, this.o.reconnectMs);
        }

        _endRead(reason) {
            const r = this.reader;
            clearInterval(r.timer);
            this.reader = null;
            this._status(6, lib().MSG.READ_DONE, (d) => { d.setUint32(1, r.offset, true); d.setUint8(5, reason); });
        }
    }

    // side: 'A' or 'B' on dual.html
    function fromUrl(params, side) {
        const get = (key) => side && params.get(key + side) !== null ? params.get(key + side) : params.get(key);
        const n = (key, fallback) => Number(get(key)) || fallback;
        return new Device({
            drop: n('smokeDrop', 0), linkDrop: n('smokeLinkDrop', 0), mtu: Math.max(23, n('smokeMtu', 247)), badCrc: get('smokeCrc') === 'bad',
            silent: get('smokeSilent') === '1', weak: get('smokeWeak') === '1', stall: n('smokeStall', 0), error: n('smokeError', 0),
            openMs: n('smokeOpenMs', 30), rate: n('smokeRate', 40)
        });
    }

    return { Device, fromUrl, buildWav };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SmokeTestMock;
