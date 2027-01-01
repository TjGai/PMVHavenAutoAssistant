/* =========================================================================
 * PMV Haven | 极致播放自动化助手  v5.0.0  —  Chrome MV3 Content Script
 * 由 Tampermonkey 脚本（@version 5.0.0）移植：
 *   GM_getValue / GM_setValue        -> chrome.storage.local + 内存缓存
 *   GM_registerMenuCommand 菜单      -> 浏览器工具栏 popup 面板
 *   @match                           -> manifest.content_scripts.matches
 * 核心逻辑（全屏自动隐藏/恢复、虚拟全屏、跳过卡顿、禁止静音、禁止暂停、
 * 随机播放、循环播放、总开关与各子功能开关）保持不变。
 * ========================================================================= */
(function () {
    'use strict';

    if (!window.location.href.includes('/playlists')) return;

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

    function getLatestSettings() { return Object.assign({}, cache); }

    function storeKey(key) { return 'auto_' + key; }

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
        if ((key === 'master' && !val) || (key === 'jump' && !val)) stopCountdown();
        if (key === 'fullscreen' && !val) removeVirtualFullscreen();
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
            const old = cache[k];
            cache[k] = ch.newValue;
            if (old !== cache[k]) {
                applySettingSideEffects(k, cache[k]);
                touched = true;
            }
        });
        if (touched) refreshUI();
    }

    // ==================== 虚拟全屏逻辑 (带面板自动联动) ====================
    const CSS_ID = 'auto-fullscreen-style';
    function applyVirtualFullscreen(video) {
        if (!video || isPseudoFullscreenActive) return;
        removeVirtualFullscreen();
        const style = document.createElement('style');
        style.id = CSS_ID;
        style.innerHTML = `
            #${video.id || 'v-target'} {
                position: fixed !important; top: 0 !important; left: 0 !important;
                width: 100vw !important; height: 100vh !important;
                z-index: 2147483646 !important; background: #000 !important;
                object-fit: contain !important;
            }
            body { overflow: hidden !important; }
        `;
        document.head.appendChild(style);
        if (!video.id) video.id = 'v-target';
        isPseudoFullscreenActive = true;
        refreshUI();
    }

    function removeVirtualFullscreen() {
        const style = document.getElementById(CSS_ID);
        if (style) style.remove();
        isPseudoFullscreenActive = false;
        refreshUI();
        if (document.body) document.body.style.overflow = '';
    }

    window.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && isPseudoFullscreenActive) {
            removeVirtualFullscreen();
            lastManualExitTime = Date.now();
            showPanelNotification('退出全屏，面板已恢复', 'info');
        }
    });

    const config = {
        checkInterval: 1000,
        jumpCountdown: 15,
        autoSettingsInterval: 5000,
        volumeThreshold: 0.99,
        defaultVolume: 1.0,
        maxMissingTime: 60,
        fullscreenRetryDelay: 15000
    };

    // ==================== 监控引擎状态 ====================
    let lastJumpTime = 0,
        lastCurrentTime = -1,
        isCountdownActive = false,
        jumpTimer = null,
        missingVideoSeconds = 0,
        currentVideoElement = null,
        currentNotification = null,
        notificationTimeout = null,
        lastManualExitTime = 0,
        isPseudoFullscreenActive = false;

    // ==================== UI 系统 ====================
    let panel = null;

    function createPanel() {
        if (panel || !document.body) return;
        panel = document.createElement('div');
        panel.id = 'v-monitor-haven';
        panel.setAttribute('style', `position: fixed; bottom: 20px; right: 20px; z-index: 2147483647; background: rgba(0,0,0,0.92); color: #0f0; padding: 12px; border-radius: 10px; font-family: 'Consolas', monospace; font-size: 12px; border: 1px solid #444; min-width: 220px; box-shadow: 0 4px 20px rgba(0,0,0,0.8); pointer-events: auto; user-select: none; transition: all 0.2s;`);
        document.body.appendChild(panel);
        panel.addEventListener('click', function (e) {
            const id = e.target.id;
            const s = getLatestSettings();
            if (!s.master && id !== 'btn-master') return;
            if (id.indexOf('btn-') === 0) {
                const key = id.replace('btn-', '');
                if (LABELS[key]) saveSetting(key, !cache[key]);
            }
            if (id === 'btn-all-on') enableAllSubs();
            if (id === 'btn-all-off') disableAllSubs();
        });
    }

    function refreshUI(data) {
        data = data || null;
        if (!panel) { createPanel(); if (!panel) return; }
        const s = getLatestSettings();

        if (isPseudoFullscreenActive) {
            panel.style.display = 'none'; return;
        } else {
            panel.style.display = 'block';
        }

        panel.style.minWidth = '220px';
        if (!data) {
            const v = document.querySelector('video');
            data = { status: v ? (v.paused ? "暂停中" : "监控中") : "寻找播放器...", isBad: !v };
        }

        const makeBtn = function (key) {
            const active = s[key];
            let color = active ? '#10b981' : '#555';
            let style = `padding:5px 0; background:${color}; color:#fff; text-align:center; border-radius:4px; cursor:pointer; font-size:10px; transition:0.2s;`;
            if (!s.master) style += `opacity: 0.3; cursor: not-allowed; filter: grayscale(1);`;
            return `<div id="btn-${key}" style="${style}">${LABELS[key]}</div>`;
        };

        let statusLineHtml = (isCountdownActive && data.countdownReason) ?
            `<div style="color:#ff5555; font-weight:bold; padding:4px 0; white-space:nowrap; overflow:hidden; font-size:10px;">⚠️故障: <span style="color:#fff">${data.countdownReason}</span> | <b style="color:#ff5555;">${data.timeLeft}s</b></div>` :
            `<div style="padding:4px 0; font-size:11px;">状态: <span style="color:${data.isBad ? '#f55' : '#0f0'}">${data.status}</span></div>`;

        const now = Date.now();
        const waitTime = Math.max(0, Math.ceil((config.fullscreenRetryDelay - (now - lastManualExitTime)) / 1000));
        if (!isCountdownActive && s.fullscreen && s.master && !isPseudoFullscreenActive && waitTime > 0) {
            statusLineHtml = `<div style="color:#3b82f6; font-weight:bold; padding:4px 0; font-size:10px;">🎬 全屏保护中... <b style="color:#3b82f6;">${waitTime}s</b></div>`;
        }

        let notifyHtml = currentNotification ? `<div style="margin-top:5px; padding:5px; border-top:1px solid #333; color:${currentNotification.color}; font-size:11px;">${currentNotification.message}</div>` : '';
        const subBtnBase = `padding:6px; cursor:pointer; border-radius:5px; border:none; font-weight:bold; color:#fff; font-size:11px; flex:1; transition:0.2s;`;
        const lockStyle = !s.master ? 'opacity:0.3; cursor:not-allowed;' : '';

        panel.innerHTML = `
            <div style="font-size:10px; color:#aaa; margin-bottom:5px; border-bottom:1px solid #444;">
                <span>HAVEN MONITOR v5.0.0</span>
            </div>
            ${statusLineHtml}
            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:5px; margin-top:5px;">
                ${makeBtn('shuffle')} ${makeBtn('nopause')}
                ${makeBtn('loop')}    ${makeBtn('sound')}
                ${makeBtn('fullscreen')} ${makeBtn('jump')}
            </div>
            <div style="margin-top:8px; display:flex; flex-direction:column; gap:5px;">
                <div style="display:flex; gap:5px;">
                    <button id="btn-all-on" style="${subBtnBase} background:#10b981; ${lockStyle}">⚡一键开启</button>
                    <button id="btn-all-off" style="${subBtnBase} background:#555; ${lockStyle}">❄️一键关闭</button>
                </div>
                <button id="btn-master" style="width:100%; padding:6px; cursor:pointer; border-radius:5px; border:none; font-weight:bold; background:${s.master ? '#10b981' : '#ef4444'}; color:#fff; font-size:11px;">${s.master ? '🟢 ' + LABELS.master + '：开启' : '🔴 ' + LABELS.master + '：停止'}</button>
            </div>
            ${notifyHtml}
        `;
    }

    function showPanelNotification(message, type) {
        type = type || 'info';
        const colors = { success: '#10b981', warning: '#f59e0b', error: '#ef4444', info: '#3b82f6' };
        currentNotification = { message: message, color: colors[type] || colors.info };
        if (notificationTimeout) clearTimeout(notificationTimeout);
        notificationTimeout = setTimeout(function () { currentNotification = null; refreshUI(); }, 3000);
    }

    // ==================== 监控引擎 ====================
    function evaluateVideo(timeLeft, reasonStr) {
        timeLeft = (typeof timeLeft === 'number') ? timeLeft : null;
        reasonStr = reasonStr || null;
        const s = getLatestSettings();
        const video = document.querySelector('video');
        if (!video) {
            if (s.master) {
                missingVideoSeconds++;
                if (missingVideoSeconds >= config.maxMissingTime) { location.reload(); return; }
                refreshUI({ status: `寻找中(${config.maxMissingTime - missingVideoSeconds}s)`, isBad: true });
            } else { missingVideoSeconds = 0; refreshUI({ status: "已停止", isBad: true }); }
            return;
        }
        missingVideoSeconds = 0;
        let statusText = "播放中", isBad = false, reason = "";
        if (Date.now() - lastJumpTime < 5000) statusText = "保护期";
        else if (video.paused && video.readyState === 0) { isBad = true; reason = "资源丢失"; }
        else if (video.readyState < 3 && !video.paused) { isBad = true; reason = "缓冲卡顿"; }
        else if (!video.paused && video.currentTime === lastCurrentTime) { isBad = true; reason = "画面卡死"; }
        else if (s.jump && (video.muted || video.volume === 0) && !video.paused) { isBad = true; reason = "检测无声"; }
        else if (video.paused) statusText = "暂停中";

        refreshUI({ status: isBad ? reason : statusText, isBad: isBad, timeLeft: timeLeft, countdownReason: reasonStr });
        if (isBad && s.master && s.jump) { if (!isCountdownActive) startCountdown(reason); } else stopCountdown();
        lastCurrentTime = video.currentTime;
    }

    function startCountdown(reason) {
        if (isCountdownActive) return;
        isCountdownActive = true;
        let timeLeft = config.jumpCountdown;
        const run = function () {
            const s = getLatestSettings();
            if (!isCountdownActive || !s.master || !s.jump) { stopCountdown(); return; }
            evaluateVideo(timeLeft, reason);
            if (timeLeft <= 0) {
                stopCountdown();
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', keyCode: 78, bubbles: true }));
                lastJumpTime = Date.now();
                showPanelNotification('故障自动跳过', 'info');
            } else { timeLeft--; jumpTimer = setTimeout(run, 1000); }
        };
        run();
    }

    function stopCountdown() {
        isCountdownActive = false;
        if (jumpTimer) { clearTimeout(jumpTimer); jumpTimer = null; }
    }

    function autoMaintenance() {
        const s = getLatestSettings();
        if (!s.master) return;
        const v = document.querySelector('video');
        if (!v) return;

        if (s.sound && v.readyState > 0 && !v.paused) {
            if (v.muted || Math.abs(v.volume - 1.0) > 0.01) {
                v.muted = false; v.volume = 1.0;
                showPanelNotification('音量锁定 100%', 'success');
            }
        }
        if (s.nopause && v.paused && v.readyState >= 2) { v.play().catch(function () {}); }
        if (s.fullscreen) {
            if (Date.now() - lastManualExitTime > config.fullscreenRetryDelay) applyVirtualFullscreen(v);
        } else { removeVirtualFullscreen(); }
        document.querySelectorAll('button').forEach(function (btn) {
            const txt = btn.innerText.trim();
            if (s.shuffle && txt.includes('Shuffle') && btn.getAttribute('aria-pressed') !== 'true') { btn.click(); }
            if (s.loop && txt.includes('Loop') && btn.getAttribute('aria-pressed') !== 'true') { btn.click(); }
        });
    }

    function boot() {
        if (panel) refreshUI();
        setInterval(function () { if (!isCountdownActive) evaluateVideo(); autoMaintenance(); }, config.checkInterval);
        const observer = new MutationObserver(function () {
            if (!panel) createPanel();
            const v = document.querySelector('video');
            if (v && v !== currentVideoElement) {
                currentVideoElement = v;
                ['waiting', 'playing', 'pause', 'volumechange'].forEach(function (e) {
                    v.addEventListener(e, function () { evaluateVideo(); });
                });
            }
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    // popup 面板与本脚本之间通过 chrome.storage 同步
    try {
        chrome.storage.onChanged.addListener(function (changes, area) {
            if (area !== 'local') return;
            syncFromStorage(changes);
        });
    } catch (err) { /* ignore */ }

    // 先读取已保存的设置，再启动监控引擎
    loadSettings().then(boot, boot);

    // 迁移辅助：桌面站点常见的 MENU_ORDER 常量保留，便于后续扩展
    void MENU_ORDER;
})();
