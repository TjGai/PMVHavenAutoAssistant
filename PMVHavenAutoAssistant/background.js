/* =========================================================================
 * PMV Haven | 极致播放自动化助手 — v1.3.0 自动更新后台（Service Worker）
 *
 * 与本地更新守护进程（scripts/updater.mjs，监听 127.0.0.1:47613）配合：
 *   1) 守护进程定时检查 GitHub Release；发现新版本就把插件目录原子替换为新文件。
 *   2) 本 SW 每分钟（chrome.alarms）询问守护进程 /status：pendingReload=true 且
 *      version 与当前 manifest 不一致 → chrome.runtime.reload() 载入新版。
 *      （未打包扩展的脚本只从 Chrome 已载入的内存副本运行，必须 runtime.reload
 *       才会读磁盘上的新文件；Chrome 不会因为文件变化自己重载。）
 *   3) 新版本首次启动：自动刷新已打开的 pmvhaven 标签页，让新的 content script 接管。
 *   4) 面板 Update 按钮 → sendMessage({type:'pmv_update_apply'}) → 守护进程立即检查并应用。
 *   5) 守护进程不存在时静默降级（面板的查询/手动下载逻辑保持原样）。
 *   6) v1.5.0：面板/弹窗直接轮询守护进程 /progress 显示 0→100% 进度条；
 *      扩展重载后调 /ack-reload 清掉 pendingReload 标记。
 * ========================================================================= */
(function () {
    'use strict';

    const DAEMON = 'http://127.0.0.1:47613';
    const ALARM = 'pmv_update_poll';
    const SEEN_KEY = 'pmv_applied_version';
    const SITE_URLS = ['https://pmvhaven.com/*', '*://*.pmvhaven.com/*'];

    function currentVersion() {
        try {
            const m = chrome.runtime.getManifest();
            return (m && m.version) ? String(m.version) : '';
        } catch (err) { return ''; }
    }

    function daemonGet(path, timeoutMs) {
        return new Promise(function (resolve) {
            let done = false;
            const finish = function (v) { if (!done) { done = true; resolve(v); } };
            try {
                const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
                const timer = setTimeout(function () {
                    if (ctrl) { try { ctrl.abort(); } catch (e) { /* ignore */ } }
                    finish(null);
                }, typeof timeoutMs === 'number' ? timeoutMs : 2500);
                fetch(DAEMON + path, ctrl ? { cache: 'no-store', signal: ctrl.signal } : { cache: 'no-store' })
                    .then(function (r) { return r && r.ok ? r.json() : null; })
                    .then(function (j) { clearTimeout(timer); finish(j || null); })
                    .catch(function () { clearTimeout(timer); finish(null); });
            } catch (err) { finish(null); }
        });
    }

    function ensureAlarm() {
        try {
            chrome.alarms.get(ALARM, function (a) {
                void chrome.runtime.lastError;
                if (!a) {
                    chrome.alarms.create(ALARM, { periodInMinutes: 1, delayInMinutes: 0.1 });
                }
            });
        } catch (err) { /* ignore */ }
    }

    // 新版本首次启动：刷新已打开的 pmvhaven 标签页（旧 content script 已随扩展重载失效）
    function refreshSiteTabsIfUpgraded() {
        const ver = currentVersion();
        if (!ver) return;
        try {
            chrome.storage.local.get(SEEN_KEY, function (items) {
                void chrome.runtime.lastError;
                const prev = items && items[SEEN_KEY];
                if (prev && prev !== ver) {
                    try {
                        chrome.tabs.query({ url: SITE_URLS }, function (tabs) {
                            void chrome.runtime.lastError;
                            (tabs || []).forEach(function (t) {
                                if (t && t.id) {
                                    try { chrome.tabs.reload(t.id, function () { void chrome.runtime.lastError; }); } catch (e) { /* ignore */ }
                                }
                            });
                        });
                    } catch (err) { /* ignore */ }
                }
                try {
                    const patch = {};
                    patch[SEEN_KEY] = ver;
                    chrome.storage.local.set(patch, function () { void chrome.runtime.lastError; });
                } catch (err) { /* ignore */ }
            });
        } catch (err) { /* ignore */ }
    }

    // 询问守护进程：磁盘上是否已经写入了新版本且等待重载
    function tryApply() {
        const ver = currentVersion();
        return daemonGet('/status').then(function (st) {
            if (st && st.pendingReload && st.version && st.version !== ver) {
                chrome.runtime.reload();
                return true;
            }
            return false;
        }).catch(function () { return false; });
    }

    function applyNow() {
        // v1.4.0：/check 会下载 + 解压 + 替换文件，超时放宽到 20s；且响应必须带回 updated/pendingReload
        //（此前漏传导致面板/弹窗把「已应用」误判成「没取到新版本」）
        // v1.5.0：/check 期间面板/弹窗会轮询 /progress 显示进度条（0→100%）；完成后自动重载扩展
        return daemonGet('/check', 20000).then(function (res) {
            if (!res) return { ok: false, reason: 'daemon-down' };
            if (res.updated || res.pendingReload) {
                // 文件已替换：短暂延迟后重载扩展（让 sendResponse 先回给面板/弹窗）
                setTimeout(function () { try { chrome.runtime.reload(); } catch (e) { /* ignore */ } }, 400);
                return { ok: true, updated: true, pendingReload: true, version: res.version || '', latest: res.latest || '' };
            }
            return { ok: true, updated: false, pendingReload: false, version: res.version || '', latest: res.latest || '', reason: 'not-updated' };
        }).catch(function () { return { ok: false, reason: 'daemon-error' }; });
    }

    // v1.5.0：通知守护进程「扩展已重载完成」→ 清除 pendingReload 标记
    //（否则守护进程会一直认为有新版本待重载；面板重开后也能重新显示「已是最新版本」）
    function ackReload() {
        return daemonGet('/ack-reload', 2500).then(function (r) { return !!(r && r.ok); }).catch(function () { return false; });
    }

    try {
        chrome.runtime.onInstalled.addListener(function () {
            ensureAlarm();
            refreshSiteTabsIfUpgraded();
            ackReload(); // v1.5.0：扩展重载完成 → 清掉守护进程的 pendingReload
            tryApply();
        });
        chrome.runtime.onStartup.addListener(function () { ensureAlarm(); });
        chrome.alarms.onAlarm.addListener(function (a) {
            if (a && a.name === ALARM) tryApply();
        });
        chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
            if (!msg || msg.type !== 'pmv_update_apply') return false;
            applyNow().then(function (r) { try { sendResponse(r); } catch (e) { /* ignore */ } });
            return true; // 异步响应
        });
    } catch (err) { /* ignore */ }

    // 每次 SW 唤醒（安装/启动/alarm/消息）都跑一遍轻量检查
    ensureAlarm();
    refreshSiteTabsIfUpgraded();
    ackReload();
    tryApply();
})();
