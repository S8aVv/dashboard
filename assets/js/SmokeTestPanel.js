// Smoke test panel for one earphone, and the settings next to it. Used by index.html (one panel)
// and dual.html (one panel per earphone, element ids end in A or B). No jQuery: dual.html has none.

const { SmokeTestPanel, SmokeTestSettings, showSaveFolder } = (function () {
    'use strict';

    const S = SmokeTest;
    const UNSUPPORTED_TEXT = '固件不支持 Smoke Test,请烧录新固件';
    const STATE_TEXT = { 1: '正在录音(静音段)…', 2: '正在播放并录音…', 3: '正在检查 SD 卡上的文件…', 4: '正在读取结果…' };
    const NOTE_COLORS = { good: '#77F2A1', bad: '#f27777', warn: '#e0f277' };
    const ROW_LOOKS = {
        idle: ['未运行', '#e9ecef', '#495057'],
        wait: ['排队中', '#fff3cd', '#664d03'],
        run: ['进行中', '#e7f1ff', '#084298'],
        pass: ['通过', '#d1e7dd', '#0f5132'],
        fail: ['失败', '#f8d7da', '#842029']
    };

    const isUserStop = (e) => e.kind === 'aborted';
    const errorText = (e) => (e && e.message) || String(e);
    const num = (v) => Math.round(v).toLocaleString('en-US');
    const seconds = (ms) => ms < 60000 ? (ms / 1000).toFixed(1) + ' 秒'
        : Math.floor(ms / 60000) + ' 分 ' + Math.floor(ms % 60000 / 1000) + ' 秒';

    const signalName = (params) => S.isChirp(params) ? 'chirp' : '测试音';

    function progressText(p) {
        const kbps = p.elapsedMs > 0 ? (p.received - p.resumedFrom) / p.elapsedMs : 0;
        const left = kbps > 0 ? (p.size - p.received) / kbps : 0;
        return num(p.received) + ' / ' + num(p.size) + ' 字节,' + kbps.toFixed(1) + ' kB/s,已用 ' + seconds(p.elapsedMs) +
            (p.received < p.size && p.elapsedMs > 1000 && kbps > 0 ? ',剩余约 ' + seconds(left) : '') +
            (p.resumedFrom ? ',从 ' + num(p.resumedFrom) + ' 字节处继续' : '') +
            (p.resumes ? ',重试 ' + p.resumes + ' 次' : '');
    }

    function transferSummary(r) {
        const hex = (v) => v.toString(16).toUpperCase().padStart(8, '0');
        return progressText({ received: r.size, size: r.size, elapsedMs: r.elapsedMs, resumes: r.resumes, resumedFrom: r.resumedFrom }) +
            ',每包 ' + r.payload + ' 字节。CRC32 ' +
            (r.crcOk ? '一致(' + hex(r.crcActual) + ')' : '不一致(设备 ' + hex(r.crcExpected) + ',电脑 ' + hex(r.crcActual) + '),文件未保存');
    }

    // Min / max envelope; the measured parts are drawn in colour, the skipped parts in grey.
    // Centred and scaled without the microphone's start-up, which is far larger than the chirp.
    function drawWave(canvas, wav, a, params) {
        const scale = window.devicePixelRatio || 1;
        const w = canvas.clientWidth, h = canvas.clientHeight;
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        const g = canvas.getContext('2d');
        g.scale(scale, scale);
        const s = wav.samples, axis = 16, mid = (h - axis) / 2;
        if (!s.length || w < 1) return;
        const start = a.silenceRange[0] < s.length ? a.silenceRange[0] : 0;
        let min = 32767, max = -32768;
        for (let i = start; i < s.length; i++) {
            if (s[i] < min) min = s[i];
            if (s[i] > max) max = s[i];
        }
        const centre = (min + max) / 2, half = Math.max(1, (max - min) / 2);
        const yOf = (v) => mid - Math.max(-1, Math.min(1, (v - centre) / half)) * (mid - 2);
        for (let x = 0; x < w; x++) {
            const from = Math.floor(x * s.length / w);
            const to = Math.max(from + 1, Math.floor((x + 1) * s.length / w));
            let lo = 32767, hi = -32768;
            for (let i = from; i < to && i < s.length; i++) {
                if (s[i] < lo) lo = s[i];
                if (s[i] > hi) hi = s[i];
            }
            const inside = (r) => from >= r[0] && from < r[1];
            g.fillStyle = inside(a.toneRange) ? '#77F2A1' : inside(a.silenceRange) ? '#e0f277' : '#85838f';
            g.fillRect(x, yOf(hi), 1, Math.max(1, yOf(lo) - yOf(hi)));
        }
        const total = s.length / wav.sampleRate;
        const toneX = params.silenceMs / 1000 / total * w;
        g.fillStyle = 'rgba(255,255,255,0.6)';
        g.fillRect(toneX, 0, 1, h - axis);
        g.font = '11px sans-serif';
        g.fillStyle = '#b0b0b0';
        g.fillText('0', 0, h - 3);
        g.fillText((params.silenceMs / 1000) + ' 秒 开始播放', toneX + 3, h - 3);
        g.textAlign = 'right';
        g.fillText(total.toFixed(2) + ' 秒', w, h - 3);
        g.textAlign = 'left';
    }

    function showNote(el, text, kind) {
        el.textContent = text;
        el.style.color = NOTE_COLORS[kind] || '#b0b0b0';
    }

    // The line that shows where recordings are saved, one per page. folder: SmokeTestSave.SaveFolder
    function showSaveFolder(folder) {
        const text = document.getElementById('smokeFolder'), button = document.getElementById('smokeFolderChange');
        const show = () => {
            button.style.display = folder.supported ? '' : 'none';
            button.textContent = folder.name ? '更改文件夹' : '选择文件夹';
            text.textContent = !folder.supported ? '这个浏览器不能覆盖旧文件:再次下载时,文件名后面可能会加“(1)”。'
                : folder.name ? '录音保存到文件夹“' + folder.name + '”,每次覆盖旧文件。'
                    // Chrome refuses the Downloads folder itself
                    : '下载录音前要选择保存文件夹。浏览器不允许直接选“下载”文件夹,请在里面选择或新建一个文件夹。';
        };
        folder.onChange = show;
        button.addEventListener('click', () => folder.change());
        show();
    }

    // ---------------------------------------------------------------- settings

    class SmokeTestSettings {
        constructor() {
            this.amplitudeEdited = false; // the user chose an amplitude: keep it when the rate changes
            const el = this.el = (id) => document.getElementById(id);
            const d = S.DEFAULTS;
            el('smokeRate').value = String(d.sampleRate);
            el('smokeSignal').value = 'chirp';
            el('smokeTone').value = S.TONE_DEFAULTS.toneHz;
            el('smokeGain').value = d.gain;
            el('smokeTone').min = S.LIMITS.minToneHz;
            this._signalChanged();
            el('smokeSignal').addEventListener('change', () => this._signalChanged());
            el('smokeRate').addEventListener('change', () => this._rateChanged());
            el('smokeAmplitude').addEventListener('input', () => {
                // typing the default value again (or clearing the field) goes back to following the rate
                const v = el('smokeAmplitude').value;
                this.amplitudeEdited = v !== '' && Number(v) !== this._defaultAmplitude;
            });
        }

        get _chirp() { return this.el('smokeSignal').value === 'chirp'; }

        get _defaultAmplitude() { return S.defaultAmplitude(Number(this.el('smokeRate').value), this._chirp ? 0 : S.TONE_DEFAULTS.toneHz); }

        // Durations and amplitude go back to the defaults of the new signal: the amplitude of the
        // chirp would be far too loud for a tone. Only a tone has a frequency.
        _signalChanged() {
            const chirp = this._chirp, d = chirp ? S.DEFAULTS : S.TONE_DEFAULTS;
            this.el('smokeToneField').style.display = chirp ? 'none' : '';
            this.el('smokeToneMs').min = chirp ? S.LIMITS.minChirpMs : S.LIMITS.minToneMs;
            this.el('smokeToneMs').value = d.toneMs;
            this.el('smokeSilenceMs').min = chirp ? S.LIMITS.minChirpSilenceMs : S.LIMITS.minSilenceMs;
            this.el('smokeSilenceMs').value = d.silenceMs;
            this.amplitudeEdited = false;
            this._rateChanged();
        }

        // The highest tone frequency and the default amplitude depend on the sample rate.
        _rateChanged() {
            const rate = Number(this.el('smokeRate').value);
            this.el('smokeTone').max = S.maxToneHz(rate);
            if (!this.amplitudeEdited) this.el('smokeAmplitude').value = this._defaultAmplitude;
            this.el('smokeRateHint').textContent = this._chirp ? S.CHIRP_100K_TEXT
                : '100 kHz 为实验性:均衡器不起作用,默认音量已相应调高到 20%。';
            this.el('smokeRateHint').style.display = rate === 100000 ? '' : 'none';
        }

        setDisabled(disabled) {
            ['smokeRate', 'smokeSignal', 'smokeTone', 'smokeSilenceMs', 'smokeToneMs', 'smokeGain', 'smokeAmplitude']
                .forEach((id) => { this.el(id).disabled = disabled; });
        }

        // Throws an Error with a readable message when a value is outside the input's min / max.
        read() {
            const read = (id, label) => {
                const el = this.el(id);
                const v = Number(el.value);
                if (el.value === '' || !Number.isInteger(v) || v < Number(el.min) || v > Number(el.max)) {
                    throw new Error(label + '应为 ' + el.min + ' 到 ' + el.max + ' 的整数');
                }
                return v;
            };
            return {
                sampleRate: Number(this.el('smokeRate').value),
                toneHz: this._chirp ? 0 : read('smokeTone', '单音频率'),
                silenceMs: read('smokeSilenceMs', '静音时长'),
                toneMs: read('smokeToneMs', '信号时长'),
                gain: read('smokeGain', '麦克风增益'),
                amplitude: read('smokeAmplitude', '音量')
            };
        }

        // For a recording that was not made in this page session: assume the chirp, with the
        // durations entered here if they are valid and meant for the chirp, else the default ones.
        assumed() {
            try {
                const p = this.read();
                if (S.isChirp(p)) return p;
            } catch (e) { /* use the defaults */ }
            return S.DEFAULTS;
        }
    }

    // ---------------------------------------------------------------- one earphone

    class SmokeTestPanel {
        // options:
        //   queue       SerialQueue, shared by all panels of the page
        //   settings    SmokeTestSettings, shared by all panels of the page
        //   suffix      end of the element ids, also the key in the queue ('' or 'A' / 'B')
        //   reconnect   what to do to connect again, e.g. '点 Connect 重新连接'
        //   folder      SmokeTestSave.SaveFolder, shared by all panels of the page
        //   log         (event, detail, type) => void
        //   usedBy      (deviceId) => name of another panel that has this device, or '' (optional)
        //   blocked     () => true while tests must not start (optional)
        //   onChange    called when ready changes
        constructor(options) {
            this.o = Object.assign({ usedBy: () => '', blocked: () => false }, options);
            this.key = this.o.suffix;
            this.client = null;
            this.ready = false;         // connected and subscribed, or mock mode
            this.device = null;
            this.deviceId = undefined;  // the earphone connected last
            this.preparing = false;     // asking for the folder before a download
            // { params, result } of the last loopback test in this page session. result is null when
            // the test began but no result arrived.
            this.lastRun = null;
            this.partial = null;        // what an interrupted download left, see SmokeTestClient.download
            // kept as single functions, so subscribing again after a reconnect adds no duplicates
            this._onStatus = (event) => { if (this.client) this.client.handleStatus(copyBytes(event)); };
            this._onData = (event) => { if (this.client) this.client.handleData(copyBytes(event)); };
            this._onLinkLost = (event) => { if (event.target === this.device) this.linkLost(); };

            this.resetRows();
            this.note('连接耳机后可以运行');
            this.el('smokeDownload').addEventListener('click', () => this.startDownload());
            this.el('smokeAbort').addEventListener('click', () => this.abort());
        }

        el(id) { return document.getElementById(id + this.o.suffix); }

        get busy() { return this.o.queue.has(this.key); }

        get canStart() { return this.ready && !this.busy && !this.preparing && !this.o.blocked(); }

        refresh() {
            this.el('smokeRun').disabled = this.el('smokeDownload').disabled = !this.canStart;
            this.el('smokeAbort').disabled = !(this.ready && this.busy);
        }

        // ---- display

        note(text, kind) { showNote(this.el('smokeNote'), text, kind); }

        row(name, state, detail) {
            const chip = this.el('smokeState' + name), look = ROW_LOOKS[state];
            chip.textContent = look[0];
            chip.style.backgroundColor = look[1];
            chip.style.color = look[2];
            this.el('smokeDetail' + name).textContent = detail || '';
        }

        resetRows() {
            ['Audio', 'Sd', 'Ble'].forEach((n) => this.row(n, 'idle', ''));
            this.progress(0);
            this.hideCheck();
        }

        hideCheck() { this.el('smokeCheck').style.display = 'none'; }

        progress(fraction) {
            this.el('smokeBleProgress').style.width = (100 * Math.min(1, fraction)).toFixed(1) + '%';
        }

        // Shows progress at most 10 times a second.
        progressReporter() {
            let last = 0;
            return (p) => {
                const now = Date.now();
                if (now - last < 100 && p.received < p.size) return;
                last = now;
                this.progress(p.size ? p.received / p.size : 1);
                this.row('Ble', 'run', progressText(p));
            };
        }

        // Returns true when there is a warning to look at.
        showLoopbackResult(r, params) {
            const tone = (r.flags & S.FLAG.TONE) !== 0;
            this.row('Audio', tone ? 'pass' : 'fail',
                (tone ? '' : '没有检测到' + (S.isChirp(params) ? ' chirp' : '测试音') + '。' + S.notDetectedHint(r, params)) +
                (S.isChirp(params) ? '28–38 Hz 段幅度 ' : params.toneHz + ' Hz 测试音幅度 ') + num(r.ampTone) +
                ',静音段 ' + num(r.ampSilence) + ',信噪比 ' + S.ratioDb(r.ampTone, r.ampSilence).toFixed(1) + ' dB。' +
                'RMS ' + num(r.rmsTone) + ' / ' + num(r.rmsSilence) + ',峰值 ' + num(r.peak) + '。');
            const warnings = S.loopbackWarnings(r, params);
            if (warnings.length) {
                const line = this.el('smokeDetailAudio').appendChild(document.createElement('div'));
                line.textContent = '警告:' + warnings.join(';') + '。';
                line.style.color = NOTE_COLORS.warn;
                line.style.fontWeight = '600';
            }

            const problems = [];
            if (!(r.flags & S.FLAG.HEADER)) problems.push('文件不存在或 WAV 文件头无效');
            if (!(r.flags & S.FLAG.SIZE)) problems.push('数据量不足');
            if (!(r.flags & S.FLAG.NONZERO)) problems.push('数据全为零');
            const duration = r.sampleRate ? (r.dataBytes / 2 / r.sampleRate).toFixed(2) : '–';
            this.row('Sd', problems.length ? 'fail' : 'pass',
                (problems.length ? problems.join(',') + '。' : '文件头有效,大小正常,数据非零。') +
                '音频数据 ' + num(r.dataBytes) + ' 字节,' + duration + ' 秒,' + num(r.sampleRate) + ' Hz。');
            return warnings.length > 0;
        }

        showLoopbackError(e) {
            if (e.code === S.ERR.SD || e.code === S.ERR.FILE_CHECK) {
                this.row('Audio', 'idle', '没有得到测量结果。');
                this.row('Sd', 'fail', errorText(e));
            } else {
                this.row('Audio', 'fail', errorText(e));
                this.row('Sd', 'idle', '');
            }
        }

        // run: the lastRun that made the recording, or null when this page does not know it.
        // Returns true when the browser agrees with the firmware (without a result of the
        // firmware: when it found the signal).
        showCrossCheck(bytes, run) {
            const params = run ? run.params : this.o.settings.assumed();
            const fw = run && run.result;
            const chirp = S.isChirp(params);
            this.el('smokeCheck').style.display = '';
            const table = this.el('smokeCheckTable'), text = this.el('smokeCheckText'), canvas = this.el('smokeWave');
            let wav, a;
            try {
                wav = S.parseWav(bytes);
                a = S.analyzeRecording(wav.samples, wav.sampleRate, params);
            } catch (e) {
                table.textContent = '';
                text.textContent = '无法分析下载的文件:' + errorText(e);
                canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
                return false;
            }
            const fwTone = fw ? (fw.flags & S.FLAG.TONE) !== 0 : a.toneDetected;
            const yes = (v) => v ? '是' : '否';
            const rows = [
                ['', '固件', '电脑'],
                // the firmware reports the two outer sections only on USB serial
                ...(chirp ? [
                    ['20–28 Hz 段幅度', '–', num(a.sections[0])],
                    ['28–38 Hz 段幅度(判定)', fw && num(fw.ampTone), num(a.ampTone)],
                    ['38–50 Hz 段幅度', '–', num(a.sections[2])]
                ] : [['测试音幅度', fw && num(fw.ampTone), num(a.ampTone)]]),
                ['静音段幅度', fw && num(fw.ampSilence), num(a.ampSilence)],
                ['信噪比(dB)', fw && S.ratioDb(fw.ampTone, fw.ampSilence).toFixed(1), S.ratioDb(Math.round(a.ampTone), Math.round(a.ampSilence)).toFixed(1)], // rounded like the firmware's values
                ['RMS ' + signalName(params) + ' / 静音', fw && num(fw.rmsTone) + ' / ' + num(fw.rmsSilence), num(a.rmsTone) + ' / ' + num(a.rmsSilence)],
                [chirp ? '检测到 chirp' : '检测到测试音', yes(fwTone), yes(a.toneDetected)]
            ].map((r) => fw ? r : [r[0], r[2]]);
            table.textContent = '';
            rows.forEach((r) => {
                const tr = table.appendChild(document.createElement('tr'));
                r.forEach((c, i) => {
                    const td = tr.appendChild(document.createElement('td'));
                    td.textContent = c;
                    td.style.padding = '1px 14px 1px 0';
                    td.style.textAlign = i ? 'right' : 'left';
                });
            });

            const same = fwTone === a.toneDetected;
            let verdict = !run ? '本页没有这份录音的自检记录,不知道它用的是哪种信号:按 chirp(静音 ' + params.silenceMs + ' ms,chirp ' + params.toneMs + ' ms)分析,没有固件结果可比较。'
                : !fw ? '上次自检没有收到固件结果,只有电脑的分析。' : same ? '固件与电脑的结论一致。' : '固件与电脑的结论不一致,请检查录音。';
            if (!chirp && a.ampTone >= S.LIMITS.toneMinAmplitude && Math.abs(a.peakHz / params.toneHz - 1) > 0.005) {
                verdict += '录音中最强的频率是 ' + a.peakHz.toFixed(0) + ' Hz,不是 ' + params.toneHz + ' Hz,播放与录音的采样率可能不一致。';
            }
            text.textContent = verdict;
            drawWave(canvas, wav, a, params);
            return fw ? same : a.toneDetected;
        }

        // ---- actions

        // Both resolve to an outcome (see summarizeRuns), or to null when nothing was started.
        startLoopback() { return this._start(['Audio', 'Sd'], () => this._runLoopback()); }

        // Asks for the folder first, also when the other earphone is still busy: only the click allows it.
        async startDownload() {
            if (!this.canStart) return null;
            let answer;
            this.preparing = true;
            this.o.onChange();
            try {
                answer = await this.o.folder.prepare();
            } finally {
                this.preparing = false;
                this.o.onChange();
            }
            if (!this.ready) return 'disconnected'; // linkLost() has shown it
            if (!answer.ok) {
                this.row('Ble', 'idle', answer.text + ',所以没有开始传输。请再点“下载录音”,或更改文件夹。');
                return 'aborted';
            }
            return this._start(['Ble'], () => this._runDownload());
        }

        async _start(rows, action) {
            if (!this.canStart) return null;
            const queued = this.o.queue.busy;
            if (queued) {
                rows.forEach((n) => this.row(n, 'wait', '等另一只耳机完成后自动开始。'));
                this.note('');
            }
            const outcome = await this.o.queue.add(this.key, async () => {
                try {
                    return await action();
                } catch (e) {
                    console.error('Smoke test:', e);
                    this.note(errorText(e), 'bad');
                    return 'fail';
                }
            });
            if (outcome !== null) return outcome;
            rows.forEach((n) => this.row(n, 'idle', '')); // cancelled while waiting
            if (!this.ready) {
                this.note('蓝牙连接已断开', 'bad');
                return 'disconnected';
            }
            this.note('已中止');
            return 'aborted';
        }

        abort() {
            this.o.queue.cancelWaiting(this.key);
            if (this.busy && this.client) this.client.abort();
        }

        async _runLoopback() {
            this.resetRows();
            let params;
            try {
                params = this.o.settings.read();
            } catch (e) {
                this.note(errorText(e), 'bad');
                return 'fail';
            }
            this.note('');
            // the recording on the card is about to be replaced
            const previousRun = this.lastRun;
            this.lastRun = null;
            this.partial = null;
            this.o.log('started', params);

            let result;
            const quietAt = Date.now() + params.silenceMs + params.toneMs + S.TIMING.playbackMarginMs;
            this.row('Audio', 'run', '正在启动…');
            this.row('Sd', 'run', '等待录音结束…');
            try {
                result = await this.client.runLoopback(params, (state) => {
                    this.lastRun = { params: params, result: null };
                    this.row('Audio', 'run', STATE_TEXT[state] || '');
                });
            } catch (e) {
                // refused by the earphone: the recording of the run before is still there
                if (!this.lastRun && e.kind === 'device') this.lastRun = previousRun;
                if (isUserStop(e)) {
                    this.resetRows();
                    this.note('已中止');
                } else {
                    this.showLoopbackError(e);
                    this.note('自检未通过', 'bad');
                }
                this.o.log('error', errorText(e), isUserStop(e) ? 'WARNING' : 'ERROR');
                if (e.kind === 'disconnected') {
                    // The earphone finishes its test without the link: keep the next one in the
                    // queue waiting until the signal must have ended.
                    await new Promise((r) => setTimeout(r, Math.max(0, quietAt - Date.now())));
                }
                return isUserStop(e) || e.kind === 'disconnected' ? e.kind : 'fail';
            }
            this.lastRun = { params: params, result: result };
            const warned = this.showLoopbackResult(result, params);
            if ((result.flags & 0x0F) !== 0x0F) {
                this.note('自检未通过', 'bad');
                this.o.log('failed', '', 'ERROR');
                return 'fail';
            }
            this.row('Ble', 'idle', '需要时点“下载录音”,通过蓝牙把录音传到电脑(约 ' + num(result.dataBytes / 1000) +
                ' kB,至少需要 ' + seconds(result.dataBytes / S.TIMING.linkBytesPerMs) + ')。');
            this.note('第 1、2 项通过' + (warned ? ',但第 1 项有警告' : '') + '。录音可以用第 3 项的“下载录音”按钮通过蓝牙下载', warned ? 'warn' : 'good');
            this.o.log(warned ? 'passedWithWarning' : 'passed', '', warned ? 'WARNING' : 'SUCCESS');
            return warned ? 'warn' : 'pass';
        }

        // Adds to a transfer error how much arrived and what to do next.
        _transferErrorText(e) {
            const p = this.partial;
            const got = p ? ',已收到 ' + num(p.next) + ' / ' + num(p.size) + ' 字节(' + Math.floor(100 * p.next / p.size) + '%)' : '';
            const next = p ? ',会从断开处继续。' : '。';
            if (e.kind === 'disconnected') return errorText(e) + got + '。请等几秒,' + this.o.reconnect + ',再点“下载录音”' + next;
            return p ? errorText(e) + got + '。再点“下载录音”' + next : errorText(e);
        }

        async _runDownload() {
            this.note('');
            this.hideCheck();
            this.row('Ble', 'run', '正在打开文件…');
            const run = this.lastRun;
            let r;
            try {
                r = await this.client.download({
                    partial: this.partial,
                    expectedSize: run ? (run.result ? run.result.dataBytes : S.expectedFileBytes(run.params)) : 0,
                    onProgress: this.progressReporter()
                });
            } catch (e) {
                // interrupted: the next download continues there
                if (e.partial) this.partial = e.partial;
                this.row('Ble', isUserStop(e) ? 'idle' : 'fail', this._transferErrorText(e));
                this.note(isUserStop(e) ? '已中止' : '录音没有下载完', isUserStop(e) ? '' : 'bad');
                this.o.log('downloadError', errorText(e), isUserStop(e) ? 'WARNING' : 'ERROR');
                return isUserStop(e) || e.kind === 'disconnected' ? e.kind : 'fail';
            }
            this.partial = null;
            this.row('Ble', r.crcOk ? 'pass' : 'fail', transferSummary(r));
            if (r.crcOk) {
                const saved = await this.o.folder.save(r.bytes, S.recordingFileName(this.key));
                const line = this.el('smokeDetailBle').appendChild(document.createElement('div'));
                line.textContent = saved.text;
                if (saved.failed) line.style.color = NOTE_COLORS.warn;
            }
            this.o.log(r.crcOk ? 'saved' : 'crcMismatch', '', r.crcOk ? 'SUCCESS' : 'ERROR');

            const agrees = this.showCrossCheck(r.bytes, run);
            if (!r.crcOk) {
                this.note('蓝牙传输未通过', 'bad');
                return 'fail';
            }
            if (!agrees) {
                this.note(run && run.result ? '录音已保存到电脑,但电脑复核的结论不同,请看下方' : '录音已保存到电脑,但没有检测到测试信号,请看下方', 'warn');
                return 'warn';
            }
            this.note('录音已保存到电脑', 'good');
            return 'pass';
        }

        // ---- connection

        _setReady(ready) {
            this.ready = ready;
            this.o.onChange();
        }

        // Results and an interrupted download stay, for the same earphone reconnecting.
        linkLost() {
            const wasBusy = this.busy;
            this.ready = false;
            this.device = null;
            this.o.queue.cancelWaiting(this.key);
            if (this.client) this.client.disconnected();
            if (!wasBusy) this.note('连接耳机后可以运行');
            this.o.onChange();
        }

        // Forgets everything about the previous earphone when another one is connected.
        _selectDevice(id) {
            if (this.deviceId === id) return;
            this.deviceId = id;
            this.lastRun = null;
            this.partial = null;
            this.resetRows();
        }

        // ble: the BLEManager of this earphone, just connected
        async connected(ble) {
            const service = SERVICES.SMOKE_TEST_SERVICE, chars = service.CHARACTERISTICS;
            const device = this.device = ble.device;
            device.addEventListener('gattserverdisconnected', this._onLinkLost);
            this._selectDevice(device.id);
            this._setReady(false);
            const other = this.o.usedBy(device.id);
            if (other) {
                this.note('这只耳机已经连接在' + other + '上,请选择另一只', 'bad');
                return;
            }
            this.note('正在准备…');
            this.client = new S.SmokeTestClient({
                write: (bytes) => ble.writeCharacteristic(service.UUID, chars.CONTROL_CHARACTERISTIC.UUID, bytes),
                isConnected: () => !!(ble.device && ble.device.gatt.connected)
            });
            try {
                await ble.subscribeCharacteristicNotifications(service.UUID, chars.STATUS_CHARACTERISTIC.UUID, this._onStatus);
                await ble.subscribeCharacteristicNotifications(service.UUID, chars.DATA_CHARACTERISTIC.UUID, this._onData);
                if (this.device !== device) return; // the link was lost meanwhile
                this.note('');
                this._setReady(true);
            } catch (e) {
                if (this.device !== device) return;
                if (e && e.name === 'NotFoundError') {
                    this.note(UNSUPPORTED_TEXT, 'warn');
                } else {
                    console.warn('Smoke test: subscribing failed', e);
                    this.note('无法使用 Smoke Test:' + errorText(e) + '。请断开后重新连接', 'bad');
                }
            }
        }

        // mock: a SmokeTestMock.Device
        connectMock(mock) {
            const connect = () => {
                this.client = new S.SmokeTestClient(mock);
                this._setReady(true);
            };
            mock.onStatus = (bytes) => this.client.handleStatus(bytes);
            mock.onData = (bytes) => this.client.handleData(bytes);
            mock.onDisconnected = () => this.linkLost();
            mock.onReconnected = () => {
                connect();
                this.note('模拟耳机已重新连接');
            };
            this.note('');
            connect();
        }
    }

    function copyBytes(event) {
        const v = event.target.value;
        return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
    }

    SmokeTestPanel.showNote = showNote;
    return { SmokeTestPanel, SmokeTestSettings, showSaveFolder };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = { SmokeTestPanel };
