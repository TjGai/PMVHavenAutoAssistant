/* =========================================================================
 * PMV Haven Auto Assistant — 无头 Chrome 行为验证桩：页面探针
 * 在 content.js 之前加载：
 *   1) 模拟 chrome.storage.local / chrome.storage.onChanged / chrome.runtime
 *   2) 打点：innerHTML 写入、<style> 创建、innerText 访问、'n' 键 keydown、
 *      活跃 setInterval（按延迟区分路由轮询 500ms / 心跳 1000ms）
 * 仅用于验证，不修改插件源码。
 * ========================================================================= */
(function () {
    'use strict';

    // ---------- 1) chrome API mock ----------
    var store = {};
    var changeListeners = [];
    window.__storage = store;
    window.chrome = {
        storage: {
            local: {
                get: function (defaults, cb) {
                    var out = {};
                    if (defaults && typeof defaults === 'object') {
                        Object.keys(defaults).forEach(function (k) { out[k] = defaults[k]; });
                    }
                    Object.keys(store).forEach(function (k) { out[k] = store[k]; });
                    // v1.7.0：进度改由 chrome.storage.local['pmv_update_progress'] 提供（面板/弹窗每 250ms 读它）
                    var wantsProgress = (typeof defaults === 'string' && defaults === 'pmv_update_progress') ||
                        (Object.prototype.toString.call(defaults) === '[object Array]' && defaults.indexOf('pmv_update_progress') >= 0);
                    if (wantsProgress) {
                        window.__progressCalls = (window.__progressCalls || 0) + 1;
                        var fp = window.__fakeProgress;
                        var rel = window.__progressCalls - (Number(window.__fakeProgressBase) || 0);
                        if (Array.isArray(fp)) {
                            var idx = Math.min(Math.max(0, rel - 1), fp.length - 1);
                            fp = fp[idx];
                        }
                        if (fp) out.pmv_update_progress = fp;
                    }
                    setTimeout(function () { if (typeof cb === 'function') cb(out); }, 0);
                },
                set: function (patch, cb) {
                    var changes = {};
                    Object.keys(patch || {}).forEach(function (k) {
                        changes[k] = { oldValue: store[k], newValue: patch[k] };
                        store[k] = patch[k];
                    });
                    setTimeout(function () {
                        if (typeof cb === 'function') cb();
                        changeListeners.forEach(function (fn) {
                            try { fn(changes, 'local'); } catch (e) { /* ignore */ }
                        });
                    }, 0);
                }
            },
            onChanged: {
                addListener: function (fn) { if (typeof fn === 'function') changeListeners.push(fn); }
            }
        },
        runtime: {
            lastError: undefined,
            id: 'pmv-harness',
            getManifest: function () { return { version: '1.7.3' }; },
            // v1.3.0：模拟「面板 → 后台 SW」的自动更新消息；__fakeUpdateReply 可控制回复
            sendMessage: function (msg, cb) {
                window.__sentMessages.push(msg);
                // v1.7.0：重试 = 重新发送带 retry:true 的 pmv_update_apply（不再有 /retry 请求）
                if (msg && msg.retry) window.__retryCalls = (window.__retryCalls || 0) + 1;
                var reply = window.__fakeUpdateReply;
                // v1.5.1：__fakeReplyDelay 可延后回复（不填=0ms 立即回复，与旧场景一致）
                var dly = Number(window.__fakeReplyDelay) || 0;
                setTimeout(function () { if (typeof cb === 'function') cb(reply); }, dly);
            }
        }
    };
    window.__sentMessages = [];
    window.__fakeUpdateReply = { ok: true, started: true, version: '1.8.0', latest: '1.8.0' };

    // v1.2.0：模拟 chrome.storage.session（随浏览器会话存在；默认「新会话」= 空）
    // 也 mock 掉外部网络请求，避免 content.js 的 GitHub 版本检测在验证环境里访问外网。
    var sessionStore = {};
    window.__sessionStore = sessionStore;
    window.chrome.storage.session = {
        get: function (key, cb) {
            var out = {};
            if (typeof key === 'string') { if (key in sessionStore) out[key] = sessionStore[key]; }
            setTimeout(function () { if (typeof cb === 'function') cb(out); }, 0);
        },
        set: function (patch, cb) {
            Object.keys(patch || {}).forEach(function (k) { sessionStore[k] = patch[k]; });
            setTimeout(function () { if (typeof cb === 'function') cb(); }, 0);
        }
    };
    // fetch mock：默认返回「非 ok」（不触网）；window.__fakeLatest 可控制版本检测返回值
    window.__fakeLatest = '';
    // v1.5.0：进度条轮询；__fakeProgress 可控制返回内容
    // __fakeProgressSeq 为数组时按次递增返回（模拟 0→40→80→100 的阶段推进）
    // v1.7.0：进度来源改为 chrome.storage.local['pmv_update_progress']（见上面的 local.get），
    //   不再有 127.0.0.1:47613 的 /progress 与 /retry 请求
    window.__fakeProgress = null;
    window.__progressCalls = 0;
    window.__retryCalls = 0; // v1.5.1：重试计数（v1.7.0 起统计带 retry:true 的 pmv_update_apply）
    window.fetch = function (url) {
        var u = String(url);
        var tag = (window.__fakeLatest || '').trim();
        if (u.indexOf('api.github.com') >= 0 && tag) {
            return Promise.resolve({ ok: true, json: function () { return Promise.resolve({ tag_name: tag }); } });
        }
        return Promise.resolve({ ok: false, json: function () { return Promise.resolve(null); } });
    };

    // ---------- 2) instrumentation ----------
    var probe = {
        pageToken: Math.random().toString(36).slice(2) + '-' + Date.now(),
        loadedAt: performance.now(),
        innerHTMLWrites: [],
        styleCreateCount: 0,
        styleCreateStack: [],
        innerTextOps: 0,
        keyN: [],
        keyNGet: [],
        intervals: new Map(),
        errors: []
    };
    window.__probe = probe;

    // 2.1 innerHTML setter 计数
    (function () {
        var desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
        if (!desc || !desc.set) return;
        Object.defineProperty(Element.prototype, 'innerHTML', {
            configurable: true,
            enumerable: desc.enumerable,
            get: desc.get,
            set: function (v) {
                try {
                    probe.innerHTMLWrites.push({
                        t: +performance.now().toFixed(1),
                        id: this.id || '',
                        tag: this.tagName,
                        len: String(v).length
                    });
                } catch (e) { /* ignore */ }
                return desc.set.call(this, v);
            }
        });
    })();

    // 2.2 document.createElement('style') 计数
    (function () {
        var orig = Document.prototype.createElement;
        Document.prototype.createElement = function (tag, opts) {
            var el = orig.call(this, tag, opts);
            if (String(tag).toLowerCase() === 'style') {
                probe.styleCreateCount++;
                probe.styleCreateStack.push({
                    t: +performance.now().toFixed(1),
                    stack: String(new Error().stack || '').split('\n').slice(1, 4).join(' | ')
                });
            }
            return el;
        };
    })();

    // 2.3 innerText 访问计数（getter / setter）
    (function () {
        var d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
        if (!d) return;
        Object.defineProperty(HTMLElement.prototype, 'innerText', {
            configurable: true,
            enumerable: d.enumerable,
            get: function () { probe.innerTextOps++; return d.get.call(this); },
            set: function (v) { probe.innerTextOps++; return d.set.call(this, v); }
        });
    })();

    // 2.4 setInterval / clearInterval 跟踪
    (function () {
        var origSet = window.setInterval.bind(window);
        var origClear = window.clearInterval.bind(window);
        window.setInterval = function (fn, delay) {
            var args = Array.prototype.slice.call(arguments, 2);
            var id = origSet.apply(null, [fn, delay].concat(args));
            probe.intervals.set(id, { delay: Number(delay) || 0, fn: (fn && fn.name) || '' });
            return id;
        };
        window.clearInterval = function (id) {
            probe.intervals.delete(id);
            return origClear(id);
        };
    })();

    // 2.5 'n' 键 keydown 计数（捕获阶段，document 上即可收到 document.dispatchEvent 与冒泡事件）
    document.addEventListener('keydown', function (e) {
        if (e.key !== 'n' && e.keyCode !== 78) return;
        probe.keyN.push({
            t: +performance.now().toFixed(1),
            key: e.key,
            keyCode: e.keyCode,
            bubbles: e.bubbles,
            target: e.target === document ? 'document' : (e.target && e.target.tagName) || String(e.target),
            isTrusted: e.isTrusted
        });
    }, true);

    // 2.6 未捕获异常记录
    window.addEventListener('error', function (e) {
        probe.errors.push({ t: +performance.now().toFixed(1), msg: String(e.message || e.error || 'error') });
    });
    window.addEventListener('unhandledrejection', function (e) {
        probe.errors.push({ t: +performance.now().toFixed(1), msg: 'unhandledrejection: ' + String((e.reason && e.reason.message) || e.reason) });
    });

    // 2.7 便捷方法
    probe.activeIntervals = function () {
        var out = [];
        probe.intervals.forEach(function (v) { out.push({ delay: v.delay, fn: v.fn }); });
        out.sort(function (a, b) { return a.delay - b.delay; });
        return out;
    };
    probe.activeDelays = function () {
        return probe.activeIntervals().map(function (x) { return x.delay; });
    };
})();
