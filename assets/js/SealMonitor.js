// Ear-seal monitor based on the in-ear pressure sensor.
//
// Rule: the pressure in the ear canal during the first second is the
// baseline.
//  - Pressure rising above the baseline means the earphone was pushed in and
//    the canal held the pressure: only a sealed canal can do that, so a rise
//    confirms the seal. After the push the baseline is taken again, because
//    the resting pressure usually ends up slightly different.
//  - Pressure dropping below the baseline means the earphone moved outward;
//    that asks the user to re-seat it.
//
// The baseline is taken when pressure data starts to arrive, when a recording
// starts, and when the user presses the re-baseline button.

class SealDetector {
    constructor() {
        this.windowMs = 4000;   // length of the evaluation window
        this.fastTau = 0.12;    // s, removes sensor noise above ~1.5 - 3 Hz
        this.slowTau = 1.0;     // s, removes drift (weather, temperature)
        this.reset();
    }

    reset() {
        this.lastT = null;
        this.fast = null;
        this.slow = null;
        this.settleUntil = null;
        this.samples = [];      // {t, v}: band-passed pressure in Pa
    }

    // t: timestamp in ms, p: pressure in Pa
    push(t, p) {
        if (!isFinite(p) || p <= 0) return;
        if (this.lastT === null || t < this.lastT || t - this.lastT > 1000) {
            // first sample, or the stream was interrupted: start over
            this.reset();
            this.fast = p;
            this.slow = p;
            this.lastT = t;
            this.settleUntil = t + 1500;
            return;
        }
        const dt = (t - this.lastT) / 1000;
        this.lastT = t;
        if (dt <= 0) return;
        this.fast += (p - this.fast) * (1 - Math.exp(-dt / this.fastTau));
        this.slow += (p - this.slow) * (1 - Math.exp(-dt / this.slowTau));
        if (t < this.settleUntil) return;
        this.samples.push({ t: t, v: this.fast - this.slow });
        while (this.samples.length && t - this.samples[0].t > this.windowMs) {
            this.samples.shift();
        }
    }

    // true once the window holds enough data to judge
    ready() {
        if (this.samples.length < 20) return false;
        const span = this.samples[this.samples.length - 1].t - this.samples[0].t;
        return span >= this.windowMs * 0.75;
    }

    // RMS of the band-passed pressure over the window, in Pa
    rms() {
        if (!this.samples.length) return 0;
        let sum = 0;
        for (const s of this.samples) sum += s.v * s.v;
        return Math.sqrt(sum / this.samples.length);
    }
}

const SEAL_STORAGE_KEY = 'sealMonitorSettings';
const SEAL_DEFAULT_DEV_THRESHOLD = 30; // Pa, provisional until measured
const SEAL_BASELINE_MS = 1000;        // the first second is the baseline
const SEAL_DEV_HOLD_MS = 300;         // ignore single outliers
const SEAL_SETTLE_MS = 1500;          // wait after a push before re-baselining
const SEAL_STALE_MS = 1500;           // no pressure data this long -> idle

const sealState = {
    detector: new SealDetector(),
    devThreshold: SEAL_DEFAULT_DEV_THRESHOLD,
    lastDataAt: 0,
    active: false,
    baseStart: null,            // device timestamp of the first sample
    baseSum: 0,
    baseCount: 0,
    baseline: null,             // Pa, mean of the first second
    devMin: 0,                  // most negative deviation since the baseline
    devOverSince: null,
    devAlarm: false,
    pushPeak: 0,                // largest pressure rise seen (Pa), kept across re-baselines
    pushActive: false,
    rebaseAt: null              // device timestamp at which to re-take the baseline
};

function sealLoadSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(SEAL_STORAGE_KEY) || '{}');
        if (saved.devThreshold > 0) sealState.devThreshold = saved.devThreshold;
    } catch (e) { /* page works without stored settings */ }
}

function sealSaveSettings() {
    try {
        localStorage.setItem(SEAL_STORAGE_KEY, JSON.stringify({
            devThreshold: sealState.devThreshold
        }));
    } catch (e) { /* ignore */ }
}

function sealShow(kind, title, detail) {
    const colors = {
        idle: ['#e9ecef', '#495057'],
        wait: ['#e7f1ff', '#084298'],
        good: ['#d1e7dd', '#0f5132'],
        bad: ['#f8d7da', '#842029']
    };
    const c = colors[kind] || colors.idle;
    $('#sealStatus').css({ 'background-color': c[0], 'color': c[1] });
    $('#sealStatusTitle').text(title);
    $('#sealStatusDetail').text(detail || '');
}

function sealUpdateNumbers(dev) {
    $('#sealDev').text(dev === null ? '–' : dev.toFixed(1));
    $('#sealPush').text(sealState.pushPeak > 0 ? '+' + sealState.pushPeak.toFixed(0) : '–');
    const pct = dev === null ? 0 : Math.min(100, 50 * Math.abs(dev) / sealState.devThreshold);
    $('#sealBar').css({
        'width': pct + '%',
        'background-color': sealState.devAlarm ? '#dc3545' : '#32CD32'
    });
}

// Forget the baseline; the next second of data becomes the new one.
function sealBaselineBegin(keepPush) {
    sealState.baseStart = null;
    sealState.baseSum = 0;
    sealState.baseCount = 0;
    sealState.baseline = null;
    sealState.devMin = 0;
    sealState.devOverSince = null;
    sealState.devAlarm = false;
    sealState.pushActive = false;
    sealState.rebaseAt = null;
    if (keepPush !== true) sealState.pushPeak = 0;
    sealUpdateNumbers(null);
}

function sealOnPressure(timestamp, pressure) {
    if (!isFinite(pressure) || pressure <= 0) return;
    sealState.lastDataAt = Date.now();
    if (!sealState.active) {
        sealState.active = true;
        sealState.detector.reset();
        sealBaselineBegin(false);
    }
    sealState.detector.push(timestamp, pressure);
    $('#sealValue').text(sealState.detector.ready() ? sealState.detector.rms().toFixed(1) : '–');

    if (sealState.baseline === null) {
        if (sealState.baseStart === null) sealState.baseStart = timestamp;
        sealState.baseSum += pressure;
        sealState.baseCount++;
        if (timestamp - sealState.baseStart >= SEAL_BASELINE_MS && sealState.baseCount >= 5) {
            sealState.baseline = sealState.baseSum / sealState.baseCount;
        }
        sealShow('wait', '正在取基线…', '以第 1 秒的耳道气压作为基线。');
        return;
    }

    // lightly smoothed pressure, so one noisy sample cannot trigger the alarm
    const smooth = sealState.detector.fast !== null ? sealState.detector.fast : pressure;
    const dev = smooth - sealState.baseline;
    const thr = sealState.devThreshold;

    if (dev > thr) {
        // pushed in: the canal holds pressure, which confirms the seal
        sealState.pushActive = true;
        sealState.rebaseAt = null;
        sealState.devOverSince = null;
        sealState.devAlarm = false;
        if (dev > sealState.pushPeak) sealState.pushPeak = dev;
        sealUpdateNumbers(dev);
        sealShow('good', '气密良好', '按压使耳道气压上升 +' + dev.toFixed(0) + ' Pa,说明耳道是密闭的。');
        return;
    }
    if (sealState.pushActive) {
        // push released: let the pressure settle, then take a new baseline
        sealState.pushActive = false;
        sealState.rebaseAt = timestamp + SEAL_SETTLE_MS;
    }
    if (sealState.rebaseAt !== null) {
        if (timestamp >= sealState.rebaseAt) {
            sealBaselineBegin(true);
        } else {
            sealUpdateNumbers(dev);
            sealShow('good', '气密良好', '按压已松开,等气压稳定后重新取基线。');
        }
        return;
    }

    if (dev < sealState.devMin) sealState.devMin = dev;
    if (dev < -thr) {
        if (sealState.devOverSince === null) sealState.devOverSince = timestamp;
        if (timestamp - sealState.devOverSince >= SEAL_DEV_HOLD_MS) sealState.devAlarm = true;
    } else {
        sealState.devOverSince = null;
    }
    sealUpdateNumbers(dev);
    if (sealState.devAlarm) {
        sealShow('bad', '可能已松动,请重新佩戴',
            '耳道气压比基线低了最多 ' + (-sealState.devMin).toFixed(0) + ' Pa,超过阈值 ' + thr + ' Pa。戴好后点"重新取基线"。');
    } else if (sealState.pushPeak > 0) {
        sealShow('good', '气密良好', '已确认密闭(按压时气压上升过 +' + sealState.pushPeak.toFixed(0) + ' Pa)。当前相对基线 ' + dev.toFixed(1) + ' Pa。');
    } else {
        sealShow('good', '气压稳定', '相对基线 ' + dev.toFixed(1) + ' Pa。轻按一下耳机可以确认是否密闭。');
    }
}

function sealTick() {
    if (sealState.active && Date.now() - sealState.lastDataAt > SEAL_STALE_MS) {
        sealState.active = false;
        sealUpdateNumbers(null);
        $('#sealValue').text('–');
        sealShow('idle', '未监测', '气压计没有数据。点"重新取基线"开始。');
    }
}

$(document).ready(function () {
    if (!$('#sealStatus').length) return;
    sealLoadSettings();
    sealUpdateNumbers(null);
    sealShow('idle', '未监测', '连接设备后点"重新取基线"开始。');

    openEarable.sensorManager.subscribeOnSensorDataReceived((sensorData) => {
        if (sensorData.sensorId !== 1 || !sensorData.BARO) return;
        sealOnPressure(sensorData.timestamp, sensorData.BARO.Pressure);
    });

    setInterval(sealTick, 250);

    $('#sealCheckButton').on('click', async function () {
        if (Date.now() - sealState.lastDataAt >= SEAL_STALE_MS) {
            // pressure sensor is off: switch it on at the highest rate offered
            try {
                $('#isPressureSensorEnabled').prop('checked', true);
                $('#pressureSensorSamplingRate').val('30');
                await openEarable.sensorManager.writeSensorConfig(1, 30, 0);
                log('Seal monitor: pressure sensor enabled at 30 Hz');
            } catch (e) {
                sealShow('bad', '无法开启气压计', String(e));
                return;
            }
        }
        sealBaselineBegin(false);
    });

    // a recording starts: its first second becomes the baseline
    $('#startRecordingButton').on('click', function () { sealBaselineBegin(true); });

    $('#sealDevThreshold').val(sealState.devThreshold).on('change', function () {
        const v = parseFloat($(this).val());
        if (v > 0) {
            sealState.devThreshold = v;
            sealSaveSettings();
        } else {
            $(this).val(sealState.devThreshold);
        }
    });
});
