// Smoke test: saves the downloaded recording under a fixed name, replacing the previous one.
//
// A normal browser download cannot replace a file (it becomes "smoke_test (1).wav"). Where the
// File System Access API exists (Chrome, Edge) the user chooses a folder once and the page writes
// into it; the folder is remembered in IndexedDB. Elsewhere it is a normal download.
//
// No DOM code except in browserDeps(), so that node can test the decisions.

const SmokeTestSave = (function () {
    'use strict';

    // deps:
    //   pick()                 shows the folder picker, resolves to a directory handle; null: not available
    //   load() / store(handle) the remembered folder
    //   download(bytes, name)  normal browser download
    class SaveFolder {
        constructor(deps) {
            this.d = deps;
            this.handle = null;
            this.pickError = null;      // the picker failed, other than by the user closing it
            this.pending = null;        // a question to the user is open
            this.onChange = () => { };
            this.loaded = this._load();
        }

        get supported() { return !!this.d.pick; }

        get name() { return this.handle ? this.handle.name : ''; }

        async _load() {
            if (!this.supported) return;
            try {
                this.handle = await this.d.load() || null;
            } catch (e) { /* the user is asked again */ }
            this.onChange();
        }

        // Call this in the click that starts a download: the browser shows the picker and the
        // permission question only shortly after a click, and the transfer takes over a minute.
        // Resolves to { ok, text }; not ok: do not start, text says why.
        prepare() { return this._ask(() => this._prepare()); }

        // Lets the user choose another folder.
        change() { return this._ask(() => this._choose()); }

        // The browser shows one picker at a time: a second caller shares the answer.
        _ask(fn) {
            if (!this.pending) this.pending = fn().finally(() => { this.pending = null; });
            return this.pending;
        }

        async _prepare() {
            if (!this.supported) return { ok: true };
            await this.loaded;
            if (this.handle) {
                try {
                    const mode = { mode: 'readwrite' };
                    if (await this.handle.queryPermission(mode) !== 'granted' && await this.handle.requestPermission(mode) !== 'granted') {
                        return { ok: false, text: '没有得到写入文件夹“' + this.name + '”的许可' };
                    }
                    await this.handle.keys().next(); // fails when the folder was moved or deleted
                    return { ok: true };
                } catch (e) { /* unusable: choose again */ }
            }
            return this._choose();
        }

        async _choose() {
            let handle;
            this.pickError = null;
            try {
                handle = await this.d.pick();
            } catch (e) {
                if (e && e.name === 'AbortError') return { ok: false, text: '没有选择保存文件夹' };
                this.pickError = e; // e.g. forbidden by a policy: a normal download still works
                return { ok: true };
            }
            this.handle = handle;
            this.onChange();
            try {
                await this.d.store(handle);
            } catch (e) { /* only remembered until the page is reloaded */ }
            return { ok: true };
        }

        // Resolves to { how: 'folder' | 'download', text }, with failed: true when it should have been the folder.
        async save(bytes, name) {
            if (!this.supported) {
                this.d.download(bytes, name);
                return { how: 'download', text: '已下载为 ' + name + '。这个浏览器不能覆盖旧文件,文件名后面可能会加“(1)”。' };
            }
            const folder = this.name;
            try {
                if (!this.handle || this.pickError) throw this.pickError || new Error('没有选择文件夹');
                const file = await this.handle.getFileHandle(name, { create: true });
                const writer = await file.createWritable(); // the old content stays until close()
                try {
                    await writer.write(bytes);
                    await writer.close();
                } catch (e) {
                    await writer.abort().catch(() => { });
                    throw e;
                }
                return { how: 'folder', text: '已保存为 ' + folder + '/' + name + '。' };
            } catch (e) {
                this.d.download(bytes, name);
                return {
                    how: 'download', failed: true,
                    text: '无法写入文件夹' + (folder ? '“' + folder + '”' : '') + '(' + (e && e.message || e) + '),已改为普通下载 ' + name + ',文件名后面可能会加“(1)”。'
                };
            }
        }
    }

    // ---------------------------------------------------------------- browser

    // One request on the object store that holds the folder.
    function database(mode, request) {
        return new Promise((resolve, reject) => {
            const open = indexedDB.open('smokeTest', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('handles');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result, tx = db.transaction('handles', mode);
                const r = request(tx.objectStore('handles'));
                tx.oncomplete = () => { db.close(); resolve(r.result); };
                tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
            };
        });
    }

    function download(bytes, name) {
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    const browserDeps = () => ({
        pick: window.showDirectoryPicker ? () => window.showDirectoryPicker({ id: 'smoke-test', mode: 'readwrite', startIn: 'downloads' }) : null,
        load: () => database('readonly', (s) => s.get('folder')),
        store: (handle) => database('readwrite', (s) => s.put(handle, 'folder')),
        download: download
    });

    return { SaveFolder, browserDeps };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SmokeTestSave;
