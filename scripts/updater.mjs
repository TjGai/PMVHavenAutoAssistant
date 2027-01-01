#!/usr/bin/env node
/* =========================================================================
 * PMV Haven Auto Assistant — 本地自动更新守护进程（未打包扩展专用）
 *
 * 背景：Chrome 不允许未上架的扩展自动更新；「加载已解压的扩展程序」只从内存
 * 副本运行，改磁盘文件不会生效，必须由扩展自己调 chrome.runtime.reload()。
 * 因此本守护进程负责「换文件」，扩展的 background.js 负责「重载」。
 *
 * 用法:
 *   node scripts/updater.mjs                         # 常驻：定时检查 + 本地状态接口
 *   node scripts/updater.mjs --once                  # 只检查/应用一次后退出
 *   node scripts/updater.mjs --ext-dir <目录>         # 指定被 Chrome 加载的插件目录
 *   node scripts/updater.mjs --install-agent [--ext-dir <目录>]
 *   node scripts/updater.mjs --uninstall-agent
 *   node scripts/updater.mjs --status                # 查询正在运行的守护进程
 *
 * 接口（仅监听 127.0.0.1）:
 *   GET /status   -> { ok, version, pendingReload, latest, lastCheck, extDir }
 *   GET /progress -> { ok, phase, percent, version, latest, updated, pendingReload, error,
 *                      speed, downloaded, total, stall, sinceProgressMs }
 *                    phase: idle | checking | downloading | verifying | extracting | applying | done | uptodate | error
 *                    speed: 实时下载速度（字节/秒，平滑值）；downloaded/total: 已下载/总字节；
 *                    stall: true 表示超过 STALL_MS 没有新进度（疑似卡住，界面显示「重试」按钮）
 *   GET /check    -> 立即检查/应用一次（返回最终状态）
 *   GET /retry    -> 强制重试：若当前检查已卡住（超过 STALL_MS 无进度）则放弃本次、重新发起；
 *                    若没有卡住则直接再跑一次检查（返回最新状态）
 *   GET /health   -> { ok: true }
 *
 * 状态与日志: ~/.pmvhaven-updater/  （state.json / updater.log）
 * LaunchAgent: ~/Library/LaunchAgents/com.pmvhaven.updater.plist
 * ========================================================================= */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const REPO = 'TjGai/PMVHavenAutoAssistant';
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const STATE_DIR = path.join(os.homedir(), '.pmvhaven-updater');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const LOG_FILE = path.join(STATE_DIR, 'updater.log');
const AGENT_LABEL = 'com.pmvhaven.updater';
const AGENT_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', AGENT_LABEL + '.plist');
const DEFAULT_PORT = 47613;
const DEFAULT_EXT_DIR = path.join(ROOT, 'PMVHavenAutoAssistant');

// ---------- CLI ----------
const argv = process.argv.slice(2);
function arg(name, def) {
    const i = argv.indexOf('--' + name);
    return (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[i + 1] : def;
}
const has = (n) => argv.includes('--' + n);
const PORT = Number(arg('port', process.env.PMV_UPDATER_PORT || DEFAULT_PORT));

function log(msg) {
    const line = `[${new Date().toISOString()}] ${msg}`;
    try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) { /* ignore */ }
    if (has('verbose') || has('once')) console.log(line);
}

function readState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeState(s) {
    try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); } catch (e) { /* ignore */ }
}

// 版本比较：remote 是否比 local 新
function isNewer(remote, local) {
    const a = String(remote || '').replace(/^v/i, '').split('.').map(x => parseInt(x, 10) || 0);
    const b = String(local || '').replace(/^v/i, '').split('.').map(x => parseInt(x, 10) || 0);
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
        const x = a[i] || 0, y = b[i] || 0;
        if (x > y) return true;
        if (x < y) return false;
    }
    return false;
}

function diskVersion(extDir) {
    try {
        const m = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
        return m && m.version ? String(m.version) : '';
    } catch (e) { return ''; }
}

// 找出被 Chrome 加载的未打包扩展目录：优先显式参数；否则自动识别
function resolveExtDir() {
    const explicit = arg('ext-dir', '');
    if (explicit) return path.resolve(explicit);
    const st = readState();
    if (st.extDir && fs.existsSync(path.join(st.extDir, 'manifest.json'))) return st.extDir;
    // 从 Chrome 的 Secure Preferences 里找「未打包且目录存在、manifest 名称含 PMV」的条目
    try {
        const profRoot = path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
        const profiles = fs.readdirSync(profRoot).filter(n => n === 'Default' || /^Profile \d+$/.test(n));
        const hits = [];
        for (const p of profiles) {
            const fp = path.join(profRoot, p, 'Secure Preferences');
            if (!fs.existsSync(fp)) continue;
            const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
            const settings = (d.extensions && d.extensions.settings) || {};
            for (const v of Object.values(settings)) {
                if (!v || v.location !== 4 || !v.path) continue; // 4 = unpacked
                const mf = path.join(v.path, 'manifest.json');
                if (!fs.existsSync(mf)) continue;
                try {
                    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
                    if (String(m.name || '').includes('PMV Haven')) hits.push({ dir: v.path, ver: String(m.version || '0') });
                } catch (e) { /* ignore */ }
            }
        }
        if (hits.length) {
            hits.sort((x, y) => (isNewer(x.ver, y.ver) ? -1 : 1));
            return hits[0].dir;
        }
    } catch (e) { /* ignore */ }
    return DEFAULT_EXT_DIR;
}

// ---------- 同步逻辑 ----------
function listFiles(dir, base = dir, out = []) {
    for (const name of fs.readdirSync(dir)) {
        if (name === '.DS_Store' || name === '.tmp') continue;
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) listFiles(full, base, out);
        else out.push(path.relative(base, full).split(path.sep).join('/'));
    }
    return out;
}

async function download(url, dest, onProgress, signal) {
    const r = await fetch(url, { headers: { 'User-Agent': 'PMVHaven-Updater' }, signal: signal });
    if (!r.ok) throw new Error('下载失败 HTTP ' + r.status + ' ' + url);
    const total = Number(r.headers.get('content-length') || 0);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const out = fs.createWriteStream(dest);
    let got = 0;
    const report = () => {
        if (typeof onProgress !== 'function') return;
        try { onProgress(got, total); } catch (e) { /* 进度回调异常不影响下载 */ }
    };
    try {
        if (r.body && typeof r.body.getReader === 'function') {
            const reader = r.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                got += value.byteLength;
                if (!out.write(Buffer.from(value))) await new Promise((res) => out.once('drain', res));
                report();
            }
        } else {
            const buf = Buffer.from(await r.arrayBuffer());
            got = buf.length;
            out.write(buf);
        }
        await new Promise((res, rej) => out.end(() => res()));
        report();
        return got;
    } catch (e) {
        try { out.destroy(); } catch (e2) { /* ignore */ }
        throw e;
    }
}

function applyRelease(extDir, stagingDir, version, prevFiles) {
    // stagingDir 里是解压后的插件内容根（manifest.json 直接位于此目录）
    const newFiles = listFiles(stagingDir);
    const state = readState();
    // 优先用 state 记录的上一版文件清单；没有则用调用方扫描到的「替换前」清单
    const oldFiles = Array.isArray(state.files) && state.files.length ? state.files : (prevFiles || []);
    // 逐个文件原子替换：先写同目录 .tmp 再 rename，避免 Chrome/SA 读到半截文件
    for (const rel of newFiles) {
        const src = path.join(stagingDir, rel);
        const dst = path.join(extDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        const tmp = dst + '.pmv-tmp';
        fs.copyFileSync(src, tmp);
        fs.renameSync(tmp, dst);
    }
    // 删除上一个版本有、这一版没有的旧文件（如被移除的脚本）
    for (const rel of oldFiles) {
        if (newFiles.includes(rel)) continue;
        const full = path.join(extDir, rel);
        try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (e) { /* ignore */ }
    }
    const next = Object.assign({}, state, {
        extDir: extDir,
        version: version,
        files: newFiles,
        pendingReload: true,
        updatedAt: new Date().toISOString()
    });
    writeState(next);
    log(`已应用新版本 ${version} 到 ${extDir}（${newFiles.length} 个文件），等待扩展重载`);
    return next;
}

// ---------- 更新进度（供面板/弹窗进度条轮询） ----------
const STALL_MS = 10000;   // 超过 10s 没有任何进度变化 → 判定「疑似卡住」（界面给「重试」按钮）
const progress = {
    active: false,
    phase: 'idle',      // idle | checking | downloading | verifying | extracting | applying | done | uptodate | error
    percent: 0,
    version: '',
    latest: '',
    error: '',
    startedAt: 0,
    finishedAt: 0,
    lastTickAt: 0,      // 最后一次「进度有变化」的时间（用于卡死检测）
    speed: 0,           // 实时下载速度（字节/秒，指数平滑）
    downloaded: 0,
    total: 0
};
// 速度平滑：每次回调（约每块一次，块间隔可能很短）用 时间差 计算瞬时速度再做 EMA
let speedLastAt = 0;
let speedLastBytes = 0;
function resetSpeed() {
    progress.speed = 0;
    progress.downloaded = 0;
    progress.total = 0;
    speedLastAt = 0;
    speedLastBytes = 0;
}
function setProgress(phase, percent, extra) {
    progress.phase = phase;
    if (typeof percent === 'number') progress.percent = Math.max(0, Math.min(100, Math.round(percent)));
    if (extra && typeof extra === 'object') {
        for (const k of Object.keys(extra)) progress[k] = extra[k];
    }
    progress.lastTickAt = Date.now();
    if (phase === 'done' || phase === 'uptodate' || phase === 'error') {
        progress.active = false;
        progress.finishedAt = Date.now();
    }
}
// 下载进度：计算实时速度（KB/s 还是 MB/s 由前端决定展示单位）
function reportDownload(got, total, pct) {
    const now = Date.now();
    progress.downloaded = got;
    progress.total = total;
    if (speedLastAt && now > speedLastAt) {
        const dt = (now - speedLastAt) / 1000;
        const inst = Math.max(0, (got - speedLastBytes) / dt);
        // EMA：新样本权重 0.4，避免单块抖动导致数字乱跳
        progress.speed = progress.speed > 0 ? Math.round(progress.speed * 0.6 + inst * 0.4) : Math.round(inst);
    } else {
        progress.speed = 0;
    }
    speedLastAt = now;
    speedLastBytes = got;
    setProgress('downloading', pct, { speed: progress.speed, downloaded: got, total: total });
}
function progressView() {
    const st = readState();
    const now = Date.now();
    const activePhase = progress.phase !== 'idle' && progress.phase !== 'done' && progress.phase !== 'uptodate' && progress.phase !== 'error';
    const since = progress.lastTickAt ? Math.max(0, now - progress.lastTickAt) : 0;
    return {
        ok: true,
        phase: progress.phase,
        percent: progress.percent,
        active: progress.active,
        version: st.version || '',
        latest: progress.latest || st.latest || '',
        updated: progress.phase === 'done',
        pendingReload: !!st.pendingReload,
        error: progress.error || '',
        speed: progress.speed || 0,
        downloaded: progress.downloaded || 0,
        total: progress.total || 0,
        sinceProgressMs: since,
        stall: !!(activePhase && progress.lastTickAt && since > STALL_MS)
    };
}

let checking = false;
let checkPromise = null;
let checkSeq = 0;          // 每次检查的序号：/retry 会 +1 作废旧检查
let activeAbort = null;    // 当前检查的 AbortController.abort（用于中断卡住的下载）
// 强制重试：作废当前（卡住的）检查，重新发起一次。/retry 调用
function forceRetry(extDir) {
    const seq = ++checkSeq; // 旧检查发现 seq 不一致 → 立即放弃
    try { if (activeAbort && typeof activeAbort.abort === 'function') activeAbort.abort(); } catch (e) { /* ignore */ }
    checking = false;
    checkPromise = null;
    progress.error = '';
    progress.speed = 0;
    return checkOnce(extDir);
}
async function checkOnce(extDir) {
    // 并发互斥：已有检查在跑时等待它结束并返回最终 state（不能直接 return readState()，
    // 否则 /check 会拿到下载前的中间态 updated:false）
    if (checking && checkPromise) return checkPromise;
    checking = true;
    const mySeq = checkSeq;
    const p = doCheck(extDir, mySeq);
    checkPromise = p;
    try {
        return await p;
    } finally {
        // 只有当前检查仍是「这一轮」时才清互斥（/retry 已经换新一轮了就不要乱清）
        if (checkSeq === mySeq) {
            checking = false;
            checkPromise = null;
        }
    }
}
async function doCheck(extDir, mySeq) {
    // 被 /retry 作废的检查：在每个阶段点检查一次，发现 seq 变了就抛「已取消」
    const cancelled = () => checkSeq !== mySeq;
    progress.active = true;
    progress.error = '';
    progress.startedAt = Date.now();
    progress.finishedAt = 0;
    setProgress('checking', 0, { latest: '', version: '' });
    const state0 = readState();
    const ctrl = new AbortController();
    activeAbort = ctrl;
    try {
        const local = diskVersion(extDir);
        progress.version = local;
        const r = await fetch(API_LATEST, { headers: { 'User-Agent': 'PMVHaven-Updater', 'Accept': 'application/vnd.github+json' }, cache: 'no-store' });
        if (!r.ok) throw new Error('GitHub API HTTP ' + r.status);
        const rel = await r.json();
        const tag = String(rel.tag_name || '').replace(/^v/i, '');
        if (!tag) throw new Error('Release 无 tag_name');
        progress.latest = tag;
        writeState(Object.assign({}, readState(), { extDir: extDir, latest: tag, lastCheck: new Date().toISOString() }));
        if (!isNewer(tag, local)) {
            // 已是最新：pendingReload 保留（它标记「文件已替换、等待扩展重载」，只有扩展重载后由
            // background.js 写 pmv_applied_version 才清掉，不能在这里清，否则 /check 会误报 updated:false）
            log(`已是最新：磁盘 ${local}，远端 ${tag}`);
            setProgress('uptodate', 100, { version: local, latest: tag });
            return readState();
        }
        const assets = Array.isArray(rel.assets) ? rel.assets : [];
        const zipAsset = assets.find(a => /\.zip$/i.test(a.name || ''));
        if (!zipAsset) throw new Error('Release 未找到 .zip 资产');
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pmv-updater-'));
        try {
            const zipPath = path.join(tmpRoot, 'pkg.zip');
            resetSpeed();
            setProgress('downloading', 0, { version: local, latest: tag });
            // 下载期间支持被 /retry 中断（abort → reader.read() 抛错 → 走 catch）
            const sz = await download(zipAsset.browser_download_url, zipPath, (got, total) => {
                if (cancelled()) throw new Error('cancelled');
                const pct = total > 0 ? Math.min(80, Math.round((got / total) * 80)) : 40;
                reportDownload(got, total, pct);
            }, ctrl.signal);
            if (cancelled()) throw new Error('cancelled');
            log(`下载 ${zipAsset.name} (${sz} B)`);
            progress.speed = 0; // 下载结束，速度不再显示
            setProgress('verifying', 82);
            if (zipAsset.digest && /^sha256:/i.test(zipAsset.digest)) {
                const want = zipAsset.digest.split(':')[1].toLowerCase();
                const got = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
                if (want !== got) throw new Error('zip sha256 校验失败: 期望 ' + want + ' 实际 ' + got);
            }
            setProgress('extracting', 86);
            const rawDir = path.join(tmpRoot, 'raw');
            fs.mkdirSync(rawDir, { recursive: true });
            execFileSync('/usr/bin/unzip', ['-q', '-o', zipPath, '-d', rawDir]);
            // zip 内可能有一层顶级目录：找到含 manifest.json 的目录
            let contentDir = rawDir;
            const top = fs.readdirSync(rawDir).filter(n => !n.startsWith('__MACOSX'));
            if (top.length === 1 && fs.statSync(path.join(rawDir, top[0])).isDirectory() && fs.existsSync(path.join(rawDir, top[0], 'manifest.json'))) {
                contentDir = path.join(rawDir, top[0]);
            }
            if (!fs.existsSync(path.join(contentDir, 'manifest.json'))) throw new Error('zip 内未找到 manifest.json');
            const newVer = diskVersion(contentDir);
            if (newVer !== tag) throw new Error(`包内版本 ${newVer} 与 Release tag ${tag} 不一致`);
            let prevFiles = [];
            try { prevFiles = listFiles(extDir); } catch (e) { prevFiles = []; }
            setProgress('applying', 92);
            applyRelease(extDir, contentDir, tag, prevFiles);
            setProgress('done', 100, { version: tag, latest: tag });
            return readState();
        } finally {
            try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
    } catch (e) {
        if (cancelled()) {
            log('检查已被重试作废（seq=' + mySeq + '）');
            return readState();
        }
        const msg = (e && e.message ? e.message : String(e));
        log('检查失败: ' + msg);
        progress.error = msg;
        progress.speed = 0;
        setProgress('error', 100);
        return readState();
    } finally {
        if (activeAbort === ctrl) activeAbort = null;
        if (progress.phase !== 'done' && checkSeq === mySeq) progress.active = false;
    }
}

// ---------- 常驻 HTTP 接口 ----------
function startServer(extDir) {
    const server = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const send = (code, obj) => {
            const body = JSON.stringify(obj);
            res.writeHead(code, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                'access-control-allow-origin': '*'
            });
            res.end(body);
        };
        try {
            if (u.pathname === '/health') { send(200, { ok: true }); return; }
            if (u.pathname === '/progress') {
                send(200, progressView());
                return;
            }
            if (u.pathname === '/status') {
                const st = readState();
                const ver = diskVersion(extDir) || st.version || '';
                send(200, {
                    ok: true,
                    version: ver,
                    pendingReload: !!st.pendingReload && !!ver && st.version === ver,
                    latest: st.latest || '',
                    lastCheck: st.lastCheck || '',
                    extDir: extDir
                });
                return;
            }
            if (u.pathname === '/ack-reload') {
                const st0 = readState();
                if (st0.pendingReload) {
                    st0.pendingReload = false;
                    writeState(st0);
                    log('扩展已重载，清除 pendingReload');
                }
                send(200, { ok: true });
                return;
            }
            if (u.pathname === '/retry') {
                // 强制重试：放弃卡住的检查、重新发起一次
                await forceRetry(extDir);
                const stR = readState();
                const verR = diskVersion(extDir) || stR.version || '';
                send(200, {
                    ok: true,
                    retried: true,
                    version: verR,
                    latest: stR.latest || '',
                    updated: !!stR.pendingReload && stR.version === verR,
                    pendingReload: !!stR.pendingReload && stR.version === verR
                });
                return;
            }
            if (u.pathname === '/check') {
                await checkOnce(extDir);
                const st = readState();
                const ver = diskVersion(extDir) || st.version || '';
                const updated = !!st.pendingReload && st.version === ver;
                send(200, {
                    ok: true,
                    version: ver,
                    latest: st.latest || '',
                    updated: updated,
                    pendingReload: updated
                });
                return;
            }
            send(404, { ok: false, error: 'not found' });
        } catch (e) {
            send(500, { ok: false, error: String(e && e.message || e) });
        }
    });
    server.on('error', (e) => { log('HTTP 服务启动失败: ' + e.message); process.exit(1); });
    server.listen(PORT, '127.0.0.1', () => log(`守护进程已启动 pid=${process.pid} port=${PORT} extDir=${extDir}`));
    return server;
}

// ---------- LaunchAgent 管理 ----------
function xmlEscape(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// 直接拉起一个脱离终端的后台守护进程（LaunchAgent 不可用时的兜底）
function startDetached(extDir) {
    const nodeBin = process.execPath;
    const script = path.join(ROOT, 'scripts', 'updater.mjs');
    const child = spawn(nodeBin, [script, '--ext-dir', extDir, '--port', String(PORT)], {
        detached: true,
        stdio: 'ignore',
        cwd: ROOT
    });
    child.unref();
    try { fs.writeFileSync(path.join(STATE_DIR, 'daemon.pid'), String(child.pid)); } catch (e) { /* ignore */ }
    return child.pid;
}

async function waitHealthy(ms) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        try {
            const r = await fetch(`http://127.0.0.1:${PORT}/health`, { cache: 'no-store' });
            if (r.ok) return true;
        } catch (e) { /* 还没起来 */ }
        await new Promise(res => setTimeout(res, 250));
    }
    return false;
}

async function installAgent(extDir) {
    const nodeBin = fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node'
        : fs.existsSync('/usr/local/bin/node') ? '/usr/local/bin/node'
            : process.execPath;
    const script = path.join(ROOT, 'scripts', 'updater.mjs');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodeBin)}</string>
    <string>${xmlEscape(script)}</string>
    <string>--ext-dir</string>
    <string>${xmlEscape(extDir)}</string>
    <string>--port</string>
    <string>${PORT}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xmlEscape(path.join(STATE_DIR, 'agent.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(path.join(STATE_DIR, 'agent.err.log'))}</string>
</dict>
</plist>
`;
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.mkdirSync(path.dirname(AGENT_PLIST), { recursive: true });
    writeState(Object.assign({}, readState(), { extDir: extDir }));
    fs.writeFileSync(AGENT_PLIST, plist);
    const uid = process.getuid();
    try { execFileSync('launchctl', ['bootout', `gui/${uid}/${AGENT_LABEL}`], { stdio: 'ignore' }); } catch (e) { /* 未加载过 */ }
    let agentOk = false;
    try {
        execFileSync('launchctl', ['bootstrap', `gui/${uid}`, AGENT_PLIST], { stdio: 'pipe' });
        agentOk = true;
    } catch (e) {
        const err = String((e.stderr && e.stderr.toString()) || (e && e.message) || '').trim().split('\n')[0];
        console.log('· LaunchAgent 注册失败（' + err + '），改用后台常驻进程方式');
    }
    // 已在跑就不重复拉
    let alive = false;
    try {
        const r = await fetch(`http://127.0.0.1:${PORT}/health`, { cache: 'no-store' });
        alive = r.ok;
    } catch (e) { /* 未运行 */ }
    if (!alive) {
        try { startDetached(extDir); } catch (e) { console.log('· 后台进程启动失败: ' + (e && e.message || e)); }
    }
    const ok = await waitHealthy(4000);
    console.log((ok ? '✔ 更新守护进程已启动' : '✗ 更新守护进程未能启动（可手动运行 node scripts/updater.mjs 查看原因）'));
    console.log('  配置文件: ' + AGENT_PLIST + (agentOk ? '（已由 launchctl 接管，开机自启）' : '（未被 launchctl 接管，重启电脑后需重新执行一次）'));
    console.log('  node    : ' + nodeBin);
    console.log('  ext-dir : ' + extDir);
    console.log('  port    : ' + PORT);
    if (!ok) process.exitCode = 1;
}

function uninstallAgent() {
    const uid = process.getuid();
    try { execFileSync('launchctl', ['bootout', `gui/${uid}/${AGENT_LABEL}`], { stdio: 'ignore' }); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(AGENT_PLIST); console.log('已卸载 LaunchAgent'); } catch (e) { console.log('LaunchAgent 不存在'); }
    try { if (fs.existsSync(path.join(STATE_DIR, 'daemon.pid'))) { const pid = Number(fs.readFileSync(path.join(STATE_DIR, 'daemon.pid'), 'utf8')); if (pid > 0) process.kill(pid); fs.unlinkSync(path.join(STATE_DIR, 'daemon.pid')); console.log('已停止后台守护进程 pid=' + pid); } } catch (e) { /* ignore */ }
}

// ---------- 入口 ----------
async function main() {
    if (has('uninstall-agent')) { uninstallAgent(); return; }
    const extDir = resolveExtDir();
    if (has('install-agent')) { await installAgent(extDir); return; }
    if (has('status')) {
        try {
            const r = await fetch(`http://127.0.0.1:${PORT}/status`, { cache: 'no-store' });
            console.log(JSON.stringify(await r.json(), null, 2));
            process.exit(0);
        } catch (e) {
            console.log(JSON.stringify({ ok: false, error: '守护进程未运行（或端口不对）: ' + e.message, port: PORT }, null, 2));
            process.exit(2);
        }
        return;
    }
    if (has('once')) {
        const st = await checkOnce(extDir);
        console.log(JSON.stringify(st, null, 2));
        return;
    }
    // 常驻模式
    const intervalMin = Math.max(1, Number(arg('interval', process.env.PMV_UPDATER_INTERVAL_MIN || 15)));
    // 上次进程已经替换完文件（pendingReload 且磁盘版本一致）→ 进度直接置为 100%，面板刷新/重开时能读到「已完成」
    {
        const st0 = readState();
        const dv0 = diskVersion(extDir);
        if (st0.pendingReload && dv0 && st0.version === dv0) {
            progress.phase = 'done';
            progress.percent = 100;
            progress.version = dv0;
            progress.latest = st0.latest || dv0;
            progress.active = false;
            progress.finishedAt = Date.now();
        }
    }
    startServer(extDir);
    checkOnce(extDir); // 启动即查一次
    setInterval(() => { checkOnce(extDir); }, intervalMin * 60000);
}

main().catch((e) => { log('致命错误: ' + (e && e.stack || e)); process.exit(1); });
