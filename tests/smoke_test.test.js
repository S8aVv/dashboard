// Run with: node tests/smoke_test.test.js
const assert = require('assert');
const S = require('../assets/js/SmokeTest.js');
const Mock = require('../assets/js/SmokeTestMock.js');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const bytes = (...b) => new Uint8Array(b);
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, a + ' is not within ' + tol + ' of ' + b);

// ---- encoding

test('command encoding', () => {
    assert.deepStrictEqual(S.encodeStartLoopback(S.DEFAULTS),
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

test('recording analysis', () => {
    const p = S.DEFAULTS;
    const run = (tone) => S.analyzeRecording(S.parseWav(Mock.buildWav(p, tone)).samples, p.sampleRate, p);
    const good = run(true), bad = run(false);
    assert.strictEqual(good.toneDetected, true);
    near(good.ampTone, 16900, 100);
    assert.deepStrictEqual([good.silenceRange, good.toneRange], [[7500, 25000], [37500, 100000]]);
    assert.strictEqual(bad.toneDetected, false);
    near(S.ratioDb(1000, 10), 40, 1e-9);
    assert.ok(Number.isFinite(S.ratioDb(0, 0)));
});

test('tone frequency limit follows the sample rate', () => {
    assert.deepStrictEqual([16000, 50000, 62500, 100000].map(S.maxToneHz), [7200, 22500, 22500, 45000]);
});

test('default amplitude follows the sample rate', () => {
    assert.deepStrictEqual([16000, 50000, 62500, 100000].map(S.defaultAmplitude), [5, 5, 5, 20]);
    assert.strictEqual(S.DEFAULTS.amplitude, S.defaultAmplitude(S.DEFAULTS.sampleRate));
});

test('clipping and weak signal warnings', () => {
    const p50 = S.DEFAULTS, p100 = { ...S.DEFAULTS, sampleRate: 100000, amplitude: 20 };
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
});

test('mock level is like the real device', () => {
    const run = (sampleRate, amplitude) => {
        const p = { ...S.DEFAULTS, sampleRate, amplitude };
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

async function smokeRun(options, timing) {
    const c = connect(options, timing);
    const states = [];
    c.result = await c.client.runLoopback(S.DEFAULTS, (s) => states.push(s));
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
        await assert.rejects(c.client.runLoopback({ ...S.DEFAULTS, ...bad }), (e) => e.code === S.ERR.BAD_PARAM);
    }
    const edge = { ...S.DEFAULTS, silenceMs: 300, toneMs: 400, toneHz: 22500 };
    assert.strictEqual((await c.client.runLoopback(edge)).type, 'result');
});

test('client: no SD card arrives as STATE 1, then STATE 5 with code 2', async () => {
    const states = [];
    await assert.rejects(connect({ error: 2 }).client.runLoopback(S.DEFAULTS, (s) => states.push(s)),
        (e) => e.code === S.ERR.SD && e.message === S.ERROR_TEXT[2]);
    assert.deepStrictEqual(states, [1]);
});

test('client: a recording longer than silence + tone is fine', async () => {
    const c = await smokeRun({});
    assert.strictEqual(c.result.dataBytes, 200000 + 6 * 3072 * 2);
    assert.deepStrictEqual([c.result.flags, c.transfer.crcOk], [15, true]);
    const wav = S.parseWav(c.transfer.bytes);
    assert.deepStrictEqual(S.analyzeRecording(wav.samples, wav.sampleRate, S.DEFAULTS).toneRange, [37500, 100000]);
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

test('file names tell the earphones apart', () => {
    const d = new Date(2026, 11, 5, 7, 8, 9);
    assert.strictEqual(S.recordingFileName([], d), 'smoke_test_20261205_070809.wav');
    assert.strictEqual(S.recordingFileName(['A', 'OpenEarable-12/3 x'], d), 'smoke_test_A_OpenEarable-12-3-x_20261205_070809.wav');
    assert.strictEqual(S.recordingFileName(['B', ''], d), 'smoke_test_B_20261205_070809.wav');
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
    const p = new URLSearchParams('smokeSilentB=1&smokeRate=7&smokeRateA=9');
    const [a, b, single] = [Mock.fromUrl(p, 'A').o, Mock.fromUrl(p, 'B').o, Mock.fromUrl(p).o];
    assert.deepStrictEqual([a.silent, b.silent, single.silent], [false, true, false]);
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
