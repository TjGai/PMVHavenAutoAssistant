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

## 1.3.1 — 2027-01-01 11:24
- 版本: 1.3.1
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.3.1.zip  (34460 B)  sha256 b13e2ab7a2c61f8773744ea4481b4f6071da3decb45401a952d7dffdef7e319a
- crx: PMVHavenAutoAssistant-v1.3.1.crx  (35031 B)  sha256 e93b935d5955610e1cc6bb47c76df9c097a453f4aaeaca9e72a4d115fd65f245
- 文件数: 10
- 备注: v1.3.1：移除总开关（面板/popup 彻底去掉 master，仅留 6 个子功能，旧 auto_master 键忽略）；修复全屏↔退出来回跳转（原生 fullscreenchange/pointerlock/visibility 退出信号并入 15s 重试窗口 + 1s 重试节流 + rAF 补标记 + 只退一次原生全屏）；更新检测改每 5 分钟一次并新增「🔄 检查更新」手动拉取（有新版本即出现「⚡ 自动更新」）；弹窗版本号动态读 manifest（1.3.1）

## 1.3.2 — 2027-01-01 11:52
- 版本: 1.3.2
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.3.2.zip  (34778 B)  sha256 e4b38a9fdcc0e273485a33d181d687845e59e924c45de3b2d92860fcb9db6435
- crx: PMVHavenAutoAssistant-v1.3.2.crx  (35349 B)  sha256 20a553266169e30ae0fbf56fcdfc45428e6ca9bad80d5f1e67dce5609a585e90
- 文件数: 10
- 备注: v1.3.2：修复「🔄 检查更新」在自动检测进行中被吞点击（manual 现可作废 in-flight 请求并重发，点一下必有反馈）；检查超时（8s）改为按失败处理，不再拿旧结果冒充最新；其余同 v1.3.1（无总开关 / 全屏来回跳修复 / 5 分钟检测 / 检查更新→自动更新两段式点击）

## 1.4.0 — 2027-01-01 12:05
- 版本: 1.4.0
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.4.0.zip  (37500 B)  sha256 4e22f895cf303de5bb31a2e42474391875cc9ad383478cc3d0bb46e9e33ae623
- crx: PMVHavenAutoAssistant-v1.4.0.crx  (38071 B)  sha256 982b3c10d5f411a269d58e529bda5e62abc137e6926f5146c03ff28212ffb3a2
- 文件数: 10
- 备注: v1.4.0（新增功能）：工具栏弹窗新增「版本更新」区 —— 「🔄 检查更新」点击即拉 GitHub 最新 Release，有新版本出现「⚡ 自动更新」再点一下发 pmv_update_apply 走完全自动链路（本地守护进程替换文件 + SW 自动重载），无守护进程时降级下载 crx；顺手修 background.applyNow() 漏传 updated/pendingReload 导致「已应用」被误判为「未取到新版本」，并把 /check 超时从 2.5s 放宽到 20s（下载+解压需要时间）

## 1.4.1 — 2027-01-01 12:27
- 版本: 1.4.1
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.4.1.zip  (37979 B)  sha256 e08592e098c2bc1b58fd490afd890af9d1656bdd44562fffe15b442f5c45774a
- crx: PMVHavenAutoAssistant-v1.4.1.crx  (38550 B)  sha256 e0d2b348a25ba9b70866c4e2a58175b7a25f5e40eaa3d556ec7aed7713fc2be5
- 文件数: 10
- 备注: v1.4.1：更新检测交互按用户口径调整（逻辑不变）—— 每 5 分钟检测一次新版本；检测到有更新时仅在面板更新行显示「🆕 发现新版本 vX（当前 vY）」+「⬇ 立即更新」按钮（更新按钮由「⚡ 自动更新」改名，是否更新由用户自己点）；断网/检测失败不再显示失败提示，按「✅ 已是最新版本」正常显示；不弹通知提示（面板通知条只在点击「立即更新」后的进行中/完成时出现）；弹窗同步同口径（离线显示已是最新、按钮叫「立即更新」）。

## 1.5.0 — 2027-01-01 12:50
- 版本: 1.5.0
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.5.0.zip  (41582 B)  sha256 df30fb4b03969b275aeea74f08ae21c9aae14159da058ad3f235172652555cde
- crx: PMVHavenAutoAssistant-v1.5.0.crx  (42153 B)  sha256 53f712c8ce438d44ec1ebf896f579d26cfb87c3b4d095e6bb487217b2399f6cc
- 文件数: 10
- 备注: v1.5.0

## 1.5.1 — 2027-01-01 13:12
- 版本: 1.5.1
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.5.1.zip  (43436 B)  sha256 9f1ef6706ec19fe76e95a6392370fc74690c63f308c3594604b08490882a035b
- crx: PMVHavenAutoAssistant-v1.5.1.crx  (44007 B)  sha256 4165f03ad7ba1c46293d28edb2846c580b9fa0857c134d11ddf6d61a22673b19
- 文件数: 10
- 备注: v1.5.1

## 1.6.0 — 2027-01-02 09:56
- 版本: 1.6.0
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.6.0.zip  (44259 B)  sha256 03ae1c10904132637e01b9f3a03095011acc18b639b89afa7dd8e904ca7a36eb
- crx: PMVHavenAutoAssistant-v1.6.0.crx  (44830 B)  sha256 37b4b8418e8537897a6dcfc70a09a82b5d517a150c5764a8a01707eed5ae1751
- 文件数: 10
- 备注: v1.6.0

## 1.6.1 — 2027-01-02 10:03
- 版本: 1.6.1
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.6.1.zip  (44566 B)  sha256 64581a2961ce04a6f325fc70a85e2af703c854120835f5250e22333abbb6381d
- crx: PMVHavenAutoAssistant-v1.6.1.crx  (45137 B)  sha256 3243ef85e0ba5dd4243a619a3703e7bd9741b1d37250c215fa1a5e172144707f
- 文件数: 10
- 备注: v1.6.1

## 1.7.0 — 2027-01-02 10:59
- 版本: 1.7.0
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.7.0.zip  (54362 B)  sha256 7aaaa064dc30cbe39d967b6d8413369e8a31b7f745da815fb6c1b8bdd3aa2b27
- crx: PMVHavenAutoAssistant-v1.7.0.crx  (54933 B)  sha256 09431acee526e666627f41513702460e598a0ed92a0ba10460a28c09c1cd6d5b
- 文件数: 13
- 备注: v1.7.0

## 1.7.1 — 2027-01-02 11:58
- 版本: 1.7.1
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.7.1.zip  (54407 B)  sha256 84fc3de56d7b98bd821041579bd67f5115e2d0ac444c6304d40959e84619fc97
- crx: PMVHavenAutoAssistant-v1.7.1.crx  (54978 B)  sha256 0b3f3f02b3de70a1ad6169b419ddbe27f2d11fba034079ef561a7a4b808ee408
- 文件数: 13
- 备注: v1.7.1：版本测试发布（无功能改动），验证内置更新器 1.7.0 → 1.7.1 自动更新链路

## 1.7.2 — 2027-01-02 12:40
- 版本: 1.7.2
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.7.2.zip  (56269 B)  sha256 37be8762b08666d7fa133b358f16c02379e7cf818db973079293306140e3589f
- crx: PMVHavenAutoAssistant-v1.7.2.crx  (56840 B)  sha256 eef952760c2456c1551ea3021188d17715bc648aab7da69a6a88fba1abd14bd0
- 文件数: 13
- 备注: v1.7.1

## 1.7.3 — 2027-01-02 12:46
- 版本: 1.7.3
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.7.3.zip  (57373 B)  sha256 3ae4388dcb31ac0293acfc05a26e2b68abdc21bf4e40b5c980e412dc4e84c9ef
- crx: PMVHavenAutoAssistant-v1.7.3.crx  (57944 B)  sha256 5b5affaa90b7b5a0fdaeeaac17bb83833152f0e01a5887f0eb98bee42f42979e
- 文件数: 13
- 备注: v1.7.2

## 1.7.4 — 2027-01-02 13:11
- 版本: 1.7.4
- 扩展ID: ehfaifmphgidjffemdoofienffiglepa
- zip: PMVHavenAutoAssistant-v1.7.4.zip  (58051 B)  sha256 0a436d27a78379a3ceb05fa369bd0a6775bb4a8ee99b5fd6689c39d3f159f81f
- crx: PMVHavenAutoAssistant-v1.7.4.crx  (58622 B)  sha256 e262f0630f36fbd376f41ec40863dec2ea684236628a396967ab6ae07ef7ea82
- 文件数: 13
- 备注: v1.7.3
