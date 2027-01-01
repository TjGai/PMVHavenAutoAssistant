# LEDGER

> 内部流水账：每次构建写一条，仅记录版本行为与校验值，不含功能介绍。

## 1.2.0 — 2027-01-01 10:09
- 版本: 1.2.0
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.2.0.zip  (28268 B)  sha256 745edb443918d3449b886ccc21626e8afea890d2643b334d7ab1a0b847b01c7c
- crx: PMVHavenAutoAssistant-v1.2.0.crx  (28839 B)  sha256 e65a6ef6bc83f005cf5e392b12bdb8a77279375f3d4cff891de46a33353dbf17
- 文件数: 9
- 备注: 默认每次新浏览器会话全关（storage.session 复位）；每次使用检测 GitHub Release 新版本，页面小面板提示并可直接点 Update 下载 crx；面板骨架改 DOM API 构建

## 1.3.0 — 2027-01-01 11:00
- 版本: 1.3.0
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.3.0.zip  (31438 B)  sha256 721492f0ff3281f8946d5a018802eee97e9d7e2725b7fb8ce3327a7f319f51ab
- crx: PMVHavenAutoAssistant-v1.3.0.crx  (32009 B)  sha256 ee95009afecebaa3294a8d3ac39ddcb5a0c7a8331449a0a4ddca1f443b2f934f
- 文件数: 10
- 备注: v1.3.0：完全自动更新（background.js Service Worker + scripts/updater.mjs 本地守护进程 127.0.0.1:47613；自动下载/原子替换插件目录/自动重载；守护进程不可用时降级下载 crx）；面板按钮改「⚡ 自动更新」
