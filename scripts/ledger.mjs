#!/usr/bin/env node
/* =========================================================================
 * PMV Haven Auto Assistant — 版本记录（暗记录 ledger）
 *
 * 每次打包发布时调用，往 dist/LEDGER.md（= 内部更新流水账）追加一条版本记录，
 * 内容只含：版本号、时间、产物校验值、扩展 ID、文件清单。
 * 不写入任何功能描述/介绍文字，仓库首页也不放 README。
 *
 * 用法:
 *   node scripts/ledger.mjs --version 1.1.0 --note "..."   # 追加/更新一条
 *   node scripts/ledger.mjs --print                        # 只打印现有记录
 * ========================================================================= */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const LEDGER = path.join(DIST, 'LEDGER.md');
const PKG = path.join(ROOT, 'PMVHavenAutoAssistant');
const HEADER = '# LEDGER\n\n> 内部流水账：每次构建写一条，仅记录版本行为与校验值，不含功能介绍。\n';

function arg(name, def) {
    const i = process.argv.indexOf('--' + name);
    return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function nowIso() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function listFiles(dir, base = '') {
    const out = [];
    for (const name of fs.readdirSync(dir).sort()) {
        const p = path.join(dir, name);
        const rel = base ? base + '/' + name : name;
        if (fs.statSync(p).isDirectory()) out.push(...listFiles(p, rel));
        else out.push(rel);
    }
    return out;
}
// 由签名公钥计算 CRX 扩展 ID（SHA-256 前 16 字节映射到 a-p）
function crxIdFromKeyFile() {
    try {
        const pem = fs.readFileSync(path.join(process.env.HOME || '~', '.key', 'PMVHavenAutoAssistant.pem'), 'utf8');
        const pub = crypto.createPublicKey(crypto.createPrivateKey(pem)).export({ type: 'spki', format: 'der' });
        const dig = crypto.createHash('sha256').update(pub).digest().subarray(0, 16);
        const chars = 'abcdefghijklmnop';
        let id = '';
        for (const b of dig) id += chars[(b >> 4) & 0xf] + chars[b & 0xf];
        return id;
    } catch { return ''; }
}

// 把 LEDGER 文本拆成 { head, entries: [{ver, block}] }
function parseLedger(text) {
    const norm = (text || '').replace(/\r\n/g, '\n');
    const parts = norm.split(/\n(?=## )/);
    const head = parts[0] ? parts[0].replace(/\s+$/, '') + '\n' : HEADER;
    const entries = parts.slice(1).map(p => {
        const m = p.match(/^## (\S+)/);
        return { ver: m ? m[1] : '', block: p.replace(/\s+$/, '') + '\n' };
    });
    return { head, entries };
}

function printLedger() {
    if (!fs.existsSync(LEDGER)) { console.log('(LEDGER.md 不存在)'); return; }
    console.log(fs.readFileSync(LEDGER, 'utf8'));
}

function appendEntry() {
    const mfVersion = JSON.parse(fs.readFileSync(path.join(PKG, 'manifest.json'), 'utf8')).version;
    const version = String(arg('version', mfVersion)).trim();
    const base = `PMVHavenAutoAssistant-v${version}`;
    const zip = path.join(DIST, base + '.zip');
    const crx = path.join(DIST, base + '.crx');
    if (!fs.existsSync(zip) || !fs.existsSync(crx)) {
        console.error('ERROR: 找不到 dist 中的产物，请先运行 scripts/release.mjs'); process.exit(1);
    }

    const cur = parseLedger(fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8') : '');
    const old = cur.entries.find(e => e.ver === version);
    const oldNote = (() => {
        if (!old) return '';
        const m = old.block.match(/\n- 备注: (.*)/);
        return m ? m[1].trim() : '';
    })();
    const note = arg('note', '') || oldNote;

    const crxId = crxIdFromKeyFile();
    const files = listFiles(PKG);
    const lines = [];
    lines.push(`## ${version} — ${nowIso()}`);
    lines.push(`- 版本: ${version}`);
    if (crxId) lines.push(`- 扩展ID: ${crxId}`);
    lines.push(`- zip: ${base}.zip  (${fs.statSync(zip).size} B)  sha256 ${sha256(zip)}`);
    lines.push(`- crx: ${base}.crx  (${fs.statSync(crx).size} B)  sha256 ${sha256(crx)}`);
    lines.push(`- 文件数: ${files.length}`);
    if (note) lines.push(`- 备注: ${note}`);
    const entry = { ver: version, block: lines.join('\n') + '\n' };

    // 旧条目剔除同名版本，新条目放最后（时间顺序）
    const kept = cur.entries.filter(e => e.ver !== version);
    kept.push(entry);
    const out = cur.head.replace(/\s+$/, '') + '\n\n' + kept.map(e => e.block).join('\n');
    fs.mkdirSync(DIST, { recursive: true });
    fs.writeFileSync(LEDGER, out);
    console.log('已追加 LEDGER 记录: ' + version);
}

const mode = process.argv.includes('--print') ? 'print' : 'append';
if (mode === 'print') printLedger(); else appendEntry();
