/* PMV Haven | 极致播放自动化助手 — 扩展弹窗控制面板
 * 替代原 Tampermonkey 的 GM_registerMenuCommand 菜单。
 * 设置读写 chrome.storage.local（键名与脚本保持一致：auto_xxx）。 */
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

    // 与原脚本 MENU_ORDER 顺序一致
    const MENU_ORDER = ['shuffle', 'loop', 'fullscreen', 'nopause', 'sound', 'jump'];
    const SUB_KEYS = ['jump', 'sound', 'nopause', 'shuffle', 'loop', 'fullscreen'];

    const DEFAULTS = {
        master: true,
        jump: true,
        sound: true,
        nopause: true,
        shuffle: true,
        loop: true,
        fullscreen: true
    };

    const STORE_DEFAULTS = (function () {
        const o = {};
        Object.keys(DEFAULTS).forEach(function (k) { o['auto_' + k] = DEFAULTS[k]; });
        return o;
    })();

    let state = Object.assign({}, DEFAULTS);

    const el = {
        grid: document.getElementById('toggleGrid'),
        masterBtn: document.getElementById('masterBtn'),
        masterDot: document.getElementById('masterDot'),
        lockHint: document.getElementById('lockHint'),
        allOn: document.getElementById('allOn'),
        allOff: document.getElementById('allOff'),
        pageState: document.getElementById('pageState'),
        openSite: document.getElementById('openSite')
    };

    function storeKey(key) { return 'auto_' + key; }

    function readAll() {
        return new Promise(function (resolve) {
            try {
                chrome.storage.local.get(STORE_DEFAULTS, function (items) {
                    const out = Object.assign({}, DEFAULTS);
                    if (!chrome.runtime.lastError && items) {
                        Object.keys(DEFAULTS).forEach(function (k) {
                            const v = items['auto_' + k];
                            if (typeof v === 'boolean') out[k] = v;
                        });
                    }
                    resolve(out);
                });
            } catch (err) {
                resolve(Object.assign({}, DEFAULTS));
            }
        });
    }

    function write(patch) {
        const obj = {};
        Object.keys(patch).forEach(function (k) { obj[storeKey(k)] = patch[k]; });
        try {
            chrome.storage.local.set(obj, function () { void chrome.runtime.lastError; });
        } catch (err) { /* ignore */ }
        Object.keys(patch).forEach(function (k) { state[k] = patch[k]; });
    }

    // ---------- 渲染 ----------
    function buildGrid() {
        el.grid.innerHTML = '';
        MENU_ORDER.forEach(function (key) {
            const item = document.createElement('div');
            item.className = 'item';
            item.dataset.key = key;
            item.setAttribute('role', 'switch');
            item.tabIndex = 0;
            item.innerHTML = '<span class="item-label">' + LABELS[key] + '</span><span class="switch"></span>';
            const toggle = function () {
                if (key !== 'master' && !state.master) return;
                writeOne(key, !state[key]);
            };
            item.addEventListener('click', toggle);
            item.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
            });
            el.grid.appendChild(item);
        });
    }

    function writeOne(key, val) {
        const patch = {};
        patch[key] = val;
        write(patch);
        render();
    }

    function render() {
        // 总开关
        el.masterBtn.textContent = state.master ? '总开关：开' : '总开关：停';
        el.masterBtn.classList.toggle('off', !state.master);
        el.masterBtn.style.background = state.master ? 'var(--green)' : 'var(--red)';
        el.masterDot.classList.toggle('off', !state.master);
        el.lockHint.classList.toggle('show', !state.master);
        el.allOn.disabled = !state.master;
        el.allOff.disabled = !state.master;

        // 子功能
        Array.prototype.forEach.call(el.grid.children, function (item) {
            const key = item.dataset.key;
            const active = !!state[key];
            item.classList.toggle('active', active);
            item.classList.toggle('locked', !state.master && key !== 'master');
            item.setAttribute('aria-checked', active ? 'true' : 'false');
        });
    }

    // ---------- 页面状态 ----------
    function checkTab() {
        try {
            chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
                if (chrome.runtime.lastError || !tabs || !tabs.length) {
                    setPageState('无法读取当前标签页', 'warn');
                    return;
                }
                const url = tabs[0].url || '';
                if (url.indexOf('/playlists') > -1 && url.indexOf('pmvhaven.com') > -1) {
                    setPageState('当前页面已生效：' + '全自动监控运行中', 'ok');
                } else if (url.indexOf('pmvhaven.com') > -1) {
                    setPageState('请打开播放列表页（/playlists）后生效', 'warn');
                } else {
                    setPageState('当前不在 pmvhaven.com 播放列表页', 'warn');
                    if (tabs[0].id !== undefined) {
                        el.openSite.onclick = function (ev) {
                            ev.preventDefault();
                            try { chrome.tabs.update(tabs[0].id, { url: 'https://pmvhaven.com/playlists' }); } catch (err) {}
                        };
                    }
                }
            });
        } catch (err) {
            setPageState('无法读取当前标签页', 'warn');
        }
    }

    function setPageState(text, cls) {
        el.pageState.textContent = text;
        el.pageState.className = 'page-state ' + (cls || '');
    }

    // ---------- 事件 ----------
    el.masterBtn.addEventListener('click', function () {
        const next = !state.master;
        if (!next) {
            // 关闭总开关时一并停掉倒计时/全屏由 content script 处理
            writeOne('master', next);
        } else {
            writeOne('master', next);
        }
    });

    el.allOn.addEventListener('click', function () {
        if (!state.master) return;
        const patch = {};
        SUB_KEYS.forEach(function (k) { patch[k] = true; });
        write(patch);
        render();
    });

    el.allOff.addEventListener('click', function () {
        if (!state.master) return;
        const patch = {};
        SUB_KEYS.forEach(function (k) { patch[k] = false; });
        write(patch);
        render();
    });

    try {
        chrome.storage.onChanged.addListener(function (changes, area) {
            if (area !== 'local') return;
            let touched = false;
            Object.keys(DEFAULTS).forEach(function (k) {
                const ch = changes[storeKey(k)];
                if (ch && typeof ch.newValue === 'boolean' && state[k] !== ch.newValue) {
                    state[k] = ch.newValue;
                    touched = true;
                }
            });
            if (touched) render();
        });
    } catch (err) { /* ignore */ }

    // ---------- 初始化 ----------
    buildGrid();
    readAll().then(function (s) {
        state = s;
        render();
    }, function () {
        render();
    });
    checkTab();
})();
