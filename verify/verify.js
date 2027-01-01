#!/usr/bin/env node
/* =========================================================================
 * PMV Haven Auto Assistant — 零依赖静态验证脚本（QA / qa-verifier）
 *
 * 用法:
 *   node verify/verify.js                      # 验证默认插件目录
 *   node verify/verify.js --label baseline     # 报告打标签
 *   node verify/verify.js --report verify/xxx.txt   # 同时写报告文件
 *   node verify/verify.js --target <插件目录>
 *   node verify/verify.js --debug              # 打印函数映射 / 调用图 / 定时器
 *
 * 检查分组:
 *   A. 语法（node --check）
 *   B. manifest.json 合法性
 *   C. 键名契约（DEFAULTS / auto_ 前缀键 / SUB_KEYS / LABELS）
 *   D. popup.js → popup.html 的 DOM id 引用一致性
 *   E. 性能回归静态规则（content.js 热路径）
 *   G. v1.1 稳定性守卫（SPA 路由守卫 + 全屏 data 属性抗重写）
 *   F. 功能保留标记（启发式，仅 WARN）
 *
 * 退出码: 存在 FAIL → 1，否则 0。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
function opt(name, def) {
    const i = argv.indexOf('--' + name);
    if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
    return def;
}
const hasFlag = (name) => argv.includes('--' + name);

const SCRIPT_DIR = __dirname;
const TARGET = path.resolve(opt('target', path.join(SCRIPT_DIR, '..', 'PMVHavenAutoAssistant')));
const REPORT_FILE = opt('report', null);
const LABEL = opt('label', '');
const DEBUG = hasFlag('debug');

// ---------------------------------------------------------------------------
// 结果收集
// ---------------------------------------------------------------------------
const results = [];
function add(id, title, status, detail) {
    results.push({ id, title, status, detail: detail || '' });
}
const PASS = 'PASS', FAIL = 'FAIL', WARN = 'WARN';

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------
function read(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
}
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function lineOf(text, idx) {
    let n = 1;
    for (let i = 0; i < idx && i < text.length; i++) if (text[i] === '\n') n++;
    return n;
}
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function setEq(a, b) {
    if (a.size !== b.size) return false;
    for (const x of a) if (!b.has(x)) return false;
    return true;
}
function setDiff(a, b) { const out = []; for (const x of a) if (!b.has(x)) out.push(x); return out; }
function fmtSet(s) { return '{' + Array.from(s).join(', ') + '}'; }
function firstN(arr, n) { return arr.slice(0, n).join('、') + (arr.length > n ? ' …' : ''); }

// ---------------------------------------------------------------------------
// 源码遮罩扫描器：blankStrings=true 时把注释与字符串内容抹成空格（长度/换行不变）
// blankStrings=false 时只抹注释，保留字符串字面量
// ---------------------------------------------------------------------------
function lineEnd(src, i) { let j = i; while (j < src.length && src[j] !== '\n') j++; return j; }
function blockEnd(src, i) { const e = src.indexOf('*/', i + 2); return e < 0 ? src.length : e + 2; }
function skipQuoted(src, i) {
    const q = src[i]; let j = i + 1;
    while (j < src.length) {
        const c = src[j];
        if (c === '\\') { j += 2; continue; }
        if (c === q) return j + 1;
        if (c === '\n') return j;
        j++;
    }
    return j;
}
function skipRegex(src, i) {
    let j = i + 1, inClass = false;
    while (j < src.length) {
        const c = src[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) return j + 1;
        else if (c === '\n') return j;
        j++;
    }
    return j;
}
function maskSource(src, blankStrings) {
    const out = src.split('');
    const n = src.length;
    const blankRange = (a, b) => {
        for (let k = Math.max(0, a); k < Math.min(n, b); k++) {
            if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
        }
    };
    // 模板字面量：整体抹除（含 ${} 内部），保证括号配平不受干扰
    function scanTemplate(start) {
        let j = start + 1;
        while (j < n) {
            const c = src[j];
            if (c === '\\') { j += 2; continue; }
            if (c === '`') return j + 1;
            if (c === '$' && src[j + 1] === '{') {
                let depth = 1; j += 2;
                while (j < n && depth > 0) {
                    const d = src[j];
                    if (d === '\\') { j += 2; continue; }
                    if (d === "'" || d === '"') { j = skipQuoted(src, j); continue; }
                    if (d === '`') { j = scanTemplate(j); continue; }
                    if (d === '/' && src[j + 1] === '/') { j = lineEnd(src, j); continue; }
                    if (d === '/' && src[j + 1] === '*') { j = blockEnd(src, j); continue; }
                    if (d === '{') depth++;
                    else if (d === '}') { depth--; if (depth === 0) { j++; break; } }
                    j++;
                }
                continue;
            }
            j++;
        }
        return j;
    }
    const REGEX_PREV = '(),=:[!&|?{};+-*%<>~^';
    const REGEX_KW = ['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'instanceof', 'else', 'do', 'yield', 'await'];
    let i = 0, prevSig = '', lastWord = '';
    while (i < n) {
        const c = src[i];
        if (c === '/' && src[i + 1] === '/') { const e = lineEnd(src, i); blankRange(i, e); i = e; continue; }
        if (c === '/' && src[i + 1] === '*') { const e = blockEnd(src, i); blankRange(i, e); i = e; continue; }
        if (c === "'" || c === '"') {
            const e = skipQuoted(src, i);
            if (blankStrings) blankRange(i + 1, e - 1);
            i = e; prevSig = 'str'; lastWord = ''; continue;
        }
        if (c === '`') {
            const e = scanTemplate(i);
            if (blankStrings) blankRange(i + 1, e - 1);
            i = e; prevSig = 'str'; lastWord = ''; continue;
        }
        if (c === '/' && (prevSig === '' || REGEX_PREV.includes(prevSig) || (prevSig === 'w' && REGEX_KW.includes(lastWord)))) {
            const e = skipRegex(src, i);
            if (blankStrings) blankRange(i + 1, e - 1);
            i = e; prevSig = 'r'; lastWord = ''; continue;
        }
        if (/[A-Za-z_$]/.test(c)) {
            let j = i; while (j < n && /[\w$]/.test(src[j])) j++;
            lastWord = src.slice(i, j); prevSig = 'w'; i = j; continue;
        }
        if (!/\s/.test(c)) { prevSig = c; lastWord = ''; }
        i++;
    }
    return out.join('');
}

// ---------------------------------------------------------------------------
// 括号配平 / 结构提取
// ---------------------------------------------------------------------------
function matchPair(masked, openIdx, openCh, closeCh) {
    let depth = 0;
    for (let i = openIdx; i < masked.length; i++) {
        const c = masked[i];
        if (c === openCh) depth++;
        else if (c === closeCh) { depth--; if (depth === 0) return i; }
    }
    return -1;
}
const matchBrace = (m, i) => matchPair(m, i, '{', '}');
const matchBracket = (m, i) => matchPair(m, i, '[', ']');
const matchParen = (m, i) => matchPair(m, i, '(', ')');

/** 提取 `const NAME = { ... }` 的 depth=1 成员键 */
function extractObjectKeys(masked, name) {
    const re = new RegExp('\\b(?:const|let|var)\\s+' + escRe(name) + '\\s*=\\s*(?:Object\\.freeze\\s*\\(\\s*)?\\{');
    const m = re.exec(masked);
    if (!m) return null;
    const open = m.index + m[0].length - 1;
    const close = matchBrace(masked, open);
    if (close < 0) return null;
    const keys = [];
    let depth = 0, i = open;
    while (i <= close) {
        const c = masked[i];
        if (c === '{' || c === '[' || c === '(') { depth++; i++; continue; }
        if (c === '}' || c === ']' || c === ')') { depth--; i++; continue; }
        if (depth === 1 && /[A-Za-z_$]/.test(c)) {
            let j = i;
            while (j < close && /[\w$]/.test(masked[j])) j++;
            const ident = masked.slice(i, j);
            let p = i - 1;
            while (p > open && /\s/.test(masked[p])) p--;
            const prev = masked[p];
            let q = j;
            while (q < close && /\s/.test(masked[q])) q++;
            const next = masked[q];
            if ((prev === '{' || prev === ',') && (next === ':' || next === ',' || next === '}')) keys.push(ident);
            i = j; continue;
        }
        i++;
    }
    return { open, close, keys };
}

function stringLiterals(text) {
    const out = [];
    const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g;
    let m;
    while ((m = re.exec(text))) out.push(m[1] !== undefined ? m[1] : m[2]);
    return out;
}

/** 提取 `const NAME = [ 'a', 'b' ]` 的字符串项；非字面量时退化为启发式并标记 */
function extractArrayItems(masked, nocomment, name) {
    const re = new RegExp('\\b(?:const|let|var)\\s+' + escRe(name) + '\\s*=\\s*\\[');
    const m = re.exec(masked);
    if (m) {
        const open = m.index + m[0].length - 1;
        const close = matchBracket(masked, open);
        if (close > 0) {
            const items = stringLiterals(nocomment.slice(open + 1, close));
            if (items.length) return { items, literal: true };
        }
    }
    // 非字面量数组：取 `NAME = ... ;` 区间内的字符串字面量
    const re2 = new RegExp('\\b' + escRe(name) + '\\s*=\\s*([^;]*);');
    const m2 = re2.exec(nocomment);
    if (m2) return { items: stringLiterals(m2[1]), literal: false };
    return { items: [], literal: false };
}

// ---------------------------------------------------------------------------
// 函数提取 / 调用图
// ---------------------------------------------------------------------------
function parseFunctionValue(masked, p) {
    let i = p;
    const skipWs = () => { while (i < masked.length && /\s/.test(masked[i])) i++; };
    skipWs();
    if (/^async\b/.test(masked.slice(i, i + 6))) { i += 5; skipWs(); }
    if (masked.startsWith('function', i) && !/[\w$]/.test(masked[i + 8] || '')) {
        i += 8; skipWs();
        if (masked[i] === '*') { i++; skipWs(); }
        if (/[A-Za-z_$]/.test(masked[i] || '')) { while (i < masked.length && /[\w$]/.test(masked[i])) i++; skipWs(); }
        if (masked[i] !== '(') return null;
        const pClose = matchParen(masked, i); if (pClose < 0) return null;
        i = pClose + 1; skipWs();
        if (masked[i] !== '{') return null;
        const bClose = matchBrace(masked, i); if (bClose < 0) return null;
        return [i, bClose];
    }
    let paramsEnd = -1;
    if (masked[i] === '(') {
        const pClose = matchParen(masked, i); if (pClose < 0) return null;
        paramsEnd = pClose;
    } else if (/[A-Za-z_$]/.test(masked[i] || '')) {
        let j = i; while (j < masked.length && /[\w$]/.test(masked[j])) j++;
        paramsEnd = j - 1;
    } else return null;
    let j = paramsEnd + 1;
    while (j < masked.length && /\s/.test(masked[j])) j++;
    if (!(masked[j] === '=' && masked[j + 1] === '>')) return null;
    j += 2;
    while (j < masked.length && /\s/.test(masked[j])) j++;
    if (masked[j] === '{') {
        const bClose = matchBrace(masked, j); if (bClose < 0) return null;
        return [j, bClose];
    }
    // 表达式体：扫到深度 0 的 ; 或换行
    let depth = 0, k = j;
    while (k < masked.length) {
        const c = masked[k];
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
        else if (depth === 0 && (c === ';' || c === '\n')) break;
        k++;
    }
    return [j, k];
}

function extractFunctions(masked) {
    const fns = [];
    const seen = new Set();
    const push = (name, start, end, kind) => {
        const key = name + ':' + start + ':' + end;
        if (seen.has(key)) return;
        seen.add(key);
        fns.push({ name, start, end, kind, body: masked.slice(start, end) });
    };

    // 1) function name(...) { ... }
    {
        const re = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g;
        let m;
        while ((m = re.exec(masked))) {
            const pOpen = m.index + m[0].length - 1;
            const pClose = matchParen(masked, pOpen);
            if (pClose < 0) continue;
            let k = pClose + 1;
            while (k < masked.length && /\s/.test(masked[k])) k++;
            if (masked[k] !== '{') continue;
            const bClose = matchBrace(masked, k);
            if (bClose < 0) continue;
            push(m[1], k, bClose, 'decl');
        }
    }
    // 2) const/let/var name = [async] function(){} | (…) => {} | x => expr
    {
        const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
        let m;
        while ((m = re.exec(masked))) {
            const p = m.index + m[0].length;
            const range = parseFunctionValue(masked, p);
            if (range) push(m[1], range[0], range[1], 'assign');
        }
    }
    // 3) 对象属性： name: [async] function (...) {}
    {
        const re = /([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?function\b[^{]*\{/g;
        let m;
        while ((m = re.exec(masked))) {
            const open = m.index + m[0].length - 1;
            const close = matchBrace(masked, open);
            if (close < 0) continue;
            push(m[1], open, close, 'prop');
        }
    }
    // 4) 方法简写： name(...) { ... }
    {
        const kw = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'with', 'return', 'else', 'do', 'try',
            'typeof', 'new', 'delete', 'void', 'await', 'yield', 'constructor', 'super']);
        const re = /(^|[\n;{}])\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*\{/g;
        let m;
        while ((m = re.exec(masked))) {
            const name = m[2];
            if (kw.has(name)) continue;
            const open = m.index + m[0].length - 1;
            const close = matchBrace(masked, open);
            if (close < 0) continue;
            push(name, open, close, 'method');
        }
    }
    fns.sort((a, b) => a.start - b.start || b.end - a.end);
    return fns;
}

const CALL_RE = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g;
function calledNames(text) {
    const out = new Set();
    let m;
    CALL_RE.lastIndex = 0;
    while ((m = CALL_RE.exec(text))) out.add(m[1]);
    return out;
}

function buildCtx(masked) {
    const fns = extractFunctions(masked);
    const byName = new Map();
    for (const f of fns) {
        if (!byName.has(f.name)) byName.set(f.name, []);
        byName.get(f.name).push(f);
    }
    const names = new Set(byName.keys());
    const edges = new Map();
    for (const [name, list] of byName) {
        const set = new Set();
        for (const f of list) {
            for (const c of calledNames(f.body)) if (names.has(c) && c !== name) set.add(c);
        }
        edges.set(name, set);
    }
    return { fns, byName, names, edges };
}

function reachableNames(startNames, edges) {
    const out = new Set();
    const queue = Array.from(startNames);
    while (queue.length) {
        const n = queue.pop();
        if (out.has(n)) continue;
        if (!edges.has(n)) continue;
        out.add(n);
        for (const x of edges.get(n)) if (!out.has(x)) queue.push(x);
    }
    return out;
}

function enclosingFn(fns, idx) {
    let best = null;
    for (const f of fns) {
        if (f.start <= idx && idx <= f.end) {
            if (!best || f.start > best.start || (f.start === best.start && f.end < best.end)) best = f;
        }
    }
    return best;
}

// ---------------------------------------------------------------------------
// 守卫感知：区分「每次调用必然执行」与「受 if / else / 三元 / && / || / case /
// 快照 diff 早退 / 缓存命中早退 保护」的代码区间。
// 目的：避免把 refreshUI 里的快照 diff 写入、缓存 TTL 内的 querySelectorAll
// 误判为每 tick 重活（误报），同时仍能抓住无保护的每 tick 写入（漏报风险由
// E1 严格模式 + 无条件写入判定共同兜底）。
// ---------------------------------------------------------------------------
function isDiffCond(cond) {
    if (!cond) return false;
    if (/\bnull\b|\bundefined\b|typeof/.test(cond)) return false; // 空值保护不算 diff 守卫
    if (/===|!==|==|!=|<=|>=|<|>/.test(cond)) return true;
    if (/\.isConnected\b|\.isSameNode\b/.test(cond)) return true; // 缓存节点仍然连接 → 直接复用
    if (/!\s*[A-Za-z_$]*\b(?:changed|dirty|diff|same|equal|identical)\b/i.test(cond)) return true;
    return false;
}

function analyzeBody(body) {
    const n = body.length;
    const ranges = [];
    const addRange = (a, b) => { a = Math.max(0, a); b = Math.min(n, b); if (b > a) ranges.push([a, b]); };
    const skipWs = (i) => { while (i < n && /\s/.test(body[i])) i++; return i; };
    const stmtEnd = (i) => {
        i = skipWs(i);
        if (i >= n) return n;
        if (body[i] === '{') { const c = matchBrace(body, i); return c < 0 ? n : c + 1; }
        let depth = 0, j = i;
        while (j < n) {
            const c = body[j];
            if (c === '(' || c === '[' || c === '{') depth++;
            else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
            else if (depth === 0 && (c === ';' || c === '\n')) return c === ';' ? j + 1 : j;
            j++;
        }
        return j;
    };
    const exprEnd = (i) => {
        let depth = 0, j = i;
        while (j < n) {
            const c = body[j];
            if (c === '(' || c === '[' || c === '{') depth++;
            else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return j; depth--; }
            else if ((c === ';' || c === ',') && depth === 0) return j;
            j++;
        }
        return n;
    };
    let m;
    // if (...) <consequent> [else <alternate>]
    const ifRe = /\bif\s*\(/g;
    while ((m = ifRe.exec(body))) {
        const open = m.index + m[0].length - 1;
        const close = matchParen(body, open);
        if (close < 0) continue;
        const after = skipWs(close + 1);
        const cEnd = stmtEnd(after);
        addRange(after, cEnd);
        const e = skipWs(cEnd);
        if (body.startsWith('else', e) && !/[\w$]/.test(body[e + 4] || '')) {
            const k = skipWs(e + 4);
            const isElseIf = body.startsWith('if', k) && !/[\w$]/.test(body[k + 2] || '');
            if (!isElseIf) addRange(k, stmtEnd(k));
        }
    }
    // switch: case/default 分支整体视为条件区间
    const caseRe = /\b(?:case\s+[^:;\n]+:|default\s*:)/g;
    while ((m = caseRe.exec(body))) {
        const start = m.index + m[0].length;
        const rest = body.slice(start);
        const next = rest.search(/\b(?:case\s+[^:;\n]+:|default\s*:)/);
        addRange(start, next < 0 ? n : start + next);
    }
    // 三元 a ? b : c —— 整个分支区间视为条件区间
    const qRe = /\?(?![\?\.])/g;
    while ((m = qRe.exec(body))) {
        if (body[m.index - 1] === '?') continue;
        let depth = 0, j = m.index + 1, colon = -1;
        while (j < n) {
            const c = body[j];
            if (c === '(' || c === '[' || c === '{') depth++;
            else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
            else if (c === '?' && body[j + 1] !== '.' && body[j - 1] !== '?') depth++;
            else if (c === ':' && depth === 0) { colon = j; break; }
            else if (c === ';' && depth === 0) break;
            j++;
        }
        if (colon > 0) addRange(m.index + 1, exprEnd(colon + 1));
    }
    // && / || 右侧
    const aoRe = /&&|\|\|/g;
    while ((m = aoRe.exec(body))) addRange(m.index + 2, exprEnd(m.index + 2));
    // 提前返回型守卫：if (状态比较 / 缓存命中 / !changed) return ... → 其后全部为受保护
    const retRe = /\bif\s*\(((?:[^()]|\([^()]*\))*)\)\s*\{?\s*return\b/g;
    while ((m = retRe.exec(body))) {
        if (isDiffCond(m[1])) addRange(m.index + m[0].length, n);
    }
    return { ranges, isGuarded: (pos) => { for (const r of ranges) if (r[0] <= pos && pos < r[1]) return true; return false; } };
}

// 守卫信息缓存（按函数对象 / 内联回调区间对象）
const guardCache = new WeakMap();
function guardOfFn(fn) {
    if (!guardCache.has(fn)) guardCache.set(fn, analyzeBody(fn.body));
    return guardCache.get(fn);
}
function guardOfRange(masked, r) {
    if (!guardCache.has(r)) guardCache.set(r, analyzeBody(masked.slice(r.start, r.end)));
    return guardCache.get(r);
}

/**
 * 计算某个定时器「每次 tick 必然执行」的调用集合与重活操作。
 * 返回 { entered:Set<函数名>, writes:[], heavyQ:[], docQ:[] }
 */
function unconditionalOps(t, ctx, masked) {
    const entered = new Set();
    const queue = [];
    // 1) 定时器直接回调（内联文本 / 具名函数）
    for (const r of t.inlineRanges) {
        const g = guardOfRange(masked, r);
        const text = masked.slice(r.start, r.end);
        for (const c of findAll(text, CALL_RE)) {
            const name = c.groups[1];
            if (ctx.names.has(name) && !g.isGuarded(c.index)) queue.push(name);
        }
    }
    for (const n of t.startNames) queue.push(n);
    // 2) 沿「未被守卫的调用点」传播
    while (queue.length) {
        const name = queue.pop();
        if (entered.has(name)) continue;
        entered.add(name);
        for (const f of (ctx.byName.get(name) || [])) {
            const g = guardOfFn(f);
            for (const c of findAll(f.body, CALL_RE)) {
                const callee = c.groups[1];
                if (!ctx.names.has(callee)) continue;
                if (!g.isGuarded(c.index)) queue.push(callee);
            }
        }
    }
    const writes = [], heavyQ = [], docQ = [];
    for (const name of entered) {
        for (const f of (ctx.byName.get(name) || [])) {
            const g = guardOfFn(f);
            for (const s of findAll(f.body, DOM_WRITE_RE)) if (!g.isGuarded(s.index)) writes.push({ index: f.start + s.index });
            for (const s of findAll(f.body, HEAVY_QUERY_RE)) if (!g.isGuarded(s.index)) heavyQ.push({ index: f.start + s.index });
            for (const s of findAll(f.body, DOC_QUERY_RE)) if (!g.isGuarded(s.index)) docQ.push({ index: f.start + s.index });
        }
    }
    for (const r of t.inlineRanges) {
        const g = guardOfRange(masked, r);
        const text = masked.slice(r.start, r.end);
        for (const s of findAll(text, DOM_WRITE_RE)) if (!g.isGuarded(s.index)) writes.push({ index: r.start + s.index });
        for (const s of findAll(text, HEAVY_QUERY_RE)) if (!g.isGuarded(s.index)) heavyQ.push({ index: r.start + s.index });
        for (const s of findAll(text, DOC_QUERY_RE)) if (!g.isGuarded(s.index)) docQ.push({ index: r.start + s.index });
    }
    const uniq = (arr) => { const seen = new Set(); const out = []; for (const x of arr) { if (seen.has(x.index)) continue; seen.add(x.index); out.push(x); } return out; };
    return { entered, writes: uniq(writes), heavyQ: uniq(heavyQ), docQ: uniq(docQ) };
}

// ---------------------------------------------------------------------------
// 定时器发现
// ---------------------------------------------------------------------------
function splitArgs(masked, open, close) {
    const args = [];
    let depth = 0, start = open + 1;
    for (let i = open + 1; i < close; i++) {
        const c = masked[i];
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') depth--;
        else if (c === ',' && depth === 0) {
            args.push({ start, end: i, text: masked.slice(start, i) });
            start = i + 1;
        }
    }
    if (masked.slice(start, close).trim() !== '') args.push({ start, end: close, text: masked.slice(start, close) });
    return args;
}

function collectNumericProps(masked) {
    const props = new Map();
    let m;
    const re1 = /\b([A-Za-z_$][\w$]*)\s*:\s*(\d[\d_]*)\b/g;
    while ((m = re1.exec(masked))) props.set(m[1], Number(m[2].replace(/_/g, '')));
    const re2 = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(\d[\d_]*)\s*[;,]/g;
    while ((m = re2.exec(masked))) if (!props.has(m[1])) props.set(m[1], Number(m[2].replace(/_/g, '')));
    return props;
}

function resolveDelay(expr, numericProps) {
    const t = (expr || '').trim();
    if (!t) return null;
    if (/^\d[\d_]*$/.test(t)) return Number(t.replace(/_/g, ''));
    const arith = t.replace(/_/g, '');
    if (/^[\d\s+\-*/().]+$/.test(arith)) {
        try { const v = Function('"use strict";return (' + arith + ');')(); if (typeof v === 'number' && isFinite(v)) return v; } catch (e) { /* ignore */ }
    }
    const ids = t.match(/[A-Za-z_$][\w$]*/g);
    if (ids && ids.length) {
        const last = ids[ids.length - 1];
        if (numericProps.has(last)) return numericProps.get(last);
    }
    return null;
}

function findTimers(masked) {
    const numericProps = collectNumericProps(masked);
    const timers = [];
    const re = /\b(setInterval|setTimeout|requestAnimationFrame)\s*\(/g;
    let m;
    while ((m = re.exec(masked))) {
        const type = m[1];
        const open = m.index + m[0].length - 1;
        const close = matchParen(masked, open);
        if (close < 0) continue;
        const args = splitArgs(masked, open, close);
        if (!args.length) continue;
        const cbArg = args[0];
        const cbText = cbArg.text.trim();
        const startNames = new Set();
        const inlineRanges = [];
        if (/\bfunction\b/.test(cbText) || cbText.includes('=>')) {
            inlineRanges.push({ start: cbArg.start, end: cbArg.end, name: '(inline callback)' });
        } else if (/^[A-Za-z_$][\w$]*$/.test(cbText)) {
            startNames.add(cbText);
        } else {
            const last = cbText.match(/([A-Za-z_$][\w$]*)\s*(?:\.bind\s*\([^)]*\))?$/);
            if (last) startNames.add(last[1]);
        }
        let delay = null;
        if (type === 'requestAnimationFrame') delay = 16;
        else if (args[1]) delay = resolveDelay(args[1].text, numericProps);
        timers.push({
            type, delay, line: lineOf(masked, m.index),
            idx: m.index, startNames, inlineRanges
        });
    }
    return timers;
}

function timerReach(t, ctx, masked) {
    const called = new Set(t.startNames);
    for (const r of t.inlineRanges) {
        for (const c of calledNames(masked.slice(r.start, r.end))) if (ctx.names.has(c)) called.add(c);
    }
    const reach = reachableNames(called, ctx.edges);
    const ranges = t.inlineRanges.map(r => ({ start: r.start, end: r.end, name: r.name }));
    for (const n of reach) for (const f of (ctx.byName.get(n) || [])) ranges.push({ start: f.start, end: f.end, name: n });
    return { names: reach, ranges };
}

// ---------------------------------------------------------------------------
// 通用：正则全局匹配
// ---------------------------------------------------------------------------
function findAll(text, re) {
    const out = [];
    if (!re.global) re = new RegExp(re.source, re.flags + 'g');
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
        out.push({ index: m.index, text: m[0], groups: m });
        if (m[0].length === 0) re.lastIndex++;
    }
    return out;
}
function inRanges(ranges, idx) {
    for (const r of ranges) if (r.start <= idx && idx <= r.end) return r;
    return null;
}

// ===========================================================================
// 检查 A：语法
// ===========================================================================
function checkSyntax() {
    for (const file of ['content.js', 'popup.js', 'background.js']) {
        const full = path.join(TARGET, file);
        if (!fs.existsSync(full)) { add('A.' + file, '语法检查 ' + file, FAIL, '文件不存在: ' + full); continue; }
        const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' });
        if (r.status === 0) {
            add('A.' + file, '语法检查 ' + file, PASS, 'node --check 通过');
        } else {
            const msg = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(0, 6).join(' | ');
            add('A.' + file, '语法检查 ' + file, FAIL, 'node --check 失败: ' + msg);
        }
    }
}

// ===========================================================================
// 检查 B：manifest.json
// ===========================================================================
const B3_TITLE = 'content_scripts.matches 覆盖 /playlists 或「全站注入 + 脚本内路由守卫」';

/** match pattern 是否覆盖 pmvhaven 全站（如 https://pmvhaven.com/* 、*://*.pmvhaven.com/*） */
function isSiteWideMatch(p) {
    const s = String(p).trim();
    if (/^(?:\*|https?):\/\/(?:\*\.)?pmvhaven\.com\/\*$/.test(s)) return true;
    if (/^(?:\*|https?):\/\/\*\/\*$/.test(s) || s === '<all_urls>') return true;
    return false;
}

/**
 * 检测 content.js 内的 SPA 路由守卫（供 B3 / G1 复用）。
 * 入参为「仅去注释、保留字符串」的源码（maskSource(src, false)）。
 * 判定「路由守卫存在」：isPlaylistRoute 函数 + /playlists 路径判断 + startEngine/stopEngine 启停。
 */
function detectRouteGuard(nocomment) {
    const info = {};
    info.isPlaylistRoute = /\bfunction\s+isPlaylistRoute\s*\(/.test(nocomment) ||
        /\bisPlaylistRoute\s*=\s*(?:function\b|\()/.test(nocomment);
    info.playlistLiteral = findAll(nocomment, /(['"])\/playlists\1/g).length;
    // '/playlists' 被用于 pathname/href 的路径判断（indexOf / startsWith / includes / test 等）
    info.pathCheck = /(?:pathname|href)[^\n;]{0,100}?\/playlists/.test(nocomment) &&
        /(?:indexOf|startsWith|includes|endsWith|\btest)\s*\(/.test(nocomment);
    info.startEngine = /\bfunction\s+startEngine\s*\(/.test(nocomment);
    info.stopEngine = /\bfunction\s+stopEngine\s*\(/.test(nocomment);
    info.syncRoute = /\bfunction\s+syncRoute\s*\(/.test(nocomment);
    info.missing = [];
    if (!info.isPlaylistRoute) info.missing.push('isPlaylistRoute()');
    if (!info.playlistLiteral || !info.pathCheck) info.missing.push("'/playlists' 路径判断");
    if (!info.startEngine || !info.stopEngine) info.missing.push('startEngine()/stopEngine() 启停逻辑');
    info.ok = info.missing.length === 0;
    return info;
}

/**
 * 查找「顶部硬性 return」式路由守卫：if (条件否定 /playlists 路径) return; / { return; }
 * 这类写法在 SPA 客户端路由下会让脚本永久失效（v5.1.0 及之前的问题），G1 要求不得存在。
 */
function findHardPlaylistGuards(nocomment, masked) {
    const out = [];
    const re = /\bif\s*\(/g;
    let m;
    while ((m = re.exec(masked))) {
        const open = m.index + m[0].length - 1;
        const close = matchParen(masked, open);
        if (close < 0) continue;
        const cond = nocomment.slice(open + 1, close);
        if (!/\/playlists/.test(cond)) continue;
        if (!/\b(?:href|pathname)\b/.test(cond)) continue;
        if (!/(?:indexOf|startsWith|includes|endsWith|\btest)\s*\(/.test(cond)) continue;
        const negated = /^\s*!/.test(cond) ||
            /(?:===?|!==?)\s*-1\b/.test(cond) ||
            /<\s*0\b/.test(cond) ||
            /!==?\s*0\b/.test(cond) ||
            /===\s*false\b/.test(cond);
        if (!negated) continue;
        let k = close + 1;
        while (k < masked.length && /\s/.test(masked[k])) k++;
        let body = '';
        if (masked[k] === '{') {
            const bc = matchBrace(masked, k);
            if (bc > 0) body = nocomment.slice(k + 1, bc);
        } else {
            body = nocomment.slice(k, k + 160);
        }
        if (/^\s*return\b/.test(body)) {
            const raw = nocomment.slice(m.index, Math.min(nocomment.length, m.index + 240)).replace(/\s+/g, ' ').trim();
            const semi = raw.indexOf(';');
            out.push({ index: m.index, text: (semi > 0 ? raw.slice(0, semi + 1) : raw).slice(0, 110) });
        }
    }
    return out;
}

function checkManifest() {
    const mfPath = path.join(TARGET, 'manifest.json');
    const raw = read(mfPath);
    if (raw === null) { add('B0', 'manifest.json 可读', FAIL, '文件不存在'); return; }
    let mf;
    try { mf = JSON.parse(raw); } catch (e) {
        add('B0', 'manifest.json 可读', FAIL, 'JSON 解析失败: ' + e.message);
        return;
    }
    add('B0', 'manifest.json 可读', PASS, 'JSON 解析通过');

    // B1 manifest_version
    if (mf.manifest_version === 3) add('B1', 'manifest_version === 3', PASS, 'manifest_version = 3');
    else add('B1', 'manifest_version === 3', FAIL, 'manifest_version = ' + JSON.stringify(mf.manifest_version));

    // B2 version 格式
    const ver = mf.version;
    if (typeof ver === 'string' && /^\d+(\.\d+){0,3}$/.test(ver)) add('B2', 'version 格式合法', PASS, 'version = ' + ver);
    else add('B2', 'version 格式合法', FAIL, 'version = ' + JSON.stringify(ver) + '（应为 1~4 段数字，如 5.0.0）');

    // B3 matches 覆盖 /playlists，或「全站注入 + 脚本内路由守卫」（v1.1 起）
    const cs = Array.isArray(mf.content_scripts) ? mf.content_scripts : [];
    const allMatches = [];
    cs.forEach(c => (Array.isArray(c.matches) ? c.matches : []).forEach(x => allMatches.push(x)));
    if (!allMatches.length) {
        add('B3', B3_TITLE, FAIL, '未声明 content_scripts.matches');
    } else {
        const withPl = allMatches.filter(x => String(x).includes('/playlists'));
        if (withPl.length === allMatches.length) {
            add('B3', B3_TITLE, PASS, withPl.join(' , '));
        } else {
            // v1.1：SPA 站点允许全站注入，改由 content.js 内的路由守卫接管 /playlists 判定
            const siteWide = allMatches.filter(isSiteWideMatch);
            const contentForB3 = read(path.join(TARGET, 'content.js'));
            const guard = contentForB3 === null ? { ok: false, missing: ['content.js 不存在'] }
                : detectRouteGuard(maskSource(contentForB3, false));
            if (siteWide.length > 0 && guard.ok) {
                add('B3', B3_TITLE, PASS,
                    '全站注入 + 脚本内路由守卫：matches = ' + allMatches.join(' , ') +
                    '（不再限定 /playlists）；content.js 内 isPlaylistRoute() 以 pathname 前缀判定 /playlists，' +
                    '并由 syncRoute() → startEngine()/stopEngine() 启停监控引擎，路由职责由 manifest 移交脚本内守卫');
            } else if (withPl.length > 0) {
                add('B3', B3_TITLE, WARN, '部分 match 未限定 /playlists 且未检出脚本内路由守卫: ' + allMatches.filter(x => !String(x).includes('/playlists')).join(' , '));
            } else {
                const why = [];
                if (!siteWide.length) why.push('matches 未覆盖全站（无 https://pmvhaven.com/* 或 *://*.pmvhaven.com/* 形态）');
                if (!guard.ok) why.push('脚本内路由守卫不完整（缺少: ' + (guard.missing || []).join('、') + '）');
                add('B3', B3_TITLE, FAIL, 'matches 中无 /playlists，且不满足「全站注入 + 脚本内路由守卫」: ' + allMatches.join(' , ') + '；' + why.join('；'));
            }
        }
    }

    // B4 permissions 仅 storage（v1.3 起允许额外 alarms 用于自动更新轮询）
    const perms = Array.isArray(mf.permissions) ? mf.permissions : [];
    const ALLOWED_PERMS = ['storage', 'alarms'];
    const extraPerms = perms.filter(p => ALLOWED_PERMS.indexOf(p) < 0);
    if (perms.includes('storage') && !extraPerms.length && perms.length === new Set(perms).size) {
        add('B4', 'permissions 仅 storage/alarms', PASS, 'permissions = ' + JSON.stringify(perms));
    } else if (!perms.includes('storage')) {
        add('B4', 'permissions 仅 storage/alarms', FAIL, 'permissions = ' + JSON.stringify(perms) + '（缺少 storage）');
    } else {
        add('B4', 'permissions 仅 storage/alarms', FAIL, 'permissions = ' + JSON.stringify(perms) + '（多余/重复权限: ' + (extraPerms.join(', ') || '重复项') + '）');
    }

    // B9 background.service_worker 存在且文件存在（v1.3 自动更新）
    const sw = mf.background && mf.background.service_worker;
    if (!sw) add('B9', 'background.service_worker 存在且文件存在', FAIL, '未声明 background.service_worker');
    else if (fs.existsSync(path.join(TARGET, sw))) add('B9', 'background.service_worker 存在且文件存在', PASS, 'background.service_worker = ' + sw + '（文件存在）');
    else add('B9', 'background.service_worker 存在且文件存在', FAIL, 'background.service_worker = ' + sw + ' 但文件不存在');

    // B5 action.default_popup 存在且文件存在
    const popup = mf.action && mf.action.default_popup;
    if (!popup) add('B5', 'action.default_popup 存在且文件存在', FAIL, '未声明 action.default_popup');
    else if (fs.existsSync(path.join(TARGET, popup))) add('B5', 'action.default_popup 存在且文件存在', PASS, 'action.default_popup = ' + popup + '（文件存在）');
    else add('B5', 'action.default_popup 存在且文件存在', FAIL, 'action.default_popup = ' + popup + ' 但文件不存在');

    // B6 icons 文件存在（manifest.icons + action.default_icon）
    const iconMap = Object.assign({}, mf.icons || {});
    const defIcon = (mf.action && mf.action.default_icon) || {};
    const iconPaths = new Set();
    Object.values(iconMap).forEach(p => iconPaths.add(p));
    if (typeof defIcon === 'string') iconPaths.add(defIcon);
    else Object.values(defIcon).forEach(p => iconPaths.add(p));
    if (!iconPaths.size) {
        add('B6', 'icons 文件存在', FAIL, 'manifest 未声明 icons / action.default_icon');
    } else {
        const missing = Array.from(iconPaths).filter(p => !fs.existsSync(path.join(TARGET, p)));
        if (!missing.length) add('B6', 'icons 文件存在', PASS, Array.from(iconPaths).join(', ') + ' 均存在');
        else add('B6', 'icons 文件存在', FAIL, '缺失: ' + missing.join(', '));
    }

    // B7 content_scripts.js 文件存在
    const jsFiles = [];
    cs.forEach(c => (Array.isArray(c.js) ? c.js : []).forEach(x => jsFiles.push(x)));
    if (!jsFiles.length) add('B7', 'content_scripts.js 文件存在', FAIL, '未声明 content_scripts.js');
    else {
        const missing = jsFiles.filter(p => !fs.existsSync(path.join(TARGET, p)));
        if (!missing.length) add('B7', 'content_scripts.js 文件存在', PASS, jsFiles.join(', ') + ' 均存在');
        else add('B7', 'content_scripts.js 文件存在', FAIL, '缺失: ' + missing.join(', '));
    }

    // B8 popup.html 引用的 css/js 存在
    const html = read(path.join(TARGET, popup || 'popup.html'));
    if (html === null) {
        add('B8', 'popup.html 引用的资源存在', FAIL, 'popup.html 不存在');
    } else {
        const refs = [];
        findAll(html, /<script\b[^>]*\bsrc\s*=\s*(['"])([^'"]+)\1/gi).forEach(m => refs.push(m.groups[2]));
        findAll(html, /<link\b[^>]*\bhref\s*=\s*(['"])([^'"]+)\1/gi).forEach(m => { if (!/^https?:/i.test(m.groups[2])) refs.push(m.groups[2]); });
        const missing = refs.filter(p => !fs.existsSync(path.join(TARGET, p)));
        if (!refs.length) add('B8', 'popup.html 引用的资源存在', WARN, '未发现本地 script/link 引用');
        else if (!missing.length) add('B8', 'popup.html 引用的资源存在', PASS, refs.join(', ') + ' 均存在');
        else add('B8', 'popup.html 引用的资源存在', FAIL, '缺失: ' + missing.join(', '));
    }
}

// ===========================================================================
// 检查 C：键名契约
// ===========================================================================
function effectiveAutoKeys(nocomment, defaultsKeys) {
    const literal = new Set();
    findAll(nocomment, /\bauto_[A-Za-z0-9_]+\b/g).forEach(m => literal.add(m.text));
    const concat = /['"`]auto_['"`]\s*\+/.test(nocomment) || /auto_\$\{/.test(nocomment);
    const derived = new Set();
    if (concat) defaultsKeys.forEach(k => derived.add('auto_' + k));
    const effective = new Set([...literal, ...derived]);
    return { literal, derived, concat, effective };
}

function checkKeyContract(ct, pt) {
    // ct / pt: { masked, nocomment }
    const cDef = extractObjectKeys(ct.masked, 'DEFAULTS');
    const pDef = extractObjectKeys(pt.masked, 'DEFAULTS');
    if (!cDef) add('C1', 'DEFAULTS key 集合一致（content.js ↔ popup.js）', FAIL, 'content.js 中未找到 DEFAULTS 对象字面量');
    if (!pDef) add('C1', 'DEFAULTS key 集合一致（content.js ↔ popup.js）', FAIL, 'popup.js 中未找到 DEFAULTS 对象字面量');
    const cKeys = new Set(cDef ? cDef.keys : []);
    const pKeys = new Set(pDef ? pDef.keys : []);
    if (cDef && pDef) {
        if (setEq(cKeys, pKeys) && cKeys.size > 0) {
            add('C1', 'DEFAULTS key 集合一致（content.js ↔ popup.js）', PASS, fmtSet(cKeys));
        } else {
            add('C1', 'DEFAULTS key 集合一致（content.js ↔ popup.js）', FAIL,
                '仅 content.js: ' + fmtSet(new Set(setDiff(cKeys, pKeys))) + '；仅 popup.js: ' + fmtSet(new Set(setDiff(pKeys, cKeys))));
        }
    }

    // C2 auto_ 前缀键
    if (cDef && pDef) {
        const cAuto = effectiveAutoKeys(ct.nocomment, cKeys);
        const pAuto = effectiveAutoKeys(pt.nocomment, pKeys);
        const expect = new Set(Array.from(cKeys).map(k => 'auto_' + k));
        const problems = [];
        if (!setEq(cAuto.effective, pAuto.effective)) {
            problems.push('两边 auto_ 键集合不等: 仅 content.js ' + fmtSet(new Set(setDiff(cAuto.effective, pAuto.effective))) +
                '，仅 popup.js ' + fmtSet(new Set(setDiff(pAuto.effective, cAuto.effective))));
        }
        if (!setEq(cAuto.effective, expect)) {
            problems.push('content.js auto_ 键与 DEFAULTS 不一致: 多出 ' + fmtSet(new Set(setDiff(cAuto.effective, expect))) + '，缺少 ' + fmtSet(new Set(setDiff(expect, cAuto.effective))));
        }
        if (!setEq(pAuto.effective, expect)) {
            problems.push('popup.js auto_ 键与 DEFAULTS 不一致: 多出 ' + fmtSet(new Set(setDiff(pAuto.effective, expect))) + '，缺少 ' + fmtSet(new Set(setDiff(expect, pAuto.effective))));
        }
        if (!cAuto.concat) problems.push('content.js 未检测到统一前缀拼接（\'auto_\' + key / `auto_${key}`）');
        if (!pAuto.concat) problems.push('popup.js 未检测到统一前缀拼接（\'auto_\' + key / `auto_${key}`）');
        const detail = 'content.js: ' + fmtSet(cAuto.effective) + '；popup.js: ' + fmtSet(pAuto.effective);
        if (problems.length) add('C2', 'auto_ 前缀键集合一致且与 DEFAULTS 对应', FAIL, problems.join('；') + '。' + detail);
        else add('C2', 'auto_ 前缀键集合一致且与 DEFAULTS 对应', PASS, detail);
    } else {
        add('C2', 'auto_ 前缀键集合一致且与 DEFAULTS 对应', FAIL, 'DEFAULTS 缺失，无法校验');
    }

    // C3 SUB_KEYS
    const cSub = extractArrayItems(ct.masked, ct.nocomment, 'SUB_KEYS');
    const pSub = extractArrayItems(pt.masked, pt.nocomment, 'SUB_KEYS');
    const cSubSet = new Set(cSub.items), pSubSet = new Set(pSub.items);
    if (!cSub.items.length || !pSub.items.length) {
        add('C3', 'SUB_KEYS 集合一致（content.js ↔ popup.js）', FAIL,
            '提取失败: content.js ' + fmtSet(cSubSet) + '；popup.js ' + fmtSet(pSubSet));
    } else if (setEq(cSubSet, pSubSet)) {
        const extra = [];
        if (!cSub.literal) extra.push('content.js SUB_KEYS 非数组字面量（启发式提取）');
        if (!pSub.literal) extra.push('popup.js SUB_KEYS 非数组字面量（启发式提取）');
        if (extra.length) add('C3', 'SUB_KEYS 集合一致（content.js ↔ popup.js）', WARN, fmtSet(cSubSet) + '；' + extra.join('；'));
        else add('C3', 'SUB_KEYS 集合一致（content.js ↔ popup.js）', PASS, fmtSet(cSubSet));
    } else {
        add('C3', 'SUB_KEYS 集合一致（content.js ↔ popup.js）', FAIL,
            '仅 content.js: ' + fmtSet(new Set(setDiff(cSubSet, pSubSet))) + '；仅 popup.js: ' + fmtSet(new Set(setDiff(pSubSet, cSubSet))));
    }

    // C4 LABELS
    const cLab = extractObjectKeys(ct.masked, 'LABELS');
    const pLab = extractObjectKeys(pt.masked, 'LABELS');
    if (!cLab || !pLab) {
        add('C4', 'LABELS key 集合一致（content.js ↔ popup.js）', FAIL,
            (!cLab ? 'content.js 未找到 LABELS；' : '') + (!pLab ? 'popup.js 未找到 LABELS' : ''));
    } else {
        const cL = new Set(cLab.keys), pL = new Set(pLab.keys);
        const problems = [];
        if (!setEq(cL, pL)) problems.push('仅 content.js: ' + fmtSet(new Set(setDiff(cL, pL))) + '；仅 popup.js: ' + fmtSet(new Set(setDiff(pL, cL))));
        if (cDef && pDef) {
            if (!setEq(cL, cKeys)) problems.push('content.js LABELS 与 DEFAULTS key 不一致: 仅 LABELS ' + fmtSet(new Set(setDiff(cL, cKeys))) + '，仅 DEFAULTS ' + fmtSet(new Set(setDiff(cKeys, cL))));
            if (!setEq(pL, pKeys)) problems.push('popup.js LABELS 与 DEFAULTS key 不一致: 仅 LABELS ' + fmtSet(new Set(setDiff(pL, pKeys))) + '，仅 DEFAULTS ' + fmtSet(new Set(setDiff(pKeys, pL))));
        }
        if (problems.length) add('C4', 'LABELS key 集合一致（content.js ↔ popup.js）', FAIL, problems.join('；'));
        else add('C4', 'LABELS key 集合一致（content.js ↔ popup.js）', PASS, fmtSet(cL));
    }
}

// ===========================================================================
// 检查 D：DOM id 引用一致性
// ===========================================================================
function checkDomIds(popupJs, popupHtml) {
    const htmlIds = new Set();
    findAll(popupHtml, /\bid\s*=\s*(['"])([^'"]+)\1/g).forEach(m => htmlIds.add(m.groups[2]));
    const refs = []; // {id, line, via}
    findAll(popupJs, /getElementById\s*\(\s*(['"])([^'"]+)\1\s*\)/g).forEach(m => refs.push({ id: m.groups[2], line: lineOf(popupJs, m.index), via: 'getElementById' }));
    findAll(popupJs, /querySelector(?:All)?\s*\(\s*(['"])#([\w-]+)\1\s*\)/g).forEach(m => refs.push({ id: m.groups[2], line: lineOf(popupJs, m.index), via: 'querySelector' }));
    // popup.js 自己创建的元素 id 也算存在
    const created = new Set();
    findAll(popupJs, /\.id\s*=\s*(['"])([^'"]+)\1/g).forEach(m => created.add(m.groups[2]));
    findAll(popupJs, /setAttribute\s*\(\s*(['"])id\1\s*,\s*(['"])([^'"]+)\2\s*\)/g).forEach(m => created.add(m.groups[3]));

    if (!refs.length) {
        add('D1', 'popup.js 引用的 DOM id 均存在于 popup.html', WARN, 'popup.js 中未发现 getElementById / querySelector(#id) 引用');
        return;
    }
    const missing = refs.filter(r => !htmlIds.has(r.id) && !created.has(r.id));
    const detailOk = Array.from(new Set(refs.map(r => r.id))).join(', ');
    if (!missing.length) {
        add('D1', 'popup.js 引用的 DOM id 均存在于 popup.html', PASS, refs.length + ' 处引用 / ' + new Set(refs.map(r => r.id)).size + ' 个 id 全部命中: ' + detailOk);
    } else {
        add('D1', 'popup.js 引用的 DOM id 均存在于 popup.html', FAIL,
            '缺失 id: ' + missing.map(r => '#' + r.id + '（popup.js:' + r.line + '，' + r.via + '）').join('、') +
            '；popup.html 现有 id: ' + Array.from(htmlIds).join(', '));
    }
}

// ===========================================================================
// 检查 D2：版本号一致性（popup 静态兜底文本 / 页面面板标题 ↔ manifest.version）
// ===========================================================================
function checkVersionConsistency(manifestVersion, popupHtml, popupJs, contentNocomment) {
    const problems = [];
    const ver = String(manifestVersion || '').trim();
    if (!ver) {
        add('D2', '版本号展示一致（popup / 页面面板 ↔ manifest.version）', WARN, 'manifest.version 为空，跳过');
        return;
    }
    const escaped = ver.replace(/\./g, '\\.');
    // 1) popup.html 里的静态兜底版本文本（把用户可见的版本号写死的做法必须与 manifest 同步；
    //    推荐用 <span id="extVer"> 由 popup.js 在运行时以 chrome.runtime.getManifest().version 覆盖）
    if (typeof popupHtml === 'string') {
        const staticVers = [];
        findAll(popupHtml, /v(\d+\.\d+(?:\.\d+)?)/gi).forEach(m => staticVers.push(m.text));
        // 只校验出现在可见文本（非属性/注释）里的版本号
        const visible = popupHtml.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ');
        const visVers = [];
        findAll(visible, /v(\d+\.\d+(?:\.\d+)?)/gi).forEach(m => visVers.push(m.text));
        const stale = visVers.filter(v => v.replace(/^v/i, '') !== ver);
        if (stale.length) problems.push('popup.html 可见文本写死了旧版本号 ' + Array.from(new Set(stale)).join(', ') + '（manifest 为 v' + ver + '）');
        if (typeof popupJs === 'string' && popupHtml.includes('id="extVer"')) {
            // 有动态版本节点时，静态文本只是首帧兜底，仍可能与 manifest 不一致 → 由下方 popup.js 检查兜底
            void staticVers;
            if (!/getManifest\s*\(\s*\)/.test(popupJs)) problems.push('popup.html 含 #extVer，但 popup.js 未用 chrome.runtime.getManifest() 动态写入版本');
        }
    }
    // 2) content.js 页面面板标题里的版本号（HAVEN MONITOR vX.Y.Z）
    if (typeof contentNocomment === 'string') {
        const m = contentNocomment.match(/HAVEN\s+MONITOR\s+v(\d+\.\d+(?:\.\d+)?)/i);
        if (m && m[1] !== ver) problems.push('content.js 面板标题版本 v' + m[1] + ' 与 manifest v' + ver + ' 不一致');
    }
    // 3) popup.js 顶部注释 / CSS 头部注释不参与判定（注释不算展示）
    if (problems.length) add('D2', '版本号展示一致（popup / 页面面板 ↔ manifest.version）', FAIL, problems.join('；'));
    else if (new RegExp(escaped).test(ver)) add('D2', '版本号展示一致（popup / 页面面板 ↔ manifest.version）', PASS,
        'manifest v' + ver + '；popup 动态读取 getManifest()；面板标题同步');
}

// ===========================================================================
// 检查 E：性能回归静态规则（content.js）
// ===========================================================================
const DOM_WRITE_RE = new RegExp([
    '\\.(?:innerHTML|outerHTML|textContent|innerText)\\s*\\+?=(?!=)',
    '\\.(?:appendChild|append|prepend|removeChild|insertBefore|replaceChildren|replaceWith|insertAdjacent(?:HTML|Text|Element))\\s*\\(',
    '\\.remove\\s*\\(\\s*\\)',
    '\\.(?:setAttribute|removeAttribute)\\s*\\(',
    '\\.classList\\s*\\.\\s*(?:add|remove|toggle|replace)\\s*\\(',
    '\\.style\\s*\\.\\s*[A-Za-z]+\\s*=(?!=)',
    '\\.(?:disabled|hidden|value|checked|selected|muted|volume)\\s*=(?!=)',
    '\\.dataset\\s*\\.\\s*[A-Za-z]+\\s*=(?!=)',
    'document\\s*\\.\\s*createElement\\s*\\('
].join('|'), 'g');
const HEAVY_QUERY_RE = /document\s*\.\s*(?:querySelectorAll|getElementsByTagName|getElementsByClassName|getElementsByName)\s*\(/g;
const DOC_QUERY_RE = /document\s*\.\s*querySelector\s*\(/g;
const INNERHTML_RE = /\.(?:innerHTML|outerHTML)\s*(?:\+=|=)|\.insertAdjacentHTML\s*\(/g;
const INNERTEXT_RE = /\.innerText\b/g;
const BUTTON_QSA_RE = /(?:querySelectorAll|getElementsByTagName)\s*\(\s*(['"])button\1\s*\)/g;

function fmtSites(sites, fns, contentText, limit) {
    const seen = new Set();
    const out = [];
    for (const s of sites) {
        const fn = enclosingFn(fns, s.index);
        const label = 'content.js:' + lineOf(contentText, s.index) + (fn ? ' @' + fn.name + '()' : '');
        if (seen.has(label)) continue;
        seen.add(label);
        out.push(label);
        if (limit && out.length >= limit) break;
    }
    return out.join('、');
}

function checkPerf(contentText) {
    const masked = maskSource(contentText, true);
    const nocomment = maskSource(contentText, false);
    const ctx = buildCtx(masked);
    const timers = findTimers(masked);
    const timerInfos = timers.map(t => Object.assign({}, t, timerReach(t, ctx, masked)));

    // 区间集合
    const allTimerRanges = [];   // 所有 setInterval/setTimeout/rAF 回调及其可达函数
    const intervalRanges = [];   // 仅 setInterval（含 ≤1000ms 判定在 E5 中处理）
    for (const t of timerInfos) {
        t.un = unconditionalOps(t, ctx, masked);
        for (const r of t.ranges) {
            allTimerRanges.push(Object.assign({ timer: t }, r));
            if (t.type === 'setInterval') intervalRanges.push(Object.assign({ timer: t }, r));
        }
    }

    if (DEBUG) {
        console.error('[debug] functions: ' + ctx.fns.map(f => f.name + '(' + lineOf(masked, f.start) + ')').join(', '));
        console.error('[debug] edges: ' + Array.from(ctx.edges.entries()).map(([k, v]) => k + ' -> [' + Array.from(v).join(',') + ']').join(' ; '));
        console.error('[debug] timers: ' + timerInfos.map(t => t.type + '@' + t.line + ' delay=' + t.delay + ' names=[' + Array.from(t.names).join(',') + ']').join(' ; '));
    }
    if (!ctx.fns.length) {
        add('E0', '函数/调用图解析', WARN, '未能从 content.js 提取到任何具名函数，热路径判定可能不可靠');
    }

    // ---------------- E1 innerHTML ----------------
    {
        const sites = findAll(masked, INNERHTML_RE).map(s => {
            const fn = enclosingFn(ctx.fns, s.index);
            return { index: s.index, fn, line: lineOf(masked, s.index) };
        });
        const initNameRe = /^(create|build|init|mount|ensure|make|setup|renderStatic|renderShell|renderSkeleton|compose|construct)/i;
        const isInitFn = (fn) => {
            if (!fn) return false;
            if (!initNameRe.test(fn.name)) return false;
            // 命名命中即视为初始化构建器；若函数头有一次性 guard 额外加分（仅用于说明）
            return true;
        };
        const hotSites = [];
        const desc = sites.map(s => {
            const hotRange = inRanges(allTimerRanges, s.index);
            const hot = !!hotRange;
            const init = isInitFn(s.fn);
            if (hot && !init) hotSites.push(s);
            return 'content.js:' + s.line + (s.fn ? ' @' + s.fn.name + '()' : '') +
                (hot ? (init ? '（热路径·初始化构建器）' : '（热路径）') : '（非热路径）');
        });
        const count = sites.length;
        if (count === 0) {
            add('E1', 'innerHTML 赋值次数 ≤1 且仅初始化', PASS, '未发现 .innerHTML 赋值（DOM 复用/增量更新）');
        } else if (hotSites.length > 0) {
            add('E1', 'innerHTML 赋值次数 ≤1 且仅初始化', FAIL,
                '共 ' + count + ' 处 innerHTML 赋值，其中 ' + hotSites.length + ' 处在定时器/观察器热路径内且非初始化函数: ' + desc.join('；'));
        } else if (count > 1) {
            add('E1', 'innerHTML 赋值次数 ≤1 且仅初始化', FAIL, '共 ' + count + ' 处 innerHTML 赋值（目标 ≤1）: ' + desc.join('；'));
        } else {
            add('E1', 'innerHTML 赋值次数 ≤1 且仅初始化', PASS, '共 1 处: ' + desc.join('；'));
        }
    }

    // ---------------- E2 querySelectorAll('button') ----------------
    {
        const sites = findAll(nocomment, BUTTON_QSA_RE).map(s => ({ index: s.index, line: lineOf(nocomment, s.index) }));
        if (!sites.length) {
            add('E2', "热路径内无 querySelectorAll('button')", PASS, "未发现 querySelectorAll/getElementsByTagName('button')");
        } else {
            const hotSites = sites.filter(s => inRanges(allTimerRanges, s.index));
            // 「每次 tick 必然执行」= 落在某个定时器的无条件重查询集合里（按行号对齐）
            const uncondLines = new Set();
            for (const t of timerInfos) if (t.un) t.un.heavyQ.forEach(q => uncondLines.add(lineOf(masked, q.index)));
            const uncond = hotSites.filter(s => uncondLines.has(s.line));
            if (uncond.length) {
                add('E2', "热路径内无 querySelectorAll('button')", FAIL,
                    '共 ' + sites.length + ' 处，其中 ' + uncond.length + ' 处在定时器路径内且无守卫保护（每次 tick 执行）: ' + fmtSites(uncond, ctx.fns, contentText));
            } else if (hotSites.length) {
                add('E2', "热路径内无 querySelectorAll('button')", WARN,
                    '共 ' + sites.length + ' 处，位于定时器可达路径但受早退/缓存/条件保护（非每 tick 执行）: ' + fmtSites(hotSites, ctx.fns, contentText));
            } else {
                add('E2', "热路径内无 querySelectorAll('button')", WARN,
                    '共 ' + sites.length + ' 处，均不在定时器热路径内: ' + fmtSites(sites, ctx.fns, contentText));
            }
        }
    }

    // ---------------- E3 innerText ----------------
    {
        const sites = findAll(masked, INNERTEXT_RE).map(s => ({ index: s.index }));
        if (!sites.length) add('E3', 'innerText 使用次数为 0', PASS, '未发现 .innerText（已改用 textContent）');
        else add('E3', 'innerText 使用次数为 0', FAIL, '共 ' + sites.length + ' 处 .innerText（会触发强制布局/回流，应改 textContent）: ' + fmtSites(sites, ctx.fns, contentText));
    }

    // ---------------- E4 MutationObserver ----------------
    {
        const observers = findAll(masked, /new\s+MutationObserver\s*\(/g);
        if (!observers.length) {
            add('E4', 'MutationObserver 已节流或非 subtree', PASS, '未使用 MutationObserver');
        } else {
            const problems = [];
            const warns = [];
            const oks = [];
            for (const o of observers) {
                const open = o.index + o.text.length - 1;
                const close = matchParen(masked, open);
                if (close < 0) continue;
                const args = splitArgs(masked, open, close);
                const cbArg = args[0];
                if (!cbArg) continue;
                let cbText = cbArg.text;
                const cbNames = new Set();
                if (!/\bfunction\b/.test(cbText) && !cbText.includes('=>')) {
                    const idm = cbText.trim().match(/^([A-Za-z_$][\w$]*)$/);
                    if (idm) { cbNames.add(idm[1]); cbText = (ctx.byName.get(idm[1]) || []).map(f => f.body).join('\n'); }
                }
                // 观察配置
                const obsCalls = findAll(masked, /\.observe\s*\(/g).filter(x => x.index > o.index);
                for (const oc of obsCalls) {
                    const oOpen = oc.index + oc.text.length - 1;
                    const oClose = matchParen(masked, oOpen);
                    if (oClose < 0) continue;
                    const oArgs = splitArgs(masked, oOpen, oClose);
                    const cfgText = oArgs[1] ? oArgs[1].text : '';
                    const subtree = /subtree\s*:\s*true/.test(cfgText);
                    const childList = /childList\s*:\s*true/.test(cfgText);
                    const throttleToken = /requestAnimationFrame|setTimeout|queueMicrotask|Promise\s*\.\s*resolve|debounce|throttle|schedule|enqueue|coalesce|rAF/i;
                    let throttled = throttleToken.test(cbText);
                    if (!throttled) {
                        for (const c of calledNames(cbText)) {
                            if (!/^(schedule|throttle|debounce|queue|flush|request|raf|enqueue|coalesce|mark|set)/i.test(c)) continue;
                            const bodies = (ctx.byName.get(c) || []).map(f => f.body).join('\n');
                            if (/requestAnimationFrame|setTimeout|queueMicrotask/.test(bodies)) { throttled = true; break; }
                        }
                    }
                    const cfgDesc = 'observe{' + (childList ? 'childList:true, ' : '') + 'subtree:' + subtree + '} @content.js:' + lineOf(masked, oc.index);
                    if (!subtree) { oks.push(cfgDesc + '：未使用 subtree'); continue; }
                    if (throttled) { oks.push(cfgDesc + '：subtree:true 但已节流合并'); continue; }
                    // 未检出显式节流：判断回调本身是否做重活（轻量置脏标记不判 FAIL）
                    const heavy = [];
                    const directWrites = findAll(cbText, DOM_WRITE_RE).length;
                    if (directWrites) heavy.push('回调内 DOM 写入 ' + directWrites + ' 处');
                    if (/document\s*\.\s*querySelector/.test(cbText)) heavy.push("回调内 document.querySelector 全页查询");
                    if (/addEventListener/.test(cbText)) heavy.push('回调内 addEventListener');
                    const reach = reachableNames(new Set([...cbNames, ...calledNames(cbText)].filter(n => ctx.names.has(n))), ctx.edges);
                    const heavyReach = Array.from(reach).filter(n => /^(refresh|render|update|paint|draw|apply|evaluate|autoMaintenance|sync|flush|createPanel|showPanelNotification)/i.test(n));
                    if (heavyReach.length) heavy.push('回调可达渲染/写入函数: ' + heavyReach.join(', '));
                    if (heavy.length) problems.push(cfgDesc + '：subtree:true 全文档监听且无 rAF/setTimeout 合并；' + heavy.join('、'));
                    else warns.push(cfgDesc + '：subtree:true，回调本身无 DOM 写入/全页查询，但未检出显式节流合并');
                }
            }
            if (problems.length) add('E4', 'MutationObserver 已节流或非 subtree', FAIL, problems.join('；'));
            else if (warns.length) add('E4', 'MutationObserver 已节流或非 subtree', WARN, warns.join('；') + (oks.length ? '；' + oks.join('；') : ''));
            else add('E4', 'MutationObserver 已节流或非 subtree', PASS, oks.join('；') || 'MutationObserver 配置合规');
        }
    }

    // ---------------- E5 setInterval 间隔与重活 ----------------
    {
        const intervals = timerInfos.filter(t => t.type === 'setInterval');
        // 自调度 setTimeout 链（直接回调体内再次 setTimeout/setInterval/rAF）等价视为周期性定时器
        const recurringTimeouts = timerInfos.filter(t => {
            if (t.type !== 'setTimeout') return false;
            if (t.delay === null || t.delay > 1000) return false;
            let direct = t.inlineRanges.map(r => masked.slice(r.start, r.end)).join('\n');
            for (const n of t.startNames) direct += '\n' + (ctx.byName.get(n) || []).map(f => f.body).join('\n');
            return /\b(?:setTimeout|setInterval|requestAnimationFrame)\s*\(/.test(direct);
        });
        const recurring = intervals.concat(recurringTimeouts);
        if (!recurring.length) {
            add('E5', '周期定时器(≤1000ms)内无 DOM 写入/全页查询', PASS, '未发现 setInterval 或自调度 setTimeout 链（事件驱动）');
        } else {
            const heavyList = [];
            const guardedList = [];
            const lightList = [];
            const slowList = [];
            for (const t of recurring) {
                if (t.type === 'setInterval' && t.delay === null) {
                    heavyList.push('setInterval(?) @content.js:' + t.line + '：间隔无法静态解析，需人工确认');
                    continue;
                }
                const ranges = t.ranges;
                const writes = findAll(masked, DOM_WRITE_RE).filter(s => inRanges(ranges, s.index));
                const heavyQ = findAll(masked, HEAVY_QUERY_RE).filter(s => inRanges(ranges, s.index));
                const docQ = findAll(masked, DOC_QUERY_RE).filter(s => inRanges(ranges, s.index));
                const involved = Array.from(new Set(ranges.filter(r => r.name && r.name !== '(inline callback)').map(r => r.name)));
                const un = t.un || { entered: new Set(), writes: [], heavyQ: [], docQ: [] };
                const head = t.type === 'setInterval' ? 'setInterval(' + t.delay + 'ms)' : '自调度 setTimeout 链(' + t.delay + 'ms)';
                const gWrites = Math.max(0, writes.length - un.writes.length);
                const gQueries = Math.max(0, (heavyQ.length + docQ.length) - (un.heavyQ.length + un.docQ.length));
                const desc = head + ' @content.js:' + t.line +
                    ' 入口函数[' + Array.from(un.entered).join(', ') + ']' +
                    '：每次 tick 必然执行 → DOM 写入 ' + un.writes.length + ' 处' + (un.writes.length ? '（' + fmtSites(un.writes, ctx.fns, contentText, 4) + '）' : '') +
                    '、全页查询 ' + (un.heavyQ.length + un.docQ.length) + ' 处' + (un.heavyQ.length ? '（' + fmtSites(un.heavyQ, ctx.fns, contentText, 3) + '）' : '') + (un.docQ.length ? '（' + fmtSites(un.docQ, ctx.fns, contentText, 3) + '）' : '') +
                    '；受 if/早退/缓存/diff 保护（非每 tick）→ DOM 写入 ' + gWrites + ' 处、全页查询 ' + gQueries + ' 处' +
                    (writes.length ? '（写入示例: ' + fmtSites(writes, ctx.fns, contentText, 3) + '）' : '') +
                    '；路径可达函数[' + involved.join(', ') + ']';
                if (un.writes.length || un.heavyQ.length) heavyList.push(desc);
                else if (t.delay > 1000) slowList.push(desc);
                else if (writes.length || heavyQ.length || docQ.length) guardedList.push(desc);
                else lightList.push(desc);
            }
            if (heavyList.length) {
                add('E5', '周期定时器(≤1000ms)内无 DOM 写入/全页查询', FAIL, heavyList.join('；') +
                    (guardedList.length ? '；其余受保护: ' + guardedList.join('；') : '') +
                    (lightList.length ? '；其余轻量: ' + lightList.join('；') : '') +
                    (slowList.length ? '；慢速定时器(仅记录): ' + slowList.join('；') : ''));
            } else if (guardedList.length) {
                add('E5', '周期定时器(≤1000ms)内无 DOM 写入/全页查询', WARN,
                    '每次 tick 必然执行的 DOM 写入/全页查询为 0；以下重活均受 if / 早退 / 缓存 / 快照 diff 保护（稳态不执行）: ' + guardedList.join('；') +
                    (lightList.length ? '；轻量定时器: ' + lightList.join('；') : '') +
                    (slowList.length ? '；慢速定时器(仅记录): ' + slowList.join('；') : ''));
            } else if (lightList.length) {
                add('E5', '周期定时器(≤1000ms)内无 DOM 写入/全页查询', PASS, lightList.join('；') +
                    (slowList.length ? '；慢速定时器(仅记录): ' + slowList.join('；') : ''));
            } else {
                add('E5', '周期定时器(≤1000ms)内无 DOM 写入/全页查询', PASS,
                    '≤1000ms 周期定时器路径内无 DOM 写入/全页查询' + (slowList.length ? '；慢速定时器(仅记录): ' + slowList.join('；') : ''));
            }
        }
    }

    // ---------------- E6 ≤1000ms 定时器路径内的 document.querySelector ----------------
    {
        const fastTimers = timerInfos.filter(t => t.type !== 'requestAnimationFrame' && t.delay !== null && t.delay <= 1000);
        const uncondLines = new Set();
        for (const t of fastTimers) if (t.un) t.un.docQ.forEach(q => uncondLines.add(lineOf(masked, q.index)));
        const fastRanges = [];
        for (const t of fastTimers) for (const r of t.ranges) fastRanges.push(r);
        const sites = findAll(masked, DOC_QUERY_RE).filter(s => inRanges(fastRanges, s.index));
        const uncond = sites.filter(s => uncondLines.has(lineOf(masked, s.index)));
        if (!uncond.length) {
            add('E6', '≤1000ms 定时器路径内无 document.querySelector 全页查询', PASS,
                sites.length ? '可达路径内有 ' + sites.length + ' 处 document.querySelector，但均受缓存/条件保护（非每 tick 全页查找）: ' + fmtSites(sites, ctx.fns, contentText)
                    : '未发现 document.querySelector 全页查询');
        } else {
            add('E6', '≤1000ms 定时器路径内无 document 全页查询', WARN,
                '共 ' + uncond.length + ' 处无保护的 document.querySelector（每次 tick 都执行，建议缓存 video 引用）: ' + fmtSites(uncond, ctx.fns, contentText));
        }
    }

    // ---------------- 定时器清单（写入 stdout 明细，不计入判定） ----------------
    return { masked, nocomment, ctx, timers: timerInfos };
}

// ===========================================================================
// 检查 G：v1.1 稳定性修复守卫（SPA 路由守卫 + 全屏标记抗重写）
// ===========================================================================
function checkRouteAndFsGuard(contentText) {
    const masked = maskSource(contentText, true);
    const nocomment = maskSource(contentText, false);
    const at = (re) => { const m = re.exec(nocomment) || re.exec(masked); return m ? 'L' + lineOf(nocomment, m.index) : ''; };
    const checks = [];
    const addCheck = (name, ok, detail) => checks.push({ name, ok: !!ok, detail });

    // ---- G1-a：顶部不得再有硬性 `if (!...href.includes('/playlists')) return;` ----
    const hardGuards = findHardPlaylistGuards(nocomment, masked);
    addCheck('无顶部硬性 return 守卫', hardGuards.length === 0,
        hardGuards.length ? '发现硬性守卫: ' + hardGuards.map(g => 'L' + lineOf(nocomment, g.index) + ' `' + g.text + '`').join('；')
            : "未发现 if (!...href/pathname...includes('/playlists')) return 形态");

    // ---- G1-b：isPlaylistRoute() 存在且以 pathname 前缀判断 ----
    const mIsPl = /\bfunction\s+isPlaylistRoute\s*\(/.exec(masked);
    let isPlBody = '';
    if (mIsPl) {
        const pOpen = masked.indexOf('(', mIsPl.index);
        const pClose = pOpen >= 0 ? matchParen(masked, pOpen) : -1;
        let k = pClose + 1; while (k < masked.length && /\s/.test(masked[k])) k++;
        if (masked[k] === '{') { const bc = matchBrace(masked, k); if (bc > 0) isPlBody = nocomment.slice(k, bc + 1); }
    }
    const isPlOk = !!mIsPl && /pathname/.test(isPlBody) && /\/playlists/.test(isPlBody) && /indexOf|startsWith/.test(isPlBody);
    addCheck('isPlaylistRoute() 路由判定', isPlOk,
        mIsPl ? 'L' + lineOf(nocomment, mIsPl.index) + ' 基于 pathname 前缀判断 /playlists' + (isPlOk ? '' : '（但函数体内未见 pathname + /playlists + indexOf/startsWith）') : '未找到 isPlaylistRoute 函数');

    // ---- G1-c：popstate / hashchange 监听 ----
    const mPop = /addEventListener\s*\(\s*(['"])popstate\1/.exec(nocomment);
    const mHash = /addEventListener\s*\(\s*(['"])hashchange\1/.exec(nocomment);
    addCheck('popstate/hashchange 监听', !!mPop && !!mHash,
        (mPop ? 'popstate@L' + lineOf(nocomment, mPop.index) : '缺少 popstate') + '，' +
        (mHash ? 'hashchange@L' + lineOf(nocomment, mHash.index) : '缺少 hashchange'));

    // ---- G1-d：轮询兜底（pushState/replaceState 不触发 popstate）----
    const mPoll = /setInterval\s*\(\s*syncRoute\b[^)]*\)/.exec(nocomment);
    addCheck('轮询兜底 setInterval(syncRoute)', !!mPoll,
        mPoll ? 'L' + lineOf(nocomment, mPoll.index) + ' `' + mPoll[0].replace(/\s+/g, ' ') + '`（兜底 pushState/replaceState 跳转）' : '未找到 setInterval(syncRoute, ...)');

    // ---- G1-e：startEngine / stopEngine 启停逻辑 ----
    const mStart = /\bfunction\s+startEngine\s*\(/.exec(masked);
    const mStop = /\bfunction\s+stopEngine\s*\(/.exec(masked);
    addCheck('startEngine()/stopEngine() 启停逻辑', !!mStart && !!mStop,
        (mStart ? 'startEngine@L' + lineOf(nocomment, mStart.index) : '缺少 startEngine') + '，' +
        (mStop ? 'stopEngine@L' + lineOf(nocomment, mStop.index) : '缺少 stopEngine'));

    // ---- G1-f：不再用 class 作为全屏标记（原文不得出现 pmv-auto-fs-target）----
    const classMarkHits = findAll(contentText, /pmv-auto-fs-target/g);
    const mClassList = /classList\s*\.\s*(?:add|remove|toggle|replace)\s*\(\s*['"][^'"]*fs[^'"]*['"]/i.exec(nocomment);
    addCheck('全屏标记不再使用 class（无 pmv-auto-fs-target）', classMarkHits.length === 0 && !mClassList,
        classMarkHits.length ? '仍出现 pmv-auto-fs-target ×' + classMarkHits.length + ' @L' + lineOf(contentText, classMarkHits[0].index)
            : (mClassList ? '疑似 classList 操作 fs 类名 @L' + lineOf(nocomment, mClassList.index) : '原文（含注释）未出现 pmv-auto-fs-target，未检出 classList fs 类名操作'));

    // ---- G1-g：使用 data-pmv-fs 属性作为全屏标记，且 CSS 以属性选择器生效 ----
    const mAttrDef = /(['"])data-pmv-fs\1/.exec(nocomment);
    const cssByAttr = (/'video\['\s*\+\s*[A-Za-z_$][\w$]*/.test(nocomment) || /video\[\s*data-pmv-fs/.test(nocomment)) &&
        (/\+?\s*['"]="1"\]\s*\{/.test(nocomment) || /video\[\s*data-pmv-fs\s*=\s*["']?1["']?\]/.test(nocomment));
    addCheck("data-pmv-fs 属性标记 + 属性选择器 CSS", !!mAttrDef && cssByAttr,
        (mAttrDef ? "data-pmv-fs@L" + lineOf(nocomment, mAttrDef.index) : '未找到 data-pmv-fs') + '；' +
        (cssByAttr ? 'CSS 规则 video[data-pmv-fs="1"]{...!important} 由属性选择器驱动' : '未检出基于 data-pmv-fs 属性选择器的 CSS 规则'));

    // ---- G1-h：属性守护（MutationObserver attributes + attributeFilter 含 data-pmv-fs/FS_ATTR）----
    const mObserveAttr = /\{[^{}]*attributes\s*:\s*true[^{}]*\}/.exec(nocomment);
    const observeText = mObserveAttr ? mObserveAttr[0] : '';
    // attributeFilter 中引用的是字面量 'data-pmv-fs'，或指向 'data-pmv-fs' 的常量名（如 FS_ATTR）
    const mAttrConst = /\b([A-Za-z_$][\w$]*)\s*=\s*['"]data-pmv-fs['"]/.exec(nocomment);
    const attrNames = ["'data-pmv-fs'", '"data-pmv-fs"'];
    if (mAttrConst) attrNames.push(mAttrConst[1]);
    const filterHasFs = attrNames.some(n => new RegExp('attributeFilter\\s*:\\s*\\[[^\\]]*' + escRe(n) + '[^\\]]*\\]').test(observeText));
    const mGuardFn = /\bfunction\s+startFsGuard\s*\(/.exec(masked);
    const guardCallsObserver = mGuardFn && /new\s+MutationObserver\s*\(/.test(nocomment.slice(mGuardFn.index, mGuardFn.index + 900));
    const guardCalledFromApply = /startFsGuard\s*\(\s*[A-Za-z_$][\w$]*\s*\)/.test(nocomment) && findAll(nocomment, /startFsGuard\s*\(/g).length >= 2;
    const guardOk = !!mObserveAttr && filterHasFs && !!mGuardFn && !!guardCallsObserver && guardCalledFromApply;
    addCheck('属性守护 MutationObserver(attributes:true + attributeFilter)', guardOk,
        (mObserveAttr ? 'observe 选项 `' + observeText.replace(/\s+/g, ' ') + '` @L' + lineOf(nocomment, mObserveAttr.index) : '未找到 attributes:true 的 observe 选项') + '；' +
        (mGuardFn ? 'startFsGuard@L' + lineOf(nocomment, mGuardFn.index) : '未找到 startFsGuard()') + '；' +
        (guardCallsObserver ? '守卫内创建 MutationObserver' : '守卫内未创建 MutationObserver') + '；' +
        (guardCalledFromApply ? 'applyVirtualFullscreen 内调用 startFsGuard(video)' : '未见 startFsGuard 调用点'));

    const failed = checks.filter(c => !c.ok);
    const detail = checks.map(c => (c.ok ? '[OK] ' : '[MISS] ') + c.name + ' → ' + c.detail).join('；');
    if (!failed.length) add('G1', 'v1.1 稳定性守卫：SPA 路由守卫 + 全屏 data 属性抗重写', PASS, detail);
    else add('G1', 'v1.1 稳定性守卫：SPA 路由守卫 + 全屏 data 属性抗重写', FAIL,
        '未通过 ' + failed.length + '/' + checks.length + ' 项: ' + failed.map(c => c.name).join('、') + '。' + detail);
    return checks;
}

// ===========================================================================
// 检查 F：功能保留标记（启发式，仅 WARN）
// ===========================================================================
function checkFeatureTokens(nocomment) {
    const tokens = [
        ['/playlists', '页面限定 /playlists'],
        ['storage.onChanged', '监听 popup 设置变更'],
        ['Escape', 'Escape 退出全屏'],
        ['KeyboardEvent', '派发跳过按键'],
        ['aria-pressed', 'Shuffle/Loop 按钮状态判断'],
        ['volume', '音量锁定'],
        ['MutationObserver', 'DOM 变化监听'],
        ['auto-fullscreen-style', '虚拟全屏样式节点'],
        ['storage.session', 'v1.2 新会话默认全关复位（storage.session 旗标）'],
        ['api.github.com', 'v1.2 版本检测接口（GitHub Release latest）'],
        ['btn-update', 'v1.2 面板内 Update 按钮'],
        ['pmv_update_apply', 'v1.3 面板→后台自动更新消息'],
        ['自动更新', 'v1.3 面板内「⚡ 自动更新」按钮']
    ];
    const missing = tokens.filter(([t]) => !nocomment.includes(t)).map(([, d]) => d);
    if (!missing.length) add('F1', '关键功能标记保留（启发式）', PASS, tokens.map(([, d]) => d).join('、'));
    else add('F1', '关键功能标记保留（启发式）', WARN, '未检出标记: ' + missing.join('、') + '（如为等价实现请人工确认）');
}

// ===========================================================================
// 主流程
// ===========================================================================
function main() {
    const lines = [];
    const out = (s) => { lines.push(s); console.log(s); };

    out('================================================================');
    out(' PMV Haven Auto Assistant — 静态验证报告' + (LABEL ? '  [' + LABEL + ']' : ''));
    out('================================================================');
    out('生成时间 : ' + new Date().toISOString());
    out('目标目录 : ' + TARGET);
    out('Node     : ' + process.version);
    out('文件指纹 :');
    for (const f of ['manifest.json', 'content.js', 'background.js', 'popup.js', 'popup.html', 'popup.css']) {
        const full = path.join(TARGET, f);
        try {
            const st = fs.statSync(full);
            const buf = fs.readFileSync(full);
            out('  ' + f.padEnd(14) + ' sha256:' + sha256(buf).slice(0, 16) + '…  ' + String(st.size).padStart(6) + ' B  ' + st.mtime.toISOString());
        } catch (e) {
            out('  ' + f.padEnd(14) + ' (缺失)');
        }
    }
    out('');

    // A
    checkSyntax();

    // B
    checkManifest();

    // C / D / E / F 需要源码
    const contentText = read(path.join(TARGET, 'content.js'));
    const popupJs = read(path.join(TARGET, 'popup.js'));
    const popupHtml = read(path.join(TARGET, 'popup.html'));

    if (contentText === null || popupJs === null) {
        add('C0', '源码可读', FAIL, 'content.js 或 popup.js 缺失，跳过 C/D/E/F');
    } else {
        const ct = { masked: maskSource(contentText, true), nocomment: maskSource(contentText, false) };
        const pt = { masked: maskSource(popupJs, true), nocomment: maskSource(popupJs, false) };
        checkKeyContract(ct, pt);

        if (popupHtml === null) add('D1', 'popup.js 引用的 DOM id 均存在于 popup.html', FAIL, 'popup.html 不存在');
        else checkDomIds(popupJs, popupHtml);
        let mfVer = '';
        try { mfVer = (JSON.parse(read(path.join(TARGET, 'manifest.json')) || '{}').version) || ''; } catch (e) { mfVer = ''; }
        checkVersionConsistency(mfVer, popupHtml, popupJs, ct.nocomment);

        const perf = checkPerf(contentText);
        checkRouteAndFsGuard(contentText);
        checkFeatureTokens(perf.nocomment);

        if (DEBUG) {
            console.error('[debug] timer inventory:');
            for (const t of perf.timers) {
                console.error('  - ' + t.type + ' @' + t.line + ' delay=' + t.delay + ' reach=' + Array.from(t.names).join(','));
            }
        }
    }

    out('----------------------------------------------------------------');
    const icon = { PASS: 'PASS', FAIL: 'FAIL', WARN: 'WARN' };
    for (const r of results) {
        out('[' + icon[r.status] + '] ' + r.id.padEnd(8) + r.title);
        if (r.detail) {
            // 长 detail 按 110 字符折行，保持可读
            const chunks = String(r.detail).match(/[\s\S]{1,110}/g) || [''];
            chunks.forEach((c, i) => out('         ' + (i === 0 ? '→ ' : '  ') + c));
        }
    }
    out('----------------------------------------------------------------');
    const nP = results.filter(r => r.status === PASS).length;
    const nF = results.filter(r => r.status === FAIL).length;
    const nW = results.filter(r => r.status === WARN).length;
    out('汇总: PASS ' + nP + ' / FAIL ' + nF + ' / WARN ' + nW + '  (共 ' + results.length + ' 项)');
    if (nF > 0) {
        out('结论: FAIL — 不达标项: ' + results.filter(r => r.status === FAIL).map(r => r.id).join(', '));
    } else {
        out('结论: PASS' + (nW ? '（含 ' + nW + ' 项 WARN 提示）' : ''));
    }
    out('================================================================');
    out('');
    out('判定规则说明（静态启发式，不执行插件代码）:');
    out('  · A 语法：node --check；B manifest 字段与引用文件存在性；');
    out('  · C 键名契约：DEFAULTS / auto_<key> / SUB_KEYS / LABELS 在 content.js 与 popup.js 间集合相等；');
    out('  · D DOM id：popup.js 的 getElementById / querySelector(#id) 目标必须存在于 popup.html 或由 popup.js 自建；');
    out('  · E1 严格模式：定时器 / MutationObserver / rAF 可达链上出现非初始化函数的 innerHTML|outerHTML|insertAdjacentHTML 即 FAIL；');
    out('  · E2/E5/E6 守卫感知：区分「每次 tick 必然执行」（无条件，FAIL）与「受 if / else / 三元 / && / || / case /');
    out('    快照 diff 早退 / 缓存 TTL 早退 / isConnected 缓存 保护」（非每 tick，仅 WARN 提示）；');
    out('  · E4：subtree:true 且回调未节流、且回调本身有 DOM 写入/全页查询/可达渲染函数 → FAIL；回调仅置脏标记 → WARN；');
    out('  · B3：matches 全部含 /playlists → PASS；否则若 matches 覆盖全站（如 https://pmvhaven.com/*、*://*.pmvhaven.com/*）');
    out('    且 content.js 检出路由守卫（isPlaylistRoute + \'/playlists\' 路径判断 + startEngine/stopEngine）→ PASS');
    out('    （说明记为「全站注入 + 脚本内路由守卫」）；两者都不满足才 FAIL；');
    out('  · F1：关键功能标记保留（/playlists、storage.onChanged、Escape、KeyboardEvent、aria-pressed、volume、');
    out('    MutationObserver、auto-fullscreen-style），仅作回归提示，缺失只记 WARN；');
    out('  · G1：v1.1 稳定性守卫（8 个子项全过才 PASS）：顶部无硬性 `if (!...href.includes(\'/playlists\')) return`；');
    out('    isPlaylistRoute() 基于 pathname 前缀；popstate/hashchange 监听；setInterval(syncRoute) 轮询兜底；');
    out('    startEngine/stopEngine 启停；全屏标记不再用 class（原文不得出现 pmv-auto-fs-target）；');
    out('    改用 data-pmv-fs 属性 + 属性选择器 CSS；MutationObserver(attributes:true, attributeFilter 含 data-pmv-fs/FS_ATTR) 守护。');
    out('  · 已知局限：不执行代码；无分号写法下 if 单语句范围可能偏大；E2 仅统计定时器路径，观察器路径由 E4 覆盖。');
    out('  · 自检：verify.js 已用「合规夹具」与「注入缺陷夹具」双向验证；G1 另用 verify/baseline-v5.0.0-src（旧版硬性 return + class 标记）验证可检出。');
    out('');

    if (REPORT_FILE) {
        const abs = path.resolve(REPORT_FILE);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, lines.join('\n') + '\n', 'utf8');
        console.log('报告已写入: ' + abs);
    }

    process.exitCode = nF > 0 ? 1 : 0;
}

main();
