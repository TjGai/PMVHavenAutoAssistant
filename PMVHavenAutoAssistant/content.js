/* =========================================================================
 * PMV Haven | 极致播放自动化助手  v1.7.4  —  Chrome MV3 Content Script
 * 由 Tampermonkey 脚本（@version 5.0.0）移植：
 *   GM_getValue / GM_setValue        -> chrome.storage.local + 内存缓存
 *   GM_registerMenuCommand 菜单      -> 浏览器工具栏 popup 面板
 *   @match                           -> manifest.content_scripts.matches
 * 核心逻辑（全屏自动隐藏/恢复、虚拟全屏、跳过卡顿、禁止静音、禁止暂停、
 * 随机播放、循环播放、总开关与各子功能开关）保持不变。
 *
 * v1.7.0（更新器集成进插件，不再需要本机 node 守护进程）：
 *   - 点「⬇ 立即更新」后 background.js 打开扩展自带的更新窗口（update.html）：
 *     扩展内直连 GitHub 下载 zip → CRC 校验/解压 → 用授权目录句柄写回扩展目录 → 自动重载。
 *   - 进度改为读取 chrome.storage.local 的 pmv_update_progress（由 update.js 写入），
 *     不再轮询 127.0.0.1:47613；「重试」= 让后台重新加载更新窗口。
 *
 * v1.6.0（面板更新操作与弹窗完全对齐）：
 *   - 页面右下角面板的更新区与工具栏弹窗一致：检查按钮常驻（检查/更新中禁用），
 *     检查中/已应用/降级提示等状态文案与分支顺序一致，更新进行中不自动复查。
 *   - 点击「🔄 检查更新」会清掉旧的进度/已应用状态并立即显示「正在检查最新版本…」。
 *
 * v1.6.1（弹窗跳转播放列表页改新标签页）：
 *   - 弹窗底部「打开播放列表页」链接改为新标签页打开（chrome.tabs.create），
 *     不再覆盖当前标签页；已在播放列表页时仍为重新加载当前页。
 *
 * v1.5.1（进度条增强）：
 *   - 进度条实时显示下载速度：≥1MB/s 显示「x.x MB/s」，以下显示「x.x KB/s」。
 *   - 更新卡住（守护进程 10s 无进度）或失败时，更新行出现「🔄 重试」按钮 →
 *     先请守护进程 /retry 放弃卡住的下载并重新发起，再重新走一遍更新流程。
 *
 * v1.5.0（类网游更新：界面内进度条 0→100% + 走完自动加载新版）：
 *   - 点「⬇ 立即更新」后，面板更新行出现进度条：下载 0→80% → 校验 82% → 解压 86%
 *     → 替换文件 92% → 完成 100%（轮询本地守护进程 /progress，每 250ms 一次）。
 *   - 进度条走完 → 自动 chrome.runtime.reload() → 重新打开/刷新页面即为最新版本。
 *   - 不再需要用户手动拖 .crx / 重新下载完整安装包（守护进程可用时）。
 *
 * v1.4.1（更新检测交互按用户口径调整，逻辑不变）：
 *   - 每 5 分钟检测一次新版本（进入播放列表页时也会立即检测一次）。
 *   - 检测到有更新：面板更新行显示「🆕 发现新版本 vX（当前 vY）」+「⬇ 立即更新」按钮，
 *     是否更新由用户自己点「立即更新」决定；不弹任何通知条。
 *   - 断网/检测失败：不再显示「检查更新失败」，按「已是最新版本」正常显示。
 *   - 面板更新行平时只显示「✅ 已是最新版本 vX」+ 常驻「🔄 检查更新」按钮。
 *
 * v1.3.0：
 *   - 完全自动更新：面板「⬇ 立即更新」按钮 → chrome.runtime.sendMessage
 *     ({type:'pmv_update_apply'}) → background.js 请求本地更新守护进程
 *     （scripts/updater.mjs，127.0.0.1:47613）下载新版本、原子替换插件目录文件，
 *     再由 background.js 调用 chrome.runtime.reload() 载入新版，全程零操作。
 *   - 守护进程不可用时自动降级为 v1.2 的手动下载 .crx 提示。
 *
 * v1.2.0：
 *   - 默认全关：每次开启一个新浏览器会话（chrome.storage.session 标记）时，
 *     所有开关（总开关 + 子功能）复位为关闭；用户当次会话内手动开启会持久化，
 *     会话内刷新/跳转仍保持。
 *   - 自动更新检测：每次使用（引擎启动时 + 面板可见期间每 6 小时）请求 GitHub
 *     Release 最新版本号（api.github.com），与 manifest 版本比较；有新版本时
 *     仅在页面内小面板底部显示提示行 + 「Update」按钮，点击下载 .crx。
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
        jump: '跳过卡顿',
        sound: '禁止静音',
        nopause: '禁止暂停',
        shuffle: '随机播放',
        loop: '循环播放',
        fullscreen: '全屏播放'
    };

    const MENU_ORDER = ['shuffle', 'loop', 'fullscreen', 'nopause', 'sound', 'jump'];
    const SUB_KEYS = ['jump', 'sound', 'nopause', 'shuffle', 'loop', 'fullscreen'];

    // v1.3.1：移除总开关。子功能直接生效，默认仍全关（每次新浏览器会话复位）；
    // 旧版残留的 auto_master 键在存储读取/变更监听里会被直接忽略（见 IGNORED_KEYS）。
    const DEFAULTS = {
        jump: false,
        sound: false,
        nopause: false,
        shuffle: false,
        loop: false,
        fullscreen: false
    };
    const IGNORED_KEYS = { master: true };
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

    const PANEL_TITLE = 'HAVEN MONITOR v1.7.4';

    const config = {
        checkInterval: 1000,        // 轻量心跳：只做内存/媒体属性判断
        maintenanceInterval: 2500,  // 重活降频：按钮扫描 / 全屏检查 / 音量锁定
        jumpCountdown: 15,
        volumeThreshold: 0.99,
        defaultVolume: 1.0,
        maxMissingTime: 60,
        fullscreenRetryDelay: 15000,
        routePollInterval: 500,   // SPA 路由兜底检测：仅比较 pathname 字符串，无 DOM 操作
        updateCheckInterval: 300000 // 更新检测间隔：每 5 分钟一次（v1.3.1 起）
    };

    // v1.2.0 自动更新配置（公开仓库，Release 资产 PMVHavenAutoAssistant-v{ver}.crx）
    const REPO_API_LATEST = 'https://api.github.com/repos/TjGai/PMVHavenAutoAssistant/releases/latest';
    const REPO_RELEASE_DOWNLOAD = 'https://github.com/TjGai/PMVHavenAutoAssistant/releases/download/v';
    const RELEASE_ASSET_PREFIX = 'PMVHavenAutoAssistant-v';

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
    // v1.3.1 全屏稳定化：退出信号合并（Esc / 原生全屏退出 / pointerlock 变化 / 可见性变化）
    // 每次「计划外退出」只记一次账，统一压入 15s 重试窗口，避免「全屏↔退出」来回跳。
    let lastExitSignalAt = 0;
    let lastFsStateChangeAt = 0;
    let inPluginExitNativeFs = false;
    let inPluginExitAt = 0;
    let lastFsRetryAt = 0;
    let lastAppliedFsKey = '';
    let nativeFsListenerBound = false;

    // ==================== 设置持久化（替代 GM_setValue） ====================
    // v1.2.0：每次开启一个新浏览器会话，开关默认全部关闭。
    // 用 chrome.storage.session 存「本次浏览器会话是否已初始化」标记——session 存储
    // 随浏览器进程结束自动清空，所以下次开新浏览器时标记不存在 → 复位全部 auto_* = false。
    // 同一会话内的页面刷新 / SPA 跳转 / 新开标签页都保留用户本次会话内手动开启的状态。
    const SESSION_FLAG_KEY = 'pmv_boot_session_v1';
    function freshSessionReset() {
        return new Promise(function (resolve) {
            let done = false;
            const finish = function (v) { if (!done) { done = true; resolve(v); } };
            try {
                chrome.storage.session.get(SESSION_FLAG_KEY, function (items) {
                    if (items && items[SESSION_FLAG_KEY]) { finish(false); return; }
                    const reset = {};
                    Object.keys(DEFAULTS).forEach(function (k) { reset[storeKey(k)] = DEFAULTS[k]; });
                    reset[SESSION_FLAG_KEY] = Date.now();
                    try {
                        chrome.storage.session.set(reset, function () {
                            void chrome.runtime.lastError;
                            try {
                                chrome.storage.local.set(reset, function () {
                                    void chrome.runtime.lastError;
                                    finish(true);
                                });
                            } catch (err) { finish(true); }
                        });
                    } catch (err) { finish(true); }
                });
            } catch (err) { finish(false); }
            // 兜底：session 存储不可用（极老版本 Chrome）时不复位，走旧逻辑
            setTimeout(function () { finish(false); }, 800);
        });
    }

    function loadSettings() {
        return freshSessionReset().then(function () {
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
        if (key === 'jump' && !val) {
            stopCountdown();
        }
        if (key === 'fullscreen' && !val) removeVirtualFullscreen();
        // 打开关键功能后立即（异步）跑一次重活，无需等下一个 2.5s 周期
        if ((key === 'fullscreen' && val) || (key === 'sound' && val)) {
            requestMaintenance(0);
        }
    }

    function saveSetting(key, val) {
        persist(key, val);
        applySettingSideEffects(key, val);
        refreshUI();
    }

    function enableAllSubs() {
        SUB_KEYS.forEach(function (k) { persist(k, true); });
        showPanelNotification('已一键开启所有子功能', 'success');
        refreshUI();
        requestMaintenance(0);
    }

    function disableAllSubs() {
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
    let fsReapplyGuard = 0;     // 标记被外部移除后的同一帧内补回（仅用 rAF，不做循环）
    let nativeFs = null;        // 浏览器原生全屏状态 { el, at, sources, onChange }
    let fsArmedVideo = null;    // 本插件最近一次选中的全屏目标（用于判定原生全屏是否由本插件触发）

    // 浏览器原生全屏（Fullscreen API）摘要：只读，不写任何样式/属性
    function readNativeFs() {
        let el = null;
        try { el = document.fullscreenElement || document.webkitFullscreenElement || null; } catch (err) { el = null; }
        if (!el) return { el: null, tag: '', vid: '' };
        let vid = '';
        try { vid = (el.tagName === 'VIDEO' || el.tagName === 'video') ? (el.id || '') : ''; } catch (err) { vid = ''; }
        return { el: el, tag: (el.tagName || '').toLowerCase(), vid: vid };
    }

    function isNativeFsArmed() {
        if (!nativeFs || !nativeFs.el) return false;
        try { return nativeFs.el.isConnected !== false; } catch (err) { return false; }
    }

    // 原生全屏事件监听（字段名按兼容顺序写）：
    //  - 强制退出（Esc / 浏览器 UI 退出）时记录 manualExit 并重置所有退出信号，之后 15s 内不自动回全屏；
    //  - 退出瞬间立刻清掉本插件的虚拟全屏样式并让面板重新可见（refreshUI 由 fsGuard/心跳兜底）；
    //  - 本插件主动退出（inPluginExit）触发的 fullscreenchange 不重复记账。
    function markManualExit(source) {
        lastManualExitTime = Date.now();
        lastExitSignalAt = 0;
        lastFsStateChangeAt = 0;
        if (panel) { if (panel.style.display === 'none') panel.style.display = 'block'; }
        if (isOwnFsStyle(fsStyleEl) && !fsStyleEl.disabled) fsStyleEl.disabled = true;
        lastFsStateChangeAt = Date.now();
        refreshUI();
        void source;
    }

    // 记录一次「计划外退出/退出尝试」信号：统一压入 15s 重试窗口（不活跃时只记账不刷新）
    function noteExitSignal(source) {
        lastExitSignalAt = Date.now();
        lastFsStateChangeAt = lastExitSignalAt;
        void source;
    }

    function bindNativeFsListeners() {
        if (nativeFsListenerBound) return;
        nativeFsListenerBound = true;
        try { document.addEventListener('fullscreenchange', function () { onNativeFullscreenChange('fullscreenchange'); }); } catch (err) { /* ignore */ }
        try { document.addEventListener('webkitfullscreenchange', function () { onNativeFullscreenChange('webkitfullscreenchange'); }); } catch (err) { /* ignore */ }
        try { document.addEventListener('pointerlockchange', function () { if (routeActive) noteExitSignal('pointerlock'); }); } catch (err) { /* ignore */ }
        try {
            document.addEventListener('visibilitychange', function () {
                if (document.hidden && routeActive) noteExitSignal('visibility');
            });
        } catch (err) { /* ignore */ }
    }

    function onNativeFullscreenChange(kind) {
        let el = null;
        try { el = document.fullscreenElement || document.webkitFullscreenElement || null; } catch (err) { el = null; }
        const prev = nativeFs;
        if (el) {
            nativeFs = { el: el, at: Date.now() };
            // 由其他站点控件 / 浏览器自身发起的原生全屏：它与视频全屏互相抢层叠 → 退出原生全屏，
            // 让全部状态控制权回到本插件（不做循环：只尝试退出一次，且仅当全屏元素不是本插件选中/标记的 video）。
            let isOurs = false;
            if (fsVideo && el === fsVideo) isOurs = true;
            else if (fsArmedVideo && el === fsArmedVideo) isOurs = true;
            else if (el && el.getAttribute && el.getAttribute(FS_ATTR) === '1') isOurs = true;
            if (!isOurs) {
                pluginExitNativeFs();
            }
            void kind;
            return;
        }
        // 退出原生全屏
        if (prev && prev.el) {
            const now = Date.now();
            if (inPluginExitNativeFs && now - (inPluginExitAt || 0) < 1500) {
                inPluginExitNativeFs = false;
                inPluginExitAt = 0;
            } else if (now - lastManualExitTime > 800) {
                // 非本插件主动退出：用户/浏览器退出原生全屏 → 清虚拟全屏样式、重置退出信号
                markManualExit('native-exit');
            }
        }
    }

    // 让浏览器退出原生全屏（为避免与虚拟全屏来回抢层叠）。只尝试一次，成功与否不再管。
    function pluginExitNativeFs() {
        let el = null;
        try { el = document.fullscreenElement || document.webkitFullscreenElement || null; } catch (err) { el = null; }
        if (!el) return;
        try {
            if (typeof document.exitFullscreen === 'function') {
                const p = document.exitFullscreen();
                if (p && typeof p.catch === 'function') p.catch(function () {});
            } else if (typeof document.webkitExitFullscreen === 'function') {
                document.webkitExitFullscreen();
            }
            inPluginExitNativeFs = true;
            inPluginExitAt = Date.now();
        } catch (err) { /* ignore */ }
    }

    // v1.7.3：样式表归属标记 —— 只认我们自己创建的 style#auto-fullscreen-style。
    // 旧 Tampermonkey 脚本也用同一个 id 且内容是它自己的 #v-target 规则；
    // 如果误把它的 style 当我们的（或让它删掉我们的），video 不会真的全屏、面板还会被
    // 误判成「全屏中」而一直隐藏，同时两边反复建/删同名 style 会造成整页闪烁。
    const FS_STYLE_OWNER = 'data-pmv-fs-style';
    function isOwnFsStyle(el) {
        return !!(el && el.getAttribute && el.getAttribute(FS_STYLE_OWNER) === '1');
    }
    function ensureFsStyle() {
        if (isOwnFsStyle(fsStyleEl) && fsStyleEl.isConnected) return fsStyleEl;
        let el = document.getElementById(CSS_ID);
        if (el && !isOwnFsStyle(el)) {
            // 同名但不是我们的（旧脚本/站点）→ 清掉后换成我们自己的
            try { if (el.parentNode) el.parentNode.removeChild(el); } catch (err) { /* ignore */ }
            el = null;
        }
        if (!isOwnFsStyle(el)) {
            el = document.createElement('style');
            el.id = CSS_ID;
            el.setAttribute(FS_STYLE_OWNER, '1');
            el.textContent = FS_CSS;
            (document.head || document.documentElement).appendChild(el);
        }
        fsStyleEl = el;
        return el;
    }

    // v1.7.3：面板是否该隐藏只看「视觉上真的在全屏」：
    // 目标 video 仍在文档里 + 我们自己的样式表在位且没被禁用。
    // 避免状态残留（video 被站点换掉/样式被外部删掉）时面板一直不显示。
    function isFullscreenVisuallyActive() {
        return !!(isPseudoFullscreenActive && fsVideo && fsVideo.isConnected &&
            isOwnFsStyle(fsStyleEl) && fsStyleEl.isConnected && !fsStyleEl.disabled);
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
        if (fsReapplyGuard) {
            try { cancelAnimationFrame(fsReapplyGuard); } catch (err) { /* ignore */ }
            fsReapplyGuard = 0;
        }
    }

    function startFsGuard(video) {
        stopFsGuard();
        if (!video) return;
        try {
            fsGuardObserver = new MutationObserver(function () {
                if (!isPseudoFullscreenActive || fsVideo !== video) return;
                // 站点重写了属性导致标记丢失：本帧内补回（补回会再触发一次回调，届时已标记即退出，不会循环）
                if (!isFsMarked(video)) {
                    const v = video;
                    if (!fsReapplyGuard) {
                        try {
                            fsReapplyGuard = requestAnimationFrame(function () {
                                fsReapplyGuard = 0;
                                if (isPseudoFullscreenActive && fsVideo === v && isFsMarked(v) === false) setFsMark(v);
                            });
                        } catch (err) { setFsMark(v); }
                    }
                }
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
        fsArmedVideo = video;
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
        // v1.7.3：只处理我们自己的样式表（不误用/误禁别人的同名 style）
        const style = isOwnFsStyle(fsStyleEl) ? fsStyleEl : (function () {
            const c = document.getElementById(CSS_ID);
            return isOwnFsStyle(c) ? c : null;
        })();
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
        updateRow: null,
        updateMsg: null,
        updateBtn: null,
        updateCheckBtn: null,
        updateProgress: null,
        updateBarFill: null,
        updateRetryBtn: null
    };

    function onPanelClick(e) {
        const id = e.target && e.target.id;
        if (!id) return;
        if (id === 'btn-update') { triggerUpdate(); return; }
        if (id === 'btn-update-check') { manualCheckForUpdate(); return; }
        if (id === 'btn-update-retry') { retryUpdate(); return; }
        if (id.indexOf('btn-') === 0) {
            const key = id.replace('btn-', '');
            if (LABELS[key]) saveSetting(key, !cache[key]);
        }
        if (id === 'btn-all-on') enableAllSubs();
        if (id === 'btn-all-off') disableAllSubs();
    }

    // v1.7.2：清掉不是本扩展创建的同名面板（例如旧的 Tampermonkey 用户脚本 v5.x 也在页面注入
    // 同一个 #v-monitor-haven，会把「版本更新」这一行盖掉、还显示老版本号）。
    function purgeForeignPanels() {
        try {
            const list = document.querySelectorAll('#v-monitor-haven');
            for (let i = 0; i < list.length; i++) {
                const el = list[i];
                if (el !== panel && el.parentNode) el.parentNode.removeChild(el);
            }
        } catch (err) { /* ignore */ }
    }

    function createPanel() {
        if (!document.body) return;
        purgeForeignPanels();
        if (panel) {
            // 我们的面板被站点/别的脚本移出文档了就重新挂回去
            if (!panel.parentNode) {
                try { document.body.appendChild(panel); } catch (err) { /* ignore */ }
            }
            return;
        }
        panel = document.createElement('div');
        panel.id = 'v-monitor-haven';
        panel.setAttribute('style', "position: fixed; bottom: 20px; right: 20px; z-index: 2147483647; background: rgba(0,0,0,0.92); color: #0f0; padding: 12px; border-radius: 10px; font-family: 'Consolas', monospace; font-size: 12px; border: 1px solid #444; min-width: 220px; box-shadow: 0 4px 20px rgba(0,0,0,0.8); pointer-events: auto; user-select: none; transition: all 0.2s;");

        const btnBase = 'padding:5px 0; background:#555; color:#fff; text-align:center; border-radius:4px; cursor:pointer; font-size:10px; transition:0.2s;';
        const subBtnBase = 'padding:6px; cursor:pointer; border-radius:5px; border:none; font-weight:bold; color:#fff; font-size:11px; flex:1; transition:0.2s;';
        // 网格顺序与原版一致：shuffle nopause / loop sound / fullscreen jump
        const gridKeys = ['shuffle', 'nopause', 'loop', 'sound', 'fullscreen', 'jump'];

        // 骨架用 DOM API 逐节点搭建（不用 innerHTML 拼接），避免站点 CSP / Trusted Types 拦截
        const titleRow = document.createElement('div');
        titleRow.setAttribute('style', 'font-size:10px; color:#aaa; margin-bottom:5px; border-bottom:1px solid #444;');
        const titleSpan = document.createElement('span');
        // v1.7.2：标题版本号在运行时读 manifest，永远与浏览器里实际装的版本一致
        titleSpan.setAttribute('data-role', 'title');
        titleSpan.textContent = 'HAVEN MONITOR v' + currentVersion();
        panel.setAttribute('data-pmv-version', currentVersion());
        titleRow.appendChild(titleSpan);

        const statusRow = document.createElement('div');
        statusRow.setAttribute('data-role', 'status');
        statusRow.setAttribute('style', 'padding:4px 0; font-size:11px;');
        statusRow.appendChild(document.createTextNode('状态: '));
        const statusText = document.createElement('span');
        statusText.setAttribute('data-role', 'statusText');
        statusText.setAttribute('style', 'color:#0f0');
        statusText.textContent = '监控中';
        statusRow.appendChild(statusText);

        const countRow = document.createElement('div');
        countRow.setAttribute('data-role', 'count');
        countRow.setAttribute('style', 'display:none; color:#ff5555; font-weight:bold; padding:4px 0; white-space:nowrap; overflow:hidden; font-size:10px;');
        countRow.appendChild(document.createTextNode('⚠️故障: '));
        const countReason = document.createElement('span');
        countReason.setAttribute('data-role', 'countReason');
        countReason.setAttribute('style', 'color:#fff');
        const countPipe = document.createTextNode(' | ');
        const countTime = document.createElement('b');
        countTime.setAttribute('data-role', 'countTime');
        countTime.setAttribute('style', 'color:#ff5555;');
        countTime.textContent = '0s';
        countRow.appendChild(countReason);
        countRow.appendChild(countPipe);
        countRow.appendChild(countTime);

        const protectRow = document.createElement('div');
        protectRow.setAttribute('data-role', 'protect');
        protectRow.setAttribute('style', 'display:none; color:#3b82f6; font-weight:bold; padding:4px 0; font-size:10px;');
        protectRow.appendChild(document.createTextNode('🎬 全屏保护中... '));
        const protectTime = document.createElement('b');
        protectTime.setAttribute('data-role', 'protectTime');
        protectTime.setAttribute('style', 'color:#3b82f6;');
        protectTime.textContent = '0s';
        protectRow.appendChild(protectTime);

        const grid = document.createElement('div');
        grid.setAttribute('style', 'display:grid; grid-template-columns: 1fr 1fr; gap:5px; margin-top:5px;');
        gridKeys.forEach(function (k) {
            const cell = document.createElement('div');
            cell.id = 'btn-' + k;
            cell.setAttribute('style', btnBase);
            cell.textContent = LABELS[k];
            grid.appendChild(cell);
        });

        const bottom = document.createElement('div');
        bottom.setAttribute('style', 'margin-top:8px; display:flex; flex-direction:column; gap:5px;');
        const bulkRow = document.createElement('div');
        bulkRow.setAttribute('style', 'display:flex; gap:5px;');
        const allOn = document.createElement('button');
        allOn.id = 'btn-all-on';
        allOn.setAttribute('style', subBtnBase + ' background:#10b981;');
        allOn.textContent = '⚡一键开启';
        const allOff = document.createElement('button');
        allOff.id = 'btn-all-off';
        allOff.setAttribute('style', subBtnBase + ' background:#555;');
        allOff.textContent = '❄️一键关闭';
        bulkRow.appendChild(allOn);
        bulkRow.appendChild(allOff);
        // v1.3.1：总开关已移除 —— 子功能按钮直接生效，不再需要主开关解锁
        bottom.appendChild(bulkRow);

        // 更新提示行（v1.4.1）：有更新 →「发现新版本 vX」+「立即更新」按钮；无更新/断网 →「已是最新版本」；检查按钮常驻
        const updateRow = document.createElement('div');
        updateRow.setAttribute('data-role', 'update');
        updateRow.setAttribute('style', 'display:none; margin-top:5px; padding-top:5px; border-top:1px solid #333; font-size:10px; color:#9ca3af;');
        const updateMsg = document.createElement('div');
        updateMsg.setAttribute('data-role', 'updateMsg');
        const updateBtn = document.createElement('button');
        updateBtn.id = 'btn-update';
        updateBtn.setAttribute('style', 'display:none; margin-top:4px; width:100%; padding:5px 0; cursor:pointer; border-radius:4px; border:none; font-weight:bold; background:#3b82f6; color:#fff; font-size:10px;');
        updateBtn.textContent = '⬇ 立即更新';
        const updateCheckBtn = document.createElement('button');
        updateCheckBtn.id = 'btn-update-check';
        updateCheckBtn.setAttribute('style', 'display:none; margin-top:4px; width:100%; padding:4px 0; cursor:pointer; border-radius:4px; border:none; background:#555; color:#fff; font-size:10px; opacity:0.85;');
        updateCheckBtn.textContent = '🔄 检查更新';
        const updateProgress = document.createElement('div');
        updateProgress.setAttribute('data-role', 'updateProgress');
        updateProgress.setAttribute('style', 'display:none; margin-top:5px; height:8px; border-radius:4px; background:#333; overflow:hidden;');
        const updateBarFill = document.createElement('div');
        updateBarFill.setAttribute('data-role', 'updateBarFill');
        updateBarFill.setAttribute('style', 'height:100%; width:0%; background:linear-gradient(90deg,#3b82f6,#10b981); transition:width 0.25s ease;');
        updateProgress.appendChild(updateBarFill);
        // v1.5.1：重试按钮（更新卡住 / 失败时出现）
        const updateRetryBtn = document.createElement('button');
        updateRetryBtn.id = 'btn-update-retry';
        updateRetryBtn.setAttribute('style', 'display:none; margin-top:4px; width:100%; padding:5px 0; cursor:pointer; border-radius:4px; border:none; font-weight:bold; background:#f59e0b; color:#111; font-size:10px;');
        updateRetryBtn.textContent = '🔄 重试';
        updateRow.appendChild(updateMsg);
        updateRow.appendChild(updateProgress);
        updateRow.appendChild(updateRetryBtn);
        updateRow.appendChild(updateBtn);
        updateRow.appendChild(updateCheckBtn);

        const notify = document.createElement('div');
        notify.setAttribute('data-role', 'notify');
        notify.setAttribute('style', 'display:none; margin-top:5px; padding:5px; border-top:1px solid #333; font-size:11px;');

        // 固定子节点顺序：标题 / 状态行 / 倒计时行 / 保护行 / 网格 / 一键 / 更新行 / 通知行
        panel.appendChild(titleRow);
        panel.appendChild(statusRow);
        panel.appendChild(countRow);
        panel.appendChild(protectRow);
        panel.appendChild(grid);
        panel.appendChild(bottom);
        panel.appendChild(updateRow);
        panel.appendChild(notify);

        document.body.appendChild(panel);

        // 缓存固定节点引用
        ui.statusRow = statusRow;
        ui.statusText = statusText;
        ui.countRow = countRow;
        ui.countReason = countReason;
        ui.countTime = countTime;
        ui.protectRow = protectRow;
        ui.protectTime = protectTime;
        ui.notify = notify;
        ui.allOn = allOn;
        ui.allOff = allOff;
        ui.updateRow = updateRow;
        ui.updateMsg = updateMsg;
        ui.updateBtn = updateBtn;
        ui.updateCheckBtn = updateCheckBtn;
        ui.updateProgress = updateProgress;
        ui.updateBarFill = updateBarFill;
        ui.updateRetryBtn = updateRetryBtn;
        ui.btns = {};
        gridKeys.forEach(function (k) { ui.btns[k] = panel.querySelector('#btn-' + k); });

        panel.addEventListener('click', onPanelClick);
        lastSnapshot = ''; // 强制首次渲染
    }

    // 局部更新：只在快照（所有可见状态）变化时才写 DOM
    // v1.7.4：旧版 Tampermonkey 脚本（或旧版扩展副本）会在页面上「自己」全屏：
    // 它们默认设置多为开启，且与扩展的开关互不相通 —— 用户一键关闭后仍会自动全屏。
    // 这里在后台把这些不属于我们的全屏样式/标记清掉（只清别人的，不动我们自己的）。
    let legacyScriptSeen = false;
    let legacyNotified = false;
    let lastForeignSweepAt = 0;
    function neutralizeForeignFullscreen() {
        let removed = false;
        // 缓存 TTL 早退：1s 心跳下约每秒扫一次，稳态不做全页查询
        const now = Date.now();
        if (now - lastForeignSweepAt < 900) return removed;
        lastForeignSweepAt = now;
        const styles = document.querySelectorAll('style#auto-fullscreen-style');
        for (let i = 0; i < styles.length; i++) {
            const st = styles[i];
            if (!isOwnFsStyle(st)) {
                legacyScriptSeen = true;
                removed = true;
                try { if (st.parentNode) st.parentNode.removeChild(st); } catch (err) { /* ignore */ }
            }
        }
        if (!cache.fullscreen && !isPseudoFullscreenActive) {
            const vs = document.querySelectorAll('video[data-pmv-fs="1"]');
            for (let i = 0; i < vs.length; i++) {
                legacyScriptSeen = true;
                removed = true;
                try { vs[i].removeAttribute('data-pmv-fs'); } catch (err) { /* ignore */ }
            }
        }
        if (legacyScriptSeen && !legacyNotified && routeActive) {
            legacyNotified = true;
            showPanelNotification('⚠️ 检测到旧版 Tampermonkey 脚本，已压制它的自动全屏', 'warning');
        }
        return removed;
    }

    function refreshUI(data) {
        if (!routeActive) return; // 不在 /playlists 路由时不渲染面板
        if (!panel || !panel.parentNode) { createPanel(); if (!panel) return; }

        if (isFullscreenVisuallyActive()) {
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
        else if (s.fullscreen && waitTime > 0) mode = 'protect';

        const notifyMsg = currentNotification ? currentNotification.message : '';
        const notifyColor = currentNotification ? currentNotification.color : '';
        const updateState = updateInfo ? (updateInfo.latest + '|' + (updateInfo.hasUpdate ? '1' : '0') + '|' + (updateInfo.applying ? '1' : '0') + '|' + (updateInfo.checking ? '1' : '0') + '|' + (updateInfo.checked ? '1' : '0') + '|' + (updateInfo.failed ? '1' : '0') + '|' + (updateInfo.applied ? '1' : '0') + '|' + (updateInfo.appliedVersion || '') + '|' + (updateInfo.manualNote || '') + '|' + (updateInfo.progress ? (updateInfo.progress.percent + ':' + updateInfo.progress.phase + ':' + (updateInfo.progress.speed || 0) + ':' + (updateInfo.progress.stall ? '1' : '0')) : '')) : '';

        const snapshot = [
            mode,
            mode === 'status' ? (data.status + (data.isBad ? '!' : '')) : '',
            mode === 'count' ? (countdownReason + '#' + countdownTimeLeft) : '',
            mode === 'protect' ? String(waitTime) : '',
            s.jump ? '1' : '0',
            s.sound ? '1' : '0',
            s.nopause ? '1' : '0',
            s.shuffle ? '1' : '0',
            s.loop ? '1' : '0',
            s.fullscreen ? '1' : '0',
            notifyMsg,
            notifyColor,
            updateState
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

        // ---- 六个子功能按钮（v1.3.1：无总开关，直接可点、直接生效） ----
        SUB_KEYS.forEach(function (k) {
            const el = ui.btns[k];
            if (!el) return;
            el.style.background = s[k] ? '#10b981' : '#555';
            el.style.opacity = '1';
            el.style.cursor = 'pointer';
            el.style.filter = 'none';
        });

        // ---- 一键按钮 ----
        ui.allOn.style.opacity = '1';
        ui.allOn.style.cursor = 'pointer';
        ui.allOff.style.opacity = '1';
        ui.allOff.style.cursor = 'pointer';

        // ---- 通知行 ----
        if (currentNotification) {
            ui.notify.style.display = '';
            ui.notify.style.color = currentNotification.color;
            if (ui.notify.textContent !== currentNotification.message) ui.notify.textContent = currentNotification.message;
        } else if (ui.notify.style.display !== 'none') {
            ui.notify.style.display = 'none';
            ui.notify.textContent = '';
        }

        // ---- 更新提示行（v1.6.0：与工具栏弹窗完全一致的更新操作逻辑与文案） ----
        // 分支顺序：进度条阶段 → 已应用 → 更新中 → 检查中 → 降级提示 → 发现新版本 → 已是最新
        if (ui.updateRow) {
            const cur = (updateInfo && updateInfo.current) || currentVersion();
            const checking = !!(updateInfo && updateInfo.checking);
            const applying = !!(updateInfo && updateInfo.applying);
            const applied = !!(updateInfo && updateInfo.applied);
            const prog = (updateInfo && updateInfo.progress) ? updateInfo.progress : null;
            const showProg = !!(prog && prog.phase && prog.phase !== 'idle');
            // 进度条：仅在更新进行中/完成时显示
            if (ui.updateProgress) {
                ui.updateProgress.style.display = showProg ? '' : 'none';
                if (showProg) {
                    const pct = Math.max(0, Math.min(100, prog.percent || 0));
                    const w = pct + '%';
                    if (ui.updateBarFill.style.width !== w) ui.updateBarFill.style.width = w;
                    const barColor = prog.phase === 'error' ? '#ef4444' : (prog.phase === 'done' ? '#10b981' : 'linear-gradient(90deg,#3b82f6,#10b981)');
                    if (ui.updateBarFill.style.background !== barColor) ui.updateBarFill.style.background = barColor;
                }
            }
            // 重试按钮：更新卡住（stall）或失败（error）时显示
            if (ui.updateRetryBtn) {
                const showRetry = !!(prog && (prog.stall === true || prog.phase === 'error'));
                ui.updateRetryBtn.style.display = showRetry ? '' : 'none';
            }
            // 提示文案（与弹窗 renderUpdate 一致）
            ui.updateRow.style.display = '';
            let msgText = '当前版本 v' + cur;
            let msgColor = '#9ca3af';
            if (showProg) {
                msgText = updateProgressText(prog);
                msgColor = prog.phase === 'done' ? '#10b981' : (prog.phase === 'error' || prog.stall ? '#f59e0b' : '#fbbf24');
            } else if (applied) {
                msgText = '✅ 更新已应用 v' + (updateInfo.appliedVersion || updateInfo.latest) + '，即将自动重载';
                msgColor = '#10b981';
            } else if (applying) {
                msgText = '⏳ 正在自动更新到 v' + updateInfo.latest + '…';
                msgColor = '#10b981';
            } else if (checking) {
                msgText = '正在检查最新版本…';
                msgColor = '#9ca3af';
            } else if (updateInfo && updateInfo.manualNote) {
                msgText = updateInfo.manualNote;
                msgColor = '#f59e0b';
            } else if (updateInfo && updateInfo.hasUpdate) {
                msgText = '🆕 发现新版本 v' + updateInfo.latest;
                msgColor = '#fbbf24';
            } else if (updateInfo && updateInfo.checked) {
                // v1.4.1：无论「确实是最新」还是「断网/失败检测不到」，都只显示「已是最新版本」，不显示失败提示
                msgText = '✅ 已是最新版本 v' + cur;
                msgColor = '#9ca3af';
            }
            ui.updateMsg.style.display = '';
            if (ui.updateMsg.textContent !== msgText) ui.updateMsg.textContent = msgText;
            ui.updateMsg.style.color = msgColor;
            // 检查更新按钮：常驻显示（检查中/更新中禁用 + 文案变化），与弹窗一致
            if (ui.updateCheckBtn) {
                ui.updateCheckBtn.style.display = '';
                const busy = checking || applying;
                const checkText = checking ? '⏳ 检查中...' : '🔄 检查更新';
                if (ui.updateCheckBtn.textContent !== checkText) ui.updateCheckBtn.textContent = checkText;
                ui.updateCheckBtn.disabled = busy;
                ui.updateCheckBtn.style.opacity = busy ? '0.6' : '0.95';
                ui.updateCheckBtn.style.cursor = busy ? 'default' : 'pointer';
            }
            // 立即更新按钮：有新版本且未在更新/未已应用时显示，与弹窗一致
            if (ui.updateBtn) {
                const showApply = !!(updateInfo && updateInfo.hasUpdate && !applying && !applied);
                ui.updateBtn.style.display = showApply ? '' : 'none';
                const btnText = applying ? '⏳ 更新中...' : '⬇ 立即更新';
                if (ui.updateBtn.textContent !== btnText) ui.updateBtn.textContent = btnText;
                ui.updateBtn.disabled = applying || applied;
                ui.updateBtn.style.opacity = (applying || applied) ? '0.6' : '1';
            }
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

    // ==================== v1.2.0/v1.3.0/v1.3.1/v1.4.1 自动更新（仅页面小面板内提示） ====================
    // 每次使用（引擎启动时）检测一次；之后每 5 分钟复查一次（v1.3.1 起，原为 6 小时）。
    // 有新版本 → 小面板底部出现「🆕 发现新版本 vX（当前 vY）」+「⬇ 立即更新」按钮：
    // 该按钮触发「完全自动更新」链路（后台 SW ↔ 本地守护进程，自动替换文件并自动重载扩展）；
    // 守护进程未安装/未运行时降级为下载 .crx 由用户手动拖入扩展页。
    // v1.3.1 另加「🔄 检查更新」按钮：任何时候都能手动拉一次最新版本（点击后若有新版本随即出现「立即更新」）。
    // v1.4.1：不弹通知；断网/检测失败按「已是最新版本」显示；更新按钮改叫「⬇ 立即更新」。
    let updateInfo = null;      // v1.6.0：与弹窗 updateState 对齐，字段 { checked, hasUpdate, latest, current, url, applying, applied, appliedVersion, checking, failed, manualNote, progress, checkedAt }
    let lastUpdateCheckAt = 0;
    let updateCheckInFlight = false;
    let updateReqSeq = 0;      // v1.3.2：手动检查可作废 in-flight 的自动检测，保证「点一下必定有反馈」

    function currentVersion() {
        try {
            const m = (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getManifest === 'function')
                ? chrome.runtime.getManifest() : null;
            if (m && m.version) return String(m.version);
        } catch (err) { /* ignore */ }
        return PANEL_TITLE.replace(/^.*v/, '');
    }

    // 版本号比较：返回 true 表示 remote 比 local 新（1.10.0 > 1.9.0）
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

    function checkForUpdate(force, manual) {
        const now = Date.now();
        // v1.3.2：自动检测仍互斥；手动点击不受 in-flight 阻塞（作废旧请求，重新发起），保证点了必有反馈
        if (!manual && updateCheckInFlight) return;
        // v1.6.0：更新进行中（applying/applied）不自动复查，避免打断进度条（手动检查仍可作废重来）
        if (!manual && updateInfo && (updateInfo.applying || updateInfo.applied)) return;
        // 每次使用（引擎启动时传 force=true）都要检测一次；周期复查（heartbeat 内）按 5 分钟节流
        if (!force && !manual && updateInfo && now - lastUpdateCheckAt < config.updateCheckInterval) return;
        updateCheckInFlight = true;
        lastUpdateCheckAt = now;
        const current = currentVersion();
        const isManual = !!manual;
        const seq = ++updateReqSeq;
        // v1.6.0：与弹窗一致 —— 任何一次检查（自动/手动）都立即进入「正在检查最新版本…」，
        // 清掉降级提示与未完成的旧进度（已完成的进度保留）
        if (!updateInfo) {
            updateInfo = {
                checked: false, hasUpdate: false, latest: current, current: current, url: '',
                applying: false, applied: false, appliedVersion: '', checking: false,
                failed: false, manualNote: '', progress: null, checkedAt: 0
            };
        }
        updateInfo.current = current;
        updateInfo.checking = true;
        updateInfo.failed = false;
        updateInfo.manualNote = '';
        // v1.7.0：手动检查也清掉已完成的旧进度（done/applied 文案会盖住「正在检查最新版本…」）
        if (isManual || (updateInfo.progress && updateInfo.progress.phase !== 'done')) updateInfo.progress = null;
        if (isManual) { updateInfo.applied = false; updateInfo.appliedVersion = ''; updateInfo.applying = false; }
        refreshUI();
        let finished = false;
        let timeoutId = 0;
        const finish = function (latest, hasUpdate, failed) {
            if (finished || seq !== updateReqSeq) return; // 已被更新的请求取代
            finished = true;
            if (timeoutId) { clearTimeout(timeoutId); timeoutId = 0; }
            updateCheckInFlight = false;
            updateInfo = {
                checked: true,
                hasUpdate: !failed && !!hasUpdate,
                latest: (latest || '').replace(/^v/i, '') || current,
                current: current,
                url: (hasUpdate && !failed) ? (REPO_RELEASE_DOWNLOAD + String(latest).replace(/^v/i, '') + '/' + RELEASE_ASSET_PREFIX + String(latest).replace(/^v/i, '') + '.crx') : '',
                applying: false,
                applied: false,
                appliedVersion: '',
                checking: false,
                failed: !!failed,
                manualNote: '',
                progress: null,
                checkedAt: Date.now()
            };
            refreshUI();
            // v1.4.1：不弹窗提示（不用面板通知条）；手动检查也不再弹通知，结果只体现在更新行
            void isManual;
        };
        try {
            fetch(REPO_API_LATEST, { cache: 'no-store' })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (j) {
                    const latest = j && typeof j.tag_name === 'string' ? j.tag_name.replace(/^v/i, '') : '';
                    if (!latest) { finish('', false, true); return; }
                    finish(latest, isVersionNewer(latest, current), false);
                })
                .catch(function () { finish('', false, true); });
        } catch (err) { finish('', false, true); }
        // 兜底：网络挂起时 8s 超时按失败结束（v1.3.2：不再拿旧结果冒充最新），避免一直卡在 in-flight
        timeoutId = setTimeout(function () { finish('', false, true); }, 8000);
    }

    // v1.4.1：面板「🔄 检查更新」→ 手动拉一次最新版本（不受 5 分钟节流与 in-flight 阻塞）
    // 不弹通知；有新版本 → 面板更新行出现「🆕 发现新版本 vX」+「⬇ 立即更新」按钮，再点一下走完全自动更新。
    function manualCheckForUpdate() {
        checkForUpdate(true, true);
        refreshUI();
    }

    // 降级路径（v1.2 行为）：后台无响应 / 守护进程未运行时，下载 .crx 由用户手动安装
    // v1.6.0：与弹窗一致 —— 用更新行里的 manualNote 说明结果，不再弹面板通知条
    function downloadUpdateFallback() {
        const latest = updateInfo && updateInfo.latest;
        if (!latest) return;
        const url = (updateInfo && updateInfo.url) || (REPO_RELEASE_DOWNLOAD + String(latest).replace(/^v/i, '') + '/' + RELEASE_ASSET_PREFIX + String(latest).replace(/^v/i, '') + '.crx');
        try {
            const a = document.createElement('a');
            a.href = url;
            a.download = 'PMVHavenAutoAssistant-v' + latest + '.crx';
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            setTimeout(function () { if (a.parentNode) a.parentNode.removeChild(a); }, 1500);
            updateInfo.manualNote = '无法打开更新窗口：已下载 .crx，拖入 chrome://extensions 安装';
        } catch (err) {
            updateInfo.manualNote = '无法打开更新窗口，请稍后重试';
        }
        updateInfo.applying = false;
        refreshUI();
    }

    // v1.3.0：完全自动更新。先请后台 SW 通知本地守护进程下载并替换插件目录文件，
    // 后台随后 chrome.runtime.reload() → 用户无需任何手动操作。
    // v1.5.0：点「⬇ 立即更新」后，面板更新行显示进度条 0→100%：
    //   轮询本地守护进程 http://127.0.0.1:47613/progress（下载 0→80 / 校验 82 / 解压 86 / 替换 92 / 完成 100）；
    //   走完后自动重载扩展，新界面/新页面即为最新版本。
    // v1.7.0：更新由扩展自带的更新窗口（update.html / update.js）完成，不再有本机 node 守护进程；
    // 进度从 chrome.storage.local 的 pmv_update_progress 读取（由 update.js 写入，字段与原 /progress 一致）。
    const PROGRESS_KEY = 'pmv_update_progress';
    let progressTimer = 0;
    let progressReqSeq = 0;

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

    // v1.5.1：实时下载速度文案 —— 1MB/s 以上用 MB/s，以下用 KB/s
    function formatSpeed(bytesPerSec) {
        const n = Number(bytesPerSec) || 0;
        if (n <= 0) return '';
        if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB/s';
        const kb = n / 1024;
        return (kb >= 100 ? Math.round(kb) : kb.toFixed(1)) + ' KB/s';
    }

    // 阶段文案（进度条下方的一行字）
    function updateProgressText(prog) {
        if (!prog) return '';
        const pct = Math.max(0, Math.min(100, prog.percent || 0));
        const v = prog.latest || (updateInfo && updateInfo.latest) || '';
        if (prog.stall === true && prog.phase !== 'done' && prog.phase !== 'error') {
            return '⚠️ 更新卡住了（已 ' + Math.round((prog.sinceProgressMs || 0) / 1000) + 's 无进度），点下方「重试」';
        }
        switch (prog.phase) {
            case 'checking': return '⏳ 正在检查更新…';
            case 'auth': return '📁 请在更新窗口里点「选择更新目录」授权';
            case 'downloading': {
                const sp = formatSpeed(prog.speed);
                return '⬇ 正在下载 v' + v + ' ' + pct + '%' + (sp ? ' · ' + sp : '');
            }
            case 'verifying': return '🔍 正在校验文件 ' + pct + '%';
            case 'extracting': return '📦 正在解压 ' + pct + '%';
            case 'applying': return '🧩 正在替换文件 ' + pct + '%';
            case 'done': return '✅ 更新完成 v' + v + '（' + pct + '%），即将自动重载';
            case 'uptodate': return '✅ 已是最新版本 v' + (prog.version || (updateInfo && updateInfo.current) || '');
            case 'error': return '⚠️ 更新失败' + (prog.error ? '：' + prog.error : '');
            default: return '';
        }
    }

    function stopProgressPoll() {
        if (progressTimer) { clearInterval(progressTimer); progressTimer = 0; }
    }

    // 轮询守护进程进度（每 250ms 一次）；phase=done/error/uptodate 时停止
    function startProgressPoll(seq) {
        stopProgressPoll();
        const tick = function () {
            if (seq !== progressReqSeq) { stopProgressPoll(); return; }
            readStoredProgress()
                .then(function (p) {
                    if (seq !== progressReqSeq) return;
                    if (!p || !p.phase || p.phase === 'idle') return; // 更新窗口还没开始写进度，继续等
                    // v1.5.1：本地也算一遍卡死（按 sinceProgressMs 判；auth/checking 不算卡死）
                    if (p.phase !== 'done' && p.phase !== 'error' && p.phase !== 'uptodate' && p.phase !== 'auth' && p.phase !== 'checking') {
                        const since = Number(p.sinceProgressMs) || 0;
                        if (since > 10000) p.stall = true;
                    }
                    if (updateInfo) {
                        updateInfo.progress = p;
                        if (p.phase === 'done') {
                            updateInfo.hasUpdate = false;
                            updateInfo.applying = false;
                            updateInfo.applied = true;
                            updateInfo.appliedVersion = p.latest || updateInfo.latest;
                            updateInfo.latest = p.latest || updateInfo.latest;
                        }
                        if (p.phase === 'error') updateInfo.applying = false;
                        refreshUI();
                    }
                    // 注意：/check 刚发出时守护进程可能还停留在上一次的 uptodate（本次下载尚未开始），
                    // 所以 uptodate 不能停轮询，只有 done / error 才是终态
                    if (p.phase === 'done' || p.phase === 'error') stopProgressPoll();
                })
                .catch(function () { /* 守护进程不可用：不打断，等 sendMessage 的降级路径 */ });
        };
        tick();
        progressTimer = setInterval(tick, 250);
    }

    function triggerUpdate() {
        // v1.6.0：与弹窗 applyUpdate 一致 —— 已在更新中/已应用则不再触发
        if (!updateInfo || !updateInfo.hasUpdate || updateInfo.applying || updateInfo.applied) return;
        updateInfo.applying = true;
        updateInfo.applied = false;
        updateInfo.manualNote = '';
        updateInfo.progress = { phase: 'checking', percent: 0, latest: updateInfo.latest, version: updateInfo.current, active: true, error: '', speed: 0, stall: false };
        refreshUI();
        const seq = ++progressReqSeq;
        startProgressPoll(seq);
        try {
            if (chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
                chrome.runtime.sendMessage({ type: 'pmv_update_apply', target: (updateInfo && updateInfo.latest) || '' }, function (r) {
                    void chrome.runtime.lastError;
                    // v1.7.0：后台已打开扩展自带的更新窗口 → 进度由轮询 storage（pmv_update_progress）驱动
                    if (r && r.ok && r.started) return;
                    if (r && r.ok) {
                        if (updateInfo) {
                            updateInfo.applying = false;
                            updateInfo.progress = { phase: 'error', percent: 100, latest: updateInfo.latest, error: '更新窗口没有打开', active: false, speed: 0, stall: false };
                            updateInfo.manualNote = '更新窗口没有打开，请再试一次';
                        }
                        stopProgressPoll();
                        refreshUI();
                        return;
                    }
                    stopProgressPoll();
                    if (updateInfo) { updateInfo.progress = null; updateInfo.applying = false; }
                    downloadUpdateFallback();
                });
                return;
            }
        } catch (err) { /* 走降级路径 */ }
        stopProgressPoll();
        if (updateInfo) updateInfo.progress = null;
        downloadUpdateFallback();
    }

    // v1.5.1：卡住/失败时的「重试」——先请守护进程 /retry 作废卡住的那次检查并重新发起，
    // 再重新走一遍轮询 + sendMessage（后台 applyNow 会再 /check 一次，守护进程内部共享同一轮检查）
    function retryUpdate() {
        if (!updateInfo || (!updateInfo.hasUpdate && !updateInfo.progress)) return;
        // 清掉卡住/失败的进度，回到「立即更新」进行中状态（与弹窗 retryUpdate 一致）
        updateInfo.hasUpdate = true;
        updateInfo.applying = true;
        updateInfo.applied = false;
        updateInfo.manualNote = '';
        updateInfo.progress = { phase: 'checking', percent: 0, latest: updateInfo.latest, version: updateInfo.current, active: true, error: '', speed: 0, stall: false };
        refreshUI();
        const seq = ++progressReqSeq;
        // v1.7.0：重试 = 让后台重新加载更新窗口（复用同一窗口），不再通知守护进程 /retry
        startProgressPoll(seq);
        try {
            if (chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
                chrome.runtime.sendMessage({ type: 'pmv_update_apply', target: (updateInfo && updateInfo.latest) || '', retry: true }, function (r) {
                    void chrome.runtime.lastError;
                    if (r && r.ok && r.started) return; // 更新窗口已重新加载，进度由轮询 storage 驱动
                    if (r && r.ok) {
                        if (updateInfo) {
                            updateInfo.applying = false;
                            updateInfo.progress = { phase: 'error', percent: 100, latest: updateInfo.latest, error: '更新窗口没有打开', active: false, speed: 0, stall: false };
                            updateInfo.manualNote = '更新窗口没有打开，请再试一次';
                        }
                        stopProgressPoll();
                        refreshUI();
                        return;
                    }
                    stopProgressPoll();
                    if (updateInfo) { updateInfo.progress = null; updateInfo.applying = false; }
                    downloadUpdateFallback();
                });
                return;
            }
        } catch (err) { /* 走降级路径 */ }
        stopProgressPoll();
        if (updateInfo) updateInfo.progress = null;
        downloadUpdateFallback();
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
            missingVideoSeconds++;
            if (missingVideoSeconds >= config.maxMissingTime) { location.reload(); return; }
            refreshUI({ status: '寻找中(' + (config.maxMissingTime - missingVideoSeconds) + 's)', isBad: true });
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
        if (isBad && s.jump) {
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
            if (!isCountdownActive || !s.jump) { stopCountdown(); refreshUI(); return; }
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
        // v1.3.1：总开关已移除 —— 监控始终运行，子功能各自按开关生效
        refreshActiveVideo();
        const v = getVideo();
        if (!v) {
            // v1.7.3：全屏目标 video 已不在文档里（站点换页/换播放器/暂无播放器）→
            // 收掉残留的全屏状态，让面板按 isFullscreenVisuallyActive() 恢复显示
            if (isPseudoFullscreenActive && (!fsVideo || !fsVideo.isConnected)) removeVirtualFullscreen();
            return;
        }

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
        // v1.3.1 全屏稳定化：只有「真正的全屏状态切换」才写 DOM（防「全屏↔退出」来回跳）：
        //  - 已处于虚拟全屏且目标未变：完全不写（不重置 style、不触碰属性）；
        //  - 目标换了（站点换 video 或选中的播放器变化）：先清旧标记、再挂新标记，只此一次；
        //  - 计划外退出（Esc / 原生全屏退出 / 指针锁变化）后 15s 内不回全屏，且每次重试至少间隔 1s；
        //  - 站点其它元素强行拉起原生全屏时，让浏览器退出原生全屏，避免与虚拟全屏互相抢层叠。
        if (s.fullscreen) {
            const now = Date.now();
            const inRetryWindow = (now - Math.max(lastManualExitTime, lastExitSignalAt)) < config.fullscreenRetryDelay;
            if (!inRetryWindow && (now - lastFsRetryAt) > 1000 && v) {
                applyVirtualFullscreen(v);
                lastFsRetryAt = now;
            }
        } else {
            removeVirtualFullscreen();
        }
        syncToggleButtons(s);
    }

    // ==================== 轻量心跳（1s，只做内存/媒体属性判断） ====================
    function heartbeat() {
        if (!isCountdownActive) evaluateVideo();
        // v1.7.4：清掉外部脚本（旧 Tampermonkey 版/旧副本）自行加上的全屏样式与标记
        neutralizeForeignFullscreen();
        if (routeActive) {
            // v1.7.3：面板被站点重渲染移出文档 / 被隐藏但其实并没有在全屏 → 立刻恢复显示
            if (panel && !panel.parentNode) createPanel();
            if (panel && panel.style.display === 'none' && !isFullscreenVisuallyActive()) refreshUI();
            if (panel) {
                // v1.7.2：有别的脚本（例如旧 Tampermonkey 版）把同名面板插进来/把我们的面板挤掉 → 清掉并挂回我们的
                const sameId = document.querySelectorAll('#v-monitor-haven');
                if (sameId.length !== 1 || sameId[0] !== panel) {
                    purgeForeignPanels();
                    if (!panel.parentNode && document.body) {
                        try { document.body.appendChild(panel); } catch (err) { /* ignore */ }
                    }
                }
            }
        }
        const now = Date.now();
        if (now - lastMaintenanceAt >= config.maintenanceInterval) {
            lastMaintenanceAt = now;
            autoMaintenance();
        }
        // v1.3.1：每 5 分钟检查一次最新版本（updateCheckInterval=300000，与 in-flight 双重节流）
        if (routeActive) checkForUpdate(false);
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
        if (!panel || !panel.parentNode) createPanel();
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
        bindNativeFsListeners();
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
        checkForUpdate(true); // 每次使用（进入播放列表页启动引擎）都检测是否有新版本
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
        stopProgressPoll();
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

    // 全屏状态下按 Esc：退出虚拟全屏，面板恢复（v1.3.1：同步压入退出信号窗口 + 必要时退掉原生全屏，避免来回跳）
    window.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && isPseudoFullscreenActive) {
            removeVirtualFullscreen();
            lastManualExitTime = Date.now();
            lastExitSignalAt = lastManualExitTime;
            lastFsStateChangeAt = lastManualExitTime;
            if (readNativeFs().el) pluginExitNativeFs();
            showPanelNotification('退出全屏，面板已恢复', 'info');
        }
    });
    // 提前绑定原生全屏 / 指针锁 / 可见性监听（不等进入 /playlists）
    bindNativeFsListeners();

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
