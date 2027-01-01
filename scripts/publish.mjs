#!/usr/bin/env node
/* =========================================================================
 * PMV Haven Auto Assistant — 一键发布（构建双产物 + 打 tag + 推送 + GitHub Release）
 *
 * 用法:
 *   node scripts/publish.mjs                       # 用 manifest.json 的当前 version 发布
 *   node scripts/publish.mjs --version 1.2.0       # 发布前先改 version（不动源码则报错提示）
 *   node scripts/publish.mjs --dry-run             # 只构建 + 生成文件，不 commit/push/release
 *   node scripts/publish.mjs --skip-verify         # 跳过静态验证
 *
 * 流程:
 *   1) 静态验证 verify/verify.js（失败即中止）
 *   2) scripts/release.mjs 生成 dist/*.zip + dist/*.crx + sha256
 *   3) scripts/ledger.mjs 追加暗记录条目到 dist/LEDGER.md
 *   4) git add/commit（message 只有 "v<version>"）→ push
 *   5) git tag -a v<version> → push tag
 *   6) gh release create v<version> --notes="v<version>" --title="v<version>"
 *      上传 zip + crx
 *
 * 发布说明与仓库首页刻意保持极简（仅版本号），详细的变化记录只留在 LEDGER.md 与 commit 历史。
 * ========================================================================= */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'PMVHavenAutoAssistant');
const DIST = path.join(ROOT, 'dist');

function arg(name, def) {
    const i = process.argv.indexOf('--' + name);
    return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = n => process.argv.includes('--' + n);
function run(cmd, args, opts = {}) {
    const r = spawnSync(cmd, args, { cwd: ROOT, stdio: opts.capture ? 'pipe' : 'inherit', encoding: 'utf8' });
    if (r.status !== 0 && !opts.allowFail) {
        console.error(`✗ 命令失败: ${cmd} ${args.join(' ')}`);
        if (r.stderr) console.error(r.stderr);
        process.exit(r.status || 1);
    }
    return r;
}

// ---------- 0) 校验 / 可选改号 ----------
const mfPath = path.join(SRC, 'manifest.json');
const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
const want = arg('version', null);
if (want && want !== mf.version) {
    // 仅改 manifest 的 version 字段（其他文件里的版本字符串靠发布前统一，这里提示）
    console.log(`· 修改 manifest.version: ${mf.version} → ${want}`);
    mf.version = want;
    fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2) + '\n');
}
const version = JSON.parse(fs.readFileSync(mfPath, 'utf8')).version;
const tag = 'v' + version;
const base = `PMVHavenAutoAssistant-${tag}`;
console.log(`== 发布 ${tag} ==`);

// ---------- 1) 静态验证 ----------
if (!has('skip-verify')) {
    console.log('· 静态验证 verify/verify.js ...');
    const r = run('node', ['verify/verify.js'], { capture: true, allowFail: true });
    const out = (r.stdout || '') + (r.stderr || '');
    const m = out.match(/汇总:\s*PASS\s*(\d+)\s*\/\s*FAIL\s*(\d+)/);
    if (r.status !== 0 || (m && Number(m[2]) > 0)) {
        console.error('✗ 静态验证未通过，已中止发布。');
        console.error(out.slice(-2000));
        process.exit(1);
    }
    console.log('  ' + (m ? m[0] : '通过'));
}

// ---------- 2) 构建 zip + crx ----------
console.log('· 构建 zip + crx ...');
// release.mjs --clean 会清空 dist/，先把历史 LEDGER 内容留在内存里，构建后写回再追加
const ledgerPath = path.join(DIST, 'LEDGER.md');
const prevLedger = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : '';
run('node', ['scripts/release.mjs', '--clean']);
if (prevLedger) fs.writeFileSync(ledgerPath, prevLedger);
const zipPath = path.join(DIST, base + '.zip');
const crxPath = path.join(DIST, base + '.crx');
if (!fs.existsSync(zipPath) || !fs.existsSync(crxPath)) {
    console.error('✗ 产物缺失: ' + zipPath + ' / ' + crxPath); process.exit(1);
}

// ---------- 3) 暗记录 ----------
console.log('· 写入 LEDGER ...');
// 本期变化说明：--note 优先；否则用 commit 标题，若只是纯版本号（无信息量）则不覆盖旧备注
let note = arg('note', '');
if (!note) {
    const prevLog = run('git', ['log', '-1', '--format=%s'], { capture: true, allowFail: true }).stdout.trim();
    if (prevLog && prevLog !== tag) note = prevLog;
}
run('node', ['scripts/ledger.mjs', '--version', version, '--note', note]);

if (has('dry-run')) {
    console.log('· --dry-run：跳过 git commit / push / release');
    process.exit(0);
}

// ---------- 4) git commit + push ----------
console.log('· git 提交 ...');
run('git', ['add', '-A']);
const status = run('git', ['status', '--porcelain'], { capture: true }).stdout.trim();
if (status.length > 0) {
    // 提交信息只写版本号：仓库历史里不出现任何功能介绍
    run('git', ['commit', '-q', '-m', tag]);
    console.log('  commit: ' + run('git', ['log', '--oneline', '-1'], { capture: true }).stdout.trim());
} else {
    console.log('  无需提交（工作区干净）');
}
const pushed = run('git', ['push', 'origin', 'main'], { capture: true, allowFail: true });
console.log('  push main: ' + (pushed.status === 0 ? 'ok' : '跳过/失败（' + (pushed.stderr || '').split('\n')[0] + '）'));

// ---------- 5) tag ----------
const hasTag = run('git', ['rev-parse', '-q', '--verify', 'refs/tags/' + tag], { capture: true, allowFail: true }).status === 0;
if (!hasTag) {
    run('git', ['tag', '-a', tag, '-m', tag]);
    console.log('  新建 tag: ' + tag);
} else {
    console.log('  tag 已存在: ' + tag);
}
run('git', ['push', 'origin', tag], { capture: true, allowFail: true });

// ---------- 6) GitHub Release ----------
console.log('· 创建 GitHub Release ...');
const exists = run('gh', ['release', 'view', tag], { capture: true, allowFail: true }).status === 0;
if (exists) {
    // 已存在：仅补传产物
    run('gh', ['release', 'upload', tag, zipPath, crxPath, '--clobber']);
    console.log('  已更新上传产物');
} else {
    // 说明文本只有版本号，没有任何功能介绍
    run('gh', ['release', 'create', tag, zipPath, crxPath,
        '--title', tag,
        '--notes', tag]);
    console.log('  已创建 release');
}
console.log('✔ 发布完成: ' + tag + '  (zip + crx)');
