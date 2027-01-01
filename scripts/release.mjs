#!/usr/bin/env node
/* =========================================================================
 * PMV Haven Auto Assistant — 发布打包脚本（.crx3 + .zip 双产物）
 *
 * 用法:
 *   node scripts/release.mjs                  # 构建当前版本（读 manifest.json）
 *   node scripts/release.mjs --version 1.2.0  # 仅打印目标版本校验
 *   node scripts/release.mjs --clean          # 清理 dist/ 后重建
 *
 * 产物:
 *   dist/PMVHavenAutoAssistant-v{version}.zip
 *   dist/PMVHavenAutoAssistant-v{version}.crx   （CRX3 签名包）
 *   dist/PMVHavenAutoAssistant-v{version}.crx.sha256
 *
 * 签名密钥:
 *   默认 ~/.key/PMVHavenAutoAssistant.pem（权限 0600，不进仓库）
 *   可用环境变量 CRX_KEY_PATH 覆盖
 *   ⚠ 在新机器 / 新克隆的仓库上运行若缺少该密钥，脚本会报错中止（不会静默重建），
 *     因为换钥会改变扩展 ID。请把原密钥拷回该路径，或确认重来加 --allow-new-key。
 *   ✅ 密钥备份（强烈建议，离线保存，勿放公开仓库）：
 *       cp ~/.key/PMVHavenAutoAssistant.pem <U盘/私有网盘>
 *       # 恢复：mkdir -p ~/.key && cp <备份> ~/.key/PMVHavenAutoAssistant.pem && chmod 600 ~/.key/PMVHavenAutoAssistant.pem
 *       # 或：CRX_KEY_PATH=<备份路径> node scripts/release.mjs
 *
 * 说明:
 *   .crx 为 Chrome CRX3 格式 = 4字节魔数 + 4字节版本 + 4字节头长 + 头部(protobuf) + zip(含签名)。
 *   头部 crx_id 为公钥 SHA-256 前 16 字节，与 Chrome 判断扩展 ID 的规则一致。
 *   私钥只用于签名，绝不入库；换钥后扩展 ID 会变，需重新加载。
 * ========================================================================= */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'PMVHavenAutoAssistant');
const DIST_DIR = path.join(ROOT, 'dist');
const KEY_PATH = process.env.CRX_KEY_PATH || path.join(process.env.HOME || '~', '.key', 'PMVHavenAutoAssistant.pem');

// ---------- 小工具 ----------
function log(msg) { console.log(msg); }
function die(msg) { console.error('ERROR: ' + msg); process.exit(1); }
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

// 极简 protobuf varint / length-delimited 编码（CRX3 头部足够用）
function pbVarint(n) {
    const out = [];
    let v = BigInt(n);
    do {
        let b = Number(v & 0x7fn);
        v >>= 7n;
        if (v > 0n) b |= 0x80;
        out.push(b);
    } while (v > 0n);
    return Buffer.from(out);
}
function pbBytes(fieldNo, buf) {
    return Buffer.concat([pbVarint((fieldNo << 3) | 2), pbVarint(buf.length), buf]);
}
function pbString(fieldNo, str) { return pbBytes(fieldNo, Buffer.from(str, 'utf8')); }

// 公钥 → Chrome 扩展 ID（SHA-256 前 16 字节映射到 a-p 字母表）
function crxIdFromPub(pubBuf) {
    const digest = crypto.createHash('sha256').update(pubBuf).digest().subarray(0, 16);
    const chars = 'abcdefghijklmnop';
    let id = '';
    for (const b of digest) id += chars[(b >> 4) & 0xf] + chars[b & 0xf];
    return id;
}

// 签名：CRX3 要求 RSASSA-PKCS1-v1_5 + SHA-256
function signRsaSha256(data, privateKey) {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(data);
    signer.end();
    return signer.sign(privateKey);
}

// 读取 zip 并生成 CRX3 结构
function buildCrx3(zipPath, outPath, privateKey, pubDer) {
    const zipBuf = fs.readFileSync(zipPath);
    const signedHeaderData = pbString(1, 'pmvhaven-crx3'); // CrxFileHeader.signed_header_data
    const signature = signRsaSha256(signedHeaderData, privateKey);
    const proof = Buffer.concat([
        pbBytes(1, pubDer),        // AsymmetricKeyProof.public_key
        pbBytes(2, signature),     // AsymmetricKeyProof.signature
    ]);
    const header = pbBytes(2, proof); // CrxFileHeader.sha256_with_rsa
    const crx = Buffer.alloc(12 + header.length + zipBuf.length);
    crx.write('Cr24', 0, 'ascii');        // 魔数
    crx.writeUInt32LE(3, 4);              // 版本 3
    crx.writeUInt32LE(header.length, 8);  // 头部长度
    header.copy(crx, 12);
    zipBuf.copy(crx, 12 + header.length);
    fs.writeFileSync(outPath, crx);
    return crx;
}

// 获取/生成 RSA 私钥，返回 { privateKey, pubDer, crxId }
// 注意：换钥会让扩展 ID 变化，已安装的 crx 无法原地升级。所以缺钥时不静默重建，
// 必须显式传 --allow-new-key 才允许生成新钥（新 ID）。
const ALLOW_NEW_KEY = process.argv.includes('--allow-new-key');
function loadOrCreateKey() {
    ensureDir(path.dirname(KEY_PATH));
    if (!fs.existsSync(KEY_PATH)) {
        if (!ALLOW_NEW_KEY) {
            die('未找到签名密钥: ' + KEY_PATH + '\n' +
                '  · 这通常是因为在新机器/新克隆的仓库上运行。\n' +
                '  · 缺少原密钥会改变扩展 ID（Chrome 用户需卸载重装）。\n' +
                '  · 请把原密钥（~/.key/PMVHavenAutoAssistant.pem）拷回该路径，\n' +
                '    或确认要重新开始后加参数 --allow-new-key 生成新钥。');
        }
        log('· 未找到签名密钥，按 --allow-new-key 生成新的 RSA-2048 密钥：' + KEY_PATH);
        const pem = execFileSync('openssl', ['genrsa', '2048'], { encoding: 'utf8' });
        fs.writeFileSync(KEY_PATH, pem, { mode: 0o600 });
        try { fs.chmodSync(KEY_PATH, 0o600); } catch { /* ignore */ }
    } else {
        log('· 使用已有签名密钥：' + KEY_PATH);
    }
    const pem = fs.readFileSync(KEY_PATH, 'utf8');
    const privateKey = crypto.createPrivateKey(pem);
    const pubDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    const crxId = crxIdFromPub(pubDer);
    return { privateKey, pubDer, crxId };
}

// ---------- 主流程 ----------
function main() {
    const args = process.argv.slice(2);
    if (args.includes('--clean')) { fs.rmSync(DIST_DIR, { recursive: true, force: true }); log('· 已清理 dist/'); }

    const mfPath = path.join(SRC_DIR, 'manifest.json');
    if (!fs.existsSync(mfPath)) die('找不到 ' + mfPath);
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    const version = String(mf.version || '').trim();
    if (!/^\d+(\.\d+){0,3}$/.test(version)) die('manifest.version 非法: ' + JSON.stringify(mf.version));
    if (args.includes('--version')) { log(version); return; }

    const base = `PMVHavenAutoAssistant-v${version}`;
    ensureDir(DIST_DIR);
    const zipName = base + '.zip';
    const crxName = base + '.crx';
    const zipPath = path.join(DIST_DIR, zipName);
    const crxPath = path.join(DIST_DIR, crxName);
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(crxPath, { force: true });

    // 1) zip：根目录为 PMVHavenAutoAssistant/，排除系统垃圾文件
    //    -X 去掉 uid/gid/扩展时间戳，再统一文件 mtime，保证同源同版本重打包 sha256 可复现
    const FIXED_MTIME = new Date('2024-01-01T00:00:00Z');
    const touchRec = p => {
        for (const name of fs.readdirSync(p)) {
            const f = path.join(p, name);
            const st = fs.statSync(f);
            if (st.isDirectory()) touchRec(f);
            fs.utimesSync(f, FIXED_MTIME, FIXED_MTIME);
        }
    };
    touchRec(SRC_DIR);
    execFileSync('zip', ['-rq', '-X', zipPath, 'PMVHavenAutoAssistant', '-x', '*.DS_Store', '-x', '*/.DS_Store'], { cwd: ROOT });
    log('✔ 已生成 zip: dist/' + zipName + ' (' + fs.statSync(zipPath).size + ' B)');

    // 2) crx3
    const { privateKey, pubDer, crxId } = loadOrCreateKey();
    const crx = buildCrx3(zipPath, crxPath, privateKey, pubDer);
    log('✔ 已生成 crx3: dist/' + crxName + ' (' + crx.length + ' B)');
    log('  扩展 ID: ' + crxId + '  （首次加载 crx 时以 Chrome 实际显示为准，可用 chrome://extensions 核对）');

    // 3) sha256 校验值（附带文件，便于校验）
    const sha = crypto.createHash('sha256').update(crx).digest('hex');
    fs.writeFileSync(path.join(DIST_DIR, base + '.crx.sha256'), sha + '  ' + crxName + '\n');
    log('  crx sha256: ' + sha);

    // 4) 输出摘要
    log('');
    log('发布产物（dist/）:');
    log('  ' + zipName + '  — 解压后在 chrome://extensions 开发者模式「加载已解压的扩展程序」');
    log('  ' + crxName + '  — 拖入 chrome://extensions 即可安装');
}

main();
