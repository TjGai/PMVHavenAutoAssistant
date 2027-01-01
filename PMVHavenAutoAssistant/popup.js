/* PMV Haven | 极致播放自动化助手 — 扩展弹窗控制面板 (v1.3.0)
 * 替代原 Tampermonkey 的 GM_registerMenuCommand 菜单。
 * 设置读写 chrome.storage.local，键名与 content.js 严格一致：auto_<key>。
 * v1.2.0：默认全部为 false（每次开启新浏览器会话默认全关），由 content.js 在
 * 新会话首次加载时通过 chrome.storage.session 标记复位全部开关。
 *
 * 交互要点：
 *  - 首帧：HTML 先显示中性骨架（.wrap.is-loading），storage + 当前标签页都就绪后一次性淡入真实内容，避免默认态闪烁。
 *  - 写入：commit() 先乐观更新 state 并渲染，flushWrites() 串行、合并地落盘，快速连点不丢不乱。
 *  - 页面状态：tabs.onUpdated / tabs.onActivated / 窗口 focus 时刷新，不再只查一次。
 *  - openSite：初始化时绑定一次；按当前活动 tab 判断——已在播放列表页则重新加载，否则在当前标签页跳转（不新开标签）。
 */
(function () {
    'use strict';

    const LABELS = {
        master: '总开关',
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

    const DEFAULTS = {
        master: false,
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
        masterBtn: document.getElementById('masterBtn'),
        masterDot: document.getElementById('masterDot'),
        lockHint: document.getElementById('lockHint'),
        allOn: document.getElementById('allOn'),
        allOff: document.getElementById('allOff'),
        pageState: document.getElementById('pageState'),
        openSite: document.getElementById('openSite'),
        resetBtn: document.getElementById('resetBtn'),
        extVer: document.getElementById('extVer')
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
        // 总开关
        el.masterBtn.textContent = state.master ? '总开关：开' : '总开关：停';
        el.masterBtn.classList.toggle('off', !state.master);
        el.masterBtn.setAttribute('aria-pressed', state.master ? 'true' : 'false');
        el.masterBtn.setAttribute('aria-label', state.master ? '总开关：开，点击关闭' : '总开关：停，点击开启');
        el.masterDot.classList.toggle('off', !state.master);
        el.lockHint.classList.toggle('show', !state.master);
        el.allOn.disabled = !state.master;
        el.allOff.disabled = !state.master;

        // 子功能
        Array.prototype.forEach.call(el.grid.children, function (item) {
            const key = item.dataset.key;
            const active = !!state[key];
            const locked = !state.master && key !== 'master';
            item.classList.toggle('active', active);
            item.classList.toggle('locked', locked);
            item.setAttribute('aria-checked', active ? 'true' : 'false');
            item.setAttribute('aria-disabled', locked ? 'true' : 'false');
        });

        renderReset();
    }

    function toggleItem(key) {
        if (key !== 'master' && !state.master) return;
        const patch = {};
        patch[key] = !state[key];
        commit(patch);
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

    function updateOpenSite(mode) {
        let label = '在当前标签页打开播放列表页 →';
        let title = '在当前标签页跳转到 ' + PLAYLIST_URL;
        if (mode === 'ok') {
            label = '↻ 重新加载播放列表页';
            title = '重新加载当前标签页，让最新设置立即生效';
        } else if (mode === 'other-page') {
            label = '前往播放列表页 →';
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
    function onOpenSite(ev) {
        // 修饰键点击保留浏览器默认行为（新标签/新窗口打开），普通点击走当前标签页
        if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        ev.preventDefault();
        queryActiveTab().then(function (tab) {
            const info = classify(tab);
            const tabId = tab && typeof tab.id === 'number' ? tab.id : undefined;
            try {
                if (info.mode === 'ok' && tabId !== undefined) {
                    setPageState('正在重新加载播放列表页…', '');
                    chrome.tabs.reload(tabId, {}, function () { void chrome.runtime.lastError; });
                    return;
                }
                setPageState('正在前往播放列表页…', '');
                if (tabId !== undefined) {
                    chrome.tabs.update(tabId, { url: PLAYLIST_URL }, function () { void chrome.runtime.lastError; });
                } else {
                    chrome.tabs.update({ url: PLAYLIST_URL }, function () { void chrome.runtime.lastError; });
                }
            } catch (err) {
                setPageState('无法操作当前标签页，请手动打开 ' + PLAYLIST_URL, 'warn');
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
        el.masterBtn.addEventListener('click', function () {
            const patch = {};
            patch.master = !state.master;
            commit(patch);
        });
        el.allOn.addEventListener('click', function () {
            if (!state.master) return;
            commit(bulkPatch(true));
        });
        el.allOff.addEventListener('click', function () {
            if (!state.master) return;
            commit(bulkPatch(false));
        });
        el.resetBtn.addEventListener('click', onReset);
        el.openSite.addEventListener('click', onOpenSite);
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
