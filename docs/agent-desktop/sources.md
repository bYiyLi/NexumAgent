# Agent Desktop 来源与证据

## 1. 固定上游

| 来源 | 固定值 | 用途 |
|---|---|---|
| Repository | `https://github.com/vercel-labs/agent-desktop` | 上游 Rust 桌面自动化 |
| Tag | `v1.4.0` | 固定版本 |
| Commit | `43d839c169979447d3f2773193fc99e41ee7fcde` | 本轮源码核对基线 |
| License | Apache-2.0 | 上游 Rust/CLI/FFI |
| C Header | `crates/ffi/include/agent_desktop.h` | 生产 ABI 真源 |
| FFI Crate | `crates/ffi` | `release-ffi` Native Library |
| CLI Commands | `src/cli/mod.rs`、`src/cli_args` | 61 个命令变体 |
| CLI Runtime | `src/main.rs`、`src/dispatch`、`src/batch` | 参数预检、CommandContext、命令分发 |
| Core Commands | `crates/core/src/commands` | 原生操作与命令实现 |
| Core Context | `crates/core/src/context` | Session/Agent/Headed/Wait Context |
| FFI Adapter | `crates/ffi/src/adapter.rs` | Adapter、Session Lease、平台 Adapter 构造 |
| FFI Ownership/Threading | `skills/agent-desktop-ffi/references/ownership.md`、`threading.md`、`error-handling.md` | Pointer/Free、TLS Error、并发合同 |
| CLI Sessions | `apps/docs/content/docs/sessions.mdx` | Session、Snapshot Refmap、Trace |
| CLI Batch | `apps/docs/content/docs/commands/batch.mdx` | Batch 校验、限制和执行语义 |
| FFI API Docs | `apps/docs/content/docs/ffi/api.mdx` | C ABI 类型/函数参考 |
| FFI Thread Docs | `apps/docs/content/docs/ffi/ownership-and-threading.mdx` | 线程、内存、错误 |
| Koffi | `https://github.com/Koromix/koffi` | MIT C FFI；本项目锁定 3.3.8 |

## 2. Helper 源码证据

- macOS Cursor Overlay Spawn：`crates/macos/src/system/cursor_overlay/spawn.rs`
- macOS Permission Helper：`crates/macos/src/system/permissions/permission_helper.rs`
- macOS Permission Guide：`crates/macos/src/system/permissions/permission_guide.rs`
- Windows Cursor Overlay Spawn：`crates/windows/src/system/cursor_overlay/spawn.rs`

macOS 与 Windows 这些实现证明不能把 Node Host 的 `current_exe()` 直接当作 Agent Desktop Helper。Nexum 必须提供 helper-only binaries 和显式 Helper Directory 配置。

## 3. Nexum 本地实现与接线点

| 路径 | 责任 |
|---|---|
| `internal/nativeagent/host_provision.go` | Go Node Host 进程环境、PreparedNodeHost.Config、Node Environment 过滤 |
| `internal/nativeagent/host_provision_test.go` | Node Host 环境与 Profile 路径测试 |
| `internal/agentlaunch/application.go` | Native Agent 启动与 Node Host 生命周期 |
| `agent/src/extensions/api.ts` | ExtensionHost/Invocation/MethodDefinition 公共合同 |
| `agent/src/extensions/registry.ts` | Extension Factory、namespace、资源和方法生命周期 |
| `agent/src/extensions/worker-bridge.ts` | Extension Worker 隔离与资源桥接 |
| `agent/src/extensions/worker-entry.ts` | Worker 内 ExtensionFactory、Invocation 和资源 API |
| `agent/src/runtime/modules.ts` | Node/npm 模块授权与加载 |
| `agent/packages/browser` | 可选 npm Extension 的结构、Schema、Instructions/Skills、release 参考 |
| `agent/scripts/npm-release.mjs` | npm 包版本、归档与 OIDC 发布选择 |
| `agent/.github/workflows/npm-next.yml` | npm next 发布流水线 |

注意：Go Native Agent 在 Nexum 主仓根目录 `internal/nativeagent`，不在 `agent/internal/nativeagent`。Agent TypeScript Node Host 在嵌套的 `agent/` 仓库。

## 4. 本轮真实验证证据

### Node Worker 与 C getenv

在当前 macOS arm64 环境用 Node Worker Threads + Koffi + `libSystem.B.dylib` 做真实实验：

- 父 Node 线程设置 `NEXUM_FFI_ENV_PROBE=parent-js-value`；
- Worker 内设置 `process.env.NEXUM_FFI_ENV_PROBE=worker-js-value`；
- Worker JS 读取值为 `worker-js-value`；
- 同一 Worker 调用 C `getenv()` 读取值仍为 `parent-js-value`。

因此 Extension Worker 内修改 `process.env.AGENT_DESKTOP_HOME` 不能配置上游 Rust `getenv()`；必须由 Go 在启动 Node Host 子进程时注入。

这项实验验证 Node Worker 环境变量与原生 getenv 的边界。Native 构建、ABI、Worker 与 Helper 的后续实测证据由 Phase 57 开发记录保存。

## 5. Nexum 现行设计依据

- [Agent Runtime](https://github.com/bYiyLi/Nexum/blob/main/docs/design/agent-runtime.md)：Node Host、Extension API、模块加载、Invocation、Output/Transfer 与生命周期。
- [Agent Local Storage](https://github.com/bYiyLi/Nexum/blob/main/docs/design/agent-local-storage.md)：Profile state/resources 目录归属。
- [Agent Architecture](https://github.com/bYiyLi/Nexum/blob/main/docs/design/agent-architecture.md)：Go Agent 与 Node Host 进程职责。
- [Phase 57](https://github.com/bYiyLi/Nexum/blob/main/docs/development/57-agent-desktop-automation/README.md)：实现顺序、依赖、测试和退出条件。

## 6. 许可证与供应链

- 上游 Agent Desktop Rust/CLI/FFI 按 Apache-2.0 保留 LICENSE 与 NOTICE。
- Koffi 按 MIT 保留 License。
- Rust Cargo 依赖必须生成完整第三方 License 清单；未经审查的依赖/源码不进入发行包。
- npm 包只包含 Native Library、Helper、Manifest、SDK、Instructions、Skills、Scripts、License/Notice；不包含 upstream 源码、CI 临时目录、测试数据库、日志或本机绝对路径。
- Native Manifest 固定 upstream Commit、Nexum Patch Version、ABI Major、target triple、文件 Hash/Size。
- 不在用户安装时联网下载 Rust Library/Helper。

## 7. 当前范围与输入基线纠正

2026-12-02 用户明确选择 macOS/Windows 真实设备控制，Linux 桌面适配和 Sandbox 虚拟桌面排除。上游仍记录 61 个命令变体，Nexum 交付其余 60 个入口。

四个 held-input 命令的固定版本 Core 实现经过参数与策略检查后调用 `input_hold_policy::reject`，Session 存在不会自动使它们可用。依据为 `crates/core/src/commands/key_down.rs`、`key_up.rs`、`mouse_down.rs`、`mouse_up.rs`。Nexum Run 级管理属于本轮集成目标，成功及清理能力必须另外验收。

参数和默认值从固定版本 `src/cli_args` 与生成的 `commands.generated.json` 对照，实际语义仍以上游 dispatcher/Core/平台 Adapter 为准。机器可读矩阵保留逐参数、子命令、模式和目标的 pending 记录，后续仅凭实际结果更新。

## 8. Computer Use 交互参考

2026-12-02 核对 OpenAI 公开 Computer Use 文档，采用动作后返回新观察、依据实际应用状态验证结果的交互原则。截图缩放后需要映射回环境坐标，界面内容按非可信数据处理。这些原则用于 Nexum 的 Skill 与测试用例，执行接口仍由现有 Extension/Run 提供。[OpenAI Computer Use](https://developers.openai.com/api/docs/guides/tools-computer-use)

Nexum 的具体实现检查包括 stale/ambiguous 时重新观察、应用/窗口/Surface 身份、有界等待、坐标与 DPI、派发后 unknown 不重放，以及沿现有 Run 取消或 requestInput 处理用户接管。上述要求逐项验收，不由指令文字推定已实现。

## 9. 虚拟光标与后台输入依据

固定上游 CONCEPTS 的 Interaction Policy、Agent Cursor Overlay 和 Headless Ref Action 定义了展示与输入的边界。Overlay 由已验证目标驱动，可展示 label、ripple 和目标轮廓，继承 Session 配置。Headless 使用语义可访问性动作，Headed 允许声明的前台与物理输入，Windows renderer 在 Headed 输入期间抑制显示。Overlay 本身保持 OS 指针与输入派发策略。[固定 CONCEPTS](https://github.com/vercel-labs/agent-desktop/blob/43d839c169979447d3f2773193fc99e41ee7fcde/CONCEPTS.md)

OpenAI 的 2026-04-16 产品说明公开描述 Mac 上的自有光标及多个 Agent 后台工作。当前 Computer Use 用户文档说明 Windows 在活动桌面执行并使用前台输入。这些公开行为作为产品交互参考，Nexum 的实际语义和平台承诺以本项目采用的上游实现与真实验收为准。[Codex 产品说明](https://openai.com/index/codex-for-almost-everything/) · [Computer Use 用户文档](https://learn.chatgpt.com/docs/computer-use)

Mac 后台 fixture 实测报告 `nexum-phase57-headless-desktop-acceptance-2.json`，SHA-256 为 `c5d2c40aafffeb15a60a9d99e8f5f649be62cbe75ec14bbf235c6e464716a371`，其中不干扰性通过。其后由最新 Overlay 专项报告补充显示器 PNG 与 Helper 启动/退出证据，Overlay 像素身份仍待验收。测试入口为 `packages/agent-desktop/test/desktop.acceptance.mjs`，fixture 从系统读取前台 PID 和物理指针。


最新 Overlay 专项报告 `nexum-phase57-overlay-acceptance.json` 完成于 2026-12-02 16:13 上海时间，SHA-256 为 `beaeae3e51cd0d77f2dc6effd6c58cb74e1070ac196d9038520f9214c0da58b8`。该报告中不干扰性、原生显示器 PNG 和实际 Helper 启动/退出通过，CLI 窗口截图失败、Overlay 像素身份 blocked。

Native fixture 后续报告 `nexum-phase57-native-fixture-acceptance-final.json` 的 SHA-256 为 `8a12bf253b66c36393e9bd23b83a4f6af9a43730f91cf13b10f5d670c00110e7`。Native fixture 生命周期、20ms wait 和原生显示器截图通过，原生窗口截图与 Headless 通知读取仍记录失败，整体报告保留未通过状态。


最新完整 Mac Headless 报告 `nexum-phase57-mac-headless-final.json` 完成于 2026-12-02 16:42 上海时间，SHA-256 为 `4e49803e8556f5d47c50db384ab6985cfdd32f604f06c2b16d8679c9ebec9f73`。实际使用 Node `v24.22.1`、Koffi `3.3.8`、上游 Commit `43d839c169979447d3f2773193fc99e41ee7fcde`，Library SHA-256 为 `befaebdfac2eb00934c36dd9c3c9998cdee2c96b0b3edf43fcd002f13582a53b`。报告未记录完整源码 Commit，不能用随后推送的候选 SHA 代替运行源码身份。

该次 98 项场景中 68 passed、30 blocked、0 failed。Overlay 像素、真实动作、不干扰和 Helper 回收通过，CLI/Hosted/Native 窗口截图通过。此前截图失败诊断为 Stage Manager 将测试窗口折叠成缩略图，修正 fixture 的 NSWindow collectionBehavior 后复验通过。修正位于测试 fixture，产品控制实现保持其既有执行路径。


## 10. 四目标 CI 最终证据

已回读提交 `d89657aa155387701e5614f6181bfa9e06ca1f3f` 的 CI Run 46844904892 和四个 job 日志，整体与各 job 均 completed/success。Windows x64/arm64 包检查各 23 passed，Mac x64/arm64 各 22 passed、1 条件跳过。各目标真实 Native runner 均 5 passed、0 failed、0 skipped。Native API 纯逻辑测试数为 8。[四目标 CI](https://github.com/bYiyLi/NexumAgent/actions/runs/46844904892)

用户随后确认默认显示 AI 光标，默认受管 Session 使用 cursor=true/no-trace，继续 Headless。此前实测报告的 Overlay 为显式启用。默认开启变更已通过真实 Native runner 回归，5/5 passed、0 skipped，约 2160ms。session.json 证实 trace=off、cursor_overlay.enabled=true，显式 disable 后 status 保持关闭，end 后 status 重建开启 cursor 的默认 Session，dispose 后新 Session 已有 ended_at。Windows 真机、npm/Dev/ChatGPT 交付状态保持各自验收记录。


默认 cursor 回归使用 `tools/test-native.mjs` 的单并发模式 `--test-concurrency=1`，真实 Native runner 5/5 passed、0 skipped。验证 `Extension default Session enables the presentation cursor, preserves explicit disable, and closes` 中的 Session manifest、disable/status、end/status 重建与 dispose 结束事实。该后续变更尚待新源码提交，四目标 CI 已通过结果仍绑定 d89657aa。

四目标资产已下载、merge/verify 成功，本地 0.0.1 候选包校验日志记录 `Verified @nexum-hub/agent-desktop@0.0.1: 60 files`。日志 SHA-256 为 `f956aba2b0ae7bcec79b86b8f53e9fb18e32eb468661d7ec2a5466f47403d65b`，状态 prepared，尚未 npm 发布。
