# Nexum browser 原生验收记录

## 2026-12-06：文档引用与容量诊断生命周期修复（本地候选）

- Agent HEAD `84e004ece83c5a74b7aea992f2b78a2bd7b424e8`（v1.1.5）加本轮未提交工作区。新增组件复现：同一文档每租约查询 2,000 个节点，旧实现第二个租约保留 4,000 个 Ref，回归断言失败（`run_a98ef5b53e6534aec4da93c3b09db789`）。这确认了旧实现的引用累积缺陷，不证明生产历史每次 QUEUE_FULL 都由该缺陷触发。
- 修复文档所有者切换、动作临时 Ref、无需固定 Ref 的原生求值、精确 world 清理和等待器到期回收；保留既有容量上限与真实停止合同，添加固定容量分类安全投影。
- Node v24.22.1 / pnpm 10.34.5：新增引用及错误专项 7/7 通过，含 100 个连续租约各 2,000 个固定 Ref、100 次各 2,000 节点的原生节点模拟解析、10,000 次串行动作临时 Ref、旧所有者/动作清理与真实上限触发。Browser 完整 `pnpm check` 899/899、0 跳过、0 失败（`run_0e30dcaccffd3faf05d30a71ee0d94dc`）；Agent 完整 `pnpm check` 693/721 通过、28 跳过、0 失败（`run_1d2e1efc2c27b707df032bea58de36d8`），两项退出 0。
- 以上为本地源码构建、组件和 Core 回归证据；本候选尚未完成真实 Chrome 连续下载、生产历史故障复现或多平台原生专项，未提交、推送、发布、部署、重启服务或替换用户浏览器。

## 2026-12-05：Chrome 无痕窗口支持（本地候选）

- 用户确认按同一 MV3 扩展／Browser SDK 支持无痕窗口，使用原生 `spanning` 与 `isAllowedIncognitoAccess`，不自动授予访问权限。握手、快照、窗口/标签 SDK 与发现脚本使用真实权限、窗口身份及无痕标志；未指定新标签窗口和临时内容默认普通窗口，跨普通/无痕移动拒绝，撤权使旧代际和租约失效，管理审计不留无痕标题/URL。
- 当前本地 Agent HEAD `834cee0` 加工作区变更，Node v24.22.1：Browser `pnpm check` 885/885 通过、0 跳过；Agent `pnpm check` 692/720 通过、28 跳过、0 失败，两者退出 0。
- macOS 隔离 Chrome for Testing Headful，真实 MV3 Worker + Core/Registry/SDK，Remote 隔离测试 Agent：`node --experimental-vm-modules --test test/native-incognito.acceptance.mjs` 1/1 通过、0 失败/跳过，退出 0。实测原生权限 false→true→false、同一 Browser 发现与定向创建、页面输入点击、同源 Cookie/localStorage/sessionStorage 隔离、默认新标签普通上下文、撤权后旧目标 `TARGET_GONE`。证据 Run `run_2fc5c001a0c00b2adebad99777ba70c1`。
- 原生前序失败保留：初始临时 Profile 未开启开发者模式，权限变更触发 Chrome 重载后 `unsupportedDeveloperExtension=true`，造成失联；仅在夹具专属 Profile 通过 Chrome 原生扩展管理界面设置开发者模式，等待真实 ENABLED 后观察握手；纠正验收脚本 `waitForLoadState` 参数和异步 Popup 导航竞态后通过。没有修改用户浏览器 Profile 或线上 Agent。
- 本证据不覆盖真实 Local 连接、Linux/Windows、BitBrowser、CBM 的无痕专项、全部文件能力或生产安装后的用户现场；这些组合保留未验，不替代既有 Phase 55 deferred 项。未发布 npm、未部署或升级实际插件。

## 2026-12-05：无痕窗口 Review 修复与复验（本地候选，原生阻塞）

- 基于 Agent HEAD `834cee0` 加未提交工作区修复五项 Review：spanning 连接原始异常诊断最小化、派发前权限/窗口校验与准确回执、普通标准窗口选择回退、已确认标签关闭的目标级失效及资源清理、扩大真实 Local/Remote 原生专项。保留用户取消/不明 detach 时的安全停止、原生授权边界及既有连接/租约架构。未改变用户 Profile 或实际安装。
- 定向组件复验 16/16 通过（`run_024ed410cc883ba3ac7d87aabf732119`）；Node v24.22.1，Browser `pnpm check` 893/893 通过、0 跳过（`run_5595e5283d72ac56cc5f656f09f370b1`），Agent `pnpm check` 692/720 通过、28 条平台条件跳过、0 失败（`run_27a0f6437eb77dd7663841ea6ff923fa`），两项完整门禁退出 0，新增原生脚本语法检查通过。
- 本轮原生专项扩展至两种连接模式，包含实际授权变化、精确拒绝回执、截图字节、接管恢复/旧引用、关闭最后一个无痕窗口与待完成操作、重开会话存储清理、活跃 Run 撤权及普通标签继续可用。实际执行 `node --experimental-vm-modules --test --test-concurrency=1 test/native-incognito.acceptance.mjs` 两组均在隔离浏览器启动阶段因之前的 CfT 路径不存在（spawn ENOENT）失败，尚未进入行为断言（`run_78f594b8f5e013663d797d4ff546a08d`）。
- 检查官方 CfT 160.0.8160.0 ARM64 下载包，HTTPS 请求成功、实际归档长度 202279543 字节与服务端相符；临时解包后 `codesign --verify --deep --strict` 未通过（`code has no resources but signature indicates they must be present`），不放宽校验、不运行该应用，已清理本轮专属临时目录（`run_f95a9cc9148496423bff1bc4f0e7c879`）。现有 CI 下载脚本仅支持 x64 GitHub-hosted runner，不能冒充 runner 或套用不匹配的 SHA-256。没有以日常 Chrome 替代隔离二进制。新版 macOS Local/Remote 原生验收仍阻塞，前一小节的 Remote 1/1 仅为旧候选证据。
- 本轮未提交、发布、部署；Linux/Windows、BitBrowser/CBM 无痕组合及既有 Phase 55 未验/deferred 状态保留。组件修复结果不代替原生发布门禁。

## 2026-12-05：Dev Linux 无痕专项复验（当前优化候选，Local/Remote 通过）

- 用户确认在 Dev 验收当前无痕优化候选；新 Dev `nexum-dev`（PVE CT 101，Linux amd64，10.168.155.167），现有 `/apps/nexum-browser-test` 隔离目录内独占工作区。源码来自 Yi Mac Agent HEAD `834cee066f53e651d6df761af4046562c12654ab` 加当时未提交工作区，976 个实际文件，逐文件 SHA-256 验证通过；冻结 manifest `42751cf0b03369af07de10a06845dc3167e9708eb0fcffc52a8dc439960a9853`，测试文件 `33c483f3c18a19d0d1d32a022791480907602cdb62c4eef39a37bae2671e182b`，构建后复核源文件无差异。固定 Node v24.22.1、pnpm 10.34.5，Core/Extension SDK/Browser 依赖锁定安装、构建及 Browser typecheck 全部退出 0。
- Linux Chrome for Testing 159.0.8154.6、独立 Xvfb Headful、非 root 用户、原生用户命名空间与既有 AppArmor chrome 配置；不禁用沙箱。首次启动 Xvfb 因 `/usr/bin/xkbcomp` 缺失退出，未派发 Browser 业务；复用已有独立 xkbcomp 的仅 Xvfb 路径映射后通过，不改系统全局组件。`node --experimental-vm-modules --test --test-concurrency=1 test/native-incognito.acceptance.mjs` 2/2，0 失败/取消/跳过，退出 0；Remote 20.233s、Local 17.738s。
- 两组均验证权限 false→true→false、拒绝回执 `CAPABILITY_NOT_ALLOWED / dispatched=false / effect=none`、同一 Browser 私有/普通窗口发现及定向创建、输入点击、真实截图（两组均 8891 字节，PNG/JPEG 签名断言）、Cookie/localStorage/sessionStorage 隔离、默认普通窗口、接管后旧 Tab/Locator `STALE_REF`、原生关闭最后一个无痕窗口后待完成操作和旧目标 `TARGET_GONE` 且普通页面继续可用、重开无痕上下文存储清空。活跃 Run 撤权时在途结果均 `UNKNOWN_RESULT`；旧句柄 Remote `EXTENSION_OFFLINE`、Local `INVALID_TARGET`，重连后旧无痕目标均 `TARGET_GONE`。
- 真实隔离 MV3 Worker + 编译后的 Core/Registry/SDK 原生 conformance fixture；不等同于升级运行中 Dev Cloud/Native Agent。验收 Run `run_75ab8ab3bda1b85c145253a38d08f02c`，源同步 `run_481ca1a5a6bdbade7bf8f0b882b122ad`，构建 `run_3cf10a205c7f35034fb1fd1f53970cd2`，清理 `run_78f60c93c496b845a716350d2e38951e`。证据目录 `/apps/nexum-browser-test/incognito-20261205-cbacfM` 中保存 manifest、原生输出、失败/成功回执及 cleanup.json；原生日志 SHA-256 `41ee46ac604e88b4c792bb7d772f70b13ad94fa1366737784e5bbbbf0acb291c`。Xvfb 最终强制终止，回读无残留专属进程、Profile、显示 socket/lock 或 Xauthority；清除本次临时源码、安装树、缓存与归档，保留证据。未提交、推送、发布、部署，未改变生产或日常浏览器。新版 macOS 原生阻塞、Windows、BitBrowser/CBM 无痕专项及整 Phase 其他未验收条件仍独立保留。

## 2026-12-05：1.1.5 生产配置候选制品（已制作，未发行）

- 用户授权制作 SDK／Browser／Production 扩展制品，不包含提交、推送、创建正式 tag、npm 发布或生产部署。实际查询 Agent 远程稳定标签及两个 npm 包的 `latest` 均为 1.1.4，1.1.5 当时未占用；选择 1.1.5 作为未发布的候选版本，仅在隔离构建副本执行与发行 prepare 一致的四份版本元数据转换，不伪造正式 Git tag/CI。源 Agent HEAD `834cee066f53e651d6df761af4046562c12654ab` 加未提交工作区，976 文件固定清单 SHA-256 `3e316a85435719a1b12cba2742c5d1200cfac8305dff436abdd48977d815ee03`，与上一 Dev 原生验收快照只有本验收文档变化，产品源码与测试一致；构建后全部源文件与记录的版本转换逐字节匹配。
- Dev CT101 `nexum-dev` 独占候选目录，固定 Node 24.22.1／pnpm 10.34.5／npm 11.21.0（初次 npm 版本检查因 shell 命令缓存失败，独立核对实际 11.21.0 后续跑）；冻结依赖、SDK 构建、Browser `pnpm check` 893 项（892 通过、1 跳过、0 失败）、仓库 `node scripts/npm-release.mjs verify` 退出 0，SDK 4 文件、Browser 201 文件（`run_1a29b83baee4c6f8b0104f3f21c308d3`）。Linux Core 首轮 720 项中 663 通过、28 失败、29 跳过：缺少 `.git` 元数据与隔离 UID 1000 未登记系统账户，原失败日志保留（`run_8d0325cf452b20c40ce0fc28912a0953`）；同一固定快照、同版本注入在带真实 Git 元数据与有效账户的 Mac 独立副本完整 `pnpm check` 691 通过、29 跳过、0 失败，退出 0（`run_890ed9e60f935dc4065132bbe7516fa2`），该副本已清除，不将 Linux Core 门禁写成通过。
- 生产候选目录 `/apps/nexum-browser-test/production-candidate-1.1.5-J47Edz/artifacts`：`nexum-hub-sdk-1.1.5.tgz` 7892 字节 SHA-256 `c8b676da22e6066b4cc964613e2bb624a7fcfeb44fd6e1f97b0fa1ae24946bdd`；`nexum-hub-browser-1.1.5.tgz` 1013287 字节 SHA-256 `30023bb2e4c156e07b9a234b01800e8d8ea4045c050c59085d11de65545e9f89`；`nexum-browser-production-1.1.5.zip` 415331 字节 SHA-256 `ae6079b707be57813b0165055a8b676f759f65166e4f0cfd838e443ac4153128`，44 文件从实际 npm 包提取且一致。两 tarball 的 npm SRI、SHA1、完整归档清单与安全路径通过；新消费环境真实安装两 tarball，205 文件一致，公开 SDK／Browser／extension 模块导入成功；实际 `preparePlugin`／`inspectInstallation` 在独立临时工作区验证生产与开发配置、版本、固定扩展 ID、43 个资产、权限、profile mismatch 拒绝及空公共 bootstrap（`run_b9ea6d513f6bc837bf27d7a37e60e2a7`）。Production assetRevision `9cb54c4ea0babf97a7648e25f559643fd82805186e33cb7991f0e489f175d066`，ID `cpbcdiihflnhkocdlgfimhbdfjcdoncg`，端口 29040–29049；Development assetRevision `6590db0749c6525cf36827cfef942ba910f90a3f82d623d522141e9af17bd15a`，端口 29030–29039。
- 从实际安装的 1.1.5 Browser 包复制 201 个字节核验文件至隔离原生夹具，不改变产品源码，复用当前编译 Core 与既有测试代码（测试 SHA-256 `33c483f3c18a19d0d1d32a022791480907602cdb62c4eef39a37bae2671e182b`）。Dev Linux Chrome for Testing 159.0.8154.6 Headful Local/Remote 2/2 通过、0 失败/跳过，Remote 19.074s、Local 20.164s，权限、同 Browser 发现/定向创建、输入点击、8891 字节截图、存储隔离、旧 epoch 失效、关闭最后无痕窗口及活跃 Run 撤权均实测；`run_bf919713b52d3b44df5f2f63745ba078`，日志 SHA-256 `33542402fd8c59bc2b9091acbad446fd4e0aaff0c4afbe419795b516304f619d`。这是 development 隔离真实 Chrome + Core fixture，不是在运行中的 production Agent 上安装或启用。
- 制品目录保留 `candidate-release.json`（SHA-256 `9c6dac4407c7ffdb60976d7a224dbc8e4471b9026fd42ae94eeec28dd2ca83ec`）和 `SHA256SUMS`。独立清理/读回 `run_82943bcff57e2ab38795c1af961a1313`：无残留任务进程、Profile、显示 socket/lock；清理本次编译源码、安装树、工具与缓存，仅保留制品、冻结源归档、manifest、日志及验收回执。生产候选制作通过，不等同于正式 Git tag、正式 CI/OIDC 发行或生产部署；新版 macOS/Windows、BitBrowser/CBM 无痕专项及 Phase 55 其他未验项仍保留。

## 2026-11-26：正式版候选历史导航与取消恢复（本地源码，未发布）

- Test Mac 的 next.37 历史回退/前进在 `domcontentloaded` 等待下曾出现 URL 已恢复但返回 TIMEOUT；旧模拟事件夹具的 3 个新增场景在修复前全部失败。完成阶段按真实活动顶层文档及 URL 核对，`load` 可以确认缺失的 `DOMContentLoaded`；同文档历史状态和片段事件确认实际页面状态，不提升文档版本。修复后 3 项及原有 2 项相关回归通过。
- 隔离 Chrome for Testing 142.0.7444.162 原生专项 2/2 通过：交替等待 DOMContentLoaded/load 的 8 次回退/前进，片段历史的 URL 和文档版本，等待取消后的资源清理、另一 Run 对同一文档恰好点击一次。首次夹具未先建立可靠历史条目，随后发现共享 ExecutionFixture 未从已关闭资源行生成终态 cleanup；修正夹具并保留资源与原生所有权断言。未使用用户浏览器 Profile 或重启 Dev Agent。
- 隔离 HostRunner 扩大压力测试共 2,228 次 Worker 创建/确认退出，峰值同时存在 16 个，期末活跃 Worker 为 0，临时根清理通过；期末 RSS 262.9 MiB，采样峰值 287 MiB，测试时长约 59 秒。此为短时进程测试，不能代替长期驻留 Agent、Browser 多平台或正式发布验收。
- Windows 真机 next.37 依赖已安装但 Browser 未登记，原 Open 报 package_manifest_invalid；已增加 Windows 原生 pnpm Junction/Hardlink 与越界拒绝门禁，Windows amd64 测试制品交叉编译成功。设备上传授权返回 path_not_allowed，未运行该制品，也未替换实际 Agent。最终候选 SHA 的远程 CI 和 Windows 安装/升级/激活闭环仍未确认。

## 2026-11-25：插件构建资产一致性（本地候选，未发布）

- 原 Dev Chrome 同版本号下仍出现下载精确授权失败；新加载的隔离插件交付正常，移除受管下载凭证的负对照复现拒绝，原 Chrome 重新加载后 HTTP、Data URL 下载及字节校验通过。由此优化实际构建身份校验，而非放宽下载授权。
- 构建从实际资产字节生成确定性 SHA-256 assetRevision，固化于 Worker 静态导入的 profile.js；安装时核验暂存资产，hello/ready 双向校验。旧插件缺少摘要或摘要不同均不建立业务连接，发现接口报告现有 PLUGIN_VERSION_MISMATCH 并提示重新加载，匹配实例正常恢复；不新增 SDK 方法或改变权限规则。
- Development、Production 各 21 个资产的构建摘要均经实际文件回读重新计算并匹配。Browser `pnpm check` 270/270 通过，0 失败/跳过；包括旧 Worker、错误/缺失摘要、正确重连、隔离 Worker 到 SDK 的诊断透传及损坏资产不得覆盖已发布目录的回归。隔离 Chrome for Testing 原生 `native MV3 provides page interaction, MCP JPEG and an actual downloaded MCP resource` 1/1 通过；Go `go test ./internal/agentapp -count=1` 通过。
- Agent 首次整包测试出现 dist 模块临时缺失，检查后串行重建复验 `pnpm check` 退出 0：597 通过、28 跳过、0 失败（共 625）。未修改对应无关源码；尚未确定其他构建进程是否为原始原因。未发布或更新 Dev/Production 实际插件，原生负向版本拒绝采用真实 WebSocket 与 Worker 集成夹具验证；Blob 下载身份关联仍是独立待排查事项。

## 2026-11-18：Chromium 原生点击结果与 Run 分组复验（本地候选，未发布）

- 使用本机已有 Chrome for Testing（Chromium 1254 Playwright 缓存）和隔离临时 Profile、真实 MV3 插件、真实 Worker、Core/Registry，在不碰用户现有浏览器和 Dev Agent 端口的条件下，`native MV3 provides page interaction, MCP JPEG and an actual downloaded MCP resource` 正向用例通过：实际 DOM、填表、点击、业务状态、MCP JPEG 和文件资源字节均有证据；不等同于截图已到达 ChatGPT 对话。
- 扩展原生矩阵首次 6 项中 2 项失败：一个滚动后点击在点击发送时由于 Chromium 可视区域/滚动迟到变化，实际可信事件落在 `spacer`，原代码却按同一坐标上的任意可信点击算成功；另一个测试错误地要求新 Run 重命名前一 Run 已保留的 AI 蓝色分组，与现行 `docs/browser/interaction.md` 每 Run 分组隔离规则冲突。
- 点击修复在首次原生鼠标移动后，重新使用**原目标 ref** 获取真实坐标并按需再次移动；只在坐标稳定且目标真实存在时注册回执并发送**一次**按下/释放。点击回执先确认目标命中，并要求可信事件 `composedPath()` 含原目标；不把坐标相同但点击其他节点当成成功，不重放已发送的输入。预定位只滚动一次，后续观察不重复触发滚动，原生测试已通过遮挡解除、持续遮挡 `TIMEOUT`、取消后禁止迟到点击，且确认实际点击元素身份及 `event.isTrusted`。
- 分组原生测试改为在创建者 Run 中命名其蓝色组，后续 Run 不更改旧组；既有用户绿组也不受影响。**同源真实 Chromium 专项 7/7 通过，0 失败/跳过**，包含跨站嵌套 Frame、滚动/遮挡/取消点击、AX 状态与截图、真实网络取消/截止时间和任务分组保留。旧用例错误预期不作为产品缺陷；权限与跨 Run 隔离不放宽。
- 已补真实目标事件的负向组件回归：同一点可信点击必须属于原目标，否则确认数仍为零；VM Frame 夹具提供标准 DOM `composedPath()`，恢复真实目标门禁。新版本 Browser 全量 `check` 通过，**225/225 通过，0 失败/跳过**；尚待新 Agent/Browser 包安装至 Dev 后在真实 ChatGPT Host 上重验，不能从本机结果推断已部署。
- **2026-11-18 续测证据**：复查上轮中断的文件写入与当前 Git diff 后，在本机隔离 Chrome for Testing 中独立复跑「用户组及旧 Run 蓝组保留」1/1 通过，并复跑「点位被遮挡拒绝」「遮挡等待、取消后不迟到点击」「AX/CUA/DOM 真实控件输入」3/3 通过，全部 0 失败/跳过；未重命名另一 Run 的组，也没有绕过可信点击目标校验。随后当前源码 Browser 完整 `check` **226/226 通过**，Agent 完整 `check` **1400/1427 通过、27 跳过、0 失败**，根仓库 `check:quick` 退出 0。此处为本地最新验证，另有并行开发中的安装/Profile 改动仍在工作区；未提交/发布此修复，未在 Dev Cloud 的真实 Host 上验收图像交付。

## 2026-11-18：Extension Worker 资源上报身份修复候选（未发布）

- 已部署 Nexum Dev 的 Browser 在 `browsers.list/get`、`tabs.list` 成功后，`tabs.get`、`management.windows.list` 和 `capabilities.browserList` 返回 `extension_worker_request_invalid / Unknown resource report owner`。相同错误在两个真实标签的 `tabs.get` 中复现；尚无原生页面 DOM、截图或点击验收结论。
- 源码根因位于 Core Worker Bridge：`call.resources.register` 创建的 `browser.run` 被记录为 `call` owner，但 `worker-entry.localRef.report` 固定以 `host` owner 上报。修复后保留 Worker-local 的精确 token 以及注册时的 `host/call` 身份，经生命周期通道上报，Core 仍核对 token 与原 owner；不放开跨 owner 的 `resources.get`。
- 新增真实 Worker 回归，覆盖 host/call 两种资源报告、原创建方法结束后继续报告，以及 `call` 不能借用 host 资源。定向 Agent 构建和 Worker/Run 测试 14/14 通过；随后 `corepack pnpm --dir agent check` 与 `corepack pnpm --dir agent/packages/browser check` 均退出 0。新源码尚未发布到 Dev，实际 Chrome/Edge/Host 的 `tabs.get`、DOM、截图、操作及收尾仍须另验，不从本地门禁推断线上已修复。
- **本轮补测**：新增 `packages/browser/test/runtime.test.mjs` 的真正独立 Extension Worker + Core/Registry/SQLite + Browser 公共 SDK + 实际 MV3 Router/连接代码的隔离链路。使用测试进程临时端口和模拟 `chrome.*` API，不占用 Dev Agent 监听端口；`tabs.get`、`capabilities.browserList`、`management.windows.list`、截图 JPEG 字节读取与 `browser.run` 真实资源收尾均通过。此前模拟 `tabs.query` 忽略 `active/currentWindow` 条件会导致伪造的 `INVALID_TARGET`，已修正夹具并复验。测试属于组件端到端，**不等于真实 Chrome/Edge 或 Host 截图交付**。
- 补充 Core 发起 Run 资源 `dispose()` 后 Worker 仍正确报告物理关闭的回归，且不能跨 owner 借用控制器。本轮重新执行 Browser `check` 退出码 0；Agent `check` 共 1431 项，1404 通过、27 跳过、0 失败。新增测试与修复均尚未发布至 Dev Agent；当前已连接 Test Mac 仍为 Browser `0.0.3-next.17`，`tabs.get` 仍复现旧错误。

## 2026-11-17：IANA 未分配冷门端口段候选（尚未发布）

- 继本日 `43830–43849` 在 Windows + WSL Mirrored 网络模式中与 `43255–47350` 保留区间冲突后，进一步核对 IANA 官方 [Service Name and Transport Protocol Port Number Registry](https://www.iana.org/assignments/service-names-port-numbers)：`29001–29117` 在当前登记表标记为 `Unassigned`（未分配）。选择 Dev `29030–29039`、Production `29040–29049`，保留每个环境十个端口、按顺序尝试、限定本环境 MV3 CSP、现有握手身份校验和失败后的退避。未分配不表示平台独占或永远空闲。
- 在 Yi Test Win / Development Agent `0.0.3-next.18` 上，以实际 TCP socket 在 `127.0.0.1` 逐个探测新端口段：**20/20 可以监听并正常关闭**；同机 Windows 默认 TCP 动态端口起点为 `49152`，当前 WSL 的临时端口范围是 `43255–47350`。这只确认当次本机可用，不保证其他设备或重启后状态。
- 本机 macOS/arm64 对新端口候选执行 `corepack pnpm --dir packages/browser typecheck`、`build`、`test`：**223 项通过、0 失败、0 跳过**，包括 Dev/Production 的端口段枚举、监听回退、隔离和插件 CSP。代码及组件检查成功不等于已部署或真实 Windows Browser 控制通过。
- 同一轮 Agent Core 执行 `corepack pnpm typecheck`、`corepack pnpm build` 与全部 `test/*.test.mjs`：**1386 项通过、0 失败、27 项跳过**。上述只核对当前本地源码，不等价于 npm 发行、Cloud 部署、Windows Chrome/Edge 插件实际连通。
- 新候选只修改本地 Agent/Browser 源码、插件、对应测试与设计资料；尚未推送/发布 npm，也未升级 Windows Browser 包、重新加载 Chrome/Edge 插件或完成真实 Host 端到端验收。下面 `43830–43849` 的旧候选及失败证据保留作为历史记录。

## 2026-11-17：Profile 十端口段候选（尚未发布）

- 按本轮明确要求，Development 仅在本机 `43830–43839` 中顺序绑定可用端口，Production 仅在 `43840–43849` 中绑定。Chrome/Edge 配套 MV3 插件同步限定各自十个 WebSocket 地址，未完成握手时短暂探测并尝试下一端口；全部不可用时仍明确失败，不越过环境边界或重放网页动作。监听授权按实际候选端口逐次检查，资源状态报告实际监听端口。
- 本机 macOS/arm64 对候选源码执行 `corepack pnpm --dir packages/browser typecheck`、`build`、`test`，Browser 共 **223 项通过，0 失败、0 跳过**。新增回归覆盖占用后选择下一个端口、整个单端口段不可用、Dev/Production 插件只探测所属范围以及最终 MV3 CSP 只允许本环境十个端口。属于组件/模拟连接验收，不是 Windows 实际安装或用户浏览器端到端成功。
- 在已授权 Windows 测试机 Yi Test Win 的 Development Agent `0.0.3-next.18` 上，使用独立 Node 程序实际尝试绑定 `43830–43849` 共二十个 loopback TCP 端口，**20/20 返回 `EADDRINUSE`**。因此端口段候选仍不能解决该机器当前全部候选端口不可用的问题；未修改 Windows 网络配置、未更新 Agent/Browser npm 包及用户 Chrome/Edge 插件，未报告真实连接已恢复。
- 同机进一步只读排查定位原因：Windows 的 `%USERPROFILE%\.wslconfig` 明确启用 `networkingMode=mirrored`，已运行的 WSL Ubuntu 的 `/proc/sys/net/ipv4/ip_local_port_range` 恰为 `43255–47350`（4096 端口）。Windows 独立 Node 与 .NET TcpListener 在区间内分别得到 `EADDRINUSE` 和 Winsock 10048；边界探测 `43254`、`47351` 可监听，`43255`、`47350` 不能监听；`netstat`、`Get-NetTCPConnection` 及 IPv4/IPv6 excludedportrange 均未显示该区间的普通占用。此结果与微软 WSL 团队说明的 Mirrored 模式 HNS 为 Linux 临时端口保留 4096 端口行为一致（[WSL issue #40169](https://github.com/microsoft/WSL/issues/40169)）。因此本次固定端口段完全落入 WSL 保留区间，增加十端口回退仍不足以恢复该 Windows 设备。
- 只读检测 Windows `42030–42049` 当前 20 个端口均可监听，但这不是对重启后可用性或更换设计的授权；WSL 保留窗口可能在后续启动时变化。未停止 WSL、未调整 `.wslconfig`、未使用其他端口代替用户已指定的范围。Agent Core 类型、构建及全量回归亦通过：1386 项通过、27 项跳过、0 失败。
- 上线时需同时发布、启用本包与匹配的 MV3 插件，并重新加载现有插件；旧插件仍只连接旧固定端口。完整 250 项与三平台真实 Browser 原生矩阵保持原有未完成状态。

当前状态为 `in_progress`。候选公开入口、受管方法、MV3 插件和五类贡献已经存在；完整 250 项、Chrome/Edge 与三平台矩阵尚未完成，未发布 npm。用户已在现有 Chrome 手动加载开发扩展并完成局部场景，范围与限制见下文。设计与稳定 ID 由 [browser 设计](../browser/README.md)及[成员映射](../browser/capability-matrix.json)拥有，本文件只记录实际证据与缺口。

## 2026-11-17：AI 可靠交互候选回归（本地，未发布）

- 在现有 Browser 候选基础上，增加同一浏览器会话的原生变更顺序协调、点击前双次布局一致性检查、主文档及跨域/嵌套 Frame 的可信点击回执（Frame ID/文档 token 绑定）、短暂稳定窗口与表单输入/选择同步状态核验。不可确认的点击返回 `INPUT_UNCONFIRMED`，不自动重放。
- 公开 Locator 可选 `click({expect: WaitCondition})` / `dblclick({expect})`；点击前预登记顶层导航事件，点击后观察明确的业务页面条件，成功返回真实 `WaitResult` 快照，未观察到返回 `EXPECTATION_UNCONFIRMED` 与未知效果，不重放输入。新增 `tab.observe()` / `tab.observe({full:true})` 组合现有 load、URL、标题和 AX 全量/差异供 AI 简化观察。更新 Browser Skill 和用法文档；无新 MCP Tools。
- 本机 macOS/arm64、Node 24.22.1、pnpm 10.34.5：`corepack pnpm typecheck`、`corepack pnpm build` 及 `corepack pnpm test` 成功，Browser **219 项通过、0 失败/跳过/取消**。新增用例覆盖跨域 Frame 可信回执、点击目标位置稳定、跨标签输入互斥、快导航预登记、业务期望匹配与超时不重放、AI `observe()` 的调用和返回。真实浏览器及异步业务成功语义不从这些夹具测试推断。
- 独立 Chrome 原生验收需要占用当前 development Browser 端口；已有 Nexum Dev Agent 正在使用，原生夹具的 `PORT_IN_USE` 拒绝不应以停止现有 Agent 绕过。本次**未部署/重启 Dev Agent、未升级其 Browser SDK 或浏览器插件，不能将旧 Dev Agent 的成功调用计作新候选验收**。
- 后续阻塞：需发布新的匹配测试包/插件到受控 Dev 环境，再以真实 macOS Chrome/Edge 检查跨 Frame 原生事件、两个 Tab 并发点击、页面 SPA 异步状态、未知结果处理、取消和清理；Linux/Windows 与完整 250 成员仍依托各自实际证据验收。此记录不宣告发布、推送或整体验收通过。

## 2026-11-14：组件与跨平台候选

- Node 24.22.1、pnpm 10.34.5，本机 macOS/arm64 的 `pnpm --dir packages/browser check`：类型、构建及 131 项组件检查通过，0 跳过。它们包含真实 Core/Registry、loopback MV3 peer 和受控浏览器 API 夹具，不能当原生 Chrome/Edge 全量验收。
- 安全 CI 候选 `ba36ebf504f32c939cebee5a408c5a244ca78d4d` 修正了 native command 就绪屏障及 Windows 直接启动 npm CLI 的方式。[browser 运行 43594505339](https://github.com/bYiyLi/NexumAgent/actions/runs/43594505339) 的 Linux、Windows、macOS 三平台组件、打包与制品上传均已通过。这是候选组件 CI，不是三平台真实浏览器全量验收。
- `packages/browser/implementation.json` 的 `publicMembers.nativeAcceptance` 是完整逐成员原生矩阵的状态；当前尚未逐项执行完该矩阵，不用组件测试或下面的局部通过将 250 项全部标为通过。

## 2026-11-14：独立 Chrome for Testing 160

只使用新建的临时浏览器 profile、受控 loopback 页面、实际 MV3 插件和实际 Core SDK。没有选择、修改或安装到用户现有 profile。浏览器为 macOS/arm64 官方 Chrome for Testing `160.0.8160.0`、revision `1744042`；下载归档 SHA-256 为 `415c9a0ecc40969f80cba4f4377552e9ba1dd13b375ecb2d6e64c7328755eb42`，同时核对官方对象 MD5。

固定源码：

| 文件                                                       | SHA-256                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------ |
| `packages/browser/test/native-capabilities.acceptance.mjs` | `4eea7eb5fb3fff4656c52d9499a9041153c406649922bb2fe8699a858c40247c` |
| `packages/browser/test/helpers/native.mjs`                 | `5ac2dfadec695bb2d2b5f5163afec287b4fef10ed78a54009a3dcf9dcefe0bcf` |
| `packages/browser/browser-extension/router.js`             | `86663cc1ec1217174567bdce5bd54589d05bc5e10b78d33d18b609464bfd6b7d` |
| `packages/browser/src/extension/index.ts`                  | `45339d9d2f20f993fbf95f73a2b76d1c38e978f3880a8920a4d1888bb16fe0b8` |

两组结果必须分开：

1. 不开启 WebMCP 测试特性，执行 `node --experimental-vm-modules --test packages/browser/test/native-capabilities.acceptance.mjs`：6 项通过、0 跳过。实际覆盖 peer 身份/metadata/资料、capability 修订、视口与前台跟随、当前撤权、原生日志筛选、真实 Dialog 别名及 WebMCP 探测。该浏览器默认没有 `document.modelContext`；最后一项证明准确反馈实际不可用，不能计为正向工具调用。
2. 在该独立 profile 设置 `NEXUM_BROWSER_WEBMCP_TESTING=1`，只选择 `native WebMCP` 测试：1 项通过、0 跳过。实际执行原生注册、direct/bound 调用、同名重新注册、旧绑定拒绝和新修订调用，要求真实 opaque toolId，不用名称降级。这只证明该明确开启的测试特性，不推导普通 Chrome 默认可用。

浏览器二进制路径由 `NEXUM_BROWSER_NATIVE_BINARY` 显式选择。测试结束清理自己创建的实例与 profile；不借用户登录、生产 Agent 或其他进程完成验收。上述检查使用当时实际编译的 Core 候选，不等于这些路径已经经过 Cloud/真实用户 Host；之后的 Core 收尾和文件计量修改仍须最终同源回归另证，不能自动继承这些结果。

## 当前缺口

- 下载的 CDP GUID 与 `chrome.downloads` 整数 ID/本机文件之间还缺可靠身份绑定，URL/时间/文件名不能单独作为同一下载的证明。
- 完整 250 项需要逐成员正常、失效、权限、取消和结果证据；上面的分组通过尚未形成全量同源矩阵。
- 普通 Chrome/Edge、三平台、多个用户配置、用户已有标签与实际 Host 的文件/图片交付仍须分别验收。
- 原生 WebMCP 的默认可用性与测试特性分开，不将真实环境不支持、实现缺失、跳过和完成混在一起。

所有结论性问题修复、实际矩阵与 Phase 48 完成门槛共同通过后，才可更改整体状态。

## 2026-11-14：下载身份检查与当前限制

`d52eb5f936b7b9718cd2d3bfeaf8d874998c06ff` 的 [browser CI 43599908327](https://github.com/bYiyLi/NexumAgent/actions/runs/43599908327) 三平台组件、打包与制品通过；同一候选 Core 与签名安装服务亦三平台通过。macOS/arm64、上面的独立 CfT 160 在当前 Core 编译图 `512bd64a76c62ae507439acde269811389dd42aac40c3952481f7933058ea99e` 上运行五份原生场景文件，25 项通过、0 跳过。测试修正为读取公开 ActionResult 的真实 controlEpoch、按实际 Schema 控制等待器，并等待真实视口尺寸到达；没有放宽目标身份或原生状态断言。

这 25 项的原始下载正向路径依赖 URL/时间猜测，无法证明本机文件属于原始 CDP GUID，因此不作为安全文件取回验收通过。Chrome 的 [DownloadItem](https://developer.chrome.com/docs/extensions/reference/api/downloads/#type-DownloadItem) 暴露整数 ID，Page 下载事件使用 GUID；当前 [extension debugger 可用域](https://developer.chrome.com/docs/extensions/reference/api/debugger/#restricted-domains) 不包含 Browser。固定 Chromium `160.0.8160.0` 的 [Page handler](https://chromium.googlesource.com/chromium/src/+/refs/tags/160.0.8160.0/content/browser/devtools/protocol/page_handler.cc) 与 [Downloads API](https://chromium.googlesource.com/chromium/src/+/refs/tags/160.0.8160.0/chrome/browser/extensions/api/downloads/downloads_api.cc) 也未给出二者的直接关联；不能把当前唯一、同 URL、同名、完成时间或事件顺序推断当成身份凭证。

后续修复删除全局 downloads 元数据监听及 URL/时间关联。原始 target/lease/controlEpoch/GUID 的事件、状态与取消等待器继续可用；当前 MV3 的 `download.path()`、`tab.saveDownload()` 明确报 `CAPABILITY_NOT_ALLOWED`，不调用 `downloads.search` 读取猜测路径，不扫描用户下载目录，不重发原始网络请求，也不改浏览器全局下载设置。使用手册与实现清单同步公开这个限制。正向文件取回仍未实现，不能把拒绝测试计成该特性完成。

本机串行组件检查已通过 132 项、0 跳过，新增实际路由回归覆盖同 URL 外部文件先到/后到、完成状态不产生文件授权；实际 Core/Registry/SQLite 场景仍保留 38 次下载等待器并确认未复制该文件。已知来源的文件快照、资产/媒体下载、PDF/HTML/Markdown 导出继续由原有真实字节测试验证，与原始浏览器下载身份问题分开。12 份本轮相关源码清单 SHA-256 为 `f7fb3c61aeee928b147c90926c7a2f3031c15e78f660dadb8964154127030014`，router SHA-256 为 `4179c9b2bdac732d3788232aefb20e932c415f175aed4a88eaa61106d30670ab`；66 份包源码冻结清单为 `7f809f479cbd6bf6179a8e91997789532918b49d85e1509fc931e580977ec377`。

这份修复的 macOS/arm64 原生串行复验 25/25 通过、0 跳过，随后单独启用 WebMCP 的真实注册/调用/旧绑定拒绝 1/1 通过。25 项中的两个下载场景验证明确不可用与拒绝错误文件，不是正向文件取回验收。安全候选 `3ed08ea11f409c2ac8a420f11d18fa21e28d61c7` 已提交推送，301 个产品文件清单 SHA-256 为 `c188c149b56492f4bfdc60e7b6b3fd98d7a008652af829ea167315f5bfd0a26f`；[browser CI 43600946315](https://github.com/bYiyLi/NexumAgent/actions/runs/43600946315) 的实际结果另记，不预记通过。

一次组件与原生场景被误并行调度，争用固定本机端口，导致 `PORT_IN_USE`；该批日志保留，不计为产品故障或通过证据。组件串行重跑通过后，原生场景再单独执行；没有关闭已有用户服务来腾出测试端口。

## 三平台原生场景 CI

可选包工作流新增实际原生浏览器场景，与之前的组件/打包检查分开。固定 CfT `160.0.8160.0`，从 Google 官方 HTTPS 版本对象完整读取并预先计算 SHA-256；CI 再核对精确字节数与 SHA-256，之后才解压、执行。平台对象分别为 linux64 `7521f2e2f6fe90af5b1d6481a80a0a1421b6d743e370de6f614b05d4b1bed4de`、mac-x64 `7fd77afe2e542a15113d6ecafd0c6ce6cea70548801a04071b35f09818f5efe6`、win64 `574ca7f73e650798e184eb6b2c5aa8c590dd7a46d18add670c9d0bb69d95ac14`。

准备脚本只允许 GitHub-hosted 临时 runner，并验证临时目录和工作流环境文件。浏览器文件在 RUNNER_TEMP，每个场景使用自己的新 profile，不选择现有用户浏览器。Linux 仅设置该已验 hash 归档中的原生 SUID sandbox helper，不禁用浏览器 sandbox，不修改全局内核策略。Windows 仅对该公开程序树授予 AppContainer 的读/执行权限，测试 profile 与用户目录在其外，不授予写权限。CI 发布的原生准备记录只含版本、平台、归档/程序 hash 等公开证据；不发布浏览器 profile、网络记录或运行凭据。

同一 job 先完成组件检查，再串行运行五份原生场景，最后单独启用 WebMCP 测试特性，要求实际注册调用成功及旧绑定拒绝，不能用不可用分支冒充正向通过。默认探测与明确开启的实验特性仍分开。该接线本身不表示三平台已经原生通过，也不替代普通 Chrome/Edge、完整 250 项、真实用户配置或 Host 验收。

实际 CI 进展：

- `e28c5ca1354bf2764116ca74852c2326c03c1828` / [43601526622](https://github.com/bYiyLi/NexumAgent/actions/runs/43601526622)：macOS Intel、Linux 各 25 项原生场景和 1 项开启 WebMCP 的正向场景通过。Windows 组件 132 项通过，但原生 25 项都未通过测试页初始化；没有当作业务能力已验收。
- `c07cb3316493cac851c3437faa81b91c80595b76` 改为前置检查确认真实页面出现后才执行后续场景，并保留 Windows 原生 Known Folder 环境。Windows 诊断明确显示受限进程无法读取程序；与[官方 Puppeteer 的问题说明](https://pptr.dev/next/troubleshooting#chrome-reports-sandbox-errors-on-windows)一致，后续只修复临时程序目录的读/执行权限。SDK 权限没有放宽。
- `f86f3557d4da0d384f9ce9431aa93e30f617436a` / [43603209579](https://github.com/bYiyLi/NexumAgent/actions/runs/43603209579)：三平台组件 134 项通过；Linux 原生前置 1 项、后续 24 项及正向 WebMCP 均通过。macOS Intel、Windows 各为前置 1 项通过、后续 24 项中 22 项通过，无跳过。macOS 后台标签的可视化/点击遇到断连，保留 UNKNOWN_RESULT；Windows 的两项为连续拖拽计数及运行期限早于输入准备结束。没有将未知动作重放。
- 同一版本修复了真实浏览器 WebSocket API 对 `close(1001/1002)` 抛异常的问题，改为合法应用私有码 4001/4002；Node 原生 WebSocket 与真实 loopback 服务验证协议拒绝、失联关闭。它属于组件回归，不能写成实际 Chrome 的正向原生验收；[WebSockets 标准](https://websockets.spec.whatwg.org/#dom-websocket-close)与本包连接设计分别拥有 API 约束和内部约定。
- 当前 `a821f5d350613c462d7b9e76c0ec99f3d4be8808` 只把事件类别、协议错误码/关闭码、浏览器身份和最多 8 个 operationId 经公共 host.log 保存。明确不保存拒绝消息、页面正文、headers 或凭据，并有实际拒绝回归验证。原生失败摘要最多附最近 20 条诊断。手势夹具分别等待两次真实 pointer 事件，且禁用测试面板无关的文本选择；超时夹具仍验证真实期限结束及不续接，允许先完成输入准备。

`a821f5d` 的[实际 CI 43604661413](https://github.com/bYiyLi/NexumAgent/actions/runs/43604661413) 已结束：三平台组件 135 项通过，Windows/Linux 的前置 1 项、后续 24 项和单独开启 WebMCP 的 1 项全通过；macOS Intel 后续 24 项仍有可视化与后台点击两项失败，均记录插件主动关闭码 4002，未重放未知动作。本机 macOS/arm64 的手势、可视化、后台跟随与取消/到期四项通过不替代该 macOS Intel 失败。

进一步用真实 loopback 服务与实际 MV3 连接代码，结合 Node 原生定时器控制复现：服务每 20 秒的主动 ping 缺少 connectionId/generation，插件严格校验后关闭。修复只让握手后心跳带当前连接身份；接收方继续拒绝未绑定消息。新增回归在修复前失败，修复后验证双向两轮心跳、原连接代次不变以及后续动作仅执行一次。完整本机组件目前 136 项通过。原生前置场景新增跨真实 21 秒等待后再次点击，并核对同一 boot/session/generation，不能用自动重连冒充原连接保持正常；三平台结果另记。

完整 250 项仍未完成；下载文件取回的限制也没有因为组件或局部原生检查通过而消失。

## 2026-11-14：心跳修复的三平台原生结果

安全候选 `0f7bcda5177da180d661451948266fb54e501e1b` 的 302 文件清单 SHA-256 为 `fa55d9307ee682b069a676226cff29354c720d6fbbabfd2bd22cd262ccf97edd`。[browser 43606056715](https://github.com/bYiyLi/NexumAgent/actions/runs/43606056715) 的 macOS Intel、Linux、Windows 全部通过：组件 136 项，原生前置 1 项（包含真实 21 秒心跳后原身份及后续点击）、后续 24 项，以及单独启用 WebMCP 的正向 1 项，均无跳过。macOS Intel 的后台点击及可视化两项原失败已通过，没有将目标强制切到前台，也没有重放未知动作。同 SHA 的 Core 和安装原生 CI 亦三平台通过。

macOS/arm64 的同源局部复验包含心跳/身份、后台跟随和可视化，3 项通过、0 跳过。一次新增夹具把去除 query 的公开发现 URL 与完整位置混用导致未找到标签，修正为使用公开发现地址后通过；未改产品 URL 脱敏规则。

在不登录、不使用现有浏览器 profile 的前提下，进一步实际打开 [Chromium 公开文档](https://issues.chromium.org/issues/376084060)提供的 Google Docs 文档。浏览与当前页面身份正常，但 `content.exportGsuite('docx')` 的页面数据请求报 FILE_UNAVAILABLE。只读诊断确认其导出先重定向到 googleusercontent；带 credentials 的页面 fetch 还遇到实际 CORS 限制。该公开站点检查不在上面的 25 场景中，保留为导出能力缺口；不以替身的 Google 格式/URL 检查冒充真实站点导出成功。

## 2026-11-14：真实 Google 导出修复与 Edge

当前修复改用原标签 frame 的 `Network.loadNetworkResource`，通过浏览器凭据取得实际响应，复用 PDF 的受管 `IO.read/close`。没有改页面 CORS 或浏览器安全开关，也没有把登录凭据搬到 Node。多段读取、错误 HTTP、取消后的迟到流、导航使原计划失效及原句柄关闭均有回归；本机完整组件 138 项通过、0 跳过。

macOS/arm64 的 CfT 160 实际导出上述公开文档，`tab.content.exportGsuite('docx')` 和 `tab.exportGsuite('docx')` 两入口均通过：每份 631327 bytes，独立解包后核对文档中的预期正文，实际 size/hash 与产物元数据一致。一次仅用于诊断的脚本返回了含 undefined 的字段，被平台结果验证拒绝；该脚本不计为导出通过证据，修正诊断输出后确认了浏览器原生资源接口取得 200/真实 ZIP 字节。

本机 Microsoft Edge `157.0.4341.46` 原生程序签名验证通过，程序 SHA-256 为 `7c5928668411376398c84280d3b3b3cd8bb13ead96bad2cd09ff7feba5aae38c`。仅通过全新临时 user-data-dir、临时 HOME、禁用同步/默认应用/组件更新及 mock keychain 执行，没有加载或修改用户现有 profile。当前同源结果：

- 五份现有原生场景：25/25 通过、0 跳过，包含真实 21 秒心跳、后台点击、PDF/HTML/Markdown、资产和文件输入。下载 path/saveDownload 仍只验证明确不可用，不计正向文件取回。
- 新增公开 Google Docs 场景：1/1 通过、0 跳过；两入口均导出 631327 bytes 的真实 DOCX，解包正文与实际 size/hash 均核对。没有打印文档正文、响应 headers 或签名重定向位置。
- Edge 仅按默认原生能力探测 WebMCP；本次未启用额外实验特性，不借 CfT 160 的正向注册结果声称所有 Edge 版本可用。

安全候选 `632826bbbd4a6d9ef85c348d4ab8bf488d986391` 已提交推送。303 文件清单 SHA-256 为 `0b37e7d2353f881a6bc22ab67224133f6fb00974c10bc92d2851b89c8e0b0038`。[三平台 browser CI 43607823836](https://github.com/bYiyLi/NexumAgent/actions/runs/43607823836) 已全部通过：组件 138 项、既有原生 25 项、单独开启 WebMCP 的正向 1 项，以及新增实际匿名 Google DOCX 场景。使用公开 URL 和独立预期文本，制品不包含文档内容；Core 与安装 CI 亦三平台通过。

## 2026-11-14：Google PDF / Markdown 实际格式扩验

实际公开文档的 PDF 为 245365 bytes，内容签名与 size/hash 验证通过；Markdown 最初被格式验证拒绝。进一步只读检查确认 Google 返回 `text/x-markdown; charset=utf-8`、26790 bytes 的真实 Markdown，而不是 ZIP 或登录 HTML。当前修复识别该同义 MIME，交付 `text/markdown`，仍拒绝 HTML 登录响应，不把其他二进制改 MIME 冒充文本。

`e74ec07ddbe98627c0a8169118a2ac4d3f4db865` 的本机完整组件 139 项通过、0 跳过。CfT 160 与 Edge 157 的实际公开站点场景均通过四次导出：两个入口的 DOCX、PDF、Markdown；每份产物实际 size/hash 均核对，DOCX 独立解包、Markdown 核对原文中的预期文本。PDF SHA-256 为 `7ed680a80edc00c9d4ef456257e003b7367d1c11aecb8512cb8d692196a232f0`，Markdown 为 `8c47ddf370f2dd1c378919ec7586e96136e6882e0ed398b328307c66cd64b7ab`；DOCX 每次的动态元数据可使 hash 不同，不要求两次字节相同。

303 文件清单 SHA-256 为 `12088389df9779de1a01b7fd1c1ed39d9f0eec842327ae613c046f2a7c2e757b`；[browser 43609081831](https://github.com/bYiyLi/NexumAgent/actions/runs/43609081831) 已三平台通过：组件各 139 项、原生前置 1 项与后续 24 项、正向 WebMCP 1 项及真实 Google Docs 三格式场景 1 项，均无跳过。同 SHA 安装原生 CI 三平台通过；Core 的 Windows 6 项观察问题由后续测试夹具修订另行复验，不将其隐藏为整套通过。

此前 Edge 25 场景属于 `632826b` 的冻结源码，后续修订只涉及 Markdown MIME、该格式回归和手册，不能把旧记录改写成新 SHA 的完整矩阵。`b0158fa` 之后只改 Core 测试观察，browser 生产/测试/手册文件及 105 份 Core 编译图仍与上述有效证据逐字节一致；没有为重复计数而重跑 browser。完整 250 项、其他 Google 文档类型、标准 Chrome 与更多平台/Host 矩阵仍需分别完成。

## 2026-11-15：核心复验与普通 Chrome 窗口定位

安全候选 `540d572bbaa98bbac3b5ea01243412d25616fec7` 的 [Core](https://github.com/bYiyLi/NexumAgent/actions/runs/43613028278)及[原生安装](https://github.com/bYiyLi/NexumAgent/actions/runs/43613028252)均三平台通过。该修订仅调整实际 npm 安装子进程的就绪观察及失败清理，browser 生产/测试/手册和 105 份 Core 编译图未变；browser 继续引用上面的 `e74ec07` 原始证据，不计为新一轮浏览器执行。

本机普通 Google Chrome `157.0.8103.51` 另启动全新临时 profile、独立 HOME 和唯一测试页面，未使用用户现有配置。当前界面工具按应用绑定后只能选到用户原有窗口，其窗口菜单中未出现该独立实例；没有向原有窗口安装扩展、导航或更改配置，也没有修改普通 Chrome 对命令行加载扩展的限制。仅查看并关闭窗口菜单后，测试程序通过自有实例的关闭入口退出，并确认进程关闭。该尝试不计为普通 Chrome 插件安装或 SDK 验收通过，保留为窗口选择限制；不影响其他独立原生场景继续执行。

## 2026-11-15：交还、剪贴板便捷入口与页面切换等待

新增 CfT 160 原生交还场景通过：已就绪的下载等待器随 `markHandoff()` 结束，旧 Locator 与重新获取的 Tab 均不能在同一 Run 继续写入；同 Run 另一标签继续可写，下一 Run 使用新租约可以重新操作原标签。该场景覆盖 B037 的实际交还行为，不把它等同于整个 250 项矩阵完成。首次夹具误把再次交还当作幂等成功，实际公共运行层返回 `USER_TAKEOVER`；按既定“交还后旧控制失效”合同修正夹具，没有修改产品规则。

原生多 MIME 场景增加 B134 及 X067–X070：规范接口与便捷接口交叉读写文本、HTML 和 PNG，核对实际内容、类型及 ActionResult 身份；结束时仍在浏览器内部恢复原有剪贴板，不将原内容放入结果或日志。与交还场景一并在本机 CfT 160 通过 2/2。

实际打开 [YouTube 官方播放器示例](https://developers.google.com/youtube/iframe_api_reference)的视频 `M7lc1UVf-VE`，复现了文档切换使 `executeScript` 返回空数组、加载等待提前失败的问题。当前仅对 readiness 观察允许在浏览器明确仍有 loading/pendingUrl 时继续等，并在 pendingUrl 提交前不接受旧文档 ready；已稳定页面的空结果继续报错，动作不自动重试。两个新增回归在修复前均失败，修复后连同原有 DOM/load/networkidle 区分检查共 3/3 通过，包含等待取消；完整组件检查 141/141、0 跳过。

修复后的实际 YouTube 页面加载及播放器身份可观察：原视频 ID 一致、playability 为 OK、存在 2 条字幕轨道。但两个字幕导出入口均取得空字幕响应并准确报 `FILE_UNAVAILABLE`，没有得到真实字幕文件；不把诊断程序成功退出计为字幕导出验收通过，也未登录、绕过站点验证或改写字幕内容。真实 YouTube 字幕正向交付仍缺证据。

安全候选 `cbdad9a4ef728b7474363b51b40892f596c1181a` 包含本轮三个产品文件的修改；304 文件清单 SHA-256 为 `b75babc4f66ed965d9b94d2b03a2b5f25503d6159b4b24dfea3e356f84e89429`。本机 Edge `157.0.4341.46` 的现有原生场景 26/26 通过、0 跳过，程序签名及原二进制 SHA-256 再核对一致。[三平台 browser 43615554438](https://github.com/bYiyLi/NexumAgent/actions/runs/43615554438)和[安装 43615554424](https://github.com/bYiyLi/NexumAgent/actions/runs/43615554424)已通过；Core 同 SHA 的新失败另查，不记为整套共同通过。原始下载文件身份、普通 Chrome 安装、其他平台原生用户取消、真实 Host 及完整逐项矩阵的缺口继续保留。

## 2026-11-15：macOS 原生调试取消

在独立 macOS/arm64 CfT 160 有界测试中，实际打开原生调试信息栏并点击“取消”；没有用 `chrome.debugger.detach`、伪造事件或脚本模拟用户操作。实际页面唯一标题、回环地址和合成运行 ID 在点击前核对。公共 SDK 原下载等待器与旧 Locator 后续写入均返回 `USER_TAKEOVER`，原运行处理错误后正常结束；新的独立 Run 读取页面，确认仍为取消前内容，没有发生被禁止的写入。随后测试夹具关闭自己的浏览器及 profile，未关闭用户现有浏览器。

仓库内可复用场景为 `packages/browser/test/native-user-stop.acceptance.mjs`；本次执行的测试文件 SHA-256 为 `db459980855ba99e0acef76867565341ee19256359b345eddbebf1495419840d`，1/1 通过、0 跳过。它要求显式 headful 模式并点击真实浏览器按钮，当时不纳入无人操作的 26 场景 CI，也不把 UI 未执行算成通过；使用的生产与 Core 源码分别匹配 `cbdad9a` 清单与既有 105 份 Core 编译图。本证据覆盖 X055 的 macOS 实际路径；测试文件后来增加了可选的自动化就绪通知，新文件及 Linux 复验另记。

后续 `1014763` 仅修改通用空间统计和相应测试：当原生维护目录在检查后消失，只对真实 `ENOENT` 跳过，其他权限/路径错误继续失败。browser 参与 CI 的生产、测试和手册保持 `cbdad9a`，上述独立手工场景按自己的 SHA 单独记录；Core 的 105 份编译图已改为 `48f9fdda3c5ba54f45583c26e727728fbb9f708a4062b720427b10960e6c97d1`。新图已通过 6 项真实 Cloud/PG/官方 SDK Host 联合 race 检查，不把旧 Core 图或浏览器手工检查改写为新执行。其余详细结果由主仓 Phase 48 §5.9 记录。

## 2026-11-15：真实字幕、隐藏角色、输入前等待和重定向

实际 YouTube 已显示字幕时，当前页面使用 `transcript-segment-view-model`，原实现只识别旧版 `ytd-transcript-segment-renderer`。现支持两种实际布局，只读取一份时间戳与字幕正文，并在读取 DOM 前核对已知播放器身份；旧 SPA 初始响应不能覆盖实际播放器，已知不一致也不能被旧字幕 DOM 掩盖。两个新增字幕回归在旧代码均失败，修复后通过，原有字幕轨道及格式限制保留。

同一页面还暴露隐藏排版按钮被角色查询选中：原生 AX 实际只有一个按钮，旧 `getByRole` 却返回六个候选。修复排除 CSS 隐藏、`aria-hidden` 和 `inert` 子树，保留显式 CSS 观察、可见子节点和无布局盒角色；实际原生回归由失败变为通过，不宣称完整 ARIA 算法已经验收。

滚动后按钮有可见矩形，命中测试却暂时返回页面根元素，页面稳定后同一点恢复命中。现只在输入前、有界期限内重新观察目标及祖先 frame，不重放已派发输入。原生场景确认：遮挡移除后只有一次 `isTrusted` 点击；持续遮挡为 `TIMEOUT` 且无额外点击；确认待点击操作已开始后取消 Run，移除遮挡也没有迟到输入。旧持续 frame 遮挡断言同步为等待期限内的 `TIMEOUT`，仍检查零输入与全部句柄释放；另验证祖先遮挡消失后只点击一次。

Edge 另暴露导航等待错误：站点正常重定向后虽已加载，`tab.navigate` 仍等待输入地址而超时。新增本地真实 HTTP 302 场景在旧代码失败，修复后 commit、DOMContentLoaded、load 均通过且各请求仅一次，显式 `waitForURL` 的不同地址继续超时；这里只调整本次导航等待，不重发导航。

最终安全候选为 `f94bbad67cf0bf7a9a30e56c64a2a019641e7a92`，已提交推送。305 份源码逐个核对本地与 CI 副本一致，清单 SHA-256 为 `29f37c4c82ac1aa80b77551be622fed8b0447b269b4bba9d29bcc83baad5d1ea`。本机完整 browser 组件 144/144、协议契约 320/320；Core 完整检查 1391 项、1364 通过、27 平台专属跳过，无失败/取消。本机 macOS/arm64 同源完整原生场景：CfT 160 为 29/29、114.27 秒，Edge 157.0.4341.46 为 29/29、126.14 秒，均无跳过。Edge 原生签名及二进制 SHA-256 `7c5928668411376398c84280d3b3b3cd8bb13ead96bad2cd09ff7feba5aae38c` 再核对一致。

该 SHA 的 [browser CI 43624042438](https://github.com/bYiyLi/NexumAgent/actions/runs/43624042438)已三平台全部通过，逐 Job 日志确认：

| 环境        | 组件    | 独立原生场景     | 实验 WebMCP | 实际 Google 三格式 | 实际 YouTube |
| ----------- | ------- | ---------------- | ----------- | ------------------ | ------------ |
| macOS Intel | 144/144 | 前置 1 + 后续 28 | 1/1         | 1/1                | 1/1          |
| Windows     | 144/144 | 前置 1 + 后续 28 | 1/1         | 1/1                | 1/1          |
| Linux       | 144/144 | 前置 1 + 后续 28 | 1/1         | 1/1                | 1/1          |

上述 browser 检查均无失败/取消/跳过。默认配置的 WebMCP 场景仍准确说明页面没有 `document.modelContext`；正向注册、调用和失效验证由显式启用实验能力的独立场景完成，不将负例冒充正向。

`packages/browser/test/native-youtube.acceptance.mjs` 在实际页面点击打开字幕，并核对实际 watch 文档身份、URL 和已知播放器 ID。三平台 CI 及本机 Edge 的两个 SDK 入口都取得 189 段、22,105 字节的真实文件，逐字节等于该次页面实际字幕，SHA-256 同为 `0705b24a45fb6e25959c56c8515ea08ecd1645a8e03a5c07d98b10d0f21456be`。未登录、复制 Cookie、绕过验证或生成替代字幕；日志仅保留来源、段数、大小、hash 及有界失败诊断，不保存正文和签名字幕 URL。

前候选 `8c4ffb9` 的三平台 browser 已通过组件、28 项原生场景、WebMCP 和 Google 三格式，但最后 YouTube 测试只从可选播放器方法取 ID，得到 `null` 而失败。该失败保留在 [43622716495](https://github.com/bYiyLi/NexumAgent/actions/runs/43622716495)；修订按实际 `ytd-watch-flexy[video-id]` 校验，没有用输入值替代观察值，也没有直接跳过校验。

同轮旧安装 Windows 在第四次调用返回 `authorization_expired`；原日志没有足够时间采样，不能确定为过期还是超过协议租期上限。此次仅将合成 Cloud 夹具的普通租期由上限 30 秒改为上限以内 20 秒，给独立进程的时间观察留余量，补发送、到期、接收和等待时长诊断；生产授权校验未改。新 [安装 43624042380](https://github.com/bYiyLi/NexumAgent/actions/runs/43624042380)已三平台通过：实际安装后 CLI 两次真实 boot、SDK/后台子进程随服务停止、历史读取且不重放、服务/进程清理全部确认。当前通过不改写旧失败的确定原因。

新 [Core 43624042416](https://github.com/bYiyLi/NexumAgent/actions/runs/43624042416)亦三平台通过：macOS/Linux 各 1391 项、1364 通过、27 平台跳过，Windows 1393 项、1360 通过、33 平台跳过，均无失败/取消。105 份 Core 编译文件仍逐字节匹配已通过真实 Cloud/PG 的图 `48f9fdda3c5ba54f45583c26e727728fbb9f708a4062b720427b10960e6c97d1`；本轮不重复计算该联合链路。

完整 250 项逐成员矩阵、原始下载 GUID 与本机文件的可靠身份绑定、普通 Chrome 安装、更多 Edge 平台、其他平台原生用户取消、其他 Google 文档类型与真实用户 Host 接入仍未全部闭合。安全 CI 分支的提交推送不等于主开发分支最终提交、npm 发布或生产部署，状态继续为 `in_progress`。

## 2026-11-15：指定点击位置与缩放 frame

继续逐项检查 B100/B102 的 `position` 和 Tab 点击别名，实际 CfT 复现两个缺陷：中心未遮挡却在指定角落点击了覆盖层；跨站点、双层非等比缩放 frame 内请求 `(24,18)`，实际事件相对坐标为 `(19,13)`。旧实现只检查中心，再于顶层重加未经缩放的偏移。两项原生回归在旧代码均失败；当前让当前元素命中检查、每层祖先检查和最终输入共用实际点，命中和映射规则由 [页面交互合同](../browser/interaction.md)拥有。

修复后的两项原生场景通过，验证指定点遮挡时零点击、中心遮挡而指定点可用时单击/双击及 `tab.click(ref,…)` 均正常、右/下边缘及负坐标拒绝、实际双层 frame 的事件坐标正确。另一个祖先仅在指定点遮挡的组件回归，在 `f94bbad` 源码上因未拒绝而失败，修复后为 `TIMEOUT` 且零原生输入、所有 frame 句柄释放。未放开 force 或绕过命中检查。

本机完整 browser 检查 145/145、0 跳过；Agent 完整检查 1391 项、1364 通过、27 平台专属跳过，无失败/取消。最终本机 macOS/arm64 原生矩阵为 CfT 160 的 31/31、119.75 秒，Edge 157 的 31/31、132.06 秒，均无跳过。安全候选 `9ef4b7065514bb5ab42ae84a4a760e895eb0fc60` 已提交推送，305 文件清单 SHA-256 为 `e27931fb0909ebee933fa6f2309689ea2567f62d1338c56124f013b0db572e32`；[browser 43626121517](https://github.com/bYiyLi/NexumAgent/actions/runs/43626121517)、[Core 43626121483](https://github.com/bYiyLi/NexumAgent/actions/runs/43626121483)及[安装 43626121496](https://github.com/bYiyLi/NexumAgent/actions/runs/43626121496)均已三平台全部通过。browser 的逐 Job 日志确认组件 145、原生前置 1 与后续 30、实验 WebMCP 1、实际 Google Docs 三格式 1 及实际 YouTube 1 全部通过，无跳过；两个指定位置原生回归也分别三平台通过。

## 2026-11-15：实际 Google Sheets 与 Slides 导出

新增 `packages/browser/test/native-workspace.acceptance.mjs`，使用 [Google Sheets 官方 quickstart](https://developers.google.com/workspace/sheets/api/quickstart/js)的公开表格及 [BlinkOn 6 官方材料](https://developers.google.com/web/shows/blinkon/6/blinkon-6-day-2-talk-1-headless-chrome?hl=en)链接的公开演示文稿，不使用账号、私有 Cookie 或 API Key。现有生产实现未改：验证 Sheets 的两入口 XLSX、CSV、PDF，以及 Slides 的两入口 PPTX、PDF。

每份实际产物独立读取并核对 size/hash/MIME；Office 文件通过原生归档程序解包，在真实内容中查找独立指定的样例文本，PDF 检查原生文件头，CSV 核对实际内容。PPTX 枚举有界的真实 slide XML，不要求预期标题恰好位于 ZIP 中的第一页；初次仓库夹具的该假设失败已保留。Office 的动态元数据可能使两次导出的字节及 hash 不同，不以相等替代内容验证。

Edge 首轮 Slides 在来源观察阶段返回 `STALE_REF`，没有产物通过。实际观察确认编辑器初始化会写入当前 slide 的 query/hash；用例现等待 load 及已观察到的首张幻灯片可见，再读取最终地址并导出。生产来源校验保持不变，不捕获错误后盲重发导出。最终仓库用例在 macOS/arm64 的 CfT 160 与 Edge 157 分别 2/2 通过、0 跳过，耗时 26.13 / 26.15 秒。

本轮实际 CSV 为 1,408 字节，SHA-256 `c9ce73edd7052aaa8bbf7efb9eb0e10967c4670e725fdd79aedafb87c25e06e6`；表格 PDF 为 53,269 字节，演示 PDF 为 974,138 字节；实际 PPTX 约 2.47 MB。正文、签名重定向 URL 和响应头不进入日志。候选 `9d92b28ea83b27bdb1986e22bbf26030ad951e6f` 已提交推送，306 文件清单 SHA-256 为 `1b71a1eace53aad5b42431abecb51968799a3b648bdc033e177e5184196c086e`。该修订只增加场景和 CI 步骤，原有 305 份生产/测试源码保持上一候选字节不变。

[Core 43627894221](https://github.com/bYiyLi/NexumAgent/actions/runs/43627894221)和[安装 43627894240](https://github.com/bYiyLi/NexumAgent/actions/runs/43627894240)已三平台通过；[browser 43627894245](https://github.com/bYiyLi/NexumAgent/actions/runs/43627894245)仅 macOS Intel 整套通过。Windows 与 Linux 的组件、31 项原生场景、实验 WebMCP、Docs、YouTube 及新增 Slides 均通过，新增 Sheets 失败：Windows 返回无原生 stream 的 `FILE_UNAVAILABLE`，原诊断没有保留 HTTP/网络分类及具体格式；Linux 的导出到达 60 秒期限后保持 `cancelling`，原记录没有操作明细。macOS 实际 Sheets 四次导出均通过，耗时 63.55 秒；不将本机或 macOS 通过改写为全部平台通过，也尚不能判定原始网络失败的具体原因。

## 2026-11-15：长原生网络请求的运行收尾

以独立 CfT profile 和自有回环 HTTP 服务复现：服务收到实际 `Network.loadNetworkResource` 请求后不返回响应，公共 SDK Run 取消和到期均停在 `cancelling / cleanup unconfirmed`。测试在断言后才释放自己的响应，原生回归两项均失败。另一个诊断仅在已核对固定扩展 ID 的自有 worker 中调用真实 `chrome.debugger.detach`，观察到服务端连接关闭、原等待拒绝及 Run 终态；这个诊断不计为未修改 SDK 的取消验收或用户点击原生取消。

当前仅对正在派发原生资源加载的目标，在等待该原生 Promise 前执行既有按键/按钮/视口/流清理及调试器分离；目标归属仍保留到实际待办和全部清理完成，用户标签保持打开。运行结束和显式 handoff 共用该路径。组件回归确认分离前已释放输入、分离未完成时新 Run 不能抢占、其他 Run 的标签未被分离且没有伪造用户接管。HTTP 失败诊断只增加有界状态码和 `net::ERR_*` 分类，排除 URL、响应头及正文；真实导出用例另记录实际阶段/格式/入口，超期断言保留操作明细，不增加隐式重试。

本机当前 browser 类型/构建及组件检查 149/149、0 跳过；公共 SDK 原生取消/到期回归 3/3（含父项）通过，确认服务未完成前连接已关闭、Shift 原生 keyup 到达以及下一 Run 可重新使用原页面。完整原生 CfT 160 为 34/34、143.68 秒，Edge 157 为 34/34、138.89 秒，均无跳过；真实 Sheets / Slides 分别为 2/2，耗时 27.67 / 28.77 秒。Agent 完整检查 1391 项、1364 通过、27 平台跳过，无失败/取消。实际 105 份 Core 编译文件仍逐字节匹配已经通过真实 Cloud/PG 联合验收的图，不重复执行未变的联合链路。

另一个仅使用公共 SDK 的自有服务诊断先发送真实响应头和部分正文，再保留未完成响应；当前运行取消仍在服务返回剩余正文前关闭连接并完成终态，1/1 通过，不扩大为所有 CDP 命令的强制中止保证。

候选 `90e820cd31c3b276df155e889431f9ca71b34ff4` 已在安全 CI 分支提交推送；306 份文件逐个与本地核对一致，清单 SHA-256 为 `c12b454b3470736a1cb682163d79b92be5bc2ddd3430c1e78d775ac823cdabea`。[browser 43630551361](https://github.com/bYiyLi/NexumAgent/actions/runs/43630551361)、[Core 43630551362](https://github.com/bYiyLi/NexumAgent/actions/runs/43630551362)及[安装 43630551450](https://github.com/bYiyLi/NexumAgent/actions/runs/43630551450)已三平台全部通过。

browser 逐 Job 日志确认每个平台均为组件 149、原生前置 1 与后续 33（包含取消/到期父项）、实验 WebMCP 1、实际 Docs 1、YouTube 1、Sheets/Slides 2 全部通过，0 失败/取消/跳过。Windows、Linux、macOS Intel 新增原生停止场景均实际关闭自有服务连接、释放按键并重新获取原页面；Sheets 各次导出亦均有真实产物校验。旧 `9d92b28` 的具体网络失败本轮未再次出现，没有诊断足以将其归因为某一 HTTP/网络错误；保留原失败和新诊断，不因本轮通过宣称原始原因已经查明。主开发分支增量尚未完成 Phase 最终提交，原始下载、完整逐成员矩阵及真实用户 Host 等缺口继续保留。

## 2026-11-15：组织审计、游标与成员用例映射

逐项检查 X016–X036 / X102 时发现：原组织审计的 `before` 固定为空，关闭/移除没有目标 ID，失败、取消及迟到结果会漏记；默认分页从最旧记录开始，读取时未清理过期项，普通数字游标能被另一份历史误用。原生组织场景在旧代码因缺失 before 失败；跨实例游标组件回归在原数字游标版本未拒绝，修复后明确 `STALE_REF`。

当前读取真实窗口几何、标签原位置/固定/静音/分组、组和书签元数据；URL 脱敏及未知/失败/确认规则由 [SDK 合同](../browser/sdk.md)拥有。原生派发时先记 unknown，实际返回后更新同一记录；未确认或变更前已取消不伪造成功，迟到原生成功与 Run 取消分别记录。上层在进入浏览器前拒绝的调用保留平台 operation 历史，不补造浏览器审计。新的实际场景交叉使用规范和便捷入口，独立核对原状态、删除 ID、最新分页及实际窗口尺寸。

最初静态检查曾将窗口/组的成员检查判断为缺失；真实旧候选 `90e820c` 复验表明，上层运行范围锁已拒绝两个跨 Run 修改，颜色和宽度均未变化。初次夹具错误要求浏览器审计出现两条失败，已改为检查实际 Core operation 的两条失败；旧机制对照和当前原生场景均通过，不新增重复锁或修改 Core 权限。

审计按原有 1000 条 / 7 天 / 10 MiB 边界保留，读取也处理到期；游标绑定实例。使用实际 router 与合成 Chrome 的预算基准：1000 条小记录后加入接近 10 MiB 的 before，旧重复序列化路径耗时 6054.63 ms；按条维护精确字节计量后为 27.20 ms，均保留 74 条并报告截断。该数值属于组件基准，不是原生浏览器吞吐量。另验证取消或准备阶段超过实际 action budget 时不派发原生变更。

`implementation.json` 已将 22 个成员关联到正常/结果场景，其中 X019 / X028 另关联现有范围冲突场景；`coverage` 标明用例范围。250 个 `nativeAcceptance` 仍为完整矩阵未完成状态，不以这些关联代替全部错误路径、浏览器或平台验收。

本轮中间版本 CfT 全量 35 项通过，Edge 为 33 通过、2 失败（到期子项及父项）：Run 已普通失败，stop 为 null，原断言未保留原异常，原因不能确定。补充原始 Run/operations 诊断后的聚焦复验通过；到期夹具仅在 SDK `TIMEOUT` 时用 Node 原生计时器短暂保持脚本活跃，仍要求真实 Run deadline、原请求连接关闭和按键释放，其他错误仍失败。原失败保留，不以新通过宣称旧原因已查明。

最终本机组件检查 153/153、0 跳过；Agent 完整检查 1391 项、1364 通过、27 平台跳过，无失败/取消。105 份实际 Core 编译图仍匹配既有真实 Cloud/PG 联合验收，不重跑未变的联合链路。最终 CfT 全量 35/35 通过，Edge 为 34 通过、1 失败：跨实际心跳后的第二次 Run，其 6 个 operation 已成功，Run 却未完成清理，60 秒到期后仍 `cancelling`，保留一个 browser 的两个目标未确认；原诊断没有插件内清理事实，原因未知。stderr 中更新器消息不是原因证据。

安全候选 `7d4ca06292f62ee6c62b804245fd5263672d0bfa` 已提交推送；306 文件逐个与主工作树核对一致，清单 SHA-256 为 `be96ec62e3d22865197e627b2820858ef2389aeb731a6d81960002fe1f17c333`。[Core 43638041726](https://github.com/bYiyLi/NexumAgent/actions/runs/43638041726)和[安装 43638041839](https://github.com/bYiyLi/NexumAgent/actions/runs/43638041839)三平台通过；[browser 43638041853](https://github.com/bYiyLi/NexumAgent/actions/runs/43638041853)仅 Windows 全部通过。Linux 的取消子项在 Run 已结束时尚未观察到服务端连接 close，后续 deadline 通过；macOS Intel 的缩放 frame 原生点击为 `(24,15)`，未满足请求 `(24,18)` 的 1px 边界。三平台组件各 153/153 通过，不将此计为原生全通过。

针对这些已出现的失败，当前候选仅调整原生夹具：保持服务端响应不发送，有界等待实际 peer close 并记录相对 Run 终态的时间；清理超时则只读检查本夹具准确身份的 MV3 worker，保留连接诊断及控制日志计数，不读取用户配置、按键值或剪贴板；frame 场景保留真实事件与父 frame 几何。断言边界及产品代码未放宽。Edge 聚焦取消/到期、心跳和 frame 共 5 项通过，但不据此宣称上述失败原因已查明；新候选完整验证及跨平台终态另记。Phase 及完整逐项矩阵继续 `in_progress`。

本轮首次 Agent 全量检查有 1 个资源游标负例失败（1363 通过、27 平台跳过）：测试改写末尾 Base64 字符，可能没有改变鉴权后的字节。独立实际 ResourceManager/SQLite 游标实验确认同一份 94 字节密文可以有不同末尾编码，原断言会把合法相同字节误报为篡改。改为翻转实际鉴权 tag 中一位，确保测的是真实变更；未修改产品游标或权限逻辑。资源 21/21 通过，最终 Agent 全量 1391 项中 1364 通过、27 平台跳过；browser 组件 153/153、CfT 聚焦原生 5/5 通过。306 文件新清单 SHA-256 为 `89f05eaeb40c61834868a19e0c6bbb909fcdab9cf3463f1d74059b99061846ef`；这次四个源文件变更均为测试/诊断，原 Core 和插件产品源码未改，前述实际联合图保持不变。

## 2026-11-15：多配置隔离、frame 绘制与原生退出事实

上述诊断候选为已提交推送的 `1f8b37733381e6807abf9eb6ee61a6dc343725ca`。[Core 43640702747](https://github.com/bYiyLi/NexumAgent/actions/runs/43640702747)和[安装 43640702768](https://github.com/bYiyLi/NexumAgent/actions/runs/43640702768)三平台通过。[browser 43640702729](https://github.com/bYiyLi/NexumAgent/actions/runs/43640702729)仍仅 Windows 全部通过；Linux 原生前置 1、后续 34、实验 WebMCP 和 Docs 通过，YouTube 到达后没有预期 videoId，旧断言未输出实际目标页面，原因未知，Sheets/Slides 未执行。取消/到期的实际服务端连接 close 均已记录，但不能据此认定前次失败仅为通知时序。macOS Intel 再次在同一 frame 场景落到 `(24,15)`；其余 33 个后续原生用例通过。

两个独立本机浏览器配置的实际用例已经加入：A 等待时 B 可操作，A 的冲突仍拒绝，取消 A 后两端值分别保留，默认/URL 选择及关闭 B 后 A 的身份不变。CfT 和 Edge 各 1 项通过；浏览器本次分配的 tabId 不同，不宣称相同 tabId 的原生场景已完成。8 个公开成员另关联该场景，已有用例关联累计 30 个成员；250 项完整验收状态继续未完成。增加这些用例的固定工作树在绘制修复前，CfT / Edge 全量原生各 36/36、本机实际 YouTube 两入口 1/1 通过，结果仍为 189 段、22105 字节，SHA-256 与原记录一致；此整套结果不自动移作后续插件修改的验收。

frame 新候选针对可见祖先滚动后的原生输入时机：在重新读取最终坐标前等待实际动画帧，单次等待有界，未就绪只继续观察，不重发点击；后台文档保持原有输入路径。组件新增等待期间无输入、后台不依赖暂停的 rAF、绘制未就绪时超时且无残留回调/句柄，11 项 frame 组件通过。macOS Intel 的实际根因仍待新候选原生验证，不因组件通过就宣告修复完成。

另确认本机早期聚焦命令可能加载旧生成插件：两次 frame 聚焦结果不计新绘制修复验收。原生夹具现对实际物化的全部 JS（生成 profile.js 除外）逐个与包内源码核对；不一致在启动浏览器前失败。重建并核对后，browser 组件 156/156，CfT / Edge 相关 frame、取消/到期、心跳与双配置原生各 7/7、无跳过通过。

最终一次 Agent 检查曾挂在实际 npm 子进程：macOS 原生采样显示主线程在 `NodePlatform::Shutdown` / `uv_thread_join`，V8 Maglev 编译线程在等待 GC；npm 日志写出 exit 0 并不代表物理退出。保存原始采样后，只强停该夹具确认身份的独立进程组，让实际检查按 `npm_command_failed` 失败结束；1391 项中 1363 通过、1 失败、27 平台跳过，476.45 秒，此次不能计通过。未修改 Node 版本、引擎开关或生产终态逻辑。npm 配额夹具改用 Node 原生 120 秒测试期限、`t.signal` 与已有取消/资源关闭机制，失败不再无限等待；新完整检查终态另记。105 份 Core 编译文件仍逐字节匹配既有真实联合图。

2026-11-15 再次核对该次本机原始采样（SHA-256 `57e23bce5780d8e0cbbae8732566bcb1320f8ed60a743dd0b4ffe9d61a979c6b`）：主线程经 `Environment::Exit`、`DefaultProcessExitHandlerInternal` 进入平台线程 join，V8 后台 Maglev 编译线程停在 `CollectionBarrier::AwaitCollectionBackground`。这些栈帧与 [Node 上游退出挂起问题 #64274](https://github.com/nodejs/node/issues/64274) 中 macOS/arm64、Node 24 的报告高度相似；其[修复提案 #66171](https://github.com/nodejs/node/pull/66171)在本次核对时仍未合并。这是有依据的相关线索，不证明两次事件根因完全相同，也不能据此解释此前 Windows 等待超时；不据此更改引擎开关或把日志中的退出信息当成进程已关闭。

随后在 [GitHub 隔离诊断](https://github.com/bYiyLi/NexumAgent/actions/runs/43692222596)中使用 Node 24.22.1、人工并发分配压力和独立合成进程对照退出方式：macOS 15/arm64 的 3 次主动 `process.exit(0)` 均超过 8 秒观察期限，由测试父进程对其自有子进程发送 SIGTERM 并确认关闭；3 次设置退出码后自然结束均正常退出。Linux/x64 的两组各 3 次均正常退出。该测试为人为构造的 Node 运行时压力场景，没有运行 npm，也没有采集上述新挂起进程的堆栈；它证明了当前固定版本在该 macOS 场景可以复现退出不结束，不能单独证明原 npm 现场的唯一根因或估计正常使用的发生率。产品引擎参数和终态判断未因此更改。

在[另一轮同平台合成对照](https://github.com/bYiyLi/NexumAgent/actions/runs/43692394981)中，添加 `--single-threaded` 的 3 次主动退出均正常；仅关闭并发重编译与 Sparkplug 的 3 次均超过 8 秒，测试父进程只终止并确认关闭自己的子进程。该诊断本身启用了 `--stress-concurrent-allocation`，故不能据此推断普通工作负载下各参数的效果，也没有验证 npm 功能、性能或其他平台。当前不将这些诊断参数加入产品。

随后只在独立 CI 试验分支的 macOS/arm64、Node 24.22.1 上，将该参数限于维护子进程并执行真实 npm 安装、升级、卸载、扩展启停与取消收尾：[首轮](https://github.com/bYiyLi/NexumAgent/actions/runs/43692951001) 7/7 通过，记录 119 次维护子进程启动；[同机先后对照](https://github.com/bYiyLi/NexumAgent/actions/runs/43693388390)中，原实现 6/6 用时 17.54 秒，试验实现 7/7 用时 21.77 秒，额外一项核对启动参数。试验夹具确认合成包的安装脚本未继承该参数。单次测试耗时不能代表一般 npm 性能，且两轮均未复现原本的实际 npm 退出挂起；这只证明所测功能兼容，尚未证明对真实故障有效。试验参数没有进入主工作树。

最终默认 Node 24.22.1、未修改引擎开关的 Agent 完整检查为 1391 项中 1364 通过、27 平台跳过，106.98 秒；四个配额场景及其资源关闭正常通过。该次通过不代表之前的 V8 退出挂起已经修复。最终 306 文件清单 SHA-256 为 `66b4cda344e43d533f3dccf52b5fcd88f39934e099dc2d3dfc7058c68287a7c8`，逐个与安全 CI 工作树核对一致；实际 Core 编译图仍为 `48f9fdda3c5ba54f45583c26e727728fbb9f708a4062b720427b10960e6c97d1`。

随后在 macOS/arm64 的 [Node 24.22.1 全量 Core 检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43693654861)中，1392 项有 1364 通过、1 失败和 27 个平台跳过；失败场景的空 EOF 返回 `ERR_STREAM_DESTROYED`。该日志不能证明当时进程已经退出，也不能证明与前述 Node/V8 退出挂起有关。[受控回归](https://github.com/bYiyLi/NexumAgent/actions/runs/43694147297)在真实 npm 维护子进程的 EOF 调用后注入同类错误，旧实现拒绝了准备操作；它验证错误处理路径，不冒充自然触发的操作系统竞态。

修复复用受管进程已有的空 EOF 关闭判断，仅在未发现后端故障且错误属于已关闭输入时继续等待，并保持实际进程树、输出和成功退出检查；未知 I/O 错误与取消仍失败。[聚焦验证](https://github.com/bYiyLi/NexumAgent/actions/runs/43694265246)在 macOS/arm64 通过，覆盖确认关闭、未知错误与取消；完整跨平台结果另记。

`f55a378` 的[跨平台 Core](https://github.com/bYiyLi/NexumAgent/actions/runs/43694429036)中，Linux 通过；Windows 新回归的 30ms 清理观察未确认实际关闭，macOS Intel 的 33 MiB npm 规划用例在 120 秒超时。测试调整只在注入未知错误或取消前先等待真实进程关闭，正常分支仍由产品代码等待；[Windows 聚焦验证](https://github.com/bYiyLi/NexumAgent/actions/runs/43695546998)通过。`5a1880f` 的[完整 Core](https://github.com/bYiyLi/NexumAgent/actions/runs/43695765617)三平台通过：Windows 1395 项中 1361 通过、34 跳过；Linux/macOS Intel 各 1393 项中 1366 通过、27 跳过，均无失败或取消。[Intel 单项诊断](https://github.com/bYiyLi/NexumAgent/actions/runs/43695285702)中的大规划用例 3.73 秒通过，因未达到采样时间而没有生成堆栈；先前超时原因仍未知。

安全候选 `6fa99b9493ab94acb1bf9b83e00f1af9fc36cce5` 已提交推送。[Core 43643916587](https://github.com/bYiyLi/NexumAgent/actions/runs/43643916587)、[安装 43643916615](https://github.com/bYiyLi/NexumAgent/actions/runs/43643916615)及[browser 43643916595](https://github.com/bYiyLi/NexumAgent/actions/runs/43643916595)均三平台全部通过。已逐个核对三份 browser Job 原始日志：组件各 156、原生前置 1 与后续 35、实验 WebMCP 1、真实 Docs 1、YouTube 1、Sheets/Slides 2 均通过，无失败/取消/跳过；两份配置均实际在线、各自控制和下线身份验证通过，各平台分配的 tabId 仍不同。macOS Intel 的 frame 本次为 `(24,17)`，满足请求 `(24,18)` 的 1px 边界，原祖先 scrollY 4 的实际几何仍保留；Linux/Windows 为 `(24,18)`。此前 Edge 心跳清理停滞及 YouTube 到达失败的原始原因仍未查明，不能由本轮通过抹去。Phase 与 250 项完整逐项状态继续 `in_progress`；本安全分支提交不等于主开发分支的最终提交、正式发布或生产部署。

### 截图物理像素上限与 Edge 收尾复核（2026-11-15）

本轮先在真实 Chrome for Testing 160.0.8160.0 复现：`maxEdgePx:120` 在 DPR 2 时生成 `240×180` JPEG，在 DPR 1.25 时最长边为 150，原缩放和解码像素预检漏算了原生像素密度。修复使用插件隔离世界读取原生比例；`clip` 仍为 CSS 坐标，最长边和 4000 万像素预算按实际图片计算，不放大小图。页面 MAIN 世界伪造 `devicePixelRatio=99` 不改变计算。新增组件验证缩放、分数/较低密度、超像素预算在截图前拒绝及无效原生比例；新增原生用例用浏览器自身解码 JPEG，核对 DPR 1、2、1.25 下的视口、整页、裁剪共 9 份图片及 quality 0/100。

安全候选 `00381860270908535d411db40caffb14c69b920e` 已提交推送。306 份公开产品源码清单 SHA-256 为 `25c71a715fa38440557b682283a2abc5419f6f13251d2c109bc0128b2ff01d39`，已逐份与安全 CI 工作树核对。以下证据固定在该候选：

- 本机默认 Node 24.22.1 的 `pnpm check`：1391 项中 1364 通过、27 平台跳过，108.65 秒；`pnpm --dir packages/browser check`：158/158；候选包实际 pack 检查 2/2。105 份 Core 编译文件继续匹配既有真实联合图，不把 browser 修改算作重做了 Cloud 联合验收。
- macOS/arm64 的实际 Chrome for Testing 选定原生组 36/36、131.50 秒；实际 Edge 157.0.4341.46 为 35/36、210.33 秒。命令为设置 `NEXUM_BROWSER_NATIVE_BINARY` 后运行 `node --experimental-vm-modules --test --test-concurrency=1 --test-skip-pattern="native WebMCP" packages/browser/test/native.acceptance.mjs packages/browser/test/native-actions.acceptance.mjs packages/browser/test/native-capabilities.acceptance.mjs packages/browser/test/native-client.acceptance.mjs packages/browser/test/native-visual.acceptance.mjs`。此本机组未选择 WebMCP 专项，不以它替代实验注册验证。
- [Core 43648347292](https://github.com/bYiyLi/NexumAgent/actions/runs/43648347292)、[安装 43648347297](https://github.com/bYiyLi/NexumAgent/actions/runs/43648347297)、[browser 43648347335](https://github.com/bYiyLi/NexumAgent/actions/runs/43648347335)均三平台通过。已读取 Linux、Windows、macOS Intel 各自原始 browser 日志：组件 158、原生前置 1 与后续 36、实验 WebMCP 1、真实 Docs 1、YouTube 1、Sheets/Slides 2 均通过，无失败、取消或跳过；三平台分别返回 9 份解码尺寸，最长边均符合限制。

Edge 的失败再次出现在 metadata/21 秒心跳后的第二次 Run：6 个业务 operation 在约 5 秒内全部 `succeeded`，运行到 60 秒期限后仍为 `cancelling`，本地资源保持 `unconfirmed`，未收到浏览器控制关闭证据。没有把业务调用成功、强停测试浏览器或之后的通过当作成功收尾。原生故障诊断本轮还暴露了自身缺口：收到无请求 ID 的 CDP 事件后就校验首包，未能取得目标回复；因此这一份失败没有可用的插件控制清单，不能据此确定挂在 detach、visual 或其他步骤。

后续本机测试增量改用 Node 原生事件迭代器按请求 ID 读取诊断回复，并在 metadata 正常结束后直接确认插件的受管控制清单为空。实际 Edge 的一次原聚焦场景及一次新增控制事实检查均通过，分别 1/1；该次增量未改变产品控制逻辑，当时尚未推送，不算该偶发停滞已修复。主开发分支、普通 Chrome 接入、原始下载正向取回、250 项完整矩阵、真实用户 Host、正式发布和生产部署仍未完成。

最终本机增量的 306 文件清单 SHA-256 为 `652e92cd553063253afecc94a04d9f807ef217c084141bf2dffc195b8d893b25`；相较 `0038186` 仅测试助手和 metadata 原生用例变化。默认 Node 的 `pnpm check` 为 1391 项中 1364 通过、27 平台跳过，102.16 秒；`pnpm --dir packages/browser check` 为 158/158，9.21 秒。105 份实际 Core 编译文件仍逐字节匹配既有联合图。该本机诊断增量当时尚未提交推送，此处三平台 CI 的结论只归属于 `0038186`；后续提交另记。

### 原生后台动画与实际收尾（2026-11-15）

本轮从未闭合的视觉执行继续定位，发现 `visualPage` 的长距离移动 Promise 只在 `requestAnimationFrame` 回调中结束。后台标签的帧回调会暂停，这也符合 [MDN 的平台说明](https://developer.mozilla.org/en-US/docs/Web/API/Window/requestAnimationFrame)。外层 250ms 的视觉降级没有终止页面内 Promise，因此不能成为资源已经关闭的证据。

修改前先做真实浏览器复现：CfT 的自有后台标签实际为 `visibilityState="hidden"`，一次定时观察没有帧回调；鼠标移动及随后业务调用均成功，但 Run 持续未结束、资源清理未确认。插件实际受管附着清单已经为空，关闭回执仍为 0，证明只检查 detach 不足以覆盖视觉执行。Edge 同一短观察尚停在鼠标命令，未据此声称原理与旧偶发现场完全相同。基线 `visual.js` SHA-256 为 `fbb1455ca9d15a432d240ea27b73051344b9fa34d980eb991638aa0f2d663af9`；复现脚本为 `2f793b981b640e6bf71d25542009c896968c91e6d1b4e3b102a57e3536f253fc`。两个新增组件用例在旧实现上都因实际 Promise 仍 pending 而失败，不把组件替身当成原生证据。

修复后，隐藏页面直接更新指针，不等待帧绘制；可见页面的动画同时登记原生定时器，期限结束时终止实际 Promise、撤销帧回调，并防止晚回调继续修改 DOM。RunScope、detach、lease_closed 和资源终态逻辑均未放宽，原“250ms 降级不代表原生执行已结束”负例继续通过。

新原生用例通过公开 SDK 创建自有后台标签，观察真实隐藏/无绘制帧状态，执行可信的 `(180,140)` 原生鼠标移动，验证前台标签保持不变；Run 正常结束、插件受管清单为空，下一次 Run 可以复用。B063 的 `nativeCases` 已关联该用例，仅表示其 normal/background/cleanup/result 范围，250 项完整逐项状态继续未完成。

候选 `e07edc0fae836196ebb8df80ce9c4d68a5136050` 已在安全 CI 分支提交推送，包含此前尚未推送的诊断回复关联与 metadata 清理事实检查。306 文件清单 SHA-256 为 `0f59594ba3666fddaff2dacac1e3ce99b3dedbb0c5a03f944fbcba2cdf78b13b`，逐份与安全工作树核对一致。

- 本机默认 Node 24.22.1：`pnpm check` 1391 项中 1364 通过、27 平台跳过，101.66 秒；browser 完整检查 160/160、9.08 秒。105 份实际 Core 编译图未变，未声称重新执行既有 Cloud/PG 联合验收。
- 实际 CfT 的后台回归 1/1，实际 Edge 的 metadata/后台移动/原可视化聚焦组 3/3；随后冻结同一源码执行完整选定原生组，CfT 37/37、139.23 秒，Edge 37/37、153.66 秒，均无失败/取消/跳过。两份实际后台观察均为 hidden 且无帧回调。完整组命令沿用上一节，不含 WebMCP 专项。
- 本候选 [安装 43650957383](https://github.com/bYiyLi/NexumAgent/actions/runs/43650957383)和[browser 43650957378](https://github.com/bYiyLi/NexumAgent/actions/runs/43650957378)均三平台通过。三份原始 browser 日志已逐一核对：组件 160、原生前置 1 与后续 37、实验 WebMCP 1、Docs 1、YouTube 1、Sheets/Slides 2 均通过，无失败/取消/跳过；三平台的新后台场景实际均为 hidden 且无帧回调。[Core 43650957389](https://github.com/bYiyLi/NexumAgent/actions/runs/43650957389)的 Linux / macOS 通过，Windows 为 1393 项中 1359 通过、1 失败、33 跳过、0 取消；失败由下面的测试观察修正承接，不把本候选写成全套通过。

本次关闭的是明确复现的后台动画悬挂；旧 Edge 偶发失败缺少当时完整插件现场，不能将它们一概归因为同一问题，也不删除原失败。原始下载正向取回、250 项完整矩阵、同 tabId 原生场景、普通 Chrome / 更多 Edge 环境、真实用户 Host 及 Phase 最终交付继续未完成。

### Registry 测试的真实终态观察（2026-11-15）

`e07edc0` 的唯一 Windows Core 失败位于 Blob/File 结果图测试：默认 `waitMs=1000` 的提交观察返回 `running`，测试在该次返回后直接要求 `succeeded`；该场景耗时 1745ms。观察窗口结束没有证明脚本执行失败，也没有证明运行已经结束。原失败日志保留，未靠重放脚本、改运行期限、取消完整性断言或直接重跑同一个候选来归为通过。

测试修正使用已有 `observeRunTerminal` 持续观察原来的 Run。失败场景显式 `waitMs:0`，随后等待真实终态；同一文件另 12 处明确要求终态的同类断言也接入该助手，需要运行中/输入/取消状态的场景没有切成终态等待。Blob/File 正文、元数据、私有 handle 拒绝及 array/map/set 容量拒绝断言保留。

候选 `aaccef9c05e351d27571b27a0e7b418b629990ce` 已提交推送，仅修改 `test/registry.test.mjs`。306 文件清单 SHA-256 为 `b769bf86348a54e2ce1eeaa441d96a7097ec5d30fb3f1ab43ec1e783c82f8e52`；本机聚焦 Blob 场景 1/1、完整 `pnpm check` 1391 项中 1364 通过、27 平台跳过，103.79 秒。当前 260 份 Go 源码与 105 份 Core 编译文件均匹配真实联合验收原输入。

本提交与 `e07edc0` 的整个 `packages/browser` Git 子树均为 `44a7b3da88f96cc2cb3ae21edd0e69c824e8eaa3`，没有包、插件、原生用例或 browser 工作流输入变化，因此沿用该子树三平台原生证据；未把它冒充成在新提交上另执行过 browser CI。[Core 43652375100](https://github.com/bYiyLi/NexumAgent/actions/runs/43652375100)和[安装 43652375054](https://github.com/bYiyLi/NexumAgent/actions/runs/43652375054)均已在该提交三平台通过。Windows 完整 Core 实际为 1393 项中 1360 通过、33 平台跳过、0 失败/取消；原 Blob/File 场景通过，所有原数据和拒绝断言保留。Phase 仍为 `in_progress`。

### 滚动后的元素截图与 AX 结果模式（2026-11-15）

真实 CfT 基线复现了元素截图坐标错误：自有页面的红色元素位于文档 `(1000,1300)`，页面滚动到 `(850,1100)` 后，其视口矩形为 `(150,200,160,100)`。旧实现将这个视口矩形直接交给要求文档坐标的原生截图，DPR 1 / 2 的 JPEG 尺寸虽然分别正确为 `160×100` / `320×200`，中心像素实际却是背景蓝色 `[19,40,209,255]`。不能以 JPEG 可解码或尺寸正确证明截到了目标。

修复只调整既有元素截图路径：在同一次原生隔离世界执行中读取元素矩形及实际滚动偏移，生成文档 CSS 坐标后复用既有 screenshot；公开 `elementInfo` 继续返回视口矩形。没有增加公共 SDK 或绕开像素、字节和当前权限限制。新增组件检查验证序列化后的真实 page command 与空目标拒绝；原生场景在 DPR 1 / 2 均解码核对实际目标像素为 `[230,20,31,255]`、尺寸正确，并保留 `INVALID_TARGET` 及运行收尾检查。使用手册已明确视口点、视口矩形与显式截图 clip 文档坐标的区别。

另一个新原生场景覆盖 `ax.get` / `ax.write` 的默认、state、screenshot 和 both：核对真实 AX 正文、截图可解码、AX 索引稳定、未知选项拒绝和当前读取授权撤销；经实际 ResultEncoder 生成标准文本/图片内容与平台运行信息，确认保存的 JSON 不含图片 base64。修改源页面后再次物化原历史结果，四种模式的内容逐字节保持原快照。两处初始测试期待已按既有契约纠正：末尾运行身份/状态文本是必需 fallback；AX 读取和截图检查 `read` 权限，撤销 `control` 并不禁止已授权的读取。未因此更改生产协议或权限实现。B046 / B054 / B074 / B075 已关联这两个原生场景，关联只覆盖明示维度，不将 250 项完整状态改为通过。

安全候选 `59e5dcc71c5a2a1604a2b0dafefe9cc34b9a5dee` 已提交推送，限定这 6 个审阅后的包文件。306 文件清单 SHA-256 为 `e28e00f15adca1624ae8c9c5bf54c1d532775afc80256a7cea04635050283f62`，主工作树和安全 CI 工作树逐份匹配。

- 本机 macOS/arm64、Node 24.22.1、pnpm 10.34.5：Agent `pnpm check` 为 1391 项中 1364 通过、27 平台跳过，112.67 秒；browser 完整检查 161/161、9.05 秒，均无失败/取消。
- 同一冻结源码的完整所选原生组：CfT 160 为 39/39、138.60 秒；Edge 157 为 39/39、128.50 秒，均无失败/取消/跳过。两份新增元素截图均核对真实红色像素，AX 四种输出均达到真实终态；Edge 程序 SHA-256 仍为 `7c5928668411376398c84280d3b3b3cd8bb13ead96bad2cd09ff7feba5aae38c`。命令沿用前节五份原生文件的串行组，不含前置 metadata 或单独开启 WebMCP 的专项。
- 本轮未改 Core / Cloud 产品源码；260 份 Go/契约与 105 份实际 Core 编译文件仍逐份匹配既有真实联合 race 6 项输入，没有重复执行或冒充新一轮联合验收。
- 本提交的 [browser 43655633858](https://github.com/bYiyLi/NexumAgent/actions/runs/43655633858)、[Core 43655633948](https://github.com/bYiyLi/NexumAgent/actions/runs/43655633948)和[安装 43655633809](https://github.com/bYiyLi/NexumAgent/actions/runs/43655633809)均三平台通过，共 9 个 Job。三份 browser 原始日志逐一确认组件 161、原生前置 1 + 后续 39、实验 WebMCP 1、真实 Docs 1、YouTube 1、Sheets/Slides 2 均通过，无失败/取消/跳过；三平台新增截图的实际中心像素均为上述红色值，AX 四种模式检查均执行。Core 的 Windows 为 1393 项中 1360 通过、33 平台跳过，macOS 为 1391 项中 1364 通过、27 平台跳过，均无失败/取消。

原始下载文件正向取回、250 项完整同源矩阵、同 tabId 原生冲突、普通 Chrome / 更多 Edge 平台及真实用户 Host 继续未完成。主开发分支尚未最终提交，未发布、未部署，Phase 保持 `in_progress`。

### AX 差异读取与观察基准（2026-11-15）

逐项核对 B046 / B054 时发现 `disableDiffing` 只有类型/Schema，原实现始终返回完整文字，没有实现参考能力要求的差异观察。固定参考的 `accessibility.md` 明确描述了默认增量、强制完整和纯截图不推进文字观察；它仅用于核对已承诺的能力，不引入参考环境的隐藏模型输出机制。修改前的原生场景因缺少完整状态元数据而失败；独立目录保留旧 router，运行新增组件场景，第二次相同观察仍返回全文而非无变化说明，0/1 通过。旧 router SHA-256 为 `3771a2ec5628d1ec7599e75e7359930238801d681f600748264e92697bfe5568`，该组件复现的测试文件为 `813ca1f6fda5550b5970b489270889cd16d31d92f233db8f07d95f9ef0fc9916`；组件 Chrome API 替身不计作原生验收。

当前 `ax.get/write` 的文字包含标题、URL、原生索引和输入值、选中/展开/禁用等标量状态。第一次返回 `AX full`；同一运行、标签、文档和控制身份的后续观察，在合适时返回 `Removed / Added / Changed` 差异，无变化明确说明。`disableDiffing:true` 强制完整；结构化 `ax.snapshot()`、纯截图及失败/取消/到期的混合读取均不消费文字基准。原生节点重排回到完整状态，避免误报无变化。控制释放、续接和新文档不继承旧文字基准，也不改绑旧 AX 索引。

文字按 UTF-8 逐步计量，超过 60000 字节或原生树已截断时明确报 `OUTPUT_TOO_LARGE`；不把半棵树当完整文字或静默覆盖旧基准。每个活动租约最多保留 16 份有界文字基准，淘汰只使对应标签下一次返回完整状态，不限制其继续操作。新增组件覆盖实际值变化、空树、顺序变化、跨标签/文档/租约、截图失败、取消、到期、途中换页、超大值、截断及缓存淘汰；两处初始夹具错误分别为无法清除显式 undefined 和新建标签没有传递其真实 controlEpoch，修正夹具后原身份检查继续生效。

两个新增原生场景分别实际调用 `ax.get` 与 `ax.write`：CfT / Edge 均核对新增、移除、改名和输入值变化，完整文字 1422 字节、差异 490 字节；强制完整、纯截图/结构化快照不推进文字、独立标签、导航和新 Run 也验证。`ax.write` 的 state / both / 强制完整三种分支实际经平台 ResultEncoder 交付，文字分别为 243 / 242 / 1413 字节，混合模式包含真实 JPEG。B046 / B054 / X050 仅关联这些已明示的场景，不将 250 项完整矩阵改为通过。

候选 `ada426cb491bb793fdc6db0e57d6104ae70fbd8a` 已在安全 CI 分支提交推送，限定 5 个审阅后的包文件。306 文件清单 SHA-256 为 `67602e0a7324f3c5018cbdb96de0180c2057be463ef97c65d346e9a7e820c042`，主工作树与安全工作树逐份匹配。SDK 设计说明与包内使用手册已同步，主开发分支文档仍为本地增量。

- 本机 macOS/arm64、Node 24.22.1、pnpm 10.34.5：Agent 完整检查 1391 项中 1364 通过、27 平台跳过，114.00 秒；browser 完整检查 168/168、9.08 秒，均无失败/取消。
- 同一冻结源码的五文件串行原生组，CfT 160 为 41/41、147.68 秒，Edge 157 为 41/41、132.30 秒，均无失败/取消/跳过；该组不含前置 metadata 或单独开启 WebMCP 的专项。两份新差异场景均实际执行，所有运行收尾检查通过。
- 260 份 Go/契约与 105 份实际 Core 编译文件仍匹配既有真实联合 race 6 项输入，本轮未重新执行该联合验收。
- 本候选的 [browser 43659386529](https://github.com/bYiyLi/NexumAgent/actions/runs/43659386529)及[安装 43659386566](https://github.com/bYiyLi/NexumAgent/actions/runs/43659386566)均三平台通过。三份原始 browser 日志已逐一确认组件 168、原生前置 1 + 后续 41、实验 WebMCP 1、真实 Docs 1、YouTube 1、Sheets/Slides 2 均通过，无失败/取消/跳过；新增 AX 差异与写出场景在三个平台均实际执行。[Core 43659386500](https://github.com/bYiyLi/NexumAgent/actions/runs/43659386500)的 Windows / Linux 通过，macOS 为 1391 项中 1363 通过、1 失败、27 跳过、0 取消；失败为原生 CLI 在实际 Git 维护不可用诊断后，仍等待不存在的维护状态文件。原现场不可用的具体原因未保留，不能据此归因为某个确定的环境错误。后续测试修正只承接该观察契约，不把本候选写成 9 个 Job 全通过。

等待该候选 CI 时，按机器清单的 `sourceInterface` 另补查 B143 `ConfirmDialog.accept` 与 B148 `PromptDialog.dismiss`。独立原生脚本在本机 CfT / Edge 各 1/1 通过，核对 confirm 实际返回 true、prompt 实际返回 null、confirm 的非法文本参数不会关闭原对话框、已消费 prompt 句柄报 `STALE_REF` 及运行收尾。脚本 SHA-256 为 `bb98683101f9a7b120fbd3c39c5cc6de99f8338fed09a82504aefc0256ee8f01`，复用本候选冻结的公开 SDK/MV3/Core，没有修改产品或仓库用例；它未纳入上述 41 项与三平台 CI，后续仍需整理进正式用例与逐成员映射。

完整 250 项、原始下载正向取回、相同 tabId 场景、普通 Chrome / 更多 Edge 平台、真实用户 Host 及 Phase 最终评审/主开发分支提交继续未完成；未发布、未部署。

### CLI 的可选 Git 维护降级观察（2026-11-15）

`ada426c` 的 macOS Core 原生 CLI 场景已完成连接及真实 VM 的 `{answer:42}` 检查，随后在等待 `state/work-git.json` 时失败；该场景共 87.51 秒，stderr 只有 `agent_connected` 与 `work_git_unavailable`。原测试没有处理“环境探测在 Git 维护结果产生前失败”的降级路径，继续等待不存在的状态文件。既定 work Git 合同允许维护不可用时保留诊断、继续提供 Agent 能力；原现场的具体异常没有保留，不将本次修正写成该异常根因已查明。

修正只涉及 `test/cli.test.mjs`，不更改生产实现。正常路径仍核对实际维护文件的 schema、Git commit 或明确的 Git 不可用结果；文件尚未产生时，必须在本次 development profile 的真实 `logs/agent.log` 找到 `work_git_unavailable`、`retry:false`，单靠 stdout 或缺少文件不能通过。两条路径均继续检查同一实际 CLI 的打开工作、真实 VM 结果、关闭后拒绝执行、原异常净化与 OS 信号后的实际零退出。

新增受控故障场景沿已有 Node 原生 builtin 同步方式，仅在自有 CLI 子进程中把配置 shell 指向测试目录里的可执行文件；该文件写入实际运行标记并以 17 退出。真实环境探测、后台调度、WebSocket、Core/VM 和退出流程照常执行，没有替换维护实现或在测试侧生成维护结果。场景要求该实际执行标记、持久不可用诊断、缺少伪维护文件和后续 VM / 关闭断言同时成立。它属于原生子进程中的故障注入，不代表真实用户 shell 的验收。

候选 `65cfc1875789eed5ed675418229c3fe862020dcc` 已在安全 CI 分支提交推送。306 文件清单 SHA-256 为 `853960524b99221d51bc57b228858ff2e4dfe3b9d3fbd0ee3efb25669d380781`；相对 `ada426c` 仅这一份测试变化，整个 browser Git 子树同为 `79555eae2bab8c9a10d20348444dcefcdf58f41a`，105 份实际 Core 编译文件未变。本机聚焦两个真实 CLI 场景 2/2；完整 `pnpm check` 为 1392 项中 1365 通过、27 平台跳过，108.82 秒，无失败/取消。

新 [Core 43661327161](https://github.com/bYiyLi/NexumAgent/actions/runs/43661327161)和[安装 43661327084](https://github.com/bYiyLi/NexumAgent/actions/runs/43661327084)均三平台通过。逐份核对 Core 原始日志：macOS/Linux 各 1392 项中 1365 通过、27 平台跳过，Windows 1394 项中 1360 通过、34 平台跳过，均无失败/取消。正常 CLI 与受控 Git 探测故障场景在 macOS/Linux 实际执行通过；Windows 明确跳过这两个 POSIX 信号场景，实际服务停止另由原生安装验收覆盖。browser 沿用完全相同子树的 `ada426c` 三平台结果，没有将它冒充为新提交另跑过 browser CI。原 `ada426c` 的失败与未知根因保留，Phase 继续 `in_progress`。

### 对话框与 Tab 输入别名的正式原生用例（2026-11-15）

将上一轮独立实测整理为仓库正式用例，仅修改 `native-client.acceptance.mjs`、`native-actions.acceptance.mjs` 与 `implementation.json`，生产逻辑未变：

- `native confirm acceptance and prompt dismissal preserve real values and consumed identities`：真实 confirm 接受后为 `true`，prompt 取消后为 `null`；confirm 接受不允许的文本参数返回 `INVALID_ARGUMENT` 且不关闭对话框，已消费 prompt 返回 `STALE_REF`。同时核对实际类型、消息、无残留对话框、Run 收尾和插件实际受管控制为空。
- `native Tab focus hover keyboard and scroll aliases produce actual events, coordinates and fixed-ref rejection`：真实 `:hover`、焦点、可信 Shift 按下/释放事件和页面滚动 240px；五次动作返回五个不同 operationId 及准确 tabId；删除旧节点、插入同 ID 替代节点后，旧 ref 返回 `STALE_REF` 且替代节点未获得焦点，最后核对实际控制已释放。
- 为既有 Dialog 用例及新增两例关联 17 个成员，目前共 54 个成员有仓库原生用例链接。未关联的 196 项需要继续核对证据，不能解释为能力未实现；这也不是完整逐项验收通过比例。250 项完整 `nativeAcceptance` 继续保持未完成，不把场景中的某个失败分支推广为所有关联成员均覆盖该分支。

候选 `0fc9f3e0fe7147c6eb368636538dc8873f9ff62d` 已在专用安全 CI 分支提交推送，306 文件源码清单 SHA-256 为 `f8538b3e02ac7bf3762831513e8261495f8bc74a7e00531de068e6c79d13433d`，主工作树与该候选逐文件一致。Node `24.22.1`、macOS/arm64 上，完整 `pnpm check` 为 1392 项中 1365 通过、27 平台跳过、0 失败/取消，109.60 秒；browser 完整检查 168/168。新增正式两例在 CfT 160 与 Edge 157 各 2/2、无失败/取消/跳过，分别 17.64 / 14.35 秒；该聚焦结果没有冒充完整原生组再次执行。

新 [browser 43663106635](https://github.com/bYiyLi/NexumAgent/actions/runs/43663106635)、[Core 43663106656](https://github.com/bYiyLi/NexumAgent/actions/runs/43663106656)和[安装 43663106629](https://github.com/bYiyLi/NexumAgent/actions/runs/43663106629)均三平台通过，共 9 个 Job。逐一核对三份 browser 原始日志：组件 168、原生前置 1 + 后续 43、实验 WebMCP 1、真实 Docs 1、YouTube 1、Sheets/Slides 2 均通过，无失败/取消/跳过；新增两个正式场景在三个平台均实际执行。完整原生组通过与本机聚焦两例分别记录。历史双配置检查的实际 tabId 不同，相同原生 tabId 的隔离仍待实际验证；不以生成假的 ID 或复用组件测试补齐该缺口。Phase 保持 `in_progress`，主开发分支尚未最终提交，未发布或部署。

### 普通 Chrome 的人工加载与实际页面验收（2026-11-15）

用户已解锁电脑，并明确改为在其现有普通 Chrome 中按验收标签组测试。界面控制未能准确定位另一进程的旧隔离窗口；浏览器控制工具随后明确拒绝 `chrome://extensions/`，并禁止改用其他界面绕过同一限制。因此只将该管理操作交还用户，其余原生验收继续，不将工具策略拒绝归为 Nexum 产品失败。

当前候选通过真实 Core/VM 和 CfT 启动自有 development loopback 测试连接；用户已在普通 Chrome 手动加载当前扩展，随后只选择该新增连接并创建验收页面。扩展已复制到 `~/.nexum-dev/work/tmp/browser-acceptance/0fc9f3e/extension`，15 份实际 JavaScript 与当前候选源码逐文件一致，另核对准备阶段的 profile.js；未覆盖现有 Agent 扩展、配置或凭据，目录拥有独立来源标记，测试监听不连接 production Server。扩展声明含 debugger、tabs、历史、书签和剪贴板等权限，已向用户说明标签组只是本次操作范围，不缩小扩展自身权限。

独立场景 `ordinary user Chrome runs the current Nexum package only on its new acceptance tab` 已 1/1 通过、无失败/取消/跳过：真实原生输入和可信点击后页面显示“已验证：普通 Chrome 原生输入”；`ax.write('both')` 经实际 ResultEncoder.render 返回标准文本/ImageContent，JPEG 为 37539 字节、SHA-256 `7941725f21f8ebed084154399ce3c6cae64f497dce17b11d47b7d9c81909a545`，已解码查看。原 Run 收尾 `closed:1`、`unconfirmed:[]`。总用时 303.74 秒含等待人工加载，不能当作业务执行性能。

电脑控制随后在用户原 Chrome 连接中按同一个原生 tabId 和准确回环 URL 核对：实际页面标题、输入值、结果均正确，标签组为 `🧪 Nexum 验收`。当前原生 peer 的 `versionSource` 为 `unknown`，未虚构其已报告浏览器版本。本次标准图像编码、本机真实用户 Chrome 页面与先前 CI 分开记录，不代表完整 250 项、普通 Chrome 全量能力或真实远程 MCP Host 传输已经验收。该次自有监听与资源已收尾，旧独立 Chrome 进程经核对已退出；用户安装的开发扩展目录保留，没有自动卸载或改动用户原有扩展。

### 相同原生 tabId 的独立配置对照（2026-11-15）

此前普通双配置场景在三个 CI 平台均实际得到不同 tabId，补充观察也确认两个独立进程的 ID 起点不同，不能据此声称相同 ID 已验收。进一步核对 [Chromium 原生 SessionIdGenerator](https://github.com/chromium/chromium/blob/main/components/sessions/core/session_id_generator.cc)，只在两个新建自有配置的 `Local State` 中设置已有 `session_id_generator_last_value` 持久计数起点，由真实浏览器自行生成 ID；没有改写扩展响应、拦截 Chrome API、伪造 target 或读取/修改用户日常浏览器配置。

在冻结的 `0fc9f3e` 生产代码上，独立原生夹具已实际通过：

- CfT 160：两个真实原生 tabId 均为 `1000052`，1/1，通过总用时 8.70 秒。
- Edge 157：两个真实原生 tabId 均为 `1000053`，1/1，通过总用时 9.54 秒。
- 两边独立填入 `profile one` / `profile two` 并读回；持有第一边等待时第二边可以操作，同一第一目标的另一 Run 正确返回 `TAB_ALREADY_CLAIMED`；取消、实际收尾、第二配置退出后第一配置原 boot/session/generation 保留均成立。所有结果来自真实 SDK/Core/MV3/浏览器，未替换控制身份。

为与用户已启用的普通 Chrome 开发扩展共存，独立夹具按自有测试 URL 选择目标并只归集两个测试配置；默认浏览器的断言则使用实际完整 peer ID 集合核对，不假定所有连接都属于测试。此独立对照执行时，正式夹具仍有全局 `getDefault()` 的假设，后续候选已改为准确目标选择。

独立夹具源码 SHA-256 为 `78163a3db007173a9adc95338121cb686595a0af04e430c9b94c56ed3a4187fc`，场景 SHA-256 为 `b08fc3a8da8cccf73f1235fa9c6cd1682e6b4f787ffface736cdb29a80eb72b0`。此独立对照不能并入 `0fc9f3e` 的原生 43 项或把完整支持矩阵标为完成；后续正式用例和 CI 单独记录。当前 260 份 Go/契约和 105 份实际 Core 编译文件再次核对，仍与既有联合 race 输入逐文件一致。

### 正式夹具隔离及本机 Edge 弹窗（2026-11-15）

正式原生夹具改为按自有测试页面选择对应浏览器，再显式传递该 peer 身份；双配置场景使用真实浏览器自行生成的相同 tabId，检查两端各自控制、冲突、取消及离线后的身份。默认浏览器测试仍按实际完整 peer 集合断言，不把连接的用户 Chrome 当作测试配置。`implementation.json` 为 B029 关联此正式用例；共 55 个成员有原生用例链接，链接不代表 250 项完整验收。

用户手动加载的 Chrome 开发扩展曾自动连接本机测试服务，而当时部分组件夹具仍使用默认浏览器和首个标签。发现后立即停止该次测试，并将组件夹具改为明确选择其自有模拟连接；由于测试中止，原失败未输出完整异常堆栈，无法确认是否有操作落到用户的其他标签。后续可能连接浏览器扩展的自动测试均改到远端执行；不以停止或重跑结果推定用户其他标签的状态。

该版本增加保护前，本机 CfT 的五文件选定原生组为 44/44；本机 Edge 为 43 通过、1 失败，失败是视觉标记用例读取不到预期图层。Edge 运行期间桌面出现“找不到钥匙串”弹窗，用户确认弹窗已经消失；浏览器测试已停止，没有重置用户钥匙串。测试日志未记录弹窗具体原因，不能断言该失败由弹窗造成，也不能用别处通过推定本机问题已修复。

测试夹具现在默认会在本机 macOS 启动标准 Edge 程序前拒绝运行；保护检查只用 Node 和不存在的路径验证拒绝以及 GitHub macOS 分支，不启动浏览器。本机 browser 组件检查为 169/169，Agent 完整 Node 检查为 1392 项中 1365 通过、27 平台跳过、无失败或取消。生产 SDK 与浏览器插件源码未因这一批测试调整改变。

安全 CI 候选 `597517c9a19e006f901830c961963d5b4990b952` 已提交推送，306 份源码清单 SHA-256 为 `98384a14cb555285bc94001b6b8ad7c286ee158c7e4426084dc0ddd82c573bff`。[browser](https://github.com/bYiyLi/NexumAgent/actions/runs/43670177729)、[Core](https://github.com/bYiyLi/NexumAgent/actions/runs/43670177763) 和[安装](https://github.com/bYiyLi/NexumAgent/actions/runs/43670177773)三平台共 9 个 Job 均通过。逐一核对 browser 日志：macOS 组件 169/169；Linux、Windows 各 168 通过、1 项 macOS 专属保护检查跳过；三平台 Chrome 原生前置各 1 项、后续各 43 项及 WebMCP、Docs、YouTube、Sheets/Slides 专项均通过。相同 tabId 的 Chrome 双配置在三平台均实际为 `1000052`。

新增远端 macOS/Intel 的 Edge 151.0.4129.101 聚焦原生检查为 2/2、0 失败/取消/跳过，分别覆盖相同原生 tabId `1000053` 的双配置和视觉标记清理；其程序 SHA-256 为 `358b5f91612a07e8b54d4883ee489fbea0971f1040b6c17da1f938693f5676af`。该执行机与用户本机 macOS/arm64 的 Edge 157 不同，不能据此认定本机弹窗原因或本机视觉失败已修复。安全候选不等于主开发分支最终提交、完整 Phase 验收、发布或部署。

### 定位器空结果与联合顺序（2026-11-15）

[真实 Chrome 对照](https://github.com/bYiyLi/NexumAgent/actions/runs/43693824019)发现，当按钮同时含 `aria-labelledby` 和不同的 `aria-label` 时，浏览器无障碍树报告 `Save report`，旧 Locator 却错误匹配 `Discard report`。修复让非空引用文本优先，并回退到 `aria-label`；[同场景验证](https://github.com/bYiyLi/NexumAgent/actions/runs/43694265220)在隔离 Linux Chrome 通过。这个针对性修复不代表完整 ARIA 名称算法已实现，覆盖多个引用及实际点击的跨平台验收另记。

`f55a378` 的[浏览器检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43694429221)在 Linux 和 Windows 完整通过；macOS Intel 的 Chrome 48 项均通过，包含上述名称、多个引用和实际点击，但 Edge 视觉反馈场景未通过，故 Mac 整套未通过。此前视觉降级事件仅在插件发出，没有接入扩展日志；新增日志仅使用已确认连接与租约、匹配的在途动作和固定原因码，不写页面、URL 或原生异常。随后[隔离 Edge 诊断](https://github.com/bYiyLi/NexumAgent/actions/runs/43696563216)再次观察视觉层先出现后移除，并记录同一动作的超时、取消与不可用，但没有证明唯一根因；新诊断的连接与脱敏聚焦测试在 Linux/macOS Intel 通过，实际 Edge 场景仍失败。

[后续聚焦验证](https://github.com/bYiyLi/NexumAgent/actions/runs/43696838734)收紧目标关联：只有当前租约与在途动作的目标一致时才记录 operationId/tabId，未知原因归一为固定码；Linux 和 macOS Intel 日志测试各 2/2 通过，macOS Intel 实际 Edge 视觉场景 1/1 通过。该次通过不能解释此前失败，完整 browser 验收仍需以最终候选执行结果为准。

安全候选 `eef0055b56a52e53bd49e416a5664af32b2922ad` 的[浏览器检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43697067396)在 Linux、Windows、macOS Intel 均通过，Mac Edge 两个场景均通过；此结果不覆盖后续代码改动。[后续诊断](https://github.com/bYiyLi/NexumAgent/actions/runs/43698385146)中 Mac Edge 视觉提示再次失败：提示层短暂出现后消失，期间记录到受限的不可用及取消原因；目前不能据此确定唯一根因。测试中的页面、浏览器配置和文件均为隔离合成数据。

服务端在消费视觉事件前先校验完整输入，以避免非法事件进入日志。新增回归检查还发现连接关闭与服务释放的竞态：关闭发送可能在返回 Promise 之前同步抛错，导致服务无法完成自身清理。修复前在远端 Linux 的 Node 24.15.0 上稳定复现 `EXTENSION_OFFLINE`，修复后同一受控场景和非法事件场景 2/2 通过；Node 24.22.1 的[聚焦检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43698385146)在 Linux/macOS Intel 各 2/2 通过，日志传递另各 1/1 通过。收尾完成只指本地服务资源关闭，未收到浏览器确认的远端租约不会被标记为已确认关闭。修复后的三平台浏览器整套结果另记。

断线修复对应安全候选 `fedc2ae` 的[浏览器检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43698487740)三平台通过，Mac Edge 两项通过；不能用它解释此前的间歇失败。为定位视觉问题，在仅含合成页面的[隔离诊断第二次运行](https://github.com/bYiyLi/NexumAgent/actions/runs/43698712601/attempts/2)中观察到：同一操作两次等待页面图标准备，均未及时完成；第二次耗尽视觉准备时限后，首次指针显示未能完成。记录只支持该次失败的具体经过，不证明其他失败都有相同原因。

现让同一目标的指针步骤复用该次操作已经发起的视觉准备，将时间留给指针显示；若目标不同或还没有对应页面记录，仍重新检查。远端 Linux 的受控慢图标场景在修复前未显示指针，修复后通过，视觉组件共 13/13、路由组件 62/62；取消、迟到执行及未确认的实际关闭规则保持不变。[带诊断的复验](https://github.com/bYiyLi/NexumAgent/actions/runs/43699373070)在 Linux/macOS Intel 的视觉组件各 13/13，但 Edge 场景仍未显示指针：这次已经没有重复图标准备，指针本身的注入仍未在期限内完成，实际鼠标调用也耗时较长；该场景失败，不能宣称视觉问题已解决。最终候选三平台检查另记。

安全候选 `3e7391a` 的[浏览器检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43699318888)在 Linux、Windows、macOS Intel 三平台通过；三平台 Chrome 主要原生场景各 48/48，macOS Edge 聚焦 2/2，Linux 实际原生取消 1/1，新增断线和慢图标回归也均实际运行。候选的 70 个 browser 文件与当时的 Agent 工作树逐字节一致。此次 Edge 通过不消除上面带诊断运行的失败；原始下载取回、完整 250 项矩阵和真实用户 Host 仍未验收。候选相较 `5a1880f` 只修改 browser 子树，未把本轮主动取消的重复 Core/安装检查算作通过。

为扩大 Edge 实际覆盖，[独立检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43700642292)的 Windows Edge 156.0.4314.58 前置 1/1 和主要原生场景 48/48 通过；同批 macOS Intel 前置通过，48 项中 45 项通过、3 项失败：等待遮挡解除后点击超时、页面关闭提示期间运行未正常收尾、等待后出现的定位器超时。前述 Mac Edge 聚焦 2/2 不能代替这些失败。Linux 的[第一次](https://github.com/bYiyLi/NexumAgent/actions/runs/43700893189)和[第二次](https://github.com/bYiyLi/NexumAgent/actions/runs/43701066587)尝试均在扩展上线前失败：执行机原装 Edge 的 SUID helper 权限不符合浏览器要求，第二次传入独立 helper 的环境变量仍被忽略。随后仅在测试机临时目录复制浏览器及 helper 并为副本准备所需权限，没有关闭浏览器沙箱；[Linux Edge 157.0.4341.46 复验](https://github.com/bYiyLi/NexumAgent/actions/runs/43701247021)的前置 1/1 和主要原生场景 48/48 均通过。这些检查使用各自的临时浏览器配置及合成页面，测试候选相较 `3e7391a` 仅增加工作流。Mac 的三个失败仍须诊断，不能据此宣布完整 Edge 验收通过。

[Mac 隔离聚焦复验](https://github.com/bYiyLi/NexumAgent/actions/runs/43702405069)再次执行上述三个场景：点击遮挡场景通过；另外两项仍失败。测试页记录显示，定位目标在创建定时器约 408ms 后已经出现在可见页面，但该次等待到 5 秒仍超时。关闭提示场景中，10ms 的等待调用在端到端记录中耗时约 10 秒，随后运行在达到截止时间后仍有未确认的控制收尾。上述数据来自合成页面及诊断代码，只描述所测运行，不把单次结果扩展到所有环境；根因及正式修复仍待确认。

继续在同一隔离条件下跟踪等待：一次[诊断尝试](https://github.com/bYiyLi/NexumAgent/actions/runs/43702879480)未能使测试插件上线，不能据此判断页面行为；[后续诊断](https://github.com/bYiyLi/NexumAgent/actions/runs/43703287511)中关闭提示场景通过，但定位器仍失败。插件的 50ms 定时器在整整 5 秒内没有自然触发，最终被超时取消；测试页的 400ms 定时器则实际触发，目标已经存在。该证据确定了这次失败的等待经过，不证明所有 Edge 延迟都有相同原因。

候选修复复用已有连接的心跳，由 Agent 的 Node 定时器在动作等待期间唤醒插件；插件继续按单调时钟确认等待期限，不缩短等待或重放动作，成功、取消、断连后停止额外唤醒。本机隔离组件检查 84/84 通过，另补充完成和取消后停止唤醒的回归 9/9；[Mac Edge 151 聚焦复验](https://github.com/bYiyLi/NexumAgent/actions/runs/43704160406)的原三个场景 3/3 通过、无跳过。该结果不能消除更早的视觉提示失败，也不能代替完整 Edge 和三平台复验。

相同浏览器实现的候选 `b9700be` 扩大到 Edge 全量场景：[macOS Intel / Windows](https://github.com/bYiyLi/NexumAgent/actions/runs/43704564956)和 [Linux](https://github.com/bYiyLi/NexumAgent/actions/runs/43704565022)各有前置 1/1 与主要 48/48 通过，均无跳过；此前失败的三个 Mac 场景及视觉场景均在该次通过。但对应 `739f735` 的[浏览器工作流](https://github.com/bYiyLi/NexumAgent/actions/runs/43704160366)虽然 Linux、Windows 全部通过，macOS Intel 的组件 181/181、Chrome 前置 1/1 和主要 48/48 均通过，Edge 聚焦两项中视觉提示仍有 1 项失败，因此 Mac 工作流整体失败，后续网站专项未执行。该次操作日志显示可视化反馈降级、一次鼠标操作历时约 12.5 秒，不能把另一次 Edge 全量通过当作该失败的解释。候选与当前工作树随后新增的视觉超时处理是不同源码。

针对视觉准备本身也依赖插件计时器的问题，当前将它的有界等待接入同一唤醒方式：达到原期限后只报告降级，不取消已经确认的业务结果、不重放输入；迟到的原生任务仍按实际收尾。受控计时器停滞回归同时覆盖视觉动作与结果标记，以及迟到准备不继续注入；相关连接、路由、视觉和服务组件共 99/99 通过。该处理针对超时收尾，暂不证明受影响页面的指针提示一定能够显示。[实际 Mac Edge 聚焦运行](https://github.com/bYiyLi/NexumAgent/actions/runs/43705453049)中指针已出现，但所需的图标未被观察到，因此仍失败；[加入诊断的单次运行](https://github.com/bYiyLi/NexumAgent/actions/runs/43705567539)通过，带有额外诊断，不能消除原失败或证明其原因。完整浏览器验证另记。

[后续合成页面跟踪](https://github.com/bYiyLi/NexumAgent/actions/runs/43705801716)再次发生指针存在而图标缺失：该次标签分组约耗时 174ms，随后才开始图标注入，而图标注入约 262ms 后才结束，已经超过同次视觉准备的 250ms 期限；该结果只说明这次调用的实际顺序与耗时。现让同一目标的分组/前台准备与图标注入并行，仍在实际业务动作前等待其结果，不重放输入或接管用户原有分组。受控回归在改动前因图标未提前开始而失败，改动后通过；完整视觉组件 15/15 通过，额外检查取消收尾不留下迟到图标或自建分组。实际浏览器复验另记。

此前、尚未包含并行准备的候选 `d17d588` 的[浏览器工作流](https://github.com/bYiyLi/NexumAgent/actions/runs/43705452962)在 Linux、Windows 和 macOS Intel 全部通过，包括 Mac Edge 的视觉与配置隔离两项；这不能证明后续代码也已通过。加入并行准备后的候选 `ec8901b` 在[Mac Edge 聚焦复验](https://github.com/bYiyLi/NexumAgent/actions/runs/43706226917)中仍未观察到指针，实际鼠标动作约 8.2 秒才结束，视觉场景失败；目前不能确定其与前一次图标缺失是否同因。该候选的整套浏览器工作流被主动取消，不能记为通过；当前仍在隔离环境核查原生调用和页面准备的实际耗时。

[进一步的隔离诊断](https://github.com/bYiyLi/NexumAgent/actions/runs/43706668659)再次未观察到首个后台操作的指针和图标。该次分组与图标准备已并行，图标注入请求发出约 537ms 后页面才开始执行；指针样式的浏览器调用约 430ms 才返回，超出原 250ms 视觉预算；真实鼠标指令随后在浏览器原生命令中等待约 5.7 秒才返回。后续前台操作的图标、指针及鼠标指令均完成。诊断只说明本次原生调用的实际耗时，不能推断其他机器或每次失败的原因，也不能通过扩大期限或重放鼠标冒充修复。当前源码的连接、路由、服务和视觉组件联合复验 100/100 通过，不能替代正常浏览器的视觉验收。

将原生准备中途的释放回归扩展到 `dispose` 与 `release` 后，候选 `f617893` 的[Mac Edge 聚焦检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43707221270)再次未观察到首个后台指针，鼠标动作约 7.1 秒结束，场景失败；页面随后观察到前台图标和指针。该候选的三平台整套浏览器检查结果如下。

同一候选的[三平台浏览器检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43707221376)中，Linux 和 macOS Intel 的 job 通过，Mac Edge 两项也通过；Windows 的 48 个主要原生场景为 47 通过、1 失败。失败场景在视觉业务动作前就未发现测试扩展的在线连接，隔离浏览器页面和扩展 worker 存在，诊断发起的测试 WebSocket 能握手；这些事实不足以确定原连接为何未上线，不能把它算作视觉动作失败或通过。测试夹具的超时诊断现补充已收集的有界连接事件和观察到的 peer 数。该结果属于修复上述连接竞态之前的源码。

对启动代码的独立检查发现两个可复现的问题：首次创建 WebSocket 同步抛错后没有进入已有退避重连；多个启动通知在初始化期间到达时，初始化完成后可并发创建多个连接。现分别让首次连接失败进入原重连流程，并在初始化完成后再次检查已有连接。两项受控回归均在修复前失败、修复后通过；身份日志缺失仍拒绝连接，另有回归保护。上述场景是受控故障，尚未证明 Windows 那次未上线由它们引起；实际浏览器复验另计。

继续检查发现，旧连接处于 closing 状态时若收到启动通知，原实现可以提前创建新连接，使旧连接关闭回调失去清理身份。现保留旧连接作为当前所有者，直到它的关闭回调开始清理；受控回归在修改前实际创建两个连接并失败，修改后确认在途动作收到取消、旧租约开始清理后才重连，迟到的旧关闭通知不会影响新连接，原动作只派发一次。补充回归让清理在新连接建立后才实际完成，确认关闭回执只在完成后发往新连接，并保留原连接代次。相关组件联合检查 106/106 通过。此问题也不能据此解释上述 Windows 未上线现场；含该修复的候选 `ad912a7` 跨平台实际浏览器检查另计。

增加迟到回执断言后的候选 `2d60ee3` 的[连接恢复专项检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43710201887)在 Linux、Windows 和 macOS Intel 各 6/6 通过、0 跳过，覆盖初始化竞争、身份拒绝、旧连接收尾、首次连接失败重试及样式恢复；它属于受控组件检查，不替代真实浏览器验收。

另发现保存的控制记录属于其他浏览器会话时，原实现虽然拒绝连接，却会先启动路由监听。现将该身份检查提前到路由启动之前；受控回归修改前失败、修改后通过，相关本机组件合计 107/107。此项后续修改不包含在上述候选或其浏览器结果中；包含该修改的候选 `762ba6e` 实际浏览器结果另计。

候选 `762ba6e` 的[完整 browser 工作流](https://github.com/bYiyLi/NexumAgent/actions/runs/43710471766)在 Linux、Windows、macOS Intel 三平台通过：主要原生 Chrome 场景各 48/48，Mac Edge 两个场景 2/2；Linux 原生取消、开启 WebMCP 及公开站点检查也执行通过。组件检查 Mac 为 191/191，Linux/Windows 各 190 通过及 1 个 macOS 专属保护按平台跳过。该候选的[独立 Mac Edge 聚焦检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43710471675)仍未观察到首个后台指针，鼠标动作约 6.37 秒后返回，场景失败；一次完整工作流通过不能抹去这一独立失败。该候选尚未包含下面的回执写入修复。

继续检查并发收尾：两个 lease 同时结束时，原实现并发写入各自的 session 快照；在受控夹具中让第一笔写入延迟，第二笔先完成，再放行第一笔，会使较旧快照覆盖较新快照。修复后顺序保存回执；新回归确认两份记录均被保存，模拟 worker 重启后在新连接发出两份回执，且保留各自原始代次。此处只证明受控的乱序存储场景，不声称已在真实 Chrome 观察到该乱序。相关连接、路由、服务和视觉组件联合检查 108/108 通过；安全候选 `e7b7f07af042a73e0d02a1f543175c3289bb7ebf` 的 70 份 browser 文件当时与主工作树逐字节一致。

该候选的[完整 browser 工作流](https://github.com/bYiyLi/NexumAgent/actions/runs/43711100321)在 Linux、Windows、macOS Intel 三平台通过：主要原生 Chrome 场景各 48/48，Mac Edge 两个场景 2/2；Linux 原生取消、WebMCP 及公开站点检查也执行通过。组件检查 Mac 为 192/192，Linux/Windows 各 191 通过及 1 个 macOS 专属保护按平台跳过，三平台均实际执行新增并发回执组件用例。这不覆盖原始下载正向取回，也不消除前述独立 Mac Edge 视觉失败。

另准备了两个真实浏览器任务并发结束的隔离专项。[首轮](https://github.com/bYiyLi/NexumAgent/actions/runs/43712149152)在三平台都未到预期等待点，脚本实际以 `script_execution_failed` 结束；原夹具没有保留具体异常，不能据此认定产品原因。静态核对发现该夹具只装 browser，没有向脚本绑定首轮所用的 `runtime`；修订版使用测试页面服务器的本地 HTTP 等待点并保留脚本异常，结果另计。

修订后的独立提交 `4ff4ccab26d44e7d29c802519bd21172f1b9767c` 在[专项运行](https://github.com/bYiyLi/NexumAgent/actions/runs/43712481785)的 Linux、Windows、macOS Intel 各 1/1 通过、0 跳过。每个平台均先让两个运行分别控制真实测试标签并同时到达本地等待点，再同时放行；两运行成功且无未确认清理，插件 session 中的关闭回执从 1 条增加到 3 条，实际受管控制为空。该专项验证真实浏览器的并发收尾，不声称自然复现了存储写入乱序；产品 browser 源码与 `e7b7f07` 相同。专项已按项目测试目录整理并加入 browser 工作流，后续工作流结果另计。

整理后的安全候选 `e3c968c669cc877759ceb6a8e1945e9ffb3c5ecc` 的 71 份 browser 文件及 browser 工作流与当前工作树逐字节一致；新测试主体与 `4ff4cca` 一致，只有所在目录和 helper 相对导入不同。[完整 browser 工作流](https://github.com/bYiyLi/NexumAgent/actions/runs/43712952521)的 Windows 和 macOS Intel job 通过，主要原生场景各 49/49，新增并发收尾及公开 YouTube 场景均执行通过，Mac Edge 为 2/2。Linux 主要原生 Chrome 场景 49/49 通过，包含新增并发收尾场景；原生取消、WebMCP 和公开 Docs 检查通过。之后真实 YouTube 页面返回 Google 访问验证页面，没有得到目标 videoId，因此 YouTube 用例失败、后续 Sheets/Slides 未运行，Linux job 及整轮工作流未通过；不绕过站点验证，也不将其算作成功或断言产品是失败原因。该候选的产品 browser 源码与此前三平台包括真实 YouTube 检查通过的 `e7b7f07` 相同。此次推送自动触发的重复 Core 与独立 Edge 工作流已取消，不作为通过证据。

继续检查长期打开的页面发现，旧视觉层把每个已释放租约永久放入页面内 Set。对原函数使用受控时钟，每秒结束一个不同租约，模拟 10000 次后仍保留 10000 个标记；这不是用户页面的实测数量。现按该身份已经观察到的最晚动作期限和 250ms 原生分派窗口保留关闭标记，之后在下一次页面操作时清理；旧 worker 的 Set 也先保留一个分派窗口再清理。受控回归覆盖仍有效的迟到动作拒绝、到期后的旧动作拒绝和旧 Set 过渡；模拟 10000 次后保留 1 个末次标记。连接、路由、服务和视觉组件联合检查 110/110 通过，真实浏览器及跨平台结果另计。此项修复针对资源累积，不宣称上述 Mac Edge 后台视觉提示偶发问题已解决。

进一步在隔离 Linux 真实 Chrome 中复现：旧源码的[原生对照](https://github.com/bYiyLi/NexumAgent/actions/runs/43715595729)对同一测试页面连续完成四次任务后，四个视觉关闭标记仍保留，故新增断言失败；四次指针均实际出现，租约控制已清空。修复候选 `d853685085a13a5d2fde9e68d2dced817c883278` 的[专项检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43715794487)在 Linux、Windows 和 macOS Intel 各通过 3 个组件用例及 1 个真实浏览器用例，四次任务后各保留 1 个未过期标记。该候选当时的 71 份 browser 文件、139 份运行时/契约及工作流支持文件和正式 browser 工作流与主工作树逐字节一致。

复核时又发现，连续两次释放同一身份可能用较短期限覆盖先前记录的较长期限。受控回归在 `d853685` 上实际令旧动作重新绘制并失败；现保留已有最长期限，回归修复后通过，连接、路由、服务和视觉组件联合检查 110/110。该问题发生在受控的较长动作期限场景，不声称已在真实浏览器自然发生。由于当前源码随后改变，`d853685` 的[完整浏览器工作流](https://github.com/bYiyLi/NexumAgent/actions/runs/43715794346)已主动取消，不记作通过；后续候选 `0324364` 的结果另计。

包含重复释放修复的候选 `03243642bb201f112eb246b4e72d8941d6d812c5`，其 211 份 browser、运行时、契约及正式工作流支持文件与当前工作树逐字节一致。[三平台专项检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43716122694)在 Linux、Windows 和 macOS Intel 各通过 3 个组件用例及 1 个真实 Chrome for Testing 用例，四次任务后各保留 1 个未过期标记。本机以 Node 24.22.1 和 pnpm 10.34.5 执行 `pnpm check`，1393 项中 1366 通过、27 个按平台跳过、0 失败/取消。[三平台 Core 复验](https://github.com/bYiyLi/NexumAgent/actions/runs/43716122723)的第二次尝试通过：Linux/macOS Intel 各 1366 通过、27 跳过，Windows 1361 通过、34 跳过，均无失败或取消；该 CI 分别执行同一类型检查、构建和测试，并增加测试事件记录及期限。第一次尝试主动取消，不作为通过证据。

同一候选的[完整浏览器工作流](https://github.com/bYiyLi/NexumAgent/actions/runs/43716122721)三平台通过：主要原生 Chrome for Testing 场景各 50/50，均实际包含视觉身份清理与并发关闭回执；组件检查 macOS Intel 194/194，Linux/Windows 各 193 通过、1 个 Mac 专属用例跳过。Linux 原生用户取消、三平台 WebMCP 和公开 Docs/YouTube/Sheets/Slides 场景、macOS Edge 双配置与视觉场景均通过。先前独立 Mac Edge 聚焦失败及下载文件身份缺口仍保留，不能由本轮通过推断已解决。

为覆盖本次视觉修改，后续安全候选 `599c49ed79dce0fc065b4a808111f309242b0afb` 仅在 `0324364` 上新增两份隔离 Edge 检查工作流；相关 211 份源码和测试文件再次与主工作树逐字节一致。[Linux Edge](https://github.com/bYiyLi/NexumAgent/actions/runs/43716816932)及 [Windows/macOS Intel Edge](https://github.com/bYiyLi/NexumAgent/actions/runs/43716816989)的真实浏览器前置检查各 1/1、主要场景各 49/49 通过，均包括实际视觉身份清理；分别使用 Edge 157.0.4341.46、156.0.4314.58 和 151.0.4129.101。macOS 本轮后台指针和视觉反馈用例通过，但先前独立失败的原因仍未闭合；该结果也不代表其他 Edge 版本、用户本机或完整逐成员矩阵已完成。

`ad912a7` 的 [Mac Edge 聚焦检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43709030470)仍未观察到首个后台指针，鼠标动作历时约 16.2 秒，该场景失败；不能将连接关闭竞态的修复解释为后台视觉问题已解决。三个平台的完整 browser 检查及 Windows 启动阶段隔离探查结果如下。

该候选的[完整 browser 工作流](https://github.com/bYiyLi/NexumAgent/actions/runs/43709030444)在 Linux、Windows、macOS Intel 三个平台通过：每个平台的主要原生 Chrome 场景各 48/48，Mac Edge 双配置和视觉场景 2/2；Linux 的原生取消、各平台开启 WebMCP 的注册调用及公开站点检查也完成。组件检查 Mac 为 190/190，Linux/Windows 各 189 通过、1 个 Mac 专属保护测试按平台跳过。当时该候选的 30 个 browser 生产文件与工作树逐字节一致；随后调整了上述会话身份校验顺序并增加对应测试，新源码验证另计。此轮通过不消除上述独立 Mac Edge 聚焦失败，也不等于原始下载正向取回或 250 项完整原生验收已完成。

[Windows 启动阶段隔离探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43709299923)使用包含诊断的独立测试提交 `ea53f5e`，顺序启动 16 个全新测试浏览器配置，16/16 均在线并完成页面读取，0 跳过。该诊断提交附加记录启动阶段，没有进入产品源码；本轮未复现此前的未上线故障，不能证明其原因或以此覆盖原失败。

包含上述连接及样式恢复修复的候选 `36ca023` 的[Mac Edge 聚焦检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43708252682)中，首个后台指针仍未观察到，鼠标操作约 7.8 秒结束，场景失败；页面随后出现前台图标和指针。连接、路由、服务及视觉组件在当时源码上共 105 项通过；该次 Mac 后台慢响应不能视为已修复。对应三平台 browser 检查的终态另记。

该候选的[三平台 browser 检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43708252803)中，Linux 与 macOS Intel job 通过，Mac Edge 两项也通过；Windows 的 48 个主要原生场景为 47 通过、1 失败。失败发生在组织操作业务代码之前：测试页面及扩展 worker 已存在，公开在线 peer 数为 0，Agent 没有收到连接诊断；诊断主动建立的测试 WebSocket 能完成握手。原因仍未知，不能把这次失败归因于任一组织操作或新修复，也不能用 Mac Edge 的通过覆盖单独的聚焦失败。

同一候选的[隔离 Mac Edge 带界面检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43708648587)也未观察到首个后台指针，鼠标操作约 6.6 秒结束，之后前台图标和指针出现；因此不能把后台慢响应简单归因于无界面模式。该测试仅使用 GitHub 执行机上的临时浏览器配置，没有操作用户电脑。

包含 `36ca023` 的隔离候选 `b14a963` 在 Linux、Node 24.22.1 和 pnpm 10.34.5 执行仓库要求的 [`pnpm check`](https://github.com/bYiyLi/NexumAgent/actions/runs/43708527915)，1393 项中 1366 通过、27 项按平台跳过，0 失败/取消；候选只另加执行工作流。后续 closing 连接修复位于可选 browser 包，不能把该 Core 检查当成其浏览器验收。

独立审阅另发现：一次原生指针样式注入明确失败后，旧的失败 Promise 会被继续复用，导致后续动作无法恢复。现仅在浏览器实际拒绝该注入时撤下对应缓存，供后续动作重新准备；迟到的旧文档失败不得移除新文档的缓存，也不重发原业务动作。前者的受控回归在修复前失败、修复后通过，后者另有竞态回归；当前连接、路由、服务和视觉组件合计 102/102 通过。此次诊断中的 Mac Edge 调用是缓慢返回而非上述注入拒绝，不能将其失败称为已修复，当前源码的跨平台浏览器检查另计。

按现有 SDK 清单复核定位器时，分别复现两个会影响后续页面操作的问题：没有匹配元素时 `last().count()` 错误返回 `INVALID_ARGUMENT`，导致依赖该定位器等待新元素也不能正确工作；`or()` 结果按左右条件的书写顺序拼接，而不是页面元素顺序，调用 `first()` / `last()` 可能取得错误目标。前者在远端 Node 24.22.1 中执行实际序列化页面函数复现，后者在远端 Node 24.15.0 同样复现；这些是受控 DOM 夹具证据，不冒充真实浏览器。联合结果的页面顺序也与 [Playwright 上游实现](https://github.com/microsoft/playwright/blob/main/packages/injected/src/injectedScript.ts)一致。

修复保留空定位器直到匹配元素出现；联合结果去重后按当前文档顺序排列，不改变跨目标和跨 frame 的既有身份检查。新增组件和原生场景分别覆盖空结果、后续出现、first/last、越界、反向联合、去重和真实清理。远端原生 Linux 的 Node 24.22.1 上，`mv3-router.test.mjs` 为 60/60 通过、0 跳过；62 个成员已关联到原生用例定义，链接不代表完整逐成员验收。

安全 CI 候选 `17e9a1eaf05c38d8f52c9d28d3f83b82233cd63b` 的 [browser 检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43677934946)在 Linux、Windows 和 macOS Intel 均通过。三份原始日志确认：实际 Chrome 前置各 1 项、随后各 44 项通过且无跳过，新增原生场景在三平台均执行；macOS 的 Edge 双配置与视觉清理另 2/2。macOS 组件 171/171，Linux 和 Windows 各 170 通过、1 项 macOS 专属检查跳过；WebMCP、公开 Docs、YouTube、Sheets 和 Slides 专项均通过。该候选的 Core 与安装检查也分别三平台通过。

后续候选 `5c468f2714f786864a1b24f3cc809a56c9a5e2e4` 只增加安装后服务进程树的测试；`packages/browser` 的 Git 子树在两候选均为 `8ea097686a47d1ca61538fdeba36e2eb7ff3f7f6`，因此浏览器证据属于 `17e9a1e` 的相同浏览器代码，不声称 `5c468f2` 另外运行了 browser CI。该证据仍不覆盖用户本机 Edge 弹窗原因或完整 250 项矩阵。

再次核对下载身份时，[Page.downloadProgress](https://chromedevtools.github.io/devtools-protocol/tot/Page/#event-downloadProgress) 有原始 GUID 但没有文件路径；[Browser.downloadProgress](https://chromedevtools.github.io/devtools-protocol/tot/Browser/#event-downloadProgress) 的路径是可选值，且 Browser 域不在[扩展 debugger 允许的域](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted-domains)中。现有公开接口仍不能据此将页面原始下载与本机文件可靠绑定；`download.path()` / `tab.saveDownload()` 的正向取回继续未完成。

进一步检查 Chromium 当前 [Page handler 源码](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/content/browser/devtools/protocol/page_handler.cc)发现，`Page.setDownloadBehavior` 虽然属于 Page 域，其实现会将操作交给当前 `BrowserContext` 的 browser handler；[协议定义](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-setDownloadBehavior)也未提供按 GUID 命名选项。因此不能把它当作只影响一个标签页、能够绑定原始下载身份的安全替代方案。本次只是源码核对，没有在用户浏览器调用或改变下载设置。

另核对 [Chromium 下载数据库源码](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/components/history/core/browser/download_database.cc)，其内部表包含 GUID 和路径字段，但这不是浏览器扩展的公开下载身份接口。独立测试只使用临时 profile 和合成下载；[首次探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43702754800)因测试脚本重复声明变量而在编译阶段失败，[修正后的 Linux Edge 探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43702936263)先确认下载完成，再以只读方式按原始 GUID 查询本测试浏览器自己的数据库，15 秒内没有取得对应记录，最后一次错误为数据库锁定。该结果不能代表其他浏览器或所有运行状态，也没有读取任何用户浏览器资料；目前不能依此实现下载取回。

### 控件禁用状态（2026-11-15）

检查 `locator.isEnabled()` 时，在远端隔离的 Node 页面函数夹具复现：禁用 `fieldset` 内的输入框自身 `disabled` 属性仍为 false，旧实现因此误报可用。修复后使用浏览器原生 `:disabled` 判断控件的实际禁用状态，并沿祖先读取 `aria-disabled`，尊重最近的显式 `false`；同一状态也用于动作前检查。行为参考 [Playwright 的 enabled 判定](https://playwright.dev/docs/actionability#enabled)及其 [ARIA 实现](https://raw.githubusercontent.com/microsoft/playwright/main/packages/injected/src/roleUtils.ts)，核对日期 2026-11-15。新增组件用例覆盖原生禁用、继承的 ARIA 禁用、显式覆盖及普通控件，远端 router 组件检查 61/61 通过。

安全候选 `1d1229b639fc03e61f72d8093c335d3f6eefdaee` 的 [browser](https://github.com/bYiyLi/NexumAgent/actions/runs/43681330421)、[Core](https://github.com/bYiyLi/NexumAgent/actions/runs/43681330424)和[安装](https://github.com/bYiyLi/NexumAgent/actions/runs/43681330491)均三平台通过。逐份 browser 原始日志确认新增场景在 Linux、Windows、macOS Intel 的真实 Chrome 均实际通过：禁用时动作不触发，解除禁用后才可操作，`fieldset` 首个 `legend` 内控件保持可用。三平台各执行前置 1 项和原生场景 45 项，均无失败、取消或跳过；macOS 的 Edge 隔离与清理另为 2/2。browser 组件为 macOS 172/172，Linux/Windows 各 171/172，1 项 macOS 专属保护按平台跳过。

`B116` 已关联该原生用例，该候选共 63 个成员关联了至少一个原生用例定义，不代表 250 项完整矩阵完成。候选浏览器子树为 `d86cfb2afa07cdcdb2e5d6db54704d644e5cf862`；主开发工作树仍未最终提交，原始下载正向取回和真实用户 Host 等缺口不受本轮通过影响。

### 文本定位与已有用例索引（2026-11-15）

远端页面函数夹具复现旧文本定位的四个偏差：带换行或多空格的文字和按钮 `value` 找不到，脚本正文被当成页面文字，按文字过滤也不归一化空格。修复后字符串匹配归一化空白，按钮/提交/重置输入按实际 `value` 匹配并排除脚本、样式和文档头内容；正则继续使用原始文本，范围定位和过滤沿同一文字提取规则。行为参考 [Playwright Locator 文档](https://playwright.dev/docs/api/class-locator#locator-get-by-text)与其 [文本匹配实现](https://raw.githubusercontent.com/microsoft/playwright/main/packages/injected/src/injectedScript.ts)，核对日期 2026-11-15。远端 router 组件检查 62/62 通过。

安全候选 `3970e0033bc757c693682ccdfa63ebb6784d5389` 的 [browser](https://github.com/bYiyLi/NexumAgent/actions/runs/43682724042)、[Core](https://github.com/bYiyLi/NexumAgent/actions/runs/43682723985)和[安装](https://github.com/bYiyLi/NexumAgent/actions/runs/43682724004)均三平台通过。逐份原始日志确认新增文本定位用例和既有框架、媒体、定位器用例在 Linux、Windows、macOS Intel 实际通过；各平台前置 1 项和原生浏览器场景 46 项均无失败、取消或跳过。

随后将四个已在上述三平台真实运行的既有用例关联到能力清单，增加 59 个此前没有关联的成员；当时共 125 个成员有至少一个用例入口，250 项 `nativeAcceptance` 仍全部为 `not_run`，不能把关联数量当成完整验收比例。引用文件、测试名和所有关联均已核对，唯一改动是 `implementation.json`，并已提交安全候选 `1984cd61b04ce6fe0c4ab9f7f5647ee14798028e`。该提交的 [browser](https://github.com/bYiyLi/NexumAgent/actions/runs/43683771770)、[Core](https://github.com/bYiyLi/NexumAgent/actions/runs/43683771762) 和[安装](https://github.com/bYiyLi/NexumAgent/actions/runs/43683771731)检查均在 Linux、Windows、macOS Intel 通过；其 CI 结果与 `3970e00` 分别记录。

继续逐一核对既有测试的源码、断言及 `1984cd6` 三平台原始日志，补录 20 个已执行场景和现有场景的关联，当时工作树有 242 个成员至少关联一个实际用例。关联只表示可追溯的局部证据，不表示权限、失效、取消或平台矩阵已全部通过；例如 `download.path` 和 `tab.saveDownload` 目前关联的只是无法确证身份时的拒绝场景。250 项完整原生验收状态仍均为 `not_run`，该轮只修改证据索引，没有新增浏览器测试或重新运行旧用例。

安全候选 `06ec7b858d1528f135dfbb684ff4102da8ce4025` 新增页面滚动、按键和等待的实际效果断言，并在开启 WebMCP 的场景中调用三个直接入口及失效注册。[browser 检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43688881044)的 Linux、Windows 各有 47 个原生场景及 1 个开启 WebMCP 的场景通过，新增断言实际执行；macOS 组件检查中，2 MiB 二进制回包在该测试的 500ms 操作期限内未完成，导致 172 通过、1 失败，原生场景没有执行。后续只调整该数据完整性测试的观察期限，仍保留独立超时和迟到结果检查。

随后 `a7e477e4897d9eb4b2c53f409c456c245b96a09d` 的 [browser](https://github.com/bYiyLi/NexumAgent/actions/runs/43689537818)、[Core](https://github.com/bYiyLi/NexumAgent/actions/runs/43689537806)和[安装](https://github.com/bYiyLi/NexumAgent/actions/runs/43689537797)检查均三平台通过。三份 browser 日志确认新增滚动/按键/等待实际效果与 WebMCP 的开启场景均在三平台执行：主要原生 Chrome 场景各 47/47，macOS Edge 聚焦场景 2/2；macOS 的二进制回包测试亦通过。Windows 的进程清理测试先观察实际 backend 和进程树关闭，再验证未确认状态及明确重试，亦通过；不能据此确定上一轮等待超时的原因。对照这些新用例，为 B050、B071、B087、X004、X041、X042、X043 增加局部证据关联，当时有 249 个成员关联至少一个场景，全部 250 项完整原生验收仍为 `not_run`。

### 下载身份的网络事件探查（2026-11-15）

在 GitHub Linux 执行机的隔离 Chrome for Testing 160 profile 中，以自有回环服务提供 24,576 字节、分块延迟的合成下载，并通过实际扩展的 `Network` 事件流观察。对照请求的 `Network.requestWillBeSent/responseReceived/dataReceived/loadingFinished` 均能看到；服务器确认下载请求只发生一次，页面能收到 `Page.downloadWillBegin/Progress`，但多次读取及最终未截断的事件列表中均没有该下载的 `Network.requestWillBeSent`，因此没有可传给 `Network.streamResourceContent` 的该下载 requestId。[探查运行](https://github.com/bYiyLi/NexumAgent/actions/runs/43685649377)使用独立测试提交 `1de9624d964178d9da7258c9f1b8ed6dd12d6578`，是诊断而非产品实现或完整验收。此结论只覆盖所测的同源链接下载，不排除其他下载形式或不同接入方式；原生下载 path/saveDownload 的可靠身份与正向取回仍未完成。

后续 [Fetch 响应拦截探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43685904550)在诊断脚本读取结果时因 `data` 不可用而失败，尚不能据此判断拦截是否可行；输出过大是待复核的可能原因。该失败未发生在用户电脑，也不算产品验收通过或功能缺陷结论。

将诊断结果改为只返回长度与内容比较后，[同环境后续探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43686069339)观察到目标 HTTP 响应可被 `Fetch` 暂停；`Fetch.getResponseBody` 返回的 24,576 字节与合成源完全一致，继续请求后浏览器报告下载完成，服务端只收到一次请求。先前失败的确切原因仍未保留到足够证据，不能仅凭本次通过断定其原因。该结果只证明单标签、单次、小型 HTTP 下载的可行性，尚未验证浏览器实际落盘字节、并发同 URL 的事件归属、其他下载类型、大文件预算、取消及多平台，因此不能作为 path/saveDownload 完成证据。[CDP Fetch 定义](https://chromedevtools.github.io/devtools-protocol/tot/Fetch/)规定 `getResponseBody` 一次返回完整正文，而取得流之后不能原样继续原请求；这些边界需要在实现前解决，未对用户浏览器启用拦截。

[后续隔离探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43686368285)核对了单次下载的浏览器实际落盘内容；另外让两个受控标签同时请求同一个 URL，服务分别返回不同内容，两边的暂停事件、响应字节、下载 GUID、目标标签及两个实际落盘文件均符合对应事实。该证据仅覆盖两个标签、受控的 HTTP 小文件，不能由此推断同一标签中的并发、拦截前已在途请求或其他下载形式可可靠关联；产品实现仍未接入该试验方案。

[同标签并发探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43686628286)向同一个 URL 发出两次实际请求，但观察期只捕获到一个暂停事件，后续观察没有收到下载开始事件或下载记录。该实验没有确认两条请求的完整终态及浏览器取消原因，不能据此推断所有同标签并发都会失败；它至少表明“只观察到一个暂停事件”不足以证明只有一次请求或据此认领下载身份。

另一个仅限隔离 profile 的[身份标记探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43686971155)已观察到修改后的合成文件名出现在 `Page.downloadWillBegin` 和下载记录；之后测试夹具因把 DevTools 异步通知当作请求响应而失败，未验证 `chrome.downloads` 的数字 ID、文件名还原或最终方案。该失败不作为用户浏览器问题或产品功能通过的证据。

修正测试夹具后，[后续隔离探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43687182015)对单个 24,576 字节 HTTP 下载验证了：响应中的唯一标记同时到达页面下载事件和 `chrome.downloads.onDeterminingFilename`；测试监听器据此记录数字下载 ID、恢复原文件名，再按该 ID 查到完成的真实文件并核对字节。测试监听器由隔离夹具动态安装，当时尚未验证实际 MV3 worker 重启、扩展被停用、其他扩展竞争、无 `Content-Disposition`、blob、并发/中断或大文件等情况。该轮发生时用户尚未确认文件名方案；之后用户同意保留带编号的下载文件名，当前实现和验收结果见下文“浏览器下载固定与资源读取”。

为避免改动文件名，又在[隔离探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43687843524)中尝试给请求 URL 的 fragment 加入标记；服务器只收到一次原始路径、文件名保持不变，但页面下载事件及 `chrome.downloads` 的 URL 都不包含该标记，因而这一做法不能在该场景中连接两个下载身份。测试仅覆盖所测单个 HTTP 下载，不把它推广为所有可能的接入方式均不可行。

原生协议中 `Browser.downloadProgress` 的完成事件可携带同一 GUID 的 `filePath`，但该字段本身为可选，文件存在仍须核实；[Chromium 协议](https://chromium.googlesource.com/chromium/src/+/refs/tags/140.0.7339.27/third_party/blink/public/devtools_protocol/browser_protocol.pdl)与 [Chrome 扩展调试 API](https://developer.chrome.com/docs/extensions/reference/api/debugger)表明，普通扩展的调试入口不开放 `Browser` 域。现用的 `Page.downloadProgress` 不含路径，[Chromium 页面处理器](https://github.com/chromium/chromium/blob/main/content/browser/devtools/protocol/page_handler.cc)也只发送 GUID、字节数和状态。不能把另一个受限接口的可选字段当作当前扩展已能读取的事实，也不为获取它改变用户浏览器下载行为。

[Chrome 官方直连能力](https://developer.chrome.com/docs/devtools/agents/use-cases/auto-connect)要求用户在 Chrome 144 及以上主动启用远程调试，并在连接时确认；该连接可访问整个浏览器配置的数据，不等同现有扩展的单标签调用。另据 [Browser 协议](https://chromedevtools.github.io/devtools-protocol/tot/Browser/#method-setDownloadBehavior)与 [Chromium 实现](https://chromium.googlesource.com/chromium/src/+/8b96632ef93385dbf3039bb44b9447240102dbd9/content/browser/devtools/protocol/browser_handler.cc)，下载事件默认关闭，启用需要调用设置浏览器上下文下载行为的接口，返回路径仍可能不存在。该方式尚未实现或验证，也没有修改用户浏览器设置，不能作为当前插件解决下载身份的证据。

[Blob 下载探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43689337286)使用独立提交 `31bee208f5f297d424915e5afac2bec78185b8fd`，在 Linux 隔离浏览器中连续下载两个同名、不同内容的合成 Blob；页面事件中两条 Blob URL 与 GUID 各不相同，浏览器均报告完成，随后从仍存活的原页面按 Blob URL 读取到各自字节，与浏览器保存的两个合成文件内容集合一致。撤销一个 URL 后，该 URL 无法再读取。该探查通过页面主世界执行 `fetch`，未证明其不受网页篡改；它也没有将 GUID 与浏览器实际路径配对，未覆盖页面导航、URL 提前撤销、其他 frame、大文件或跨平台，不能代替原生文件身份或完整下载验收。当前没有把该方式接入产品，也没有修改用户文件。

[后续隔离世界探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43689654075)在同类合成下载页面故意替换页面 `fetch`，使主世界读取到伪造的 `[90,90,90]`；根据原生下载事件的 frame 身份创建的隔离世界在同一场景读取到真实 `[31,32,33]`，与实际保存的三字节文件一致。该结果只覆盖一个仍存活的顶层页面及其极小 Blob，不构成对恶意页面、生命周期、文件路径关联或跨平台的完整安全证明，也没有接入产品。

### Linux 原生调试取消（2026-11-15）

为补验 Linux 的原生调试取消，[独立 CI 探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43690085620)使用自己的显示服务、临时 Chrome profile 和测试页面；页面与原等待器达到就绪，但自动观察没有识别并点击取消控件，等待器随后按期限超时，测试失败。截图可见浏览器有折叠的额外提示，尚不能由此认定原生取消功能失败；该轮没有在用户电脑执行，也没有取得 Linux 原生取消通过证据。

[后续探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43690764951)增加真实等待器就绪标记，识别并点击了折叠提示的数量标记，但仍未识别到调试取消按钮；到观察期限后测试夹具退出，截图仍显示独立浏览器的命令行提示。该轮没有执行取消动作，也不作为产品行为的失败或通过证据。

[再次探查](https://github.com/bYiyLi/NexumAgent/actions/runs/43691001559)在同一隔离条件下关闭了夹具的命令行提示，截图显示了真实调试提示与蓝色 Cancel 按钮；文字识别将按钮识别为其他字符，自动脚本仍未点击，故该轮没有原生取消行为的通过或失败证据。

[隔离 UI 复验](https://github.com/bYiyLi/NexumAgent/actions/runs/43691224705)在 Linux 实际点击了测试浏览器的原生 Cancel 控件：同一运行的下载等待和后续页面写入均返回 `USER_TAKEOVER`，新的运行读到取消前的页面值，1/1 通过。该测试使用临时 profile、自有页面和合成运行，161 份相关运行时、契约及 browser 生产源码与当前工作树逐项一致；测试源码与现有手工测试仅增加就绪文件通知及格式调整。当前已将该局部证据关联到 X055，250 个成员均有至少一个场景链接，但下载正向读取等完整行为及跨平台矩阵仍未完成，所有成员的 `nativeAcceptance` 保持 `not_run`。

可复用 Linux UI 检查已加入 browser 工作流，并对非隔离的 GitHub Linux 执行环境直接拒绝启动。安全候选 `d2d8bda11fdf286cf568a5f6533c6bc3ed18f795` 的[集成 browser 检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43691685560)三平台通过；逐份日志确认三平台主要原生 Chrome 场景各 47/47、WebMCP 正向场景均通过，Linux 新增原生 Cancel 场景 1/1、macOS Edge 聚焦场景 2/2。新 UI 场景仅在 Linux 自动运行，不能据此宣称 Windows 原生取消已验收；本机保护在缺少 CI 环境和使用普通 Chrome 路径的两种条件下均实际拒绝。该候选只涉及测试、工作流及证据索引，与此前 `a7e477e` 的生产源码一致；由推送自动触发的重复 Core 和安装检查被主动取消，Core/安装证据仍分别属于 `a7e477e`，没有把取消的检查算成通过。

### 浏览器下载固定与资源读取（2026-11-15）

按用户确认的方案，浏览器在该次受控下载的文件名中保留唯一编号，并建议放入默认下载目录的 `Nexum` 子目录，不更改全局下载位置。明确等待的 HTTP 附件通过原响应文件名关联下载事件和浏览器记录；受控点击触发的 HTTP、Blob、data 下载链接在点击期间临时设置编号，随后恢复网页链接属性。只有身份、实际完成状态及路径授权均满足时，Agent 才固定文件；脚本通过 `output.file` 登记 Agent 的标准 MCP Resource，再按 Resource 读取。原浏览器文件保留，无法确认身份时明确拒绝。

[三平台专项](https://github.com/bYiyLi/NexumAgent/actions/runs/43726987057)使用独立候选 `e7ba3652a2fe6578eb8c3b25677aa788509d03d5` 和各平台隔离 Chrome profile，Linux、Windows、macOS Intel 分别执行 7 个真实浏览器场景，均通过。覆盖 HTTP 附件与无附件响应头链接、直接 Blob/data、同一次点击中同步创建并触发的 Blob 链接、其他标签的同 URL 不同内容下载、等待前已开始的下载，以及 `path`、`saveDownload` 和资源读取的实际字节。另有下载身份、重复编号和取消清理的组件检查；相关 161 份运行时、契约与浏览器产品源码与当时工作树逐字节一致。

资源读取证据来自实际 Agent 结果编码与资源读取实现，尚未覆盖真实用户 Host 到 Cloud 的完整下载链路。部分异步生成、未连接页面、跨 frame 的下载暂不能确保关联；MV3 重启、其他扩展竞争和全部成员的完整平台矩阵也不能由该专项推断。早先将 Blob URL 再次读取的[独立尝试](https://github.com/bYiyLi/NexumAgent/actions/runs/43724658424)未能确证原始下载身份，相关方案未进入当前实现。此前本机 Edge 弹窗原因仍未知；本次验证未操作用户的浏览器、钥匙串或下载目录。

后续 review 发现浏览器已提供的文件大小没有传入 Agent 固定文件检查。现在使用 `DownloadItem.fileSize` 的解压后字节数，存在已知大小时与实际文件核对，不把传输字节数误作文件大小；`-1` 表示未知，按实际文件处理。模拟浏览器事件经真实扩展和运行时取回文件的回归确认大小不一致返回 `FILE_SIZE_MISMATCH`，原文件不变；另验证未知和非法大小的处理。最新产品源码的浏览器全量跨平台检查单独记录，不沿用前一个候选的结果。

大小校验修正前的候选 `b5bada74f3ee990487ffbb36c642ee9247469716` 的[完整浏览器检查](https://github.com/bYiyLi/NexumAgent/actions/runs/43727338279)三平台通过：主要原生 Chrome 场景各 55/55，Linux 原生取消 1/1，macOS Edge 2/2。该结果只对应该候选，不覆盖之后的文件大小检查。

大小校验修正后的候选 `7068935e6c3a17109f82e27e0d7b4571a7b39fbc` 的[首次完整复验](https://github.com/bYiyLi/NexumAgent/actions/runs/43728230849/attempts/1)中，三个系统的主要原生场景均为 55/55，Windows 和 macOS 工作流通过，macOS Edge 为 2/2。Linux 的组件检查通过 200 项、按平台跳过 1 项，原生取消通过；公开视频测试页面被重定向到 `google.com/sorry/index`，未进入视频，测试失败，该 job 后续站点场景未执行，首次运行总体失败。[第二次运行](https://github.com/bYiyLi/NexumAgent/actions/runs/43728230849/attempts/2)仅重跑 Linux，55 个主要原生场景、原生取消和包括 YouTube 在内的公开站点检查均通过，工作流总体通过；Windows/macOS 使用第一次同一候选的通过结果。候选与工作树的 198 份相关源码、测试及脚本逐字节一致，未比较开发记录和部分说明文件。

### 浏览器下载列表与资源交付（2026-11-15）

用户确认直接提供当前浏览器配置的正常下载列表，不按目录筛选。`selected.downloads.list()` 返回浏览器记录及其 `filename` 路径；列表并不声称当前运行触发了该下载。AI 可选择完成的文件并调用 `output.file`，内容读取与资源登记仍执行现有授权和预算检查。

候选 `a3ee46f7481e2b92a30fd57f66a2f76c9f65b49f` 的[隔离专项](https://github.com/bYiyLi/NexumAgent/actions/runs/43732482878)在 Linux、Windows 和 macOS Intel 均通过 3 项组件检查及 1 项真实 Chrome 场景。场景在一次运行中触发延迟下载，在下一次运行从浏览器历史取得原始路径，使用实际 Agent 结果编码和资源读取验证完整字节；组件检查确认跨目录记录不因文件读取授权被筛除，而实际 `output.file` 读取拒绝未授权路径。该测试没有使用用户浏览器，也没有经过真实用户 Host。此前的[首次专项](https://github.com/bYiyLi/NexumAgent/actions/runs/43732195077)因测试脚本重复声明变量在编译阶段失败；已修正测试脚本，不能把失败算作浏览器功能的通过或失败证据。

随后检查正式 Agent 时发现其默认已知权限未包含浏览器扩展所声明的 `connection`、`path`、`resource` 和 `url`，会阻止扩展启用。已将这四类登记为通用扩展权限，保留当前调用者的实际路径授权；应用级回归在修复前以 `invalid_extension_permissions` 失败，修复后能加载扩展并拒绝未授权路径。本机 macOS/arm64 的 Agent `pnpm check` 复验共 1394 项，1367 项通过、27 项按平台跳过。首次全量有一项独立 MCP stdio 夹具未及时启动，该项单独复验和后续全量复验通过；不能据此判断首次原因。尚未将浏览器下载链路经过真实用户 Host 的交付记为通过。

### 页面综合语义观察（2026-11-25，本地候选）

本机使用隔离 Chrome for Testing（独立临时 Profile、自有 HTTP 夹具）执行 `test/native-semantic-observation.acceptance.mjs`，1/1 通过。真实原生 DOM/AX 节点关联、动态 input/select/checkbox、重复表格行内 Locator、同源及跨源 Frame、开放/闭合 Shadow DOM 边界、隐藏和敏感值均有断言；具名 `browser/observe.js` 通过真实隔离 Core Run 执行默认文本及文本与 JPEG 的组合交付，并从实际 encoder 回读原生图片。首次复验发现折叠 details 被误纳入，按实际 open/summary 语义修正后重新通过。Browser 全量组件/Worker 292/292 通过，生成 API 索引、typecheck/build 通过。已接入 browser CI 的主要原生场景命令；本次不涉及真实用户浏览器，尚未执行其它 OS/Edge 或外部 Host 全链路，X103/X104 完整矩阵状态保持 not_run。

### 平台取消图片像素配额（2026-11-25，本地候选）

新增 `native-capabilities.acceptance.mjs` 的 `native full-page JPEG above 40 megapixels survives original Core image delivery`，使用独立 Chrome for Testing Profile、8000×6000 自有页面、DPR 1，直接返回原始全页 JPEG。通过实际 Core 编码、历史 render 及 JPEG 头部尺寸读取，确认 8000×6000（4800 万像素）、308,564 字节，历史图块完全相同，原生控制清理确认，1/1 通过。初次夹具 h1 默认外边距使实际高 6021；下一次原尺寸及历史结果已通过但测试仍读旧 cleanup 字段；修正夹具及改查实际 MV3 受管控制清单后复验通过。此用例随现有原生场景命令进入三平台 CI，本次仅本机 Chrome 实测。

### Locator 开放 Shadow DOM 与原生输入增强（2026-11-25，本地候选）

统一普通 DOM 和开放根的查询、角色/名称/标签匹配、Slot 分配、组合筛选与去重顺序；CSS 在各实际根内执行，跨根使用宿主链式查询，Frame 保持显式进入。复用同一原生查询和命中规则，校验内外层遮挡、真实 Frame owner/坐标、实际焦点及固定节点身份；焦点丢失不再发送后续键盘输入，check/uncheck/setChecked 不重新选中替代节点。开放根在综合语义观察中不再标记无法定位，闭合根及其内部嵌套开放根不被主动导出。现有公开方法签名保持不变。

macOS 隔离 Chrome for Testing：`node --experimental-vm-modules --test --test-concurrency=1 test/native-shadow-locator.acceptance.mjs test/native-semantic-observation.acceptance.mjs`（设置实际原生浏览器路径）最终 5/5 通过。新增四项真实浏览器用例验证各定位方式、根内 CSS/IDREF、嵌套开放根、Slot、歧义拒绝、可信点击与双击、文本和表单操作、内外遮挡、动态查询与旧引用失效、焦点丢失、实际元素信息/截图、Shadow 内的同源及跨源 Frame 与其中开放根的点击输入、重复 Frame owner 拒绝，以及顶层 Shadow 内直接上传/真实文件选择器/原始媒体文件字节。综合语义观察原生用例继续通过；校验实际 MV3 受管控制清理。首次两项测试对持续禁用/遮挡的预期错误码不符：外层调用期限可以先返回 TIMEOUT，保持既有合同，检查未发送点击，并以组件回归验证底层 pending reason。模拟回执夹具补足真实 DOM 的 ownerDocument。

Browser `pnpm check` typecheck/build/全量组件与 Worker 294/294 通过（无失败或跳过）；保留既有帧定时器 TimeoutNegativeWarning，未改变独立定时器合同。新增原生专项接入现有三平台 CI 命令，本次未运行 Windows/Linux/Edge 或真实外部 Host；跨源 Frame 中的上传/下载组合未作本机专项验证，不宣称完整跨平台矩阵验收。未提交、推送、发布或部署。

### Shadow DOM 查询专项 Review（2026-11-25，本地候选）

真实 Chrome 新增反例先失败后通过：限定组件范围内的 Slot 分配节点原先无法由 role/text/testId/CSS/has/fixed ref 查到；失活 fallback、未分配 light child 仍被 label/placeholder 命中；块状文本、引用节点显式 aria-label、自引用 IDREF 与恢复 visibility 的后代名称不符原生 AX。另在真实同源 Frame 中将输入节点 adopt 到新文档，旧引用原先仍可写入（实际值为 `must not write`）。修复后 Slot 分配、转发、重分配、去重和根内真实 CSS 关系得到一致 scope；失活分支不引入外部投影；名称按根内 IDREF 与可见内容处理，不宣称完整 ARIA 算法；固定引用验证原文档归属、直接文件上传复用同一解析器，真实反例返回 STALE_REF 且新文档输入值保持空。每次命令重新查询，命令内复用查询/曝光/名称/正则缓存；label 查询不计算无标签候选的名称，单一固定引用不枚举全页。

最终隔离 Chrome 专项 `native-shadow-locator.acceptance.mjs` + `native-semantic-observation.acceptance.mjs` 8/8 通过；额外普通 DOM 与嵌套/跨源 Frame 的 Locator/组合查询、键盘/表单、固定引用动态变化原生回归 4/4 通过。12,000 个挂载节点、49 层开放根的合成页面中六次实际 SDK 查询合计 412 ms（单次本机观察，非普遍性能承诺），动态替换后旧 CSS 为 0、新 testId 指向替换节点；组件检查 5,000 无标签候选不读取名称且固定引用不扫描文档。Browser pnpm check 295/295 通过；Agent Core pnpm check 676 项、648 通过、28 条件跳过、0 失败/取消。此前 npm pack/Shell/Work 回归失败本轮未复现；不据此认定其原始原因。设计与 Skill、验收条目同步；Diff 检查通过。仍保留独立帧定时器 TimeoutNegativeWarning，未执行其它平台/Edge、完整 ARIA 覆盖或外部 Host 验收，未提交、推送、发布、部署。

### Browser 超时、等待与取消（2026-11-25，本地候选）

以 `--trace-warnings` 实测复现 Frame 渲染探测耗尽预算后 router.poll 仍按负数创建定时器（TimeoutNegativeWarning -176.022 ms）。统一插件单调截止计算，接收/校验附件、排队、原生探测及子等待均消耗原预算，探测后重新核对期限；事件迟到不能令已过期 waiter 成功。独立 arm 的有效期和 get 的单次观察期限分别保留，取消读取不撤销其他所有者的等待。Node 发送层独立停止已超时 action 的字节流及结果观察，未派发不补发 cancel；共享队列及租约仍按实际收尾确认。持久化附着意图期间过期则撤销未派发意图，已发起附着而取消则保留 UNKNOWN_RESULT 并等待实际释放。新增 7 项反例回归；公开接口、默认期限、既有授权边界不变。

最终冻结源码后重新构建，Browser pnpm check（含 typecheck/build）302/302 通过，0 失败/取消/跳过，无 TimeoutNegativeWarning。Core pnpm check 678 项、650 通过、28 条件跳过、0 失败/取消；Core 验证后最后收尾仅改 MV3 源码与其专项测试，最终 Browser gate 已覆盖。macOS 隔离 Chrome for Testing 六项原生验收 6/6：真实等待/滚动/键盘、跨站嵌套 Frame 缩放输入、HTTP 重定向三种加载阶段、持续遮挡超时与取消后无迟到输入、文件/下载身份与 waiter 取消、并发 Run 的真实关闭回执（1→3，实际受管控制清单为空）。首轮最后一项读取旧 synthetic Run cleanup 字段，改查真实 MV3 受管清单及持久回执；复验期间修改源码导致旧构建字节不一致被拒绝，最终冻结后重建复验。最后附着 guard 的错误优先级回归已修复，Router 单独 100/100 通过并纳入最终全量检查。未执行 Windows/Linux/Edge、外部 Host 或部署验收；已派发网页效果仍可能未知，不承诺硬抢占或自动回滚。未提交、推送、发布、部署。

### 截图取消收尾与阶段诊断（2026-11-27，本地候选）

正式 Yi Mac 1.1.0 的 Run `run_b3e46af534897c6a92d2602673078f14` 在截图方法期限后仍占用 Browser RunScope 约 9 分钟，日志先后记录 TIMEOUT、Worker 未结算和 run_cleanup_unconfirmed。以发布源码（主仓 `2bc6d4a3a08261ae50591cd5d7bbd1d13f1fa57e`、Agent `4360274e572a80d430f70dd7cff00e3950eafad4`）现有 Router 夹具注入原生 capture Promise 不返回，取消后无 detach 且租约无法关闭；原生返回后才能关闭（诊断 Run `run_54cdab599a3a3483591199b9829a73b3`）。不由此推定真实 Chrome 超时的具体子阶段或黑屏触发条件。

布局查询与截图捕获复用 nativeWithStop；放弃已取消只读结果等待，不提前伪造 Debugger 或 lease 关闭，不改变流式 IO/实际原生写入的收尾合同。新增回归覆盖原生读取悬挂、实际 detach 门控、新 Run 与迟到旧结果隔离。私有事件记录固定阶段和累计耗时；只对原在途 action 校验身份、顺序及耗时后投影 Run 日志，重复、错身份、倒序和迟到事件丢弃。Browser 解码完成不等于真实图像正确或 Host 已接收。新增隔离原生页面像素测试，覆盖原尺寸、缩放和区域截图及合法纯黑区域，不在生产运行中判黑色即失败或自动重试。

本机最终 Browser `pnpm check`（含 typecheck/build）320/320 通过，0 失败/取消/跳过（Run `run_f0c8394c7ab8746363342af1279fe1e4`）；真实独立 Extension Worker 与 Core 夹具已验证截图阶段日志关联。Core `pnpm check` 694 项、666 通过、28 条件跳过、0 失败/取消（Run `run_a6325df9df0dde8d5f3a231b71513a7c`）；其后 Review 只收紧 Browser 自有事件校验并补 Worker 断言，最终 Browser 门禁已覆盖。原生 Chrome 专项启动因正式 Agent 的环境变量策略拒绝 `NEXUM_BROWSER_NATIVE_BINARY`（environment_variable_forbidden），未启动隔离浏览器，新增像素用例尚未实机执行；不绕过权限策略。未提交、推送、发布、部署或重启正式环境；偶发黑屏原因及新版真实浏览器/外部 Host 验收仍未确认。


### Phase 55 统一观察与逐页双通道交互（2026-12-02，本地候选）

本轮起点为主仓 e5936298、Agent 40b03c2 加未提交 Browser 工作区。记录时并行 Mobile 提交已令 HEAD 分别推进到 45e007a8 与 e6a8739，本轮 Browser 修改未由本任务提交。早先一轮门禁子脚本曾使用 Node v24.22.3 / pnpm 11.25.0；随后以任务专用 pnpm 入口固定绝对 Node v24.22.1、pnpm 10.34.5，子脚本沿用相同入口，最终两项完整门禁重验均无 engine 警告。macOS arm64 使用隔离 Chrome for Testing 159.0.8154.6 与专用 Profile，Headful 环境由 NEXUM_BROWSER_NATIVE_HEADFUL=1 指定，NEXUM_BROWSER_NATIVE_BINARY 指向该隔离测试可执行文件。

最终固定 Node v24.22.1 / pnpm 10.34.5 的 Browser `pnpm --dir packages/browser check` 包括 typecheck/build/test，358/358 通过、0 失败/取消/跳过。Agent `pnpm check` 700 项，672 通过、28 条 Windows 条件跳过、0 失败/取消。P0-1 `pnpm --dir packages/browser test:native` 1/1 通过，真实 Semantic Observation 与 Ref 操作在同一 Run 内完成主文档、单层跨源及嵌套 Frame 点击和页面状态回读；独立验证跨 Run、导航与控制代次变化后的 STALE_REF，核对真实 bounds、敏感值脱敏以及 X103/X104 的标准文本与 ImageContent。

`node --experimental-vm-modules --test test/native-interaction-v2.acceptance.mjs` 的一轮冻结 Headful 候选为 6/7 通过。逐页位置测试覆盖不同标签、Run 收尾、同文档导航、真实 Service Worker stop/start 后恢复和新文档重置。键盘测试覆盖普通 input、textarea、contenteditable、开放 Shadow DOM、嵌套跨源 Frame 与视口外控件共 6 类控件、8 个目标位置，包含无显式目标的 Frame 内键入，额外原生鼠标事件为 0。后台点击/双击共观察到 3 次可信 click，Drag 观察到 11 次可信移动，原选中标签保持一致；取消后后续 click 数为 0。失焦窗口在可信输入前后均回读 focused=false、state=normal，页面回读一次点击。最新源码对键盘和失焦窗口再定向复验 2/2 通过，Headless 键盘对照 1/1 通过。

最小化场景在输入前准备阶段失败，请求 state=minimized 后 API 和原生 Browser bounds 回读均为 normal；AX 最小化按钮、Command-M、菜单及后续独立原生 UI 尝试仍未建立真实最小化状态。该项保留失败和未验收记录。锁屏未执行。源码未调用 OS 鼠标控制 API，本轮未独立采样系统鼠标位置。

同版本、同页面、同距离的延迟对照每种状态各 8 次，原生事件由测试页实际记录。

| 候选与状态 | 可信点击结果 | P50 / P95 | 每次原生移动 | 超时 |
| --- | --- | --- | --- | --- |
| 基线选中标签（runner foreground） | 8/8 成功 | 843 / 931 ms | 完整轨迹 | 0 |
| 最终选中标签（runner foreground） | 8/8 成功 | 719 / 764 ms | 完整轨迹 | 0 |
| 基线后台 | 0/8，INPUT_UNCONFIRMED | 10688 / 10707 ms | 2 | 0 |
| 最终后台 | 8/8 成功 | 213 / 234 ms | 1 | 0 |

基线后台耗时包含输入未确认后的观察。中间单纯减少移动的候选将约 10.7 秒降至约 5.5 秒，页面仍未收到完整可信按下/释放/点击；在目标上启用当前操作限定的 Emulation.setFocusEmulationEnabled 后才验证完整序列。原生 tab.active 保持 false，页面 document.visibilityState 可因 Chromium 模拟变为 visible。已实现模拟前原生状态记录、正常与异常停用、持久清理和恢复，组件覆盖停用失败保留意图及实际 detach 后 unconfirmedControls 收尾；网页 unknown 不自动重放。

截图由实际结果编码返回 14,499 字节标准 JPEG，系统解码画面与独立原生 PNG 对照正常。工具 JPEG 展示出现的绿色条纹已定位为展示路径问题，本轮未据此修改产品截图编码。

OpenClaw 固定候选包含 115 个源码文件，manifest SHA-256 为 c7661a5cad74c764f83497b6e2abb74c1f909c3bc39c940bd280597e8dfce726。Browser 版本 0.0.1-phase55.20261202150212，tarball SHA-256 为 b5881dda302a48ba2010f5a175a2c3fd8aa26b6a756f3a0af0cf50d36bbf529c，插件 assetRevision 为 dc5b9a65c2d18ef37c68158363bfae92f0d1ea15accd7e8d355516488fe4594a。Dev 安装及启用均获用户批准并实际成功。启用申请 maint_req_64650fa30f5251ef42e1b42d20d613864241e69cbece8073 于 2026-12-02 15:25:31（UTC+8）获批，回读 enabled=true、activeVersion=0.0.1-phase55.20261202150212、restartRequired=false，本轮未重启 Agent。随后 discovery Run run_dbebb3b3de300209aa44cb9dea5d51d0 为 succeeded，隔离 Chrome for Testing 浏览器 e6610077-2ad9-4a63-bc26-aafe80635a1e 的插件握手与候选 assetRevision 匹配，发现单个隔离测试标签。

Dev 动作 Run run_fcf0ef92ef31d4141dc500255b471cc1 为 succeeded，cleanup closed=1、unconfirmed=[]。同一 Run 内 semanticSnapshot 的 coverage=complete，使用本次 Confirm test Ref 调用 tab.click，再通过 tab.waitFor 取得文本 Confirmed 1、matched=true。First 的 fill 结果为 Dev first，Second 的 pressSequentially 结果为 Dev second。实际蓝色指针在 First 为 (255,202.718994)，输入框为 x=69、y=181.21875、width=372、height=43；Second 为 (255,284.718994)，输入框为 x=69、y=263.21875、width=372、height=43，均位于各自控件矩形内。键盘阶段增量 31 个事件，由既有 fill 的 1 个合成 input 与逐字符输入的 30 个可信键盘/input/keyup 等事件组成，额外鼠标事件为 0，页面点击计数为 1。先前两次测试分别因主文档 playwright.locator 接收 Ref 对象、tab.click 接收 expect 参数而在客户端返回 INVALID_ARGUMENT，未产生 click operation；修正测试调用后通过，产品源码未因这些脚本错误变更。

取消 Run run_736a543aef168c1c80e4d5f5f25dfda8 状态为 cancelled，tab.waitFor 被取消，后续 click 未派发，cleanup closed=1、unconfirmed=[]。随后只读 Run run_348fcb95c2b1692a71ae01e34f8a82d1 为 succeeded，页面点击计数仍为 1，隔离 Chrome for Testing 窗口 focused=false。

真实 Chrome [专用 ChatGPT 对话](https://chatgpt.com/c/6b0fbf2c-3f98-83e8-9c27-2d428ea1daf5) 首轮 run_23e5ff6e465a87c5cf8c86a230dd675b 在同 Run 内完成 Ref 点击和 Confirmed 2 回读，但 Host 脚本递归匹配文字误选 label Ref，fill 返回 INVALID_TARGET。只读 run_9f1cb2c2fb3781de1f11748aa5f5199f 和 run_70c1027443ef301352f6621a7524d620 确认输入未改变、计数为 2；未盲目重放。明确的新一轮 run_52793737c105cfd6a99412ad9ec0a7a4 按 tag=input、role=textbox、唯一 id 选取当前 Run Ref，在同一个 Run 完成语义观察、单次按钮 Ref 点击（2→3）、tab.waitFor Confirmed 3、两个控件 fill、Second 的 pressSequentially(" done")、最终 writeObservation 文本与原生 JPEG。First=ChatGPT first、Second=ChatGPT second done；指针 transform 为 (255,202.719) 与 (255,284.719)，两次填值和逐字键入后的三次 pointerInside 均为 true。逐字键入阶段新增 15 个可信 keydown/input/keyup，额外鼠标事件为 0；8 项断言全部通过。JPEG 为 23,761 字节，SHA-256 ceb3df5bbede8f37e91f318b0a9b59c96e78dd24de3ae5e11fc9df12b9bd0c43；delivery.inlineComplete 与 representationComplete 均为 true、requiresResourceRead=false，cleanup closed=1、unconfirmed=[]。实际 Chrome UI 已核对最终结果。原始 JPEG 的 PNG 查看副本显示两个值、Confirmed 3 和 Second 框内蓝色指针，未改变产品截图编码。

补充后台持键 Run run_69b0b0f4446042d379460150212afd62：确认可编辑焦点后 keyboardDown Shift，页面记录可信 keydown target=first；Run 自动收尾后，run_2dfe39973b56f517bbda4905232e4ae0 回读可信 keyup target=first，文档保持 hidden。临时附加标签通过 run_3313d07e62bde411143b6aab8a61d023 关闭。最终只读 run_3bf93a2c9592dd172742505d04b80512 确认 clicks=3、两个值正确、窗口 focused=false、state=normal，cleanup closed=1、unconfirmed=[]。

本轮 Agent Context 已关闭且 agentConfirmed=true；临时 CfT、测试页服务、loopback Registry 已按进程身份核对后停止，独占创建的 development .npmrc 已移除。获批候选仍安装并启用，package/lock/node_modules 未手改，Agent 未重启。候选缓存 133 文件 SRI 全部匹配；未发布版本的 lock 仍含原 loopback tarball URL，若安装树与缓存同时丢失，重建需恢复保存的制品服务或按维护流程升级/移除。固定 manifest 与当前 115 文件逐项对比，仅 observation/interaction 两个 Skill 引用存在验收后说明澄清；产品源码、SDK、插件资产及测试未变。文案最终按实际 SDK 类型、示例语法、生成索引和链接复验 9/9 通过。

P0-1 完成本轮本地验证，P0-A 至 P0-D 已实现且上述自动化与原生范围通过；P0-E 因最小化、锁屏及系统鼠标独立采样缺口仍为部分完成，Dev 与真实 ChatGPT 固定闭环通过，Phase 55 保持 in_progress。本轮未执行 Git 提交、推送、公开发布或生产变更。

### Phase 55 新增能力的 macOS Chrome 285 项候选（2026-12-02）

当前活动清单为 285 个公开成员、183 条受管原生路由；本轮新增活动成员为 X105–X138、X142–X143 共 36 项。X139–X141 的 CPU Profile 门面和 start/stop 已从尚未发布的活动接口中撤出，保留原 ID 与 NO-GO 记录，不重排后续成员。Chrome debugger 的[允许协议域](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted-domains)包含 Performance、未包含 Profiler，早期 Chrome 159 扩展调用 `Profiler.enable` 实际返回 `-32601`。当前候选保留 Timing/Metrics；不登记待实现的 CPU Profile 入口。此前 288 成员/185 路由候选的原始运行、失败与报告继续按原身份保留，不改写为当前候选结果。

本次以固定候选在 macOS arm64、Node v24.22.1、隔离 Headful Chrome for Testing 159.0.8154.6 中执行 `phase55` 组，11/11 真实原生案例通过。36 项新增成员均有对应通过案例中的实际 SDK 属性/方法记录，结果为 `passed_in_run`；没有新增成员缺失调用或失败案例。具体范围如下。

| 实际原生范围 | 案例数 | 结果 |
| --- | --- | --- |
| Network 请求详情、脱敏和 HAR 字节/hash，Fetch fulfill/abort/unroute，与下载 waiter 共存、取消及导航清理 | 4 | 通过 |
| local/session Storage 与 Cookie 元数据；当前标签 Console/Error、Trace 字节/hash和资源交付 | 2 | 通过 |
| 实际截图像素 Diff 与文档/视口身份；原生 MP4 文件字节/hash、Chrome 解码及清理 | 2 | 通过 |
| Timing/Metrics 真实页面测量；随包 axe 审计、同 Run Ref、主文档与嵌套 Frame 写入及脱敏 | 2 | 通过 |
| 原控件写入结果与业务 expect、未知效果和无重复输入 | 1 | 通过 |

该组证据身份如下；同候选 Browser 完整门禁记录为 496/496。

| 证据 | 值 |
| --- | --- |
| 固定源码 SHA-256 | `edb3f97f3df7d015dc369cecd401771bd744a5a16606f674351001c09680786a` |
| SDK client SHA-256 | `d764a5893b925feb1739e0d0adbecea4906b46bec33b56073680c2e8d8e96630` |
| 插件 assetRevision | `2b592d3d1690871826dd2030fa6ef99fe3833626917bc9cfd66ace32a5d5638b` |
| 原生报告 | `/tmp/nexum-phase55-chrome285-mac-features/run-7xZBYN/report.json` |
| 报告 SHA-256 | `245602b96cf2735c0c5d44ab37cfb1a9a62e93517a520f5d9ad3b6c55aceb777` |

报告中的其余 249 个成员为该新增能力分组未运行的基线成员，不代表未实现或本轮整体失败；同候选 `core`、外部站点和原生交互分组分别记录。`publicMembers.nativeAcceptance` 仍表示完整逐项矩阵，因此此处本机结果不将其批量改为通过。Linux、Windows、真实 Host 与最小化/锁屏/系统指针的完整验收不由本段 macOS 新增能力结果替代；整 Phase 55 仍为 in_progress。未因本次记录执行提交、推送、公开发布或生产变更。

### Phase 55 前序证据的可用性与当前权限（2026-12-03 补录）

下列 2026-12-02 的路径、SHA 和结果保留其历史含义。2026-12-03 已核对本机 `/tmp/nexum-phase55*` 与 `/tmp/nexum-native-dispatch*` 副本不可回读，不能把这些路径当作当前可下载原件，也不将当时的 SHA 写成今日重算。OpenClaw 上留存原件的恢复索引与平台保留 Run 另见 [Phase 55 §7.4](../../../docs/development/55-browser-control-v2/README.md#74-2026-12-03-前序状态补录)。

Dev 的 194241 候选实际已获批准安装并经用户另行授权安全重启；当前只读回查为 installed/active、enabled。今天 Desktop 权限回执的 Accessibility 为 granted，原 X055 准备中的 denied 是历史状态；当前授权不证明 Cancel 按钮可见、真实点击已执行或 Clipboard 权限/文档焦点已满足。X055、Clipboard 及派发采样分别按实际未闭合结果保留，不因状态补录改判通过。

### Phase 55 c5e57 产品候选的 macOS 分组证据（2026-12-02）

以下各 Run 的产品身份相同：SDK client SHA-256 为 `d764a5893b925feb1739e0d0adbecea4906b46bec33b56073680c2e8d8e96630`，插件 assetRevision 为 `c5e57cde7daa0215f2d39e5c43aa41e4702bc1c3e8b9aebcccfcea27d5d4b10e`；环境为 macOS arm64、Node v24.22.1、隔离 Headful Chrome for Testing 159.0.8154.6。测试与工具在各次运行间有明确修订，保留各自 source SHA、过滤条件与原始报告；不将后续不同 assetRevision 的产品结果并入此候选。

| 分组 | 实际结果 | 原始报告 | 报告 SHA-256 |
| --- | --- | --- | --- |
| observation | 2/2 案例通过，X103/X104 有真实调用 | `/tmp/nexum-phase55-c5e57-mac-observation/run-CjupRa/report.json` | `656932d10c8d819c52a05ab8607ef4572b5ff0818e6d168c7e1f1187820dc6d3` |
| phase55 | 11/11 案例通过，36 项新增成员有真实调用 | `/tmp/nexum-phase55-c5e57-mac-phase55/run-5gVWrD/report.json` | `fabb41bae7f8c9b2c4dda84165a89206e866c5f2810d4a20b683cfabf3736a35` |
| core | 72/72 案例通过，241 项成员有真实调用 | `/tmp/nexum-phase55-c5e57-mac-core/run-xg6wpX/report.json` | `1248f9ebc962d98543491d776b0c92bece5f90b8468aebe119f733997976e27b` |
| system | 原报告1/1 passed保留；硬件坐标／HID采样保留，OS前台稳定子结论已撤回 | `/tmp/nexum-phase55-c5e57-mac-system/run-YeHUmy/report.json` | `6bf1d80b6c37452306adc019100149206bb7570a51543586e3d940d98c6d5b0e` |
| external | 4/4 真实公共页面案例通过，5 项导出成员有真实调用 | `/tmp/nexum-phase55-native-public-evidence-KEuqNo/external/run-LYKUyi/report.json` | `3f15c480c3279bc1dddfe4d6042d6099ee93c6e86419386f3a0b44885fbdd64f` |
| WebMCP v2 | 6/7 案例通过，导航生命周期仍失败 | `/tmp/nexum-phase55-native-public-evidence-KEuqNo/webmcp-v2/run-l4MPTp/report.json` | `cbf2feae8169fa6ac45dc097d825caedcb87a95de370108670d7f9db32927eef` |

observation/phase55 的 source SHA 为 `8cac9649e47f0122bcbe1b1ae15654bb8715cade99a112cd3c97367c9ecb3bf4`，core/system 为 `c01ab562e240ffb08a55556c45aa1d420c395170e58e61f7a6cdbb2cda04e86f`，external 为 `16607881c95c39f23efb6f950db01f1fae3897369301182be8173d22ec1e906e`，WebMCP v2 为 `bcce240500940d8a0dafbf8c318119ba018f17e45048d20c2f1cf64eff0ca5dd`。

system案例在真实CUA移动、可信点击与键入期间采样14次，系统指针前后均为 `(1144,381)`、变化样本0、HID读数不变，这些硬件事实保留。旧观察器记录相同前台PID，但其长驻NSWorkspace缓存缺陷已证实，不证明实际OS前台不变；焦点子结论改为inconclusive_staleFocus，待修复观察器下重新执行whole-system，原report passed／SHA不改。早先run-zAZ7uc的Swift SDK路径准备失败保留，当时只补SDK与私有module cache并编译／stdin smoke；未安装工具链、改变全局SDK或执行锁屏。

external 使用显式 JSON 中固定的匿名公共 Google Docs、Sheets、Slides 和 YouTube 来源，校验实际 Office/PDF/文本字节及独立预期内容；JSON 不注入 `NEXUM_*`。WebMCP v2 明确启用了测试特性开关，主注册案例中 X042 实际成功调用 3 次、X086 成功 2 次，并拒绝旧注册 2 次 `STALE_REGISTRATION`。正常 Run 结束等待已接受调用 drain 的修正案例已通过；`native WebMCP in-flight navigation ends the original invocation and rejects its old binding` 仍因原调用未结束而失败。该组 6/7 和此前 5/7 失败均保留，不用成员调用通过掩盖生命周期失败，也不由特性开关结果推定普通 Chrome 已普遍开放 WebMCP。

明确选择上述六份 Run 后，单一 macOS 产品身份桶记录为 284 项 `passed_in_run`、1 项 `not_run`、0 项 `member_not_observed`，仍有上述 WebMCP 导航失败案例。汇总文件 `/tmp/nexum-phase55-c5e57-selected-mac-with-external-coverage.json` 的 SHA-256 为 `369635aa687f99f59925023746c8cff40ce7730d2bccfa712bd8f110811b1669`；此前仅五份 Run 的 279 项汇总和所有原始报告均保留。此计数不是整组或 Phase 通过，完整矩阵状态未批量改写。

唯一未运行成员 X055 是真实 Chrome debugger Cancel UI。当时 development Desktop 的只读状态/权限 Run `run_50a17df18326e1cce7bd731b9333b3bb` 实际返回 Accessibility=`denied`、Screen Recording=`granted`、Automation=`unknown`；两条 `desktop.command` 成功，cleanup `unconfirmed=[]`。该次 headless AXPress 因权限前提未建立而阻塞，该次未启动 Cancel 专用 Chrome、未点击 Cancel、未请求权限或打开引导，也未使用 CDP detach 冒充真实用户取消。后续须在同一受管 Desktop Session 中从专用测试窗口实际定位唯一 Cancel AXButton，执行一次 headless AXPress，并核对原 waiter 与后续旧写入均为 `USER_TAKEOVER`、原值不变、系统指针/前台应用和清理。无法观察或按压时继续记录实际限制，不升级为物理输入。

最小化仍缺少真实 minimized 前提；锁屏和 Windows 本轮依用户安排暂缓。Linux 及后续产品修复的结果按各自平台与版本另外记录，不跨身份合计通过。未提交、推送、公开发布或修改生产服务。

### Phase 55 c5e57 产品候选的 Linux 有界结果（2026-12-02）

Linux x64 使用 Node v24.22.1、Chrome for Testing 160.0.8160.0，以 `headful=true` 运行于 Xvfb `:155`。这里的 Headful 指真实 Chrome 窗口由虚拟 framebuffer 承载，不证明真实物理显示器上的鼠标、前台应用、最小化或锁屏行为。SDK client、插件 assetRevision 与上段 c5e57 产品身份一致；两组 source SHA 均为 `8cac9649e47f0122bcbe1b1ae15654bb8715cade99a112cd3c97367c9ecb3bf4`。

| 分组 | 实际结果 | 已回传原报告副本 | 报告 SHA-256 |
| --- | --- | --- | --- |
| observation | 2/2 案例通过，X103/X104 有真实调用 | `/tmp/nexum-phase55-linux-native-c5e57-results/evidence/observation/run-anv2gQ/report.json` | `b4710bc396575968ec27cedcabfb46abc641a0198cdf15d66c0c37d7ccb0a483` |
| phase55 | 11/11 案例通过，36 项新增成员有真实调用 | `/tmp/nexum-phase55-linux-native-c5e57-results/evidence/phase55/run-UNImba/report.json` | `b56a5c5210ca0daa70173ba6b98e14da02434f7c8dbe8852b2a8f50895f11dd7` |

原执行目录为 `/data/apps/NexumDev/.phase55-native-linux-0yceesmm/native-c5e57-_ci_fu1x/evidence/` 下的相同组名与 Run 子目录。两份实际报告共 13 个通过案例、13 个匹配的插件/浏览器身份，无失败或跳过，并已确认测试 Chrome 清理；它们不与 macOS 的成员通过数相加。记录时 Linux 同产品的 core/外部站点验证仍由独占测试流程推进，已出现的下载等待相关失败保留，不作自动重放或完整平台通过声明。Windows 暂缓及真实桌面场景的缺口继续保留。

后续同 c5e57 产品的 Linux core 已结束：71/72 通过、0 跳过，唯一失败为 `native download started before a new wait keeps its original filename`，其文件字节读取为 undefined、未满足原断言。记录时未自动重跑或归因产品。报告副本 `/tmp/nexum-phase55-linux-core-c5e57-tools-v2-results/run-VeuVJh/report.json` 的 SHA-256 为 `9f44577c4d2330c4054aa56da2da61b6f806af87380bbb3d2c25d25d3d78ffa4`，测试工具 source SHA 为 `c1c9ffece0cdffb411981189a5c8637b83f27fbf6146a6a225705300f5351678`；产品 client/asset 未变。该组 241 项成员有实际调用，2 项 WebMCP invoke 未调用，42 项不属于本分组；这些成员状态不隐藏单个失败案例。限定键盘诊断实际保留 51 个事件，原失败断言未放宽，测试 Chrome 已清理为 0。

2026-12-03 从 OpenClaw 留存原件重新取得的安全摘要为 `/Users/yi/.codex/tmp/nexum-phase55-20261203/evidence/remote-network/old-native-summary.json`，18455 字节，SHA-256 `0cea6d5e6d8b64f7ef073a30e9b06c4b317b598b362324d9c42b87506bd936ca`。它确认 c5 Linux 的 observation 2/2、phase55 11/11、Core 71/72；外站最终为 0/4、四项 TIMEOUT，原报告 SHA 为 `263a7ca1b39684c784cc63d2643cef52d3f10e34ecc0cc5b53de0b3abc3ab998`。原 X055 Cancel 为 0/1、未证明 USER_TAKEOVER，报告 SHA 为 `26067e5f4812ba225997196835eb85644619a2f1d2f593457da1b9bb2683938c`。本次只读恢复没有运行 Chrome，也没有改判原失败。

prior-download 独立诊断的最终文件读取 50 次未匹配、lastError=ENOENT；原生下载记录为 34/34 字节、exists=true、state=in_progress，最终命名和字节交付仍 unknown。诊断 Run 自身 succeeded、cleanup closed1/unconfirmed0 只说明其受管任务收尾；两份历史 receipt 的 ownedChrome=0、两个 display 进程保留也不是当前清理证明。807 proxy 只恢复准备和 availability 等文件元数据，未取得 completed report，不作为外站或新连接通过证据。各远端相对路径、真实受测身份及完整 SHA 索引见 [Phase 55 §7.4](../../../docs/development/55-browser-control-v2/README.md#74-2026-12-03-前序状态补录)。

### asset807 的历史结果补录（2026-12-03）

WebMCP 修复候选的 assetRevision 为 `8073701b7cce15cfbae2e1e5d850937dafbb01f6d354f2526648c7d62de863db`，SDK client 仍为 `d764a5893b925feb1739e0d0adbecea4906b46bec33b56073680c2e8d8e96630`，原活动成员 285 项、MV3 路由 183 条。按 2026-12-02 留存结果，macOS 观察 2/2、新 API 11/11、WebMCP 7/7、外站 4/4 通过，Core 为 71/72；这些结果不与 c5 合计，也不覆盖 2026-12-03 的 Remote 新代码。本机原报告当前缺失，不称本次重新执行或重算摘要。

Core 唯一 Clipboard 案例保留最初的 `PERMISSION_DENIED`。原夹具 finally 的恢复错误曾遮住首错；后续 guard 在备份读取失败时停止，诊断记录 `backupRead=false/writeAttempted=false/restore=false`、零写调用，没有把该保护修正当作 Clipboard 原生通过。实际 MAIN 文档 `hasFocus=false`、visibility 为 visible、secure context 为 true，read permission 为 prompt、write 为 granted；它不证明系统 AX 授权或 ISOLATED world 的其他状态能满足 MAIN 的实际剪贴板权限。焦点实验准备与组件结果不作为已执行的真实输入证据。

该资产 WebMCP 导航案例保存的 SourceHTTP 顺序为 started → navigation → document-ready，旧请求 completed=0，原调用以 `UNKNOWN_RESULT`／effect=unknown 结束，旧绑定为 `STALE_REGISTRATION`。此通过限定 Chrome 159 Headful 与实际开启的 WebMCP 实验 flag，不追补较早导航失败。安装、重启及页面闭环的区别和可回读平台 Run 见 [Phase 55 §7.4](../../../docs/development/55-browser-control-v2/README.md#74-2026-12-03-前序状态补录)。

### 原生派发 API 的测试采样口径（2026-12-02，待实际采样）

原 `pointerLatency.nativeMoves` 是页面实际收到的可信 `mousemove` 数量；现有 `browser.interaction.nativeEvents` 是 `router.send` 的发送入口计数，取消可能发生在后续真实 API 调用前，清理直发的按键/按钮释放也不完全经过该入口。两者保留各自原始含义，均不追补为精确的原生派发次数。

新增测试专用 sampler 只在独占隔离 Chrome 的 exact extension Worker 内存中临时观察 `chrome.debugger.sendCommand`，不改产品文件、assetRevision、SDK 或公开 API。它按实际原方法调用分别统计全部 CDP method 及 `Input.*` 类型的 `calls/fulfilled/rejected/pending/syncThrow`；保留原始 `this`、参数和返回的同一个 Promise，不保存输入文字、按键值或完整参数。这些数字证明 API 被调用及其 Promise 回执，不直接证明 Chrome 已完成执行或网页业务效果。callback-style 没有可观察 Promise 的结果仍为 pending，不伪造确认。

延迟夹具继续在同一 Run、相同两个目标和距离下执行前台/后台各 8 次原点击，保留每次 12000ms 与整段 330000ms 预算。HTTP/Inspector 计数标记放在点击计时区间之外；原生方法总数包含的固定标记 `Runtime.evaluate` 另列为 `probe`，真实 Input 分类不包含它。每次点击按 exact tab 的窗口分别保存计数，Run 收尾另设 cleanup 窗口，以观察绕过路由入口的直接释放；原始 elapsed、可信事件和业务结果继续独立核对。

采样有界为 64 个 method、64 个输入类型组合、32 个 scope 和 200000 次调用。Worker 改变、无法安装/恢复或溢出时保留 blocked/unknown，不猜缺失计数或重放动作。`finally` 恢复原方法；无法确认恢复时仅关闭夹具拥有的测试 Chrome 并记录实际关闭事实。组件与独立 realm 验证不替代真实 Inspector 可包裹性验证。旧 843/931ms 与后台 0/8 的历史基线没有此 sampler，保持原记录；只有核对到原始冻结源码、身份并按同口径实际重测后，才可增加派发 API 次数的前后对照，不按代码或页面事件回填。

首轮从固定 807 产品文件复制独立测试目录后，实际运行在夹具初始化阶段超时：30 秒内 185 次只读 `browsers.list` 均成功，但没有发现受管 peer，未进入 sampler 安装或任何点击。该记录仅证明初始化前提未建立，不能据此判断 Chrome 输入、API 可包裹性或派发数量。原报告 `/tmp/nexum-phase55-native-dispatch-807-evidence/run-ueSGZN/report.json` 的 SHA-256 为 `09a4b67916309dd33ea06e629a837bc336ed104f7e346fb9c7426a9101abfb37`；新计数与 P50/P95 均未产出。夹具正常清理后核对测试 Chrome 进程为 0，未自动重跑。纯组件与脚本检查为 33/33 通过，单独记录为测试工具验证，不并入此前产品门禁或原生通过数。

### Phase 55 Remote IP／动态端口固定候选（2026-12-03）

新连接合同继续使用同一 Browser 包，WS／IP 为主路径、WSS 可选，使用独立 Remote 动态池与 greeting-before-token。该次统一门禁的后续 Browser 检查为 681/681、0 失败／取消／跳过；Agent 为 719 项中 691 通过、28 平台条件跳过、0 失败／取消。首轮 Browser 680 项中 678 通过、两条 Skill 示例失败的原日志保留；两行最小修正后定向 Skill 9/9 通过，再取得上述全量结果。组件门禁不代替本节的原生结果，后续 686 门禁与真实专项另列下节。

固定源码快照为 `/Users/yi/.codex/tmp/nexum-phase55-20261203/fixed-source-20261203-phase55`，734 文件、总字节 10905970；归档实际 2761460 字节，SHA-256 `7f27d4bb6cab35863a4757fdab12f74bea33765679a920572d3df336b3ba3e1f`，manifest SHA-256 `cada6a74ee57bd988a49061940b4c95df1ee194d22f255dd5e1fbcf65e3ecc4f`。SDK client 为 `0bea0533e2724f3c94f499877e51c9bbc4d0d3056b92195f51092229d7930c0a`，development assetRevision 为 `09b0fb2fe1ec9643cb2955e06d2bb81a6765e5ff3d2a76ffed3504c10f503856`。build 后只读核到七个 BrowserRemote 类型已进入生成的 API 引用，未手改生成文件。统一日志 SHA 及各环境状态见 [Phase 55 §7.6](../../../docs/development/55-browser-control-v2/README.md#76-remote-固定候选与统一门禁2026-12-03)。

该身份的 macOS Headful Remote 首组 `run-AQ15eS` 为 0/1、failed：受管测试脚本返回 `script_syntax_error`（line1），没有完成真实 Remote 页面闭环。报告中的七个 Remote 成员为 `scenario_failed`、其余 285 为 `not_run`，不批量写成通过，也不把夹具语法错误直接当作产品根因。原报告 `/Users/yi/.codex/tmp/nexum-phase55-20261203/evidence/remote-native/mac-headful-09b0fb2f/run-AQ15eS/report.json` 的 SHA-256 为 `a50f4932848a2116e27b60dd39ef9dd1f810da54083de79613df6c591eca9906`；后续工具修订与复跑另记。

同一 archive／manifest 当时已收到 OpenClaw 的隔离 stage，该次只确认上传和准备，尚无该快照远端 build／native 通过记录。Test Mac development 为 active194241，新 Remote 候选未安装；当时 BitBrowser 专用 A/B 尚未打开或加载候选。后续实际运行和收尾另列下节，没有把旧 150212／807 的 Dev 或 Host 证据升级为当前身份。

新增窄场景均为 syntax／fixture 检查完成、原生 `not_run`，不新增公开成员：

| 文件 | 精确场景 | 执行边界 |
| --- | --- | --- |
| `native-interaction-v2.acceptance.mjs` | `native V2 AX text actions follow their controls while a global shortcut preserves the pointer` | 普通 AX 文字动作及全局快捷键的指针关系；尚未取得本候选原生结果 |
| `native-keyboard-paste.acceptance.mjs` | `native V2 AX paste follows explicit and confirmed editable targets in an isolated Xvfb clipboard` | 先独立确认 owned Linux Xvfb DISPLAY 后才显式执行；不进入 Mac 通用组，不读取／备份／恢复用户剪贴板 |

原有 X055、最小化、派发次数及性能、Clipboard、下载和真实 Host／BitBrowser 验收缺口继续保留，锁屏／Windows 仍按用户决定暂缓。整体 nativeBrowserAcceptance 与 Phase 55 保持 in_progress。

### asset09 Mac Remote 正式专项与 BitBrowser 平台问题（2026-12-03）

后续 `unified-gate/browser-final.log` 记录 686/686、0 失败／取消／跳过，SHA-256 `3fce2b79e579ea3092303b13a9209168dc01890adbfd17d0698bc9f5d7b05b5d`。Agent 结果仍为 719 项中 691 通过、28 平台条件跳过。上述组件结果属于其受测代码，不覆盖尚未完成的 BitBrowser 键盘平台修复。

正式 Mac Remote 场 `run-J7f1k9` 为 1/1 通过，X144–X150 七项均 `passed_in_run`、memberNotObserved=[]，其余 285 项在该专项未运行。产品身份为 development assetRevision `09b0fb2fe1ec9643cb2955e06d2bb81a6765e5ff3d2a76ffed3504c10f503856`、client SHA `0bea0533e2724f3c94f499877e51c9bbc4d0d3056b92195f51092229d7930c0a`，实际环境 macOS arm64／Node24.22.1／Headful Chrome159.0.8154.6。原报告 SHA-256 为 `613addb548b7b9564ae0afbb526889278116c81dd225153567fa33a5c5f0396d`；摘要 `/Users/yi/.codex/tmp/nexum-phase55-20261203/evidence/remote-native/mac-remote-final-summary.json` 为 `bb22a6d39822b8012e6e5de281c2a6c5a474064d374ef0f997dad74cbb6b63c2`。

该通过使用 native-delta5 执行清单 `63f83b1b71420760dcea7ee25c0b696733de72c3eee47f02422e621a3fc3f43a`，主测试 SHA `d1da7dff6efda82737f4aac7517f6c6242cb0ef3031e0c220918b59e5054c169`。前四次 fixture failure 分别为重复变量、Browser.id／browserId、fill synthetic 事件 trusted 误断言，以及查询参数／Worker 重发现身份选择，均保留原 Run，不改判产品失败或删除。后续通过不代表原归档的测试工具字节未改。

正式场覆盖可信 Options 配置、两个独立 Profile、同 Run Ref／输入／expect、逐页静态指针、范围内重发现、listener／Worker 重启、撤销及关闭。键盘观察窗口两控件分别 8/12 次可信 input、24 次可信 keydown、零额外鼠标事件，指针均位于控件矩形内。断连动作保留 `UNKNOWN_RESULT`／`effect:unknown`／`dispatched:true`，副作用一次、无重放；原 Run cleanup closed1／unconfirmed=[]，最终该场 owned PIDs 和临时根为空。该结果限隔离 Chrome＋Core conformance harness，不是完整 Agent 重启、已安装 Dev MCP、ChatGPT 或 BitBrowser 联合验收。

直接预览原 JPEG 曾出现绿色条带，独立 ImageIO 原字节解码和诊断 PNG 的视觉核对正常；原 JPEG SHA 为 `1a332e33508df14d1e9d932732acc0fd65c276e58593c2a54e17f843b8ece25d`，确定性转码 PNG 为 `36169dd719017a34764dc64ef6fca6c0780621abf9ee016b7b824820108a21bb`。没有更改原图、重截或编辑，现有证据不表明产品 JPEG 编码缺陷。

BitBrowser A/B 后续确实经官方 MCP 打开、加载同 asset09，并分别以真实环境 ID 接入 `phase55-bitbrowser-private-fixture`；真实 IP 起点 10.168.155.123:29130／count3，实际连接 29131。A 页有语义 Ref、可信 Save 点击和 effects=1、fill 回读及实际输入回执，但完整输入值多出旧内容：网页 navigator.platform=Win32／UAData=Windows，可信 runtimePlatform.os=mac，ControlOrMeta 按错误平台解释。联合验收未通过，当前产品修复及新候选复验继续进行，旧 Save 和其他已发生副作用未重放。只读诊断 SHA 为 `f345cb051a4b0bc3fe88483e5c92a3ce74c4ce52e2bd386dfec06622b85683fb`，连接清单为 `eb28984be828421f486ab01533d57f03d28028d61812897e3841d07314854dcc`。

A/B 官方 close 成功后，再经官方回读 `run_10656e411607d8bd8e08f0f446029f04` 确认 opened／pids／ports 均空，原 PID 不在、调试端口拒绝连接，未用 closeAll，也未打开或修改原账号环境。`bitbrowser/profiles-final-cleanup.json` 的 SHA 为 `e87f6a68c1822e5780dc199013c46763fe310e1afe2add49c8621a13facf362c`；旧私有 fixture 后续已确认撤销A/B与stop，服务级结果见下方新候选记录。

约240秒／2236样本的硬件坐标及HID原值保留；frontmostPid173（loginwindow）只是旧长驻NSWorkspace观察器的缓存输出，不证明实际前台稳定，全局焦点结论撤回为inconclusive_staleFocus。原摘要SHA `ebe950014ec60b591b6dffe39246481ee462218493d8ebe801d3fec9d7da09d5`保留历史，不能当焦点或正式锁屏通过。独立官方open时ASN变化不受该缓存问题影响，用户暂缓安排保留。

同asset09的Clipboard／focus实验仍为INCONCLUSIVE：baseline已读成功、MAIN hasFocus=true，PERMISSION_DENIED未复现，runner exit1；无Emu启用、零写入、无Clipboard值回传。6个样本的硬件坐标／HID、同document／页面focus、cleanup closed1／unconfirmed=[]及owned为空保留；混合mouseAndFrontmostStable改为null，OS前台稳定改为inconclusive_staleFocus。更正summary SHA为 `4a67cf199876b91d9e1c8dc04cf299c8cf469343fdacad8dd16e06573ec3f215`，raw `f651a145f485a20c45eaa0094400fd98f0324dac456d965ec96c8a60f9ac4d9f`不变，不作为Emu修复或完整Clipboard通过。

Linux 首场仅在 startup probe 返回 `run_deadline_exceeded`，只观察到 browsers.list、未到 Remote 动作；actual BrowserVersion／assetRevision 均未取得，不能用目标二进制版本或 expected asset 充当已握手身份。原因未知，该次 owned 进程、Xvfb socket／lock 和授权清理已确认。摘要 `remote-network/linux-remote-first-run/summary.json` 的 SHA 为 `0aca66411a13a5972021f75312f0e270658ad34a8a20fd3c4eea00eb4aeaf12d`，原报告为 `5d68e47132db7cb79e9ee021dcb754bdedae94b7862c3cfeb49ed44e4e596165`。

完整身份、四场旧 fixture failure、各证据路径及后续门槛见 [Phase 55 §7.7](../../../docs/development/55-browser-control-v2/README.md#77-asset09-后续实际验收与平台适配缺口2026-12-03)。本次只补平台证据，不修改 implementation.json 的全矩阵状态；新候选仍需冻结并复验，Phase 55 保持 in_progress。

### 性能 before 单次原生基线（2026-12-03，失败保留）

旧产品的 `latency-before-ebb64425-harness-r2/agent` 单次run-4wSZpO为failed／exit1，retryCount=0。before-only的selected-tab八样本P50/P95为12006/12048ms、7 TIMEOUT；background-tab八样本为10692/10712ms、8 INPUT_UNCONFIRMED。独立lsappinfo在开始／结束端点均报loginwindow／PID173，不证明中间区间焦点不变；runner foreground只代表选中标签，不是OS前台性能，未激活或解锁系统。

实际 Chrome159.0.8154.6／macOS arm64／Node24.22.1，client SHA `b9124e3ec042caffc8cd50ed5fda047c5e67a62d3680656d6e16f09ebb4d637b`，assetRevision `e383f8a2934936ac8ddcd4f13eb42a95f91224ff59770fef995376442595fcfe`，与 asset09 的 Remote 专项分别记录。

上述分位数包含错误样本，不是成功点击延迟。采样范围内 133 次 API 调用 fulfilled，Input.dispatchMouseEvent 66 次（48 moved、9 pressed、9 released），总数已包含单独标记的33次 probe；这些是 API 派发及 Promise 事实，不能当作页面点击完成。采样器 restored=true／overflow=false，无自动重放；old r2 的 owned Chrome／Node／HTTP 已关闭，后补完整CfT159进程表也为空，但没有独立持久化的 resource journal receipt。本独立before场当时没有after，不声明改善，不改变能力 passed 矩阵；另一次新配对见本文末。

原报告 SHA 为 `23ee830a63a82396132908a47da33d693e485d3741dd87189e86553feb3b7151`，未被更改；`original-phase55-ready/mac-latency-pair-before/summary.json` 补充完整进程表审计后的当前SHA为 `26720a8d96c42f9e2456395c45d9dd5b3b6ce1ddfe61e56b1e4a7c29310fe7fb`。这是当时只有before的独立失败场；另一次新before／after配对见本文末，不回填本场或称严格OS条件验收通过。

### asset109 原生平台修复固定候选与Mac复验（2026-12-03）

新键盘／鼠标modifier解析使用可信Browser runtime平台，避免网页指纹Win32／Windows与真实macOS冲突。组件定向181/181、独立复核32/32通过，显式Meta+A可选元数据查询挂起P2已回归收口；新完整Browser gate为701/701、零失败／取消／跳过，日志SHA `37080d2e4b9e44e36059ed6662994501cae257b73ac3578dba598519f713ffb7`。这些不替代实际BitBrowser业务验收。

新固定清单SHA `2a2150ae6748edc05fcf062847275142f7159d1febc6f936cb1c59aa413a83eb`、归档SHA `c8ef1c1ad76b5abc2565d02d3eb54736e50d3472a080e4be94eef473dfb65786`，payload734文件、相对父快照27文件delta；Core385文件含273个dist保持字节不变，对应Agent门禁仍为691通过／28条件跳过，未声称新跑Agent check。实际development assetRevision为 `109fab4a605a5669f1b883d9251d6211a24cc1e54a5a0112bcfbba663ca64d82`，client仍为 `0bea0533e2724f3c94f499877e51c9bbc4d0d3056b92195f51092229d7930c0a`。

新Mac Remote正式 `run-pdAxcF` 1/1通过、七个Remote成员passed_in_run，其余285在该组未运行。实际Chrome159.0.8154.6／macOS arm64／Node24.22.1、source SHA `c303ffdf3ef2e030194ee1301fd9c33bb20188a35a37dcc1081c057ba9273a7f`；report SHA为 `16c02a79d4637d0c9d8e5927c81cb49a25fc64c70daa35d4dfd97bc1d442206b`，`remote-native/mac-platform-remote-final-summary.json` 为 `7fab5bc7a21e1d306dcc98e33d63dcaf71fd428e3d96f25c181dd7edfff8b1be`。

本场8/12可信input、24次keydown与keyup、零额外鼠标事件、指针位于对应控件内；unknown动作保留UNKNOWN_RESULT／effect=unknown／dispatched=true、一次副作用与原Run cleanup closed1／unconfirmed=[]。内部／外部51946–51951六端口全闭，CfT159和临时根为空。两Profile owned journal为空为通过case断言，未单独写最终journal payload；实际覆盖listener与Worker重启，不是完整Native Agent进程重启，OS指针／前台也未在该Remote场独立重采。

同新产品的Observation专项 `run-Nw11Pw` 2/2通过，X103/X104 passed_in_run；同Run主文档／同源／跨源及嵌套Frame Ref点击、跨Run／导航／epoch后旧Ref STALE_REF、hidden／inert和disabled规则，以及过滤／diff／页面外标注与文本/JPEG交付均有原件。report SHA为 `9ebb777c28df8ff7cf908ea8c33af377bfc44b42be1b0f7692382b196655e9d8`，`final-native-109fab4a/mac-observation/summary.json` 为 `fece6aeac48428eb033c67c21cd906aca43ca32faff0e39e4a82bcfd047e005a`。该组自有CfT／Node／测试端口清理已确认，保留正在使用的BitBrowser进程；当时新API组尚无终态，未预记通过。

新BitBrowser A/B在初次metadata阶段只核对asset109、development、native.os=mac，尚未operate；后续compiled恢复、单次业务及Core fixture进程重启结果见下节。网页Win32／Windows、Browser.getVersion.product A147.0.7727.49／B147.0.7727.137与创建配置core148分别保留，旧入口停止时offline不当作业务失败，普通Mac CfT通过也不替代真实指纹环境复验。

旧09私有fixture现已有两次typed revoke和stop确认：A/B凭据均revoked、unconfirmedControls=false，最终peer／credential为0；Remote disabled、port／activeUrl=null，扩展disabled且cleanup closed1／unconfirmed=[]，proxy连接与监听为0、activeRuns／errors为空。`remote-network/private-fixture-stopped/server-evidence/cleanup.json` 的SHA为 `f14d2f88e0135ca5e8a96f664181bcd39925d9c392e74d471c0da3a35c43cdf3`，仅描述旧隔离fixture收尾。

Linux旧startup已由零业务只读诊断定位为launcher TMPDIR过长导致ProcessSingleton Socket path too long，SIGTRAP、DevTools=null、Worker未启动且无page／Remote动作，cleanup确认；不是Browser产品失败。摘要SHA `9b65b9d1a69cfae172254a3b065890efc0dc04f82d76d7581195583cd438f195`、stderr SHA `e7d3540f0d5db64c860fb89749421d37850ddf03946670b0043180317d6b5151`。新109在本节冻结时已校验清单并准备短stage/tmp及独立cache，当时尚无新build／Remote通过结论；后续实际专项见下节。

完整来源、元数据SHA及范围见 [Phase55 §7.9](../../../docs/development/55-browser-control-v2/README.md#79-原生平台修复固定候选与复验2026-12-03)。旧09结果与四场fixture失败继续保留，不跨产品累计成员或宣告全矩阵通过；本节阶段记录之后的BitBrowser业务与Linux实际结果见下节。新候选仍未Dev安装／真实Host验收，完整Agent进程重启及其他原门槛继续推进，Windows／正式锁屏暂缓保留。

### asset109最新实证与旧OS焦点结论撤回（2026-12-03）

本节只补各自原件和范围，不修改implementation.json全矩阵状态，Phase55保持in_progress。此前Mac Remote1/1、Observation2/2以及旧09全部按原身份保留，不能跨产品累计全量通过。

| 验收面 | 当前实际结果 | 退出边界 |
| --- | --- | --- |
| Mac新API原组run-t13e6u | 9pass／2fail，30成员passed_in_run、X130–X135六项scenario_failed、256本组not_run | 后续独立视觉3/3不改写此原组11/11；原失败及缺原片保留 |
| Mac独立视觉run-tAI7jK | 新测试冻结下3/3、X130–X135六项passed_in_run，其余286本组not_run | 仅两视觉用例与诊断，非whole-system或全矩阵通过 |
| Mac Core run-76jl3E | 正向69 outcome、67pass／2fail | 两自然viewport基线断言失败保留；最小test-only前置review未完成 |
| LinuxRemote run-4arDhD | 正式1/1、七Remote成员passed_in_run，实际Chrome160.0.8160.0／Node24.22.1／asset109／client0bea | native Xvfb独占环境，不是物理桌面或完整平台矩阵 |
| LinuxClipboard run-hbFT5m | owned Xvfb157实际2/2；原多MIME＋AX Markdown及新V2 AX paste通过 | 不升级MacClipboard，不触碰用户剪贴板或旧155 |
| Linux Core／非视觉API | run-4ntlm6共70 outcome、67pass／3fail；run-ByFpbY为9/9、30成员passed_in_run | Core含过滤失效实际多跑的隔离Clipboard1例；下载及两viewport失败保留 |
| Linux正向interaction | run-dIAjO3实际6项、5pass／1fail | unfocused场prepared false→after true，onclick未存isTrusted，不冒称可信点击已证实 |
| BitBrowser A/B | 实际SDK业务各一次成功、Core结果TXT／JPEG已落盘；每控件20可信input、零键入鼠标事件、精确值／指针／expect成立 | 私有Core fixture；active cancel及真实Dev仍未验，R4未全过 |
| 实际fixture进程重启 | PID589051→620551、boot71d→910f，自动29131→29130；相同BrowserID下Session逐原Run相同，Save各1／HTTPdelta0 | 不是NativeGoAgent；frame／loader只有current值 |
| 系统鼠标／OS全局focus | 旧长驻结论撤回；6120单场run-obZE0v raw failed，硬件并发移动使鼠标结论inconclusive；12样本PID3929稳定 | 新前台事实只限约1.06秒，whole-system未通过，不自动复验 |
| 真实Host | ChatGPT专用对话只读预检Run接纳并被Dev独立回读 | 没有Browser调用或新候选Host闭环 |

原Mac新API报告SHA `79fb35b35d6074ae1d9203e0f4e7734fa8828811ba21a295048147fe066bc2b9`，摘要 `5b5404162958463c8bebb4b02de7b0f62179ca3e98f1fc76901bef1909dafd75`。capture的STALE_REF当时只证明target／viewport guard不等，未定位字段；旧MP4闭合、MIME及浏览器解码320×200／0.8812s／readyState4后在edge2 `[3,4,0,255]` 失败，后续encoder／hash／最终journal断言未到。原片与poster没有提前保存、根目录已删除，不能离线补造。

单文件06aef留证delta在manifest8f3e7fd4、source4edd883f下的run-Qb40Sp另跑3例，为两原失败＋一诊断通过，report SHA `a79ce7f5e8af65183a2bc3684eb59e1114410348623a24adef54a5a23089d34c`。新证据在same frame／loader、ready complete下记录viewport高783→746，故STALE拒绝符合guard；不能把新截图当成旧capture。新2307B原MP4及encoder交付同SHA `84d43e7c1d4b5ec754fc2880c0a9ef16fa9aaad319e61281b8455549ec33fc30`，浏览器内容点有颜色、边缘暗；真实codec av01／AV1，AVFoundation为Cannot Decode、无独立decoded frames，原因不扩大为padding或codec缺陷。

后续仅测试文件8e005128增加有界viewport／frame稳定前置和两个内容内点，保留边缘诊断、容器／原片／hash／cleanup约束；纯前置10例及review通过。新冻结source `d872cd85d823ffb78a5b29d72975bb0a6a3885eb473d0cccc1e90838d2a4724e`／parent manifest `584e5a143fb212a84b0051267585ed8ef620ea3f58374ba911723ffa9eabfeb7` 下run-tAI7jK正式3/3，report SHA `618a4f79111c8bc419cffe3afcb171f1226673a08151e9322208930753f0b0dc`；实际Chrome159／asset109／client0bea。截图diff、录制及独立诊断通过，原2036B MP4与交付同SHA `f40292cc66a2c80e42e2489bfad91c3f976b6bbda1c93e46d7548bd259d9f902`、poster／浏览器播放及内容采样／container成立，三个受管Run各cleanup closed1／unconfirmed=[]。process-cleanup SHA `a36165fdff256d60f6324268092cd6f05f3cc389bfdf30958d6bc9d26f6bcbcb` 确认CfT159及owned Visual Node为空，最终summary SHA `a73e4a1ab27dc5472e4cdde8eff485ce4112fbf84f8947ef0295499fafc44b4a`。冷态诊断的单次capture仍STALE_REF／dispatched／effect unknown，不称冷capture成功。产品guard／codec／asset109／Core未变，原9／2与701gate不重写，不声称独立AVFoundation已能解码旧AV1原件。

LinuxRemote原报告SHA `8180912a3b453ca5beee469719ca73758cb05a82b2cc078d0af1f4407a98e3f9`，正常sandbox配置及实际进程flags／status原件保留，旧过长socket经短TMPDIR调整后109B→102B。LinuxClipboard原报告SHA `5579ace274348777ebe6a77171423c26e64d0ee15d086e824e1a7022874dbb3e`、摘要 `7ba1e19c91bbf0220254adbea5ae2c553aab8885914e263047fbf07fe79b7531`；734payload无改，runner0、owned进程／display157 socket-lock／授权清理确认，不代表MacClipboard通过。

同产品／client／source下Linux Core首场run-4ntlm6实际70 outcome、67pass／3fail，report SHA `b86b3fdbdd0d2ffa5993c66941284f4a358d7260bd57d8704077e71d1142430c`。原negative-name filter未排除Clipboard，独占Xvfb实际额外执行且通过；没有取消或重放，不称只67个selected。失败为prior-download最终文件未得且34字节仍in_progress、两viewport期望1050×737／实际1050×680，根因仍在只读调查。非视觉四文件run-ByFpbY正式9/9、30成员passed_in_run，report SHA `eee0d01d703dd210788bfc718459d6d031bc3756e8618016910c976fc4cfa1fe`。两批owned清理确认、734payload无改。

正向6项interaction实际run-dIAjO3为5pass／1fail，report SHA `f2d7b94c5dfe98e3c6dfe1e4094d9a9b96fb66c8646a00ae0c811b4af0af1447`；完整name allowlist的纯Node配置验证不算原生结果。unfocused用例prepared focused=false、动作后true，onclick只存click=1未存isTrusted，不把该失败场称可信点击已证实；其他background可信事件仅按自身原件成立。

Mac Core正向69项run-76jl3E为67pass／2fail，report SHA `d656d73e3e1a87154c5a64fbfa0e8e3ec530abff122d7e987b04ee2fce0ac980`，actual159／asset109／client0bea／sourcec303；两自然viewport期望1200×787及1200×796、实际1200×746。原失败保留，test-only稳定基线及撤权零原生派发验证仍在review，产品109未改，不预记通过。

Bit compiled诊断曾出现实际09而static fetch109，A一次runtime.reload触发unsupportedDeveloperExtension，official close/open不能解除。正常DevMode ON后A自动enable、B exact UI reload一次，Debugger compiled profile与keyboard7e184c52匹配109代码并Ready29131。cpbc既有扩展保持ENABLED，DevMode最终ON，本轮各Generate一次且未读Raw Token。恢复摘要SHA `4e95eb9e3ab20ca5661cde1fda3a4ab6c91b792f63fbbede556464a3ea2a142b`；不能以静态文件替代实际运行代码验证。

A/B实际业务run `run_9164fc1ab3e4d35865fdbb83ad271fdb`／`run_eb325c471c4e5d8ea9d4487935c7a65c`均succeeded、cleanup closed1／unconfirmed=[]；语义观察、同Run Ref Save、两控件精确输入／ControlOrMeta、每控件20可信input、零额外鼠标事件／控件内蓝点／expect均通过，原选中标签保持，跨Profile检查成立。摘要SHA `1755a9260358f8e80128ac8463de87c1991c8686962bc679d6b9eeb7835d5bb1`／`17c622e3d3dd26e3b4d6d2dc61bd1b0ef26bb6b9a99884d692996bbf22b4633d`。TXT／JPEG原件由Root核字节与ImageIO，是私有Core编码交付，不是实际ChatGPT Browser收件验收。

重启属于真实Node/Core fixture进程，未configure／register／Generate新凭据；BrowserID及browserSessionId由boot71d旧Run与boot910f新Run按实际BID逐字段对比。原Run与request的映射只凭串行、projection与mtime，scope-addendum SHA `0edcfd8229d9d4a72a60d095fe2bca2033da9d64efb03b881d691075480ff377`保留此限制。post蓝点均 `(165,163.438)`、delta0，frame／loader仅当前值，不能推定重启前后同原生文档。最终revoke各一次＋default stop确认，持久enabled=false、0peer／activecredential／activeRun、PID和owned端口均关闭、无unknown，effects仍A1/B1；backend摘要SHA `f92250c20c6427f1d2419bd5ed562661652289451599a9b3b2a44bb6e663a91f`。Bit页各1→0、official run_625133ea34a94569bdb427f17b341217 opened／pids／ports空，原PID／CDP端口gone，最终清单SHA `cfa49c5b77a2e4c40a3247a6d82cc0d07a4c86a16d9d71d745e642be98fa65a0`。这不覆盖Native Go／Dev Agent重启或active cancel。

旧Swift7cca85a0在readLine阻塞主RunLoop，NSWorkspace前台缓存已实证；原c5system 1/1 passed和原SHA不改，硬件位置／HID、页面document.hasFocus、独立lsappinfo端点保留，但依赖旧长驻样本的OS前台不变结论统一为inconclusive_staleFocus。修复Swift SHA `6120abc0c115e73457f8eb0ceb3bcce4be5cfdd1d7f94109e20db8fe1838b3f9` 每采样前只读推进默认RunLoop2ms；485＋702稳定bracket零mismatch，自然42750→47025时fixed跟随、old仍42750，80fresh＋返回42750后的5fresh也匹配。连续窗只一个切换后bracket，不是5次连续47025；顺序时间窗不是原子快照。manifest SHA `2b8dda22adb5eb0b15c19a84afda0d41dbe155c7b1ff01997225863cab1d7512`，natural summary `ec2c6c2a3d002cdcdf779d17a6abcc1bf011e0cc20f7a2dffe7b8732661683b9`；自有观察器exit0，工具验证不自动等于whole-system通过。

包含6120的新冻结源已执行唯一system场run-obZE0v；report SHA `7bb2fd0cc14232eae93afd882e02d8bb22a6721f2e1e097bff08e416b3d956a8` 保留raw failed／exit1。12样本有11个坐标相对起点变化、HIDmove+2，硬件并发移动下无法归类来源，解释为inconclusive_concurrent_hardware_movement，不判产品抢鼠标或whole-system通过。新观察器12个frontmostPid均3929只证明本场约1.06秒窗口稳定，不恢复旧结论。业务Run succeeded、clicked=true／值Native CDP typing及cleanup closed1／unconfirmed0成立；CfT／Node／sampler均空，summary SHA `d305665e701c7aa56330cccc508c4fcf7146d82a419cee5a58cf10de69428137`。没有自动复验。

Clipboard摘要已改为 `4a67cf199876b91d9e1c8dc04cf299c8cf469343fdacad8dd16e06573ec3f215`，combined mouseAndFrontmostStable=null／frontmostStability=inconclusive_staleFocus；raw f651a145未变，硬件、页面MAIN hasFocus和零写入等事实分别保留，不恢复旧807或Mac完整Clipboard通过。

真实ChatGPT对话 `6b115942-17d0-83ec-92be-eca32046284f` 的预检Run `run_afa5dd87d3baef5e724707cd8c2b8115` 已被Dev独立回读probe匹配、operations为空；原件SHA `8ebb2a2f2f8b41d509a41e27b5abcca03e7a2ab7823afce199be3a2788536399`，只证明Run连接。最新inspect `run_6d2955a9c4eb4e76c93e163e9958dc10`／原件SHA `af1083612dc03bf71f844c23a0dca2dde226d2f48df49dd9ed30f5ec818f4a9b` 仍为development declared=installed=active194241、enabled、Registry未查，新包未安装、新restart授权未询问。

OpenClaw的0.0.1-phase55.20261203195830为983733B／189个tar成员（不是API数），SHA `afa2ea5a8d27dfc77382e364aebc6e6265ec7ce95055a82b4e2f7aa0dc7ac108`，仅历史packed-and-audited制品。两份Skill引用文案9/9后，文案重打包候选 `0.0.1-phase55.20261203213443` 已独立pack审计，984084B／189个tar成员，SHA `cebcabab3547314e8e65a0d9af4caab512a15f5106772bda5e44275cc132fa70`；receipt SHA `7ccc4d1844a40b6eba8c2ae4752f8a8d5d1c30d2628794c7e2f3ccc349679034`。仅两Skill引用文案，734源／asset109／client0bea相符，未安装／发布／部署／变更服务。原片、scope与所有实际SHA索引见 [Phase55 §7.10](../../../docs/development/55-browser-control-v2/README.md#710-最新实际验收观察器更正与dev边界2026-12-03)。原视觉失败保留；whole-system、严格OS条件性能、下载与viewport调查、active cancel、真实Dev／Host与Native生命周期门槛未闭合，Windows／正式锁屏暂缓不变。

### 后续Mac四组、最终门禁及原生UI／性能边界（2026-12-03）

四组同sourcec303／asset109／client0bea、Mac CfT159.0.8154.6／Node24.22.1，分别终态；索引 `final-native-109fab4a/mac-four-first-run-index.json` SHA `0b755122dcd6db225d6873e8056e74b1eb03c3246813246ce01a5bc9cf35b241`。

| 独立组 | 结果 | 原报告SHA及限制 |
| --- | --- | --- |
| interaction run-zKZF7c | 6/6 | `b7c581b73a0b0b3ed778da690b86119ccec11b383a4c8f9b4e36f62ee0a99f2c`；不替代native Cancel／minimize |
| WebMCP run-2WwbcS | 7/7、六成员passed_in_run | `b204be3f49cc8337e108b416aed418a60a2a1aaace8019c5c28d90e0b631b352`；实验开关true，不是默认Chrome可用性证明 |
| external run-UVPoFs | Google3pass／YouTube1fail | `4f120215307fc54554cb0b5b19036045e4a0c784706828350ea3e5691a835f23`；YT首次tab.navigate TIMEOUT／dispatched／effect unknown，未进入字幕，不重放 |
| headless run-eBooUd | 2/2 | `2af66cad3e2266ccb888e8781a333ad186f705c72028fab992de05f715683925`；独立headless身份桶，不并入headful |

每场后matching Native Chrome／fixture roots为空，734源不变、Clipboard SDK calls0、无kill／自动重放。external短暂未知AyQ8ye临时根的初始观察保留，其后无动作消失、headless前只读为空，owner未知；不推定主动清理或把YT导航失败猜成字幕／网络根因。

该轮修复前的完整Browser门禁为701/701、0失败／取消／skip，日志SHA `c281725aef9fd09fa3fc2dcd63cd111fee67eb398d59368c2145384258fba90f`，回执SHA `2bb6aaec849bc12269e0af7bbb3f13ada97a30d3e990b171d4a2f752df1c5322`。post-gate候选213443的188个非package.json payload与受检工作区字节全部一致，mismatches=[]；回执SHA `9136940d1b2f896abaf742d94809e7b14469a19baad37a9027d7d1b9bb272866`。未执行提交／推送、维护request、安装或重启。

新原生UI场cancel-run-WJV1XJ report SHA `7ebabde5078e7a31ff55d71a00a20757f9031a6331013829653a5350f58a0d7d` 保留failed：页面ready，但Cancel原生按钮未派发，wait TIMEOUT而非USER_TAKEOVER；Run succeeded、cleanup closed1／unconfirmed=[]。minimize-run-EzfwD0 report SHA `80b7376ffa580685384df53bf316c523e0827787d05b9186ba3014eb613c2761` 为windowPreparationFailed：requested minimized／changed null／prepared normal，原生最小化按钮未派发，cleanup closed1／unconfirmed=[]。X055及最小化未过，不将尚未完成UI前置归因为Browser取消实现缺陷，不自动重放。

Desktop存活、CfT PID可见但window／surfaces空的接口定位仍只读诊断；CUA曾见原生窗后发生界面变化，guard拒绝操作。后续默认CfT窗口保留为用户活动，清理仅owned fixture PID；不杀默认窗口或冒称native按钮动作已执行。

另一次新性能配对before latency-before-run-BZBIfF／after latency-after-run-VWfrG1采用同CfT159／Node24／固定页／560px、各8＋8 timed sample。before16样本均一次可信click、无错误／timeout，但收集完成后旧background切标签断言失败、整case exit1；after case通过。before请求后台的标签会被旧行为选中，不能称全段保持后台的严格对照。比较SHA `aceab53a34ba7f9c3c9b257e1b5c6ed3b2e05174fcb04b0abba59a7fca684b8c`，before／after报告SHA `f5a7bdeca7d6326662845c26d2e53fce2d43f952d65373ec9a092cc2931639da`／`ac7839a42b8d60083ceca299b98f61e1bc945e25be938f5ea7a2a7f19ffb3165`。

| 条件 | before P50／P95 | after P50／P95 | timed nativeApi.input实际派发 |
| --- | --- | --- | --- |
| selected-tab（runner foreground） | 714／743ms | 687／732ms | 前后8次均20 move＋1 down＋1 up |
| nominal background（before会被选中） | 711／8439ms | 218／285ms | 旧move为[2,20,20,20,20,20,20,20]，新8次均1；down／up各1，鼠标派发4或22→3 |

原生派发companion SHA `68f2bf60c1b024090d125126e6e134acf1e6e3656fa7b36ac85c2429d93c4cc3`，只用timed scope的nativeApi.input；legacy top-level nativeMoves是页面mousemove，allNativeCalls还含probe／Emulation等其他原生调用，均不混为鼠标派发。sampler pending／rejected均0、sample timeout0；原Run各cleanup closed1／unconfirmed=[]、sampler restored=true／overflow=false、owned fixture／临时根为空。before旧产品ebb64425／asset e383／client b912与after sourcec303／asset109／client0bea分别保存；两场OS均inconclusive_user_activity_or_lifecycle_transition，硬件／生命周期非受控，不声称严格OS同条件验收、普遍性能改善或旧case通过。

新cap2窄场run-oH1bxq为1pass／1fail，source `3f090db085d10d95816c4ea6e96b96a1c58ce97a9072b32b13f884c793c44e06`／manifest `e7686fc4e756454faabd7322f4917277dffd57775e0f8c1248469c8c1ab6488e`，report SHA `2ca68d3c4ce65dd15c5298412dd42985c5901585f104520a0e2c86519c51200c`、summary `d319c41842681d855b819de12f5f80b715b150130b29dd3b8cfdf944ebdcf946`。正例只读5秒前置失败，native layout／visual1200×731与DOM inner1200×746／visualViewport1200×731持续coherent=false，TIMEOUT且未派发viewport mutation，不归因产品。撤权负例forbidden／all-targets原生派发0／sampler恢复，通过；collector十成员仍scenario_failed。11个既有CfT PID及start保留、0新增CfT／owned Node；SDK raw cleanup未留，closed／unconfirmed未知，不从succeeded推断。产品109未改、无复跑。

此前新增待修为visual.js视觉层CSS前置（后续实证及修复见下节）：源码readonly active／result／feedback可ensureLayer，CSS却此前只在move／restore插入；block div随translate32撑宽文档可能关联1232／native1200及cap2的横scrollbar差异，当时单次冷态computed-style只读核查尚未终态；下节追加终态，不改本阶段原件。修复限定CSS前置保障／必要unit与夹具innerHeight／scrollbar口径。213443暂不安装且不能称最终交付候选，后续新product revision／版本和门禁独立留证；旧109及701结果不迁移。

完整路径及范围见 [Phase55 §7.11](../../../docs/development/55-browser-control-v2/README.md#711-后续四组最终门禁与原生ui性能范围2026-12-03)。其余Linux专项未有终态的不预记通过；213443无维护request／安装／重启，真实Host Browser交付及其他缺口仍待验，整Phase继续in_progress。

### CSS修复7eac独立验收与build／test目标迁移（2026-12-03）

旧109冷态readonly实证确认未注入定位CSS的layer为static／width1200／translate32、right1232，root clientWidth1200／scrollWidth1232、innerHeight803／client及visual788。原件SHA `d869632f55b589dd6e754a48d8543c6c832d2a0976b961717c0b4ff0f415a38a`，summary `91a45ad2a09e73a536e42470074486c17f0d93bb83d6c3b1a9d31e276c81bc8f`；无move／input／手修CSS、raw cleanup1/0。首场private writer operations.map错误及无geometry的failed保留；r2获准安全恢复后仅全新一次。

产品修复让page()全部非cleanup命令等待现有同文档CSS Promise，保留原cache／expiry／准入／cleanup，不新增CSS规则、inline副本或Core／SDK配置。夹具按合法DOM client／scroll与CDP layout／visual口径验证scrollbar，不硬编码宽度。新固定source `aa29c6cca961adfbee3de8ea95a1e1055dd4855664b85f28c6fa6c113747b600`／manifest `7d2c5813b89a5c44a95222dd744a41d33019024a206dfef97c2899b84e5f2f72`，asset `7eacce2c835747376699c46cb9967fc8a7860e149f20f99ac8c4259558eba44c`／client0bea；734payload七文件delta，Core385含273dist保留。Browser完整门禁703/703、0失败／取消／skip，日志SHA `1ad4a0e864b9f92a12120b13f1cbac19c7a2f64c8bd6fcbea5ce008c4223b0ee`，receipt `a46473bbb0965dd0ec9dd9d09c273adfbe0020a23eb7ecfbc37837eaa3af9013`。门禁当时native=not_run的历史字段不改，后续实际场如下。

| Mac新7eac独立组 | 结果 | 原报告SHA及范围 |
| --- | --- | --- |
| cold-layout | 1/1 | `cb9ae4b83c9a83711cfaf362088a8db3fb0eb5e687f633dbd23adc6fb302c03c`；layer fixed24×24、无overflow、raw cleanup1/0 |
| cap2 run-yOxPW1 | 2/2、十成员passed_in_run | `bf4b68b162b1d18760876c4ab20b6112f56579196f14fbdfb30ce4c7ebf8e3cb`；精确set／reset、forbidden及all-target派发0；SDK raw cleanup未留，计数未知 |
| observation run-FMTvSh | 2/2、X103／104 passed_in_run | `7134798bb06166da3e2825f80ae6ebcb6675eb9dc8341b9acfd6f49aa0630ccf`；八个unique Run raw cleanup1/0 |
| visual run-WxPU3q | 3/3、六成员passed_in_run | `15dc4ebb44f53700aa835a8407a569677312f5c69d9b087b99394ae8eab2482d`；三raw cleanup1/0；冷诊断capture仍STALE_REF／dispatchedunknown |
| interaction run-HxOZj5 | 5/6、exit1保留 | `2b60356cbbd5b8ca092bf08e269b14820f3b77ba8f3ba0ce8d5b3e0b6bb1beea`；32trusted mousemove来源unknown、原无HID／native sampler |
| Remote run-3tqLqy | 1/1、七Remote成员passed_in_run | `f16eccc3c4bf7395992984bebac40bbb38aec73f4504f90c6d88d870c2486dc4`；UNKNOWN_RESULT／effectunknown及raw cleanup1/0保留 |

同CfT159.0.8154.6／Node24.22.1，基础六组15例为14pass／1fail，索引 `final-native-7eacce2c/progress-summary.json` SHA `d7f5cdad5f45111e11883f6ca48889eb8f8d5518a5b3eab08f833d62f7e55e4d`。视觉原MP42192B与encoder交付同SHA `ca733bc02355b6c69b6bd6379dece42a2dc6627ae23c9a5f1b992c01e3859dba`，不把cold diagnostic pass称冷capture成功。旧109所有失败和通过按原身份保留，不跨资产合并。

独立keyboard diagnostic另1/1，report SHA `6c52a317e9063b5539809246c4772776386054c94a57f7bce0b3705995f70f85`／summary `242c12b42768301574544b22d4a703e297ca54eb7be90fd3ad81c1eb38decd2a`；原动作／零鼠标断言保留，仅加仪器。all-target mouseDispatch0、13down／13up＋2insert、368API均fulfilled、pending／rejected0，sampler restored／uninstalled；main／nested mouse0、8目标／6值正确、raw SDK cleanup1/0。65个6120样本HIDmove／drag0且坐标不变，但frontmost54627→42750、foregroundPreserved=false，不推OS焦点或whole-system通过。原32mousemove来源仍unknown且failed保留；基础仍14/15，interaction及diag collector仍not_run292，不批量改矩阵。所有owned Chrome／roots／Node／HID结束，11个既有CfT身份保护；cleanup曾误识zsh命令串的原观察与分类修正分别保留，无kill或重跑。

后续build／test目标登记为10.168.155.167（本机SSH别名nexum-dev已只读核对）、`/apps/nexum-browser-test`；`https://nexum.dev.y2l.top/` 在该阶段仅待验收，后续迁移状态见本文末。旧OpenClaw与原 `https://nexum-dev.y2l.top/` 证据作为历史来源，不能移作新入口通过；本记录未操作服务。7eac不含Linux focus guard；后续独立guard revision／full gate与首轮窄场见下节，不回填旧资产。213443仍暂缓安装，真实Dev Host／BitBrowser active cancel／OS GUI与系统焦点／Windows锁屏不因局部Mac通过而收口，Phase55仍in_progress。细项来源见 [Phase55 §7.12](../../../docs/development/55-browser-control-v2/README.md#712-css修复独立资产与验收目标迁移2026-12-03)。

### 新Dev guard完整门禁与候选（2026-12-04）

新Dev `/apps/nexum-browser-test` 的独立guard候选实际已完成完整Browser门禁和制品审计；该轮门禁阶段新Cloud健康及Agent／Host切换未完成；后续迁移状态另列，不表示候选安装或真实Host Browser闭环通过。

原f8门禁723项为720pass／2fail／1skip、exit1，receipt SHA `cc7876a9eb67c1ccbe2ef7466f69cce9add9ab7ad377c17d8b2883141668d8d1`／日志 `3e42cf4ba247b430db4f7b3e6488b3bb9f5e1d12a3773cbce83228ee9c5f39ef`；checkbox私有夹具缺prepareMousePress报TypeError、实际打包测试toolchain缺npm-cli.js报MODULE_NOT_FOUND，两失败及config probe原件保留。夹具补齐、同Node24.22.1发行包bundled npm11.19.1补齐后，在新输入清单 `9d5c1d91118977a6fe27769a06187b41b2524bed09a04e95218b576cba1b5a2c` 下另跑，pnpm10.34.5／Node字节before-after一致。

修复后723项为722pass／0fail／0cancel／1个macOS-only guard条件skip，tests142.583s／command147.630s；GNU time maxRSS574876KiB，不是各子进程RSS合计，shared cgroup peak非任务独占。完整回执 `newdev-guard-full-gate-repaired/gate-receipt.json` SHA `92f17c9b4377526b724500de1f5c6bc0099a6d0a090dcef0eebdc8672f37b95c`、日志SHA `1755c59c88250585f6a721f7735bdb5fd3398576bfa94fc20605a041f4908127`；四个预期generated profile／router变动、Core385保留，没有把旧失败改成通过或用门禁代替Native。

候选 `@nexum-hub/browser@0.0.1-phase55.20261204000602`，985563B、189tar成员、SHA `e7b10bbe3941d0d9dee3cefb40413543b98f03fc140c8d3a017b0c1e5b985152`；post-built manifest `7d78957a3383e5d78654530484c952851188742c8ffbe0bdd5fde64bd0ee93d9`，NativeSource `5811fe378a209645cacd46f9f7b10628dbb76013a946518401774b00f13cfc27`、dev asset `bbc1f14ee6f6a34c0626b3be12399a30f48b9fb5a56d1810f1c22569ba2c9942`／client0bea。188个非package.json payload与built source逐字匹配，735source及Core385／273dist保留；pack receipt SHA `f0403ba59be3dc731af514622b1089dbb86bb21f342ab025811a56333b36631e`，独立audit `5dcaa8292620177c531160dd7ca38355780fd5068d8a93fbb332ce490d3ed06d` passed，无blocking findings。未安装／发布／部署，不沿用109／7eac的实机通过。

首轮guard两窄场同bbc资产／client／NativeSource，实际CfT159.0.8154.6／Node24.22.1／owned Xvfb157，为1pass／1fail，summary SHA `c04e864cc80d165d8bb5012cde9ae216ba70139a83149d94ed9754cfd9dcaae5`。unfocused run-SIu6io报告SHA `8782c49332d665b6455503b06f9a8c82e75818e3c9b9861c654ad49fb51c3369` 保留failed：焦点prepared／after均false、state normal，CAPABILITY_NOT_ALLOWED／dispatchedfalse／effectnone、all-target Input空／page0click，但catch reason投影null，未通过background_input_unavailable断言。focused run-CB7M36报告 `d0a6fbe2680cf8a50a335b7f7af648d5070c20f4160d62a37958e6f2b4c4f358` 通过，焦点前后true／一次trusted down-up-click／3move＋1press＋1release fulfilled。canonical fixture `125198594fb03aa26e6560dcae2e5923b901d94d20a358243eb4c83274c08d3a`；owned清理确认。fixture-only reason投影修正的新场另录，不覆盖原fail或冒充物理OS验收。

该阶段新Cloud／AgentHost状态及其他门槛分别待验，后续迁移就绪见本文末；真实Host、BitBrowser active cancel、OS GUI／whole-system和Windows／正式锁屏缺口保留，Phase55继续in_progress，未提交／推送。完整身份与原件范围见 [Phase55 §7.13](../../../docs/development/55-browser-control-v2/README.md#713-新dev-guard完整门禁与候选2026-12-04)。

### 最终03557候选与独立unfocused公开合同回归（2026-12-04）

最终候选 `@nexum-hub/browser@0.0.1-phase55.20261204003557`，985629B／189tar成员／SHA `7a946a8e1a10958eba77aedfca8ac6a968ffa86f67a8805a4e8dca6e1af29499`；receipt SHA `53f72bf4d093f30e85a2e1b89dda77f2b125a111da0084c2b19a0c23358b90e0`，独立audit `9554d78a1912f97c8dab9cbd77037017544bb65071c38955cabe5a62812773e3` passed。source manifest `7939b235000d644e8599d761f55fa5e6d850b02851cc40ab5b59a5220d38e35a`为735文件、729不变＋六份docs／Skill／fixture delta；完整213文件NativeSource `f24566cdd955310164ceb807570bb3874e4e2a4ff6d4b7b607c5ec9eae151665`、canonical082c4172。产品／SDK／Core、bbc1f14资产及client0bea与000602字节相同，188payload匹配冻结源码；只变包版本与interaction引用文案。继承723项／722pass／0fail／1条件skip，未重跑full gate／build；必要delta验证、Skill9/9及语法／合同检查回执 `2697c4d829238048953b83c2cb4d105f733624bdd3b1b44c044d878e0a9cec2b`。未安装／发布／部署。

原reason断言首场run-SIu6io FAIL保留，focused run-CB7M36 PASS未重复。现夹具按既有Core公开过滤合同检查CAPABILITY_NOT_ALLOWED／reasonnull／dispatchedfalse／effectnone；产品／SDK未变。旧wire cause／details没有留存，不能用后续源码分析补造当时details.reason。

新独立pristine run-CcDFJK实际1/1，report SHA `0a20b70c49170eee84072d399e20163d990e5658ee05bcbd91fd821cd89e8fa5`、summary `917e818712cc0a5e674bd917ed1c11135047d1d247de51c1b260ec3864990cca`、safe facts `e208a71c7c16d613201450fbb92e2f89944c5d87b48e203c92b5635b2d328802`。同新完整source7939／NativeSourcef245／actualbbc／client0bea／CfT159.0.8154.6／Node24.22.1／owned Xvfb157；prepared／after均false-normal，公开错误合同成立，page0click／events空、all-target Input空、sampler restored／overflowfalse、raw cleanup1/0。owned进程／端口／临时目录／display socket-lock及授权均清理确认，无全局kill／服务操作。collector仍not_run292；不能称物理OS焦点／GUI或整矩阵通过，不合并覆盖首轮失败。来源见 [Phase55 §7.14](../../../docs/development/55-browser-control-v2/README.md#714-最终候选与公开reason合同回归2026-12-04)。

迁移后阶段状态已更正（最终0401见下节）：新入口health／resource与OIDC discovery均200、登录302到新auth域／新Dev callback；ingress回执SHA `a62b615337b8ef45234c8e5e9eeae0d93fde0c7ba91e38915dcf2f7f5ed20201`。数据回执 `4150c3230f5a9d1af047c5901868aa437274280e8cd8e515d0c0e1e8dccd10c7` 记录启动前三库134表核对与运行检查；live启动后TTL／登录日志变化，不声称当前计数逐表相等，不展开运维内容。

Test Mac迁移初次fresh inspection SHA `8e5d0666e466df93a9614725c28ed7542b365d33327333ecdd693ef5fa08fcb8` 确认development／Agent1.1.8-next.2026120201、server_url=`https://nexum.dev.y2l.top/`、config／credential valid、service running、originMatches／cloudOnline／executionReady均true。旧“仅待验收／未切Server”只保留历史含义；Agent就绪不等于Browser03557安装。该阶段完整OAuth未完成，CIMD修复当时仅有本地／同netns probe；后续正式Cloud部署与Native最终ready见下节，入口302不等于完整Host闭环。BitBrowser active cancel、OS GUI／whole-system、Windows／锁屏deferred及整Phase其余门槛继续保留，未提交／推送。

### 正式Cloud部署与Native0401最终回读（2026-12-04）

当前完整原生验收集合为292个活动公开成员：继承249项、诊断等36项、Remote7项。R0–R2已有实现及组件／隔离Native、Options UI、切换／Worker与逐页专项证据，完整退出验收仍未闭合；这些结果不替代当前候选安装后的新Dev受管验收或真实Host闭环。本文历史285候选及各专项not_run计数按原身份保留，不批量改判；本轮Host／安装新证据另行汇总。

正式Cloud来源b395110e7282cbc550946c7677ca360e2ce2ecb4／Agent pin bb8b4fdf3ffd9d91d14b402939212578eb610591，版本1.1.8-next.2026120401，双Registry同digest `sha256:44074309803f18c9431891f856d5d071f4aa1de2f9e961088b1442dd96fa09a8`。delivery SHA `6b64eaca08e446ba7200df8f32afe291593d97d958f54e89992d548041608b93`，13载荷SHA／size验收SHA `87e044fb5563921361e6a6607d3065b5a3ee9669c97a86553c461e27128e6851`；Host smoke、6Native编译及6Node归档通过，不称六平台实机运行。Dev部署在2026-12-03T18:07:11.964557Z exit0，receipt `4e5bedc6e67ca40149fea127b9cc041b94f97dab6ffe11f196e0bcd3ec72fa48`；Server同digest／healthy／本容器restart0，ingress SHA `7339249e032ad961aa3c69a08c455b9ae812d775c32401929118a053caabc934`。数据17/17／schema28／public49及旧稳定counts／权限检查回执 `e1b00d2d6b9730473531c3c201e54f5111fd76bdad571a4c32d48be033be858a`，无全表重扫或跨库原子快照主张。builder／checkout／验证容器清理与回滚材料分别保留；部署配置本地定向提交6cf9750e1374ff3d6c2a1d0fd7e0be288dc48147及运维日志237635fcf9fdc7335df27f092c9e6c4de25301c0不是Phase55完成提交，未remote／push，DevSpace Caddy并行工作改动保留。

Native公开下载慢速／3分钟body timeout历史保留。仅将30626978B、SHA `52be047fb2a7460d77251bba878f1d15c9b627a9725f8d57d90102244fcf8509`、与公开manifest／已发布镜像一致的darwin-arm64制品恢复到官方development cache，回执 `c40ba23c56ef8ed377ef3f9c6bb9ec0a595072e48c7a58e1d794bd1370a2e4b3`；该步未直接改installed程序／config、无manualrestart。native-supervisor在18:27:52.262324Z命中缓存、.307741Z安装0401，事件SHA `438d5beeca081e7475576abfd533ab2a62b923445c16b3d569db1cd87fe5141a`。18:29同boot仍host_download／executionReadyfalse，阶段结果SHA `253540ada22e9cc8e1ab2c1456a1a81ebf8c72dfd4c74be4bb3ee19838d090eb` 保留。

最终18:33:42.740594Z的mac-0401-final-readback SHA `a77438345bd0ae3be50756f59ba80d6abb3d4f592f9fbfb12510a0d89d8c557d` 确认development／CLI与required及live0401、config／credentialvalid、servicerunning、boot_f1f0c293e32769daeefd718a2e5d7e13、phase running／originMatches／cloudOnline／executionReady均true、runtimeProgressstage ready。原升级器安装并完成后续Node Host下载／初始化，不是手动换installed binary；不拿中间false覆盖最终true。

该阶段Chrome现有plugin仅到授权页，最终Allow当时待确认、Browser03557未安装；后续真实连接、安装重启与active回读见下节。Phase55 fixture f245与正式b395／bb8／Native0401分别留证，不能继承整个Agent／真实Host验收。GUI／Bitcancel／292成员未闭合项和Windows／锁屏deferred保留，Phase55in_progress；本轮只改两说明文件，无提交／推送。来源见 [Phase55 §7.15](../../../docs/development/55-browser-control-v2/README.md#715-正式cloud部署native0401就绪与host授权边界2026-12-04)。

### 真实Host连接与03557安装重启／active回读（2026-12-04）

当前现有NexumDev App已完成Test Mac-only授权并刷新工具面；真实ChatGPT的agent.list/open/run.start/run.get回执succeeded。精确B Run `run_790c40545e145e5aa59c1d2e292e3146` Native独立回读succeeded、cleanup0／unconfirmed[]、资源count0 complete=true，probe／Agent／development匹配，B证据SHA `e287216d018bd6e7fb1779b45cf2163a83897131e971e9575f79632f7e24b29a`。B当时installed／active194241，只证明只读连接预检，不是03557 Browser交互或所有工具全验；旧Allow pending保留为当时状态。

正式C Run `run_7ae3b747bac414642299d59fa1fb7f04` succeeded／cleanup0[]，本次目标唯一新申请 `maint_req_a5da364109cc9603d5c9e76f6444684474575d6c8d544b0f` 固定Test Mac-development／03557及candidateRevision3b43670a55925fc6c398bb1b832e10aeb13d489ec06fde73c9124e6dd237bf1f，C证据SHA `aca50a98d6f59b2d2a3e003566fae255ad408aaadce31f9bb36844321839aa62`。其中pending是批准前快照。用户后续授权更新与条件安全重启／reload，UI批准后installed03557／restartRequired；随后正式G Run `run_1157fb7f487f237ad94d5dbcb035cd4d` 终态succeeded／cleanup0[]，首次断连观察未重放；Native boot f1f0c293…→b481dae930d50930f4c544f39d56f71c，JS Host2026-12-04T00:48:54.762Z重启已核。I Run `run_acdce2c271ec3dd15505bcbd7227ae93` succeeded／cleanup0[]，installed／active03557、enabled，Native0401 online／ready。独立聚合SHA `0f634c534de8fbf9a60d7d494fdb98e6fbe5d95b2fd5c83333db2eb9f9724c88` 17检查通过：E/F实际维护succeeded、189/189安装文件与批准tgz逐SHA匹配／0差异，SRI、固定manifest-lock、Client0bea／BBC磁盘资产一致；Registry未查，不把C approved状态冒充执行／I或Chrome握手。

Root自有供包helper已停止／exit0、listeningfalse／openConnections0；metadata1／tarball2，其余目标与拒绝计数0。自有npmrc移除、精确PID52633消失／52952关闭，install／lock／cache保留，cleanup回执SHA `23274d8bc750c3aaac54a0a0a51dda5b3df59fdb18524fe27a4c7dd03107e974`。cold cache恢复遵同端口同字节供包或新正式维护合同，不手改lock URL。

H阶段只见Browser service reachable／无online浏览器，原始发现文本未留、具体原因unknown，属于历史观察；当时策略阻断chrome://extensions，没有用其他面绕过，转用户人工确认matching development扩展。包active不代表扩展已连上，该阶段完整观察／Ref／键入指针／expect／文本截图闭环仍未验，后续K／L见下节。R0–R2退出、其他兼容目标、GUI／292项未闭合与Windows／锁屏deferred保留，Phase55in_progress；本次仅补录两文档，未额外执行外部动作或提交／推送。证据链接见 [Phase55 §7.16](../../../docs/development/55-browser-control-v2/README.md#716-真实连接03557安装重启与扩展握手待验2026-12-04)。

J当时明确失败，原记录保留：用户报告已点击development重新加载，Root同context刷新无warnings后，browser/discover.js Run `run_05d5868ce854b401baa59b43f9843d07` succeeded／cleanup0[]只表示返回诊断，实际browsers.list operation `op_7df6cfa65095c4a48b25cdabd13057dd` failed，Browser unavailable／PLUGIN_VERSION_MISMATCH、dispatchedfalse／effectnone／retryablefalse。J独立回执SHA `336407e4e503ed998d53edb9b7defd6282bee032b14e34865e266c5901504634`，显式Run logs complete且0B；错误日志引用未读取。H原unknown及其原件SHA保留，不用它覆盖J明确拒绝码。

磁盘expected asset bbc1f14ee6f6a34c0626b3be12399a30f48b9fb5a56d1810f1c22569ba2c9942／development已核目录与预期IDjefnkdpjllmodpfhhjbegddododpiahf／metadata0.0.1不代表实际peer，Chrome MV3安装状态仍unknown，不能与Node包已安装混同；J actualpeer assetRevision/version均null、无字段，具体不匹配项未定位，不推测Worker实际reload或peer资产。该次失败的列表不等于online数量为0，J当时未取得匹配连接，后续K／L另录；诊断恢复文本不授予绕过URL策略或执行外部动作。其他未终态专项不据此改绿，Phase55in_progress。原始证据链接见 [Phase55 §7.16 J更新](../../../docs/development/55-browser-control-v2/README.md#716-真实连接03557安装重启与扩展握手待验2026-12-04)。本次补录不改实现、不重复测试、不提交／推送。

### K在线握手与L真实Host受管执行（2026-12-04）

K Run `run_fbc6f4b8a4dab4f0970470227f180b0b` succeeded／cleanup0[]，browsers.list／get及tabs.list实际均succeeded，返回1online，Browser492b1e0c-0188-473c-a123-dc4268a34c2e且matching plugin build verified at handshake。K独立原件SHA `0b72906d653c8748f070ab3750ef19348d9c265bdf3812a5e83a88c38011c530`。该次实际peer assetRevision未返回，不以磁盘BBC或source revision补造；TTL等待仅记录再次发现的依据，不把它定为J根因。J明确版本拒绝与H历史unknown原件均保留，当前不再以J描述连接阻塞。

L是同一真实ChatGPT专用对话内的唯一业务Run `run_67e5770ed07737ae186ebbf71f8f84ac`，01:21:50.278Z accepted→01:21:53.544Z succeeded，原脚本／Run origin SHA `0249285c1c4576b1bd6afbb23f420ecc5374fa9ae0dc9e783dabb5f87d315999` 匹配，无业务重放。独立原件SHA `e864992ef94e8c645d1bd6ac63ece0e00274150784f5c4986bce870ee6c2e55c` 的22项检查通过，25个browser operation全succeeded：semantic complete、同Run Ref click／fill、clicks1、两控件精确值及expect／页面结果通过。first fill的input／change为untrusted，second pressSequentially的keydown／beforeinput／input／keyup为trusted；两键盘阶段extraMouseEvents均0。蓝色指针在hidden文档仅验证两个产品DOM静态点(184,200)／(288,341)及原生JPEG、点在控件中心，不把它当完整轨迹／取消／逐页持久性通过。

原selected935704933前后相同，owned935704961已关、original tabs仍在；独立核原Run cleanup closed1／unconfirmed[]。文本与两JPEG的inlineComplete／representationComplete=true，原生解码字节与描述SHA／size匹配：第一张23350B／`7c825d13e4803b1f516e021ae3844a5c6ac31b0a0289738e8642a7bde1b725af`，第二张27657B／`6820a813b9afcf3e3ff2d51d5acdec91ca80a0e4111e6e643f38d30aefdc1890`。受管执行与平台交付在此范围通过；初次回读时Host页面仍thinking、无最终文本／图像DOM，该阶段未记完整Host验收通过；后续正文与工作卡片实际显示见下节。

同grant后续工具metadata SHA `986b51aa587b4d98da4adcd21d22771e97a22ebe9cf4dfeda1f90fdca5e327ee` 在01:25:48Z仅确证范围内11项已返回，10succeeded／1额外code-read transfer_failed未重试；两named资源读取不是L业务重放，该失败不改L终态，metadata也不证明全Agent idle或Host已消费图片。L未测系统鼠标／OS前台；名为L-os-before的样本实际01:22:05Z晚于Run结束，排除为before／after验收，selected tab只证明标签事实。其他兼容目标、BitBrowser active cancel、GUI／完整轨迹／292成员其余缺口、Windows／锁屏deferred保留，Phase55in_progress。本次仅补录两文档，未改产品、重测、外部操作或提交／推送。精确原件与图片链接见 [Phase55 §7.17](../../../docs/development/55-browser-control-v2/README.md#717-k在线握手与l真实host受管执行2026-12-04)。

### Host工作卡片交付、限时恢复与Linux57终态（2026-12-04）

L客户端呈现已补实证：回执 `b5dfb0eff69ecd44bca973ef7b2c3b64136c13897e8b4c53144a4dfedf040f6b` 于01:42:09Z在原专用ChatGPT对话确认assistant最终文本渲染，从“展开工作→L→执行结果 详情”的两个image/jpeg入口分别打开，img complete=true／natural1686×813。Root实际可见截图确认两控件精确值及对应蓝指针，原23350B／27657B和两SHA不变。截图展示在MCP App工作卡片，assistant正文未inline嵌图；不是只凭metadata或资源读成功，未重放业务，不证明OS焦点或完整轨迹。原L供页服务在终态与两图核验后精确清理PID74936／session21159 exit0／56122关闭，cleanup receipt SHA `38699b6d2cc5739111b4fa1fcff569be0087532c2512c9cf7672bfce1ea0f9ca`，未停其他进程或标签。

获准development临停恢复独立receipt SHA `1a83771a9592de3e977bcd86fb21935ba4849c2970f90317f4a34b4d66fe6b65` 的17检查通过：stop01:27:36.714081Z→最晚独立ready01:31:54.168775Z，上界257.454694s，早于deadline41.983181s；boot_b481…→boot_90176cdd79ca5afd941f18fd0e6f1d24，Native0401／development running、cloudOnline／executionReady／originMatches=true。M Run `run_01a663728ebd65b00debcff8a2dc862f` succeeded、三只读operation成功／1online／同Browser492b…匹配握手／cleanup0[]／logs完整0B；仅Local恢复重连，不把它当Remote端口或BitBrowser重启覆盖。GUI cancel-7PN878没有Cancel输入，businessCancelPass=false／外层exit130；外部精确清理虽确认owned进程及fixture消失，SDK cleanup仍unconfirmed，minimized未运行，不记GUI／X055通过。

Linux最终固定7939manifest／NativeSource f245（完整213文件）／BBC／client0bea／headful x64 CfT159.0.8154.6／Node24.22.1，在三个无重复批次得到57场54pass／3fail（40场38/2、差集16场15/1、WebMCP1场1/0且registered）。终态索引SHA `40190bac6d7a22be2e72f9ce3c7c4ffe53251d018cf82a86b9bf7362e8e8021a`。首批afterhook hang经授权仅owned supervisor SIGINT保全，原失败没有重放；owned进程／监听／Xvfb157／授权／临时资源已清理，slot归还。原reportSHA为 `076e3de39e6ce8e1fac9feaa4b5a603aec9c1597e053ac27fff724d6f2696f65`、`a542ffac8c03b691f2999c5fcb23460ae20ec521739bcc88d17712c98a09eadf`、`35f86c3e285428b2e2239180e689eb7d33ebe45a4d773629a3382335bd9c4e7e`，全部保留。

严格单身份merge原输出SHA `a0b61b0cb0b481ca246d5d798c0c32d11367107ab47462cdcc774a8337cdce5d`／analysis `44af917e97e0601dadb3129ffde5b953c673a21f854a748cd0790a325ea33a84`：292=259passed_in_run＋30scenario_failed（组织审计20／录制X133–135三项／RemoteX144–150七项）＋2rejection_observed（X019／X028真实TAB_ALREADY_CLAIMED，非正向能力通过）＋1not_run（X055真实Chrome Cancel held），最终member_not_observed0、passed但另有关联failed场景成员0。成员为OR覆盖，不代表全部场景成功；调用方额外核完整source／Native／Node，collector仍按file＋title＋runDirectory关联，不冒称managed Run ID严格关联，不与旧Mac／其他资产混桶。47既有扩展差集未扩，Windows／物理锁屏不从Xvfb推定。

组织审计URL schema、Remote有意断连前副作用未观察、录屏canvas alpha0三原fail均保留。工作区组织修复／Remote夹具修订未获新候选Native通过；原录屏已保全且AV1整容器独立解码5帧，未确定Chrome取帧链根因，不抹原fail或自动重放unknown效果。Host工作卡片交付、Local恢复与隔离Linux覆盖分别记账；GUI／whole-system／Bitcancel及其他已确认兼容目标、Windows／锁屏deferred仍未闭合，Phase55in_progress。来源与精确链接见 [Phase55 §7.18](../../../docs/development/55-browser-control-v2/README.md#718-host工作卡片交付限时恢复与linux57终态2026-12-04)。本次仅改两文档，无产品／Native重测、服务动作或提交／推送。

### Dev主Chrome原生Cancel N与最小化O负向结果（2026-12-04）

N为installed03557／Test Mac development主Google Chrome专用owned window935704973／tab935704974的独立原生Cancel实证，不是原isolated CfT复跑，不回填Linux collector X055 held／not_run。N独立终态SHA `03f58c2738d896fbdb026d6769e92d04349359c1e6413b90780222201db24843` 的14检查与GUI source-link `942267f1c3df4802d93c50b12aaa6a2cf18f8aed32f1c2461bbad52d5497b5b2` 的7检查通过；Root真实CUA原件 `21fd7c9c2771417e48258492d23f9fbce2f1e19bdb3c85faa65e3120a7498a9f` 记录随机owned title／URL匹配、原N2 waiter running、Development原生信息栏Cancel52单击一次／信息栏47–53消失，非ChatGPT Cancel。独立verifier只读取关联Root原件，不声称独立GUI操作、原生window PID／AX ID或OSsampler。

N1 run_706e252f83f5d7ee6bb14f1aab696de2／N2 run_c7374c4b10ec389a233cd62ad45bc757／N3 run_e05998adc604907d00bd7689f3c542c2／N4 run_b6c4449b633ceebaa0250c3da40b0de0四阶段均succeeded、cleanup1[]／browser.run closed。waiter USER_TAKEOVER／dispatchedtrue／effectunknown保留；旧Lease fill USER_TAKEOVER／dispatchedfalse／effectnone被拒绝，不能把所有effect改none。N3 readonly两样本相隔500ms，值均Before native cancel／click0且未派发输入，仅有界无迟到观测；N4关闭ownwindow一次、tab/window absent、original tabs/windows全部保留、replay0。旧7PN878中断与SDKcleanup unknown仍保留，不据N提升整Phase或系统鼠标／焦点通过。

O2／O2b两个focused-normal guard前置失败保留，完整前置记录没有click／fill业务派发，回执SHA分别 `7e661acbfca8066ed9423f9621ee02dfdfb162b0d89514501df74732427b50f6`／`a8f8d108cc2c20b50c7946ff4937badd43561f4e28bc33578879ba663c459636`。后续O2c原Run `run_9ee24ce6b9880204f46b2cd27d349ba3` 终态succeeded只是诊断返回，实际passfalse／native_gui_minimize_not_observed／clickDispatchedfalse／replay0；原get SHA `3b949c4808493243ce4f18d49da78f6f9359396f3338ecb0b0015d00d7ed63cd`／负向独立receipt `524c6420865bf5bb587fe5e81d328c1d65005d279fb7b29a60c36308d3021b79` 的12检查确认。Root报告原生Minimize63一次与产品最终仍normal／focusedfalse分开；原因unknown，不猜Browser或OS。末64项operation completefalse不独立证明全程零Input，未派发预期页面click只依原script显式false；pristine为进入时样本，不当终态独立回读。SDKcleanup1[]已确认，但该回执时实体ownwindow与N/O共享58633服务仍待精确清理，后续最终清理已确认、见下节。

来源链接见 [Phase55 §7.19](../../../docs/development/55-browser-control-v2/README.md#719-dev主chrome原生cancel-n与最小化o负向结果2026-12-04)。N的有限成功、O的负向结果和Linux259／30／2／1身份分开，旧fail与Windows／锁屏deferred保留，Phase55in_progress。本次仅改原两文档，不操作外部、不重测或提交／推送。

### 103308新候选、三场回归与N/O最终清理（2026-12-04）

新候选 `@nexum-hub/browser@0.0.1-phase55.20261204103308`，985711B／189tar regular files／SHA `f2fc091405edef79e09a72e4ecc0a31b19982c97a44bf268cda124db95f8820a`，独立制品审计SHA `ed01a4c3695ac24e933ed75c2ca39315f0539053a793ab0a9604c52564df68a1` passed／无blocking；delivery SHA `baea56c6b7f8fc4486fbc89b2c461d0f675d973ea5b22d862bc34967ba87583a`。完整735文件built manifest `7fbb11095338c997845de19f97c973fa46b1c69260da75d7f5c916c5002e473a`、NativeSource `fe5f00622dca8ba757c8186fadcdc03d60c67c8571e9c0402b4053176d8ef020`／213，Core385含273dist／SDK4与BBC／client0bea保留。188payload匹配built；相对03557仅package.json与dist/extension/result-contracts.js不同，187项不变，不以同BBC宣称同包；pack仅一次，初始wrapper混淆3export keys／6targets的失败保留，后续未重pack。

最终Agent719=691pass／0fail／28Windows skip；Browser728=726pass／0fail／2skip（root unreadable-assets＋Linux上的macOS Edge fixture guard），日志SHA分别 `8e36a339ddcf2d66b060b822a8996ed50e55dafe13e9330f21ba762251fd7f09`／`beb16bc07670f54d7ac0d4e79ad3c5c0d1ef801b1a74777ba971d22f93d76284`。UID1000 unreadable精确单项1pass／0skip另列，原full gate skip不改；该guard不扩大支持引擎。首轮Agent667pass／24fail／28skip原诊断SHA `713a39d62189130e43342f7e0c7f84b03257093f4aa81bce7b79fdff002214ac` 保留；UID1000当时缺passwd条目，未统一推断全部失败根因，后续用现有root账户全门禁通过、未改passwd／Core，再以UID1000补权限单项。门禁／打包阶段native_pending不覆盖后续三场局部实证。

新source原生批次run-aSLJ0r仅组织／Remote／录制3/3passed，actual headful Linux x64／CfT159.0.8154.6／Node24.22.1／7fbb／fe5f／BBC／client0bea。summarySHA `070ec7e74014407e6a874bc07c80964b5fdf8996f3ec5f8d1ded24146776eb74`／report `e7f283c694a2b2f2a4920d80c87918ffe7ebdddc58d6269a1e8501a3e5b5ed13`：32passed_in_run／260not_run、memberNotObserved0；不能并入旧f245的57场54/3与292=259/30/2/1，旧三failed全部保留，未重放旧54场／未扩47差集。Remote实际HTTP1／page1后有意断连，UNKNOWN_RESULT／dispatchedtrue／effectunknown保留且不重放，cleanup1[]／18tunnels／6servers已关；录屏实际presentedmedia0.0934／frames2／红像素alpha255、原2250B MP4和交付同SHA `9f159fa0c8816ef8949447f054b414a6824bfd042cff5ab8ef47738ba2911bc0`、closed-duration／容器／cleanup通过。独立清理SHA `7de152c609b339f5b7929a9b399703557d3553d06c1334fea022af86132c5e75`：owned进程／端口／临时目录空、Xvfb157／authority清、735payload／273Core dist未变，未服务变更。

N/O最终聚合SHA `de25dc4af898cc62b0fe51e14d15251a3f1408926daaed8dd522bc21ab273868` 的16true仅采证／owncleanup：N已核但waiter unknown不改；O两guard、button／menu两个GUI准备及一个API请求minimized均未建立状态，原因unknown、0业务click，可信点击验收未进行，不添加必须GUI触发的新合同门槛。O2e完整37op支持无业务click；c/d截断不得独推零Input。O4 run_5177777437b92bff731b549dfaa831f6精确ownwindow关闭一次／原IDs保留，N/O各原Run SDKcleanup1[]；共享HTTP源SHA `d89728ba59376e56f074cae367cbb6c3a9c32ae1309bc8f90a7803c2090a22f2` 核Root精确PID91887后SIGTERM／exit0／absent／58633closed，非verifier重发信号。旧阶段pending与旧隔离7PN失败按当时事实保留。

本轮BitBrowser正式MCP approved／registered／enabled、schema ready与A/B官方open仅准备事实，原件SHA `733eeb35f73b4aa3b6d4571c75664e1515c4f62527c35bfe5f27565f40f96398`；临时loopback Remote0credential／0peer、未生成新Token，不记Browser认证或新业务通过。Root只读LAN probe原件SHA `f44e2e32a67703d903edcedbe2ce71c0a78545128d4431facf97dd972246ddae` 在清理前记录en0 10.168.155.155、12729130通／LAN.15529130拒连61、只bind127，无auth数据发送，不当LAN已实现。

配对准备最终清理SHA `bae3aec4523ad1b0a5b2b962b04e1923856ce6bf660ced9d44eb34f51d752e69`：五类active快照空，A/B官方close各1、own进程／端口空；Remote恢复disabled／listeningfalse／0credential／0peer，activeUrl／port=null，两PID消失、60156／60201／29130–32物理拒连。Profile／storage／DevMode／正式MCP保留，旧publicUrl仅disabled配置留存，未读Token或改产品。用户现讨论Agent首次启用自动生成一次BrowserToken＋私有插件副本、加载后自动认证、免人工JSON与LAN IP接入／WSS证书可选；原人工配对已停，该auth增量未改代码／未实现，不修改设计合同或把候选当该方案交付。

103308仍未安装／发布／部署，不继承03557当前Host／主Chrome GUI为新包通过。GUI最小化／系统鼠标与焦点／Bitcancel及其他已确认兼容目标、Windows／锁屏deferred等缺口保留，Phase55in_progress。原件链接见 [Phase55 §7.20](../../../docs/development/55-browser-control-v2/README.md#720-新103308候选三场回归与no最终清理2026-12-04)；本次只改两文档，不测试／外部操作或提交／推送。

### 自动私有安装与多LAN增量：294声明、原生待验（2026-12-04）

用户已批准实施Agent专属私有插件一次Token自动配对、多LAN默认预填／逐候选／last-success及手改保留，替代上一阶段默认人工注册。公开包固定无秘密unconfigured，真实Agent work私有installation.json持久一次Token、私有extension bootstrap active／revoked／unavailable；实例JSON不计代码assetRevision、固定loader计入。先核实际Agent／Profile／greeting／版本／assetRevision后才发Token，同Token多个Profile身份／Lease／Session／指针独立。NoLAN初装不造Token保Local；已有automatic无LAN保Store不监听；坏／IO／unavailable不能saveLocal绕过，禁用／撤销跨重启，reset显式换身份并重载。

当前公开声明294=旧292＋X151安装门面＋X152 reset，Remote9项／6Node方法，Node总196／MV3183，本轮增量45；两新项nativeAcceptance均not_run。SDK冻结receipt SHA `493c7c51bf67c6cd75cee1ffda5577219b8c7763e92908478512f2ced8bb3ebb` 的定向8/8仅SDK层；status安全installation/publicUrls/activeUrls、configure endpoints互斥publicUrl、list union及无参reset已同步，不能替代实际私有副本／LAN验证。旧fe5f三场32/260、f245原57场54/3及292=259/30/2/1保持原identity，不混入294原生总数。

本节记录声明阶段，当时新原生证据尚未执行；后续固定候选、Mac实际用例及独立限制见下一节。未执行项保持未验，既有兼容目标及Windows／锁屏deferred保留，Phase55in_progress。合同及进度见[Phase55 §7.21](../../../docs/development/55-browser-control-v2/README.md#721-agent专属私有插件与多lan自动配对增量2026-12-04)。

### 自动私有安装固定候选与Mac单次实证（2026-12-04）

固定752文件built manifest为`891c65b435456b6d1b91c592526304b5ab7e2e3182bac90cc713a5118f2669c5`，Browser JS NativeSource为224文件／`e9699789a6694d86e74405e1ff5bcef1b0c0299db67509aac8035dcf0761abd6`；Development asset `eacdb71f7063e93f9947528691b2a55d96d6497c329a021ecc396eedbadeff06`、client `d84f2601477a6b931442ceca5e4556d6e9b254d98126c8466e49fea39faa897c`。候选`0.0.1-phase55.20261204121906`为1,004,219B、198个普通文件，SHA256 `70d681591848e9491369e90585b57daa628cb37f7d8189acbb54decd9840c54b`；公开模板36B且不含实际Token。固定源码、制品和原件入口见[Phase55 §7.22](../../../docs/development/55-browser-control-v2/README.md#722-私有安装固定候选组件门禁与mac原生证据2026-12-04)。

新Dev完整组件门禁：Agent719＝691pass／28Windows skip；Browser870＝868pass／2skip，均0fail／cancel。Browser skip为root权限用例与Linux上的macOS-only Edge guard；UID1000独立权限用例1pass／0skip，不改写原full gate。首次Browser864pass／4fail／2skip保留，后续仅三个测试文件修正并重新冻结完整门禁。独立Root Go七文件相对clean b395＋Agent bb8，在Go1.26.6下479pass（199顶层＋280子项）／17个opt-in skip；不替代Cloud／Native6或真实Host集成。

唯一业务执行`run-P5UN3m`使用headful CfT159.0.8154.6／Node24.22.1及固定bb8 Core；正式case passed、runner code0，X151／X152各passed_in_run。实际同Token连接两个独立Profile／页面；首端口占用29130→29131，40次错误Agent greeting／零客户端应用帧；各页面一次Ref点击与可信键入、撤销两连接、Store／service重建保留撤销、reset后两副本恢复。静态台账仍保留not_run，不把本Run两项写成完整294或正式Dev／BitBrowser通过。

[资格回执](/Users/yi/.codex/tmp/nexum-phase55-20261203/evidence/mac-native-built752-launcher/native-case-monitor-qualification.json)保留三个独立结论：正式case通过；实际SDK afterhook清理通过（扩展停止、unconfirmedResources=0、Chrome／HTTP／私有目录关闭）；额外launcher monitor仍not_passed。两个flags为`unrecognized_owned_group_member`／`owned_pid_identity_changed`，触发PID／新argv／状态／时间缺失，原因unknown。纯Node退出复现不能证明原场根因，没有重放业务。39记录PID／4PGID与两临时根独立复验均无残留、signals=[]；派发前launcher版本交接摘要缺口亦保留。

独立最小化新尝试仍blocked：自有PID／nonce／windowId已匹配，SDK只请求一次minimized，返回normal／focused=false，64次实际回读均normal，clickRequested=false，零业务点击／重放。实际输入采样区间未进入，不能声称鼠标／焦点保持通过；额外PID身份告警原因unknown。SDK、observer／CDP及短TMP已清，保护的既存CfT13881未变且未发信号。原O失败保留；[新单次结果](/Users/yi/.codex/tmp/nexum-phase55-20261203/evidence/remote-network/mac-minimized-owned-preparation/runs/first/result.json)不改判为产品根因。

两个自有Mac运行holder已[清理](/Users/yi/.codex/tmp/nexum-phase55-20261203/evidence/mac-native-built752-preparation/holder-cleanup-final.json)，原始证据／固定归档／候选摘要保留。正式Dev仍为Native0401／Browser03557；Native0402的七Go＋版本字段交付提案尚未执行，部署后的既有Native自动更新影响不限于Test Mac。Browser121906未正式安装／发布；后续正式Dev／BitBrowser、CBM、系统鼠标／焦点及最小化等未闭合验收继续，Windows／锁屏deferred，Phase55in_progress。未提交或推送本次增量。

### 全量源码Dev发布与实际Native升级（2026-12-04）

用户扩大交付为全部代码提交、推送、构建并在真实Dev完成发布测试。实际Cloud源码为Root`36eb1a4c46fafc900dd99c07dee184baeca5e5e1`、Agent`87888dad183a7059bbf07c084305bad49f1363e1`，两仓main均已推送；不再使用旧bb8 Host或仅七Go文件覆盖作为部署源。版本0402的单镜像包含Server／Web／MCP App、六平台Native、官方Node与新Node Host，真实Go／Node Host Bundle Smoke通过；Hosted及Group同digest `sha256:ba543deaff5b8952e1f09eb81afbec4148bdcc3349bc8eafff1bd6d336433e4f`。源码、版本、回执及限制由[Phase55 §7.24](../../../docs/development/55-browser-control-v2/README.md#724-全量源码的真实dev交付2026-12-04)拥有。

本机完整Agent691pass／28Windows skip，Browser870pass／0skip；Agent878三平台CI均success。此前全量构建缺本地SDK目录及Windows npm启动失败均保留，经具体输入／调用修复后实际通过，不降低断言。CI的Windows组件结果不改变用户暂缓的实体Windows／锁屏验收状态。

Dev已运行上述0402镜像。原部署末端公网curl连接超时exit1保留；后续独立同口径curl及health／Native／Host清单通过，没有重放迁移。Test Mac公网Native下载deadline／EOF后，经已验证镜像的development制品缓存恢复，由既有升级器完成校验与替换；实际0402／boot_96ea3ccb171e30002abafc2f7e134f8a／online／executionReady／originMatches=true。只证明此次缓存恢复后升级，不声称公网冷下载通过。

新0402实际受管maintenance申请Run成功且cleanup0[]；Browser121906申请已交用户确认，记录时pending，实际Browser仍03557。因此新私有副本／多LAN在正式Dev、BitBrowser及CBM的闭环尚未通过；本地752／bb8的X151／X152 case及额外monitor未通过限制按原身份保留。整Phase仍in_progress，当前提交与真实发行不覆盖其余未闭合原生验收。

### Browser121906正式Dev双Profile、键入跟随与受管取消（2026-12-04）

接续上节批准前快照。用户已批准Browser121906更新及条件安全重启；五类active Run均为空后仅登记一次重启，原Run最终succeeded、cleanup0[]。Native仍0402，新boot_9df40ce0da5a6c2f8a7c6f32c72385ba／Node Host07:03:57Z，online／executionReady／originMatches=true；Browser installed／active121906且enabled，198个普通文件与SHA70d68159…c54b候选逐项同字节。临时单版本Registry退出0、无监听／连接，任务创建且未变的npmrc已删除，expiry watcher亦清理，未公开npm发布。精确身份、Run、资源、SHA和原件链接由[Phase55 §7.25](../../../docs/development/55-browser-control-v2/README.md#725-browser121906正式生效与bitbrowser真实dev验收2026-12-04)拥有。

正式Native实际自动生成一份scope:installation身份／revision1，两个LAN候选加127兼容均监听29130，默认池29130–39。官方MCP专用A/B经已验证私有副本自动连接，无人工Token／JSON；先单开A、再新增B以官方PID和peer集合差关联，实际两内核Chrome148.0.7778.289，Browser／Session各自独立而credentialId相同。正式Run b4a7236…两页各在同Run通过主文档、跨源单层及嵌套Frame Ref单次点击／结果1；aria-hidden／inert保留语义但无actionable／Ref，disabled独立。普通input、textarea、富文本、开放Shadow、嵌套Frame及隐式已确认焦点合计12次指针落点均在目标矩形内，值匹配，键入片段及嵌套Frame零额外鼠标事件。fill原有synthetic input行为保留，逐字／Raw可信事件另据实际记录，不概称全部事件可信。

三页不同位置跨Run保留，跨Run及刷新旧Ref均STALE_REF／false／none且无重复效果；同文档保留位置，刷新回(32,72)。首次tabs.select后实际仍hidden，保留为后台直达；后续先等actual visible再测，曲线确从各文档保存位置起步并记录多帧moving，到位aiming，距离对应约156ms／323ms，不冒充成对P50／P95。独立Swift07:15:08Z–07:15:57Z共488个数值样本覆盖后台业务／跨Run：系统坐标(617,1)、HID计数和前台应用PID6967均不变，原活动标签保持，sampler正常退出；没有采OS focused-window ID，也不覆盖后续显式切页。准备阶段sampler编译竞态ENOENT及一个脚本prepare语法失败／零operation均保留，修正后才执行正式场景。

真实active Run取消发生在确认一次可信点击／结果1后等待期间，原Run cancelled、cleanup1[]／browser.run closed；独立间隔1.2s回读仍一次click／结果1，不重放且不改写unknown语义。A/B语义文本及26533B／26583B原生JPEG已实际交付并由Root看见两页值与独立蓝指针。新Dev经10.168.155.155实际取得匹配remote_agent greeting，无WSS／零客户端应用帧；192.168.81.4为utun4，虽监听但探测超时，不能写两网络均可达。A官方正常关闭／重开时B持续同Session在线，A Browser ID保留、generation1→2／Session更换，installation id／revision／createdAt不变，无重新配对；不当Worker同文档恢复证明。

真实ChatGPT首场使用Function调用tab.evaluate在成功点击后失败，随后分Run输入又显式hover，保留partial，不当严格键入证明；未重放原点击。新独立页严格Run13e6766…在同Run完成建页／语义Ref点击＋expect／input.fill／textarea.pressSequentially／回读，值Strict121906／No extra mouse及两指针落点正确；实际26项operation无hover／move／额外click，整个键入区间57事件／零pointer-mouse，effects1及原活动标签保留。原Run及只读截图交付Run均succeeded／cleanup1[]；JPEG27750B／SHA596926e7…45be99由Root在Chrome的ChatGPT工作卡片实际打开，看见两值、一次结果及textarea蓝指针，最终报告亦已显示，非仅metadata通过。严格资格17项均true；Native版本另依真实Native回读，不取Host以Node Host路径推断的旧文字。

五类active再次为空后仅官方正常关闭A/B，各自原回执成功，19个owned进程均消失、无PID复用；自有HTTP精确SIGTERM后退出0，全部五个测试／供包端口关闭。development服务及Browser121906 enabled／安装身份保留，专用ChatGPT结果页保留；主Chrome旧资产mismatch仍未解决。Agent文档补录后完整pnpm check为719项691pass／28Windows skip／0fail；精确原件及清理链接由Phase55 §7.25拥有。

### 多地址候选66af的当前验收与测试夹具修正（2026-12-04）

当前运行源码为 Agent `e01dbe1`，Browser 候选 `0.0.1-phase55.20261204184738`，Development asset `66af533a08b02bfdc8e2b32f8c73bb6cbc5893bfaf3e5211f54d7a0574a6004d`，client `d84f2601477a6b931442ceca5e4556d6e9b254d98126c8466e49fea39faa897c`。全量 Dev0403、实际 Test Mac Native／Host、维护申请与主 Chrome 握手，以及各原始回执由 [Phase55 当前交付记录](../../../docs/development/55-browser-control-v2/README.md#728-全量0403与184738候选的正式生效及接续验收2026-12-04)拥有；旧0402／121906及上述“尚未生效”文字是对应时点的历史状态。

主 Chrome 的独立严格 Run 已完成同 Run 语义 Ref 点击、input.fill／textarea.pressSequentially、两次实际指针落点、expect 回读及原生文本／JPEG交付，17项 operation 全部 succeeded，输入区间73个事件、零额外鼠标事件，effects=1，原活动标签前后相同，cleanup无未确认项。首次尝试将原生图文结果嵌入普通对象而失败的结果仍保留；先只读回收结果，再使用独立新页面进行严格验收，没有重放旧副作用。

Linux x64／Chrome159／asset66af 的固定输入：core 72项中71pass／1fail，phase55 12／12、WebMCP 7／7、公开Docs／Sheets／Slides／YouTube 4／4；所有自有进程已退出、Xvfb退出0、xauth已删除。core失败为早于新waiter的下载夹具固定延时竞争；修正后使用实际waiters.arm成功回执释放原HTTP响应，单独新输入的该场景通过，文件名、字节、未授权path拒绝及清理断言均保留。两个尚未执行测试的Linux准备尝试因副本权限失败，亦保留原始结果；不跨source／配置身份拼接全绿矩阵。

Mac arm64／Chrome159／asset66af 的系统采样专项1／1通过；交互专项原6pass／2fail，后续在实际focused／visible／非减少动态效果前置下，动画中途取消独立通过：停止在最后实际位置，后续点击0、资源清理完整。最小化仍未闭合：电脑工具未选中隔离进程，另一次主Chrome按钮操作后，Chrome及只读AX回读仍为normal／未最小化，动作前置即终止；没有派发业务点击。同期出现真实硬件鼠标活动与前台应用切换，系统保持结论不成立；该采样保留为inconclusive。

精确e01 CI中，Agent核心三平台通过，Browser macOS Intel整组通过；Browser Windows的三个失败来自CRLF、TypeScript虚拟文件路径和授权夹具路径分隔符，Linux失败来自原生Cancel按钮OCR顺序及18px高度，均已修正对应夹具，未放宽产品权限或原生断言。额外新增取消前的真实窗口前置及可观察的ready标记。上述修改仅涉及test／tools／CI脚本和记录，未修改已安装的运行载荷；新提交的精确SHA CI仍须单独核对。Windows真机、真实锁屏及CBM继续deferred，整Phase保持in_progress。

用户已明确“CBM验收暂缓”，当前Dev未建立CBM实例或管理连接，未读取生产凭据或动生产Profile。共享正式安装撤销／reset、Options GUI手改、主Chrome新候选、最小化和其余原生矩阵仍待；CBM／Windows／真实锁屏继续deferred，Phase55仍in_progress。上述正式Dev局部实证不合并旧292／新294台账，也不掩盖752隔离运行额外monitor未通过。


### 当前0403／184738候选的正式补验（2026-12-04）

运行载荷保持Root89933／Agent e01／Native及Host0403，Browser184738的Development asset66af／client d84f不变；ea0081及之后的改动仅为测试夹具和工程记录，不替代运行源身份。ea0081的Agent核心与Browser三平台CI均success；Windows CI不代替用户暂缓的真机验收。当前Browser完整检查883pass／0fail／0skip，Agent719项691pass／28平台条件skip／0fail，主仓check:quick通过。

主Chrome当前严格17操作与BitBrowser A/B当前严格闭环分别保留，后者官方内核148，不能用指纹UA的147／Windows当实际内核或平台。正式Native SDK撤销使peer归零，受身份栅栏的development重启后仍保持撤销；显式reset仅一次，新副本恢复并保留各browserId，旧副本有界观察未建立peer。用户已重载主Chrome，A/B正常关闭，私有旧副本清除；不返回或记录Token。

真实ChatGPT专用对话的HAR、Trace、TXT、MP4及PDF均已逐项核原始Run／资源的MIME、大小和SHA256；实体化确认由用户在Host完成。PDF实际解析13页，同一交付MP4在隔离Linux Chrome159解码480×230且presentedFrames=2，无mediaError。BitBrowser隐藏video期限、AVFoundation失败及一次缺少fixture base的准备失败保留，不把文件签名或模型自述当可播放／已交付证据。

Linux当前Remote两场在source611c61下passed，8项passed_in_run及其余状态按原报告保留，不扩写成294全绿；Options的三地址改序／数量3／刷新保留／恢复默认10在Mac隔离Chrome159／同66af载荷的独立source中通过，同场首端口占用29130→29131、双Profile、撤销／Store重建／reset恢复及最终清理均通过；Linux新增输入的启动期限失败单独保留，不移用Mac结果。Mac逐页指针／键入／Worker恢复、实际失焦窗口保持及动画中途取消的有效结果复用。最小化新增自有PID／唯一标题的只读AX观察、初始化完成后的ready提示和分离硬件干扰事实；前置未观察到minimized时input派发为0，不把失焦或用户按钮动作当通过。为窗口准备曾误用Test Mac遗留、Phase57已搁置的Desktop扩展；用户指出后停止，不安装／更新该包，也不把它加入Phase55产品或测试依赖。现有Codex电脑控制最小化另报ScreenCaptureKit -3812且动作后状态未变，该失败动作不重放；受管测试资源按各Run终态清理。

完整Run ID、候选、文件摘要、工具阻塞、私有目录／进程清理及后续补验统一由[Phase55 §7.29](../../../docs/development/55-browser-control-v2/README.md#729-当前候选的正式认证文件交付及最终补验2026-12-04)拥有。本阶段继续in_progress；Windows真机、真实锁屏及CBM deferred，CPU Profile／通用React Inspector NO-GO、通用多浏览器评估取消；未公开npm发布或部署Production。


### 当前Mac真实最小化与原生Cancel闭合（2026-12-04）

运行载荷继续Root89933／Agent e01／Native及Host0403／Browser184738，asset66af不变。此前最小化前置失败、硬件活动干扰及unknown回执保留。用户表示已最小化的又一场，独立AX仍为false，WindowServer为台前调度侧边155×150窗口；原Run input_timeout且零业务点击。用户明确批准临时关闭台前调度后，正式当前主Chrome的`run_7788bbb9a670c48c32fecb15f5a05eed`通过：Chrome与独立AX在点击前后都确认minimized，一次可信mousemove／down／up／click、effects=1；系统指针、硬件moves／drags、前台PID及实际焦点窗口对象均不变，cleanup1[]。随后立即恢复台前调度，UI及系统只读回读均为开启。此为一次测试准备，不是产品依赖，不再使用Phase57旧Desktop包。

当前Mac X055由`run_f843f6053477726ac4f89b7beba0813a`补验：真实下载等待running后，Codex电脑控制在匹配的自有Chrome窗口单击原生调试提示条“取消”。等待结束为USER_TAKEOVER／dispatched=true／effect=unknown，未知效果不重放；旧控制写入在派发前拒绝为USER_TAKEOVER／dispatched=false／effect=none。独立新Run两次间隔1秒回读，原值`Before native cancel`、effects=0且无业务down／up／click，最后关闭专用标签；原Run和读回Run均cleanup1[]。准备时的mousemove按实际记录，不当作系统静置通过证据。

Agent精确dac4ae3的核心与Browser CI均三平台success，Windows CI不替代用户真机。专用标签／三个HTTP端口／自有进程及五类活动Run已确认清理，台前调度恢复。完整候选、原Run、OS事实、CI及安全证据统一见[Phase55 §7.30](../../../docs/development/55-browser-control-v2/README.md#730-mac真实最小化与原生取消终态2026-12-04)。当前可执行补验收口；Windows真机、真实锁屏及CBM仍用户deferred，Phase55保持in_progress。纯记录变更不重新构建或部署0403，不改写历史失败，不新增公开npm或Production交付。
