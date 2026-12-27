// Run with: node tests/smoke_test.test.js
const assert = require('assert');
const S = require('../assets/js/SmokeTest.js');
const Mock = require('../assets/js/SmokeTestMock.js');
const Save = require('../assets/js/SmokeTestSave.js');

// just enough of a page for SmokeTestPanel.js
class FakeElement {
    constructor() { this.style = {}; this.children = []; this.text = ''; }
    set textContent(t) { this.text = t; this.children = []; }
    get textContent() { return this.text; }
    allText() { return this.text + this.children.map((c) => c.allText()).join(''); }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener() { }
    getContext() { return { clearRect() { }, scale() { }, fillRect() { }, fillText() { } }; }
}
const elements = {};
global.window = {};
global.document = {
    getElementById: (id) => elements[id] || (elements[id] = Object.assign(new FakeElement(), { clientWidth: 100, clientHeight: 50 })),
    createElement: () => new FakeElement()
};
global.SmokeTest = S;
const { SmokeTestPanel } = require('../assets/js/SmokeTestPanel.js');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const TONE = { ...S.DEFAULTS, ...S.TONE_DEFAULTS };
const bytes = (...b) => new Uint8Array(b);
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, a + ' is not within ' + tol + ' of ' + b);

// ---- encoding

test('command encoding', () => {
    assert.deepStrictEqual(S.encodeStartLoopback(S.DEFAULTS),
        bytes(0x01, 0x50, 0xC3, 0, 0, 0, 0, 0xE8, 0x03, 0xB8, 0x0B, 40, 50)); // tone frequency 0: chirp
    assert.deepStrictEqual(S.encodeStartLoopback(TONE),
        bytes(0x01, 0x50, 0xC3, 0, 0, 0xE8, 0x03, 0xF4, 0x01, 0xDC, 0x05, 40, 5));
    assert.deepStrictEqual(S.encodeStartLoopback({ ...S.DEFAULTS, sampleRate: 100000 }).slice(1, 5), bytes(0xA0, 0x86, 0x01, 0));
    assert.deepStrictEqual(S.encodeAbort(), bytes(0x02));
    assert.deepStrictEqual(S.encodeOpen(0xFFFF), bytes(0x11, 0xFF, 0xFF));
    assert.deepStrictEqual(S.encodeRead(0x01020304, 0, 240), bytes(0x12, 4, 3, 2, 1, 0, 0, 0, 0, 240));
    assert.deepStrictEqual(S.encodeClose(), bytes(0x13));
});

// ---- decoding

test('status decoding: every message type', () => {
    assert.deepStrictEqual(S.decodeStatus(bytes(1, 5, 2)), { type: 'state', state: 5, error: 2 });
    assert.deepStrictEqual(
        S.decodeStatus(bytes(2, 0x0F, 0x50, 0xC3, 0, 0, 0x40, 0x0D, 0x03, 0, 12, 0, 0, 2, 3, 0, 0xFF, 0xFF, 0, 0x7D)),
        { type: 'result', flags: 15, sampleRate: 50000, dataBytes: 200000, rmsSilence: 12, rmsTone: 512, ampSilence: 3, ampTone: 65535, peak: 32000 });
    assert.deepStrictEqual(S.decodeStatus(bytes(0x11, 0xFF, 0xFF, 1, 0, 0, 0, 0x26, 0x39, 0xF4, 0xCB)),
        { type: 'fileInfo', index: 0xFFFF, size: 1, crc32: 0xCBF43926 });
    assert.deepStrictEqual(S.decodeStatus(bytes(0x12, 0, 1, 0, 0, 2)), { type: 'readDone', nextOffset: 256, reason: 2 });
    assert.deepStrictEqual(S.decodeStatus(bytes(0x7F, 0x11, 3)), { type: 'error', opcode: 0x11, code: 3 });
});

test('status decoding: views with an offset, short and unknown messages', () => {
    const big = bytes(9, 9, 1, 4, 0, 9);
    assert.deepStrictEqual(S.decodeStatus(big.subarray(2, 5)), { type: 'state', state: 4, error: 0 });
    for (const b of [bytes(), bytes(1, 5), bytes(2, 15, 0), bytes(0x10, 0), bytes(0x11, 0), bytes(0x12, 0), bytes(0x7F, 1), bytes(0x55, 1, 2)]) {
        assert.strictEqual(S.decodeStatus(b), null);
    }
});

test('data packets', () => {
    const p = S.decodeData(bytes(0, 1, 0, 0, 7, 8));
    assert.strictEqual(p.offset, 256);
    assert.deepStrictEqual([...p.payload], [7, 8]);
    assert.strictEqual(S.decodeData(bytes(1, 2, 3)), null);
});

// ---- CRC32, WAV, tone analysis

test('crc32', () => {
    const enc = (s) => new TextEncoder().encode(s);
    assert.strictEqual(S.crc32(enc('123456789')), 0xCBF43926);
    assert.strictEqual(S.crc32(enc('')), 0);
    assert.strictEqual(S.crc32(enc('The quick brown fox jumps over the lazy dog')), 0x414FA339);
});

test('WAV header parsing', () => {
    const wav = Mock.buildWav({ sampleRate: 50000, silenceMs: 500, toneMs: 1500, toneHz: 1000, amplitude: 50 }, true);
    const w = S.parseWav(wav);
    assert.deepStrictEqual([w.sampleRate, w.channels, w.bits, w.dataBytes, w.samples.length], [50000, 1, 16, 200000, 100000]);
    // an extra chunk before the data, at an odd buffer offset
    const extra = new Uint8Array(1 + wav.length + 10);
    extra.set(wav.subarray(0, 36), 1);
    extra.set([0x4C, 0x49, 0x53, 0x54, 1, 0, 0, 0, 0, 0], 37);
    extra.set(wav.subarray(36), 47);
    assert.deepStrictEqual(S.parseWav(extra.subarray(1)).samples, w.samples);
    // a file cut short keeps the samples that are there
    const cut = S.parseWav(wav.subarray(0, 44 + 100));
    assert.deepStrictEqual([cut.samples.length, cut.declaredBytes], [50, 200000]);
    assert.throws(() => S.parseWav(new Uint8Array(100)));
    assert.throws(() => S.parseWav(wav.subarray(0, 36)));
});

test('Goertzel amplitude of a synthetic tone', () => {
    const fs = 50000;
    const s = new Int16Array(fs).map((_, i) => 500 + 4000 * Math.sin(2 * Math.PI * 1000 * i / fs));
    near(S.goertzel(s, 0, s.length, 1000, fs), 4000, 5);
    near(S.goertzel(s, 0, s.length, 3000, fs), 0, 5);
    near(S.goertzel(s, 7500, 42500, 1000, fs), 4000, 5);
    near(S.levels(s, 0, s.length).rms, 4000 / Math.SQRT2, 5);
    const off = new Int16Array(fs).map((_, i) => 4000 * Math.sin(2 * Math.PI * 986 * i / fs));
    near(S.findPeakFrequency(off, 0, off.length, 1000, fs), 986, 2);
});

test('recording analysis, tone', () => {
    const p = TONE;
    const run = (tone) => S.analyzeRecording(S.parseWav(Mock.buildWav(p, tone)).samples, p.sampleRate, p);
    const good = run(true), bad = run(false);
    assert.strictEqual(good.toneDetected, true);
    near(good.ampTone, 16900, 100);
    assert.deepStrictEqual([good.silenceRange, good.toneRange], [[7500, 25000], [37500, 100000]]);
    assert.strictEqual(bad.toneDetected, false);
    near(S.ratioDb(1000, 10), 40, 1e-9);
    assert.ok(Number.isFinite(S.ratioDb(0, 0)));
});

test('chirp phase law', () => {
    for (const T of [1.5, 3, 10]) {
        const f = (t) => (S.chirpPhase(t + 1e-5, T) - S.chirpPhase(t - 1e-5, T)) / 2e-5;
        near(S.chirpPhase(0, T), 0, 1e-12);
        near(S.chirpPhase(T / 6, T), 4 * T, 1e-9);
        near(S.chirpPhase(5 * T / 6, T), 26 * T, 1e-9);
        near(S.chirpPhase(T, T), 100 * T / 3, 1e-9);
        for (const [t, hz] of [[T / 6, 28], [5 * T / 6, 38]]) { // the two joints
            near(S.chirpPhase(t - 1e-9, T), S.chirpPhase(t + 1e-9, T), 1e-6);
            near(f(t - 2e-5), hz, 0.01);
            near(f(t + 2e-5), hz, 0.01);
        }
        near(f(1e-5), 20, 0.01);
        near(f(T / 2), 33, 0.01);
        near(f(T - 1e-5), 50, 0.01);
        // the phase is the integral of the frequency in the document
        const hz = (t) => t < T / 6 ? 20 + 48 * t / T : t < 5 * T / 6 ? 28 + 15 * (t - T / 6) / T : 38 + 72 * (t - 5 * T / 6) / T;
        let sum = 0;
        const steps = 60000;
        for (let i = 0; i < steps; i++) {
            sum += hz((i + 0.5) * T / steps) * T / steps;
            if (i % 5000 === 4999) near(S.chirpPhase((i + 1) * T / steps, T), sum, 1e-5);
        }
    }
});

test('chirp windows are those of the document', () => {
    assert.deepStrictEqual(S.chirpWindows(S.DEFAULTS), [[1050, 1450], [1550, 3450], [3550, 3950]]);
    assert.deepStrictEqual(S.chirpWindows({ ...S.DEFAULTS, toneMs: 1501 }), [[1050, 1200], [1300, 2200], [2300, 2451]]);
});

// the analysis of a simulated recording; extra samples as in the mock
const analyzed = (p, signal = true) =>
    S.analyzeRecording(S.parseWav(Mock.buildWav(p, signal, Math.round(p.sampleRate / 10))).samples, p.sampleRate, p);

test('chirp estimator recovers the amplitude at every rate and latency', () => {
    for (const flat of [40, 3000]) {
        for (const sampleRate of [16000, 50000, 100000]) {
            for (const latencyMs of [0, 20, 35, 45]) {
                const a = analyzed({ ...S.DEFAULTS, sampleRate, flat, latencyMs });
                const where = flat + ', ' + sampleRate + ' Hz, ' + latencyMs + ' ms: ' + a.sections;
                assert.ok(Math.abs(a.ampTone / flat - 1) < 0.02, where);
                // the outer sections sweep faster, so the latency costs more there
                const tol = latencyMs > 35 ? 0.08 : 0.05;
                assert.ok(Math.abs(a.sections[0] / flat - 1) < tol && Math.abs(a.sections[2] / flat - 1) < tol, where);
                assert.strictEqual(a.ampTone, a.sections[1]);
                assert.ok(a.toneDetected && a.ampSilence < 3, where);
            }
        }
    }
    near(analyzed({ ...S.DEFAULTS, silenceMs: 500, toneMs: 1500, flat: 40, latencyMs: 45 }).ampTone, 40, 1);   // shortest
    near(analyzed({ ...S.DEFAULTS, silenceMs: 10000, toneMs: 10000, flat: 40, latencyMs: 45 }).ampTone, 40, 1); // longest in the panel
});

test('segments: median, at most 10, full segments only', () => {
    const fs = 10000, hz = (t) => 33 * t;
    // one amplitude for every 200 ms
    const make = (amps) => Int16Array.from({ length: amps.length * 2000 }, (_, i) => Math.round(amps[Math.floor(i / 2000)] * Math.sin(2 * Math.PI * hz(i / fs))));
    const amp = (amps, ms) => S.segmentAmplitude(make(amps), fs, 0, ms || amps.length * 200, hz);
    near(amp([100, 5000, 120]), 120, 3);             // odd: the middle one
    near(amp([100, 5000, 140, 120]), 130, 3);        // even: mean of the middle two
    near(amp([100, 100, 100, 5000, 5000, 100, 100]), 100, 3);
    near(amp([100, 200, 300], 1000), 200, 5);        // cut short: 3 of 5 segments
    assert.strictEqual(amp([], 1000), 0);
    // 4000 ms are 10 segments of 400 ms: 5 of 100 and 5 of 300 (20 segments would give 100)
    near(amp([...Array(10).fill(100), 300, 300, 300, 300, 300, 300, 300, 300, 300, 300]), 200, 3);
});

test('chirp: silent part from 250 ms, at most the last 2000 ms', () => {
    const range = (p) => analyzed({ ...S.DEFAULTS, ...p }).silenceRange.map((x) => x / 50);
    assert.deepStrictEqual(range({}), [250, 1000]);
    assert.deepStrictEqual(range({ silenceMs: 500 }), [250, 500]);
    assert.deepStrictEqual(range({ silenceMs: 2250 }), [250, 2250]);
    assert.deepStrictEqual(range({ silenceMs: 5000 }), [3000, 5000]);
});

test('detection rules at their limits', () => {
    const chirp = (a, b) => S.isDetected(a, b, true), tone = (a, b) => S.isDetected(a, b, false);
    assert.deepStrictEqual([chirp(15, 0), chirp(14, 0), chirp(15, 7), chirp(15, 8), chirp(40, 20), chirp(39, 20)], [true, false, true, false, true, false]);
    assert.deepStrictEqual([tone(30, 3), tone(29, 0), tone(30, 4), tone(40, 4)], [true, false, false, true]);
    // the rounded values count, as in the firmware
    assert.deepStrictEqual([chirp(14.5, 0), chirp(14.4, 0), chirp(40, 20.4), chirp(40, 20.5)], [true, false, true, false]);
});

test('mock levels of the chirp are like the real device', () => {
    const a = analyzed(S.DEFAULTS), silent = analyzed(S.DEFAULTS, false);
    assert.ok(a.toneDetected);
    near(a.ampTone, 41, 4);          // measured 38 to 45
    near(a.sections[0], 15, 3);
    near(a.sections[2], 80, 8);
    assert.ok(a.ampSilence >= 1 && a.ampSilence <= 4);
    assert.ok(!silent.toneDetected && silent.ampTone >= 1 && silent.ampTone <= 4);
    assert.ok(!analyzed({ ...S.DEFAULTS, level: 0.1 }).toneDetected);
    const p100 = { ...S.DEFAULTS, sampleRate: 100000 };
    near(analyzed(p100).ampTone, 3, 1);
    assert.strictEqual(analyzed(p100).toneDetected, false);
});

test('chirp is not detected in a file cut short', () => {
    const p = S.DEFAULTS;
    const wav = Mock.buildWav({ ...p, flat: 40 }, true, 5000).subarray(0, 44 + 2 * 75000); // 1.5 s: before 28-38 Hz
    const cut = S.analyzeRecording(S.parseWav(wav).samples, p.sampleRate, p);
    assert.deepStrictEqual([cut.toneDetected, cut.ampTone, cut.sections[2]], [false, 0, 0]);
    near(cut.sections[0], 40, 2);
});

test('hints when the signal was not detected', () => {
    const p100 = { ...S.DEFAULTS, sampleRate: 100000 };
    const hint = (ampSilence, p) => S.notDetectedHint({ ampSilence }, p);
    assert.strictEqual(hint(4, S.DEFAULTS), '');
    assert.strictEqual(hint(19, S.DEFAULTS), '');
    assert.ok(/安静时重测/.test(hint(20, S.DEFAULTS)));
    assert.strictEqual(hint(1, p100), S.CHIRP_100K_TEXT);
    assert.ok(/再运行一次/.test(hint(1, { ...TONE, sampleRate: 100000 })));
    assert.strictEqual(hint(300, TONE), '');
});

test('timeouts grow with the durations and the file size', () => {
    const p100 = { ...S.DEFAULTS, sampleRate: 100000 };
    const wait = S.loopbackTimeoutMs, size = S.expectedFileBytes;
    near(size(S.DEFAULTS), 430000, 15000);
    near(size(p100), 850000, 15000);
    for (const p of [TONE, S.DEFAULTS, p100, { ...p100, silenceMs: 10000, toneMs: 10000 }]) {
        // recording in real time and reading back at the slowest speed, with at least 10 s to spare
        assert.ok(wait(p) >= p.silenceMs + p.toneMs + size(p) / S.TIMING.cardBytesPerMs + 10000);
        assert.strictEqual(S.openTimeoutMs(size(p)), Math.ceil(S.TIMING.openBaseMs + size(p) / S.TIMING.cardBytesPerMs));
    }
    assert.ok(wait(TONE) < wait(S.DEFAULTS) && wait(S.DEFAULTS) < wait(p100));
    assert.strictEqual(S.openTimeoutMs(0), S.openTimeoutMs(size(p100))); // size not known
});

test('tone frequency limit follows the sample rate', () => {
    assert.deepStrictEqual([16000, 50000, 62500, 100000].map(S.maxToneHz), [7200, 22500, 22500, 45000]);
});

test('defaults of chirp and tone', () => {
    const rates = [16000, 50000, 62500, 100000];
    assert.deepStrictEqual(rates.map((r) => S.defaultAmplitude(r, 1000)), [5, 5, 5, 20]);
    assert.deepStrictEqual(rates.map((r) => S.defaultAmplitude(r, 0)), [50, 50, 50, 50]); // chirp
    assert.strictEqual(S.DEFAULTS.sampleRate, 50000); // the chirp is not detectable at 100000
    assert.deepStrictEqual([TONE.silenceMs, TONE.toneMs, TONE.amplitude], [500, 1500, 5]);
});

test('clipping and weak signal warnings', () => {
    const p50 = TONE, p100 = { ...TONE, sampleRate: 100000, amplitude: 20 };
    const warn = (r, p) => S.loopbackWarnings({ flags: 15, peak: 17000, ampTone: 16700, ...r }, p).join();
    assert.strictEqual(warn({}, p50), '');
    assert.strictEqual(warn({ ampTone: 8900, peak: 9000 }, p100), '');
    assert.strictEqual(warn({ peak: 32766 }, p50), '');
    assert.ok(/削波/.test(warn({ peak: 32767 }, p50)));
    assert.ok(/削波/.test(warn({ ampTone: 32768 }, p50)));
    assert.ok(/偏弱/.test(warn({ ampTone: 2999 }, p50)));
    assert.ok(/偏弱/.test(warn({ ampTone: 2999 }, p100)));
    assert.strictEqual(warn({ ampTone: 3000 }, p50), '');
    assert.strictEqual(warn({ ampTone: 2999 }, { ...p50, amplitude: 1 }), ''); // not the default settings
    assert.strictEqual(warn({ ampTone: 20, flags: 7 }, p50), '');              // failed anyway
    // chirp: clipping only, never a weak signal
    assert.strictEqual(warn({ ampTone: 16 }, S.DEFAULTS), '');
    assert.ok(/削波/.test(warn({ peak: 32768 }, S.DEFAULTS)));
});

test('mock level of the tone is like the real device', () => {
    const run = (sampleRate, amplitude) => {
        const p = { ...TONE, sampleRate, amplitude };
        return S.analyzeRecording(S.parseWav(Mock.buildWav(p, true)).samples, sampleRate, p);
    };
    for (const [rate, percent, level] of [[50000, 1, 3300], [50000, 5, 16900], [50000, 8, 27700], [100000, 5, 2200], [100000, 20, 8900]]) {
        near(run(rate, percent).ampTone, level, level * 0.05);
    }
    assert.ok(run(50000, 8).peak < 32767);
    assert.ok(run(50000, 10).peak >= 32767);
});

// ---- protocol client against the simulated earphone

// file: content of /smoke_test.wav before the first test run
const content = (size) => new Uint8Array(size).map((_, i) => i * 31 + (i >> 8));

function connect(options, timing, file) {
    const device = new Mock.Device({ rate: 2000, timeScale: 0.02, ...options });
    device.smokeFile = file || content(60000);
    const client = new S.SmokeTestClient(device, { stallMs: 200, abortMs: 200, ...timing });
    const log = { reads: [], opcodes: [] };
    const write = device.write.bind(device);
    device.write = (b) => {
        log.opcodes.push(b[0]);
        if (b[0] === S.OP.READ) log.reads.push([new DataView(b.buffer).getUint32(1, true), b[9]]);
        return write(b);
    };
    device.onStatus = (b) => client.handleStatus(b);
    device.onData = (b) => client.handleData(b);
    return { device, client, log };
}

async function smokeRun(options, timing, params) {
    const c = connect(options, timing);
    const states = [];
    c.result = await c.client.runLoopback(params || S.DEFAULTS, (s) => states.push(s));
    c.states = states;
    c.transfer = await c.client.download({ expectedSize: c.result.dataBytes });
    return c;
}

test('client: normal run', async () => {
    const c = await smokeRun({});
    assert.deepStrictEqual(c.states, [1, 2, 3, 4]);
    assert.strictEqual(c.result.flags, 15);
    assert.strictEqual(c.transfer.crcOk, true);
    assert.deepStrictEqual(c.transfer.bytes, c.device.smokeFile);
    assert.deepStrictEqual(c.log.reads, [[0, 0]]);
    assert.strictEqual(c.transfer.payload, 240);
});

test('client: normal run with the tone', async () => {
    const c = await smokeRun({}, {}, TONE);
    assert.deepStrictEqual([c.states, c.result.flags, c.transfer.crcOk], [[1, 2, 3, 4], 15, true]);
    near(c.result.ampTone, 16900, 100);
    assert.strictEqual(c.result.dataBytes, 200000 + 4 * 3072 * 2);
    assert.strictEqual((await smokeRun({ silent: true }, {}, TONE)).result.flags, 7);
});

test('client: chirp result agrees with the analysis of the downloaded file', async () => {
    for (const [sampleRate, flags] of [[50000, 15], [100000, 7]]) {
        const p = { ...S.DEFAULTS, sampleRate };
        const c = await smokeRun({ rate: 4000 }, {}, p);
        const wav = S.parseWav(c.transfer.bytes);
        const a = S.analyzeRecording(wav.samples, wav.sampleRate, p);
        assert.deepStrictEqual([c.result.ampTone, c.result.ampSilence], [Math.round(a.ampTone), Math.round(a.ampSilence)]);
        assert.strictEqual(c.result.flags, flags);
    }
    assert.strictEqual((await smokeRun({ weak: true })).result.flags, 7);
    const noisy = (await smokeRun({ noisy: true })).result;
    assert.strictEqual(noisy.flags, 7);
    assert.ok(noisy.ampTone > 15 && /安静/.test(S.notDetectedHint(noisy, S.DEFAULTS)));
});

test('client: zeros in START_LOOPBACK mean the defaults of the mode', async () => {
    const c = connect({});
    const zeros = { sampleRate: 0, toneHz: 0, silenceMs: 0, toneMs: 0, gain: 0, amplitude: 0 };
    const chirp = await c.client.runLoopback(zeros);
    assert.deepStrictEqual([chirp.flags, chirp.sampleRate, chirp.dataBytes], [15, 50000, (50000 + 150000 + 2500 + 4 * 3072) * 2]);
    const tone = await c.client.runLoopback({ ...zeros, toneHz: 1000 });
    assert.strictEqual(tone.dataBytes, 200000 + 4 * 3072 * 2);
    near(tone.ampTone, 16900, 100);
});

test('client: a lost packet is read again from the last good offset', async () => {
    const c = await smokeRun({ drop: 100 });
    assert.strictEqual(c.transfer.crcOk, true);
    assert.strictEqual(c.transfer.resumes, 1);
    assert.deepStrictEqual(c.log.reads, [[0, 0], [99 * 240, 0]]);
});

test('client: truncated packets lead to a smaller payload', async () => {
    const c = await smokeRun({ mtu: 100 });
    assert.strictEqual(c.transfer.crcOk, true);
    assert.strictEqual(c.transfer.payload, 93);
    assert.deepStrictEqual(c.log.reads, [[0, 0], [93, 93]]);
    assert.strictEqual(c.transfer.resumes, 0);
});

test('client: smallest MTU', async () => {
    const c = await smokeRun({ mtu: 23 });
    assert.deepStrictEqual([c.transfer.crcOk, c.transfer.payload], [true, 16]);
});

test('client: resumes after a stall', async () => {
    const c = await smokeRun({ stall: 50 });
    assert.deepStrictEqual([c.transfer.crcOk, c.transfer.resumes], [true, 1]);
});

test('client: gives up when no data ever arrives', async () => {
    const c = connect({}, { stallMs: 30, abortMs: 30 });
    c.device.onData = () => { };
    await assert.rejects(c.client.download(), (e) => e.kind === 'timeout' && /传输中断/.test(e.message));
    assert.strictEqual(c.log.reads.length, S.TIMING.maxFailures + 1);
});

test('client: CRC mismatch and silent recording are reported', async () => {
    assert.strictEqual((await smokeRun({ badCrc: true })).transfer.crcOk, false);
    assert.strictEqual((await smokeRun({ silent: true })).result.flags, 7);
});

test('client: device errors, busy, abort, disconnect, no answer', async () => {
    await assert.rejects(connect({ error: 2 }).client.runLoopback(S.DEFAULTS), (e) => e.code === 2);
    const empty = connect({});
    empty.device.smokeFile = null;
    await assert.rejects(empty.client.download(), (e) => e.code === S.ERR.NOT_FOUND);

    const a = connect({ timeScale: 1 });
    const run = a.client.runLoopback(S.DEFAULTS);
    setTimeout(() => a.client.abort(), 50);
    await assert.rejects(run, (e) => e.kind === 'aborted');
    assert.strictEqual(a.device.timers.length, 0);

    const b = connect({ rate: 20 });
    const transfer = b.client.download();
    setTimeout(() => b.client.abort(), 150);
    await assert.rejects(transfer, (e) => e.kind === 'aborted');
    assert.deepStrictEqual(b.log.opcodes, [S.OP.OPEN, S.OP.READ, S.OP.ABORT, S.OP.CLOSE]);
    b.device.o.rate = 2000;
    assert.strictEqual((await b.client.download()).crcOk, true); // usable again

    const d = connect({ rate: 20 });
    const lost = d.client.download();
    setTimeout(() => d.client.disconnected(), 150);
    await assert.rejects(lost, (e) => e.kind === 'disconnected');
    assert.deepStrictEqual(d.log.opcodes, [S.OP.OPEN, S.OP.READ]);

    const mute = connect({}, { replyMs: 50 });
    mute.device.onStatus = () => { };
    await assert.rejects(mute.client.runLoopback(S.DEFAULTS), (e) => e.kind === 'timeout');
});

test('client: values outside the firmware limits are refused', async () => {
    const c = connect({});
    for (const bad of [{ silenceMs: 299 }, { toneMs: 399 }, { toneHz: 99 }, { toneHz: 22501 }]) {
        await assert.rejects(c.client.runLoopback({ ...TONE, ...bad }), (e) => e.code === S.ERR.BAD_PARAM);
    }
    for (const bad of [{ silenceMs: 499 }, { toneMs: 1499 }, { amplitude: 101 }]) {
        await assert.rejects(c.client.runLoopback({ ...S.DEFAULTS, ...bad }), (e) => e.code === S.ERR.BAD_PARAM);
    }
    const edge = { ...TONE, silenceMs: 300, toneMs: 400, toneHz: 22500 };
    assert.strictEqual((await c.client.runLoopback(edge)).type, 'result');
    assert.strictEqual((await c.client.runLoopback({ ...S.DEFAULTS, silenceMs: 500, toneMs: 1500 })).flags, 15);
});

test('client: no SD card arrives as STATE 1, then STATE 5 with code 2', async () => {
    const states = [];
    await assert.rejects(connect({ error: 2 }).client.runLoopback(S.DEFAULTS, (s) => states.push(s)),
        (e) => e.code === S.ERR.SD && e.message === S.ERROR_TEXT[2]);
    assert.deepStrictEqual(states, [1]);
});

test('client: a recording longer than silence + signal is fine', async () => {
    const c = await smokeRun({});
    assert.strictEqual(c.result.dataBytes, (50000 + 150000 + 2500 + 4 * 3072) * 2);
    assert.deepStrictEqual([c.result.flags, c.transfer.crcOk], [15, true]);
    const wav = S.parseWav(c.transfer.bytes);
    assert.deepStrictEqual(S.analyzeRecording(wav.samples, wav.sampleRate, S.DEFAULTS).toneRange, [77500, 172500]);
});

test('client: abort while the device computes the CRC after OPEN', async () => {
    const c = connect({ openMs: 500 }, { abortMs: 3000 });
    const transfer = c.client.download();
    const startedAt = Date.now();
    setTimeout(() => c.client.abort(), 50);
    await assert.rejects(transfer, (e) => e.kind === 'aborted' && e.message === '已中止');
    assert.ok(Date.now() - startedAt < 400, 'must not wait for the abort timeout');
    assert.deepStrictEqual(c.log.opcodes, [S.OP.OPEN, S.OP.ABORT, S.OP.CLOSE]);
    assert.strictEqual((await c.client.download()).crcOk, true); // the late ERROR does not hit this one
});

test('client: START during the CRC is not failed by the ERROR for OPEN', async () => {
    const c = connect({ openMs: 500 });
    await c.device.write(S.encodeOpen(S.SMOKE_FILE_INDEX));
    assert.strictEqual((await c.client.runLoopback(S.DEFAULTS)).flags, 15);
});

test('client: truncated packets, explicit payload size and a very short file', async () => {
    const a = connect({ mtu: 100 }, { payload: 240 });
    assert.strictEqual((await a.client.download()).crcOk, true);
    assert.deepStrictEqual(a.log.reads, [[0, 240], [93, 93]]);
    const b = connect({ mtu: 100 }, { stallMs: 1000 }, content(200)); // one packet, cut short
    assert.strictEqual((await b.client.download()).crcOk, true);
    assert.deepStrictEqual(b.log.reads, [[0, 0], [93, 93]]);
});

test('client: a slow but steady transfer does not stall', async () => {
    const c = connect({ rate: 3 }, { stallMs: 300 }, content(1234)); // a packet every 80 ms, 0.4 s in all
    const r = await c.client.download();
    assert.deepStrictEqual([r.crcOk, r.resumes], [true, 0]);
    assert.ok(r.elapsedMs > 300, 'took ' + r.elapsedMs);
});

test('client: resumes after the link dropped, starts over when the file changed', async () => {
    const drop = async () => {
        const c = connect({ linkDrop: 50, reconnectMs: 50 });
        c.device.onDisconnected = () => c.client.disconnected();
        const back = new Promise((r) => { c.device.onReconnected = r; });
        const error = await c.client.download().then(() => null, (e) => e);
        assert.strictEqual(error.kind, 'disconnected');
        assert.strictEqual(error.partial.next, 50 * 240);
        await back;
        const next = new S.SmokeTestClient(c.device, { stallMs: 200, abortMs: 200 });
        c.device.onStatus = (b) => next.handleStatus(b);
        c.device.onData = (b) => next.handleData(b);
        return { ...c, next, partial: error.partial };
    };
    const a = await drop();
    const r = await a.next.download({ partial: a.partial });
    assert.deepStrictEqual([r.crcOk, r.resumedFrom], [true, 50 * 240]);
    assert.deepStrictEqual(r.bytes, a.device.smokeFile);
    assert.deepStrictEqual(a.log.reads, [[0, 0], [50 * 240, 0]]);
    assert.ok(!a.log.opcodes.includes(S.OP.ABORT));

    const b = await drop();
    b.device.smokeFile[0] ^= 1; // same size, other content
    const fresh = await b.next.download({ partial: b.partial });
    assert.deepStrictEqual([fresh.crcOk, fresh.resumedFrom], [true, 0]);
    assert.deepStrictEqual(b.log.reads, [[0, 0], [0, 0]]);
});

test('client: a write that fails because the link is gone counts as a disconnect', async () => {
    const c = connect({});
    c.device.connected = false;
    await assert.rejects(c.client.download(), (e) => e.kind === 'disconnected');
});

test('client: an empty file', async () => {
    const r = await connect({}, {}, content(0)).client.download();
    assert.deepStrictEqual([r.size, r.crcOk], [0, true]);
});

// ---- order of the tests, dual page

test('queue: one task at a time, in order, a failure does not stop the next', async () => {
    const log = [];
    const q = new S.SerialQueue();
    const task = (name, fail) => async () => {
        log.push(name + ' start');
        await new Promise((r) => setTimeout(r, 10));
        log.push(name + ' end');
        if (fail) throw new Error(name);
        return name;
    };
    const a = q.add('A', task('a', true)), b = q.add('B', task('b'));
    assert.deepStrictEqual([q.busy, q.has('A'), q.has('B'), q.has('C')], [true, true, true, false]);
    await assert.rejects(a, /a/);
    assert.strictEqual(await b, 'b');
    await new Promise((r) => setTimeout(r, 0));
    assert.deepStrictEqual([q.busy, q.has('A'), q.has('B')], [false, false, false]);
    assert.deepStrictEqual(log, ['a start', 'a end', 'b start', 'b end']);
});

test('queue: cancel drops waiting tasks only', async () => {
    const q = new S.SerialQueue();
    const slow = () => new Promise((r) => setTimeout(() => r('done'), 20));
    const a = q.add('A', slow), b = q.add('B', slow), a2 = q.add('A', slow);
    q.cancelWaiting('B');
    assert.strictEqual(await b, null);
    q.cancelWaiting();
    assert.strictEqual(await a2, null);
    assert.strictEqual(await a, 'done');
});

test('two earphones never test at the same time; one dropping out does not stop the other', async () => {
    const active = new Set();
    const make = (key) => {
        const c = connect({ timeScale: 0.05 });
        c.run = () => c.client.runLoopback(S.DEFAULTS, () => {
            active.add(key);
            assert.strictEqual(active.size, 1, 'both earphones active');
        }).finally(() => active.delete(key));
        return c;
    };
    const q = new S.SerialQueue(), a = make('A'), b = make('B');
    const results = await Promise.all([q.add('A', a.run), q.add('B', b.run)]);
    assert.deepStrictEqual(results.map((r) => r.flags), [15, 15]);

    const lost = q.add('A', a.run), other = q.add('B', b.run);
    setTimeout(() => a.client.disconnected(), 30);
    await assert.rejects(lost, (e) => e.kind === 'disconnected');
    assert.strictEqual((await other).flags, 15);
    a.device.timers.forEach(clearTimeout);
});

// ---- saving the recording

test('file names are fixed', () => {
    assert.deepStrictEqual(['', 'A', 'B'].map(S.recordingFileName), ['smoke_test.wav', 'smoke_test_A.wav', 'smoke_test_B.wav']);
});

const failure = (name) => Object.assign(new Error(name), { name });

// A folder in memory with the parts of FileSystemDirectoryHandle that are used.
function fakeFolder(name, options) {
    const o = { permission: 'granted', answer: 'granted', gone: false, failWrite: false, ...options };
    const check = () => { if (o.gone) throw failure('NotFoundError'); };
    return {
        name, o, files: {}, asked: 0,
        async queryPermission() { return o.permission; },
        async requestPermission() { this.asked++; return o.permission = o.answer; },
        keys: () => ({ next: async () => { check(); return { done: true }; } }),
        async getFileHandle(file, { create }) {
            check();
            assert.ok(create);
            if (o.permission !== 'granted') throw failure('NotAllowedError');
            return {
                createWritable: async () => {
                    let data = null;
                    return {
                        write: async (b) => { if (o.failWrite) throw failure('QuotaExceededError'); data = b; },
                        close: async () => { this.files[file] = data; },
                        abort: async () => { }
                    };
                }
            };
        }
    };
}

// picks: what the picker returns, one per call; an Error is thrown. null: no File System Access API
function saver(picks, stored) {
    const log = { picked: 0, stored: stored || null, downloads: [] };
    const folder = new Save.SaveFolder({
        pick: picks && (async () => {
            log.picked++;
            const p = picks.shift();
            if (p instanceof Error) throw p;
            return p;
        }),
        load: async () => log.stored,
        store: async (h) => { log.stored = h; },
        download: (b, name) => log.downloads.push(name)
    });
    return { folder, log };
}

test('saving: the folder is chosen once, remembered, and the file is replaced', async () => {
    const dir = fakeFolder('自检');
    const a = saver([dir]);
    for (const content of [bytes(1, 2, 3), bytes(4)]) {
        assert.strictEqual((await a.folder.prepare()).ok, true);
        const r = await a.folder.save(content, 'smoke_test.wav');
        assert.strictEqual(r.how, 'folder');
        assert.ok(r.text.includes('自检/smoke_test.wav'));
    }
    assert.deepStrictEqual(dir.files, { 'smoke_test.wav': bytes(4) });
    assert.deepStrictEqual([a.log.picked, a.log.downloads, a.log.stored], [1, [], dir]);

    // after a reload the permission is asked again, not the folder
    dir.o.permission = 'prompt';
    const b = saver([], dir);
    assert.strictEqual((await b.folder.prepare()).ok, true);
    assert.deepStrictEqual([b.log.picked, dir.asked, b.folder.name], [0, 1, '自检']);
});

test('saving: refused permission, cancelled picker, deleted folder, picker not allowed', async () => {
    const refused = saver([], fakeFolder('x', { permission: 'prompt', answer: 'denied' }));
    const r = await refused.folder.prepare();
    assert.ok(!r.ok && /许可/.test(r.text));

    const cancelled = saver([failure('AbortError')]);
    const c = await cancelled.folder.prepare();
    assert.ok(!c.ok && /没有选择保存文件夹/.test(c.text));

    const next = fakeFolder('new');
    const gone = saver([next], fakeFolder('old', { gone: true }));
    assert.strictEqual((await gone.folder.prepare()).ok, true);
    assert.deepStrictEqual([gone.log.picked, gone.folder.name, gone.log.stored], [1, 'new', next]);

    const kept = saver([failure('AbortError')], fakeFolder('old'));
    await kept.folder.loaded;
    await kept.folder.change();
    assert.strictEqual(kept.folder.name, 'old'); // cancelling a change keeps the folder

    const forbidden = saver([failure('SecurityError')]);
    assert.strictEqual((await forbidden.folder.prepare()).ok, true);
    assert.strictEqual((await forbidden.folder.save(bytes(1), 'smoke_test.wav')).failed, true);
    assert.deepStrictEqual(forbidden.log.downloads, ['smoke_test.wav']);
});

test('saving: normal download without the API and when writing fails', async () => {
    const none = saver(null);
    assert.strictEqual((await none.folder.prepare()).ok, true);
    const r = await none.folder.save(bytes(1), 'smoke_test_A.wav');
    assert.deepStrictEqual([r.how, !!r.failed, none.log.downloads], ['download', false, ['smoke_test_A.wav']]);
    assert.ok(r.text.includes('(1)'));

    for (const change of [{ permission: 'prompt' }, { gone: true }, { failWrite: true }]) {
        const dir = fakeFolder('x');
        const f = saver([dir]);
        await f.folder.prepare();
        Object.assign(dir.o, change); // during the transfer
        const w = await f.folder.save(bytes(1), 'smoke_test.wav');
        assert.deepStrictEqual([w.how, w.failed, f.log.downloads, dir.files], ['download', true, ['smoke_test.wav'], {}]);
        assert.ok(/已改为普通下载/.test(w.text));
    }
});

test('saving: two clicks share one picker', async () => {
    const f = saver([fakeFolder('x')]);
    const answers = await Promise.all([f.folder.prepare(), f.folder.prepare()]);
    assert.deepStrictEqual([answers.map((a) => a.ok), f.log.picked], [[true, true], 1]);
});

// ---- the panel, with stand-ins for the page elements

function makePanel(folder, suffix, queue) {
    const c = connect({});
    const panel = new SmokeTestPanel({
        queue, folder, suffix, settings: { assumed: () => S.DEFAULTS }, reconnect: '', log: () => { }, onChange: () => { }
    });
    panel.connectMock(c.device);
    return { ...c, panel, text: () => panel.el('smokeDetailBle').allText() };
}

test('panel: cancelling the picker starts no transfer', async () => {
    const f = saver([failure('AbortError')]);
    const p = makePanel(f.folder, '', new S.SerialQueue());
    assert.strictEqual(await p.panel.startDownload(), 'aborted');
    assert.deepStrictEqual(p.log.opcodes, []);
    assert.ok(/没有选择保存文件夹/.test(p.text()) && p.panel.canStart);
});

test('panel: both earphones save into one folder; the second is clicked during the first', async () => {
    const dir = fakeFolder('自检'), f = saver([dir]), queue = new S.SerialQueue();
    const a = makePanel(f.folder, 'A', queue), b = makePanel(f.folder, 'B', queue);
    a.device.smokeFile = Mock.buildWav(S.DEFAULTS, true, 5000);
    b.device.smokeFile = Mock.buildWav(S.DEFAULTS, false, 5000);
    const first = a.panel.startDownload();
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(a.log.opcodes.includes(S.OP.READ) && queue.running.key === 'A');
    const second = b.panel.startDownload();
    await new Promise((r) => setTimeout(r, 5));
    assert.deepStrictEqual([b.log.opcodes, b.panel.busy, queue.running.key], [[], true, 'A']);
    assert.deepStrictEqual([await first, await second], ['pass', 'warn']);
    assert.deepStrictEqual(dir.files, { 'smoke_test_A.wav': a.device.smokeFile, 'smoke_test_B.wav': b.device.smokeFile });
    assert.deepStrictEqual([f.log.picked, f.log.downloads], [1, []]);
    assert.ok(a.text().includes('自检/smoke_test_A.wav'));
});

test('panel: a file with a wrong CRC does not replace the old one', async () => {
    const dir = fakeFolder('x'), f = saver([dir]);
    const p = makePanel(f.folder, '', new S.SerialQueue());
    p.device.o.badCrc = true;
    assert.strictEqual(await p.panel.startDownload(), 'fail');
    assert.deepStrictEqual([dir.files, f.log.downloads], [{}, []]);
});

test('summary of a run on two earphones', () => {
    const sum = (a, b) => S.summarizeRuns([{ name: '耳机 A', outcome: a }, { name: '耳机 B', outcome: b }]);
    assert.deepStrictEqual(sum('pass', 'pass'), { text: '耳机 A:第 1、2 项通过。耳机 B:第 1、2 项通过。', kind: 'good' });
    assert.strictEqual(sum('pass', 'fail').kind, 'bad');
    assert.strictEqual(sum('disconnected', 'pass').kind, 'bad');
    assert.strictEqual(sum('pass', 'offline').kind, 'warn'); // never "all good" with one missing
    assert.strictEqual(sum('warn', 'pass').kind, 'warn');
    for (const o of ['pass', 'warn', 'fail', 'aborted', 'disconnected', 'offline']) assert.ok(!/undefined/.test(sum(o, o).text));
});

test('mock switches for one side', () => {
    const p = new URLSearchParams('smokeNoisyA=1&smokeSilentB=1&smokeRate=7&smokeRateA=9');
    const [a, b, single] = [Mock.fromUrl(p, 'A').o, Mock.fromUrl(p, 'B').o, Mock.fromUrl(p).o];
    assert.deepStrictEqual([a.silent, b.silent, single.silent], [false, true, false]);
    assert.deepStrictEqual([a.noisy, b.noisy], [true, false]);
    assert.deepStrictEqual([a.rate, b.rate, single.rate], [9, 7, 7]);
});

(async () => {
    let failed = 0;
    for (const [name, fn] of tests) {
        try {
            await fn();
            console.log('ok    ' + name);
        } catch (e) {
            failed++;
            console.log('FAIL  ' + name + '\n' + (e.stack || e));
        }
    }
    console.log((tests.length - failed) + ' of ' + tests.length + ' passed');
    process.exit(failed ? 1 : 0);
})();
