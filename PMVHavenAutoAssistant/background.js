/* =========================================================================
 * PMV Haven | 极致播放自动化助手 — 自动更新后台 (Service Worker)  v1.7.4
 *
 * v1.7.0：更新不再依赖任何本机 node 守护进程（原 127.0.0.1:47613 已移除）。
 *   1) 面板/弹窗点「⬇ 立即更新」→ sendMessage({type:'pmv_update_apply', target})
 *      → 本 SW 打开（或复用并重新加载）扩展自带的更新窗口 update.html。
 *   2) update.html / update.js 在扩展页面里完成全部工作：查 GitHub Release →
 *      下载 zip（流式 + 速度）→ CRC/解压 → 用用户授权过的目录句柄写回扩展目录 →
 *      chrome.runtime.reload()。
 *   3) 进度写在 chrome.storage.local / session 的 pmv_update_progress，
 *      面板/弹窗直接读取显示（字段与原守护进程 /progress 一致）。
 *   4) 新版本首次启动：自动刷新已打开的 pmvhaven 标签页，让新的 content script 接管。
 * ========================================================================= */
(function () {
    'use strict';

    const SEEN_KEY = 'pmv_applied_version';
    const PROGRESS_KEY = 'pmv_update_progress';
    const WIN_KEY = 'pmv_update_win';
    const SITE_URLS = ['https://pmvhaven.com/*', '*://*.pmvhaven.com/*'];

    function currentVersion() {
        try {
            const m = chrome.runtime.getManifest();
            return (m && m.version) ? String(m.version) : '';
        } catch (err) { return ''; }
    }

    // 版本与「上次记录」不一致 → 刷新已打开的 pmvhaven 标签页（旧 content script 换成新版），
    // 然后把新版本号写回记录。v1.7.2：首次安装（record 为空）也刷新一次，保证已打开的站点页能拿到面板。
    function refreshSiteTabsIfUpgraded() {
        const ver = currentVersion();
        if (!ver) return;
        try {
            chrome.storage.local.get(SEEN_KEY, function (items) {
                void chrome.runtime.lastError;
                const prev = items && items[SEEN_KEY];
                if (prev === ver) return;
                try {
                    chrome.tabs.query({ url: SITE_URLS }, function (tabs) {
                        void chrome.runtime.lastError;
                        (tabs || []).forEach(function (t) {
                            if (t && t.id) {
                                try { chrome.tabs.reload(t.id, function () { void chrome.runtime.lastError; }); } catch (e) { /* ignore */ }
                            }
                        });
                        try {
                            const patch = {};
                            patch[SEEN_KEY] = ver;
                            chrome.storage.local.set(patch, function () { void chrome.runtime.lastError; });
                        } catch (e) { /* ignore */ }
                    });
                } catch (err) { /* ignore */ }
            });
        } catch (err) { /* ignore */ }
    }

    // 把进度复位成「正在打开更新窗口」，避免面板/弹窗读到上一轮残留的 done/error
    function resetProgress(target) {
        try {
            const payload = {
                active: true, phase: 'checking', percent: 0,
                version: currentVersion(), latest: String(target || '').replace(/^v/i, ''),
                error: '', speed: 0, downloaded: 0, total: 0, stall: false, sinceProgressMs: 0, updatedAt: Date.now()
            };
            chrome.storage.local.set({ pmv_update_progress: payload });
            if (chrome.storage.session) chrome.storage.session.set({ pmv_update_progress: payload });
        } catch (err) { /* ignore */ }
    }

    // 复用已打开的更新窗口（重新加载它的页面 = 重新跑一遍更新流程）
    function reuseUpdateWindow(url) {
        return new Promise(function (resolve) {
            try {
                const store = chrome.storage.session || chrome.storage.local;
                store.get(WIN_KEY, function (it) {
                    void chrome.runtime.lastError;
                    const wid = it && it[WIN_KEY];
                    if (!wid) { resolve(false); return; }
                    try {
                        chrome.windows.get(wid, { populate: true }, function (w) {
                            void chrome.runtime.lastError;
                            const tab = (w && w.tabs && w.tabs.length) ? w.tabs[0] : null;
                            if (!tab || !tab.id) { resolve(false); return; }
                            try {
                                chrome.tabs.update(tab.id, { url: url, active: true }, function () {
                                    void chrome.runtime.lastError;
                                    try { chrome.windows.update(wid, { focused: true }); } catch (e) { /* ignore */ }
                                    resolve(true);
                                });
                            } catch (e) { resolve(false); }
                        });
                    } catch (e) { resolve(false); }
                });
            } catch (e) { resolve(false); }
        });
    }

    function openUpdateWindow(target) {
        const ver = String(target || '').replace(/^v/i, '');
        let url = '';
        try { url = chrome.runtime.getURL('update.html') + (ver ? ('?target=' + encodeURIComponent(ver)) : ''); } catch (e) {
            return Promise.resolve({ ok: false, reason: 'open-failed' });
        }
        resetProgress(ver);
        return reuseUpdateWindow(url).then(function (reused) {
            if (reused) return { ok: true, started: true, reused: true, version: ver, latest: ver };
            return new Promise(function (resolve) {
                try {
                    chrome.windows.create({ url: url, type: 'popup', width: 500, height: 340, focused: true }, function (w) {
                        void chrome.runtime.lastError;
                        if (!w) { resolve({ ok: false, reason: 'open-failed' }); return; }
                        try {
                            const store = chrome.storage.session || chrome.storage.local;
                            store.set({ pmv_update_win: w.id });
                        } catch (e) { /* ignore */ }
                        resolve({ ok: true, started: true, version: ver, latest: ver });
                    });
                } catch (e) { resolve({ ok: false, reason: 'open-failed' }); }
            });
        });
    }

    try {
        chrome.runtime.onInstalled.addListener(function () {
            refreshSiteTabsIfUpgraded();
        });
        chrome.runtime.onStartup.addListener(function () {
            refreshSiteTabsIfUpgraded();
        });
        chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
            if (!msg) return false;
            if (msg.type === 'pmv_update_apply' || msg.type === 'pmv_update_retry') {
                openUpdateWindow(msg.target || msg.latest || '').then(function (r) {
                    try { sendResponse(r); } catch (e) { /* ignore */ }
                });
                return true; // 异步响应
            }
            if (msg.type === 'pmv_version_sync') {
                // v1.7.2：面板/弹窗发现自身是旧版时也可以请后台立即检查并刷新站点标签页
                refreshSiteTabsIfUpgraded();
                try { sendResponse({ ok: true }); } catch (e) { /* ignore */ }
                return false;
            }
            return false;
        });
        // v1.7.2：每分钟兜底对一次版本（SW 可能因为更新重载没走到顶层代码，或标签页是更新后才恢复的）
        try {
            chrome.alarms.create('pmv_version_watch', { periodInMinutes: 1 });
            chrome.alarms.onAlarm.addListener(function (a) {
                if (a && a.name === 'pmv_version_watch') refreshSiteTabsIfUpgraded();
            });
        } catch (err) { /* ignore */ }
    } catch (err) { /* ignore */ }

    refreshSiteTabsIfUpgraded();
})();
