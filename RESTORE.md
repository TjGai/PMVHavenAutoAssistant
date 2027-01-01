# RESTORE — 克隆后继续维护

本地删库后，直接克隆本仓库即可继续维护升级：

```bash
git clone https://github.com/TjGai/PMVHavenAutoAssistant.git
cd PMVHavenAutoAssistant
```

## 仓库里已包含（克隆即有）

| 目录/文件 | 说明 |
|---|---|
| `PMVHavenAutoAssistant/` | 插件源码（manifest / content / popup / icons） |
| `verify/` | 静态验证、无头行为验证、历史报告、v5.0.0 基线快照 |
| `scripts/` | `release.mjs` 打 zip+crx、`ledger.mjs` 暗记录、`publish.mjs` 一键发布 |
| `dist/LEDGER.md` | 各版本暗记录（版本号/时间/校验值/备注） |
| `.gitignore` / `.gitattributes` | 产物与私钥不入库的规则 |

## 仓库里**没有**（需自备，且只能放本机）

签名私钥：`~/.key/PMVHavenAutoAssistant.pem`
- 公开仓库不能放私钥，丢了会改变扩展 ID。
- 请离线备份（U 盘 / 私有云盘），例如：
  ```bash
  cp ~/.key/PMVHavenAutoAssistant.pem <备份位置>
  ```
- 新机器恢复：
  ```bash
  mkdir -p ~/.key
  cp <备份> ~/.key/PMVHavenAutoAssistant.pem
  chmod 600 ~/.key/PMVHavenAutoAssistant.pem
  ```
- 或用环境变量指定：`CRX_KEY_PATH=<备份路径> node scripts/release.mjs`

> `dist/*.zip` / `dist/*.crx` 不入库，历史产物从 GitHub Release 下载；需要时可重新构建。

## 克隆后要做的事

1. 恢复签名私钥到 `~/.key/PMVHavenAutoAssistant.pem`（否则 `release.mjs` 会报错中止）。
2. `node verify/verify.js` 复查静态验证。
3. 改 `PMVHavenAutoAssistant/manifest.json` 的 `version`。
4. `node scripts/publish.mjs`（或 `--version 1.2.0`）一键发版：构建 zip+crx → 写 LEDGER → commit/push → tag → GitHub Release 上传产物。
