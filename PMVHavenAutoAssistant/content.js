/* =========================================================================
 * PMV Haven | 极致播放自动化助手  v1.1.0  —  Chrome MV3 Content Script
 * 由 Tampermonkey 脚本（@version 5.0.0）移植：
 *   GM_getValue / GM_setValue        -> chrome.storage.local + 内存缓存
 *   GM_registerMenuCommand 菜单      -> 浏览器工具栏 popup 面板
 *   @match                           -> manifest.content_scripts.matches
 * 核心逻辑（全屏自动隐藏/恢复、虚拟全屏、跳过卡顿、禁止静音、禁止暂停、
 * 随机播放、循环播放、总开关与各子功能开关）保持不变。
 *
 * v1.1.0 稳定性修复：
 *   - SPA 路由：脚本在所有 pmvhaven 页面注入，由路由状态机在进入 /playlists* 时
 *     启动引擎、离开时停止；客户端点进播放列表页不再需要手动刷新。
 *   - 虚拟全屏改用 data-pmv-fs 属性 + 属性守护 MutationObserver（替代 class），
 *     避免站点重写 className 导致的“全屏 ↔ 恢复”周期性闪烁。
 *   - 多 video 场景按“正在播放 + 面积最大”选取主播放器，避免目标抖动。
 *
 * v1.0.0 性能重构（行为语义不变）：
 *   - 面板骨架只创建一次，运行期只用固定节点的 textContent / style / class
 *     局部更新（快照比对，值不变不写 DOM），不再整块重建 innerHTML。
 *   - 页面按钮扫描结果缓存（TTL + DOM 变化失效），改用 textContent，避免
 *     每秒 innerText 触发的强制同步布局。
 *   - 虚拟全屏样式表只注入一次，通过 video class + style.disabled 切换；
 *     状态未变化时不重复操作、不重复刷新面板；不再占用/覆盖 video.id。
 *   - MutationObserver 回调合并（节流 flush），忽略面板自身与 head 内变更。
 *   - 1s 轻量心跳只做内存/媒体属性判断；按钮扫描、全屏检查、音量锁定降频到
 *     2.5s，并在 video 事件（playing / pause / volumechange 等）上即时响应。
 *   - 清理死配置 autoSettingsInterval、冗余 stopCountdown 调用与恒真判断。
 * ========================================================================= */
(function () {
    'use strict';

    // 站点是 SPA：用户从首页一步步点进 /playlists/<id> 时属于客户端路由跳转，
    // 浏览器不会重新注入 content script，旧版靠“加载时判一次 URL”会直接 return 并永久失效。
    // 因此脚本在所有 pmvhaven 页面注入，由路由状态机决定何时启动/停止监控引擎。
    function isPlaylistRoute() {
        return (window.location.pathname || '').indexOf('/playlists') === 0;
    }

    // ==================== 配置与标签定义 ====================
    const LABELS = {
        master: '总开关',
        jump: '跳过卡顿',
        sound: '禁止静音',
        nopause: '禁止暂停',
        shuffle: '随机播放',
        loop: '循环播放',
        fullscreen: '全屏播放'
    };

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

    // 内存缓存：同步读取，等价于原来的 GM_getValue
    const cache = Object.assign({}, DEFAULTS);

    // 只读约定：内部一律直接读 cache，避免在每秒心跳的热路径上分配新对象
    function getLatestSettings() { return cache; }

    function storeKey(key) { return 'auto_' + key; }

    const PANEL_TITLE = 'HAVEN MONITOR v1.1.0';

    const config = {
        checkInterval: 1000,        // 轻量心跳：只做内存/媒体属性判断
        maintenanceInterval: 2500,  // 重活降频：按钮扫描 / 全屏检查 / 音量锁定
        jumpCountdown: 15,
        volumeThreshold: 0.99,
        defaultVolume: 1.0,
        maxMissingTime: 60,
        fullscreenRetryDelay: 15000,
        routePollInterval: 500    // SPA 路由兜底检测：仅比较 pathname 字符串，无 DOM 操作
    };

    // ==================== 监控引擎状态 ====================
    let lastJumpTime = 0;
    let lastCurrentTime = -1;
    let isCountdownActive = false;
    let jumpTimer = null;
    let countdownReason = '';
    let countdownTimeLeft = 0;
    let missingVideoSeconds = 0;
    let currentVideoElement = null;
    let currentNotification = null;
    let notificationTimeout = null;
    let lastManualExitTime = 0;
    let isPseudoFullscreenActive = false;

    // ==================== 设置持久化（替代 GM_setValue） ====================
    function loadSettings() {
        return new Promise(function (resolve) {
            let done = false;
            const finish = function () { if (!done) { done = true; resolve(); } };
            try {
                chrome.storage.local.get(STORE_DEFAULTS, function (items) {
                    if (!chrome.runtime.lastError && items) {
                        Object.keys(DEFAULTS).forEach(function (k) {
                            const v = items['auto_' + k];
                            if (typeof v === 'boolean') cache[k] = v;
                        });
                    }
                    finish();
                });
            } catch (err) {
                finish();
            }
            // 兜底：极端情况下 storage 回调不触发，1 秒后使用默认值继续
            setTimeout(finish, 1000);
        });
    }

    function persist(key, val) {
        cache[key] = val;
        try {
            const patch = {};
            patch[storeKey(key)] = val;
            chrome.storage.local.set(patch, function () { void chrome.runtime.lastError; });
        } catch (err) { /* 存储不可用时仅保留内存态 */ }
    }

    // ==================== 核心逻辑处理 ====================
    function applySettingSideEffects(key, val) {
        if ((key === 'master' && !val) || (key === 'jump' && !val)) {
            stopCountdown();
        }
        if (key === 'fullscreen' && !val) removeVirtualFullscreen();
        // 打开关键功能后立即（异步）跑一次重活，无需等下一个 2.5s 周期
        if ((key === 'fullscreen' && val) || (key === 'sound' && val) || (key === 'master' && val)) {
            requestMaintenance(0);
        }
    }

    function saveSetting(key, val) {
        const s = getLatestSettings();
        if (key !== 'master' && !s.master) return;
        persist(key, val);
        applySettingSideEffects(key, val);
        refreshUI();
    }

    function enableAllSubs() {
        if (!getLatestSettings().master) return;
        SUB_KEYS.forEach(function (k) { persist(k, true); });
        showPanelNotification('已一键开启所有子功能', 'success');
        refreshUI();
        requestMaintenance(0);
    }

    function disableAllSubs() {
        if (!getLatestSettings().master) return;
        SUB_KEYS.forEach(function (k) { persist(k, false); });
        stopCountdown();
        removeVirtualFullscreen();
        showPanelNotification('已一键关闭所有子功能', 'warning');
        refreshUI();
    }

    // popup 面板修改设置后的同步入口（chrome.storage.onChanged 触发）
    function syncFromStorage(changes) {
        let touched = false;
        Object.keys(DEFAULTS).forEach(function (k) {
            const ch = changes[storeKey(k)];
            if (!ch || typeof ch.newValue !== 'boolean') return;
            if (cache[k] === ch.newValue) return;
            cache[k] = ch.newValue;
            applySettingSideEffects(k, cache[k]);
            touched = true;
        });
        if (touched) refreshUI();
    }

    // ==================== 虚拟全屏逻辑 (带面板自动联动) ====================
    // 样式表只注入一次；通过给 video 加 class + 切换 style.disabled 控制开关。
    // 不再依赖 video.id，也不会与页面已有 id 冲突。
    // 用 data-* 属性而不是 class 作为全屏标记：
    // 站点框架（React 等）重渲染时会重写 className，导致标记被抹掉 → 2.5s 后又被重加，
    // 表现为“一会儿全屏、一会儿恢复”的周期性闪烁。未知 data-* 属性不会被框架清理。
    // 另外给 video 挂一个属性守护：一旦标记被外部移除，同一帧内立刻补回。
    const CSS_ID = 'auto-fullscreen-style';
    const FS_ATTR = 'data-pmv-fs';
    const FS_CSS =
        'video[' + FS_ATTR + '="1"] {' +
        ' position: fixed !important; top: 0 !important; left: 0 !important;' +
        ' width: 100vw !important; height: 100vh !important;' +
        ' z-index: 2147483646 !important; background: #000 !important;' +
        ' object-fit: contain !important;' +
        ' }' +
        ' body { overflow: hidden !important; }';

    let fsStyleEl = null;
    let fsVideo = null;
    let fsGuardObserver = null;

    function ensureFsStyle() {
        if (fsStyleEl && fsStyleEl.isConnected) return fsStyleEl;
        let el = document.getElementById(CSS_ID);
        if (!el) {
            el = document.createElement('style');
            el.id = CSS_ID;
            el.textContent = FS_CSS;
            (document.head || document.documentElement).appendChild(el);
        }
        fsStyleEl = el;
        return el;
    }

    function isFsMarked(video) {
        return !!video && video.getAttribute(FS_ATTR) === '1';
    }

    function setFsMark(video) {
        if (video && video.getAttribute(FS_ATTR) !== '1') video.setAttribute(FS_ATTR, '1');
    }

    function clearFsMark(video) {
        if (video && video.hasAttribute(FS_ATTR)) video.removeAttribute(FS_ATTR);
    }

    function stopFsGuard() {
        if (fsGuardObserver) {
            try { fsGuardObserver.disconnect(); } catch (err) { /* ignore */ }
            fsGuardObserver = null;
        }
    }

    function startFsGuard(video) {
        stopFsGuard();
        if (!video) return;
        try {
            fsGuardObserver = new MutationObserver(function () {
                if (!isPseudoFullscreenActive || fsVideo !== video) return;
                // 站点重写了属性导致标记丢失：立即补回（写一次后下次回调检测到已标记即退出，不会循环）
                if (!isFsMarked(video)) setFsMark(video);
            });
            fsGuardObserver.observe(video, { attributes: true, attributeFilter: ['class', 'style', FS_ATTR] });
        } catch (err) { fsGuardObserver = null; }
    }

    function applyVirtualFullscreen(video) {
        if (!video) return;
        const style = ensureFsStyle();

        // 已经是目标 video 的虚拟全屏：不碰 DOM，不刷新面板
        if (isPseudoFullscreenActive && fsVideo === video && isFsMarked(video)) {
            if (style.disabled) style.disabled = false;
            if (!fsGuardObserver) startFsGuard(video);
            return;
        }

        if (fsVideo && fsVideo !== video) {
            clearFsMark(fsVideo);
            stopFsGuard();
        }
        setFsMark(video);
        fsVideo = video;
        if (style.disabled) style.disabled = false;
        startFsGuard(video);

        if (isPseudoFullscreenActive) return; // 仅迁移目标 video，面板已隐藏，无需刷新
        isPseudoFullscreenActive = true;
        refreshUI();
    }

    function removeVirtualFullscreen() {
        let changed = false;
        stopFsGuard();
        if (fsVideo) {
            if (isFsMarked(fsVideo)) { clearFsMark(fsVideo); changed = true; }
            fsVideo = null;
        }
        const style = fsStyleEl || document.getElementById(CSS_ID);
        if (style) {
            fsStyleEl = style;
            if (!style.disabled) { style.disabled = true; changed = true; }
        }
        if (isPseudoFullscreenActive) {
            isPseudoFullscreenActive = false;
            changed = true;
        }
        // 状态本来就没变：什么都不做（原实现每次都会 refreshUI）
        if (!changed) return;
        if (document.body) document.body.style.overflow = '';
        refreshUI();
    }

    // ==================== UI 系统 ====================
    // 面板骨架只创建一次；以下引用在创建时缓存，运行期只做局部更新。
    let panel = null;
    let lastSnapshot = '';
    const ui = {
        statusRow: null,
        statusText: null,
        countRow: null,
        countReason: null,
        countTime: null,
        protectRow: null,
        protectTime: null,
        notify: null,
        btns: {},
        allOn: null,
        allOff: null,
        master: null
    };

    function onPanelClick(e) {
        const id = e.target && e.target.id;
        if (!id) return;
        const s = getLatestSettings();
        if (!s.master && id !== 'btn-master') return;
        if (id.indexOf('btn-') === 0) {
            const key = id.replace('btn-', '');
            if (LABELS[key]) saveSetting(key, !cache[key]);
        }
        if (id === 'btn-all-on') enableAllSubs();
        if (id === 'btn-all-off') disableAllSubs();
    }

    function createPanel() {
        if (panel || !document.body) return;
        panel = document.createElement('div');
        panel.id = 'v-monitor-haven';
        panel.setAttribute('style', "position: fixed; bottom: 20px; right: 20px; z-index: 2147483647; background: rgba(0,0,0,0.92); color: #0f0; padding: 12px; border-radius: 10px; font-family: 'Consolas', monospace; font-size: 12px; border: 1px solid #444; min-width: 220px; box-shadow: 0 4px 20px rgba(0,0,0,0.8); pointer-events: auto; user-select: none; transition: all 0.2s;");

        const btnBase = 'padding:5px 0; background:#555; color:#fff; text-align:center; border-radius:4px; cursor:pointer; font-size:10px; transition:0.2s;';
        const subBtnBase = 'padding:6px; cursor:pointer; border-radius:5px; border:none; font-weight:bold; color:#fff; font-size:11px; flex:1; transition:0.2s;';
        // 网格顺序与原版一致：shuffle nopause / loop sound / fullscreen jump
        const gridKeys = ['shuffle', 'nopause', 'loop', 'sound', 'fullscreen', 'jump'];
        let gridHtml = '';
        gridKeys.forEach(function (k) {
            gridHtml += '<div id="btn-' + k + '" style="' + btnBase + '">' + LABELS[k] + '</div>';
        });

        // 唯一一次 innerHTML：搭建静态骨架，之后永不重建
        panel.innerHTML =
            '<div style="font-size:10px; color:#aaa; margin-bottom:5px; border-bottom:1px solid #444;">' +
                '<span>' + PANEL_TITLE + '</span>' +
            '</div>' +
            '<div data-role="status" style="padding:4px 0; font-size:11px;">状态: <span data-role="statusText" style="color:#0f0">监控中</span></div>' +
            '<div data-role="count" style="display:none; color:#ff5555; font-weight:bold; padding:4px 0; white-space:nowrap; overflow:hidden; font-size:10px;">⚠️故障: <span data-role="countReason" style="color:#fff"></span> | <b data-role="countTime" style="color:#ff5555;">0s</b></div>' +
            '<div data-role="protect" style="display:none; color:#3b82f6; font-weight:bold; padding:4px 0; font-size:10px;">🎬 全屏保护中... <b data-role="protectTime" style="color:#3b82f6;">0s</b></div>' +
            '<div style="display:grid; grid-template-columns: 1fr 1fr; gap:5px; margin-top:5px;">' + gridHtml + '</div>' +
            '<div style="margin-top:8px; display:flex; flex-direction:column; gap:5px;">' +
                '<div style="display:flex; gap:5px;">' +
                    '<button id="btn-all-on" style="' + subBtnBase + ' background:#10b981;">⚡一键开启</button>' +
                    '<button id="btn-all-off" style="' + subBtnBase + ' background:#555;">❄️一键关闭</button>' +
                '</div>' +
                '<button id="btn-master" style="width:100%; padding:6px; cursor:pointer; border-radius:5px; border:none; font-weight:bold; background:#10b981; color:#fff; font-size:11px;">🟢 ' + LABELS.master + '：开启</button>' +
            '</div>' +
            '<div data-role="notify" style="display:none; margin-top:5px; padding:5px; border-top:1px solid #333; font-size:11px;"></div>';

        document.body.appendChild(panel);

        // 缓存固定节点引用
        ui.statusRow = panel.querySelector('[data-role="status"]');
        ui.statusText = panel.querySelector('[data-role="statusText"]');
        ui.countRow = panel.querySelector('[data-role="count"]');
        ui.countReason = panel.querySelector('[data-role="countReason"]');
        ui.countTime = panel.querySelector('[data-role="countTime"]');
        ui.protectRow = panel.querySelector('[data-role="protect"]');
        ui.protectTime = panel.querySelector('[data-role="protectTime"]');
        ui.notify = panel.querySelector('[data-role="notify"]');
        ui.allOn = panel.querySelector('#btn-all-on');
        ui.allOff = panel.querySelector('#btn-all-off');
        ui.master = panel.querySelector('#btn-master');
        ui.btns = {};
        gridKeys.forEach(function (k) { ui.btns[k] = panel.querySelector('#btn-' + k); });

        panel.addEventListener('click', onPanelClick);
        lastSnapshot = ''; // 强制首次渲染
    }

    // 局部更新：只在快照（所有可见状态）变化时才写 DOM
    function refreshUI(data) {
        if (!routeActive) return; // 不在 /playlists 路由时不渲染面板
        if (!panel) { createPanel(); if (!panel) return; }

        if (isPseudoFullscreenActive) {
            if (panel.style.display !== 'none') panel.style.display = 'none';
            return;
        }
        if (panel.style.display !== 'block') panel.style.display = 'block';

        const s = getLatestSettings();
        if (!data) {
            const v = getVideo();
            data = { status: v ? (v.paused ? '暂停中' : '监控中') : '寻找播放器...', isBad: !v };
        }

        const now = Date.now();
        const waitTime = Math.max(0, Math.ceil((config.fullscreenRetryDelay - (now - lastManualExitTime)) / 1000));

        let mode = 'status';
        if (isCountdownActive && countdownReason) mode = 'count';
        else if (s.fullscreen && s.master && waitTime > 0) mode = 'protect';

        const notifyMsg = currentNotification ? currentNotification.message : '';
        const notifyColor = currentNotification ? currentNotification.color : '';

        const snapshot = [
            mode,
            mode === 'status' ? (data.status + (data.isBad ? '!' : '')) : '',
            mode === 'count' ? (countdownReason + '#' + countdownTimeLeft) : '',
            mode === 'protect' ? String(waitTime) : '',
            s.master ? '1' : '0',
            s.jump ? '1' : '0',
            s.sound ? '1' : '0',
            s.nopause ? '1' : '0',
            s.shuffle ? '1' : '0',
            s.loop ? '1' : '0',
            s.fullscreen ? '1' : '0',
            notifyMsg,
            notifyColor
        ].join('|');
        if (snapshot === lastSnapshot) return;
        lastSnapshot = snapshot;

        // ---- 状态行 / 倒计时行 / 全屏保护行：三选一显示 ----
        ui.statusRow.style.display = (mode === 'status') ? '' : 'none';
        ui.countRow.style.display = (mode === 'count') ? '' : 'none';
        ui.protectRow.style.display = (mode === 'protect') ? '' : 'none';

        if (mode === 'status') {
            ui.statusText.textContent = data.status;
            ui.statusText.style.color = data.isBad ? '#f55' : '#0f0';
        } else if (mode === 'count') {
            ui.countReason.textContent = countdownReason;
            ui.countTime.textContent = countdownTimeLeft + 's';
        } else {
            ui.protectTime.textContent = waitTime + 's';
        }

        // ---- 六个子功能按钮 ----
        SUB_KEYS.forEach(function (k) {
            const el = ui.btns[k];
            if (!el) return;
            el.style.background = s[k] ? '#10b981' : '#555';
            el.style.opacity = s.master ? '1' : '0.3';
            el.style.cursor = s.master ? 'pointer' : 'not-allowed';
            el.style.filter = s.master ? 'none' : 'grayscale(1)';
        });

        // ---- 一键按钮 ----
        ui.allOn.style.opacity = s.master ? '1' : '0.3';
        ui.allOn.style.cursor = s.master ? 'pointer' : 'not-allowed';
        ui.allOff.style.opacity = s.master ? '1' : '0.3';
        ui.allOff.style.cursor = s.master ? 'pointer' : 'not-allowed';

        // ---- 总开关 ----
        ui.master.style.background = s.master ? '#10b981' : '#ef4444';
        ui.master.textContent = s.master ? ('🟢 ' + LABELS.master + '：开启') : ('🔴 ' + LABELS.master + '：停止');

        // ---- 通知行 ----
        if (currentNotification) {
            ui.notify.style.display = '';
            ui.notify.style.color = currentNotification.color;
            ui.notify.textContent = currentNotification.message;
        } else if (ui.notify.style.display !== 'none') {
            ui.notify.style.display = 'none';
            ui.notify.textContent = '';
        }
    }

    function showPanelNotification(message, type) {
        type = type || 'info';
        const colors = { success: '#10b981', warning: '#f59e0b', error: '#ef4444', info: '#3b82f6' };
        currentNotification = { message: message, color: colors[type] || colors.info };
        if (notificationTimeout) clearTimeout(notificationTimeout);
        notificationTimeout = setTimeout(function () {
            notificationTimeout = null;
            currentNotification = null;
            refreshUI();
        }, 3000);
        refreshUI();
    }

    // ==================== 监控引擎 ====================
    // 站点可能存在多个 video（预览/广告/主播放器）。优先选“正在播放且可见面积最大”的那个，
    // 避免在多个 video 之间来回切换导致全屏目标抖动。
    function pickVideo() {
        const list = document.querySelectorAll('video');
        if (!list.length) return null;
        if (list.length === 1) return list[0]; // 单 video 快速路径：不读布局
        let best = null;
        let bestScore = -1;
        for (let i = 0; i < list.length; i++) {
            const v = list[i];
            let score = 0;
            if (!v.paused && v.readyState > 0) score += 1e9;
            else if (!v.paused) score += 1e8;
            if (v.readyState >= 2) score += 1e6;
            try {
                const r = v.getBoundingClientRect();
                score += Math.max(0, r.width) * Math.max(0, r.height);
            } catch (err) { /* ignore */ }
            if (score > bestScore) { bestScore = score; best = v; }
        }
        return best;
    }

    // 缓存的 video 引用：连接在文档里就直接复用，避免每次 querySelector
    function getVideo() {
        if (currentVideoElement && currentVideoElement.isConnected) return currentVideoElement;
        if (currentVideoElement) currentVideoElement = null;
        const v = pickVideo();
        if (v) bindVideo(v);
        return v;
    }

    // 低频校验（2.5s）：缓存的目标已不是“主播放器”时切换过去
    function refreshActiveVideo() {
        const v = pickVideo();
        if (!v || v === currentVideoElement) return;
        bindVideo(v);
        invalidateButtonCache();
    }

    const VIDEO_EVENTS = ['waiting', 'playing', 'pause', 'volumechange', 'loadedmetadata', 'canplay'];

    function bindVideo(v) {
        if (!v || v === currentVideoElement) return;
        currentVideoElement = v;
        VIDEO_EVENTS.forEach(function (t) { v.addEventListener(t, onVideoEvent); });
    }

    function unbindVideo() {
        if (!currentVideoElement) return;
        const v = currentVideoElement;
        currentVideoElement = null;
        try {
            VIDEO_EVENTS.forEach(function (t) { v.removeEventListener(t, onVideoEvent); });
        } catch (err) { /* ignore */ }
    }

    // video 事件驱动：状态变化即时评估，重活异步去抖到一次 maintenance
    function onVideoEvent(e) {
        if (!routeActive) return; // 已离开 /playlists 路由：忽略残留 video 的事件
        if (e.currentTarget !== currentVideoElement) return;
        const type = e.type;
        if (type === 'volumechange') { requestMaintenance(0); return; }
        if (type === 'waiting') { evaluateVideo(); return; }
        // 刚恢复播放时先重置基准时间，避免把"刚播放"误判成"画面卡死"
        if (type === 'playing') lastCurrentTime = -1;
        evaluateVideo();
        requestMaintenance(0);
    }

    function evaluateVideo(timeLeft, reasonStr) {
        if (!routeActive) return;
        const s = getLatestSettings();
        const video = getVideo();
        if (!video) {
            if (isCountdownActive) stopCountdown();
            if (s.master) {
                missingVideoSeconds++;
                if (missingVideoSeconds >= config.maxMissingTime) { location.reload(); return; }
                refreshUI({ status: '寻找中(' + (config.maxMissingTime - missingVideoSeconds) + 's)', isBad: true });
            } else {
                missingVideoSeconds = 0;
                refreshUI({ status: '已停止', isBad: true });
            }
            return;
        }
        missingVideoSeconds = 0;
        let statusText = '播放中';
        let isBad = false;
        let reason = '';
        if (Date.now() - lastJumpTime < 5000) statusText = '保护期';
        else if (video.paused && video.readyState === 0) { isBad = true; reason = '资源丢失'; }
        else if (video.readyState < 3 && !video.paused) { isBad = true; reason = '缓冲卡顿'; }
        else if (!video.paused && video.currentTime === lastCurrentTime) { isBad = true; reason = '画面卡死'; }
        // "检测无声"仅在 sound 开启时作为故障依据：sound 关闭时用户主动允许静音，
        // 此时 jump 不应误判并自动跳过
        else if (s.jump && s.sound && (video.muted || video.volume === 0) && !video.paused) { isBad = true; reason = '检测无声'; }
        else if (video.paused) statusText = '暂停中';

        // 倒计时只在"需要开始 / 需要停止"的状态切换时动，正常路径不再每秒 stopCountdown
        if (isBad && s.master && s.jump) {
            if (!isCountdownActive) startCountdown(reason);
        } else if (isCountdownActive) {
            stopCountdown();
        }

        refreshUI({ status: isBad ? reason : statusText, isBad: isBad });
        lastCurrentTime = video.currentTime;
    }

    function startCountdown(reason) {
        if (isCountdownActive) return;
        isCountdownActive = true;
        countdownReason = reason || '';
        let timeLeft = config.jumpCountdown;
        countdownTimeLeft = timeLeft;
        const run = function () {
            const s = getLatestSettings();
            if (!isCountdownActive || !s.master || !s.jump) { stopCountdown(); refreshUI(); return; }
            countdownTimeLeft = timeLeft;
            evaluateVideo(timeLeft, reason);
            if (!isCountdownActive) return; // 已恢复 / 被外部停止
            if (timeLeft <= 0) {
                stopCountdown();
                // 跳过逻辑保持不变
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', keyCode: 78, bubbles: true }));
                lastJumpTime = Date.now();
                showPanelNotification('故障自动跳过', 'info');
            } else {
                timeLeft--;
                jumpTimer = setTimeout(run, 1000);
            }
        };
        run();
    }

    function stopCountdown() {
        if (!isCountdownActive && !jumpTimer) return false;
        isCountdownActive = false;
        countdownReason = '';
        countdownTimeLeft = 0;
        if (jumpTimer) { clearTimeout(jumpTimer); jumpTimer = null; }
        return true;
    }

    // ==================== 页面按钮（Shuffle / Loop）扫描缓存 ====================
    // 只在 DOM 变化后 / video 切换后 / TTL 过期时重新扫描；用 textContent 避免回流。
    const BUTTON_CACHE_TTL = 4000;
    let toggleButtons = { at: 0, items: [] };
    let toggleButtonsDirty = true;

    function invalidateButtonCache() { toggleButtonsDirty = true; }

    function getToggleButtons() {
        const now = Date.now();
        if (!toggleButtonsDirty && (now - toggleButtons.at) < BUTTON_CACHE_TTL) return toggleButtons.items;
        const nodes = document.querySelectorAll('button');
        const items = [];
        for (let i = 0; i < nodes.length; i++) {
            const btn = nodes[i];
            const txt = btn.textContent || '';
            if (txt.indexOf('Shuffle') > -1 || txt.indexOf('Loop') > -1) items.push({ el: btn, text: txt });
        }
        toggleButtons = { at: now, items: items };
        toggleButtonsDirty = false;
        return items;
    }

    function syncToggleButtons(s) {
        if (!s.shuffle && !s.loop) return;
        const items = getToggleButtons();
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const btn = item.el;
            if (!btn.isConnected) { invalidateButtonCache(); continue; }
            if (s.shuffle && item.text.indexOf('Shuffle') > -1 && btn.getAttribute('aria-pressed') !== 'true') btn.click();
            if (s.loop && item.text.indexOf('Loop') > -1 && btn.getAttribute('aria-pressed') !== 'true') btn.click();
        }
    }

    // ==================== 低频重活（2.5s 或 video 事件触发） ====================
    let maintenanceTimer = null;
    let lastMaintenanceAt = 0;

    function requestMaintenance(delay) {
        if (!routeActive) return;
        if (maintenanceTimer) return;
        maintenanceTimer = setTimeout(function () {
            maintenanceTimer = null;
            lastMaintenanceAt = Date.now();
            autoMaintenance();
        }, typeof delay === 'number' ? delay : 0);
    }

    function autoMaintenance() {
        if (!routeActive) return;
        const s = getLatestSettings();
        if (!s.master) return;
        refreshActiveVideo();
        const v = getVideo();
        if (!v) return;

        // 音量锁定：仅在偏离目标值时写一次（写入后 volumechange 再触发也不会重复写）
        if (s.sound && v.readyState > 0 && !v.paused) {
            if (v.muted || Math.abs(v.volume - config.defaultVolume) > 0.01) {
                v.muted = false;
                v.volume = config.defaultVolume;
                showPanelNotification('音量锁定 100%', 'success');
            }
        }
        if (s.nopause && v.paused && v.readyState >= 2) {
            const p = v.play();
            if (p && typeof p.catch === 'function') p.catch(function () {});
        }
        if (s.fullscreen) {
            if (Date.now() - lastManualExitTime > config.fullscreenRetryDelay) applyVirtualFullscreen(v);
        } else {
            removeVirtualFullscreen();
        }
        syncToggleButtons(s);
    }

    // ==================== 轻量心跳（1s，只做内存/媒体属性判断） ====================
    function heartbeat() {
        if (!isCountdownActive) evaluateVideo();
        const now = Date.now();
        if (now - lastMaintenanceAt >= config.maintenanceInterval) {
            lastMaintenanceAt = now;
            autoMaintenance();
        }
    }

    // ==================== DOM 变更监听（合并 + 降噪） ====================
    const DOM_FLUSH_MIN = 150; // 两次 flush 的最小间隔，合并同一批/连续变更
    let domFlushTimer = null;
    let domDirty = false;
    let lastDomFlushAt = 0;

    function isIgnoredTarget(t) {
        if (!t) return true;
        if (panel && (t === panel || panel.contains(t))) return true;
        if (fsStyleEl && (t === fsStyleEl || fsStyleEl.contains(t))) return true;
        const head = document.head;
        if (head && (t === head || head.contains(t))) return true;
        if (t.nodeName === 'SCRIPT') return true;
        return false;
    }

    function onMutations(mutations) {
        let relevant = false;
        for (let i = 0; i < mutations.length; i++) {
            if (!isIgnoredTarget(mutations[i].target)) { relevant = true; break; }
        }
        if (!relevant) return;
        domDirty = true;
        if (domFlushTimer) return;
        const wait = Math.max(0, DOM_FLUSH_MIN - (Date.now() - lastDomFlushAt));
        domFlushTimer = setTimeout(flushDom, wait);
    }

    function flushDom() {
        domFlushTimer = null;
        lastDomFlushAt = Date.now();
        if (domDirty) { domDirty = false; invalidateButtonCache(); }
        if (!panel) createPanel();
        if (currentVideoElement && !currentVideoElement.isConnected) currentVideoElement = null;
        // 已有有效 video 时不再全页查找（多 video 的切换由 2.5s 的 refreshActiveVideo 兜底）
        if (currentVideoElement) return;
        const v = pickVideo();
        if (v) {
            bindVideo(v);
            invalidateButtonCache();
            // 全屏播放中若 video 被站点替换，立即把全屏标记迁到新元素，避免“恢复一下再全屏”
            if (isPseudoFullscreenActive) applyVirtualFullscreen(v);
            evaluateVideo();
            requestMaintenance(0);
        }
    }

    // ==================== 启动 / 停止（随 SPA 路由切换） ====================
    let heartbeatTimer = null;
    let domObserver = null;
    let routeActive = false;
    let lastRoutePath = '';
    let settingsLoaded = false;

    function startEngine() {
        if (routeActive) return;
        routeActive = true;
        refreshUI();
        evaluateVideo();
        requestMaintenance(0);
        if (!heartbeatTimer) heartbeatTimer = setInterval(heartbeat, config.checkInterval);
        if (!domObserver) {
            try {
                domObserver = new MutationObserver(onMutations);
                domObserver.observe(document.documentElement || document, { childList: true, subtree: true });
            } catch (err) { domObserver = null; }
        }
    }

    function stopEngine() {
        if (!routeActive) return;
        routeActive = false;
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        if (domObserver) {
            try { domObserver.disconnect(); } catch (err) { /* ignore */ }
            domObserver = null;
        }
        if (maintenanceTimer) { clearTimeout(maintenanceTimer); maintenanceTimer = null; }
        if (domFlushTimer) { clearTimeout(domFlushTimer); domFlushTimer = null; }
        domDirty = false;
        stopCountdown();
        unbindVideo();
        removeVirtualFullscreen();
        if (panel) panel.style.display = 'none';
        if (notificationTimeout) { clearTimeout(notificationTimeout); notificationTimeout = null; }
        currentNotification = null;
    }

    // 同一路由前缀内切换（/playlists/a → /playlists/b）：重置播放器相关状态并立即重新评估
    function resetForRouteChange() {
        stopCountdown();
        lastCurrentTime = -1;
        missingVideoSeconds = 0;
        unbindVideo();
        toggleButtonsDirty = true;
        evaluateVideo();
        requestMaintenance(0);
    }

    function syncRoute() {
        const active = isPlaylistRoute();
        const path = window.location.pathname || '';
        if (active && !settingsLoaded) return; // 等设置读取完成再启动
        if (active && !routeActive) {
            lastRoutePath = path;
            startEngine();
            return;
        }
        if (!active && routeActive) {
            stopEngine();
            lastRoutePath = path;
            return;
        }
        if (active && routeActive && path !== lastRoutePath) {
            lastRoutePath = path;
            resetForRouteChange();
        }
    }

    // 全屏状态下按 Esc：退出虚拟全屏，面板恢复
    window.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && isPseudoFullscreenActive) {
            removeVirtualFullscreen();
            lastManualExitTime = Date.now();
            showPanelNotification('退出全屏，面板已恢复', 'info');
        }
    });

    // popup 面板与本脚本之间通过 chrome.storage 同步
    try {
        chrome.storage.onChanged.addListener(function (changes, area) {
            if (area !== 'local') return;
            syncFromStorage(changes);
        });
    } catch (err) { /* ignore */ }

    // 先读取已保存的设置，再按当前路由决定是否启动监控引擎
    function begin() {
        settingsLoaded = true;
        syncRoute();
    }
    loadSettings().then(begin, begin);

    // SPA 路由监听：popstate/hashchange 立即响应；低频轮询兜底 pushState/replaceState 跳转
    window.addEventListener('popstate', syncRoute);
    window.addEventListener('hashchange', syncRoute);
    setInterval(syncRoute, config.routePollInterval);

    // 迁移辅助：桌面站点常见的 MENU_ORDER 常量保留，便于后续扩展
    void MENU_ORDER;
})();
