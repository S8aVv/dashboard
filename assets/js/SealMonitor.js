// Ear-seal (air-tightness) monitor based on the in-ear pressure sensor.
//
// A sealed ear canal is a closed cavity: heartbeat, swallowing, jaw movement
// and steps make the pressure inside it fluctuate. With a leak the canal is
// connected to the outside and those fluctuations disappear, leaving only the
// sensor's own noise. The monitor measures the size of the fluctuation in a
// band of roughly 0.3 - 3 Hz and compares it to the noise floor measured with
// the earphone in free air.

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
const SEAL_DEFAULT_THRESHOLD = 4.0;   // Pa RMS, provisional until calibrated
const SEAL_LEAK_HOLD_MS = 8000;       // below threshold this long -> warn
const SEAL_DEFAULT_DEV_THRESHOLD = 30; // Pa, provisional until measured
const SEAL_BASELINE_MS = 1000;        // first second of a recording
const SEAL_DEV_HOLD_MS = 300;         // ignore single outliers
const SEAL_STALE_MS = 1500;           // no pressure data this long -> idle

const sealState = {
    detector: new SealDetector(),
    threshold: SEAL_DEFAULT_THRESHOLD,
    noise: null,                // Pa RMS measured in free air
    lastDataAt: 0,
    lastSealedAt: 0,
    startedAt: 0,
    mode: 'idle',               // idle | monitor | calibrating | checking
    modeUntil: 0,
    modeValues: [],
    weEnabledSensor: false,
    // deviation from the pressure at the start of a recording
    devThreshold: SEAL_DEFAULT_DEV_THRESHOLD,
    recording: false,
    baseStart: null,            // device timestamp of the first sample
    baseSum: 0,
    baseCount: 0,
    baseline: null,             // Pa, mean of the first second
    devMax: 0,
    devOverSince: null,
    devAlarm: false
};

function sealLoadSettings() {
    try {
        const saved = JSON.parse(localStorage.getItem(SEAL_STORAGE_KEY) || '{}');
        if (saved.threshold > 0) sealState.threshold = saved.threshold;
        if (saved.noise > 0) sealState.noise = saved.noise;
        if (saved.devThreshold > 0) sealState.devThreshold = saved.devThreshold;
    } catch (e) { /* page works without stored settings */ }
}

function sealSaveSettings() {
    try {
        localStorage.setItem(SEAL_STORAGE_KEY, JSON.stringify({
            threshold: sealState.threshold, noise: sealState.noise,
            devThreshold: sealState.devThreshold
        }));
    } catch (e) { /* ignore */ }
}

function sealShow(kind, title, detail) {
    const colors = {
        idle: ['#e9ecef', '#495057'],
        wait: ['#e7f1ff', '#084298'],
        good: ['#d1e7dd', '#0f5132'],
        warn: ['#fff3cd', '#664d03'],
        bad: ['#f8d7da', '#842029']
    };
    const c = colors[kind] || colors.idle;
    $('#sealStatus').css({ 'background-color': c[0], 'color': c[1] });
    $('#sealStatusTitle').text(title);
    $('#sealStatusDetail').text(detail || '');
}

function sealUpdateNumbers(rms) {
    $('#sealValue').text(rms === null ? '–' : rms.toFixed(1));
    $('#sealNoise').text(sealState.noise === null ? '未校准' : sealState.noise.toFixed(1) + ' Pa');
    const max = Math.max(sealState.threshold * 3, 1);
    const pct = rms === null ? 0 : Math.min(100, 100 * rms / max);
    $('#sealBar').css('width', pct + '%');
    $('#sealBarMark').css('left', (100 * sealState.threshold / max) + '%');
}

async function sealEnsurePressureStream() {
    if (Date.now() - sealState.lastDataAt < SEAL_STALE_MS) return;
    // pressure sensor is off: switch it on at the highest rate the page offers
    $('#isPressureSensorEnabled').prop('checked', true);
    $('#pressureSensorSamplingRate').val('30');
    await openEarable.sensorManager.writeSensorConfig(1, 30, 0);
    sealState.weEnabledSensor = true;
    log('Seal monitor: pressure sensor enabled at 30 Hz');
}

function sealStartMode(mode, durationMs) {
    sealState.mode = mode;
    sealState.modeUntil = Date.now() + durationMs;
    sealState.modeValues = [];
}

function sealFinishCalibration() {
    const v = sealState.modeValues;
    if (v.length < 10) {
        sealShow('bad', '校准失败', '没有收到气压数据,请确认设备已连接。');
        sealState.mode = 'monitor';
        return;
    }
    // median of the RMS readings taken in free air
    const sorted = v.slice().sort((a, b) => a - b);
    sealState.noise = sorted[Math.floor(sorted.length / 2)];
    sealState.threshold = Math.round(Math.max(sealState.noise * 3, 1) * 10) / 10;
    $('#sealThreshold').val(sealState.threshold);
    sealSaveSettings();
    sealShow('idle', '校准完成',
        '空气中本底 ' + sealState.noise.toFixed(1) + ' Pa,阈值设为 ' + sealState.threshold.toFixed(1) + ' Pa。现在可以佩戴。');
    sealState.mode = 'monitor';
    sealState.startedAt = Date.now();
    sealState.lastSealedAt = 0;
}

function sealFinishCheck() {
    const v = sealState.modeValues;
    const peak = v.length ? Math.max.apply(null, v) : 0;
    sealState.mode = 'monitor';
    sealState.startedAt = Date.now();
    if (!v.length) {
        sealShow('bad', '检查失败', '没有收到气压数据,请确认设备已连接。');
    } else if (peak >= sealState.threshold) {
        sealState.lastSealedAt = Date.now();
        sealShow('good', '气密良好', '检查中最大波动 ' + peak.toFixed(1) + ' Pa(阈值 ' + sealState.threshold.toFixed(1) + ' Pa)。');
    } else {
        sealState.lastSealedAt = 0;
        sealShow('bad', '不气密,请重新佩戴',
            '最大波动只有 ' + peak.toFixed(1) + ' Pa(阈值 ' + sealState.threshold.toFixed(1) + ' Pa)。请换个角度塞紧后再检查。');
    }
}

function sealBaselineBegin() {
    sealState.recording = true;
    sealState.baseStart = null;
    sealState.baseSum = 0;
    sealState.baseCount = 0;
    sealState.baseline = null;
    sealState.devMax = 0;
    sealState.devOverSince = null;
    sealState.devAlarm = false;
    $('#sealDev').text('–');
    $('#sealDevMax').text('–');
}

function sealBaselineEnd() {
    sealState.recording = false;
}

// Returns true while the deviation alarm owns the status display.
function sealBaselineUpdate(timestamp, pressure) {
    if (!sealState.recording || !isFinite(pressure) || pressure <= 0) return false;
    if (sealState.baseline === null) {
        if (sealState.baseStart === null) sealState.baseStart = timestamp;
        sealState.baseSum += pressure;
        sealState.baseCount++;
        if (timestamp - sealState.baseStart >= SEAL_BASELINE_MS && sealState.baseCount >= 5) {
            sealState.baseline = sealState.baseSum / sealState.baseCount;
        }
        sealShow('wait', '正在取基线…', '以开始记录后的第 1 秒作为基线。');
        return true;
    }
    // lightly smoothed pressure, so one noisy sample cannot trigger the alarm
    const smooth = sealState.detector.fast !== null ? sealState.detector.fast : pressure;
    const dev = smooth - sealState.baseline;
    if (Math.abs(dev) > Math.abs(sealState.devMax)) sealState.devMax = dev;
    $('#sealDev').text(dev.toFixed(1));
    $('#sealDevMax').text(sealState.devMax.toFixed(1));
    if (Math.abs(dev) > sealState.devThreshold) {
        if (sealState.devOverSince === null) sealState.devOverSince = timestamp;
        if (timestamp - sealState.devOverSince >= SEAL_DEV_HOLD_MS) sealState.devAlarm = true;
    } else {
        sealState.devOverSince = null;
    }
    if (sealState.devAlarm) {
        sealShow('bad', '不气密,请重新佩戴',
            '压力偏离基线最大 ' + sealState.devMax.toFixed(1) + ' Pa,超过阈值 ' + sealState.devThreshold + ' Pa。');
    } else {
        sealShow('good', '压力稳定', '相对基线 ' + dev.toFixed(1) + ' Pa(阈值 ±' + sealState.devThreshold + ' Pa)。');
    }
    return true;
}

function sealOnPressure(timestamp, pressure) {
    const now = Date.now();
    sealState.lastDataAt = now;
    if (sealState.mode === 'idle') {
        sealState.mode = 'monitor';
        sealState.startedAt = now;
        sealState.lastSealedAt = 0;
        sealState.detector.reset();
    }
    sealState.detector.push(timestamp, pressure);
    const baselineOwnsStatus = sealBaselineUpdate(timestamp, pressure);
    if (!sealState.detector.ready()) {
        if (sealState.mode === 'monitor' && !baselineOwnsStatus) sealShow('wait', '正在采集…', '需要约 5 秒数据。');
        sealUpdateNumbers(null);
        return;
    }
    const rms = sealState.detector.rms();
    sealUpdateNumbers(rms);

    if (sealState.mode === 'calibrating' || sealState.mode === 'checking') {
        sealState.modeValues.push(rms);
        return;   // the timer decides when these modes end
    }
    if (baselineOwnsStatus) return;

    if (rms >= sealState.threshold) {
        sealState.lastSealedAt = now;
        sealShow('good', '气密良好', '耳道内气压波动 ' + rms.toFixed(1) + ' Pa。');
    } else {
        const since = now - Math.max(sealState.lastSealedAt, sealState.startedAt);
        if (since < SEAL_LEAK_HOLD_MS) {
            if (sealState.lastSealedAt) sealShow('good', '气密良好', '暂时安静,继续监测。');
        } else if (sealState.lastSealedAt) {
            sealShow('warn', '可能已松动',
                '已 ' + Math.round(since / 1000) + ' 秒没有检测到气压波动。');
        } else {
            sealShow('warn', '未检测到气密',
                '耳道内气压波动低于阈值。');
        }
    }
}

function sealTick() {
    const now = Date.now();
    if (sealState.mode === 'calibrating' || sealState.mode === 'checking') {
        const left = Math.ceil((sealState.modeUntil - now) / 1000);
        if (left > 0) {
            if (sealState.mode === 'calibrating') {
                sealShow('wait', '校准中… ' + left + ' 秒', '请把耳机放在桌上,不要佩戴,不要碰它。');
            } else {
                sealShow('wait', '检查中… ' + left + ' 秒', '请保持佩戴,不需要做任何动作。');
            }
        } else if (sealState.mode === 'calibrating') {
            sealFinishCalibration();
        } else {
            sealFinishCheck();
        }
        return;
    }
    if (sealState.mode === 'monitor' && now - sealState.lastDataAt > SEAL_STALE_MS) {
        sealState.mode = 'idle';
        sealState.detector.reset();
        sealUpdateNumbers(null);
        sealShow('idle', '未监测', '气压计没有数据。点"检查气密"开始。');
    }
}

$(document).ready(function () {
    if (!$('#sealStatus').length) return;
    sealLoadSettings();
    $('#sealThreshold').val(sealState.threshold);
    sealUpdateNumbers(null);
    sealShow('idle', '未监测', '连接设备后点"检查气密"。');

    openEarable.sensorManager.subscribeOnSensorDataReceived((sensorData) => {
        if (sensorData.sensorId !== 1 || !sensorData.BARO) return;
        sealOnPressure(sensorData.timestamp, sensorData.BARO.Pressure);
    });

    setInterval(sealTick, 250);

    $('#sealCheckButton').on('click', async function () {
        try {
            await sealEnsurePressureStream();
        } catch (e) {
            sealShow('bad', '无法开启气压计', String(e));
            return;
        }
        // 2 s for the filter to settle and the window to fill, then 6 s of test
        sealState.detector.reset();
        sealStartMode('checking', 9000);
    });

    $('#sealCalibrateButton').on('click', async function () {
        try {
            await sealEnsurePressureStream();
        } catch (e) {
            sealShow('bad', '无法开启气压计', String(e));
            return;
        }
        sealState.detector.reset();
        sealStartMode('calibrating', 12000);
    });

    // a recording starts: its first second becomes the baseline
    $('#startRecordingButton').on('click', sealBaselineBegin);
    $('#stopRecordingButton').on('click', sealBaselineEnd);

    $('#sealDevThreshold').val(sealState.devThreshold).on('change', function () {
        const v = parseFloat($(this).val());
        if (v > 0) {
            sealState.devThreshold = v;
            sealSaveSettings();
        } else {
            $(this).val(sealState.devThreshold);
        }
    });

    $('#sealThreshold').on('change', function () {
        const v = parseFloat($(this).val());
        if (v > 0) {
            sealState.threshold = v;
            sealSaveSettings();
        } else {
            $(this).val(sealState.threshold);
        }
    });
});
