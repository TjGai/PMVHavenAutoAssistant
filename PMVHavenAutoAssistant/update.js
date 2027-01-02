/* =========================================================================
 * PMV Haven | 极致播放自动化助手 — 内置自动更新器 (v1.7.4)
 *
 * 由扩展自己完成整个更新流程，不再需要任何本机后台服务 / node 进程：
 *   1. 读取目标版本（?target=x.y.z，缺省则向 GitHub API 询问最新 release）
 *   2. 流式下载 release zip（实时速度 + 进度）
 *   3. 解析 zip、CRC32 校验、deflate 解压
 *   4. 用 File System Access API 的目录句柄（用户首次授权一次）把文件写回
 *      扩展目录（~ /Documents/PMVHavenAutoAssistant），并清掉旧版多余文件
 *   5. chrome.runtime.reload() 自动重载 → 新版生效
 *
 * 唯一无法省掉的一步：Chrome 安全模型下，扩展不能自己写磁盘，必须由用户
 * 点一次「选择更新目录」授权（showDirectoryPicker）。选过一次后句柄存
 * IndexedDB（pmv_updater / dir），v1.7.2 起后续更新直接沿用这个目录：
 * 先 queryPermission，已是 granted 就全自动；需要确认时在更新窗口点一次
 * 「沿用上次目录（确认授权）」即可，不再每次弹目录选择器。
 *
 * 进度同时写入 chrome.storage.session['pmv_update_progress']，
 * 供页面右下角面板 / 工具栏弹窗显示（字段与旧守护进程的 /progress 一致）。
 * ========================================================================= */
'use strict';

(function () {
    var REPO = 'TjGai/PMVHavenAutoAssistant';
    var PROGRESS_KEY = 'pmv_update_progress';
    var DB_NAME = 'pmv_updater';
    var DB_STORE = 'kv';
    var DIR_KEY = 'dir';
    var CURRENT = '';
    try { CURRENT = chrome.runtime.getManifest().version || ''; } catch (e) { CURRENT = ''; }

    var TARGET = '';
    var state = { phase: 'idle', percent: 0, speed: 0, downloaded: 0, total: 0, error: '', stall: false, busy: false };
    var running = false;
    var authHasStored = false; // v1.7.2：是否已记住上次授权过的扩展目录

    // ---- DOM 小工具 ----
    function $(id) { return document.getElementById(id); }
    function setText(el, t) { if (el && el.textContent !== t) el.textContent = t; }
    function show(el, on) { if (el) el.classList.toggle('hide', !on); }
    function fmtSpeed(bps) {
        if (!bps || bps <= 0) return '';
        if (bps >= 1048576) return (bps / 1048576).toFixed(1) + ' MB/s';
        var kb = bps / 1024;
        return (kb >= 100 ? Math.round(kb) : kb.toFixed(1)) + ' KB/s';
    }

    // ---- 进度上报 ----
    function progressText(p) {
        switch (p.phase) {
            case 'checking': return '正在检查最新版本…';
            case 'auth': return '需要你授权更新目录';
            case 'downloading': return '⬇ 正在下载 v' + p.latest + ' ' + p.percent + '%' + (p.speed ? ' · ' + fmtSpeed(p.speed) : '');
            case 'verifying': return '🔒 正在校验文件完整性…';
            case 'extracting': return '📦 正在解压 v' + p.latest + '…';
            case 'applying': return '📝 正在写入扩展目录 v' + p.latest + '…';
            case 'done': return '✅ 更新完成 v' + p.latest + '，即将自动重载';
            case 'uptodate': return '✅ 已是最新版本 v' + (p.latest || CURRENT);
            case 'error': return '⚠️ ' + (p.error || '更新失败，请点「重试」');
            default: return '准备中…';
        }
    }
    function report(phase, percent, extra) {
        state.phase = phase;
        state.percent = Math.max(0, Math.min(100, Math.round(percent)));
        if (extra) {
            if (typeof extra.speed === 'number') state.speed = extra.speed;
            if (typeof extra.downloaded === 'number') state.downloaded = extra.downloaded;
            if (typeof extra.total === 'number') state.total = extra.total;
            if (typeof extra.error === 'string') state.error = extra.error;
            if (typeof extra.stall === 'boolean') state.stall = extra.stall;
        }
        if (phase !== 'downloading') { state.speed = 0; state.stall = false; }
        var payload = {
            active: phase === 'downloading' || phase === 'verifying' || phase === 'extracting' || phase === 'applying',
            phase: state.phase,
            percent: state.percent,
            version: CURRENT,
            latest: TARGET || '',
            error: state.error || '',
            speed: state.speed || 0,
            downloaded: state.downloaded || 0,
            total: state.total || 0,
            stall: !!state.stall,
            sinceProgressMs: Math.max(0, Date.now() - (lastTick || Date.now())),
            updatedAt: Date.now()
        };
        try { chrome.storage.session.set({ pmv_update_progress: payload }); } catch (e) { /* ignore */ }
        try { chrome.storage.local.set({ pmv_update_progress: payload }); } catch (e) { /* ignore */ }
        // v1.7.0：后台 / 面板 / 弹窗都监听 storage.onChanged 这个键，不需要轮询
        render();
    }
    function render() {
        var fill = $('barFill');
        if (fill) {
            fill.style.width = state.percent + '%';
            fill.classList.toggle('err', state.phase === 'error');
            fill.classList.toggle('done', state.phase === 'done');
        }
        setText($('pct'), state.percent + '%');
        var msg = $('msg');
        if (msg) {
            setText(msg, progressText(state));
            msg.classList.toggle('ok', state.phase === 'done');
            msg.classList.toggle('err', state.phase === 'error');
            msg.classList.toggle('warn', state.phase === 'error');
        }
        show($('btnAuth'), state.phase === 'auth');
        show($('btnRetry'), state.phase === 'error');
        // v1.7.2：已记住目录时按钮变成「确认授权」（不再弹目录选择器），按钮文案随情况变化
        var authBtn = $('btnAuth');
        if (authBtn) setText(authBtn, authHasStored ? '📁 沿用上次目录（确认授权）' : '📁 选择更新目录');
        var retry = $('btnRetry');
        if (retry) setText(retry, '🔄 重试');
        var hint = $('hint');
        if (hint) {
            if (state.phase === 'auth') {
                setText(hint, authHasStored
                    ? '已记住上次的更新目录，点「沿用上次目录」确认一次权限即可（浏览器只允许点击时确认，不会再弹目录选择器）。'
                    : '浏览器不允许扩展私自改磁盘文件，需要你点一次「选择更新目录」，选中你在 chrome://extensions 里加载的那个文件夹（一般在 文稿/PMVHavenAutoAssistant）。选过一次之后会记住。');
            } else if (state.phase === 'error') {
                setText(hint, '若目录选错了，请点「重试」重新确认目录。');
            } else {
                setText(hint, '');
            }
        }
        var busy = state.phase && state.phase !== 'idle' && state.phase !== 'error' && state.phase !== 'auth' && state.phase !== 'done';
        var close = $('btnClose');
        if (close) close.disabled = false;
        void busy;
    }

    // ---- 进度轮询 + 卡死检测（10s 无动静 → stall）----
    var lastBytes = 0;
    var lastTick = 0;
    var stallTimer = 0;
    function startStallWatch() {
        stopStallWatch();
        stallTimer = setInterval(function () {
            if (state.phase !== 'downloading') return;
            if (Date.now() - lastTick > 10000 && state.speed > 0) {
                state.speed = 0;
                state.stall = true;
                report('downloading', state.percent, { stall: true });
            }
        }, 1000);
    }
    function stopStallWatch() { if (stallTimer) { clearInterval(stallTimer); stallTimer = 0; } }

    // ---- IndexedDB（存目录句柄）----
    function openDb() {
        return new Promise(function (res, rej) {
            var req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = function () { req.result.createObjectStore(DB_STORE); };
            req.onsuccess = function () { res(req.result); };
            req.onerror = function () { rej(req.error); };
        });
    }
    function idbGet(key) {
        return openDb().then(function (db) {
            return new Promise(function (res, rej) {
                var t = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(key);
                t.onsuccess = function () { res(t.result || null); };
                t.onerror = function () { rej(t.error); };
            });
        });
    }
    function idbSet(key, val) {
        return openDb().then(function (db) {
            return new Promise(function (res, rej) {
                var t = db.transaction(DB_STORE, 'readwrite').objectStore(DB_STORE).put(val, key);
                t.onsuccess = function () { res(true); };
                t.onerror = function () { rej(t.error); };
            });
        });
    }

    // ---- 扩展目录校验 + 授权 ----
    function readManifestOf(handle) {
        return handle.getFileHandle('manifest.json').then(function (fh) { return fh.getFile(); })
            .then(function (f) { return f.text(); })
            .then(function (t) { return JSON.parse(t); });
    }
    function verifyExtDir(handle) {
        return readManifestOf(handle).then(function (m) {
            var nm = String((m && m.name) || '');
            if (!/PMV\s*Haven/i.test(nm)) throw new Error('所选目录不是 PMV Haven 扩展目录（manifest.json 里的 name 不匹配）');
            return m;
        }, function () {
            throw new Error('所选目录里没有 manifest.json，不是扩展目录');
        });
    }
    // 读取已保存的目录句柄（不做权限检查）
    function storedHandle() {
        return idbGet(DIR_KEY).catch(function () { return null; });
    }
    // 自动路径：只有权限已经是 granted 才直接用（否则返回 null 进入 auth 态）
    function getStoredHandle() {
        return storedHandle().then(function (h) {
            if (!h) return null;
            return h.queryPermission({ mode: 'readwrite' }).then(function (p) {
                if (p !== 'granted') return null;
                // 句柄还在但目录被删/搬走时当作没有：让用户重新选择
                return verifyExtDir(h).then(function () { return h; }, function () { return null; });
            });
        }).catch(function () { return null; });
    }
    // v1.7.2：用户手势路径 —— 先对上次记住的目录句柄申请权限（不弹目录选择器），
    // 只有确实没有句柄、句柄失效或用户拒绝时才真正弹 showDirectoryPicker
    function resumeStoredWithGesture() {
        return storedHandle().then(function (h) {
            if (!h) return pickDirWithGesture();
            return h.requestPermission({ mode: 'readwrite' }).then(function (r) {
                if (r !== 'granted') return pickDirWithGesture();
                return verifyExtDir(h).then(function () { return h; }, function () { return pickDirWithGesture(); });
            }, function () { return pickDirWithGesture(); });
        });
    }
    function pickDirWithGesture() {
        if (typeof window.showDirectoryPicker !== 'function') {
            return Promise.reject(new Error('此浏览器不支持目录授权（请使用较新的 Chrome）'));
        }
        return window.showDirectoryPicker({ id: 'pmvhaven_ext_dir', mode: 'readwrite' })
            .then(function (h) { return verifyExtDir(h).then(function () { return h; }); })
            .then(function (h) { authHasStored = true; return idbSet(DIR_KEY, h).then(function () { return h; }); });
    }

    // ---- zip 解析 ----
    var CRC_TABLE = (function () {
        var t = new Uint32Array(256);
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            t[n] = c >>> 0;
        }
        return t;
    })();
    function crc32(u8) {
        var c = 0xFFFFFFFF;
        for (var i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }
    function parseZip(u8) {
        var eocd = -1;
        var floor = Math.max(0, u8.length - 22 - 65535);
        for (var i = u8.length - 22; i >= floor; i--) {
            if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) { eocd = i; break; }
        }
        if (eocd < 0) throw new Error('不是有效的 zip 文件');
        var d = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        var count = d.getUint16(eocd + 10, true);
        var cdOff = d.getUint32(eocd + 16, true);
        var dec = new TextDecoder('utf-8');
        var out = [];
        var p = cdOff;
        for (var n = 0; n < count; n++) {
            if (d.getUint32(p, true) !== 0x02014b50) throw new Error('zip 中央目录损坏');
            var flags = d.getUint16(p + 8, true);
            var method = d.getUint16(p + 10, true);
            var crc = d.getUint32(p + 16, true);
            var csize = d.getUint32(p + 20, true);
            var usize = d.getUint32(p + 24, true);
            var nlen = d.getUint16(p + 28, true);
            var elen = d.getUint16(p + 30, true);
            var clen = d.getUint16(p + 32, true);
            var loff = d.getUint32(p + 42, true);
            var name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
            p += 46 + nlen + elen + clen;
            out.push({ name: name, flags: flags, method: method, crc: crc, csize: csize, usize: usize, loff: loff });
        }
        return out;
    }
    function inflateRaw(raw) {
        return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')))
            .arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
    }
    function readEntry(u8, e) {
        var d = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        if (d.getUint32(e.loff, true) !== 0x04034b50) return Promise.reject(new Error('zip 本地文件头损坏: ' + e.name));
        var nl = d.getUint16(e.loff + 26, true);
        var el = d.getUint16(e.loff + 28, true);
        var start = e.loff + 30 + nl + el;
        var raw = u8.subarray(start, start + e.csize);
        var p;
        if (e.method === 0) p = Promise.resolve(raw);
        else if (e.method === 8) p = inflateRaw(raw);
        else return Promise.reject(new Error('不支持的 zip 压缩方式 ' + e.method + '（' + e.name + '）'));
        return p.then(function (data) {
            if (data.length !== e.usize) throw new Error('解压后大小不符: ' + e.name);
            if (crc32(data) !== e.crc) throw new Error('CRC 校验失败: ' + e.name);
            return { name: e.name, data: data };
        });
    }
    // 把 zip 里的路径转成扩展根目录相对路径（剥掉顶层 PMVHavenAutoAssistant/）
    function toExtPath(name) {
        var n = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
        if (!n || /\/$/.test(n)) return null;
        if (/(^|\/)\.DS_Store$/.test(n) || /^__MACOSX\//.test(n)) return null;
        var parts = n.split('/');
        if (parts.length > 1 && parts[0] === 'PMVHavenAutoAssistant') parts.shift();
        return parts.join('/');
    }

    // ---- 下载 ----
    function downloadZip(version, onProgress) {
        var url = 'https://github.com/' + REPO + '/releases/download/v' + version + '/PMVHavenAutoAssistant-v' + version + '.zip';
        return fetch(url, { cache: 'no-store' }).then(function (res) {
            if (!res.ok) throw new Error('下载失败 HTTP ' + res.status);
            var total = Number(res.headers.get('content-length')) || 0;
            if (!res.body || !res.body.getReader) {
                return res.arrayBuffer().then(function (ab) { onProgress(ab.byteLength, ab.byteLength); return new Uint8Array(ab); });
            }
            var reader = res.body.getReader();
            var chunks = [];
            var received = 0;
            var speed = 0;
            var lastT = Date.now();
            var lastB = 0;
            function pump() {
                return reader.read().then(function (r) {
                    if (r.done) {
                        var all = new Uint8Array(received);
                        var off = 0;
                        chunks.forEach(function (c) { all.set(c, off); off += c.length; });
                        return all;
                    }
                    chunks.push(r.value);
                    received += r.value.length;
                    var now = Date.now();
                    var dt = now - lastT;
                    if (dt >= 120) {
                        var inst = (received - lastB) / (dt / 1000);
                        speed = speed ? speed * 0.6 + inst * 0.4 : inst;
                        lastT = now; lastB = received;
                        onProgress(received, total, speed);
                    }
                    return pump();
                });
            }
            return pump();
        });
    }

    // ---- 写盘 ----
    var KEEP_EXT = /\.(js|json|html|css|png|svg|ico|txt|md|map)$/i;
    function writeFiles(rootHandle, files, onStep) {
        var i = 0;
        function next() {
            if (i >= files.length) return Promise.resolve();
            var f = files[i++];
            var segs = f.path.split('/');
            return (function () {
                var dir = rootHandle;
                var chain = Promise.resolve(dir);
                for (var k = 0; k < segs.length - 1; k++) {
                    (function (seg) {
                        chain = chain.then(function (d) { return d.getDirectoryHandle(seg, { create: true }); });
                    })(segs[k]);
                }
                return chain.then(function (d) { return d.getFileHandle(segs[segs.length - 1], { create: true }); })
                    .then(function (fh) { return fh.createWritable(); })
                    .then(function (w) { return w.write(f.data).then(function () { return w.close(); }); });
            })().then(function () { onStep && onStep(i, files.length); return next(); });
        }
        return next();
    }
    function pruneOld(rootHandle, keepPaths) {
        var keep = {};
        keepPaths.forEach(function (p) { keep[p] = true; });
        // 收集所有被保留路径的顶层目录名（如 icons、verify）
        var topDirs = {};
        keepPaths.forEach(function (p) {
            var segs = p.split('/');
            if (segs.length > 1) topDirs[segs[0]] = true;
        });
        function walk(dir, prefix) {
            var it = dir.entries();
            var chain = Promise.resolve();
            function step() {
                return it.next().then(function (r) {
                    if (r.done) return;
                    var name = r.value[0], handle = r.value[1];
                    var rel = prefix ? prefix + '/' + name : name;
                    if (handle.kind === 'directory') {
                        return walk(handle, rel).then(step);
                    }
                    if (!keep[rel] && KEEP_EXT.test(name)) {
                        return dir.removeEntry(name).then(step, function () { return step(); });
                    }
                    return step();
                });
            }
            return step();
        }
        // 顶层多余目录（不在新包里的）整目录删除；其余文件逐个按 keep 清单删
        function cleanRootDirs() {
            var it = rootHandle.entries();
            var chain = Promise.resolve();
            function step() {
                return it.next().then(function (r) {
                    if (r.done) return;
                    var name = r.value[0], handle = r.value[1];
                    if (handle.kind === 'directory' && !topDirs[name]) {
                        return rootHandle.removeEntry(name, { recursive: true }).then(step, function () { return step(); });
                    }
                    return step();
                });
            }
            return step();
        }
        return walk(rootHandle, '').then(cleanRootDirs);
    }

    // ---- 目标版本 ----
    function fetchLatest() {
        return fetch('https://api.github.com/repos/' + REPO + '/releases/latest', {
            cache: 'no-store', headers: { Accept: 'application/vnd.github+json' }
        }).then(function (r) {
            if (!r.ok) throw new Error('查询最新版本失败 HTTP ' + r.status);
            return r.json();
        }).then(function (j) { return String((j && j.tag_name) || '').replace(/^v/i, ''); });
    }

    // ---- 主流程 ----
    function runUpdate(handleProvider) {
        if (running) return Promise.resolve();
        running = true;
        state.error = '';
        state.stall = false;
        stopStallWatch();
        lastTick = Date.now(); lastBytes = 0;
        report('downloading', 0);

        var dirHandle = null;

        // v1.7.2：手势路径也先沿用上次记住的目录（只做权限确认，不再每次都弹目录选择器）
        var ensureDir = handleProvider === 'gesture' ? resumeStoredWithGesture() : getStoredHandle();

        return ensureDir.then(function (h) {
            if (!h) {
                // 没有可用句柄：进入授权态，等用户点「选择更新目录」
                state.error = '';
                running = false;
                report('auth', 0);
                return null;
            }
            return h;
        }).then(function (h) {
            if (!h) return null;
            dirHandle = h;
            report('downloading', 0);
            startStallWatch();
            return downloadZip(TARGET, function (received, total, speed) {
                lastTick = Date.now(); lastBytes = received;
                var pct = total > 0 ? (received / total) * 80 : Math.min(79, state.percent + 1);
                report('downloading', Math.min(80, pct), { speed: speed || 0, downloaded: received, total: total, stall: false });
            }).then(function (u8) {
                stopStallWatch();
                report('verifying', 82);
                var entries = parseZip(u8);
                var skipRe = /\.DS_Store$|^__MACOSX\//;
                var todo = entries.filter(function (e) { return toExtPath(e.name) !== null && !skipRe.test(e.name); });
                report('extracting', 86);
                return Promise.all(todo.map(function (e) { return readEntry(u8, e); }));
            }).then(function (items) {
                var files = items.map(function (it) { return { path: toExtPath(it.name), data: it.data }; });
                var mf = files.filter(function (f) { return f.path === 'manifest.json'; })[0];
                if (!mf) throw new Error('更新包里缺少 manifest.json');
                var m = JSON.parse(new TextDecoder('utf-8').decode(mf.data));
                if (String(m.version) !== String(TARGET)) throw new Error('更新包版本不符（包内 ' + m.version + '，期望 ' + TARGET + '）');
                report('applying', 88);
                var paths = files.map(function (f) { return f.path; });
                // 先写新文件（覆盖同名），再删旧版多余文件 —— 任何时刻扩展目录都是可加载的完整版本
                return writeFiles(dirHandle, files, function (i, n) {
                    report('applying', 88 + Math.round((i / n) * 10));
                }).then(function () {
                    return pruneOld(dirHandle, paths);
                });
            }).then(function () {
                // v1.7.2：这里不再写 pmv_applied_version。
                // 由 background 在新版 Service Worker 启动时把上次记录的版本与当前 manifest 比较
                // → 不一致就刷新所有已打开的 pmvhaven 标签页（旧的 content script 换成新版），
                // 再把新版本号写回。这样更新完不需要用户手动刷新页面也能看到新版面板。
                report('done', 100);
                setTimeout(function () {
                    try { chrome.runtime.reload(); } catch (e) { /* ignore */ }
                }, 800);
            }).catch(function (err) {
                stopStallWatch();
                var msg = (err && err.message) ? err.message : String(err);
                if (err && err.name === 'AbortError') msg = '已取消（用户关闭了目录选择）';
                state.error = msg;
                report('error', 100, { error: msg });
            }).then(function () { running = false; });
        }).catch(function (err) {
            stopStallWatch();
            var msg = (err && err.message) ? err.message : String(err);
            state.error = msg;
            report('error', 100, { error: msg });
            running = false;
        });
    }

    // ---- 入口 ----
    function init() {
        var params = new URLSearchParams(location.search);
        TARGET = String(params.get('target') || '').replace(/^v/i, '');
        var verLine = $('verLine');
        setText(verLine, '当前版本 v' + (CURRENT || '?'));
        // v1.7.2：启动时先看有没有记住的更新目录，用于按钮/提示文案
        storedHandle().then(function (h) {
            if (h) { authHasStored = true; render(); }
        });

        var btnClose = $('btnClose');
        if (btnClose) btnClose.addEventListener('click', function () { window.close(); });
        var btnRetry = $('btnRetry');
        if (btnRetry) btnRetry.addEventListener('click', function () { runUpdate('gesture'); });
        var btnAuth = $('btnAuth');
        if (btnAuth) btnAuth.addEventListener('click', function () { runUpdate('gesture'); });

        if (TARGET) {
            runUpdate(null);
        } else {
            report('checking', 0);
            fetchLatest().then(function (v) {
                if (!v) throw new Error('没有找到可用版本');
                TARGET = v;
                if (TARGET === CURRENT) {
                    // 已是最新：不能写 done（面板会把 done 当成「更新完成，即将重载」）
                    report('uptodate', 100);
                    setText($('msg'), '✅ 已是最新版本 v' + CURRENT);
                    return;
                }
                runUpdate(null);
            }).catch(function (err) {
                report('error', 100, { error: (err && err.message) || String(err) });
            });
        }
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
