// Smoke test (pre-exam self check): protocol and analysis.
//
// Checks on a connected earphone: speaker + microphone, SD card write. After that the
// user can download the test recording over BLE and check it on the computer. Full recordings
// are not transferred over BLE; tools/earable_dump.py in the firmware repo copies them over USB.
// The BLE protocol is defined in the firmware repo: open-earable/docs/smoke-test-protocol.md
//
// This file has no DOM code (tested with node):
//   1. pure functions: encoding / decoding, CRC32, WAV parsing, chirp and tone analysis
//   2. SmokeTestClient: runs the protocol over a transport (real BLE or the mock)
//   3. SerialQueue: one test or download at a time, also with two earphones
// SmokeTestPanel.js shows one earphone; SmokeTestSingle.js and SmokeTestDual.js connect it to
// index.html and dual.html.

const SmokeTest = (function () {
    'use strict';

    // ---------------------------------------------------------------- constants

    const OP = { START_LOOPBACK: 0x01, ABORT: 0x02, OPEN: 0x11, READ: 0x12, CLOSE: 0x13 };
    const MSG = { STATE: 0x01, RESULT: 0x02, FILE_INFO: 0x11, READ_DONE: 0x12, ERROR: 0x7F };
    const STATE = { IDLE: 0, SILENCE: 1, TONE: 2, CHECKING: 3, DONE: 4, FAILED: 5 };
    const FLAG = { HEADER: 1, SIZE: 2, NONZERO: 4, TONE: 8 };
    const ERR = { BUSY: 1, SD: 2, NOT_FOUND: 3, RECORDER: 4, PLAYER: 5, BAD_PARAM: 6, NOT_OPEN: 7, FILE_CHECK: 8 };
    const SMOKE_FILE_INDEX = 0xFFFF; // /smoke_test.wav, the only file that can be opened

    const ERROR_TEXT = {
        1: '设备忙(正在录音、播放或传输)',
        2: '没有 SD 卡,或 SD 卡出错',
        3: 'SD 卡上没有自检录音,请先点“运行全部”',
        4: '录音启动失败',
        5: '播放启动失败',
        6: '参数不正确',
        7: '没有打开的文件',
        8: '文件检查失败,无法读回'
    };

    // toneHz 0 is the chirp (20 to 50 Hz), any other value a pure tone. toneMs: duration of either.
    const DEFAULTS = { sampleRate: 50000, toneHz: 0, silenceMs: 1000, toneMs: 3000, gain: 40, amplitude: 50 };
    // What changes when the user selects the pure tone. The firmware has no default frequency.
    const TONE_DEFAULTS = { toneHz: 1000, silenceMs: 500, toneMs: 1500, amplitude: 5 };

    const isChirp = (p) => !p.toneHz;

    // Firmware default amplitude (%). At 100 kHz the equalizer is off and the speaker is driven
    // more weakly, so a tone takes a higher value to reach a similar level.
    function defaultAmplitude(sampleRate, toneHz) {
        if (!toneHz) return DEFAULTS.amplitude;
        return sampleRate === 100000 ? 20 : TONE_DEFAULTS.amplitude;
    }

    // Pass / fail limits. The firmware decides "signal detected" itself (flag bit 3, same
    // ratios and minimums); the first four are only used for the cross-check in the browser.
    const LIMITS = {
        toneRatio: 10,          // tone amplitude / silent amplitude
        toneMinAmplitude: 30,   // int16 units
        chirpRatio: 2,          // the same for the chirp, which is far weaker: about 40 in open air
        chirpMinAmplitude: 15,
        // Warnings only, they never fail a check:
        clipLevel: 32767,       // peak at this, or tone amplitude above it: clipping
        weakAmplitude: 3000,    // 1 kHz tone amplitude below this at default settings: weak signal
                                // (one device measured: about 16700 at 50 kHz, 8900 at 100 kHz)
        noisyAmplitude: 20,     // chirp not detected and the silent part at least this: noise in the room
        silenceSkipMs: 150,     // microphone start-up transient, not measured
        toneSkipMs: 250,        // playback latency, not measured (tone)
        chirpSilenceSkipMs: 250,// the microphone needs longer to settle at 30 Hz
        chirpSilenceMaxMs: 2000,// only the end of a long silent part is used for the amplitude
        chirpGuardMs: 50,       // left out at both ends of every section of the chirp
        // START_LOOPBACK values the firmware accepts (SmokeTest_Service.cpp), else ERROR 6
        minSilenceMs: 300,
        minToneMs: 400,
        minChirpSilenceMs: 500,
        minChirpMs: 1500,
        minToneHz: 100
    };

    // Highest tone the firmware accepts: 45 % of the lower of recording and playback rate.
    function maxToneHz(sampleRate) {
        const playRate = sampleRate === 100000 ? 100000 : 50000;
        return Math.floor(Math.min(sampleRate, playRate) * 45 / 100);
    }

    // The chirp: frequency f0 to f1 (Hz) from time a to time b (fractions of its duration).
    const CHIRP = {
        sections: [
            { a: 0, b: 1 / 6, f0: 20, f1: 28 },
            { a: 1 / 6, b: 5 / 6, f0: 28, f1: 38 }, // this one decides pass or fail
            { a: 5 / 6, b: 1, f0: 38, f1: 50 }
        ],
        leadSamples: 2048,      // one block of zeros is played first; the chirp still starts after the silence
        fadeMs: 20,
        tailMs: 50,             // zeros played after the chirp
        segmentMs: 200,         // approximate length of an analysis segment ...
        maxSegments: 10,        // ... longer in a window with more than this many
        silentHz: 33            // reference frequency in the silent part
    };

    const TIMING = {
        payload: 0,             // payload size asked for in the first READ, 0 = firmware default
        replyMs: 5000,          // answer to a short command
        loopbackMarginMs: 15000,// on top of the recording and the time to read it back
        openBaseMs: 15000,      // OPEN makes the device read the whole file for the CRC
        cardBytesPerMs: 100,    // slowest reading of the card to allow for (after a test, and for OPEN)
        linkBytesPerMs: 6.6,    // the firmware's default transfer speed is at most this
        stallMs: 10000,         // no usable data at all for this long: resume (every packet restarts it)
        playbackMarginMs: 1500, // the tone has ended this long after silence + tone, also without a link
        abortMs: 3000,          // wait for READ_DONE / idle after ABORT
        maxFailures: 5,         // resumes in a row without real progress
        progressBytes: 4096     // this much new data counts as real progress
    };

    // About the largest size of the recording made with these settings. The firmware goes on
    // recording for 6 blocks of 3072 samples after the playback; not all of them get into the file.
    function expectedFileBytes(p) {
        const ms = p.silenceMs + p.toneMs + (isChirp(p) ? CHIRP.tailMs : 0);
        return 44 + 2 * (Math.ceil(ms * p.sampleRate / 1000) + 6 * 3072);
    }

    // How long to wait for LOOPBACK_RESULT: the recording in real time, reading it back, a margin.
    function loopbackTimeoutMs(p, timing) {
        const t = timing || TIMING;
        return Math.ceil(p.silenceMs + p.toneMs + expectedFileBytes(p) / t.cardBytesPerMs + t.loopbackMarginMs);
    }

    // How long to wait for FILE_INFO. Without a known size: a default recording at 100 kHz.
    function openTimeoutMs(fileBytes, timing) {
        const t = timing || TIMING;
        const size = fileBytes || expectedFileBytes(Object.assign({}, DEFAULTS, { sampleRate: 100000 }));
        return Math.ceil(t.openBaseMs + size / t.cardBytesPerMs);
    }

    // ---------------------------------------------------------------- encoding

    function encodeStartLoopback(p) {
        const b = new Uint8Array(13);
        const v = new DataView(b.buffer);
        v.setUint8(0, OP.START_LOOPBACK);
        v.setUint32(1, p.sampleRate, true);
        v.setUint16(5, p.toneHz, true);
        v.setUint16(7, p.silenceMs, true);
        v.setUint16(9, p.toneMs, true);
        v.setUint8(11, p.gain);
        v.setUint8(12, p.amplitude);
        return b;
    }

    function encodeOpen(index) {
        const b = new Uint8Array(3);
        b[0] = OP.OPEN;
        new DataView(b.buffer).setUint16(1, index, true);
        return b;
    }

    function encodeRead(offset, length, payload) {
        const b = new Uint8Array(10);
        const v = new DataView(b.buffer);
        v.setUint8(0, OP.READ);
        v.setUint32(1, offset, true);
        v.setUint32(5, length, true);
        v.setUint8(9, payload);
        return b;
    }

    const encodeAbort = () => new Uint8Array([OP.ABORT]);
    const encodeClose = () => new Uint8Array([OP.CLOSE]);

    // ---------------------------------------------------------------- decoding

    // Returns null for a message that is unknown or too short.
    function decodeStatus(bytes) {
        if (!bytes || bytes.length < 1) return null;
        const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const n = bytes.length;
        switch (bytes[0]) {
            case MSG.STATE:
                if (n < 3) return null;
                return { type: 'state', state: bytes[1], error: bytes[2] };
            case MSG.RESULT:
                if (n < 20) return null;
                return {
                    type: 'result',
                    flags: bytes[1],
                    sampleRate: v.getUint32(2, true),
                    dataBytes: v.getUint32(6, true),
                    rmsSilence: v.getUint16(10, true),
                    rmsTone: v.getUint16(12, true),
                    ampSilence: v.getUint16(14, true),
                    ampTone: v.getUint16(16, true),
                    peak: v.getUint16(18, true)
                };
            case MSG.FILE_INFO:
                if (n < 11) return null;
                return { type: 'fileInfo', index: v.getUint16(1, true), size: v.getUint32(3, true), crc32: v.getUint32(7, true) };
            case MSG.READ_DONE:
                if (n < 6) return null;
                return { type: 'readDone', nextOffset: v.getUint32(1, true), reason: bytes[5] };
            case MSG.ERROR:
                if (n < 3) return null;
                return { type: 'error', opcode: bytes[1], code: bytes[2] };
        }
        return null;
    }

    function decodeData(bytes) {
        if (!bytes || bytes.length < 4) return null;
        const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return { offset: v.getUint32(0, true), payload: bytes.subarray(4) };
    }

    // ---------------------------------------------------------------- CRC32 (IEEE 802.3, as zlib)

    const CRC_TABLE = (function () {
        const t = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
            t[i] = c >>> 0;
        }
        return t;
    })();

    function crc32(bytes) {
        let c = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }

    // ---------------------------------------------------------------- WAV, chirp and tone analysis

    // Throws an Error when the bytes are not a 16 bit PCM WAV file.
    function parseWav(bytes) {
        const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
        if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('不是 WAV 文件');
        let fmt = null;
        let pos = 12;
        while (pos + 8 <= bytes.length) {
            const id = tag(pos);
            const size = v.getUint32(pos + 4, true);
            const body = pos + 8;
            if (id === 'fmt ' && size >= 16 && body + 16 <= bytes.length) {
                fmt = {
                    format: v.getUint16(body, true),
                    channels: v.getUint16(body + 2, true),
                    sampleRate: v.getUint32(body + 4, true),
                    bits: v.getUint16(body + 14, true)
                };
            } else if (id === 'data') {
                if (!fmt) throw new Error('WAV 缺少 fmt 块');
                if (fmt.bits !== 16 || fmt.channels < 1 || fmt.sampleRate < 1) throw new Error('不支持的 WAV 格式');
                const dataBytes = Math.min(size, bytes.length - body);
                const frames = Math.floor(dataBytes / (2 * fmt.channels));
                const samples = new Int16Array(frames); // first channel
                for (let i = 0; i < frames; i++) samples[i] = v.getInt16(body + i * 2 * fmt.channels, true);
                return {
                    sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits,
                    dataBytes: dataBytes, declaredBytes: size, samples: samples
                };
            }
            pos = body + size + (size & 1);
        }
        throw new Error('WAV 缺少 data 块');
    }

    // Amplitude (int16 units, 0..32767) of the component at freq in samples[from, to), DC removed.
    function goertzel(samples, from, to, freq, sampleRate) {
        const n = to - from;
        if (n <= 0) return 0;
        let mean = 0;
        for (let i = from; i < to; i++) mean += samples[i];
        mean /= n;
        const w = 2 * Math.PI * freq / sampleRate;
        const c = 2 * Math.cos(w);
        let s1 = 0, s2 = 0;
        for (let i = from; i < to; i++) {
            const s0 = samples[i] - mean + c * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        return 2 * Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2)) / n;
    }

    // RMS with DC removed, and the peak absolute sample.
    function levels(samples, from, to) {
        const n = to - from;
        if (n <= 0) return { rms: 0, peak: 0 };
        let sum = 0, sq = 0, peak = 0;
        for (let i = from; i < to; i++) {
            const s = samples[i];
            sum += s;
            sq += s * s;
            if (Math.abs(s) > peak) peak = Math.abs(s);
        }
        const mean = sum / n;
        return { rms: Math.sqrt(Math.max(0, sq / n - mean * mean)), peak: peak };
    }

    // Strongest frequency within +-5 % of freq. Shows a clock mismatch between playback
    // and recording, which would make the measurement at exactly freq far too small.
    function findPeakFrequency(samples, from, to, freq, sampleRate) {
        const end = Math.min(to, from + Math.floor(sampleRate / 2));
        if (end <= from) return freq;
        const step = sampleRate / (end - from) / 2;
        let best = freq, bestAmp = goertzel(samples, from, end, freq, sampleRate);
        const steps = Math.min(200, Math.floor(freq * 0.05 / step));
        for (let k = -steps; k <= steps; k++) {
            const f = freq + k * step;
            const a = goertzel(samples, from, end, f, sampleRate);
            if (a > bestAmp) { best = f; bestAmp = a; }
        }
        return best;
    }

    // Phase of the chirp in turns, t seconds after its start; T: duration in seconds.
    function chirpPhase(t, T) {
        const x = Math.max(0, Math.min(t, T));
        if (x < T / 6) return 20 * x + 24 * x * x / T;
        if (x < 5 * T / 6) {
            const s = x - T / 6;
            return 4 * T + 28 * s + 7.5 * s * s / T;
        }
        const s = x - 5 * T / 6;
        return 26 * T + 38 * s + 36 * s * s / T;
    }

    // Median amplitude of the segments of about 200 ms in a window (ms) against a reference phase
    // (turns, function of the time in the file in seconds). Each segment has its mean removed. The
    // median ignores a short noise. Only the amplitudes are combined: the unknown latency turns the phase differently at every frequency.
    function segmentAmplitude(samples, sampleRate, fromMs, toMs, phase) {
        const at = (ms) => Math.floor(ms * sampleRate / 1000);
        const count = Math.min(CHIRP.maxSegments, Math.max(1, Math.floor((toMs - fromMs + CHIRP.segmentMs / 2) / CHIRP.segmentMs)));
        const n = Math.floor((at(toMs) - at(fromMs)) / count);
        const amps = [];
        for (let k = 0; k < count; k++) {
            const from = at(fromMs) + k * n, to = from + n;
            if (n <= 0 || to > samples.length) break; // a file cut short: like the firmware, full segments only
            let mean = 0;
            for (let i = from; i < to; i++) mean += samples[i];
            mean /= n;
            let re = 0, im = 0;
            for (let i = from; i < to; i++) {
                const w = 2 * Math.PI * phase(i / sampleRate);
                re += (samples[i] - mean) * Math.cos(w);
                im += (samples[i] - mean) * Math.sin(w);
            }
            amps.push(2 * Math.sqrt(re * re + im * im) / n);
        }
        if (!amps.length) return 0;
        amps.sort((a, b) => a - b);
        return (amps[(amps.length - 1) >> 1] + amps[amps.length >> 1]) / 2;
    }

    // The parts of the chirp that are measured, in ms from the start of the file.
    function chirpWindows(p) {
        const g = LIMITS.chirpGuardMs, S = p.silenceMs;
        const lowEnd = S + Math.floor(p.toneMs / 6), midEnd = S + Math.floor(p.toneMs * 5 / 6);
        return [[S + g, lowEnd - g], [lowEnd + g, midEnd - g], [midEnd + g, S + p.toneMs - g]];
    }

    // The firmware compares the rounded values that it reports.
    function isDetected(ampTone, ampSilence, chirp) {
        const a = Math.round(ampTone), b = Math.round(ampSilence);
        return chirp ? a >= LIMITS.chirpMinAmplitude && a >= LIMITS.chirpRatio * b
            : a >= LIMITS.toneMinAmplitude && a >= LIMITS.toneRatio * b;
    }

    // The same measurement as the firmware makes for LOOPBACK_RESULT. In chirp mode ampTone is
    // the 28-38 Hz section, and sections has the amplitudes of all three.
    function analyzeRecording(samples, sampleRate, p) {
        const at = (ms) => Math.min(samples.length, Math.floor(ms * sampleRate / 1000));
        const s0 = at(isChirp(p) ? LIMITS.chirpSilenceSkipMs : LIMITS.silenceSkipMs), s1 = at(p.silenceMs);
        const t0 = at(p.silenceMs + (isChirp(p) ? LIMITS.chirpGuardMs : LIMITS.toneSkipMs)), t1 = at(p.silenceMs + p.toneMs);
        const silence = levels(samples, s0, s1);
        const tone = levels(samples, t0, t1);
        if (isChirp(p)) {
            const windows = chirpWindows(p);
            const reference = (t) => chirpPhase(t - p.silenceMs / 1000, p.toneMs / 1000);
            const sections = windows.map((w) => segmentAmplitude(samples, sampleRate, w[0], w[1], reference));
            const silentFrom = Math.max(LIMITS.chirpSilenceSkipMs, p.silenceMs - LIMITS.chirpSilenceMaxMs);
            const ampSilent = segmentAmplitude(samples, sampleRate, silentFrom, p.silenceMs, (t) => CHIRP.silentHz * t);
            return {
                ampSilence: ampSilent, ampTone: sections[1], sections: sections,
                rmsSilence: silence.rms, rmsTone: tone.rms, peak: tone.peak,
                toneDetected: isDetected(sections[1], ampSilent, true),
                silenceRange: [at(silentFrom), s1], toneRange: windows[1].map(at)
            };
        }
        const ampSilence = goertzel(samples, s0, s1, p.toneHz, sampleRate);
        const ampTone = goertzel(samples, t0, t1, p.toneHz, sampleRate);
        return {
            ampSilence: ampSilence, ampTone: ampTone,
            rmsSilence: silence.rms, rmsTone: tone.rms, peak: tone.peak,
            toneDetected: isDetected(ampTone, ampSilence, false),
            peakHz: findPeakFrequency(samples, t0, t1, p.toneHz, sampleRate),
            silenceRange: [s0, s1], toneRange: [t0, t1]
        };
    }

    // 20 log10(tone / silence). A silent amplitude below 1 counts as 1, so it stays finite.
    function ratioDb(ampTone, ampSilence) {
        return 20 * Math.log10(Math.max(ampTone, 1) / Math.max(ampSilence, 1));
    }

    // Warnings for a LOOPBACK_RESULT. params: the settings the test was started with.
    function loopbackWarnings(result, params) {
        const warnings = [];
        if (result.peak >= LIMITS.clipLevel || result.ampTone > LIMITS.clipLevel) warnings.push('削波,请调低音量');
        // Not for the chirp: weakAmplitude is for the 1 kHz tone. The chirp is only a few times
        // above its detection limit on a good device, so there is no room for a warning.
        const atDefaults = params.toneHz === TONE_DEFAULTS.toneHz && params.gain === DEFAULTS.gain &&
            params.amplitude === defaultAmplitude(params.sampleRate, params.toneHz);
        if ((result.flags & FLAG.TONE) && atDefaults && result.ampTone < LIMITS.weakAmplitude) warnings.push('扬声器或麦克风信号偏弱');
        return warnings;
    }

    // At 100 kHz the chirp is played 10 times weaker.
    const CHIRP_100K_TEXT = '100 kHz 下 chirp 的播放强度只有约十分之一,在开放空气中检测不到,自检预计会失败(不代表耳机有故障)。请改用 50000 Hz,或选“单音”。';

    // What to add to the result when the signal was not detected, or ''.
    function notDetectedHint(result, params) {
        if (!isChirp(params)) return params.sampleRate === 100000 ? '100 kHz 录音偶尔会丢失小段数据,请再运行一次。' : '';
        if (params.sampleRate === 100000) return CHIRP_100K_TEXT;
        return result.ampSilence >= LIMITS.noisyAmplitude ? '环境低频噪声较大,请在安静时重测。' : '';
    }

    // ---------------------------------------------------------------- protocol client

    // kind: 'device' (error code from the device), 'timeout', 'aborted', 'disconnected', 'protocol'
    class SmokeError extends Error {
        constructor(message, kind, code) {
            super(message);
            this.kind = kind;
            this.code = code || 0;
        }
    }

    const DISCONNECTED_TEXT = '蓝牙连接已断开';

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // transport: { write(Uint8Array): Promise, isConnected(): boolean (optional) }. The owner of the transport passes every
    // notification to handleStatus() / handleData() as a Uint8Array.
    // Only one operation (runLoopback, download) may run at a time.
    class SmokeTestClient {
        constructor(transport, timing) {
            this.transport = transport;
            this.t = Object.assign({}, TIMING, timing);
            this.waiters = new Set();
            this.dataSink = null;
            this.interrupted = null;
        }

        handleStatus(bytes) {
            const msg = decodeStatus(bytes);
            if (!msg) return;
            for (const w of [...this.waiters]) w.onMessage(msg);
        }

        handleData(bytes) {
            const pkt = decodeData(bytes);
            if (pkt && this.dataSink) this.dataSink(pkt);
        }

        // Stops the running operation; it then tells the device to stop as well.
        abort() { this._interrupt(new SmokeError('已中止', 'aborted')); }

        disconnected() { this._interrupt(new SmokeError(DISCONNECTED_TEXT, 'disconnected')); }

        // A failing write can be the first sign of a lost link.
        _linkDown() { return !!this.transport.isConnected && !this.transport.isConnected(); }

        _interrupt(error) {
            this.interrupted = error;
            for (const w of [...this.waiters]) w.fail(error);
        }

        _check() { if (this.interrupted) throw this.interrupted; }

        // Low level: write a command and pass status messages to
        // onMessage(msg, resolve, reject, rearm) until it settles or the timer runs out.
        // onStart(resolve, reject, rearm) runs before the command is written.
        _exchange(command, timeoutMs, timeoutText, onMessage, onStart) {
            return new Promise((resolve, reject) => {
                let timer = null;
                const waiter = {};
                const settle = (fn) => (value) => {
                    clearTimeout(timer);
                    this.waiters.delete(waiter);
                    fn(value);
                };
                const ok = settle(resolve), fail = settle(reject);
                const arm = (ms, text) => {
                    clearTimeout(timer);
                    timer = setTimeout(() => fail(new SmokeError(text, 'timeout')), ms);
                };
                waiter.onMessage = (msg) => {
                    if (msg.type === 'error' && msg.opcode === command[0]) {
                        fail(new SmokeError(ERROR_TEXT[msg.code] || '设备报告错误 ' + msg.code, 'device', msg.code));
                    } else {
                        onMessage(msg, ok, fail, arm);
                    }
                };
                waiter.fail = fail;
                this.waiters.add(waiter);
                arm(timeoutMs, timeoutText);
                if (onStart) onStart(ok, fail, arm);
                this.transport.write(command).catch((e) => fail(this._linkDown()
                    ? new SmokeError(DISCONNECTED_TEXT, 'disconnected')
                    : new SmokeError('写入命令失败:' + (e && e.message || e), 'protocol')));
            });
        }

        async _retryWhileBusy(fn) {
            for (let attempt = 0; ; attempt++) {
                this._check();
                try {
                    return await fn();
                } catch (e) {
                    if (e.code !== ERR.BUSY || attempt >= 3) throw e;
                    await sleep(500);
                }
            }
        }

        // ABORT, then wait until the device says it stopped. Never throws.
        async _stopDevice(isStopped) {
            if (this.interrupted && this.interrupted.kind === 'disconnected') return;
            try {
                await this._exchange(encodeAbort(), this.t.abortMs, '', (msg, ok) => { if (isStopped(msg)) ok(); });
            } catch (e) { /* nothing was running, or no answer: carry on */ }
        }

        async runLoopback(params, onState) {
            this.interrupted = null;
            let started = false;
            const total = loopbackTimeoutMs(params, this.t);
            const overall = Date.now() + total;
            const lateText = '录音自检超时:' + (total / 1000).toFixed(0) + ' 秒内没有收到结果';
            try {
                return await this._exchange(encodeStartLoopback(params), this.t.replyMs, '设备没有响应自检命令', (msg, ok, fail, arm) => {
                    if (msg.type === 'state') {
                        if (msg.state === STATE.FAILED) {
                            fail(new SmokeError(ERROR_TEXT[msg.error] || '自检失败,错误码 ' + msg.error, 'device', msg.error));
                            return;
                        }
                        if (msg.state === STATE.IDLE) return;
                        started = true;
                        arm(Math.max(0, overall - Date.now()), lateText);
                        if (onState) onState(msg.state);
                    } else if (msg.type === 'result' && started) {
                        // a result without a state first belongs to an earlier, aborted run
                        ok(msg);
                    }
                });
            } catch (e) {
                if (e.kind === 'aborted' || e.kind === 'timeout') {
                    await this._stopDevice((m) => m.type === 'state' && (m.state === STATE.IDLE || m.state === STATE.FAILED));
                }
                throw e;
            }
        }

        // Downloads the smoke test recording. Resolves to { bytes, size, crcExpected, crcActual, crcOk, elapsedMs,
        // resumes, resumedFrom, payload }.
        // options:
        //   expectedSize  size of the file if known: sets how long OPEN may take
        //   partial       what an earlier, interrupted download left (see below)
        //   onProgress    called with { received, size, elapsedMs, resumes, resumedFrom }
        // An error thrown after OPEN carries error.partial = { size, crc32, buf, next }. Passing it
        // to a later call, also on another client after a reconnect, continues at the last good
        // offset. If size or CRC32 of the file changed, the download starts over.
        async download(options) {
            const o = options || {};
            this.interrupted = null;
            let job = null;
            try {
                const openMs = openTimeoutMs(o.expectedSize || (o.partial && o.partial.size), this.t);
                const info = await this._retryWhileBusy(() =>
                    this._exchange(encodeOpen(SMOKE_FILE_INDEX), openMs, '打开文件超时', (msg, ok) => {
                        if (msg.type === 'fileInfo' && msg.index === SMOKE_FILE_INDEX) ok(msg);
                    }));
                const p = o.partial && o.partial.size === info.size && o.partial.crc32 === info.crc32 ? o.partial : null;
                job = {
                    buf: p ? p.buf : new Uint8Array(info.size), size: info.size, crc32: info.crc32,
                    next: p ? p.next : 0, resumedFrom: p ? p.next : 0,
                    payload: this.t.payload, packetSize: 0, resumes: 0, reads: 0, startedAt: Date.now()
                };
                const report = () => {
                    if (o.onProgress) o.onProgress({
                        received: job.next, size: job.size, elapsedMs: Date.now() - job.startedAt,
                        resumes: job.resumes, resumedFrom: job.resumedFrom
                    });
                };
                report();
                let failures = 0;
                while (job.next < job.size) {
                    this._check();
                    const before = job.next;
                    const end = await this._readOnce(job, report);
                    if (end.kind === 'complete') break;
                    if (end.deviceActive) await this._stopDevice((m) => m.type === 'readDone');
                    this._check();
                    if (end.kind === 'truncated') {
                        if (end.payload < 1) throw new SmokeError('蓝牙数据包太小,无法传输', 'protocol');
                        job.payload = end.payload;
                        continue;
                    }
                    job.resumes++;
                    failures = job.next - before >= this.t.progressBytes ? 0 : failures + 1;
                    if (failures > this.t.maxFailures) {
                        throw new SmokeError('传输中断(' + end.text + '),从第 ' + job.next + ' 字节重试 ' + this.t.maxFailures + ' 次仍失败', 'timeout');
                    }
                    if (!end.deviceActive) await sleep(300);
                }
                const elapsedMs = Date.now() - job.startedAt;
                const crcActual = crc32(job.buf);
                return {
                    bytes: job.buf, size: job.size, crcExpected: info.crc32, crcActual: crcActual,
                    crcOk: crcActual === info.crc32, elapsedMs: elapsedMs, resumes: job.resumes,
                    resumedFrom: job.resumedFrom, payload: job.packetSize
                };
            } catch (e) {
                if (job && job.next > 0) e.partial = { size: job.size, crc32: job.crc32, buf: job.buf, next: job.next };
                if (!job && (e.kind === 'aborted' || e.kind === 'timeout')) {
                    // The device answers with ERROR for OPEN when it was still computing the CRC.
                    // Take that answer here, so it cannot be mistaken for one to the next OPEN.
                    await this._stopDevice((m) => m.type === 'fileInfo' || (m.type === 'error' && m.opcode === OP.OPEN));
                } else if (e.kind === 'aborted') {
                    await this._stopDevice((m) => m.type === 'readDone');
                }
                throw e;
            } finally {
                this.dataSink = null;
                if (!this._linkDown() && !(this.interrupted && this.interrupted.kind === 'disconnected')) {
                    this.transport.write(encodeClose()).catch(() => { });
                }
            }
        }

        // One READ from job.next to the end of the file. Resolves to
        // { kind: 'complete' | 'truncated' | 'broken', deviceActive, payload, text }.
        // deviceActive: the device may still be sending and needs an ABORT.
        async _readOnce(job, report) {
            const isRetry = job.reads++ > 0;
            let packets = 0; // good packets since this READ started
            // After READ with payload 0 the size to expect is unknown. If exactly one packet
            // fits and the next does not follow on it, the link cut it short.
            const broken = (deviceActive, text) => packets === 1 && job.payload === 0
                ? { kind: 'truncated', deviceActive: deviceActive, payload: job.packetSize }
                : { kind: 'broken', deviceActive: deviceActive, text: text };
            const outcome = () => job.next >= job.size
                ? { kind: 'complete' }
                : { kind: 'broken', deviceActive: true, text: '长时间没有收到数据' };

            const onMessage = (msg, ok) => {
                if (msg.type !== 'readDone' || msg.reason === 1) return; // 1: late answer to an earlier ABORT
                if (msg.reason === 2) {
                    ok({ kind: 'broken', deviceActive: false, text: '设备读取 SD 卡出错' });
                } else if (job.next >= job.size) {
                    ok({ kind: 'complete' });
                } else {
                    // give packets that are still on their way a moment
                    setTimeout(() => ok(job.next >= job.size
                        ? { kind: 'complete' }
                        : broken(false, '数据不完整')), 300);
                }
            };

            const onStart = (ok, fail, arm) => {
                this.dataSink = (pkt) => {
                    if (pkt.offset !== job.next) {
                        // already received, or left over from the READ before this one
                        if (pkt.offset < job.next || (isRetry && packets === 0)) return;
                        ok(broken(true, '数据包丢失'));
                        return;
                    }
                    const isFirst = packets++ === 0;
                    const len = Math.min(pkt.payload.length, job.size - job.next);
                    if (isFirst && (len < job.size - job.next || !job.packetSize)) job.packetSize = len;
                    job.buf.set(pkt.payload.subarray(0, len), job.next);
                    job.next += len;
                    report();
                    if (isFirst && len < job.payload && job.next < job.size) {
                        ok({ kind: 'truncated', deviceActive: true, payload: len });
                        return;
                    }
                    // everything is here: wait only briefly for READ_DONE
                    arm(job.next >= job.size ? Math.min(1000, this.t.stallMs) : this.t.stallMs, '');
                };
            };

            try {
                return await this._exchange(encodeRead(job.next, 0, job.payload), this.t.stallMs, '', onMessage, onStart);
            } catch (e) {
                if (e.kind === 'timeout') return outcome();
                if (e.code === ERR.BUSY) return { kind: 'broken', deviceActive: false, text: ERROR_TEXT[ERR.BUSY] };
                throw e;
            } finally {
                this.dataSink = null;
            }
        }
    }

    // ---------------------------------------------------------------- order of the tests

    // Runs tasks one after the other, first come first served. Two earphones must not play the
    // test signal at the same time: one microphone could pick up the other speaker, and a dead
    // speaker would pass. key: the earphone a task belongs to.
    class SerialQueue {
        constructor(onChange) {
            this.onChange = onChange || (() => { });
            this.running = null;
            this.waiting = [];
        }

        get busy() { return this.running !== null; }

        has(key) { return this.busy && this.running.key === key || this.waiting.some((t) => t.key === key); }

        // Resolves to what run() returns, or to null when the task was cancelled before it began.
        add(key, run) {
            return new Promise((resolve, reject) => {
                this.waiting.push({ key, run, resolve, reject });
                this._next();
                this.onChange();
            });
        }

        // Drops the tasks of key that have not begun, or all of them without a key.
        cancelWaiting(key) {
            const dropped = this.waiting.filter((t) => key === undefined || t.key === key);
            this.waiting = this.waiting.filter((t) => !dropped.includes(t));
            dropped.forEach((t) => t.resolve(null));
            if (dropped.length) this.onChange();
        }

        async _next() {
            if (this.running || !this.waiting.length) return;
            const task = this.running = this.waiting.shift();
            try {
                task.resolve(await task.run());
            } catch (e) {
                task.reject(e);
            } finally {
                this.running = null;
                this._next();
                this.onChange();
            }
        }
    }

    // smoke_test_20261225_174255.wav, or with labels smoke_test_A_OpenEarable-1234_20261225_174255.wav
    function recordingFileName(labels, date) {
        const p = (v) => String(v).padStart(2, '0');
        const time = date.getFullYear() + p(date.getMonth() + 1) + p(date.getDate()) + '_' + p(date.getHours()) + p(date.getMinutes()) + p(date.getSeconds());
        const clean = labels.filter(Boolean).map((l) => l.replace(/[^\w.-]+/g, '-'));
        return ['smoke_test', ...clean, time].join('_') + '.wav';
    }

    // One line for a run on several earphones. runs: [{ name, outcome }]
    function summarizeRuns(runs) {
        const text = {
            pass: '第 1、2 项通过', warn: '第 1、2 项通过,但有警告', fail: '未通过',
            aborted: '已中止', disconnected: '蓝牙断开,没有测完', offline: '没有测试(未连接或不支持)'
        };
        const outcomes = runs.map((r) => r.outcome);
        return {
            text: runs.map((r) => r.name + ':' + text[r.outcome]).join('。') + '。',
            kind: outcomes.some((o) => o === 'fail' || o === 'disconnected') ? 'bad' : outcomes.every((o) => o === 'pass') ? 'good' : 'warn'
        };
    }

    return {
        OP, MSG, STATE, FLAG, ERR, SMOKE_FILE_INDEX, ERROR_TEXT, DEFAULTS, TONE_DEFAULTS, LIMITS, CHIRP, TIMING,
        isChirp, expectedFileBytes, loopbackTimeoutMs, openTimeoutMs,
        encodeStartLoopback, encodeOpen, encodeRead, encodeAbort, encodeClose,
        decodeStatus, decodeData, crc32, parseWav, goertzel, levels,
        findPeakFrequency, chirpPhase, chirpWindows, segmentAmplitude, analyzeRecording, ratioDb, maxToneHz, defaultAmplitude, isDetected, loopbackWarnings,
        notDetectedHint, CHIRP_100K_TEXT, SmokeError, SmokeTestClient,
        SerialQueue, recordingFileName, summarizeRuns
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SmokeTest;
