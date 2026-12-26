// Simulated earphone for the smoke test panel: index.html?smokeMock=1, dual.html?smokeMock=1
//
// Stands in for the BLE transport only (write control / status notifications / data
// notifications); everything above it is the code that also runs with a real earphone.
//
// Extra URL parameters for the failure paths:
//   smokeDrop=N     lose the Nth data packet of the session (gap, then resume)
//   smokeMtu=N      ATT MTU: notifications are cut to N - 3 bytes (default 247, e.g. 23 or 100)
//   smokeCrc=bad    FILE_INFO carries a wrong CRC32
//   smokeWeak=1     the signal is recorded 10 times weaker than normal: the chirp is then below
//                   the detection limit and the test fails, the tone passes with a warning
//   smokeSilent=1   the recording contains no signal
//   smokeNoisy=1    low-frequency noise during the silent part: the chirp is recorded but the test fails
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

    // The recording goes on for some blocks after the playback. With 4 of them in the file the size is
    // about that of a real one (430 kB at 50 kHz).
    const DRAIN_SAMPLES = 4 * 3072;

    // Level per % of amplitude, measured on a real earphone in open air. Tone: from about 10 % at
    // 50 kHz it clips below. Chirp: at 33 Hz, see response().
    function levelPerPercent(p) {
        const at100k = p.sampleRate === 100000;
        return lib().isChirp(p) ? (at100k ? 0.06 : 0.83) : (at100k ? 445 : 3380);
    }

    // The speaker gets louder with the frequency. Measured: about 15, 41 and 80 in the three
    // sections of the chirp, here at their middle frequencies.
    function response(hz) {
        const slope = hz < 33 ? Math.log(41 / 15) / Math.log(33 / 24) : Math.log(80 / 41) / Math.log(44 / 33);
        return Math.pow(hz / 33, slope);
    }

    function chirpHz(t, T) {
        const s = lib().CHIRP.sections.find((x) => t <= x.b * T) || lib().CHIRP.sections[2];
        return s.f0 + (s.f1 - s.f0) * (t / T - s.a) / (s.b - s.a);
    }

    // Noise in the band of the chirp: 1 to 4 in the analysis at 50 kHz, about 1 at 100 kHz.
    const NOISE_HZ = [22.3, 25.7, 29.1, 31.9, 34.6, 37.2, 41.5, 46.8];
    function bandNoise(t, p) {
        let s = 0;
        NOISE_HZ.forEach((f, k) => { s += Math.sin(2 * Math.PI * f * t + k * k); });
        return s * (p.sampleRate === 100000 ? 0.4 : 1.3);
    }

    // The chirp t seconds after its start, amplitude 1.
    function chirpSample(t, T) {
        const fade = lib().CHIRP.fadeMs / 1000, d = Math.min(t, T - t);
        if (d < 0) return 0;
        return (d < fade ? 0.5 - 0.5 * Math.cos(Math.PI * d / fade) : 1) * Math.sin(2 * Math.PI * lib().chirpPhase(t, T));
    }

    // p.latencyMs: playback latency, 30 if it is not given. p.flat: record the chirp with this
    // amplitude at all frequencies, and without noise in its band.
    function buildWav(p, withTone, extraSamples) {
        const chirp = lib().isChirp(p);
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
        const toneStart = (p.silenceMs + (p.latencyMs === undefined ? 30 : p.latencyMs)) * p.sampleRate / 1000;
        const amplitude = withTone ? (p.level || 1) * p.amplitude * levelPerPercent(p) : 0;
        let seed = 1;
        for (let i = 0; i < frames; i++) {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            let s = 25 + 40 * (seed / 2147483648 - 0.5);                // offset and noise
            s += 1000 * Math.exp(-i / (0.08 * p.sampleRate));           // microphone start-up
            const t = i / p.sampleRate, tSignal = (i - toneStart) / p.sampleRate, T = p.toneMs / 1000;
            if (!p.flat) s += bandNoise(t, p);
            if (p.noisy && t < p.silenceMs / 1000) s += 30 * Math.sin(2 * Math.PI * 33 * t);
            if (chirp && i >= toneStart) s += (p.flat || amplitude * response(chirpHz(tSignal, T))) * chirpSample(tSignal, T);
            if (!chirp && i >= toneStart && i < toneEnd) s += amplitude * Math.sin(2 * Math.PI * p.toneHz * (i - toneStart) / p.sampleRate);
            v.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(s))), true);
        }
        return bytes;
    }

    class Device {
        constructor(options) {
            this.o = Object.assign({ drop: 0, linkDrop: 0, reconnectMs: 3000, mtu: 247, badCrc: false, silent: false, weak: false, noisy: false, stall: 0, error: 0, rate: 40, openMs: 30, timeScale: 1 }, options);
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
            const { OP, ERR, STATE, DEFAULTS, TONE_DEFAULTS, LIMITS, CHIRP, maxToneHz, defaultAmplitude } = lib();
            const toneHz = v.getUint16(5, true); // 0: chirp
            const p = {
                sampleRate: v.getUint32(1, true) || DEFAULTS.sampleRate,
                toneHz: toneHz,
                silenceMs: v.getUint16(7, true) || (toneHz ? TONE_DEFAULTS : DEFAULTS).silenceMs,
                toneMs: v.getUint16(9, true) || (toneHz ? TONE_DEFAULTS : DEFAULTS).toneMs,
                gain: v.getUint8(11) || DEFAULTS.gain,
                amplitude: v.getUint8(12) || defaultAmplitude(v.getUint32(1, true), toneHz),
                level: this.o.weak ? 0.1 : 1,
                noisy: this.o.noisy
            };
            if (p.silenceMs < (toneHz ? LIMITS.minSilenceMs : LIMITS.minChirpSilenceMs) || p.toneMs < (toneHz ? LIMITS.minToneMs : LIMITS.minChirpMs) || p.gain > 80 || p.amplitude > 100 ||
                (toneHz && (toneHz < LIMITS.minToneHz || toneHz > maxToneHz(p.sampleRate)))) {
                return this._error(OP.START_LOOPBACK, ERR.BAD_PARAM);
            }
            if (this.timers.length) return this._error(OP.START_LOOPBACK, ERR.BUSY);
            this._cancelTransfer();
            this.open = null;
            const at = (ms, fn) => this.timers.push(setTimeout(fn, ms * this.o.timeScale));
            this._state(STATE.SILENCE);
            if (this.o.error) return this._state(STATE.FAILED, this.o.error);
            const tailMs = toneHz ? 0 : CHIRP.tailMs;
            const playEnd = p.silenceMs + p.toneMs + tailMs;
            // the chirp starts after a block of zeros, so its playback begins that much earlier
            const leadMs = toneHz ? 0 : CHIRP.leadSamples * 1000 / (p.sampleRate === 100000 ? 100000 : 50000);
            at(p.silenceMs - leadMs, () => this._state(STATE.TONE));
            at(playEnd, () => this._state(STATE.CHECKING));
            at(playEnd + 500, () => {
                this.timers = [];
                this.smokeFile = buildWav(p, !this.o.silent, Math.round(tailMs * p.sampleRate / 1000) + DRAIN_SAMPLES);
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
            silent: get('smokeSilent') === '1', weak: get('smokeWeak') === '1', noisy: get('smokeNoisy') === '1', stall: n('smokeStall', 0), error: n('smokeError', 0),
            openMs: n('smokeOpenMs', 30), rate: n('smokeRate', 40)
        });
    }

    return { Device, fromUrl, buildWav };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SmokeTestMock;
