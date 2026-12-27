// Smoke test on dual.html: one panel per earphone, one shared queue. Loaded after dual.js.

const dualSmoke = {
    panels: [],
    queue: null,
    settings: null,

    get busy() { return !!this.queue && this.queue.busy; },

    refresh() {
        if (this.panels.length < 2) return; // still starting
        this.panels.forEach((p) => p.refresh());
        this.settings.setDisabled(this.busy);
        document.getElementById('smokeRunAll').disabled = this.busy || this.panels.some((p) => p.preparing) || !this.panels.some((p) => p.canStart);
        document.getElementById('smokeAbortAll').disabled = !this.busy;
        // a recording session must not start in the middle of a test
        if (this.wasBusy !== this.busy) {
            this.wasBusy = this.busy;
            onDevicesChanged();
        }
    },

    note(text, kind) { SmokeTestPanel.showNote(document.getElementById('smokeNoteAll'), text, kind); },

    async runAll() {
        try {
            this.settings.read();
        } catch (e) {
            this.note(e.message, 'bad');
            return;
        }
        this.note('两只耳机依次测试…');
        // the queue runs them one after the other
        const outcomes = await Promise.all(this.panels.map((p) => p.startLoopback()));
        const summary = SmokeTest.summarizeRuns(this.panels.map((p, i) => ({ name: '耳机 ' + p.key, outcome: outcomes[i] || 'offline' })));
        this.note(summary.text, summary.kind);
    },

    abortAll() {
        this.queue.cancelWaiting();
        this.panels.forEach((p) => p.abort());
    }
};

document.addEventListener('DOMContentLoaded', () => {
    const LOG = {
        started: (p) => '自检开始(' + p.sampleRate + ' Hz,' + (SmokeTest.isChirp(p) ? 'chirp 20–50 Hz' : '测试音 ' + p.toneHz + ' Hz') + ')',
        error: (text) => '自检:' + text,
        failed: () => '自检未通过',
        passed: () => '自检第 1、2 项通过',
        passedWithWarning: () => '自检第 1、2 项通过,但有警告',
        downloadError: (text) => '下载自检录音:' + text,
        saved: () => '自检录音已保存到电脑',
        crcMismatch: () => '下载自检录音:CRC32 不一致'
    };
    const refresh = () => dualSmoke.refresh();
    dualSmoke.queue = new SmokeTest.SerialQueue(refresh);
    dualSmoke.settings = new SmokeTestSettings();
    const folder = new SmokeTestSave.SaveFolder(SmokeTestSave.browserDeps());
    showSaveFolder(folder);

    const panels = earables.map((earable) => {
        const key = earable.key;
        const panel = new SmokeTestPanel({
            queue: dualSmoke.queue,
            settings: dualSmoke.settings,
            suffix: key,
            reconnect: '点“连接耳机 ' + key + '”重新连接',
            folder: folder,
            log: (event, detail, type) => log('耳机 ' + key + ' ' + LOG[event](detail), type),
            // the same earphone on both sides would be tested twice and hide a missing one
            usedBy: (id) => {
                const other = panels.find((p) => p !== panel && p.device && p.device.id === id);
                return other ? '耳机 ' + other.key + ' ' : '';
            },
            blocked: () => session.active,
            onChange: refresh
        });
        document.getElementById('smokeRun' + key).addEventListener('click', () => {
            dualSmoke.note('');
            panel.startLoopback();
        });
        return panel;
    });
    dualSmoke.panels = panels;
    document.getElementById('smokeRunAll').addEventListener('click', () => dualSmoke.runAll());
    document.getElementById('smokeAbortAll').addEventListener('click', () => dualSmoke.abortAll());

    const params = new URLSearchParams(location.search);
    if (params.get('smokeMock') === '1') {
        document.getElementById('smokeMockLabel').hidden = false;
        panels.forEach((p) => {
            if (params.get('smokeOff' + p.key) === '1') return;
            p.connectMock(SmokeTestMock.fromUrl(params, p.key));
        });
    } else {
        earables.forEach((earable, i) => {
            const ble = earable.oe.bleManager;
            ble.subscribeOnConnected(() => panels[i].connected(ble));
        });
    }
    refresh();
});
