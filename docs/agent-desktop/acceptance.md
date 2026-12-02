# Agent Desktop 开发与验收门槛

本文件定义 Phase 57 完成条件。当前实施进展与已执行证据由主仓 Phase 57 记录，每项能力的四目标状态由 [能力矩阵](capability-matrix.json) 记录。

## 1. 固定基线与计数

- 上游 v1.4.0，Commit `43d839c169979447d3f2773193fc99e41ee7fcde`，61 个 CLI 变体。
- 用户明确排除 Sandbox 虚拟桌面，Nexum 提供 60 个命令入口，其中 59 个走 FFI、`skills` 读取随包资源。
- macOS x64/arm64、Windows x64/arm64 四个目标逐项验收。
- Header 有 90 个符号，89 个生产声明分为 41 项 public Native、46 项 internal binding、2 项上游 unsupported。追加 5 个 Nexum 符号后发行库共 94 个生产导出。
- 固定上游的四个 held-input 实现始终安全拒绝独立边沿。Nexum Run 级输入能力须分别验证成功与结束/取消/失败释放，不能仅用 Session 存在推断输入已生效。

## 2. 逐命令行为验收

每个纳入的命令、子命令、影响行为的参数和输入模式都有登记项。对四目标分别运行固定上游 CLI 与 Nexum SDK，在可复现的相同初始状态和测试应用上比较。

每项检查覆盖参数/默认值、正常结果、真实系统或控件状态、错误码与 disposition。平台或模式受限时附固定源码或实际上游错误证据。`pending`、`blocked`、`failed`、用户明确延期的 `deferred` 与条件跳过均保留原状态。

| 能力组 | 必验结果 |
|---|---|
| Snapshot/Find/Get/Is | 应用/窗口/Surface 范围、筛选、深度、根引用、属性、歧义和过期引用 |
| 控件动作 | 单/双/三/右击、输入/设值/清空、聚焦/选择、勾选/切换、展开折叠、滚动与定位 |
| 键鼠 | 组合键、hover、drag、坐标移动/点击/滚轮、modifier、按住输入的配对与清理 |
| 应用与窗口 | 启动/关闭、列表、精确身份、聚焦、缩放/移动/最小化/最大化/恢复、多显示器 |
| Surface/通知 | 支持的每种系统界面、通知列表/动作/单条及批量关闭，真实系统状态读回 |
| Clipboard | 上游支持的文本、图片、file URLs、auto/format 选择、写入/清空与真实读回 |
| Screenshot | 屏幕/窗口范围、PNG 解码和像素、标准 Run 图片交付、权限失败 |
| Wait/Batch | 时间/selector/event 等支持条件、timeout、stop-on-error、顺序结果与部分失败 |
| Session/Overlay/Trace | start/end/list/gc、无 Trace 默认、显式 Trace、show/export、Overlay 可见状态和清理 |
| Status/Permissions/Skills | 真实 Profile/Session、分权限状态、显式请求/引导、固定随包资料 |

Batch 禁止嵌套和 cursor-overlay，其他限制继承上游。Hosted 层拒绝 Sandbox 入口及 Batch 内绕入路径。

## 3. Native ABI、内存与线程

- Koffi 3.3.8 在受管 Node 24.22.1 真实加载库，ABI Major、`ad_init(7)`、所有 struct 大小/字段偏移一致。
- 41 项 public Native API 逐项有安全 typed wrapper 和操作结果。46 项内部 binding 通过对应 owner 生命周期、错误或布局路径验证。
- 两个 Exact Ref 函数保持 `ACTION_NOT_SUPPORTED`，生产库无 `ad_test_panic_boundary`。
- Header、生成 binding、实际导出与 Manifest 一致，94 项生产导出逐项可复核。
- Rust-owned string/list/tree/action/image/output 逐项匹配 Free，borrowed 数据在 owner Free 前复制。
- TLS 错误在调用 Worker 立即读取，Native Handle 只在创建它的 Worker/Session 使用和释放。
- Log callback 默认关闭，任何 JS callback 启用都需要先有跨 Worker 线程测试证据。

## 4. Profile 与生命周期

Go 从核验过的 Profile 向受支持平台 Node Host 注入 `AGENT_DESKTOP_HOME`，过滤外部继承值。npm/pnpm 安装进程的环境不获得 Desktop State Root。Production、Development 和不同隔离 Profile 互不串目录。symlink、非目录、owner/权限错误按真实安全规则拒绝。

每个 Worker/Adapter 的创建、阻塞、排队、取消、退出和异常退出分别测试。排队取消确认 `not_delivered`，派发后无法确认结果时保留 `unknown`，动作不得自动重放。Library/Adapter 只在原生调用实际结束后销毁。

四个按住输入命令在派发前登记 Run 级 HeldInputScope，按 key-up/mouse-up 更新 ledger，Run 正常结束、失败、取消时逆序释放。同 Session 的不同 Run 不能释放彼此输入，unknown 结果保留诊断并做有界释放。

macOS Prompt/Guide、macOS/Windows Overlay Helper 分别测试正确程序、身份校验、非法协议拒绝、正常退出、Session/Extension 结束与父进程崩溃回收。`closed` 仅在实际资源已关闭时完成。

## 5. Agent Host 与 ChatGPT 联验

当前先完成 macOS 实测。Windows 因暂无可用真机，其真机验收延期，代码和 CI 构建继续。Mac 验收结果单独登记，整体 Phase 在 Windows 必验项完成前保持 in_progress。

在隔离 Development Profile 回读 `server_url` 后执行。通过通用 Maintenance 入口完成候选包安装、启用、停用、版本更新、重新启用和移除，检查 busy/restart-required 与真实版本。

`agent.open` 应发现 namespace、Instructions、Skills 和完整 Schema。Chrome 中的 ChatGPT 账号选中 Nexum Dev，分别在 Mac 和 Windows 测试窗口完成 Snapshot → Find → Action → Wait → Verify，回读控件状态、截图和 Trace 文件，追加取消后清理验收。

OpenClaw 承载 Dev 服务，Mac/Windows 设备执行各自真实桌面控制。设备或权限不可用时保留具体待验收项。

## 6. 门禁与发行

- Agent `pnpm check`、Desktop 包检查、Go Node Host 集成、Rust 命令对照与内存/线程测试通过。
- 四目标 Library/Helper 实际构建、原生加载、Hash 与架构验证通过。
- 实际 npm tarball 包含四目标资产、Manifest、License/Notice、SDK、Instructions、Skills，干净安装可直接加载。
- 定向提交/推送 Phase 57，核对 Agent 子仓与主仓引用，CI 对实际提交有结果。
- 发布仅选择 `@nexum-hub/agent-desktop` 的 `next` 候选，回读 Registry version、dist-tag、Integrity 和 tarball。
- 逐项矩阵、真实桌面、生命周期和 Dev 联验均有可复核证据，P0/P1 问题已修复，文档与实际制品一致后才记录 Phase 完成。

## 7. AI 虚拟光标专项

Mac/Windows 复用上游 Overlay，分别验证 label、动作目标位置、ripple、目标 highlight、显示开关与 Session 结束。配置成功后检查真实可见像素，动作后检查控件结果，关闭后检查对应 Helper 实际退出。

后台不干扰性使用系统侧读回证明。对同一测试控件操作前后比较实际系统指针位置与前台应用 PID，同时确认控件状态已改变。用户同时移动鼠标或切换前台造成变化时保留不可归因状态，不能把并发用户操作归因给 AI。

当前 Mac arm64 最新完整 Headless 报告 `nexum-phase57-mac-headless-final.json` 中，后台点击不干扰、显示器/窗口 PNG、Overlay 颜色像素、实际 Helper 启动/退出均通过。目标区域配置颜色像素从基线 0 增至 446，动作后控件状态发生预期变化，物理指针与前台 PID 保持相同。全部 label/ripple/highlight 外观参数与不同遮挡条件仍需逐项验收。Windows 真机专项依用户决定延期。

该报告共 98 项场景，68 passed、30 blocked、0 failed。60 个命令的已执行场景汇总为 33 passed、27 blocked。参数/模式完整门槛继续保持 pending，blocked 包括当前用户正在使用桌面的物理输入与前台操作、剪贴板、系统界面与通知正向场景。


## 8. 当前门禁与剩余交付

提交 `d89657aa155387701e5614f6181bfa9e06ca1f3f` 的 CI Run 46844904892 四目标全部 completed/success。Windows 包检查各 23/23 passed，Mac 各 22 passed、1 项 Windows ACL 条件跳过，各目标真实 Native runner 5/5 passed，Native API 纯逻辑测试 8 项。[四目标 CI](https://github.com/bYiyLi/NexumAgent/actions/runs/46844904892)

Mac Headless 实际场景为 33 个命令 passed、27 blocked，Windows 真机 deferred。默认开启变更已通过真实 Native runner 回归，5/5 passed、0 skipped，约 2160ms。session.json 证实 trace=off、cursor_overlay.enabled=true，显式 disable 后 status 保持关闭，end 后 status 重建开启 cursor 的默认 Session，dispose 后新 Session 已有 ended_at。此前真实 Overlay 报告使用显式 cursor，默认初始化回归单独记录。四目标本地 0.0.1 候选 tarball 已通过 merge/verify 与 60 文件检查，处于 prepared。npm next、Dev 维护生命周期和 Chrome ChatGPT 联验尚待交付。整体 Phase 仍为 in_progress。
