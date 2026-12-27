// Smoke test on index.html: one panel for the global openEarable.

$(document).ready(function () {
    if (!$('#smokeCard').length) return;

    const LOG = {
        started: (p) => 'Smoke test started (' + p.sampleRate + ' Hz, ' + (SmokeTest.isChirp(p) ? 'chirp 20-50 Hz' : 'tone ' + p.toneHz + ' Hz') + ')',
        error: (text) => 'Smoke test: ' + text,
        failed: () => 'Smoke test failed',
        passed: () => 'Smoke test passed',
        passedWithWarning: () => 'Smoke test passed with a warning',
        downloadError: (text) => 'Smoke test download: ' + text,
        saved: () => 'Smoke test download: saved',
        crcMismatch: () => 'Smoke test download: CRC32 mismatch'
    };

    const settings = new SmokeTestSettings();
    const folder = new SmokeTestSave.SaveFolder(SmokeTestSave.browserDeps());
    showSaveFolder(folder);
    const queue = new SmokeTest.SerialQueue(refresh);
    const panel = new SmokeTestPanel({
        queue: queue,
        settings: settings,
        suffix: '',
        reconnect: '点 Connect 重新连接',
        folder: folder,
        log: (event, detail, type) => log(LOG[event](detail), type),
        onChange: refresh
    });

    // Other code enables every .is-connect-enabled control (on each battery update), so
    // this is called again after those events.
    function refresh() {
        panel.refresh();
        settings.setDisabled(!panel.canStart);
    }

    $('#smokeRun').on('click', () => panel.startLoopback());

    const params = new URLSearchParams(location.search);
    if (params.get('smokeMock') === '1') {
        const mock = SmokeTestMock.fromUrl(params);
        $('#smokeMockLabel').show().attr('title', mock.describe());
        panel.connectMock(mock);
    } else {
        openEarable.bleManager.subscribeOnConnected(() => panel.connected(openEarable.bleManager));
    }
    openEarable.subscribeBatteryLevelChanged(refresh);
    // the page's own start-up code disables all .is-connect-enabled controls after this
    $(window).on('load', refresh);
    setTimeout(refresh, 0);
});
