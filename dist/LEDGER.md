# LEDGER

> 内部流水账：每次构建写一条，仅记录版本行为与校验值，不含功能介绍。

## 1.2.0 — 2027-01-01 10:09
- 版本: 1.2.0
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.2.0.zip  (28268 B)  sha256 745edb443918d3449b886ccc21626e8afea890d2643b334d7ab1a0b847b01c7c
- crx: PMVHavenAutoAssistant-v1.2.0.crx  (28839 B)  sha256 e65a6ef6bc83f005cf5e392b12bdb8a77279375f3d4cff891de46a33353dbf17
- 文件数: 9
- 备注: 默认每次新浏览器会话全关（storage.session 复位）；每次使用检测 GitHub Release 新版本，页面小面板提示并可直接点 Update 下载 crx；面板骨架改 DOM API 构建

## 1.3.0 — 2027-01-01 11:09
- 版本: 1.3.0
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.3.0.zip  (31624 B)  sha256 0102f17a51ab2818ecd3c62decbdfddf72d78f2fb1aaffbfffa921b9d02d70f6
- crx: PMVHavenAutoAssistant-v1.3.0.crx  (32195 B)  sha256 877ebf75a5cbf29b3d3686724b2ad6f416f9f1912bde8dc01c3483c49a1ae8fe
- 文件数: 10
- 备注: v1.3.0：完全自动更新（background.js Service Worker + scripts/updater.mjs 本地守护进程 127.0.0.1:47613；自动下载/原子替换插件目录/自动重载；守护进程不可用时降级下载 crx）；面板按钮改「⚡ 自动更新」；修复弹窗版本号写死 v1.2.0（改为运行时读 getManifest）；verify 新增 D2 版本一致性检查

## 1.3.1 — 2027-01-01 11:21
- 版本: 1.3.1
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.3.1.zip  (34460 B)  sha256 03f5873dece620214391d660a4b0e11596ce33fd523867bddcd3a0c2a9b1a468
- crx: PMVHavenAutoAssistant-v1.3.1.crx  (35031 B)  sha256 193e4d657fe1f329bba42187257d7a2a11f518b6f6542a0cfe306f1778949269
- 文件数: 10
- 备注: v1.3.1（原误标 1.4.0，按用户版本规则归位）：移除总开关（面板/popup 彻底去掉 master，仅留 6 个子功能，旧 auto_master 键忽略）；修复全屏↔退出来回跳转（原生 fullscreenchange/pointerlock/visibility 退出信号并入 15s 重试窗口 + 1s 重试节流 + rAF 补标记 + 只退一次原生全屏）；更新检测改每 5 分钟一次并新增「🔄 检查更新」手动拉取（有新版本即出现「⚡ 自动更新」）；弹窗版本号动态读 manifest（1.3.1）
