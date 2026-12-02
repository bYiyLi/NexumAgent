# Agent Desktop 生命周期与资源合同

## 1. 生命周期边界

| 对象 | 所有者 | 创建时机 | 释放时机 |
|---|---|---|---|
| Extension Instance | Nexum Extension Registry | package 启用 | 停用、换版、Agent 退出 |
| Native Runtime | Extension Instance | 工厂初始化 | Extension Dispose |
| Native Worker | Native Runtime | Worker Pool 初始化 | Runtime Dispose |
| Koffi Library Handle | 单个 Native Worker | Worker 启动 | Worker 退出 |
| AdAdapter | 单个 Native Worker + Session | 选定 Session 后 | Session 结束、Worker/Extension 退出 |
| Native Handle | 创建它的 Native Worker | findExact/resolve | 同 Worker 释放或 Adapter 销毁 |
| Session | Agent Desktop State Root | 默认 Session 启动或用户显式 start | 显式 end / GC |
| Cursor Overlay Helper | 上游 Platform Adapter | 默认受管 Session 开启 cursor 后首个需要显示的动作，或显式启用 Overlay | Overlay disable、Session end、Helper 故障 |
| macOS Permission Helper | 上游 Platform Adapter | 用户显式 request/guide | 请求完成或超时 |
| Native Library/Helper 文件 | npm 包 | package install | package remove/update（按通用维护流程） |

Worker 和 Helper 都不属于新的独立 Daemon。Native Worker 是 Node Host 内部线程；Helper 是上游固定平台功能所需的短期/Session-scoped 子进程。

## 2. 初始化顺序

1. Nexum 按现有 Extension 流程确认包身份、版本、静态 metadata、启用状态与 API version。
2. 调用 `createExtension(host)` 时只创建冷 Runtime 对象；模块 import 不启动 Native Worker、不加载 FFI、不创建 Session 或 Helper。
3. 根据 `process.platform` / `process.arch` 选择四目标；拒绝未登记目标，不回退到其他平台二进制。
4. 读取 Native Manifest，校验上游 Commit、Nexum Patch Version、ABI Major、文件路径、文件大小和 SHA-256。
5. 校验 Helper 文件在包内真实路径，拒绝路径逃逸、符号链接替换和 Hash 不符。
6. 调用 `ad_set_helper_directory` 配置 Helper-only binaries 目录；设置必须发生在创建 Adapter 之前，且进程内不可切换。
7. 通过 `host.resources.register` 先登记冷 Runtime ManagedResource，使初始化失败也沿公共资源流程回收。
8. 启动初始 2 个 Native Worker。每个 Worker 在线程内加载 Koffi 与 Native Library，检查 `ad_abi_version() == 7`，执行幂等 ABI 检查 `ad_init(7)`，并验证所有被使用 struct 的 Size Getter。
9. 每个 Worker 先创建 stateless Adapter，启动默认 cursor=true/no-trace Session 后按需创建 Session-bound Adapter，绑定可信 Agent ID。
10. Worker 向 Runtime 回报 ready；所有必需 Worker、Adapter 和 Helper 配置均就绪后，才注册/发布 Extension 方法表。
11. Resource 的 `closed` 只在 Native Worker、Adapter、Session 资源和本包 Helper 确实关闭后完成。

没有可操作桌面窗口不是初始化失败；Native Library 缺失、Hash/ABI 不匹配、Helper 路径无效、平台不支持或 Adapter 初始化失败必须明确失败，不能发布半就绪方法表。

## 3. Session 与 Agent 身份

- 默认创建 cursor=true、no-trace 的 Extension-owned Session，供该 Agent Profile 的后续 Run 复用。用户可通过现有 Overlay disable 关闭显示。
- Session ID 是 Snapshot Refmap/Trace 的命名空间；不跨 Agent Profile 共享。
- Extension 可通过 `session start/list/end/gc` 管理其他 Session；显式 sessionId 只能访问当前 `AGENT_DESKTOP_HOME` 下的 Session。
- `agentId` 从可信 `host.context.agentId` 读取；AI 输入不允许覆盖。
- Multi-Agent 是 Session manifest 中的配置。Adapter 只接收 Session ID 和 Agent ID；不再额外传一个可能与 Session 状态冲突的 `multiAgent` 布尔值。
- 对同一 Session/Agent，Native Worker 按需创建 Adapter；Session end 前先停止新调用、等待该 Session 的在途 FFI 调用，再销毁对应 Adapter。
- Session GC 只能删除上游判定为可回收的 Session；不得绕过活跃 Adapter 的 SessionLivenessLease。

## 4. 每次 Invocation

1. Extension 方法接收 Nexum `Invocation`，检查 signal、deadline、输入 Schema 和当前 Session。
2. 将命令转换为 `AdCommandRequest`；命令名和参数严格校验，不拼接 shell 字符串。
3. Native Runtime 从有界 Worker Pool 选择 Worker；每个 Worker 使用自己的 Adapter 和 Koffi 函数对象。
4. Koffi 在该 Worker 线程执行同步 FFI；若返回错误，必须在同一 Worker 线程立即读取 `ad_last_error_*`，不能把 TLS 错误读取延后到另一个线程。
5. 对所有 Rust-owned 字符串、列表、ImageBuffer、ActionResult、CommandOutput 执行确定的 Free；复制借用数据后才能释放其 owner。
6. 将结果规范化为普通 JS 数据、Nexum Output Intent 或 Transfer；不向调用方泄露原生指针。
7. 结束本次 Invocation 的临时引用和缓冲区；Adapter、Session、Worker Pool 等 Extension 共享资源不随单次 Run 结束。

## 5. 阻塞、取消和未知结果

- Native Worker Pool 初始为 2；Pool 是有界执行资源，不另建全局 Run Queue。
- `ad_wait` 等同步 FFI 会占用调用 Worker；上游命令自己的 timeout 与 Nexum 外层 deadline 分开管理。
- 进入 Native FFI 前的排队任务可安全取消；一旦进入同步原生调用，不能假设 JS AbortSignal 能中断 Rust/OS 调用。
- 已派发调用在 Nexum Run 取消后仍可能完成。Extension 停止发布迟到结果，但保留原关联和 effect=unknown 语义；不得自动重放点击、提交或输入。
- Worker 仍在 FFI 内时，不得销毁其 Adapter、Library Handle 或 Koffi callback；Pool slot 只有在 Native 调用真正返回后才能释放。
- 需要更长时间的命令使用上游自身 timeout；若超过 Extension/Host 观察期限，报告 stopping/unknown，不伪造 closed。
- Native Handle 只能在创建它的 Worker 上使用和释放；跨 Worker 只传 Snapshot Ref 或普通 JSON。

## 6. Helper 生命周期

### Helper Directory

Extension 从包内 Native Manifest 解析 Helper 目录并调用 `ad_set_helper_directory`。Native FFI 不得使用 Node Host 的 `current_exe()` 作为 Helper。目录只设置一次；包更新若 Helper 路径改变，沿 Extension busy/restart 规则生效。

### macOS

- 权限 Prompt/Guide Helper 只由用户显式 `permissions --request/--guide` 启动。
- Cursor Overlay Helper 由 Overlay enable/start 管理。
- Session end/Overlay disable 后确认辅助窗口和子进程关闭；Agent 崩溃时 Helper 必须检测父进程失效并退出。

### Windows

- Cursor Overlay Helper 使用随包提供的 `agent-desktop.exe` helper-only binary；保持上游 image identity 校验，不得启动 Node Host。
- Helper 仅响应上游 Overlay child 协议；Overlay disable/Session end 后确认退出。

## 7. Extension Dispose

1. 关闭 Native Runtime 的新调用入口。
2. 取消尚未派发的队列项；等待已进入 FFI 的调用完成或到达有界停止观察期限。
3. 停止/结束 Extension-owned Session，清理 Cursor Overlay、Trace writer、临时 Native Handle 和 Session-bound Adapter。
4. 关闭 Helper；等待真实退出。Helper 未确认退出时保留 stopping 状态，不报告成功。
5. 销毁所有 Adapter；每个 Adapter 只由其所属 Native Worker 管理。
6. 释放 Koffi Library Handle 和 Worker Pool。
7. 等待 Resource.closed；只有全部受管资源真实关闭后才标记 Extension disposed。


## 8. 升级、卸载与 Agent 重启

- npm 包安装/更新/移除和 Extension enable/disable 继续走现有通用 Maintenance API。
- 活跃 FFI 调用、Session 或 Overlay Helper 占用期间，维护操作必须按公共 Extension busy 语义处理。
- 新版本不能可靠替换 ESM/Native Library 缓存时，按现有 Node Host restart-required 流程处理；不清模块缓存伪装热替换。
- 正常 Agent 退出时调用 Dispose；异常退出时 OS 关闭 Node Worker，Helper 必须检测父进程消失并退出。
- 新 Boot/Extension Instance 不恢复旧 Native Handle、Worker Promise、Session Lease 或待执行动作；重新建立 Adapter/Session，历史 Trace 保留。
- 不修改 Agent Desktop 以外的 Extension 生命周期，不增加 Browser/其他包的专用 Host Hook。

## 9. 必须验证的竞态

- 并发首次初始化只创建一个 Native Runtime/Helper Directory 配置；
- Session start/end 与在途调用竞争；
- Worker 正在 wait 时取消、停用和 Host 退出；
- Adapter destroy 与在途调用；
- Native Handle 跨 Worker 误用；
- Helper spawn 成功但 Parent 启动/注册失败；
- Overlay disable 与 Helper 晚到启动；
- Helper 进程在 Extension update/remove 后不遗留；
- Worker Pool 满载、单 Worker 长 wait 和超时；
- 任何状态未知时不伪造 closed、不重放原生动作。

## 10. HeldInputScope

Run 首次按住键或鼠标前，通过 Invocation resources 登记受管 HeldInputScope。ledger 记录 Session、Run、输入标识、派发状态和匹配的释放操作。key-up/mouse-up 只清除本 Run 持有的输入。正常结束、取消或失败按逆序释放，未知派发结果保留诊断并执行有界释放。Session end 提供最终清理保护。同一 Session 内输入持有互斥，其他 Run 不得释放不属于自己的输入。

固定上游的四个命令拒绝独立输入边沿，Nexum 的管理接线与系统输入能力必须经过真实测试才可记为支持。各目标待验收状态保留在能力矩阵。

## 11. Cursor Overlay 的展示与关闭

Session 的 Overlay 配置复用 label、色彩、大小、ripple 和 highlight。动作使用已核验的目标位置驱动展示，按上游 renderer 到达确认与有界超时执行。Session end/Overlay disable 应移除本 Session 的显示并确认 Helper 结束。

Headless 下，动作应保留用户系统指针与前台应用。Headed 仍使用上游显式物理输入合同，Windows renderer 在该模式受抑制。Overlay enable 返回结果、控件动作到达、画面可见、系统指针/前台稳定和 Helper 真实退出分别作为验证点。
