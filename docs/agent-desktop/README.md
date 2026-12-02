# Nexum Agent Desktop

状态为**实施和验收中**。当前先完成 Mac 实测，Windows 代码与 CI 构建继续，真机测试因暂无设备按用户决定延期。四目标构建与原生 CI 已通过，真实用户桌面和交付验收仍按逐项状态推进。当前代码包含共享 Rust Runtime、平台 Helper、Node Worker 与可选扩展。逐项结果由 [Phase 57 开发计划](https://github.com/bYiyLi/Nexum/blob/main/docs/development/57-agent-desktop-automation/README.md) 记录。

Nexum Agent Desktop 将上游 Rust 桌面控制引擎通过 Koffi 接入现有 Node Host。AI 在受管 Run 中观察用户真实设备的桌面、定位控件、执行动作、等待并核对结果，使用现有 Output/Transfer 交付截图、Trace 和文件。

## 1. 固定基线与交付范围

| 项目 | 冻结值 |
|---|---|
| 上游 | `vercel-labs/agent-desktop` v1.4.0 |
| Commit | `43d839c169979447d3f2773193fc99e41ee7fcde` |
| License | Apache-2.0 |
| ABI Major | 7 |
| Node Host / Koffi | 24.22.1 / 3.3.8 |
| npm / namespace | `@nexum-hub/agent-desktop` / `desktop` |
| 发行目标 | macOS arm64/x64、Windows arm64/x64 |
| Native Worker Pool | 初始 2 个 Worker |

用户明确选择控制真实设备，Phase 57 交付 macOS 和 Windows 桌面控制。Linux 桌面适配与 `sandbox` 虚拟桌面记为明确排除项。其余上游真实桌面能力逐项对齐，并遵循各平台和输入模式的实际限制。

- 固定上游有 61 个 CLI 命令变体。Nexum 保留 60 个入口，其中 59 个经 `ad_command_execute`，`skills` 读取随包资料。
- 固定上游四个 held-input 命令经过参数/策略检查后拒绝独立输入边沿。Nexum 的 Run 级输入管理属于本 Phase 的集成目标，实际可用性以测试记录为准。
- C Header 有 90 个函数声明，其中 89 个生产声明、1 个测试专用声明。生产声明分为 41 项 public Native API、46 项内部 binding 和 2 项上游明确 unsupported。
- Nexum 追加 5 个生产符号，发行库应有 94 个生产导出，`ad_test_panic_boundary` 不进入发行包。

逐项入口、参数、模式、平台和待验收记录见 [能力矩阵](capability-matrix.md) 与 [机器可读矩阵](capability-matrix.json)。

## 2. 架构合同

Rust 共用命令 Runtime 负责解析、预检和平台分发，CLI 与 FFI 使用同一实现。Koffi 在 Native Worker 线程同步调用 FFI，读取同线程 TLS 错误并释放 Rust 分配。Node Host 管理 Extension、Run、Session、资源和结果。

默认 Headless。只有用户明确要求前台或物理输入时使用 Headed。OS 负责 Accessibility、Screen Recording、Automation 与 Windows UIA 的权限及交互桌面限制。

Go 在启动受支持平台的 Node Host 前，将可信状态路径注入 `AGENT_DESKTOP_HOME`。

```text
<AgentProfile>/state/agent-desktop
```

Extension Worker 的 JS `process.env` 修改不能替代父进程环境。macOS 权限与 Overlay Helper、Windows Overlay Helper 从经过 Manifest 校验的包内目录启动。

## 3. 文档导航

| 文档 | 责任 |
|---|---|
| [architecture.md](architecture.md) | 组件、依赖方向、公共接口和授权边界 |
| [lifecycle.md](lifecycle.md) | Worker、Adapter、Session、Run 输入与 Helper 回收 |
| [ffi.md](ffi.md) | C ABI、Koffi 内存与线程合同 |
| [sdk.md](sdk.md) | 命令入口、Native API、Schema、错误与交付 |
| [platforms.md](platforms.md) | 四目标、权限、Helper 和平台差异 |
| [capability-matrix.md](capability-matrix.md) | 上游 CLI 与 Nexum 路由映射 |
| [capability-matrix.json](capability-matrix.json) | 每命令与每目标的验收记录 |
| [ffi-symbol-matrix.md](ffi-symbol-matrix.md) | C ABI 公开/内部/不支持/测试符号清单 |
| [acceptance.md](acceptance.md) | 逐项行为、生命周期与发行门槛 |
| [sources.md](sources.md) | 固定上游源码和 Nexum 接线依据 |

## 4. AI 可视光标

Mac/Windows 复用上游 Session Cursor Overlay 显示 AI 动作目标、label、点击 ripple 和目标 highlight。Headless 默认通过平台可访问性语义执行，保留用户系统指针与前台应用。默认受管 Session 开启展示，沿现有 disable 可关闭，显示、动作效果、不干扰性和 Helper 回收分别验收。当前 Mac 后台控件动作、系统指针/前台稳定性、显示器/窗口 PNG、Overlay 配置颜色像素和对应 Helper 启动/退出检查通过。最新 Headless 场景为 68 passed、30 blocked，物理模式和完整参数范围继续逐项验收。


当前四目标 CI 对提交 `d89657aa155387701e5614f6181bfa9e06ca1f3f` 全通过，Windows 真机验收仍 deferred。四目标本地 0.0.1 候选包已汇总校验，60 个文件，处于 prepared。npm next、Dev 与 ChatGPT 联验尚待交付，Phase 保持 in_progress。[四目标 CI](https://github.com/bYiyLi/NexumAgent/actions/runs/46844904892)
