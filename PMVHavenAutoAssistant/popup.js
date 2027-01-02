/* PMV Haven | 极致播放自动化助手 — 扩展弹窗控制面板 (v1.7.4)
 * 替代原 Tampermonkey 的 GM_registerMenuCommand 菜单。
 * 设置读写 chrome.storage.local，键名与 content.js 严格一致：auto_<key>。
 * v1.2.0：默认全部为 false（每次开启新浏览器会话默认全关），由 content.js 在
 * 新会话首次加载时通过 chrome.storage.session 标记复位全部开关。
 * v1.3.1：移除「总开关」—— 每个子功能各自直接生效，弹窗内不再有总开关按钮/锁死态；
 * 版本号由 renderVersion() 从 manifest 动态读取（修复弹窗写死旧版本号）。
 *
 * 交互要点：
 *  - 首帧：HTML 先显示中性骨架（.wrap.is-loading），storage + 当前标签页都就绪后一次性淡入真实内容，避免默认态闪烁。
 *  - 写入：commit() 先乐观更新 state 并渲染，flushWrites() 串行、合并地落盘，快速连点不丢不乱。
 *  - 页面状态：tabs.onUpdated / tabs.onActivated / 窗口 focus 时刷新，不再只查一次。
 *  - openSite：初始化时绑定一次；按当前活动 tab 判断——已在播放列表页则重新加载，否则在新标签页打开（v1.6.1 起不再覆盖当前标签页）。
 *  - v1.5.0：点「⬇ 立即更新」→ 弹窗内进度条 0→100%（轮询守护进程 /progress）→ 走完自动重载扩展。
 *  - v1.5.1：进度条显示实时下载速度（MB/s 或 KB/s）；卡住/失败时出现「🔄 重试」按钮。
 *  - v1.6.0：页面右下角面板的更新操作逻辑与本弹窗完全对齐（同一套状态与文案）。
 *  - v1.6.1：跳转播放列表页改为在新标签页打开，不再覆盖当前标签页。
 *  - v1.7.0：更新器集成进插件——不再轮询本机守护进程；点「立即更新」打开扩展自带的更新窗口，
 *    进度从 chrome.storage.local 的 pmv_update_progress 读取；「重试」= 重新加载更新窗口。
 */
(function () {
    'use strict';

    const LABELS = {
        jump: '跳过卡顿',
        sound: '禁止静音',
        nopause: '禁止暂停',
        shuffle: '随机播放',
        loop: '循环播放',
        fullscreen: '全屏播放'
    };

    // 与 content.js 的 MENU_ORDER 顺序一致
    const MENU_ORDER = ['shuffle', 'loop', 'fullscreen', 'nopause', 'sound', 'jump'];
    const SUB_KEYS = ['jump', 'sound', 'nopause', 'shuffle', 'loop', 'fullscreen'];

    // v1.3.1：去掉 master（总开关）。旧版残留的 auto_master 键不再读取也不再写入。
    const DEFAULTS = {
        jump: false,
        sound: false,
        nopause: false,
        shuffle: false,
        loop: false,
        fullscreen: false
    };

    const PLAYLIST_URL = 'https://pmvhaven.com/playlists';
    const READ_TIMEOUT_MS = 800;   // storage 回调异常时用默认值兜底
    const REVEAL_TIMEOUT_MS = 700; // 最迟此刻揭示界面，避免骨架常驻

    function storeKey(key) { return 'auto_' + key; }

    const STORE_DEFAULTS = (function () {
        const o = {};
        Object.keys(DEFAULTS).forEach(function (k) { o[storeKey(k)] = DEFAULTS[k]; });
        return o;
    })();

    const el = {
        wrap: document.getElementById('wrap'),
        grid: document.getElementById('toggleGrid'),
        statusDot: document.getElementById('statusDot'),
        allOn: document.getElementById('allOn'),
        allOff: document.getElementById('allOff'),
        pageState: document.getElementById('pageState'),
        openSite: document.getElementById('openSite'),
        resetBtn: document.getElementById('resetBtn'),
        extVer: document.getElementById('extVer'),
        updateMsg: document.getElementById('updateMsg'),
        checkUpdateBtn: document.getElementById('checkUpdateBtn'),
        applyUpdateBtn: document.getElementById('applyUpdateBtn'),
        updateProgress: document.getElementById('updateProgress'),
        updateProgressFill: document.getElementById('updateProgressFill'),
        updateRetryBtn: document.getElementById('retryUpdateBtn')
    };

    let state = Object.assign({}, DEFAULTS);
    let ready = false;             // 首帧是否已揭示
    let currentTabId = null;       // 当前活动 tab id（首次查询前为 null）
    let currentMode = 'unknown';   // ok | other-page | offsite | unknown
    let resetFlashing = false;
    let resetTimer = 0;
    let tabTimer = 0;

    // ---------- 写入队列（串行 + 同键合并） ----------
    const pendingWrites = {}; // 待写：storeKey -> 最新值
    const inFlight = {};      // 正在写：storeKey -> 值
    let flushing = false;

    function commit(patch) {
        Object.keys(patch).forEach(function (k) {
            state[k] = patch[k];
            pendingWrites[storeKey(k)] = patch[k];
        });
        render();
        flushWrites();
    }

    function flushWrites() {
        if (flushing) return;
        const keys = Object.keys(pendingWrites);
        if (!keys.length) return;
        const obj = {};
        keys.forEach(function (sk) {
            obj[sk] = pendingWrites[sk];
            inFlight[sk] = pendingWrites[sk];
            delete pendingWrites[sk];
        });
        flushing = true;
        try {
            chrome.storage.local.set(obj, function () {
                void chrome.runtime.lastError;
                flushing = false;
                keys.forEach(function (sk) {
                    // 若期间又有同键新值排队，保留 inFlight 以忽略旧值回声
                    if (!(sk in pendingWrites)) delete inFlight[sk];
                });
                if (Object.keys(pendingWrites).length) flushWrites();
            });
        } catch (err) {
            flushing = false;
            keys.forEach(function (sk) { delete inFlight[sk]; });
        }
    }

    // ---------- 读取 ----------
    function readState() {
        return new Promise(function (resolve) {
            let settled = false;
            function finish(items) {
                if (settled) return;
                settled = true;
                const out = Object.assign({}, DEFAULTS);
                if (items) {
                    Object.keys(DEFAULTS).forEach(function (k) {
                        const v = items[storeKey(k)];
                        if (typeof v === 'boolean') out[k] = v;
                    });
                }
                resolve(out);
            }
            const timer = setTimeout(function () { finish(null); }, READ_TIMEOUT_MS);
            try {
                chrome.storage.local.get(STORE_DEFAULTS, function (items) {
                    clearTimeout(timer);
                    if (chrome.runtime.lastError || !items) { finish(null); return; }
                    finish(items);
                });
            } catch (err) {
                clearTimeout(timer);
                finish(null);
            }
        });
    }

    // ---------- 渲染 ----------
    function buildGrid() {
        el.grid.innerHTML = '';
        MENU_ORDER.forEach(function (key) {
            const item = document.createElement('div');
            item.className = 'item';
            item.dataset.key = key;
            item.setAttribute('role', 'switch');
            item.setAttribute('aria-checked', 'false');
            item.setAttribute('aria-label', LABELS[key]);
            item.tabIndex = 0;
            item.innerHTML = '<span class="item-label"></span><span class="switch" aria-hidden="true"></span>';
            item.firstChild.textContent = LABELS[key];
            item.addEventListener('click', function () { toggleItem(key); });
            item.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                    e.preventDefault();
                    toggleItem(key);
                }
            });
            el.grid.appendChild(item);
        });
    }

    function isDefaultState() {
        return Object.keys(DEFAULTS).every(function (k) { return state[k] === DEFAULTS[k]; });
    }

    function renderReset() {
        if (resetFlashing) {
            el.resetBtn.disabled = true;
            el.resetBtn.textContent = '已恢复';
            el.resetBtn.classList.add('done');
            return;
        }
        el.resetBtn.classList.remove('done');
        el.resetBtn.textContent = '恢复默认';
        el.resetBtn.disabled = isDefaultState();
        el.resetBtn.setAttribute('title', el.resetBtn.disabled ? '当前已是默认设置（全部关闭）' : '全部恢复为默认（关闭）');
    }

    function render() {
        // v1.3.1：无总开关。任何子功能都可独立开关、直接生效。
        const anyOn = SUB_KEYS.some(function (k) { return !!state[k]; });
        if (el.statusDot) el.statusDot.classList.toggle('off', !anyOn);
        el.allOn.disabled = false;

        // 子功能
        Array.prototype.forEach.call(el.grid.children, function (item) {
            const key = item.dataset.key;
            const active = !!state[key];
            item.classList.toggle('active', active);
            item.classList.remove('locked');
            item.setAttribute('aria-checked', active ? 'true' : 'false');
            item.setAttribute('aria-disabled', 'false');
        });

        renderReset();
    }

    function toggleItem(key) {
        if (!(key in DEFAULTS)) return;
        const patch = {};
        patch[key] = !state[key];
        commit(patch);
    }

    // ---------- 版本更新（v1.4.1：弹窗内即可「检查更新」→ 有新版本「立即更新」；断网按已是最新显示） ----------
    const REPO_API_LATEST = 'https://api.github.com/repos/TjGai/PMVHavenAutoAssistant/releases/latest';
    const RELEASE_DL_PREFIX = 'https://github.com/TjGai/PMVHavenAutoAssistant/releases/download/v';
    const UPDATE_TTL_MS = 60000;      // 60s 内重复打开弹窗不重复请求
    const UPDATE_TIMEOUT_MS = 8000;   // 超时按失败处理

    const updateState = {
        checked: false,
        checking: false,
        hasUpdate: false,
        latest: '',
        current: '',
        failed: false,
        applying: false,
        applied: false,
        appliedVersion: '',
        manualNote: '',
        progress: null,       // v1.5.0：{ phase, percent, latest, version, error }
        checkedAt: 0
    };
    let updateInFlight = false;
    let updateReqSeq = 0;
    // v1.7.0：更新由扩展自带的更新窗口完成，进度从 chrome.storage.local 的 pmv_update_progress 读取
    const PROGRESS_KEY = 'pmv_update_progress';
    function readStoredProgress() {
        return new Promise(function (resolve) {
            try {
                if (chrome && chrome.storage && chrome.storage.local) {
                    chrome.storage.local.get(PROGRESS_KEY, function (it) {
                        void chrome.runtime.lastError;
                        resolve((it && it[PROGRESS_KEY]) || null);
                    });
                    return;
                }
            } catch (err) { /* ignore */ }
            resolve(null);
        });
    }
    let progressTimer = 0;
    let progressSeq = 0;

    function getVersion() {
        try {
            const m = chrome.runtime.getManifest();
            if (m && m.version) return String(m.version);
        } catch (err) { /* ignore */ }
        return '';
    }

    // true 表示 remote 比 local 新（1.10.0 > 1.9.0）
    function isVersionNewer(remote, local) {
        const a = String(remote || '').replace(/^v/i, '').split('.').map(function (x) { return parseInt(x, 10) || 0; });
        const b = String(local || '').replace(/^v/i, '').split('.').map(function (x) { return parseInt(x, 10) || 0; });
        const n = Math.max(a.length, b.length);
        for (let i = 0; i < n; i++) {
            const x = a[i] || 0, y = b[i] || 0;
            if (x > y) return true;
            if (x < y) return false;
        }
        return false;
    }

    // v1.5.1：实时下载速度文案 —— 1MB/s 以上用 MB/s，以下用 KB/s
    function formatSpeed(bytesPerSec) {
        const n = Number(bytesPerSec) || 0;
        if (n <= 0) return '';
        if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB/s';
        const kb = n / 1024;
        return (kb >= 100 ? Math.round(kb) : kb.toFixed(1)) + ' KB/s';
    }

    function progressText(p) {
        if (!p) return '';
        const pct = Math.max(0, Math.min(100, p.percent || 0));
        const v = p.latest || updateState.latest || '';
        if (p.stall === true && p.phase !== 'done' && p.phase !== 'error') {
            return '⚠️ 更新卡住了（已 ' + Math.round((p.sinceProgressMs || 0) / 1000) + 's 无进度），点下方「重试」';
        }
        switch (p.phase) {
            case 'checking': return '⏳ 正在检查更新…';
            case 'auth': return '📁 请在更新窗口里点「选择更新目录」授权';
            case 'downloading': {
                const sp = formatSpeed(p.speed);
                return '⬇ 正在下载 v' + v + ' ' + pct + '%' + (sp ? ' · ' + sp : '');
            }
            case 'verifying': return '🔍 正在校验文件 ' + pct + '%';
            case 'extracting': return '📦 正在解压 ' + pct + '%';
            case 'applying': return '🧩 正在替换文件 ' + pct + '%';
            case 'done': return '✅ 更新完成 v' + v + '（' + pct + '%），即将自动重载';
            case 'uptodate': return '✅ 已是最新版本 v' + (p.version || getVersion());
            case 'error': return '⚠️ 更新失败' + (p.error ? '：' + p.error : '');
            default: return '';
        }
    }

    function renderProgress() {
        const p = updateState.progress;
        const show = !!(p && p.phase && p.phase !== 'idle');
        // v1.5.1：卡住 / 失败时显示「重试」按钮
        if (el.updateRetryBtn) {
            const showRetry = !!(p && (p.stall === true || p.phase === 'error'));
            el.updateRetryBtn.style.display = showRetry ? '' : 'none';
        }
        if (el.updateProgress) {
            el.updateProgress.classList.toggle('on', show);
            if (show) {
                const pct = Math.max(0, Math.min(100, p.percent || 0));
                el.updateProgress.setAttribute('aria-valuenow', String(pct));
                if (el.updateProgressFill) {
                    el.updateProgressFill.style.width = pct + '%';
                    el.updateProgressFill.classList.toggle('done', p.phase === 'done');
                    el.updateProgressFill.classList.toggle('error', p.phase === 'error');
                }
            }
        }
        return show;
    }

    function renderUpdate() {
        if (!el.updateMsg) return;
        const cur = updateState.current || getVersion();
        const progShown = renderProgress();
        let text = '当前版本 v' + cur;
        let cls = '';
        if (progShown) {
            // v1.5.0：进度条阶段文案优先（下载/校验/解压/替换/完成/失败）
            text = progressText(updateState.progress);
            cls = updateState.progress.phase === 'done' ? 'ok' : (updateState.progress.phase === 'error' ? 'warn' : '');
        } else if (updateState.applied) {
            text = '✅ 更新已应用 v' + (updateState.appliedVersion || updateState.latest) + '，即将自动重载';
            cls = 'ok';
        } else if (updateState.applying) {
            text = '⏳ 正在自动更新到 v' + updateState.latest + '…';
            cls = 'ok';
        } else if (updateState.checking) {
            text = '正在检查最新版本…';
        } else if (updateState.manualNote) {
            text = updateState.manualNote;
            cls = 'warn';
        } else if (updateState.hasUpdate) {
            text = '🆕 发现新版本 v' + updateState.latest;
            cls = 'new';
        } else if (updateState.checked) {
            // v1.4.1：断网/检测失败与「确实是最新」都显示同一句「已是最新版本」，不显示失败提示
            text = '✅ 已是最新版本 v' + cur;
            cls = 'ok';
        }
        if (el.updateMsg.textContent !== text) el.updateMsg.textContent = text;
        el.updateMsg.className = 'update-msg' + (cls ? ' ' + cls : '');

        if (el.checkUpdateBtn) {
            const busy = updateState.checking || updateState.applying;
            const checkText = updateState.checking ? '⏳ 检查中...' : '🔄 检查更新';
            if (el.checkUpdateBtn.textContent !== checkText) el.checkUpdateBtn.textContent = checkText;
            el.checkUpdateBtn.disabled = busy;
        }
        if (el.applyUpdateBtn) {
            const show = updateState.hasUpdate && !updateState.applying && !updateState.applied;
            el.applyUpdateBtn.style.display = show ? '' : 'none';
            const applyText = updateState.applying ? '⏳ 更新中...' : '⬇ 立即更新';
            if (el.applyUpdateBtn.textContent !== applyText) el.applyUpdateBtn.textContent = applyText;
            el.applyUpdateBtn.disabled = updateState.applying || updateState.applied;
        }
    }

    // manual=true 表示用户点了「🔄 检查更新」：不受 TTL / in-flight 限制，点一下必有反馈
    function checkUpdate(manual) {
        const now = Date.now();
        if (!manual) {
            if (updateState.checking || updateInFlight) return;
            if (updateState.checked && now - updateState.checkedAt < UPDATE_TTL_MS) return;
        }
        updateInFlight = true;
        const seq = ++updateReqSeq;
        const cur = getVersion();
        updateState.current = cur;
        updateState.checking = true;
        updateState.failed = false;
        updateState.manualNote = '';
        // v1.7.0：手动检查也清掉已完成的旧进度（与面板一致）
        if (manual || (updateState.progress && updateState.progress.phase !== 'done')) updateState.progress = null;
        if (manual) { updateState.applied = false; updateState.appliedVersion = ''; updateState.applying = false; }
        renderUpdate();
        let finished = false;
        let timer = 0;
        function finish(latest, hasUpdate, failed) {
            if (finished || seq !== updateReqSeq) return; // 已被更新的请求取代
            finished = true;
            if (timer) { clearTimeout(timer); timer = 0; }
            updateInFlight = false;
            updateState.checking = false;
            updateState.checked = true;
            updateState.checkedAt = Date.now();
            updateState.failed = !!failed;
            updateState.hasUpdate = !failed && !!hasUpdate;
            updateState.latest = (latest || '').replace(/^v/i, '');
            renderUpdate();
        }
        try {
            fetch(REPO_API_LATEST, { cache: 'no-store' })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (j) {
                    const latest = j && typeof j.tag_name === 'string' ? j.tag_name.replace(/^v/i, '') : '';
                    if (!latest) { finish('', false, true); return; }
                    finish(latest, isVersionNewer(latest, cur), false);
                })
                .catch(function () { finish('', false, true); });
        } catch (err) { finish('', false, true); }
        timer = setTimeout(function () { finish('', false, true); }, UPDATE_TIMEOUT_MS);
    }

    function downloadCrxFallback() {
        const latest = updateState.latest;
        if (!latest) return;
        try {
            const a = document.createElement('a');
            a.href = RELEASE_DL_PREFIX + latest + '/PMVHavenAutoAssistant-v' + latest + '.crx';
            a.download = 'PMVHavenAutoAssistant-v' + latest + '.crx';
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            setTimeout(function () { if (a.parentNode) a.parentNode.removeChild(a); }, 1500);
            updateState.manualNote = '无法打开更新窗口：已下载 .crx，拖入 chrome://extensions 安装';
        } catch (err) {
            updateState.manualNote = '无法打开更新窗口，请稍后重试';
        }
        updateState.applying = false;
        renderUpdate();
    }

    function stopProgressPoll() {
        if (progressTimer) { clearInterval(progressTimer); progressTimer = 0; }
    }

    // v1.5.0：轮询守护进程 /progress（每 250ms）→ 进度条 0→100%
    function startProgressPoll(seq) {
        stopProgressPoll();
        const tick = function () {
            if (seq !== progressSeq) { stopProgressPoll(); return; }
            readStoredProgress()
                .then(function (p) {
                    if (seq !== progressSeq) return;
                    if (!p || !p.phase || p.phase === 'idle') return;
                    if (p.phase !== 'done' && p.phase !== 'error' && p.phase !== 'uptodate' && p.phase !== 'auth' && p.phase !== 'checking') {
                        const since = Number(p.sinceProgressMs) || 0;
                        if (since > 10000) p.stall = true;
                    }
                    updateState.progress = p;
                    if (p.phase === 'done') {
                        updateState.hasUpdate = false;
                        updateState.applying = false;
                        updateState.applied = true;
                        updateState.appliedVersion = p.latest || updateState.latest;
                        updateState.latest = p.latest || updateState.latest;
                    }
                    if (p.phase === 'error') updateState.applying = false;
                    renderUpdate();
                    // uptodate 可能是上一次检查的残留（本次更新还没开始下载），不能停轮询
                    if (p.phase === 'done' || p.phase === 'error') stopProgressPoll();
                })
                .catch(function () { /* 读取失败：不打断，等下一轮 */ });
        };
        tick();
        progressTimer = setInterval(tick, 250);
    }

    function applyUpdate() {
        if (!updateState.hasUpdate || updateState.applying || updateState.applied) return;
        updateState.applying = true;
        updateState.manualNote = '';
        updateState.progress = { phase: 'checking', percent: 0, latest: updateState.latest, version: getVersion(), error: '', speed: 0, stall: false };
        renderUpdate();
        const seq = ++progressSeq;
        startProgressPoll(seq);
        try {
            if (chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
                chrome.runtime.sendMessage({ type: 'pmv_update_apply', target: updateState.latest || '' }, function (r) {
                    void chrome.runtime.lastError;
                    // v1.7.0：后台已打开扩展自带的更新窗口 → 保持 applying，进度由轮询 storage 驱动
                    if (r && r.ok && r.started) return;
                    if (r && r.ok) {
                        updateState.applying = false;
                        updateState.progress = { phase: 'error', percent: 100, latest: updateState.latest, error: '更新窗口没有打开', speed: 0, stall: false };
                        stopProgressPoll();
                        updateState.manualNote = '更新窗口没有打开，请再试一次';
                        renderUpdate();
                        return;
                    }
                    stopProgressPoll();
                    updateState.applying = false;
                    updateState.progress = null;
                    downloadCrxFallback();
                });
                return;
            }
        } catch (err) { /* 走降级路径 */ }
        stopProgressPoll();
        updateState.applying = false;
        updateState.progress = null;
        downloadCrxFallback();
    }

    // v1.7.0：卡住/失败时「重试」——让后台重新加载扩展自带的更新窗口（复用同一窗口），
    // 进度仍由轮询 storage（pmv_update_progress）驱动
    function retryUpdate() {
        if (!updateState.hasUpdate && !updateState.progress) return;
        updateState.hasUpdate = true;
        updateState.applying = true;
        updateState.manualNote = '';
        updateState.progress = { phase: 'checking', percent: 0, latest: updateState.latest, version: getVersion(), error: '', speed: 0, stall: false };
        renderUpdate();
        const seq = ++progressSeq;
        startProgressPoll(seq);
        try {
            if (chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
                chrome.runtime.sendMessage({ type: 'pmv_update_apply', target: updateState.latest || '', retry: true }, function (r) {
                    void chrome.runtime.lastError;
                    if (r && r.ok && r.started) return;
                    if (r && r.ok) {
                        updateState.applying = false;
                        updateState.progress = { phase: 'error', percent: 100, latest: updateState.latest, error: '更新窗口没有打开', speed: 0, stall: false };
                        stopProgressPoll();
                        updateState.manualNote = '更新窗口没有打开，请再试一次';
                        renderUpdate();
                        return;
                    }
                    stopProgressPoll();
                    updateState.applying = false;
                    updateState.progress = null;
                    downloadCrxFallback();
                });
                return;
            }
        } catch (err) { /* 走降级路径 */ }
        stopProgressPoll();
        updateState.applying = false;
        updateState.progress = null;
        downloadCrxFallback();
    }

    // ---------- 页面状态 ----------
    function queryActiveTab() {
        return new Promise(function (resolve) {
            try {
                chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
                    if (chrome.runtime.lastError || !tabs || !tabs.length) { resolve(null); return; }
                    resolve(tabs[0]);
                });
            } catch (err) {
                resolve(null);
            }
        });
    }

    // 无需 tabs 权限：有 host_permissions 的页面能读到 url，其余页面 url 为 undefined，属正常
    function classify(tab) {
        if (!tab) return { mode: 'unknown', text: '无法读取当前标签页', cls: 'warn' };
        let u = null;
        if (tab.url) {
            try { u = new URL(tab.url); } catch (err) { u = null; }
        }
        if (!u) return { mode: 'offsite', text: '当前不在 pmvhaven.com 播放列表页', cls: 'warn' };
        const host = (u.hostname || '').toLowerCase();
        const onSite = host === 'pmvhaven.com' || host.slice(-14) === '.pmvhaven.com';
        if (!onSite) return { mode: 'offsite', text: '当前不在 pmvhaven.com 播放列表页', cls: 'warn' };
        if ((u.pathname || '').indexOf('/playlists') === 0) {
            return { mode: 'ok', text: '当前页面已生效 · 全自动监控运行中', cls: 'ok' };
        }
        return { mode: 'other-page', text: '当前在 pmvhaven.com，请前往播放列表页（/playlists）', cls: 'warn' };
    }

    // v1.6.1：跳转播放列表页改为「新标签页打开」，不再覆盖当前标签页
    function updateOpenSite(mode) {
        let label = '在新标签页打开播放列表页 →';
        let title = '在新标签页打开 ' + PLAYLIST_URL;
        if (mode === 'ok') {
            label = '↻ 重新加载播放列表页';
            title = '重新加载当前标签页，让最新设置立即生效';
        } else if (mode === 'other-page') {
            label = '在新标签页前往播放列表页 →';
        }
        el.openSite.textContent = label;
        el.openSite.setAttribute('title', title);
        el.openSite.classList.toggle('reload', mode === 'ok');
    }

    function setPageState(text, cls) {
        el.pageState.textContent = text;
        el.pageState.className = 'page-state' + (cls ? ' ' + cls : '');
    }

    function applyTab(tab) {
        currentTabId = tab && typeof tab.id === 'number' ? tab.id : null;
        const info = classify(tab);
        currentMode = info.mode;
        setPageState(info.text, info.cls);
        updateOpenSite(info.mode);
    }

    function checkTab() {
        return queryActiveTab().then(function (tab) {
            applyTab(tab);
        }, function () { /* 保持现状 */ });
    }

    function scheduleTabCheck(delay) {
        clearTimeout(tabTimer);
        tabTimer = setTimeout(function () { checkTab(); }, typeof delay === 'number' ? delay : 60);
    }

    // ---------- 事件 ----------
    // v1.6.1：普通点击也在新标签页打开播放列表页（不再用 tabs.update 覆盖当前标签页）
    function onOpenSite(ev) {
        // 修饰键点击保留浏览器默认行为（新标签/新窗口打开）
        if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        ev.preventDefault();
        queryActiveTab().then(function (tab) {
            const info = classify(tab);
            const tabId = tab && typeof tab.id === 'number' ? tab.id : undefined;
            try {
                if (info.mode === 'ok' && tabId !== undefined) {
                    // 当前标签页已经在播放列表页：仍是「重新加载当前页」让设置立即生效
                    setPageState('正在重新加载播放列表页…', '');
                    chrome.tabs.reload(tabId, {}, function () { void chrome.runtime.lastError; });
                    return;
                }
                setPageState('正在新标签页打开播放列表页…', '');
                chrome.tabs.create({ url: PLAYLIST_URL }, function () { void chrome.runtime.lastError; });
            } catch (err) {
                setPageState('无法打开新标签页，请手动打开 ' + PLAYLIST_URL, 'warn');
            }
        });
    }

    function onReset() {
        if (isDefaultState()) return;
        const patch = {};
        Object.keys(DEFAULTS).forEach(function (k) { patch[k] = DEFAULTS[k]; });
        resetFlashing = true;
        commit(patch);
        clearTimeout(resetTimer);
        resetTimer = setTimeout(function () {
            resetFlashing = false;
            render();
        }, 1100);
    }

    function bulkPatch(val) {
        const patch = {};
        SUB_KEYS.forEach(function (k) { patch[k] = val; });
        return patch;
    }

    function bindEvents() {
        el.allOn.addEventListener('click', function () {
            commit(bulkPatch(true));
        });
        el.allOff.addEventListener('click', function () {
            commit(bulkPatch(false));
        });
        el.resetBtn.addEventListener('click', onReset);
        el.openSite.addEventListener('click', onOpenSite);
        if (el.checkUpdateBtn) el.checkUpdateBtn.addEventListener('click', function () { checkUpdate(true); });
        if (el.applyUpdateBtn) el.applyUpdateBtn.addEventListener('click', applyUpdate);
        if (el.updateRetryBtn) el.updateRetryBtn.addEventListener('click', retryUpdate);
    }

    function bindTabWatchers() {
        try {
            chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
                if (currentTabId === null) { scheduleTabCheck(80); return; }
                if (tabId !== currentTabId) return;
                if (changeInfo.url) {
                    // 地址已变化：立即按新地址判定，无需等待加载完成
                    applyTab({ id: tabId, url: changeInfo.url });
                } else if (changeInfo.status) {
                    scheduleTabCheck(80);
                }
            });
            chrome.tabs.onActivated.addListener(function () {
                scheduleTabCheck(0);
            });
            chrome.windows.onFocusChanged.addListener(function (winId) {
                if (winId !== chrome.windows.WINDOW_ID_NONE) scheduleTabCheck(0);
            });
        } catch (err) { /* ignore */ }
        window.addEventListener('focus', function () { scheduleTabCheck(0); });
    }

    function bindStorageWatcher() {
        try {
            chrome.storage.onChanged.addListener(function (changes, area) {
                if (area !== 'local' || !ready) return;
                let touched = false;
                Object.keys(DEFAULTS).forEach(function (k) {
                    const sk = storeKey(k);
                    const ch = changes[sk];
                    if (!ch || typeof ch.newValue !== 'boolean') return;
                    if (sk in inFlight || sk in pendingWrites) return; // 自己写入的回声，忽略
                    if (state[k] !== ch.newValue) {
                        state[k] = ch.newValue;
                        touched = true;
                    }
                });
                if (touched) render();
            });
        } catch (err) { /* ignore */ }
    }

    // ---------- 初始化 ----------
    // 版本号直接取 chrome.runtime.getManifest()，以后升级只需改 manifest.json，永不与浏览器显示不一致
    function renderVersion() {
        if (!el.extVer) return;
        try {
            const m = chrome.runtime.getManifest();
            if (m && m.version) el.extVer.textContent = 'v' + m.version;
        } catch (err) { /* 保持 HTML 中的静态兜底文本 */ }
    }

    function init() {
        renderVersion();
        buildGrid();
        bindEvents();
        bindTabWatchers();
        bindStorageWatcher();
        renderUpdate();
        checkUpdate(false); // 打开弹窗先自动查一次（60s 内不重复请求）；点「🔄 检查更新」可随时强制刷新

        let storageDone = false;
        let tabDone = false;
        let revealed = false;

        function reveal() {
            if (revealed) return;
            revealed = true;
            ready = true;
            el.wrap.classList.remove('is-loading');
            el.wrap.classList.add('is-ready');
        }
        function maybeReveal() {
            if (storageDone && tabDone) reveal();
        }

        readState().then(function (s) {
            state = s;
            storageDone = true;
            render();
            maybeReveal();
        });
        checkTab().then(function () {
            tabDone = true;
            maybeReveal();
        });
        // 兜底：极端情况下（回调不触发等）也要把界面揭示出来
        setTimeout(reveal, REVEAL_TIMEOUT_MS);
    }

    init();
})();
