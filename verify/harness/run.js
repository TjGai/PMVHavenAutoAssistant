#!/usr/bin/env node
/* =========================================================================
 * PMV Haven Auto Assistant — 无头 Chrome 行为验证（零依赖，Node >= 22）
 *
 * 用法:
 *   node verify/harness/run.js [--target <插件目录>] [--label v1.1.0]
 *                              [--report verify/behavior-report.txt]
 *                              [--chrome <Chrome 可执行文件>]
 *
 * 原理:
 *   1) 本地 127.0.0.1 HTTP 桩服务：任意 pathname 返回同一份桩页（/home、/playlists/<id>），
 *      使 history.pushState 可以在同源下真实切换路由；/content.js 直接透传插件源码。
 *   2) 桩页先加载 probe.js（mock chrome.storage/runtime + DOM/定时器打点），
 *      再以普通 <script> 加载 content.js（等价于扩展在页面里注入）。
 *   3) 通过 Chrome DevTools Protocol（Node 内置 WebSocket）驱动页面、读取实测数据。
 *
 * 覆盖:
 *   S1 SPA 首次进入：/home 3s 无面板 → pushState /playlists/<id> → 面板自动出现（含耗时）
 *   S2 离开路由：面板隐藏、全屏标记移除、style disabled、心跳停止（S2a/S2b）；
 *      附加鲁棒性：离开后旧 video 的 pause 事件（S2c）与站点卸载 video 节点（S2d）是否让面板复显/重新全屏
 *   S3 全屏抗重写：每 300ms 重写 className 持续 6s，100ms 采样 position/rect/attr
 *   S4 属性守护：removeAttribute('data-pmv-fs') 后补回耗时
 *   S5 多 video 选择：小尺寸 paused 预览 + 大尺寸 playing 主播放器
 *   S6 回归：innerHTML 写入次数 / style 创建次数 / innerText 访问次数 / 倒计时 keydown n / Esc 退出全屏
 *   S7 附加：再次进入 /playlists 引擎重启（S7a）、再次离开仍正确清理（S7b）
 *   S8 附加：同一 /playlists 前缀内切换路由（resetForRouteChange → unbindVideo + 重新绑定）全屏/心跳稳定
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
function opt(name, def) {
    const i = argv.indexOf('--' + name);
    if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
    return def;
}
const HARNESS_DIR = __dirname;
const TARGET = path.resolve(opt('target', path.join(HARNESS_DIR, '..', '..', 'PMVHavenAutoAssistant')));
const REPORT_FILE = path.resolve(opt('report', path.join(HARNESS_DIR, '..', 'behavior-report.txt')));
const LABEL = opt('label', '');
const CHROME = opt('chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 页面侧探针函数（toString 后注入页面执行；函数内不得引用 Node 侧闭包变量）
// ---------------------------------------------------------------------------
const P = {
    // 观察 #v-monitor-haven 是否出现且可见（display !== none）
    observePanel: function observePanel(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            var seen = false, firstAt = -1, samples = 0, lastDisplay = null, lastExists = false;
            var iv = setInterval(function () {
                samples++;
                var p = document.getElementById('v-monitor-haven');
                lastExists = !!p;
                lastDisplay = p ? getComputedStyle(p).display : null;
                if (p && lastDisplay !== 'none' && !seen) { seen = true; firstAt = performance.now() - t0; }
                if (performance.now() - t0 >= opts.durMs) {
                    clearInterval(iv);
                    resolve({
                        seen: seen, firstAtMs: firstAt < 0 ? null : +firstAt.toFixed(1), samples: samples,
                        lastDisplay: lastDisplay, lastExists: lastExists, pathname: location.pathname,
                        intervals: window.__probe.activeDelays(), elapsed: +(performance.now() - t0).toFixed(1)
                    });
                }
            }, 25);
        });
    },

    // pushState 后等待面板出现且可见，返回耗时（ms）
    pushAndWaitPanel: function pushAndWaitPanel(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            history.pushState({}, '', opts.to);
            var createdAt = -1;
            var iv = setInterval(function () {
                var p = document.getElementById('v-monitor-haven');
                var dt = performance.now() - t0;
                if (p && createdAt < 0) createdAt = dt;
                var disp = p ? getComputedStyle(p).display : null;
                if (p && disp !== 'none') {
                    clearInterval(iv);
                    var r = p.getBoundingClientRect();
                    var titleEl = p.querySelector('span');
                    resolve({
                        appeared: true, ms: +dt.toFixed(1), createdMs: +createdAt.toFixed(1), display: disp,
                        pathname: location.pathname, intervals: window.__probe.activeDelays(),
                        panelRect: { w: Math.round(r.width), h: Math.round(r.height) },
                        title: titleEl ? titleEl.textContent : null
                    });
                } else if (dt > opts.timeoutMs) {
                    clearInterval(iv);
                    resolve({ appeared: false, ms: +dt.toFixed(1), exists: !!p, display: disp, pathname: location.pathname, intervals: window.__probe.activeDelays() });
                }
            }, 10);
        });
    },

    // 向 #stage 追加一个真正在播放的 video（canvas.captureStream → srcObject → play()）
    addPlayingVideo: async function addPlayingVideo(opts) {
        var cv = document.createElement('canvas'); cv.width = 320; cv.height = 180; cv.style.display = 'none';
        document.body.appendChild(cv);
        var ctx = cv.getContext('2d'); var k = 0;
        var paint = setInterval(function () { ctx.fillStyle = (k++ % 2) ? '#204060' : '#604020'; ctx.fillRect(0, 0, 320, 180); }, 100);
        var v = document.createElement('video');
        v.id = opts.id; v.setAttribute('playsinline', ''); v.muted = true;
        v.style.width = opts.w + 'px'; v.style.height = opts.h + 'px'; v.style.background = '#000';
        document.getElementById('stage').appendChild(v);
        v.__paintTimer = paint;
        v.srcObject = cv.captureStream(15);
        var playErr = null;
        try { await v.play(); } catch (e) { playErr = String(e); }
        var t0 = performance.now();
        return await new Promise(function (resolve) {
            var iv = setInterval(function () {
                var dt = performance.now() - t0;
                if (!v.paused && v.readyState >= 2 && v.currentTime > 0) {
                    clearInterval(iv);
                    resolve({ ok: true, paused: v.paused, readyState: v.readyState, currentTime: +v.currentTime.toFixed(3), muted: v.muted, volume: v.volume, videoWidth: v.videoWidth, playErr: playErr, ms: +dt.toFixed(1) });
                } else if (dt > opts.timeoutMs) {
                    clearInterval(iv);
                    resolve({ ok: false, paused: v.paused, readyState: v.readyState, currentTime: v.currentTime, muted: v.muted, playErr: playErr, ms: +dt.toFixed(1) });
                }
            }, 50);
        });
    },

    waitPlaying: function waitPlaying(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            var iv = setInterval(function () {
                var v = document.getElementById(opts.id);
                var dt = performance.now() - t0;
                if (v && !v.paused && v.readyState >= 2 && v.currentTime > 0) {
                    clearInterval(iv);
                    resolve({ ok: true, paused: v.paused, readyState: v.readyState, currentTime: +v.currentTime.toFixed(2), muted: v.muted, ms: +dt.toFixed(1) });
                } else if (dt > opts.timeoutMs) {
                    clearInterval(iv);
                    resolve({ ok: false, paused: v ? v.paused : null, readyState: v ? v.readyState : null, currentTime: v ? v.currentTime : null, muted: v ? v.muted : null, playErr: window.__playError || null, ms: +dt.toFixed(1) });
                }
            }, 50);
        });
    },

    // 等待指定 video 出现 data-pmv-fs="1"
    waitFsMark: function waitFsMark(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            var iv = setInterval(function () {
                var v = document.getElementById(opts.id);
                var st = document.getElementById('auto-fullscreen-style');
                var p = document.getElementById('v-monitor-haven');
                var dt = performance.now() - t0;
                if (v && v.getAttribute('data-pmv-fs') === '1') {
                    clearInterval(iv);
                    var cs = getComputedStyle(v); var r = v.getBoundingClientRect();
                    resolve({
                        marked: true, ms: +dt.toFixed(1), attr: '1', position: cs.position,
                        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
                        viewport: { w: innerWidth, h: innerHeight },
                        styleExists: !!st, styleDisabled: st ? st.disabled : null,
                        styleText: st ? st.textContent.replace(/\s+/g, ' ').trim().slice(0, 160) : null,
                        panelDisplay: p ? getComputedStyle(p).display : null,
                        paused: v.paused, readyState: v.readyState, currentTime: +v.currentTime.toFixed(2)
                    });
                } else if (dt > opts.timeoutMs) {
                    clearInterval(iv);
                    resolve({
                        marked: false, ms: +dt.toFixed(1), attr: v ? v.getAttribute('data-pmv-fs') : null,
                        styleExists: !!st, styleDisabled: st ? st.disabled : null,
                        panelDisplay: p ? getComputedStyle(p).display : null,
                        paused: v ? v.paused : null, readyState: v ? v.readyState : null,
                        currentTime: v ? +v.currentTime.toFixed(2) : null
                    });
                }
            }, 20);
        });
    },

    // 每 rewriteMs 重写 video.className，持续 totalMs；每 sampleMs 采样是否仍为 fixed 全屏
    flickerTest: function flickerTest(opts) {
        return new Promise(function (resolve) {
            var v = document.getElementById(opts.id);
            var st = document.getElementById('auto-fullscreen-style');
            var samples = []; var rewrites = 0; var n = 0;
            var rw = setInterval(function () { v.className = 'react-re-render-' + (++n); rewrites++; }, opts.rewriteMs);
            var t0 = performance.now();
            var sm = setInterval(function () {
                var cs = getComputedStyle(v); var r = v.getBoundingClientRect();
                var full = cs.position === 'fixed' && r.width >= innerWidth - 1 && r.height >= innerHeight - 1 && Math.abs(r.left) <= 1 && Math.abs(r.top) <= 1;
                samples.push({ t: Math.round(performance.now() - t0), pos: cs.position, w: Math.round(r.width), h: Math.round(r.height), attr: v.getAttribute('data-pmv-fs'), cls: v.className, full: full });
                if (performance.now() - t0 >= opts.totalMs) {
                    clearInterval(sm); clearInterval(rw);
                    var notFixed = samples.filter(function (s) { return s.pos !== 'fixed'; }).length;
                    var notFull = samples.filter(function (s) { return !s.full; }).length;
                    var attrMissing = samples.filter(function (s) { return s.attr !== '1'; }).length;
                    var ws = samples.map(function (s) { return s.w; }), hs = samples.map(function (s) { return s.h; });
                    resolve({
                        samples: samples.length, rewrites: rewrites, notFixed: notFixed, notFull: notFull, flickers: notFull,
                        attrMissing: attrMissing, allAttr1: attrMissing === 0,
                        uniquePositions: Array.from(new Set(samples.map(function (s) { return s.pos; }))),
                        minW: Math.min.apply(null, ws), maxW: Math.max.apply(null, ws),
                        minH: Math.min.apply(null, hs), maxH: Math.max.apply(null, hs),
                        viewport: { w: innerWidth, h: innerHeight },
                        finalClass: v.className, styleDisabled: st ? st.disabled : null,
                        first3: samples.slice(0, 3), last2: samples.slice(-2)
                    });
                }
            }, opts.sampleMs);
        });
    },

    // 连续多次 removeAttribute('data-pmv-fs')，测量补回耗时
    attrGuardTrials: async function attrGuardTrials(opts) {
        var v = document.getElementById(opts.id);
        var out = [];
        for (var i = 0; i < opts.trials; i++) {
            var t0 = performance.now();
            v.removeAttribute('data-pmv-fs');
            var res = await new Promise(function (resolve) {
                var check = function () {
                    if (v.getAttribute('data-pmv-fs') === '1') resolve({ restored: true, ms: +(performance.now() - t0).toFixed(2) });
                    else if (performance.now() - t0 > 500) resolve({ restored: false, ms: +(performance.now() - t0).toFixed(2) });
                    else setTimeout(check, 0);
                };
                check();
            });
            out.push(res);
            await new Promise(function (r) { setTimeout(r, 120); });
        }
        return {
            trials: out,
            maxMs: Math.max.apply(null, out.map(function (o) { return o.ms; })),
            allRestored: out.every(function (o) { return o.restored; }),
            finalAttr: v.getAttribute('data-pmv-fs'),
            finalPosition: getComputedStyle(v).position
        };
    },

    // pushState 离开 /playlists，等待「面板 display none + 标记移除 + style.disabled」
    leaveRoute: function leaveRoute(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            history.pushState({}, '', opts.to);
            var iv = setInterval(function () {
                var p = document.getElementById('v-monitor-haven');
                var v = document.getElementById(opts.id);
                var st = document.getElementById('auto-fullscreen-style');
                var dt = performance.now() - t0;
                var panelHidden = !!p && p.style.display === 'none';
                var markGone = !!v && !v.hasAttribute('data-pmv-fs');
                var styleOff = !!st && st.disabled === true;
                if ((panelHidden && markGone && styleOff) || dt > opts.timeoutMs) {
                    clearInterval(iv);
                    resolve({
                        ok: panelHidden && markGone && styleOff, ms: +dt.toFixed(1),
                        panelInlineDisplay: p ? p.style.display : null,
                        panelComputedDisplay: p ? getComputedStyle(p).display : null,
                        markGone: markGone, styleDisabled: st ? st.disabled : null,
                        position: v ? getComputedStyle(v).position : null,
                        pathname: location.pathname, intervals: window.__probe.activeDelays()
                    });
                }
            }, 10);
        });
    },

    // 离开路由后继续重写 className，验证引擎已停止（不回写标记、不弹面板、position 非 fixed）
    afterLeaveStability: function afterLeaveStability(opts) {
        return new Promise(function (resolve) {
            var v = document.getElementById(opts.id);
            var k = 0, markReadded = false, panelShown = false, nonStatic = '';
            var rw = setInterval(function () { v.className = 'after-leave-' + (++k); }, opts.rewriteMs);
            var t0 = performance.now();
            var chk = setInterval(function () {
                if (v.hasAttribute('data-pmv-fs')) markReadded = true;
                var p = document.getElementById('v-monitor-haven');
                if (p && getComputedStyle(p).display !== 'none') panelShown = true;
                var pos = getComputedStyle(v).position;
                if (pos !== 'static') nonStatic = pos;
                if (performance.now() - t0 >= opts.durMs) {
                    clearInterval(rw); clearInterval(chk);
                    resolve({
                        markReadded: markReadded, panelShown: panelShown, nonStaticPositionSeen: nonStatic || null,
                        position: getComputedStyle(v).position,
                        styleDisabled: document.getElementById('auto-fullscreen-style').disabled,
                        intervals: window.__probe.activeDelays(), pathname: location.pathname, rewrites: k,
                        elapsed: +(performance.now() - t0).toFixed(1)
                    });
                }
            }, 50);
        });
    },

    // 同一 /playlists 前缀内切换路由（/playlists/a → /playlists/b，触发 resetForRouteChange → unbindVideo + 重新绑定）
    samePrefixRouteChange: function samePrefixRouteChange(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            history.pushState({}, '', opts.to);
            var v = document.getElementById(opts.id);
            var st = document.getElementById('auto-fullscreen-style');
            var p = document.getElementById('v-monitor-haven');
            var samples = 0, markedSamples = 0, fixedSamples = 0, styleOnSamples = 0, panelShownSamples = 0, hbSamples = 0;
            var iv = setInterval(function () {
                var dt = performance.now() - t0;
                samples++;
                if (v.getAttribute('data-pmv-fs') === '1') markedSamples++;
                if (getComputedStyle(v).position === 'fixed') fixedSamples++;
                if (st && st.disabled === false) styleOnSamples++;
                if (p && getComputedStyle(p).display !== 'none') panelShownSamples++;
                if (window.__probe.activeDelays().indexOf(1000) >= 0) hbSamples++;
                if (dt >= opts.durMs) {
                    clearInterval(iv);
                    resolve({
                        durMs: opts.durMs, samples: samples, markedSamples: markedSamples, fixedSamples: fixedSamples,
                        styleOnSamples: styleOnSamples, panelShownSamples: panelShownSamples, hbSamples: hbSamples,
                        pathname: location.pathname, intervals: window.__probe.activeDelays(),
                        attr: v.getAttribute('data-pmv-fs'), styleDisabled: st ? st.disabled : null,
                        position: getComputedStyle(v).position, paused: v.paused, currentTime: +v.currentTime.toFixed(2),
                        errors: window.__probe.errors.slice()
                    });
                }
            }, 50);
        });
    },

    // 离开路由后，模拟站点暂停/卸载播放器（pause 事件），观察面板是否重新出现
    pauseAfterLeave: function pauseAfterLeave(opts) {
        return new Promise(function (resolve) {
            var v = document.getElementById(opts.id);
            var p = document.getElementById('v-monitor-haven');
            var before = p ? p.style.display : null;
            var pausedBefore = v.paused;
            var seenEvents = [];
            var rec = function (e) { seenEvents.push(e.type + '@' + Math.round(performance.now() - t0)); };
            ['pause', 'playing', 'emptied', 'waiting', 'volumechange'].forEach(function (t) { v.addEventListener(t, rec); });
            var t0 = performance.now();
            try { v.pause(); } catch (e) { /* ignore */ }
            try { v.dispatchEvent(new Event('pause')); } catch (e) { /* ignore */ }
            var inlineRightAfterDispatch = p ? p.style.display : null;
            var shownAt = -1, panelText = '', panelInline = before, panelComputed = null;
            var trace = [];
            var iv = setInterval(function () {
                var dt = performance.now() - t0;
                if (p) {
                    panelInline = p.style.display;
                    panelComputed = getComputedStyle(p).display;
                    if (!trace.length || trace[trace.length - 1].d !== panelInline) trace.push({ t: Math.round(dt), d: panelInline });
                    if (panelInline !== 'none' && shownAt < 0) { shownAt = dt; panelText = p.textContent.replace(/\s+/g, ' ').trim().slice(0, 120); }
                }
                if (dt >= opts.durMs) {
                    clearInterval(iv);
                    var st = document.getElementById('auto-fullscreen-style');
                    resolve({
                        durMs: opts.durMs, before: before, pausedBefore: pausedBefore, pausedAfter: v.paused,
                        inlineRightAfterDispatch: inlineRightAfterDispatch, seenEvents: seenEvents, displayTrace: trace,
                        shownAt: shownAt < 0 ? null : +shownAt.toFixed(1),
                        panelInline: panelInline, panelComputed: panelComputed, panelText: panelText,
                        fsAttrAtEnd: v.getAttribute('data-pmv-fs'),
                        styleDisabledAtEnd: st ? st.disabled : null,
                        positionAtEnd: getComputedStyle(v).position,
                        rectAtEnd: (function () { var r = v.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
                        pathname: location.pathname, intervals: window.__probe.activeDelays()
                    });
                }
            }, 5);
        });
    },

    // 离开路由后模拟站点卸载播放器（移除 video 节点），观察面板是否重新出现
    removeAfterLeave: function removeAfterLeave(opts) {
        return new Promise(function (resolve) {
            var v = document.getElementById(opts.id);
            var p = document.getElementById('v-monitor-haven');
            var before = p ? p.style.display : null;
            var pausedBefore = v ? v.paused : null;
            var seenEvents = [];
            var t0 = performance.now();
            ['pause', 'emptied', 'abort', 'waiting', 'volumechange', 'loadstart', 'suspend'].forEach(function (t) {
                v.addEventListener(t, function (e) { seenEvents.push(e.type + '@' + Math.round(performance.now() - t0)); });
            });
            try { v.remove(); } catch (e) { /* ignore */ }
            var shownAt = -1, panelText = '', panelInline = before, panelComputed = null;
            var iv = setInterval(function () {
                var dt = performance.now() - t0;
                if (p) {
                    panelInline = p.style.display;
                    panelComputed = getComputedStyle(p).display;
                    if (panelInline !== 'none' && shownAt < 0) { shownAt = dt; panelText = p.textContent.replace(/\s+/g, ' ').trim().slice(0, 120); }
                }
                if (dt >= opts.durMs) {
                    clearInterval(iv);
                    resolve({
                        durMs: opts.durMs, before: before, pausedBefore: pausedBefore, shownAt: shownAt < 0 ? null : +shownAt.toFixed(1),
                        panelInline: panelInline, panelComputed: panelComputed, panelText: panelText, seenEvents: seenEvents,
                        videoConnected: v.isConnected, pathname: location.pathname, intervals: window.__probe.activeDelays()
                    });
                }
            }, 20);
        });
    },

    // 再次 pushState 进入 /playlists，等待引擎重启（1000ms 心跳 + 全屏标记重新应用）
    reenterAndWaitEngine: function reenterAndWaitEngine(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            history.pushState({}, '', opts.to);
            var iv = setInterval(function () {
                var v = document.getElementById(opts.id);
                var p = document.getElementById('v-monitor-haven');
                var delays = window.__probe.activeDelays();
                var dt = performance.now() - t0;
                var hb = delays.indexOf(1000) >= 0;
                var marked = !!(v && v.getAttribute('data-pmv-fs') === '1');
                if ((hb && marked) || dt > opts.timeoutMs) {
                    clearInterval(iv);
                    resolve({
                        ok: hb && marked, ms: +dt.toFixed(1), heartbeat: hb, marked: marked, intervals: delays,
                        pathname: location.pathname, panelDisplay: p ? getComputedStyle(p).display : null,
                        position: v ? getComputedStyle(v).position : null
                    });
                }
            }, 10);
        });
    },

    // 多 video 观察：标记落在哪个 video 上
    observeMultiMarks: function observeMultiMarks(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            var rec = { durMs: opts.durMs, mainMarked: 0, previewMarked: 0, neither: 0, both: 0, samples: 0, seq: [] };
            var iv = setInterval(function () {
                var m = document.getElementById(opts.mainId), pv = document.getElementById(opts.previewId);
                var mm = !!(m && m.getAttribute('data-pmv-fs') === '1');
                var pm = !!(pv && pv.getAttribute('data-pmv-fs') === '1');
                rec.samples++;
                if (mm && !pm) rec.mainMarked++; else if (!mm && pm) rec.previewMarked++; else if (!mm && !pm) rec.neither++; else rec.both++;
                var cur = mm ? 'main' : (pm ? 'preview' : 'none');
                if (!rec.seq.length || rec.seq[rec.seq.length - 1].v !== cur) rec.seq.push({ t: Math.round(performance.now() - t0), v: cur });
                if (performance.now() - t0 >= opts.durMs) { clearInterval(iv); resolve(rec); }
            }, opts.sampleMs);
        });
    },

    videoStates: function videoStates(opts) {
        return {
            viewport: { w: innerWidth, h: innerHeight },
            initialRects: window.__initialRects || null,
            videos: opts.ids.map(function (id) {
                var v = document.getElementById(id);
                if (!v) return { id: id, missing: true };
                var r = v.getBoundingClientRect(); var cs = getComputedStyle(v);
                return {
                    id: id, paused: v.paused, readyState: v.readyState, currentTime: +v.currentTime.toFixed(2),
                    muted: v.muted, volume: v.volume, fsAttr: v.getAttribute('data-pmv-fs'), className: v.className,
                    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
                    position: cs.position, display: cs.display
                };
            })
        };
    },

    // 等待第一次 'n' keydown（倒计时跳过）
    waitFirstKeyN: function waitFirstKeyN(opts) {
        return new Promise(function (resolve) {
            var t0 = performance.now();
            var iv = setInterval(function () {
                var ks = window.__probe.keyN;
                if (ks.length >= 1) {
                    clearInterval(iv);
                    resolve({
                        got: true, sinceEvalMs: +(performance.now() - t0).toFixed(1), tSincePageLoadMs: +ks[0].t.toFixed(1),
                        key: ks[0].key, keyCode: ks[0].keyCode, bubbles: ks[0].bubbles, target: ks[0].target,
                        count: ks.length, probeLoadedAt: +window.__probe.loadedAt.toFixed(1)
                    });
                } else if (performance.now() - t0 > opts.timeoutMs) {
                    clearInterval(iv);
                    resolve({ got: false, sinceEvalMs: +(performance.now() - t0).toFixed(1), count: 0, probeLoadedAt: +window.__probe.loadedAt.toFixed(1) });
                }
            }, 20);
        });
    },

    regressionSnapshot: function regressionSnapshot() {
        var v = document.getElementById('stuck-video');
        var p = document.getElementById('v-monitor-haven');
        var st = document.getElementById('auto-fullscreen-style');
        return {
            t: +performance.now().toFixed(1),
            innerHTMLWrites: window.__probe.innerHTMLWrites.slice(),
            styleCreateCount: window.__probe.styleCreateCount,
            styleCreateStack: window.__probe.styleCreateStack.slice(),
            innerTextOps: window.__probe.innerTextOps,
            keyN: window.__probe.keyN.slice(),
            keyNCount: window.__probe.keyN.length,
            fsMark: v ? v.getAttribute('data-pmv-fs') : null,
            styleDisabled: st ? st.disabled : null,
            styleCount: document.querySelectorAll('style#auto-fullscreen-style').length,
            panelCount: document.querySelectorAll('#v-monitor-haven').length,
            panelDisplay: p ? getComputedStyle(p).display : null,
            panelInlineDisplay: p ? p.style.display : null,
            panelText: p ? p.textContent.replace(/\s+/g, ' ').trim().slice(0, 140) : null,
            intervals: window.__probe.activeDelays(),
            pathname: location.pathname,
            errors: window.__probe.errors.slice()
        };
    },

    // v1.2.0：设置远端版本号，离开再进入 /playlists 触发 startEngine → checkForUpdate，读取更新提示行
    readUpdate: function readUpdate(opts) {
        return new Promise(function (resolve) {
            window.__fakeLatest = opts.latest || '';
            history.pushState({}, '', '/home');
            setTimeout(function () {
                history.pushState({}, '', '/playlists/bbbbbbbbbbbbbbbbbbbbbbbb');
                setTimeout(function () {
                    var p = document.getElementById('v-monitor-haven');
                    if (!p) { resolve({ panel: false }); return; }
                    var row = p.querySelector('[data-role="update"]');
                    var btn = p.querySelector('#btn-update');
                    var msg = p.querySelector('[data-role="updateMsg"]');
                    resolve({
                        panel: true,
                        rowDisplay: row ? getComputedStyle(row).display : null,
                        btnDisplay: btn ? getComputedStyle(btn).display : null,
                        btnText: btn ? btn.textContent : null,
                        msg: msg ? msg.textContent : null,
                        fakeLatest: window.__fakeLatest || '',
                        panelText: p.textContent.replace(/\s+/g, ' ').trim().slice(0, 220)
                    });
                }, opts.settleMs || 1200);
            }, 700);
        });
    },

    // v1.4.1：点击面板「⬇ 立即更新」按钮 → 应向后台发送 pmv_update_apply 并显示成功提示
    // v1.5.0：同时采样进度条（__fakeProgress 由 opts.progress 控制）
    clickUpdate: function clickUpdate(opts) {
        return new Promise(function (resolve) {
            var btn = document.getElementById('btn-update');
            if (!btn) { resolve({ btn: false }); return; }
            window.__fakeProgress = opts.progress || null;
            window.__progressCalls = 0; window.__fakeProgressBase = 0;
            window.__fakeReplyDelay = opts.replyDelayMs || 0;
            var samples = [];
            var iv = setInterval(function () {
                var p = document.getElementById('v-monitor-haven');
                var bar = p ? p.querySelector('[data-role="updateBarFill"]') : null;
                var prog = p ? p.querySelector('[data-role="updateProgress"]') : null;
                var msg = p ? p.querySelector('[data-role="updateMsg"]') : null;
                var rb = p ? p.querySelector('#btn-update-retry') : null;
                samples.push({
                    w: bar ? bar.style.width : '',
                    barDisplay: prog ? getComputedStyle(prog).display : '',
                    msg: msg ? msg.textContent : '',
                    retryDisplay: rb ? getComputedStyle(rb).display : '',
                    retryText: rb ? rb.textContent : ''
                });
            }, 100);
            btn.click();
            setTimeout(function () {
                clearInterval(iv);
                var p = document.getElementById('v-monitor-haven');
                var notify = p ? p.querySelector('[data-role="notify"]') : null;
                var bar = p ? p.querySelector('[data-role="updateBarFill"]') : null;
                var prog = p ? p.querySelector('[data-role="updateProgress"]') : null;
                var msg = p ? p.querySelector('[data-role="updateMsg"]') : null;
                var ub = p ? p.querySelector('#btn-update') : null;
                var rb = p ? p.querySelector('#btn-update-retry') : null;
                resolve({
                    btn: true,
                    sent: (window.__sentMessages || []).slice(),
                    notifyDisplay: notify ? getComputedStyle(notify).display : null,
                    notifyText: notify ? notify.textContent : '',
                    barWidth: bar ? bar.style.width : '',
                    barDisplay: prog ? getComputedStyle(prog).display : null,
                    msg: msg ? msg.textContent : '',
                    updateBtnDisplay: ub ? getComputedStyle(ub).display : null,
                    retryDisplay: rb ? getComputedStyle(rb).display : null,
                    retryText: rb ? rb.textContent : '',
                    retryCalls: window.__retryCalls || 0,
                    sentCount: (window.__sentMessages || []).length,
                    progressCalls: window.__progressCalls || 0,
                    samples: samples
                });
            }, opts.settleMs || 600);
        });
    },

    // v1.5.1：读取修补后当前面板的更新行（不点击）—— 用于在 V8 卡死态/重试后取快照
    // v1.6.0：补充检查按钮（display/disabled/text）与通知条是否为空，用于「与弹窗一致」的断言
    readPanelUpdate: function readPanelUpdate() {
        var p = document.getElementById('v-monitor-haven');
        if (!p) return { panel: false };
        var bar = p.querySelector('[data-role="updateBarFill"]');
        var prog = p.querySelector('[data-role="updateProgress"]');
        var msg = p.querySelector('[data-role="updateMsg"]');
        var rb = p.querySelector('#btn-update-retry');
        var ub = p.querySelector('#btn-update');
        var cb = p.querySelector('#btn-update-check');
        var nt = p.querySelector('[data-role="notify"]');
        return {
            panel: true,
            barWidth: bar ? bar.style.width : '',
            barDisplay: prog ? getComputedStyle(prog).display : '',
            msg: msg ? msg.textContent : '',
            retryDisplay: rb ? getComputedStyle(rb).display : '',
            retryText: rb ? rb.textContent : '',
            updateBtnDisplay: ub ? getComputedStyle(ub).display : '',
            updateBtnText: ub ? ub.textContent : '',
            checkBtnDisplay: cb ? getComputedStyle(cb).display : '',
            checkBtnDisabled: cb ? !!cb.disabled : null,
            checkBtnText: cb ? cb.textContent : '',
            notifyDisplay: nt ? getComputedStyle(nt).display : '',
            notifyText: nt ? nt.textContent : '',
            retryCalls: window.__retryCalls || 0,
            sent: (window.__sentMessages || []).slice(),
            progressCalls: window.__progressCalls || 0
        };
    },

    // v1.5.1：让面板进入「下载卡住」状态（写入 __fakeProgress 后点「⬇ 立即更新」）
    enterStall: function enterStall(opts) {
        return new Promise(function (resolve) {
            var p = document.getElementById('v-monitor-haven');
            var b = p ? p.querySelector('#btn-update') : null;
            if (!b) { resolve({ btn: false }); return; }
            window.__fakeProgress = opts.progress || [];
            window.__progressCalls = 0; window.__fakeProgressBase = 0;
            window.__fakeUpdateReply = { ok: true, started: true, version: '1.8.0', latest: '1.8.0' };
            window.__fakeReplyDelay = 60000; // 卡死场景：后台 ok 但迟迟不返回 → 进度停在 stall（不触发 crx 降级）
            b.click();
            setTimeout(function () {
                var p2 = document.getElementById('v-monitor-haven');
                var msg = p2 ? p2.querySelector('[data-role="updateMsg"]') : null;
                var rb = p2 ? p2.querySelector('#btn-update-retry') : null;
                var bar = p2 ? p2.querySelector('[data-role="updateBarFill"]') : null;
                resolve({ clicked: true, msg: msg ? msg.textContent : '', retryDisplay: rb ? getComputedStyle(rb).display : '', retryText: rb ? rb.textContent : '', barWidth: bar ? bar.style.width : '' });
            }, opts.settleMs || 1000);
        });
    },

    // v1.5.1：点击「🔄 重试」（#btn-update-retry）→ 应请求 /retry 并重新发送 pmv_update_apply + 重新轮询 /progress
    clickRetry: function clickRetry(opts) {
        return new Promise(function (resolve) {
            var btn = document.getElementById('btn-update-retry');
            if (!btn) { resolve({ btn: false }); return; }
            var beforeSent = (window.__sentMessages || []).length;
            var beforeRetry = window.__retryCalls || 0;
            var beforeProg = 0; // 口径：progressCalls 随后被清零，delta 即本次重试后的轮询次数
            if (opts && opts.progress) { window.__fakeProgress = opts.progress; }
            window.__progressCalls = 0; window.__fakeProgressBase = 0;
            window.__fakeReplyDelay = (opts && opts.replyDelayMs) || 0;
            if (opts && opts.reply) { window.__fakeUpdateReply = opts.reply; }
            btn.click();
            setTimeout(function () {
                var p = document.getElementById('v-monitor-haven');
                var bar = p ? p.querySelector('[data-role="updateBarFill"]') : null;
                var prog = p ? p.querySelector('[data-role="updateProgress"]') : null;
                var msg = p ? p.querySelector('[data-role="updateMsg"]') : null;
                var rb = p ? p.querySelector('#btn-update-retry') : null;
                var ub = p ? p.querySelector('#btn-update') : null;
                resolve({
                    btn: true,
                    msg: msg ? msg.textContent : '',
                    barWidth: bar ? bar.style.width : '',
                    barDisplay: prog ? getComputedStyle(prog).display : '',
                    retryDisplay: rb ? getComputedStyle(rb).display : '',
                    updateBtnDisplay: ub ? getComputedStyle(ub).display : '',
                    retryCalls: window.__retryCalls || 0,
                    retryDelta: (window.__retryCalls || 0) - beforeRetry,
                    sent: (window.__sentMessages || []).slice(),
                    sentDelta: (window.__sentMessages || []).length - beforeSent,
                    progressCalls: window.__progressCalls || 0,
                    progressDelta: (window.__progressCalls || 0) - beforeProg
                });
            }, (opts && opts.settleMs) || 900);
        });
    },

    // v1.4.1：点击面板「🔄 检查更新」按钮 → 设置远端版本号并读取面板更新行（检查后应显示新版本提示 + 立即更新按钮）
    // v1.6.0：补充检查按钮 display/disabled 与通知条是否为空（「与弹窗一致」断言用）
    clickCheck: function clickCheck(opts) {
        return new Promise(function (resolve) {
            var btn = document.querySelector('#btn-update-check');
            if (!btn) { resolve({ btn: false }); return; }
            window.__fakeLatest = opts.latest || '';
            var beforeNotify = null;
            var pn = document.querySelector('#v-monitor-haven [data-role="notify"]');
            beforeNotify = pn ? getComputedStyle(pn).display : null;
            btn.click();
            setTimeout(function () {
                var p = document.getElementById('v-monitor-haven');
                var row = p ? p.querySelector('[data-role="update"]') : null;
                var msg = p ? p.querySelector('[data-role="updateMsg"]') : null;
                var ub = p ? p.querySelector('#btn-update') : null;
                var cb = p ? p.querySelector('#btn-update-check') : null;
                var nt = p ? p.querySelector('[data-role="notify"]') : null;
                resolve({
                    btn: true,
                    rowDisplay: row ? getComputedStyle(row).display : null,
                    msg: msg ? msg.textContent : null,
                    updateBtnDisplay: ub ? getComputedStyle(ub).display : null,
                    updateBtnText: ub ? ub.textContent : null,
                    checkBtnText: cb ? cb.textContent : null,
                    checkBtnDisplay: cb ? getComputedStyle(cb).display : null,
                    checkBtnDisabled: cb ? !!cb.disabled : null,
                    notifyDisplay: nt ? getComputedStyle(nt).display : null,
                    notifyText: nt ? nt.textContent : '',
                    notifyBefore: beforeNotify
                });
            }, opts.settleMs || 900);
        });
    },

    escExit: function escExit() {
        var v = document.getElementById('stuck-video');
        var p = document.getElementById('v-monitor-haven');
        var st = document.getElementById('auto-fullscreen-style');
        var before = {
            fsMark: v ? v.getAttribute('data-pmv-fs') : null, styleDisabled: st ? st.disabled : null,
            panelDisplay: p ? getComputedStyle(p).display : null, position: v ? getComputedStyle(v).position : null
        };
        var target = document.activeElement || document.body;
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
        return {
            dispatchedOn: target === document.body ? 'body' : target.tagName,
            before: before,
            after: {
                fsMark: v ? v.getAttribute('data-pmv-fs') : null, styleDisabled: st ? st.disabled : null,
                panelDisplay: p ? getComputedStyle(p).display : null, panelInlineDisplay: p ? p.style.display : null,
                position: v ? getComputedStyle(v).position : null,
                panelText: p ? p.textContent.replace(/\s+/g, ' ').trim().slice(0, 140) : null
            }
        };
    }
};

function callPage(fn, arg) {
    return '(' + fn.toString() + ')(' + JSON.stringify(arg === undefined ? {} : arg) + ')';
}

// ---------------------------------------------------------------------------
// 桩页 HTML / scenario.js
// ---------------------------------------------------------------------------
function pageHtml(kind, seedOn) {
    let stage = '';
    let scenarioTag = '';
    if (kind === 'multi') {
        stage = '<video id="preview-video" class="preview" muted playsinline></video>' +
            '<video id="main-video" class="main" playsinline></video>';
        scenarioTag = '<script src="/scenario.js?kind=multi"></script>';
    } else if (kind === 'stuck') {
        stage = '<video id="stuck-video" class="main" playsinline></video>';
    }
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PMV Haven harness</title>' +
        '<style>' +
        'html,body{margin:0;padding:0;background:#0b0b0b;color:#ddd;font:14px/1.4 -apple-system,sans-serif}' +
        '#stage{position:relative;padding:8px}' +
        'video{background:#000;display:block}' +
        '#preview-video{width:160px;height:90px}' +
        '#main-video{width:640px;height:360px}' +
        '#stuck-video{width:640px;height:360px}' +
        '</style></head><body>' +
        '<div id="app"><div id="stage">' + stage + '</div></div>' +
        '<script src="/probe.js"></script>' +
        // v1.2.0 默认全关：验证用例复用旧行为（全屏/跳过/倒计时），在 content.js 之前把
        // 设置预置为「已开启 + 本次会话已初始化」，等价于用户在本次会话内点了「一键开启」。
        (seedOn === false ? '' :
        '<script>' +
        'try {' +
        '  var __s = window.__seedStore = {"auto_jump":true,"auto_sound":true,"auto_nopause":true,"auto_shuffle":true,"auto_loop":true,"auto_fullscreen":true};' +
        '  Object.keys(__s).forEach(function (k) { window.__storage[k] = __s[k]; });' +
        '  window.__sessionStore["pmv_boot_session_v1"] = Date.now();' +
        '} catch (e) {}' +
        '</script>') +
        scenarioTag +
        '<script src="/content.js"></script>' +
        '</body></html>';
}

function scenarioJs(kind) {
    if (kind !== 'multi') return '/* noop */';
    return [
        '(function () {',
        '  var cv = document.createElement("canvas"); cv.width = 320; cv.height = 180; cv.style.display = "none";',
        '  document.body.appendChild(cv);',
        '  var ctx = cv.getContext("2d"), n = 0;',
        '  setInterval(function () { ctx.fillStyle = (n++ % 2) ? "#204060" : "#604020"; ctx.fillRect(0, 0, 320, 180); }, 100);',
        '  var v = document.getElementById("main-video");',
        '  var pv = document.getElementById("preview-video");',
        '  var mr = v.getBoundingClientRect(), pr = pv.getBoundingClientRect();',
        '  window.__initialRects = { main: { w: Math.round(mr.width), h: Math.round(mr.height) }, preview: { w: Math.round(pr.width), h: Math.round(pr.height) } };',
        '  v.srcObject = cv.captureStream(15);',
        '  var p = v.play();',
        '  if (p && p.catch) p.catch(function (e) { window.__playError = String(e); });',
        '})();'
    ].join('\n');
}

// ---------------------------------------------------------------------------
// 极简 CDP 客户端（Node 22 内置 WebSocket / fetch）
// ---------------------------------------------------------------------------
class CDP {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.id = 0;
        this.pending = new Map();
        this.pageExceptions = [];
        this.consoleErrors = [];
        this.ws = null;
    }
    connect() {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl);
            this.ws = ws;
            ws.addEventListener('open', () => resolve(this));
            ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败: ' + this.wsUrl)));
            ws.addEventListener('close', () => {
                for (const [, p] of this.pending) p.reject(new Error('CDP WebSocket closed'));
                this.pending.clear();
            });
            ws.addEventListener('message', (ev) => {
                let msg;
                try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (e) { return; }
                if (msg.id && this.pending.has(msg.id)) {
                    const p = this.pending.get(msg.id);
                    this.pending.delete(msg.id);
                    if (msg.error) p.reject(new Error(msg.error.message + (msg.error.data ? ' — ' + msg.error.data : '')));
                    else p.resolve(msg.result);
                    return;
                }
                if (msg.method === 'Runtime.exceptionThrown') {
                    const d = msg.params && msg.params.exceptionDetails;
                    const desc = d && ((d.exception && (d.exception.description || d.exception.value)) || d.text);
                    this.pageExceptions.push({ t: Date.now(), desc: String(desc).slice(0, 300) });
                }
                if (msg.method === 'Runtime.consoleAPICalled' && msg.params && msg.params.type === 'error') {
                    const txt = (msg.params.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(' ');
                    this.consoleErrors.push({ t: Date.now(), text: txt.slice(0, 300) });
                }
            });
        });
    }
    send(method, params, timeoutMs) {
        const id = ++this.id;
        return new Promise((resolve, reject) => {
            let timer = null;
            const done = (fn) => (v) => { if (timer) clearTimeout(timer); fn(v); };
            this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
            timer = setTimeout(() => {
                if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时: ' + method)); }
            }, timeoutMs || 60000);
            try {
                this.ws.send(JSON.stringify({ id, method, params: params || {} }));
            } catch (e) {
                this.pending.delete(id);
                clearTimeout(timer);
                reject(e);
            }
        });
    }
    async evaluate(expression, timeoutMs) {
        const r = await this.send('Runtime.evaluate', {
            expression, awaitPromise: true, returnByValue: true, userGesture: true
        }, timeoutMs || 60000);
        if (r && r.exceptionDetails) {
            const d = r.exceptionDetails;
            const desc = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'unknown';
            throw new Error('页面脚本异常: ' + String(desc).split('\n').slice(0, 4).join(' | '));
        }
        return r && r.result ? r.result.value : undefined;
    }
    close() {
        try { this.ws && this.ws.close(); } catch (e) { /* ignore */ }
    }
}

// ---------------------------------------------------------------------------
// 结果收集 / 报告
// ---------------------------------------------------------------------------
const results = [];
function addResult(id, title, ok, detail, raw) {
    results.push({ id, title, status: ok ? 'PASS' : 'FAIL', detail: detail || '', raw: raw === undefined ? null : raw });
    const tag = ok ? 'PASS' : 'FAIL';
    console.log('[' + tag + '] ' + id + ' ' + title);
    if (detail) console.log('        → ' + detail);
}

const fmtJson = (v) => {
    try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
};

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
    const contentFile = path.join(TARGET, 'content.js');
    const manifestFile = path.join(TARGET, 'manifest.json');
    if (!fs.existsSync(contentFile)) throw new Error('找不到插件 content.js: ' + contentFile);
    if (!fs.existsSync(CHROME)) throw new Error('找不到 Chrome: ' + CHROME);
    const contentBuf = fs.readFileSync(contentFile);
    const contentSha = crypto.createHash('sha256').update(contentBuf).digest('hex');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const probeJs = fs.readFileSync(path.join(HARNESS_DIR, 'probe.js'), 'utf8');
    const chromeVersion = (spawnSync(CHROME, ['--version'], { encoding: 'utf8' }).stdout || '').trim();

    // ---- HTTP 桩服务 ----
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname === '/probe.js') {
            res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
            res.end(probeJs);
            return;
        }
        if (u.pathname === '/scenario.js') {
            res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
            res.end(scenarioJs(u.searchParams.get('kind') || ''));
            return;
        }
        if (u.pathname === '/content.js') {
            res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
            res.end(contentBuf);
            return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(pageHtml(u.searchParams.get('kind') || 'spa', u.searchParams.get('seed') !== '0'));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    __server = server;
    const port = server.address().port;
    const base = 'http://127.0.0.1:' + port;

    // ---- 启动 headless Chrome ----
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmv-harness-profile-'));
    __profileDir = profileDir;
    const chromeArgs = [
        '--headless=new',
        '--remote-debugging-port=0',
        '--remote-allow-origins=*',
        '--no-sandbox',              // 宿主沙箱内 Chrome 自身沙箱无法初始化（sandbox initialization failed），仅测试环境使用
        '--disable-dev-shm-usage',
        '--user-data-dir=' + profileDir,
        '--no-first-run', '--no-default-browser-check',
        '--disable-gpu', '--mute-audio',
        '--autoplay-policy=no-user-gesture-required',
        '--window-size=1280,800',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-features=Translate',
        'about:blank'
    ];
    const child = spawn(CHROME, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
    __child = child;
    let chromeErr = '';
    child.stderr.on('data', (d) => { chromeErr += String(d); });
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    {
        const t0 = Date.now();
        while (!fs.existsSync(portFile)) {
            if (child.exitCode !== null) throw new Error('Chrome 提前退出: ' + chromeErr.slice(-400));
            if (Date.now() - t0 > 20000) throw new Error('Chrome 启动超时（DevToolsActivePort 未出现）: ' + chromeErr.slice(-400));
            await sleep(50);
        }
    }
    let devLines = [];
    for (let i = 0; i < 60; i++) {
        devLines = fs.readFileSync(portFile, 'utf8').trim().split('\n');
        if (devLines.length >= 2) break;
        await sleep(20);
    }
    const devPort = Number(devLines[0]);
    let pageTarget = null;
    for (let i = 0; i < 60 && !pageTarget; i++) {
        try {
            const list = await (await fetch('http://127.0.0.1:' + devPort + '/json/list')).json();
            pageTarget = list.find((t) => t.type === 'page');
        } catch (e) { /* retry */ }
        if (!pageTarget) await sleep(100);
    }
    if (!pageTarget) throw new Error('未找到可用的 page target');

    const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    async function navigate(url) {
        await cdp.send('Page.navigate', { url });
        const t0 = Date.now();
        while (Date.now() - t0 < 15000) {
            try {
                const st = await cdp.evaluate('({ ready: document.readyState, href: location.href, probe: !!(window.__probe && window.__probe.pageToken) })', 5000);
                if (st && st.ready === 'complete' && st.href === url && st.probe) return st;
            } catch (e) { /* 导航中执行上下文被销毁，重试 */ }
            await sleep(40);
        }
        throw new Error('页面加载超时: ' + url);
    }

    const env = {
        chrome: chromeVersion,
        node: process.version,
        target: TARGET,
        pluginVersion: manifest.version,
        contentSha256: contentSha,
        base,
        startedAt: new Date().toISOString()
    };
    console.log('环境: ' + chromeVersion + ' | ' + env.target + ' | content.js sha256:' + contentSha.slice(0, 16) + '…');

    // =====================================================================
    // 场景 A：SPA 路由 + 全屏抗重写 + 属性守护 + 离开路由
    // =====================================================================
    await navigate(base + '/home?kind=spa');
    const tokenBefore = await cdp.evaluate('window.__probe.pageToken');

    // ---- S1a：初始 /home，3s 内不得出现面板 ----
    {
        const r = await cdp.evaluate(callPage(P.observePanel, { durMs: 3000 }));
        const engineTimers = r.intervals.filter((d) => d === 500 || d === 1000);
        addResult('S1a', 'SPA 首次进入：初始 /home（非 /playlists）加载后 3s 内不出现面板 #v-monitor-haven',
            r.seen === false && r.lastExists === false,
            'pathname=' + r.pathname + '；观测 ' + r.elapsed + 'ms / ' + r.samples + ' 次采样：面板可见=' + r.seen + '，面板存在=' + r.lastExists +
            '；活跃 interval(全量)=[' + r.intervals.join(',') + ']，其中引擎类(500/1000)=[' + engineTimers.join(',') + ']（仅 500ms 路由轮询，无 1000ms 心跳）',
            r);
    }

    // ---- S1b：pushState 到 /playlists/<id>，3s 内面板必须出现且可见 ----
    let s1bRaw = null;
    {
        const r = await cdp.evaluate(callPage(P.pushAndWaitPanel, { to: '/playlists/692f936e95322c2d4d26892f', timeoutMs: 3000 }));
        s1bRaw = r;
        const hasHeartbeat = r.intervals.indexOf(1000) >= 0;
        addResult('S1b', 'SPA 首次进入：history.pushState → /playlists/692f936e95322c2d4d26892f（不刷新）后面板自动出现且可见',
            r.appeared === true && r.ms <= 3000 && r.display !== 'none',
            r.appeared
                ? 'pushState 后 ' + r.ms + 'ms 面板可见（display=' + r.display + '；首次创建于 ' + r.createdMs + 'ms）；pathname=' + r.pathname +
                  '；面板尺寸 ' + r.panelRect.w + '×' + r.panelRect.h + '；标题="' + r.title + '"；活跃 interval=[' + r.intervals.join(',') + ']，心跳 1000ms 已启动=' + hasHeartbeat
                : 'pushState 后 ' + r.ms + 'ms 内面板未出现/不可见（exists=' + r.exists + '，display=' + r.display + '）',
            r);
    }

    // ---- S1c：确认是客户端路由（无页面刷新） ----
    {
        const after = await cdp.evaluate('({ token: window.__probe.pageToken, navEntries: performance.getEntriesByType("navigation").length, pathname: location.pathname, href: location.href })');
        addResult('S1c', 'SPA 路由切换为客户端跳转（无整页刷新）',
            after.token === tokenBefore && after.navEntries === 1 && after.pathname === '/playlists/692f936e95322c2d4d26892f',
            'pageToken 不变=' + (after.token === tokenBefore) + '；performance navigation 条目数=' + after.navEntries + '；pathname=' + after.pathname,
            { tokenBefore, after });
    }

    // ---- 加入主播放器（真正在播放）----
    const addVideo = await cdp.evaluate(callPage(P.addPlayingVideo, { id: 'main-video', w: 640, h: 360, timeoutMs: 6000 }));
    console.log('        [setup] addPlayingVideo: ' + JSON.stringify(addVideo));

    // ---- S3a：data-pmv-fs="1" 出现 + CSS 属性选择器生效 ----
    let fsMark = null;
    {
        fsMark = await cdp.evaluate(callPage(P.waitFsMark, { id: 'main-video', timeoutMs: 8000 }));
        const coversViewport = fsMark.marked && fsMark.rect.w >= fsMark.viewport.w - 1 && fsMark.rect.h >= fsMark.viewport.h - 1 && fsMark.rect.x === 0 && fsMark.rect.y === 0;
        addResult('S3a', '全屏标记 data-pmv-fs="1" 出现，且 CSS 以属性选择器生效（position:fixed 覆盖视口）',
            fsMark.marked === true && fsMark.position === 'fixed' && coversViewport && fsMark.styleExists === true && fsMark.styleDisabled === false &&
            /video\[data-pmv-fs="1"\]/.test(fsMark.styleText || ''),
            fsMark.marked
                ? 'video[data-pmv-fs]="1"；computed position=' + fsMark.position + '；rect=' + fsMark.rect.w + '×' + fsMark.rect.h + ' @(' + fsMark.rect.x + ',' + fsMark.rect.y + ')；viewport=' + fsMark.viewport.w + '×' + fsMark.viewport.h +
                  '；style#auto-fullscreen-style 存在=' + fsMark.styleExists + '，disabled=' + fsMark.styleDisabled + '；CSS 前缀="' + fsMark.styleText + '…"；video paused=' + fsMark.paused + ' readyState=' + fsMark.readyState + ' currentTime=' + fsMark.currentTime
                : '等待 ' + fsMark.ms + 'ms 未出现 data-pmv-fs="1"（attr=' + fsMark.attr + '，styleExists=' + fsMark.styleExists + '，panelDisplay=' + fsMark.panelDisplay + '）',
            fsMark);
    }

    // ---- S3b：每 300ms 重写 className，持续 6s，100ms 采样 ----
    {
        const r = await cdp.evaluate(callPage(P.flickerTest, { id: 'main-video', rewriteMs: 300, totalMs: 6000, sampleMs: 100 }));
        addResult('S3b', '全屏抗重写：每 300ms 重写 video.className 持续 6s，每 100ms 采样是否仍为 fixed 全屏',
            r.flickers === 0 && r.notFixed === 0 && r.allAttr1 && r.rewrites >= 18 && r.samples >= 55,
            '采样 ' + r.samples + ' 次 / className 重写 ' + r.rewrites + ' 次：position≠fixed 的采样=' + r.notFixed + '，非全屏采样（闪烁次数）=' + r.flickers +
            '，data-pmv-fs 缺失采样=' + r.attrMissing + '；position 取值集合=[' + r.uniquePositions.join(',') + ']；覆盖尺寸 min=' + r.minW + '×' + r.minH + ' max=' + r.maxW + '×' + r.maxH +
            '（viewport ' + r.viewport.w + '×' + r.viewport.h + '）；结束时 className="' + r.finalClass + '"，style.disabled=' + r.styleDisabled,
            r);
    }

    // ---- S4：属性守护 ----
    {
        const r = await cdp.evaluate(callPage(P.attrGuardTrials, { id: 'main-video', trials: 5 }));
        addResult('S4', '属性守护：手动 removeAttribute("data-pmv-fs") 后 100ms 内补回为 "1"',
            r.allRestored === true && r.maxMs < 100 && r.finalAttr === '1',
            '5 次试验补回耗时(ms)=[' + r.trials.map((t) => t.ms).join(', ') + ']，最大 ' + r.maxMs + 'ms；全部补回=' + r.allRestored + '；最终 attr=' + r.finalAttr + '，position=' + r.finalPosition,
            r);
    }

    // ---- S8：同一 /playlists 前缀内切换路由（/playlists/<a> → /playlists/<b>），验证 resetForRouteChange（unbindVideo + 重新绑定）不破坏全屏/心跳 ----
    {
        const r = await cdp.evaluate(callPage(P.samePrefixRouteChange, { to: '/playlists/bbbbbbbbbbbbbbbbbbbbbbbb', id: 'main-video', durMs: 1200 }));
        addResult('S8', '同一 /playlists 前缀内切换路由（resetForRouteChange → unbindVideo + 重新绑定）：全屏标记/心跳/样式保持稳定',
            r.samples > 0 && r.markedSamples === r.samples && r.fixedSamples === r.samples && r.styleOnSamples === r.samples && r.panelShownSamples === 0 && r.hbSamples === r.samples &&
            r.pathname === '/playlists/bbbbbbbbbbbbbbbbbbbbbbbb' && r.errors.length === 0,
            'pushState 后 ' + r.durMs + 'ms / ' + r.samples + ' 次采样：data-pmv-fs="1" 保持=' + r.markedSamples + '/' + r.samples + '；position:fixed 保持=' + r.fixedSamples + '/' + r.samples +
            '；style.disabled=false 保持=' + r.styleOnSamples + '/' + r.samples + '；1000ms 心跳保持=' + r.hbSamples + '/' + r.samples + '；面板可见采样=' + r.panelShownSamples +
            '；pathname=' + r.pathname + '；video paused=' + r.paused + ' currentTime=' + r.currentTime + '；活跃 interval=[' + r.intervals.join(',') + ']；页面错误=' + r.errors.length,
            r);
    }

    // ---- S2a：离开路由 ----
    let leaveMs = null;
    {
        const r = await cdp.evaluate(callPage(P.leaveRoute, { to: '/home', id: 'main-video', timeoutMs: 3000 }));
        leaveMs = r.ms;
        addResult('S2a', '离开路由：pushState 回 /home → 面板隐藏（display:none）+ 全屏标记移除 + style.disabled=true',
            r.ok === true && r.ms <= 1500 && r.pathname === '/home',
            'pushState 后 ' + r.ms + 'ms 完成清理：panel.style.display=' + r.panelInlineDisplay + '（computed=' + r.panelComputedDisplay + '）；data-pmv-fs 已移除=' + r.markGone +
            '；style.disabled=' + r.styleDisabled + '；video position=' + r.position + '；活跃 interval=[' + r.intervals.join(',') + ']',
            r);
    }

    // ---- S2b：离开后引擎确实停止（心跳清除、守护断开）----
    {
        const r = await cdp.evaluate(callPage(P.afterLeaveStability, { id: 'main-video', durMs: 1500, rewriteMs: 150 }));
        const engineTimers = r.intervals.filter((d) => d === 500 || d === 1000);
        addResult('S2b', '离开路由后引擎停止：1000ms 心跳已清除、class 重写不再回写标记、面板保持隐藏',
            r.markReadded === false && r.panelShown === false && r.position === 'static' && r.nonStaticPositionSeen === null &&
            engineTimers.length === 1 && engineTimers[0] === 500,
            '离开后继续重写 className ' + r.rewrites + ' 次 / ' + r.elapsed + 'ms：标记被回写=' + r.markReadded + '；面板再次可见=' + r.panelShown +
            '；position=' + r.position + '（期间非 static 观测=' + r.nonStaticPositionSeen + '）；style.disabled=' + r.styleDisabled + '；活跃 interval=[' + r.intervals.join(',') + ']，引擎类=[' + engineTimers.join(',') + ']（仅剩 500ms 路由轮询）',
            r);
    }

    // ---- S2c：离开路由后，旧 video 的媒体事件（站点暂停/卸载播放器）是否会让面板在 /home 重新出现 ----
    {
        const r = await cdp.evaluate(callPage(P.pauseAfterLeave, { id: 'main-video', durMs: 600 }));
        const clean = r.shownAt === null && r.panelInline === 'none' && r.fsAttrAtEnd === null && r.styleDisabledAtEnd === true && r.positionAtEnd === 'static' && r.pausedAfter === true;
        addResult('S2c', '离开路由后，旧 video 的媒体事件（pause）不应使面板复显 / 重新全屏 / 恢复 style（/home 上应保持静止）',
            clean,
            'video paused 前=' + r.pausedBefore + ' 后=' + r.pausedAfter + '；video 收到的媒体事件=[' + r.seenEvents.join(',') + ']；' +
            '派发后 ' + r.durMs + 'ms：面板 display=' + r.panelInline + '（computed=' + r.panelComputed + '，期间显示轨迹=' + JSON.stringify(r.displayTrace) + '）；' +
            'data-pmv-fs=' + r.fsAttrAtEnd + '；style.disabled=' + r.styleDisabledAtEnd + '；video position=' + r.positionAtEnd + '（rect ' + r.rectAtEnd.w + '×' + r.rectAtEnd.h + '）；活跃 interval=[' + r.intervals.join(',') + ']' +
            (clean ? '' : '；→ 离开路由后旧 video 的 pause 事件经 onVideoEvent → evaluateVideo → requestMaintenance(0) → autoMaintenance，在 ' + r.pathname + ' 上重新挂上 data-pmv-fs 并恢复 style（重新全屏 + 自动续播），面板被 refreshUI 隐藏'),
            r);
    }

    // ---- S7：再次进入 /playlists 路由：引擎重启（1000ms 心跳恢复 + 全屏标记重新应用）----
    {
        const r = await cdp.evaluate(callPage(P.reenterAndWaitEngine, { to: '/playlists/aaaaaaaaaaaaaaaaaaaaaaaa', id: 'main-video', timeoutMs: 2000 }));
        addResult('S7a', '再次进入 /playlists 路由：引擎重启（1000ms 心跳恢复 + 全屏标记重新应用）',
            r.ok === true && r.ms <= 1500 && r.pathname === '/playlists/aaaaaaaaaaaaaaaaaaaaaaaa',
            'pushState 后 ' + r.ms + 'ms：心跳 1000ms 已恢复=' + r.heartbeat + '；data-pmv-fs="1" 重新应用=' + r.marked + '；video position=' + r.position +
            '；面板 display=' + r.panelDisplay + '；活跃 interval=[' + r.intervals.join(',') + ']；pathname=' + r.pathname,
            r);
    }

    // ---- S7b：再次离开仍能正确清理 ----
    {
        const r = await cdp.evaluate(callPage(P.leaveRoute, { to: '/home', id: 'main-video', timeoutMs: 2000 }));
        const engineTimers = r.intervals.filter((d) => d === 500 || d === 1000);
        addResult('S7b', '再次离开 /playlists → /home：清理仍生效（面板隐藏、标记移除、style disabled、心跳清除）',
            r.ok === true && r.ms <= 1500 && engineTimers.length === 1 && engineTimers[0] === 500,
            'pushState 后 ' + r.ms + 'ms：panel.style.display=' + r.panelInlineDisplay + '；标记移除=' + r.markGone + '；style.disabled=' + r.styleDisabled +
            '；position=' + r.position + '；活跃 interval=[' + r.intervals.join(',') + ']，引擎类=[' + engineTimers.join(',') + ']',
            r);
    }

    // ---- S2d：离开路由后，站点卸载播放器（移除 video 节点，SPA 路由切换时常见）是否会让面板在 /home 重新出现 ----
    {
        const r = await cdp.evaluate(callPage(P.removeAfterLeave, { id: 'main-video', durMs: 700 }));
        addResult('S2d', '离开路由后站点卸载播放器（移除 video 节点）不应使面板在 /home 重新出现',
            r.shownAt === null && r.panelInline === 'none',
            r.shownAt === null
                ? '移除前 display=' + r.before + '（video paused=' + r.pausedBefore + '）；移除后 ' + r.durMs + 'ms 内面板保持 display=' + r.panelInline + '（computed=' + r.panelComputed + '）；video 收到的媒体事件=[' + r.seenEvents.join(',') + ']；活跃 interval=[' + r.intervals.join(',') + ']'
                : '移除前 display=' + r.before + '（video paused=' + r.pausedBefore + '）；移除后 ' + r.shownAt + 'ms 面板在 ' + r.pathname + ' 重新出现（style.display=' + r.panelInline + '，computed=' + r.panelComputed + '），面板文本="' + r.panelText + '"；video 收到的媒体事件=[' + r.seenEvents.join(',') + ']；活跃 interval=[' + r.intervals.join(',') + ']（引擎定时器未恢复，但面板被残留的 video 事件监听器经 onVideoEvent→evaluateVideo→refreshUI 重新显示）',
            r);
    }

    // =====================================================================
    // 场景 B：多 video 选择
    // =====================================================================
    await navigate(base + '/playlists/692f936e95322c2d4d26892f?kind=multi');
    {
        const playing = await cdp.evaluate(callPage(P.waitPlaying, { id: 'main-video', timeoutMs: 6000 }));
        const st0 = await cdp.evaluate(callPage(P.videoStates, { ids: ['main-video', 'preview-video'] }));
        const fs = await cdp.evaluate(callPage(P.waitFsMark, { id: 'main-video', timeoutMs: 8000 }));
        const marks = await cdp.evaluate(callPage(P.observeMultiMarks, { mainId: 'main-video', previewId: 'preview-video', durMs: 3200, sampleMs: 100 }));
        const st1 = await cdp.evaluate(callPage(P.videoStates, { ids: ['main-video', 'preview-video'] }));
        const main = st1.videos[0], prev = st1.videos[1];

        const init = st0.initialRects || {};
        const initStr = (init.main && init.preview) ? ('初始布局 主=' + init.main.w + '×' + init.main.h + ' 预览=' + init.preview.w + '×' + init.preview.h + '；') : '';
        addResult('S5a', '多 video 选择：小尺寸 paused 预览 + 大尺寸 playing 主播放器 → 全屏标记落在正在播放的大 video 上',
            playing.ok === true && fs.marked === true && marks.samples > 0 && marks.mainMarked === marks.samples && marks.both === 0 && main.fsAttr === '1',
            initStr + '主 video：paused=' + (main ? main.paused : null) + ' readyState=' + (main ? main.readyState : null) + ' currentTime=' + (main ? main.currentTime : null) +
            ' fsAttr=' + (main ? main.fsAttr : null) + ' position=' + (main ? main.position : null) + ' 全屏 rect=' + (main && main.rect ? main.rect.w + '×' + main.rect.h : 'n/a') +
            '；data-pmv-fs="1" 出现耗时 ' + fs.ms + 'ms；跨 >2.5s refreshActiveVideo 周期观察 ' + marks.durMs + 'ms / ' + marks.samples + ' 次采样：主 video 被标记=' + marks.mainMarked +
            '，预览被标记=' + marks.previewMarked + '，都未标记=' + marks.neither + '，同时标记=' + marks.both + '；标记序列=' + JSON.stringify(marks.seq),
            { playing, st0, fs, marks, st1 });

        addResult('S5b', '多 video 选择：小尺寸 paused 预览 video 全程未被标记',
            prev && prev.fsAttr === null && prev.paused === true && prev.readyState === 0 && marks.previewMarked === 0 && prev.position !== 'fixed',
            '预览 video：paused=' + (prev ? prev.paused : null) + ' readyState=' + (prev ? prev.readyState : null) + ' 尺寸=' + (prev && prev.rect ? prev.rect.w + '×' + prev.rect.h : 'n/a') +
            ' fsAttr=' + (prev ? prev.fsAttr : null) + ' position=' + (prev ? prev.position : null) + '；被标记采样数=' + marks.previewMarked + '/' + marks.samples,
            { preview: prev, marks });
    }

    // =====================================================================
    // 场景 C：回归（innerHTML / style / innerText / 倒计时 keydown n / Esc）
    // =====================================================================
    await navigate(base + '/playlists/692f936e95322c2d4d26892f?kind=stuck');
    {
        const kn = await cdp.evaluate(callPage(P.waitFirstKeyN, { timeoutMs: 20000 }), 30000);
        await sleep(2500);
        const snap1 = await cdp.evaluate(callPage(P.regressionSnapshot, {}));
        const esc = await cdp.evaluate(callPage(P.escExit, {}));
        await sleep(1200);
        const snap2 = await cdp.evaluate(callPage(P.regressionSnapshot, {}));

        addResult('S6a', '回归：面板 innerHTML 只写 ≤1 次（仅 createPanel 初始化）',
            snap1.innerHTMLWrites.length <= 1 && (!snap1.innerHTMLWrites.length || snap1.innerHTMLWrites[0].id === 'v-monitor-haven') && snap2.innerHTMLWrites.length === snap1.innerHTMLWrites.length,
            '全程 innerHTML 写入 ' + snap1.innerHTMLWrites.length + ' 次（Esc 后 ' + snap2.innerHTMLWrites.length + ' 次）：' +
            JSON.stringify(snap1.innerHTMLWrites) + '；#v-monitor-haven 节点数=' + snap1.panelCount,
            { snap1: snap1.innerHTMLWrites, snap2: snap2.innerHTMLWrites });

        addResult('S6b', '回归：虚拟全屏 <style> 只创建 1 次（含 15s 倒计时期间多次维护）',
            snap1.styleCreateCount === 1 && snap2.styleCreateCount === 1 && snap1.styleCount === 1,
            'document.createElement("style") 次数=' + snap1.styleCreateCount + '（Esc 后 ' + snap2.styleCreateCount + '）；页面中 style#auto-fullscreen-style 节点数=' + snap1.styleCount,
            { styleCreateCount: snap1.styleCreateCount, stack: snap1.styleCreateStack });

        addResult('S6c', '回归：innerText 访问次数为 0（全部改用 textContent）',
            snap1.innerTextOps === 0 && snap2.innerTextOps === 0,
            'innerText getter/setter 调用次数=' + snap1.innerTextOps + '（Esc 后 ' + snap2.innerTextOps + '）',
            { innerTextOps: snap1.innerTextOps });

        addResult('S6d', '回归：倒计时 15s 结束派发 keydown n 恰好 1 次（单周期内无重复）',
            kn.got === true && kn.count === 1 && snap1.keyNCount === 1 && kn.key === 'n' && kn.bubbles === true &&
            kn.tSincePageLoadMs >= 14000 && kn.tSincePageLoadMs <= 18000,
            kn.got
                ? '首次 n：页面加载后 ' + kn.tSincePageLoadMs + 'ms（probe 加载于 ' + kn.probeLoadedAt + 'ms，差值≈' + (kn.tSincePageLoadMs - kn.probeLoadedAt).toFixed(0) + 'ms，预期≈15000ms 倒计时）；key="' + kn.key + '" keyCode=' + kn.keyCode + ' bubbles=' + kn.bubbles + ' target=' + kn.target +
                  '；首次触发时计数=' + kn.count + '；再等 2.5s 后累计=' + snap1.keyNCount + '；Esc 后 1.2s 累计=' + snap2.keyNCount
                : '等待 ' + kn.sinceEvalMs + 'ms 未捕获到 keydown n',
            { kn, keyN_snap1: snap1.keyN, keyN_snap2: snap2.keyN });

        addResult('S6e', '回归：Esc 退出全屏（标记移除、style.disabled=true、面板恢复可见）',
            esc.before.fsMark === '1' && esc.after.fsMark === null && esc.after.styleDisabled === true && esc.after.panelDisplay === 'block' && esc.after.position === 'static',
            'Esc 前：fsMark=' + esc.before.fsMark + ' style.disabled=' + esc.before.styleDisabled + ' 面板 display=' + esc.before.panelDisplay + ' position=' + esc.before.position +
            '；Esc 后：fsMark=' + esc.after.fsMark + ' style.disabled=' + esc.after.styleDisabled + ' 面板 display=' + esc.after.panelDisplay + '（inline=' + esc.after.panelInlineDisplay + '）position=' + esc.after.position +
            '；面板文本="' + esc.after.panelText + '"',
            esc);

        addResult('S6f', '回归：Esc 退出后 1.2s 内保持退出态（15s 重试窗口内不回全屏、无额外 keydown n、面板保持可见）',
            snap2.fsMark === null && snap2.styleDisabled === true && snap2.panelDisplay === 'block' && snap2.keyNCount === 1 && snap2.innerHTMLWrites.length <= 1 && snap2.innerTextOps === 0,
            'Esc 后 1.2s：fsMark=' + snap2.fsMark + ' style.disabled=' + snap2.styleDisabled + ' 面板 display=' + snap2.panelDisplay +
            ' keyN 累计=' + snap2.keyNCount + ' innerHTML 写入=' + snap2.innerHTMLWrites.length + ' style 创建=' + snap2.styleCreateCount + ' innerText=' + snap2.innerTextOps +
            '；面板文本="' + snap2.panelText + '"；活跃 interval=[' + snap2.intervals.join(',') + ']',
            snap2);
    }

    // =====================================================================
    // 场景 B（v1.3.1 新需求）：V1 新会话默认全关 + 无总开关；V2 自动检测到新版本提示；
    // V3 点击「⬇ 立即更新」→ 发送 pmv_update_apply；V4 点击「🔄 检查更新」手动拉取；
    // V5 检查到新版本后即可见「⬇ 立即更新」按钮（无需等 5 分钟周期）。
    // =====================================================================
    await navigate(base + '/home?kind=spa&seed=0');
    {
        // 新浏览器会话：storage.local 里残留旧值（全 true），但 session 旗标为空 → 首次加载必须复位为全关
        const r = await cdp.evaluate(callPage(P.pushAndWaitPanel, { to: '/playlists/aaaaaaaaaaaaaaaaaaaaaaaa', timeoutMs: 8000 }));
        await sleep(600);
        const st = await cdp.evaluate('(function(){' +
            'var g=function(k){return window.__storage[k];};' +
            'var p=document.getElementById("v-monitor-haven");' +
            'return {store:{jump:g("auto_jump"),sound:g("auto_sound"),nopause:g("auto_nopause"),shuffle:g("auto_shuffle"),loop:g("auto_loop"),fullscreen:g("auto_fullscreen")},' +
            'masterKey:("auto_master" in window.__storage)?g("auto_master"):"<absent>",' +
            'masterBtns:p?p.querySelectorAll("#btn-master").length:-1,' +
            'masterText:p?/总开关/.test(p.textContent):null,' +
            'sessionFlag:!!window.__sessionStore["pmv_boot_session_v1"],' +
            'panelDisplay:p?getComputedStyle(p).display:null};' +
            '})()');
        const allOff = ['jump', 'sound', 'nopause', 'shuffle', 'loop', 'fullscreen'].every(function (k) { return st.store[k] === false; });
        addResult('V1', 'v1.7.4 新会话默认全关 + 无总开关：session 旗标为空时全部 auto_* 复位为 false；面板不再有总开关按钮/文案',
            r.appeared && allOff && st.sessionFlag === true && st.masterBtns === 0 && st.masterText === false,
            '面板出现=' + r.appeared + '（' + r.ms + 'ms）；复位后 storage=' + JSON.stringify(st.store) +
            '；auto_master=' + st.masterKey + '；面板总开关按钮数=' + st.masterBtns + '；含「总开关」文案=' + st.masterText +
            '；session 旗标已写入=' + st.sessionFlag + '；面板 display=' + st.panelDisplay,
            { r: r, st: st });

        // V2：把「远端最新版本」设为 1.8.0（高于当前 1.7.4），离开再进入 /playlists 触发 startEngine → checkForUpdate
        const up = await cdp.evaluate(callPage(P.readUpdate, { latest: 'v1.8.0', settleMs: 1200 }), 20000);
        addResult('V2', 'v1.7.4 更新检测：检测到远端新版本 v1.8.0 → 小面板内显示「发现新版本」提示（含版本号）与「立即更新」按钮，且不弹通知条',
            up.panel === true && up.rowDisplay !== 'none' && up.btnDisplay !== 'none' && /发现新版本/.test(String(up.msg || '')) && /1\.8\.0/.test(String(up.msg || '')) && /立即更新/.test(String(up.btnText || '')),
            '面板存在=' + up.panel + '；updateRow display="' + up.rowDisplay + '"；立即更新按钮 display="' + up.btnDisplay + '" 文案="' + up.btnText + '"；提示="' + up.msg + '"',
            up);

        // V3（v1.5.0/v1.5.1）：点击「⬇ 立即更新」→ 发送 pmv_update_apply → 进度条 0→100%（下载/校验/解压/替换/完成）
        //   这里 __fakeProgress 让 /progress 返回「下载 40%」→ 多次轮询 → 结束后 sendMessage 回复 updated → 面板置 100% 完成态
        const cu = await cdp.evaluate(callPage(P.clickUpdate, {
            settleMs: 900,
            progress: [
                { phase: 'downloading', percent: 40, latest: '1.8.0', version: '1.7.4', error: '', speed: 2621440 },
                { phase: 'downloading', percent: 80, latest: '1.8.0', version: '1.7.4', error: '', speed: 10800 },
                { phase: 'verifying', percent: 82, latest: '1.8.0', version: '1.7.4', error: '' },
                { phase: 'done', percent: 100, latest: '1.8.0', version: '1.8.0', error: '' }
            ]
        }), 10000);
        const sentApply = (cu.sent || []).some(function (m) { return m && m.type === 'pmv_update_apply'; });
        const sawProgress = (cu.samples || []).some(function (s) { return /%/.test(String(s.msg || '')) || /%/.test(String(s.w || '')); });
        const barShown = cu.barDisplay !== 'none' || (cu.samples || []).some(function (s) { return s.barDisplay !== 'none'; });
        addResult('V3', 'v1.7.4 全自动更新 + 进度条：点击「⬇ 立即更新」→ 发送 pmv_update_apply → 面板出现进度条（轮询 storage 的 pmv_update_progress 显示百分比）→ 完成后 100% 并提示已应用',
            cu.btn === true && sentApply && sawProgress && barShown && (cu.progressCalls || 0) > 0 && /100%/.test(String(cu.barWidth || '')) && /更新完成|更新已应用/.test(String(cu.msg || '') + String(cu.notifyText || '')),
            '按钮存在=' + cu.btn + '；收到消息=' + JSON.stringify(cu.sent) + '；进度轮询次数=' + cu.progressCalls +
            '；进度条 display="' + cu.barDisplay + '" 最终宽度="' + cu.barWidth + '"；提示="' + cu.msg + '"；通知="' + cu.notifyText + '"；采样=' + JSON.stringify((cu.samples || []).slice(0, 6)),
            cu);

        // V4（v1.4.1）：点击「🔄 检查更新」→ 手动拉一次最新版本（不受 5 分钟节流），发现新版本后可继续点「⬇ 立即更新」
        const mc = await cdp.evaluate(callPage(P.clickCheck, { latest: 'v1.8.1', settleMs: 900 }), 10000);
        addResult('V4', 'v1.7.4 手动检查更新：点击「🔄 检查更新」→ 立即请求最新版本 v1.8.1 → 面板刷新为「发现新版本」提示 + 可点「立即更新」',
            mc.btn === true && mc.rowDisplay !== 'none' && /发现新版本/.test(String(mc.msg || '')) && /1\.8\.1/.test(String(mc.msg || '')) && /立即更新/.test(String(mc.updateBtnText || '')) && mc.updateBtnDisplay !== 'none',
            '按钮存在=' + mc.btn + '；updateRow display="' + mc.rowDisplay + '"；提示="' + mc.msg + '"；立即更新按钮 display="' + mc.updateBtnDisplay + '" 文案="' + mc.updateBtnText + '"；通知="' + mc.notifyText + '"',
            mc);

        // V5（v1.4.1）：若已是最新版本 → 手动检查后显示「✅ 已是最新版本 v1.7.4」，不出现立即更新按钮
        const mc2 = await cdp.evaluate(callPage(P.clickCheck, { latest: 'v1.7.4', settleMs: 900 }), 10000);
        addResult('V5', 'v1.7.4 手动检查更新（已是最新）：远端=当前版本 → 显示「✅ 已是最新版本」且不出现立即更新按钮',
            mc2.btn === true && /已是最新版本/.test(String(mc2.msg || '')) && mc2.updateBtnDisplay === 'none',
            '提示="' + mc2.msg + '"；立即更新按钮 display="' + mc2.updateBtnDisplay + '"；通知="' + mc2.notifyText + '"',
            mc2);

        // V6（v1.4.1）：断网/检测失败 → 按用户口径显示「✅ 已是最新版本」，不显示失败提示
        const mc3 = await cdp.evaluate(callPage(P.clickCheck, { latest: '', settleMs: 900 }), 10000);
        addResult('V6', 'v1.7.4 断网/检测失败：远端取不到 → 仍显示「✅ 已是最新版本」，不显示失败提示、不出现立即更新按钮',
            mc3.btn === true && /已是最新版本/.test(String(mc3.msg || '')) && !/失败/.test(String(mc3.msg || '')) && mc3.updateBtnDisplay === 'none',
            '提示="' + mc3.msg + '"；立即更新按钮 display="' + mc3.updateBtnDisplay + '"；通知="' + mc3.notifyText + '"',
            mc3);

        // V7（v1.5.1）：进度条实时速度 —— 下载阶段文案带速度：≥1MB/s 用 MB/s，<1MB/s 用 KB/s
        //   （V3 已经用 2.5MB/s → 「2.5 MB/s」，这里再用 10.5KB/s → 「10.5 KB/s」验证阈值切换）
        const mc4 = await cdp.evaluate(callPage(P.clickCheck, { latest: 'v1.8.0', settleMs: 900 }), 10000);
        const cu2 = await cdp.evaluate(callPage(P.clickUpdate, {
            settleMs: 1700,
            replyDelayMs: 2000,
            progress: [
                { phase: 'downloading', percent: 30, latest: '1.8.0', version: '1.7.4', error: '', speed: 10752 },
                { phase: 'downloading', percent: 60, latest: '1.8.0', version: '1.7.4', error: '', speed: 10752 },
                { phase: 'downloading', percent: 90, latest: '1.8.0', version: '1.7.4', error: '', speed: 3145728 },
                { phase: 'verifying', percent: 82, latest: '1.8.0', version: '1.7.4', error: '' }
            ]
        }), 10000);
        const v7samples = (cu2.samples || []).map(function (s) { return String(s.msg || ''); });
        const sawKb = v7samples.some(function (m) { return /10\.5 KB\/s/.test(m); });
        const sawMb = v7samples.some(function (m) { return /3\.0 MB\/s/.test(m); });
        const sawPctSp = v7samples.some(function (m) { return /正在下载 v1\.8\.0 \d+% · /.test(m); });
        addResult('V7', 'v1.7.4 进度条实时速度：下载阶段文案为「⬇ 正在下载 vX P% · 速度」；速度 <1MB/s 显示 KB/s（10.5 KB/s），≥1MB/s 显示 MB/s（3.0 MB/s）',
            mc4.btn === true && sawKb && sawMb && sawPctSp,
            '采样文案=' + JSON.stringify(v7samples.slice(0, 8)) + '；含 KB/s=' + sawKb + '；含 MB/s=' + sawMb + '；含「正在下载 … % · 」=' + sawPctSp,
            cu2);

        // V8（v1.5.1 / v1.7.4）：更新卡死（stall）→ 文案「⚠️ 更新卡住了…点下方「重试」」+ 出现「🔄 重试」按钮 →
        //   点击重试 → 重新发送带 retry:true 的 pmv_update_apply（后台重新加载更新窗口）+ 继续轮询 storage 进度
        const stuck = [
            { phase: 'downloading', percent: 40, latest: '1.8.0', version: '1.7.4', error: '', speed: 0, stall: true, sinceProgressMs: 12000 }
        ];
        // 先清掉 V7 残留的「延迟回复」与轮询，避免 2s 后旧回复覆盖 stall 状态
        await cdp.evaluate('(function(){ window.__fakeReplyDelay=0; window.__fakeUpdateReply={ok:true,started:true,version:"1.8.0",latest:"1.8.0"}; window.__fakeProgress=null; return 1; })()', 5000);
        await sleep(1500);
        const pre = await cdp.evaluate(callPage(P.clickCheck, { latest: 'v1.8.0', settleMs: 900 }), 10000);
        // 直接用「立即更新」进入，但 __fakeProgress 一直返回 stall（不会到 done）
        const stallRes = await cdp.evaluate(callPage(P.enterStall, { progress: stuck, settleMs: 1000 }), 8000);
        const st1 = await cdp.evaluate(callPage(P.readPanelUpdate, {}), 5000);
        // 点「重试」：把 __fakeProgress 换成 done 序列（成功后按钮应消失、进度到 100%）
        const rt = await cdp.evaluate(callPage(P.clickRetry, {
            settleMs: 1200,
            replyDelayMs: 2000,
            resetProgress: true,
            progress: [
                { phase: 'downloading', percent: 50, latest: '1.8.0', version: '1.7.4', error: '', speed: 2097152 },
                { phase: 'done', percent: 100, latest: '1.8.0', version: '1.8.0', error: '' }
            ]
        }), 10000);
        const retrySentApply = (rt.sent || []).some(function (m) { return m && m.type === 'pmv_update_apply' && m.retry === true; });
        addResult('V8', 'v1.7.4 卡死 → 重试：stall 时文案「⚠️ 更新卡住了（已 Ns 无进度）…」+ 出现「🔄 重试」按钮；点击后重新发送带 retry:true 的 pmv_update_apply、恢复轮询',
            stallRes.clicked === true && st1.retryDisplay !== 'none' && /重试/.test(String(st1.retryText || '')) && /卡住/.test(String(st1.msg || '')) && rt.retryDelta >= 1 && retrySentApply && rt.progressDelta > 0,
            '进入 stall 后：msg="' + st1.msg + '" retryDisplay="' + st1.retryDisplay + '" retryText="' + st1.retryText + '" 进度条="' + st1.barWidth + '"；' + 
            '点击重试后：retry 消息次数 +=' + rt.retryDelta + '，带 retry:true 的 pmv_update_apply=' + retrySentApply + '，进度读取 +=' + rt.progressDelta +
            '，最终 msg="' + rt.msg + '" retryDisplay="' + rt.retryDisplay + '" barWidth="' + rt.barWidth + '"',
            { st1: st1, rt: rt });
        // 还原 fake 回复，避免影响后续场景（本场景已到收尾；等 1.5s 让 V8 的延迟回复走完）
        await cdp.evaluate('(function(){ window.__fakeUpdateReply={ok:true,started:true,version:"1.8.0",latest:"1.8.0"}; window.__fakeReplyDelay=0; window.__fakeProgress=null; return 1; })()', 1000);
        await sleep(1500);

        // V9（v1.6.0）：面板更新操作与弹窗完全一致 —— 检查按钮常驻可见（检查中禁用且显示「⏳ 检查中...」）、
        //   进度阶段「立即更新」按钮隐藏、更新中不自动复查、降级提示显示在更新行（不弹通知条）
        // (a) 手动点「检查更新」的中间态：click() 同步 → refreshUI 同步渲染出 checking=true；
        //     在 fetch 的 microtask 结束前（同步读取）抓「正在检查最新版本…」+ 按钮禁用 + 文案「⏳ 检查中...」
        //     注意：__fakeLatest 的 fetch mock 是 microtask 立即 resolve，异步 120ms 后检查早已结束（V9 首跑踩过）
        const midCheck = await cdp.evaluate('(function(){' +
            'var p=document.getElementById("v-monitor-haven");' +
            'if(!p) return {panel:false};' +
            'var btn=document.querySelector("#btn-update-check");' +
            'var msg=p.querySelector("[data-role=\\"updateMsg\\"]");' +
            'var beforeMsg=msg?msg.textContent:"";' +
            'window.__fakeLatest="v1.8.2";' +
            'if(btn) btn.click();' +
            'function snap(){' +
            '  var p2=document.getElementById("v-monitor-haven");' +
            '  var m2=p2?p2.querySelector("[data-role=\\"updateMsg\\"]"):null;' +
            '  var cb=p2?p2.querySelector("#btn-update-check"):null;' +
            '  return {msg:m2?m2.textContent:"",disabled:cb?!!cb.disabled:null,text:cb?cb.textContent:"",display:cb?getComputedStyle(cb).display:""};' +
            '}' +
            'var s=snap();' +
            'return {panel:true,beforeMsg:beforeMsg,midMsg:s.msg,midBtnDisabled:s.disabled,midBtnText:s.text,midBtnDisplay:s.display};' +
            '})()', 8000);
        await sleep(900);
        // (b) 检查完成后：按钮恢复可用、文案「🔄 检查更新」，提示「🆕 发现新版本 v1.8.2」，且全程没有弹通知条
        const afterCheck = await cdp.evaluate(callPage(P.readPanelUpdate, {}), 5000);
        // (c) 进入更新中（进度条阶段）：「⬇ 立即更新」应隐藏、检查按钮禁用（与弹窗一致）
        const midApply = await cdp.evaluate(callPage(P.clickUpdate, {
            settleMs: 1200, replyDelayMs: 60000,
            progress: [{ phase: 'downloading', percent: 35, latest: '1.8.2', version: '1.7.4', error: '', speed: 1048576 }]
        }), 8000);
        const midState = await cdp.evaluate(callPage(P.readPanelUpdate, {}), 5000);
        // (d) 恢复：清掉长时间延迟的回复与进度，回到可用态
        await cdp.evaluate('(function(){ window.__fakeReplyDelay=0; window.__fakeUpdateReply={ok:true,started:true,version:"1.8.2",latest:"1.8.2"}; window.__fakeProgress=null; return 1; })()', 5000);
        await sleep(300);
        const checkVisible = afterCheck.checkBtnDisplay !== 'none' && afterCheck.checkBtnText === '🔄 检查更新' && afterCheck.checkBtnDisabled === false;
        const midCheckingOk = /正在检查最新版本/.test(String(midCheck.midMsg || '')) && midCheck.midBtnDisabled === true && /检查中/.test(String(midCheck.midBtnText || '')) && midCheck.midBtnDisplay !== 'none';
        const midApplyOk = midState.updateBtnDisplay === 'none' && midState.checkBtnDisabled === true && midState.checkBtnDisplay !== 'none' && /正在下载 v1\.8\.2/.test(String(midState.msg || ''));
        const noNotify = String(afterCheck.notifyDisplay || 'none') === 'none' && String(midApply.notifyDisplay || 'none') === 'none' && String(midState.notifyDisplay || 'none') === 'none';
        addResult('V9', 'v1.7.4 面板更新操作与弹窗一致：检查按钮常驻（检查中/更新中禁用+「⏳ 检查中...」）、检查瞬间显示「正在检查最新版本…」、进度阶段「立即更新」隐藏、全程不弹通知条',
            midCheck.panel === true && midCheckingOk && checkVisible && /1\.8\.2/.test(String(afterCheck.msg || '')) && /发现新版本/.test(String(afterCheck.msg || '')) && midApplyOk && noNotify,
            '检查瞬间：msg="' + midCheck.midMsg + '" 按钮 disabled=' + midCheck.midBtnDisabled + ' 文案="' + midCheck.midBtnText + '" display="' + midCheck.midBtnDisplay + '"；' +
            '检查完成：msg="' + afterCheck.msg + '" 检查按钮 display="' + afterCheck.checkBtnDisplay + '" disabled=' + afterCheck.checkBtnDisabled + ' 文案="' + afterCheck.checkBtnText + '"；' +
            '更新中：msg="' + midState.msg + '" 更新按钮 display="' + midState.updateBtnDisplay + '" 检查按钮 disabled=' + midState.checkBtnDisabled + ' display="' + midState.checkBtnDisplay + '"；' +
            '通知条（检查完成/更新中）display="' + afterCheck.notifyDisplay + '"/"' + midState.notifyDisplay + '"',
            { midCheck: midCheck, afterCheck: afterCheck, midApply: midApply, midState: midState });
    }

    // ---- V10（v1.6.1）：弹窗「打开播放列表页」改为新标签页打开（静态断言：popup.js 用 tabs.create、
    //   不再有 tabs.update 覆盖当前页；popup.html 链接带 target="_blank"）----
    {
        const popupJsPath = path.join(TARGET, 'popup.js');
        const popupHtmlPath = path.join(TARGET, 'popup.html');
        let pjs = '', phtml = '';
        try { pjs = fs.readFileSync(popupJsPath, 'utf8'); } catch (e) { pjs = ''; }
        try { phtml = fs.readFileSync(popupHtmlPath, 'utf8'); } catch (e) { phtml = ''; }
        const hasCreate = /chrome\.tabs\.create\s*\(/.test(pjs) && /PLAYLIST_URL/.test(pjs.slice(pjs.indexOf('chrome.tabs.create'), pjs.indexOf('chrome.tabs.create') + 160));
        const noUpdateUrl = !/chrome\.tabs\.update\s*\(\s*[^)]*url\s*:\s*PLAYLIST_URL/.test(pjs) && !/chrome\.tabs\.update\s*\(\s*tabId\s*,\s*\{\s*url/.test(pjs);
        const linkBlank = /<a[^>]*id="openSite"[^>]*target="_blank"/.test(phtml);
        addResult('V10', 'v1.7.4 弹窗跳转播放列表页改为新标签页打开：popup.js 用 chrome.tabs.create 打开 PLAYLIST_URL（不再用 tabs.update 覆盖当前标签页），popup.html 的链接带 target="_blank"',
            hasCreate && noUpdateUrl && linkBlank,
            'popup.js 含 tabs.create(PLAYLIST_URL)=' + hasCreate + '；无 tabs.update 覆盖当前页=' + noUpdateUrl + '；popup.html 链接 target="_blank"=' + linkBlank,
            { hasCreate: hasCreate, noUpdateUrl: noUpdateUrl, linkBlank: linkBlank });
    }

    // ---- V11（v1.7.4）：更新器已集成进扩展本身 —— 不再依赖本机 node 守护进程（127.0.0.1:47613）----
    //   静态断言：background/content/popup 里没有 http://127.0.0.1:47613 或 DAEMON_BASE 调用；
    //   扩展目录含 update.html / update.css / update.js，且 manifest 的 host_permissions 不再包含 127.0.0.1
    {
        const bgPath = path.join(TARGET, 'background.js');
        const ctPath = path.join(TARGET, 'content.js');
        const ppPath = path.join(TARGET, 'popup.js');
        const mfPath = path.join(TARGET, 'manifest.json');
        const rd = function (p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } };
        const bg = rd(bgPath), ct = rd(ctPath), pp = rd(ppPath), mf = rd(mfPath);
        // 去掉注释后再断言代码里不再出现守护进程地址（注释里保留迁移说明没问题）
        const strip = function (s) { return String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1'); };
        const bgCode = strip(bg), ctCode = strip(ct), ppCode = strip(pp);
        const noDaemon = !/127\.0\.0\.1:47613/.test(bgCode) && !/127\.0\.0\.1:47613/.test(ctCode) && !/127\.0\.0\.1:47613/.test(ppCode) &&
            !/DAEMON_BASE/.test(ctCode) && !/DAEMON_BASE/.test(ppCode) && !/47613/.test(bgCode);
        const opensUpdateWin = /update\.html/.test(bgCode) && /pmv_update_apply/.test(bgCode) && /chrome\.windows\.create/.test(bgCode);
        const hasUpdaterFiles = fs.existsSync(path.join(TARGET, 'update.html')) && fs.existsSync(path.join(TARGET, 'update.css')) && fs.existsSync(path.join(TARGET, 'update.js'));
        let manifestObj = {};
        try { manifestObj = JSON.parse(mf); } catch (e) { manifestObj = {}; }
        const hp = JSON.stringify((manifestObj && manifestObj.host_permissions) || []);
        const noLocalhostPerm = !/127\.0\.0\.1/.test(hp);
        addResult('V11', 'v1.7.4 更新器集成进扩展（不再依赖本机 node 守护进程）：代码中无 127.0.0.1:47613/DAEMON_BASE；后台改为打开扩展自带 update.html；自带 update.html/css/js；manifest 无 127.0.0.1 权限',
            noDaemon && opensUpdateWin && hasUpdaterFiles && noLocalhostPerm,
            '无守护进程地址=' + noDaemon + '；后台打开 update.html=' + opensUpdateWin + '；update 三件套存在=' + hasUpdaterFiles + '；host_permissions 无 127.0.0.1=' + noLocalhostPerm,
            { noDaemon: noDaemon, opensUpdateWin: opensUpdateWin, hasUpdaterFiles: hasUpdaterFiles, noLocalhostPerm: noLocalhostPerm });
    }

    // ---- V12（v1.7.4）：旧版 Tampermonkey 面板不再抢位置 + 面板标题用运行时版本号 ----
    //   行为断言：往页面里塞一个 id 相同的假面板（模拟旧 Tampermonkey 脚本 v5.1.1 的 #v-monitor-haven），
    //   heartbeat 应在 1 秒内把它清掉；最终只剩我们的面板，标题 = HAVEN MONITOR v<manifest.version>，
    //   页面上不再出现 5.1.1 字样，且面板带 data-pmv-version
    {
        const fakeRes = await cdp.evaluate('(function(){' +
            'var fake=document.createElement("div");' +
            'fake.id="v-monitor-haven";' +
            'fake.setAttribute("data-fake","1");' +
            'fake.textContent="HAVEN MONITOR v5.1.1";' +
            'document.body.appendChild(fake);' +
            'return { before: document.querySelectorAll("#v-monitor-haven").length };' +
            '})()', 5000);
        await sleep(1800);
        const purge = await cdp.evaluate('(function(){' +
            'var all=document.querySelectorAll("#v-monitor-haven");' +
            'var p=all.length?all[0]:null;' +
            'var t=p?p.querySelector("[data-role=\\"title\\"]"):null;' +
            'return {' +
            '  count: all.length,' +
            '  fakeLeft: !!document.querySelector("#v-monitor-haven[data-fake]"),' +
            '  title: t?t.textContent:"",' +
            '  has511: /5\\.1\\.1/.test(document.body.textContent||""),' +
            '  attrVer: p?p.getAttribute("data-pmv-version"):null' +
            '};' +
            '})()', 5000);
        const verNow = '1.7.4';
        const ok12 = fakeRes.before >= 2 && purge.count === 1 && purge.fakeLeft === false &&
            purge.title === ('HAVEN MONITOR v' + verNow) && purge.attrVer === verNow && purge.has511 === false;
        addResult('V12', 'v1.7.4 旧 Tampermonkey 旧面板被清掉 + 面板标题为运行时版本号：注入同 id 假面板(v5.1.1) → 1s 内清掉，只剩本扩展面板且标题 = HAVEN MONITOR v' + verNow + '、页面无 5.1.1',
            ok12,
            '注入前同名面板数=' + fakeRes.before + '；清理后=' + purge.count + '；假面板残留=' + purge.fakeLeft +
            '；标题="' + purge.title + '"；data-pmv-version="' + purge.attrVer + '"；页面含 5.1.1=' + purge.has511,
            { fakeRes: fakeRes, purge: purge });
    }

    // ---- V13（v1.7.4）：记住更新目录 + 更新后后台自动刷新站点标签页（静态断言）----
    {
        const rd = function (p) { try { return fs.readFileSync(path.join(TARGET, p), 'utf8'); } catch (e) { return ''; } };
        const strip = function (s) { return String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1'); };
        const uCode = strip(rd('update.js'));
        const bgCode = rd('background.js'); // 注意：不能套用去注释正则（SITE_URLS 里的 /* 会误吃代码），直接原文匹配
        // 1) 手势路径优先沿用已记住的目录句柄（requestPermission），而不是每次都 pickDirWithGesture
        const gestureReuse = /handleProvider === 'gesture' \? resumeStoredWithGesture\(\)/.test(uCode) &&
            /requestPermission\(\s*\{\s*mode:\s*'readwrite'\s*\}\s*\)/.test(uCode);
        // 2) update.js 不再自己写 pmv_applied_version（否则后台对比不出「版本变了」→ 不刷新站点标签页）
        const noAppliedWrite = !/pmv_applied_version/.test(uCode);
        // 3) 后台：版本与记录不一致（含首次）就 tabs.reload 站点页 + 每分钟 alarm 兜底
        const bgRefresh = /chrome\.tabs\.reload\s*\(/.test(bgCode) && /pmv_version_watch/.test(bgCode) &&
            /prev === ver/.test(bgCode) && /chrome\.alarms\.create/.test(bgCode);
        addResult('V13', 'v1.7.4 记住更新目录（不再每次弹目录选择器）+ 更新后自动刷新已打开的站点标签页：update.js 手势路径走 resumeStoredWithGesture（沿用记住的句柄 requestPermission）、不再写 pmv_applied_version；background 版本变化即 tabs.reload + alarm 兜底',
            gestureReuse && noAppliedWrite && bgRefresh,
            '沿用已记住目录=' + gestureReuse + '；update.js 不写 pmv_applied_version=' + noAppliedWrite + '；后台刷新/alarm=' + bgRefresh,
            { gestureReuse: gestureReuse, noAppliedWrite: noAppliedWrite, bgRefresh: bgRefresh });
    }

    // ---- V14（v1.7.4）：面板被移出文档能自愈 + 外来同名全屏样式表不再让全屏/面板失效 ----
    {
        // (setup) 加一个在播放的 video（V 阶段页面之前没有 video）
        const addV = await cdp.evaluate(callPage(P.addPlayingVideo, { id: 'fs-video', w: 640, h: 360, timeoutMs: 6000 }));
        await sleep(300);

        // (a) 把面板从 DOM 里摘掉（模拟站点重渲染/整块替换 body）→ 心跳应把面板重新挂回并可见
        const rPanel = await cdp.evaluate('(function(){' +
            'var p=document.getElementById("v-monitor-haven");' +
            'if(!p) return Promise.resolve({panel:false});' +
            'p.parentNode.removeChild(p);' +
            'var t0=performance.now();' +
            'return new Promise(function(res){' +
            '  var iv=setInterval(function(){' +
            '    var p2=document.getElementById("v-monitor-haven");' +
            '    var dt=performance.now()-t0;' +
            '    if(p2 && p2.isConnected && getComputedStyle(p2).display!=="none"){' +
            '      clearInterval(iv);' +
            '      res({reattached:true,ms:+dt.toFixed(0),display:getComputedStyle(p2).display,count:document.querySelectorAll("#v-monitor-haven").length});' +
            '    } else if(dt>3000){clearInterval(iv);res({reattached:false,ms:+dt.toFixed(0),exists:!!p2,connected:p2?p2.isConnected:null});}' +
            '  },80);' +
            '});' +
            '})()', 6000);

        // (b) 删掉我们的 style，塞一个同名但内容不是我们的 style#auto-fullscreen-style（模拟旧 Tampermonkey 脚本），
        //     再点面板「全屏播放」→ 扩展必须清掉外来样式、建自己的（带 data-pmv-fs-style），video 真的全屏、面板隐藏
        const hijack = await cdp.evaluate('(function(){' +
            'return new Promise(function(resolve){' +
            '  var styleNow=document.getElementById("auto-fullscreen-style");' +
            '  if(styleNow && styleNow.parentNode) styleNow.parentNode.removeChild(styleNow);' +
            '  var fake=document.createElement("style");' +
            '  fake.id="auto-fullscreen-style";' +
            '  fake.textContent="#nothing-xyz { color: red; }";' +
            '  document.head.appendChild(fake);' +
            '  var btn=document.getElementById("btn-fullscreen");' +
            '  if(!btn){ resolve({ok:false,reason:"no-btn"}); return; }' +
            '  btn.click();' +
            '  var t0=performance.now();' +
            '  var iv=setInterval(function(){' +
            '    var v=document.getElementById("fs-video");' +
            '    var st=document.getElementById("auto-fullscreen-style");' +
            '    var p=document.getElementById("v-monitor-haven");' +
            '    var dt=performance.now()-t0;' +
            '    var marked=!!(v && v.getAttribute("data-pmv-fs")==="1");' +
            '    if(marked || dt>2500){' +
            '      clearInterval(iv);' +
            '      var out={ok:true,marked:marked,ms:+dt.toFixed(0)};' +
            '      out.styleCount=document.querySelectorAll("style#auto-fullscreen-style").length;' +
            '      out.owner=st?st.getAttribute("data-pmv-fs-style"):null;' +
            '      out.hasOurCss=!!(st && /video\\[data-pmv-fs="1"\\]/.test(st.textContent||""));' +
            '      out.fakeGone=!(st && /#nothing-xyz/.test(st.textContent||""));' +
            '      if(v){ var cs=getComputedStyle(v); out.position=cs.position; out.w=Math.round(v.getBoundingClientRect().width); out.h=Math.round(v.getBoundingClientRect().height); }' +
            '      out.vw=window.innerWidth; out.vh=window.innerHeight;' +
            '      out.panelDisplay=p?getComputedStyle(p).display:null;' +
            '      resolve(out);' +
            '    }' +
            '  },60);' +
            '});' +
            '})()', 6000);

        // (c) 再点一次「全屏播放」关闭 → 已应用的样式被禁用、video 不再固定定位、面板恢复可见
        const offRes = await cdp.evaluate('(function(){' +
            'return new Promise(function(resolve){' +
            '  var btn=document.getElementById("btn-fullscreen");' +
            '  if(!btn){ resolve({ok:false,reason:"no-btn"}); return; }' +
            '  btn.click();' +
            '  var t0=performance.now();' +
            '  var iv=setInterval(function(){' +
            '    var v=document.getElementById("fs-video");' +
            '    var st=document.getElementById("auto-fullscreen-style");' +
            '    var p=document.getElementById("v-monitor-haven");' +
            '    var dt=performance.now()-t0;' +
            '    var off=!!(v && v.getAttribute("data-pmv-fs")!==null && !v.hasAttribute("data-pmv-fs")) || (v && !v.hasAttribute("data-pmv-fs"));' +
            '    var styleOff=!!(st && st.disabled===true);' +
            '    var panelOk=!!(p && getComputedStyle(p).display!=="none");' +
            '    if((off && styleOff && panelOk) || dt>2500){' +
            '      clearInterval(iv);' +
            '      resolve({ok:true,ms:+dt.toFixed(0),mark:v?v.getAttribute("data-pmv-fs"):null,styleDisabled:st?st.disabled:null,panelDisplay:p?getComputedStyle(p).display:null,position:v?getComputedStyle(v).position:null});' +
            '    }' +
            '  },60);' +
            '});' +
            '})()', 6000);

        const v14ok = addV && addV.ok === true && rPanel.reattached === true && rPanel.display !== 'none' && rPanel.count === 1 &&
            hijack.ok === true && hijack.marked === true && hijack.styleCount === 1 && hijack.owner === '1' &&
            hijack.hasOurCss === true && hijack.fakeGone === true && hijack.position === 'fixed' &&
            Math.abs(hijack.w - hijack.vw) <= 2 && Math.abs(hijack.h - hijack.vh) <= 2 && hijack.panelDisplay === 'none' &&
            offRes.ok === true && offRes.mark === null && offRes.styleDisabled === true && offRes.panelDisplay === 'block' && offRes.position === 'static';
        addResult('V14', 'v1.7.4 面板自愈 + 外来同名全屏样式不再顶替：面板被移出文档 1s 内重挂可见；外来 style#auto-fullscreen-style 被清掉重建为扩展自己的（data-pmv-fs-style），video 真的全屏、面板隐藏；关闭后样式禁用、video 恢复、面板重现',
            v14ok,
            '视频=' + (addV && addV.ok) + '；摘掉面板后重挂=' + rPanel.reattached + '（' + rPanel.ms + 'ms，display=' + rPanel.display + '，同名面板数=' + rPanel.count + '）' +
            '；全屏劫持：marked=' + hijack.marked + ' styleCount=' + hijack.styleCount + ' owner=' + hijack.owner + ' 含我方CSS=' + hijack.hasOurCss + ' 假样式已清=' + hijack.fakeGone +
            ' position=' + hijack.position + ' rect=' + hijack.w + '×' + hijack.h + '（viewport ' + hijack.vw + '×' + hijack.vh + '）panelDisplay=' + hijack.panelDisplay +
            '；关闭：mark=' + offRes.mark + ' styleDisabled=' + offRes.styleDisabled + ' position=' + offRes.position + ' panelDisplay=' + offRes.panelDisplay,
            { addV: addV, rPanel: rPanel, hijack: hijack, offRes: offRes });
    }

    // ---- V15（v1.7.4）：面板可见性按「视觉上真的在全屏」判定 + 心跳重挂（静态断言）----
    {
        let ct = '';
        try { ct = fs.readFileSync(path.join(TARGET, 'content.js'), 'utf8'); } catch (e) { ct = ''; }
        const strip = function (s) { return String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1'); };
        const code = strip(ct);
        const ownStyle = /FS_STYLE_OWNER\s*=\s*'data-pmv-fs-style'/.test(code) && /function isOwnFsStyle/.test(code) && /if\s*\(el && !isOwnFsStyle\(el\)\)/.test(code);
        const visGate = /function isFullscreenVisuallyActive/.test(code) && /if\s*\(isFullscreenVisuallyActive\(\)\)\s*\{[\s\S]{0,200}panel\.style\.display\s*=\s*'none'/.test(code);
        const hbHeal = /panel && !panel\.parentNode\)\s*createPanel\(\)/.test(code) && /panel\.style\.display === 'none' && !isFullscreenVisuallyActive\(\)\)\s*refreshUI\(\)/.test(code);
        const staleClean = /isPseudoFullscreenActive && \(!fsVideo \|\| !fsVideo\.isConnected\)\)\s*removeVirtualFullscreen\(\)/.test(code);
        addResult('V15', 'v1.7.4 全屏样式归属 + 视觉全屏判定 + 心跳自愈（静态断言）：ensureFsStyle 只认带 data-pmv-fs-style 的自己的 style 并清掉外来同名样式；refreshUI 用 isFullscreenVisuallyActive() 决定隐藏面板；心跳重挂/重显面板；目标 video 消失时收掉残留全屏状态',
            ownStyle && visGate && hbHeal && staleClean,
            '样式归属=' + ownStyle + '；视觉全屏判定=' + visGate + '；心跳自愈=' + hbHeal + '；残留清理=' + staleClean,
            { ownStyle: ownStyle, visGate: visGate, hbHeal: hbHeal, staleClean: staleClean });
    }

    // ---- V16（v1.7.4）：全关状态下，旧脚本自行加的外来全屏样式/标记被清掉（不再被外部脚本带着自动全屏）----
    {
        const res = await cdp.evaluate('(function(){' +
            'return new Promise(function(resolve){' +
            '  var v=document.getElementById("fs-video");' +
            '  if(!v){ resolve({ok:false,reason:"no-video"}); return; }' +
            '  v.id="v-target";' +
            '  var fake=document.createElement("style");' +
            '  fake.id="auto-fullscreen-style";' +
            '  fake.textContent="#v-target{position:fixed !important;top:0 !important;left:0 !important;width:100vw !important;height:100vh !important;z-index:99999 !important;}";' +
            '  document.head.appendChild(fake);' +
            '  v.setAttribute("data-pmv-fs","1");' +
            '  var t0=performance.now();' +
            '  var iv=setInterval(function(){' +
            '    var st=document.getElementById("auto-fullscreen-style");' +
            '    var foreign=!!(st && !st.getAttribute("data-pmv-fs-style"));' +
            '    var marked=v.getAttribute("data-pmv-fs")==="1";' +
            '    var cs=getComputedStyle(v).position;' +
            '    var p=document.getElementById("v-monitor-haven");' +
            '    var dt=performance.now()-t0;' +
            '    if((!foreign && !marked && cs!=="fixed") || dt>3000){' +
            '      clearInterval(iv);' +
            '      resolve({ok:true,ms:+dt.toFixed(0),foreignLeft:foreign,marked:marked,position:cs,panelDisplay:p?getComputedStyle(p).display:null,styleCount:document.querySelectorAll("style#auto-fullscreen-style").length});' +
            '    }' +
            '  },80);' +
            '});' +
            '})()', 8000);
        const v16ok = res.ok === true && res.foreignLeft === false && res.marked === false && res.position !== 'fixed' && res.panelDisplay === 'block';
        addResult('V16', 'v1.7.4 全关状态下外来自动全屏被压制：注入外来 style#auto-fullscreen-style(#v-target 固定定位) + 给 video 打 data-pmv-fs="1" → 1s 内被清掉，video 不再固定定位，面板保持可见',
            v16ok,
            '外来样式残留=' + res.foreignLeft + '；data-pmv-fs 残留=' + res.marked + '；position=' + res.position +
            '；面板 display=' + res.panelDisplay + '；同名 style 数=' + res.styleCount + '；耗时=' + res.ms + 'ms',
            { res: res });
    }

    // ---- V17（v1.7.4）：外来全屏压制逻辑存在且挂在 1s 心跳上（静态断言）----
    {
        let ct = '';
        try { ct = fs.readFileSync(path.join(TARGET, 'content.js'), 'utf8'); } catch (e) { ct = ''; }
        const hasFn = /function neutralizeForeignFullscreen\(\)/.test(ct) &&
            /document\.querySelectorAll\('style#auto-fullscreen-style'\)/.test(ct) &&
            /video\[data-pmv-fs="1"\]'\)/.test(ct) &&
            /removeAttribute\('data-pmv-fs'\)/.test(ct);
        const calledInHb = /function heartbeat\(\)[\s\S]{0,600}neutralizeForeignFullscreen\(\)/.test(ct);
        const notify = /检测到旧版 Tampermonkey 脚本，已压制它的自动全屏/.test(ct);
        addResult('V17', 'v1.7.4 外来全屏压制逻辑存在且挂在 1s 心跳上（静态断言）：neutralizeForeignFullscreen 清掉外来 style#auto-fullscreen-style 与 video[data-pmv-fs="1"]，heartbeat 每 tick 调用并给一次提示',
            hasFn && calledInHb && notify,
            '压制函数=' + hasFn + '；心跳调用=' + calledInHb + '；提示文案=' + notify,
            { hasFn: hasFn, calledInHb: calledInHb, notify: notify });
    }

    // ---- 收尾 ----
    const pageExceptions = cdp.pageExceptions.slice();
    const consoleErrors = cdp.consoleErrors.slice();
    cdp.close();
    try { server.close(); } catch (e) { /* ignore */ }
    try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
    await sleep(400);
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }

    // =====================================================================
    // 报告
    // =====================================================================
    const nP = results.filter((r) => r.status === 'PASS').length;
    const nF = results.filter((r) => r.status === 'FAIL').length;
    const lines = [];
    const out = (s) => { lines.push(s); };
    out('================================================================');
    out(' PMV Haven Auto Assistant — 无头 Chrome 行为验证报告' + (LABEL ? '  [' + LABEL + ']' : ''));
    out('================================================================');
    out('生成时间   : ' + new Date().toISOString());
    out('插件目录   : ' + TARGET + '  (manifest version ' + manifest.version + ')');
    out('content.js : sha256:' + contentSha);
    out('浏览器     : ' + chromeVersion + '  (--headless=new, --window-size=1280x800, --autoplay-policy=no-user-gesture-required, --mute-audio, --no-sandbox[宿主沙箱限制], --remote-allow-origins=*)');
    out('运行命令   : node verify/harness/run.js --target ' + TARGET + (LABEL ? ' --label ' + LABEL : '') + ' --report ' + REPORT_FILE);
    out('Node       : ' + process.version);
    out('桩服务     : ' + base + '  （任意 pathname 返回同一桩页；/content.js 透传插件源码）');
    out('注入方式   : 桩页 <script src="/probe.js">（mock chrome.storage.local / chrome.storage.onChanged / chrome.runtime + 打点）→ <script src="/content.js">');
    out('视频源     : canvas.captureStream(15) → video.srcObject → play()（真实 paused=false / readyState=4 / currentTime 递增）');
    out('判定口径   : 「仍为 fixed 全屏」= getComputedStyle(video).position==="fixed" 且 rect 覆盖整个视口（width/height ≥ innerWidth/innerHeight-1，left/top=0）');
    out('');
    out('----------------------------------------------------------------');
    for (const r of results) {
        out('[' + r.status + '] ' + r.id.padEnd(4) + r.title);
        if (r.detail) {
            const chunks = String(r.detail).match(/[\s\S]{1,150}/g) || [''];
            chunks.forEach((c, i) => out('         ' + (i === 0 ? '→ ' : '  ') + c));
        }
    }
    out('----------------------------------------------------------------');
    out('汇总: PASS ' + nP + ' / FAIL ' + nF + '  (共 ' + results.length + ' 项)');
    const EXTRA_IDS = ['S2c', 'S2d'];
    const core = results.filter((r) => EXTRA_IDS.indexOf(r.id) < 0);
    const extra = results.filter((r) => EXTRA_IDS.indexOf(r.id) >= 0);
    const coreFail = core.filter((r) => r.status === 'FAIL');
    const extraFail = extra.filter((r) => r.status === 'FAIL');
    out('  · 核心断言（任务要求 1)~6) 及路由/清理/重入回归）: PASS ' + (core.length - coreFail.length) + ' / FAIL ' + coreFail.length + (coreFail.length ? ' — ' + coreFail.map((r) => r.id).join(', ') : ''));
    out('  · 附加鲁棒性（离开路由后旧 video 媒体事件，S2c/S2d）: PASS ' + (extra.length - extraFail.length) + ' / FAIL ' + extraFail.length + (extraFail.length ? ' — ' + extraFail.map((r) => r.id).join(', ') : ''));
    if (nF > 0) {
        out('结论: ' + (coreFail.length ? 'FAIL — 核心不达标项: ' + coreFail.map((r) => r.id).join(', ') : '核心项全部 PASS') +
            (extraFail.length ? '；附加鲁棒性项 FAIL（残留缺陷）: ' + extraFail.map((r) => r.id).join(', ') : ''));
    } else {
        out('结论: PASS（全部 ' + nP + ' 项行为断言通过）');
    }
    out('================================================================');
    if (extraFail.length) {
        out('');
        out('残留缺陷说明（S2c / S2d，同一根因）');
        out('  现象: 离开 /playlists（stopEngine 已执行：心跳清除、面板 display:none、标记移除、style.disabled=true）之后，');
        out('        之前绑定过的 video 只要再触发媒体事件（站点暂停播放器 → pause；SPA 卸载播放器 → 移除节点时浏览器补发 pause），');
        out('        插件会重新走 onVideoEvent → evaluateVideo + requestMaintenance(0) → autoMaintenance：');
        out('          S2c：在 /home 上重新挂 data-pmv-fs="1"、style.disabled=false、video position:fixed（重新全屏 + 自动续播），面板被隐藏；');
        out('          S2d：video 已被移除时 evaluateVideo 走「无 video」分支 → refreshUI 把面板重新显示为「寻找中(59s)⚠️故障: 缓冲卡顿」。');
        out('        期间 1000ms 心跳 / 2.5s 维护不会恢复（S2a/S2b 的定时器清理本身有效），但残留事件监听仍能改写页面状态。');
        out('  代码定位（content.js）:');
        out('    · onVideoEvent（content.js:539）未检查 routeActive，引擎停止后仍执行 evaluateVideo / requestMaintenance；');
        out('    · requestMaintenance（content.js:663）/ autoMaintenance（content.js:672）同样无 routeActive 守卫；');
        out('    · stopEngine（content.js:778）只清定时器/观察器，未解绑 bindVideo（content.js:532）挂在 video 上的 VIDEO_EVENTS 监听。');
        out('  复现: 本脚本 S2a→S2b→S2c（对旧 video 调 pause()）与 S2d（移除旧 video 节点）即可稳定复现。');
        out('  建议修复: onVideoEvent 首行加 `if (!routeActive) return;`，autoMaintenance/requestMaintenance 加同样守卫，或在 stopEngine 时解绑监听。');
    }
    out('================================================================');
    out('');
    out('附：页面异常 / console.error 捕获');
    out('  page exceptions (' + pageExceptions.length + '): ' + (pageExceptions.length ? fmtJson(pageExceptions) : '无'));
    out('  console.error  (' + consoleErrors.length + '): ' + (consoleErrors.length ? fmtJson(consoleErrors) : '无'));
    out('');
    out('附：原始采样数据（JSON）');
    for (const r of results) {
        if (r.raw === null) continue;
        out('---- ' + r.id + ' ----');
        let rawStr = fmtJson(r.raw);
        if (rawStr.length > 6000) rawStr = rawStr.slice(0, 6000) + '\n…（截断）';
        out(rawStr);
    }
    out('');

    fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
    fs.writeFileSync(REPORT_FILE, lines.join('\n') + '\n', 'utf8');
    console.log('');
    console.log('汇总: PASS ' + nP + ' / FAIL ' + nF + '  (共 ' + results.length + ' 项)');
    console.log('报告已写入: ' + REPORT_FILE);
    process.exitCode = nF > 0 ? 1 : 0;
}

let __child = null;
let __profileDir = null;
let __server = null;

function cleanupEnv() {
    try { if (__server) __server.close(); } catch (e) { /* ignore */ }
    try { if (__child && __child.exitCode === null) __child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    try { if (__profileDir) fs.rmSync(__profileDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

main().catch((err) => {
    console.error('行为验证执行失败: ' + (err && err.stack ? err.stack : err));
    cleanupEnv();
    process.exitCode = 2;
});
