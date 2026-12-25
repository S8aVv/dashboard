// Dual-earphone control page: one set of settings, one Start/Stop for two OpenEarables.
//
// Each earphone records its microphone to its own microSD card and streams the pressure
// sensor over BLE. Uses the device library in OpenEarable.js. The smoke test card is in
// SmokeTestDual.js.

/* ---------- log (the device library calls a global log()) ---------- */
function log(message, type = "MESSAGE") {
    const colors = { ERROR: "#f27777", WARNING: "#e0f277", SUCCESS: "#77F2A1", MESSAGE: "#aaa" };
    const now = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, "0");
    const time = pad(now.getHours()) + ":" + pad(now.getMinutes()) + ":" + pad(now.getSeconds()) + "." + pad(now.getMilliseconds(), 3);
    const line = document.createElement("div");
    const head = document.createElement("b");
    head.style.color = colors[type] || colors.MESSAGE;
    head.textContent = time + " " + type + ": ";
    line.appendChild(head);
    line.appendChild(document.createTextNode(String(message)));
    const box = document.getElementById("log");
    if (box) box.prepend(line);
}

/* ---------- ear-seal tracking, one instance per earphone ---------- */
// Same rule as the single-device page: the first second of pressure is the baseline; a rise
// above it means the earphone was pushed in and the canal held the pressure (sealed); a drop
// below it means the earphone moved outward.
class SealTracker {
    constructor() {
        this.threshold = 30;      // Pa
        this.fastTau = 0.12;      // s, smoothing so one noisy sample cannot trigger
        this.lastT = null;
        this.fast = null;
        this.rebase(false);
    }

    rebase(keepPush) {
        this.baseStart = null;
        this.baseSum = 0;
        this.baseCount = 0;
        this.baseline = null;
        this.devMin = 0;
        this.overSince = null;
        this.alarm = false;
        this.pushActive = false;
        this.rebaseAt = null;
        if (!keepPush) this.pushPeak = 0;
    }

    // t: device timestamp in ms, p: pressure in Pa. Returns what to display.
    push(t, p) {
        if (!isFinite(p) || p <= 0) return null;
        if (this.lastT === null || t < this.lastT || t - this.lastT > 1000) {
            this.fast = p;                 // first sample, or the stream was interrupted
            this.rebase(true);
        } else {
            const dt = (t - this.lastT) / 1000;
            if (dt > 0) this.fast += (p - this.fast) * (1 - Math.exp(-dt / this.fastTau));
        }
        this.lastT = t;

        if (this.baseline === null) {
            if (this.baseStart === null) this.baseStart = t;
            this.baseSum += p;
            this.baseCount++;
            if (t - this.baseStart >= 1000 && this.baseCount >= 5) this.baseline = this.baseSum / this.baseCount;
            return { kind: "wait", title: "正在取基线…", detail: "以第 1 秒的耳道气压作为基线。", dev: null };
        }

        const dev = this.fast - this.baseline;
        const thr = this.threshold;
        if (dev > thr) {
            this.pushActive = true;
            this.rebaseAt = null;
            this.overSince = null;
            this.alarm = false;
            if (dev > this.pushPeak) this.pushPeak = dev;
            return { kind: "good", title: "气密良好", detail: "按压使耳道气压上升 +" + dev.toFixed(0) + " Pa。", dev };
        }
        if (this.pushActive) {
            this.pushActive = false;
            this.rebaseAt = t + 1500;      // let the pressure settle, then take a new baseline
        }
        if (this.rebaseAt !== null) {
            if (t >= this.rebaseAt) this.rebase(true);
            return { kind: "good", title: "气密良好", detail: "按压已松开,等气压稳定后重新取基线。", dev };
        }
        if (dev < this.devMin) this.devMin = dev;
        if (dev < -thr) {
            if (this.overSince === null) this.overSince = t;
            if (t - this.overSince >= 300) this.alarm = true;
        } else {
            this.overSince = null;
        }
        if (this.alarm) {
            return { kind: "bad", title: "可能已松动,请重新佩戴", detail: "气压比基线低了最多 " + (-this.devMin).toFixed(0) + " Pa。戴好后点\"重新取基线\"。", dev };
        }
        if (this.pushPeak > 0) {
            return { kind: "good", title: "气密良好", detail: "已确认密闭(按压时上升过 +" + this.pushPeak.toFixed(0) + " Pa)。", dev };
        }
        return { kind: "good", title: "气压稳定", detail: "轻按一下耳机可以确认是否密闭。", dev };
    }
}

/* ---------- one earphone ---------- */
class Earable {
    constructor(key) {
        this.key = key;                       // "A" or "B"
        this.oe = new OpenEarable();
        this.seal = new SealTracker();
        this.state = "idle";                  // idle | connecting | ready
        this.name = "";
        this.rows = [];                       // pressure samples of the current recording
        this.lastDataAt = 0;
        this.sampleCount = 0;
        this.el = (id) => document.getElementById(id + this.key);

        this.oe.bleManager.subscribeOnConnected(() => {
            this.name = this.oe.bleManager.device ? this.oe.bleManager.device.name : "";
            this.state = "connecting";
            this.render();
        });
        this.oe.subscribeBatteryLevelChanged((level) => {
            // the library reports the battery once its start-up reads are done
            this.el("battery").textContent = level + "%";
            if (this.state !== "ready") {
                this.state = "ready";
                log("耳机 " + this.key + " (" + this.name + ") 已连接", "SUCCESS");
                this.render();
                onDevicesChanged();
            }
        });
        this.oe.bleManager.subscribeOnDisconnected(() => {
            log("耳机 " + this.key + " (" + this.name + ") 已断开", "WARNING");
            this.state = "idle";
            this.name = "";
            this.render();
            onDevicesChanged();
        });
        this.oe.sensorManager.subscribeOnSensorDataReceived((d) => this.onSensor(d));

        this.el("connect").addEventListener("click", () => this.connect());
        this.el("disconnect").addEventListener("click", () => this.oe.bleManager.disconnect());
        this.el("rebase").addEventListener("click", () => this.seal.rebase(false));
        this.render();
    }

    get ready() { return this.state === "ready"; }

    async connect() {
        this.el("connect").disabled = true;
        try {
            await this.oe.bleManager.connect();
            const other = earables.find((e) => e !== this);
            const mine = this.oe.bleManager.device;
            if (other && other.oe.bleManager.device && mine && other.oe.bleManager.device.id === mine.id) {
                log("这只耳机已经连接在 " + other.key + " 上,请选择另一只。", "ERROR");
            }
        } catch (e) {
            log("耳机 " + this.key + " 连接失败或已取消: " + (e && e.message ? e.message : e), "WARNING");
        }
        this.render();
    }

    onSensor(d) {
        if (d.sensorId !== 1 || !d.BARO) return;
        const p = d.BARO.Pressure;
        const temp = d.TEMP ? d.TEMP.Temperature : "";
        this.lastDataAt = Date.now();
        this.sampleCount++;
        if (session.active) this.rows.push([d.timestamp, p, temp, Date.now()]);

        this.seal.threshold = settings().sealThreshold;
        const s = this.seal.push(d.timestamp, p);
        this.el("pressure").textContent = p.toFixed(1);
        if (s) this.showSeal(s);
    }

    showSeal(s) {
        const box = this.el("seal");
        box.dataset.kind = s.kind;
        this.el("sealTitle").textContent = s.title;
        this.el("sealDetail").textContent = s.detail;
        this.el("dev").textContent = s.dev === null ? "–" : s.dev.toFixed(1);
        this.el("push").textContent = this.seal.pushPeak > 0 ? "+" + this.seal.pushPeak.toFixed(0) : "–";
    }

    // called on a timer: pressure data stopped arriving
    checkStale() {
        if (this.lastDataAt && Date.now() - this.lastDataAt > 1500) {
            this.lastDataAt = 0;
            this.el("pressure").textContent = "–";
            this.showSeal({ kind: "idle", title: "未监测", detail: "气压计没有数据。", dev: null });
        }
    }

    render() {
        const labels = { idle: "未连接", connecting: "连接中…", ready: "已连接" };
        this.el("status").textContent = labels[this.state];
        this.el("status").dataset.state = this.state;
        this.el("name").textContent = this.name || "OpenEarable-XXXX";
        this.el("connect").hidden = this.state !== "idle";
        this.el("connect").disabled = false;
        this.el("disconnect").hidden = this.state === "idle";
        this.el("rebase").disabled = !this.ready;
        if (this.state === "idle") {
            this.el("battery").textContent = "–";
            this.el("pressure").textContent = "–";
            this.showSeal({ kind: "idle", title: "未监测", detail: "连接后开启气压计。", dev: null });
        }
    }
}

/* ---------- shared settings and the recording session ---------- */
const session = { active: false, startedAt: 0, startIso: "", players: [], micOn: false, timer: null };
let earables = [];

function settings() {
    const v = (id) => document.getElementById(id).value;
    return {
        baro: Number(v("baroRate")),
        mic: Number(v("micRate")),
        gain: Number(v("micGain")),
        file: v("wavName").trim(),
        playOn: v("playOn"),               // none | A | B | both
        sealThreshold: Math.max(1, Number(v("sealThreshold")) || 30)
    };
}

function readyDevices() { return earables.filter((e) => e.ready); }

function onDevicesChanged() {
    const n = readyDevices().length;
    const busy = session.active || dualSmoke.busy;
    document.getElementById("startBtn").disabled = busy || n === 0;
    document.getElementById("applyBaroBtn").disabled = busy || n === 0;
    document.getElementById("stopBtn").disabled = !session.active;
    document.getElementById("deviceCount").textContent = n + " / 2 只耳机已连接";
    dualSmoke.refresh();
}

// run one step on several earphones at the same time; a failure on one does not stop the other
async function onEach(devs, what, fn) {
    const results = await Promise.all(devs.map(async (d) => {
        try {
            await fn(d);
            return true;
        } catch (e) {
            log("耳机 " + d.key + " " + what + "失败: " + (e && e.message ? e.message : e), "ERROR");
            return false;
        }
    }));
    return devs.filter((_, i) => results[i]);
}

async function applyBaro() {
    const s = settings();
    const devs = readyDevices();
    await onEach(devs, "设置气压计", (d) => d.oe.sensorManager.writeSensorConfig(1, s.baro, 0));
    devs.forEach((d) => d.seal.rebase(false));
    log("气压计 " + (s.baro ? s.baro + " Hz" : "关闭") + ",已发送给 " + devs.map((d) => d.key).join("、"), "MESSAGE");
}

async function startAll() {
    const s = settings();
    let devs = readyDevices();
    if (!devs.length) return;
    if (!s.mic && !s.baro) {
        log("麦克风和气压计都是 0,没有可记录的内容。", "WARNING");
        return;
    }
    const wantsPlay = s.playOn !== "none";
    if (wantsPlay && !s.file) {
        log("选择了播放,但没有填写文件名。", "ERROR");
        return;
    }
    if (wantsPlay && !s.file.endsWith(".wav")) {
        log("文件名需要以 .wav 结尾。", "ERROR");
        return;
    }

    document.getElementById("startBtn").disabled = true;
    const players = wantsPlay ? devs.filter((d) => s.playOn === "both" || s.playOn === d.key) : [];

    // 1. preparation: nothing time-critical
    devs = await onEach(devs, "准备", async (d) => {
        await d.oe.sensorManager.writeSensorConfig(0, 0, 0);          // IMU off
        await d.oe.sensorManager.writeSensorConfig(1, s.baro, 0);     // pressure sensor over BLE
        if (players.includes(d)) await d.oe.audioPlayer.wavFile(s.file);
    });
    if (!devs.length) { onDevicesChanged(); return; }

    // 2. go: the microphone recordings are started on both earphones at the same time
    session.active = true;
    session.startedAt = Date.now();
    // local time, safe in a file name: 20261223_165052
    const n = new Date(), p2 = (v) => String(v).padStart(2, "0");
    session.startIso = n.getFullYear() + p2(n.getMonth() + 1) + p2(n.getDate()) + "_" + p2(n.getHours()) + p2(n.getMinutes()) + p2(n.getSeconds());
    session.micOn = s.mic > 0;
    devs.forEach((d) => { d.rows = []; d.seal.rebase(true); });

    if (s.mic > 0) {
        const micConfig = (s.gain & 0xFF) | 0xFF00;                   // one microphone, the other channel off
        const t0 = performance.now();
        const done = {};
        await onEach(devs, "开始录音", async (d) => {
            await d.oe.sensorManager.writeSensorConfig(2, s.mic, micConfig);
            done[d.key] = performance.now() - t0;
        });
        log("录音指令已发送: " + Object.keys(done).map((k) => k + " " + done[k].toFixed(0) + " ms").join(", ") +
            "(这是指令确认的耗时,不是采样点级的同步精度)", "SUCCESS");
    }

    // 3. playback, if any
    session.players = await onEach(players.filter((d) => devs.includes(d)), "开始播放",
        (d) => d.oe.audioPlayer.setState(AUDIO_STATE.PLAY));
    if (session.players.length) log("开始播放 " + s.file + ": " + session.players.map((d) => d.key).join("、"), "MESSAGE");

    session.timer = setInterval(showElapsed, 200);
    showElapsed();
    onDevicesChanged();
}

async function stopAll() {
    if (!session.active) return;
    document.getElementById("stopBtn").disabled = true;
    const devs = readyDevices();

    await onEach(devs, "停止", async (d) => {
        if (session.players.includes(d)) await d.oe.audioPlayer.setState(AUDIO_STATE.STOP);
        // sampling rate 0 ends the recording; only then is the WAV file finished on the card
        if (session.micOn) await d.oe.sensorManager.writeSensorConfig(2, 0, 0);
    });

    session.active = false;
    clearInterval(session.timer);
    document.getElementById("elapsed").textContent = "";
    log("已停止。录音时长约 " + ((Date.now() - session.startedAt) / 1000).toFixed(1) + " 秒", "SUCCESS");

    earables.forEach((d) => {
        if (d.rows.length) downloadCsv(d);
    });
    session.players = [];
    onDevicesChanged();
}

function showElapsed() {
    const sec = (Date.now() - session.startedAt) / 1000;
    document.getElementById("elapsed").textContent = "记录中 " + sec.toFixed(1) + " 秒";
}

// same first three columns as the single-device dashboard, plus the browser's receive time
function downloadCsv(d) {
    const header = "time,sensor_pressure[Pa],sensor_temperature[°C],host_time_ms";
    const csv = header + "\n" + d.rows.map((r) => r.join(",")).join("\n");
    const name = "TempPress_" + (d.name || d.key) + "_" + session.startIso + ".csv";
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const a = document.createElement("a");
    a.hidden = true;
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    log("耳机 " + d.key + " 气压数据 " + d.rows.length + " 行 → " + name, "MESSAGE");
}

document.addEventListener("DOMContentLoaded", () => {
    // gain choices: 0..80 = -20..+20 dB in 0.5 dB steps
    const gain = document.getElementById("micGain");
    for (let i = 0; i <= 80; i++) {
        const o = document.createElement("option");
        o.value = i;
        o.textContent = ((i - 40) / 2).toFixed(1);
        if (i === 40) o.selected = true;
        gain.appendChild(o);
    }

    earables = [new Earable("A"), new Earable("B")];
    document.getElementById("startBtn").addEventListener("click", startAll);
    document.getElementById("stopBtn").addEventListener("click", stopAll);
    document.getElementById("applyBaroBtn").addEventListener("click", applyBaro);
    document.getElementById("clearLogBtn").addEventListener("click", () => { document.getElementById("log").textContent = ""; });
    setInterval(() => earables.forEach((e) => e.checkStale()), 500);
    onDevicesChanged();

    if (!navigator.bluetooth) {
        log("这个浏览器不支持 Web Bluetooth,请用 Chrome 或 Edge 打开。", "ERROR");
    }
});
