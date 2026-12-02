# Agent Desktop 能力继承与验收矩阵

固定上游为 v1.4.0，Commit `43d839c169979447d3f2773193fc99e41ee7fcde`。机器可读真源为 [capability-matrix.json](capability-matrix.json)。

## 1. 计数与范围

| 范围 | 数量 | 含义 |
|---|---|---|
| 上游 CLI 变体 | 61 | 包含明确排除的 sandbox |
| 固定上游可执行 / 独立 held-input 拒绝 | 57 / 4 | 四个 Core 实现始终安全拒绝输入边沿 |
| Nexum 命令入口 | 60 | 59 个 FFI 路由与 1 个随包 skills 路由 |
| 上游 Header | 90 | 89 个生产声明与 1 个测试专用 |
| public Native / internal binding / unsupported | 41 / 46 / 2 | 生产声明的逐项分类 |
| Nexum 增补 / 最终生产导出 | 5 / 94 | 保持 ABI Major 7 |

macOS x64/arm64 与 Windows x64/arm64 是四个发行和原生验收目标。Linux 桌面适配和 Sandbox 虚拟桌面为用户明确排除项，其余真实控制能力均纳入。

## 2. CLI 逐项映射

| ID | 命令 | 上游状态 | Nexum 路由 | Batch |
|---|---|---|---|---|
| CLI-001 | `snapshot` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-002 | `find` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-003 | `screenshot` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-004 | `get` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-005 | `is` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-006 | `click` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-007 | `double-click` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-008 | `triple-click` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-009 | `right-click` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-010 | `type` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-011 | `set-value` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-012 | `clear` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-013 | `focus` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-014 | `select` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-015 | `toggle` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-016 | `check` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-017 | `uncheck` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-018 | `expand` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-019 | `collapse` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-020 | `scroll` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-021 | `scroll-to` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-022 | `press` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-023 | `key-down` | 独立输入边沿拒绝 | ad_command_execute | 允许，遵循上游限制 |
| CLI-024 | `key-up` | 独立输入边沿拒绝 | ad_command_execute | 允许，遵循上游限制 |
| CLI-025 | `hover` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-026 | `drag` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-027 | `mouse-move` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-028 | `mouse-click` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-029 | `mouse-down` | 独立输入边沿拒绝 | ad_command_execute | 允许，遵循上游限制 |
| CLI-030 | `mouse-up` | 独立输入边沿拒绝 | ad_command_execute | 允许，遵循上游限制 |
| CLI-031 | `mouse-wheel` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-032 | `launch` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-033 | `close-app` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-034 | `list-windows` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-035 | `list-displays` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-036 | `list-apps` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-037 | `focus-window` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-038 | `resize-window` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-039 | `move-window` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-040 | `minimize` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-041 | `maximize` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-042 | `restore` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-043 | `list-surfaces` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-044 | `open-system-surface` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-045 | `list-notifications` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-046 | `dismiss-notification` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-047 | `dismiss-all-notifications` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-048 | `notification-action` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-049 | `clipboard-get` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-050 | `clipboard-set` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-051 | `clipboard-clear` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-052 | `wait` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-053 | `status` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-054 | `permissions` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-055 | `version` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-056 | `batch` | 可执行 | ad_command_execute | 拒绝 |
| CLI-057 | `skills` | 可执行 | package-static-resource | 允许，遵循上游限制 |
| CLI-058 | `session` | 可执行 | ad_command_execute | 允许，遵循上游限制 |
| CLI-059 | `cursor-overlay` | 需 Session | ad_command_execute | 拒绝 |
| CLI-060 | `trace` | 需 Session | ad_command_execute | 允许，遵循上游限制 |
| CLI-061 | `sandbox` | 可执行 | 明确排除 | 拒绝 |

四个 held-input 在 Nexum 的目标是受管 Session 与 Run 级输入归属、配对和释放。上游基线拒绝行为与 Nexum 集成目标分别登记，实际成功与清理依据四目标验收证据。

## 3. 每命令验收记录

JSON 的每个纳入命令都有 acceptance，记录 SDK 入口、生成 Schema 的 JSON Pointer、所有参数/默认值/枚举/子命令、全局选项、必验场景，以及每目标 Headless/Headed 状态。参数 Schema 来源与 SHA-256 位于 acceptanceContract。Schema 发生变化时同步刷新登记。

每个参数检查提供、缺省和非法输入，枚举/子命令分别跑上游实现允许的行为。静态默认值以生成 Schema 为索引，最终语义与固定 Rust parser/dispatcher 对照。macOS 当前登记为 pending。Windows 因用户确认当前无可用机器，真机验收登记为 deferred，代码和 CI 构建继续。后续只依据真实测试回填 passed、failed、blocked 或附证据的 upstream-limited。

必验场景包括 CLI/FFI 结果、实际系统状态、错误与 disposition、有界等待和取消。held-input 还验证边沿配对、Run 结束/取消/失败释放、跨 Run 归属和 Session end。详见 [验收门槛](acceptance.md)。

## 4. C ABI

[符号矩阵](ffi-symbol-matrix.md) 列出 90 个上游声明。41 项 public Native API 提供安全 typed wrapper，46 项内部 binding 经对应内存、布局和 TLS 路径验证。两个 Exact Ref API 保留 ACTION_NOT_SUPPORTED，panic-injection 测试符号不进入发行包。

| Nexum 增补 | 责任 |
|---|---|
| `ad_set_helper_directory` | 在创建 Adapter 前设置本 npm 包随附的 Helper 目录；进程级、设置后不可切换 |
| `ad_adapter_create_with_context` | 新增兼容 Adapter 创建入口，接收 session_id 与可信 agent_id；multi-agent 配置从 Session manifest 读取 |
| `ad_command_execute` | 通过共享 Rust Command Runtime 执行完整 CLI 命令；输入为版本化 JSON Request，输出为 AdCommandOutput |
| `ad_command_output_size` | 返回新增 AdCommandOutput 结构体大小 |
| `ad_command_output_free` | 释放 AdCommandOutput 中 Rust 所有的 JSON 与缓冲区 |

## 5. 生命周期与升级

所有 Rust-owned 分配匹配 Free，borrowed 指针在 owner 释放前复制，TLS 错误在产生错误的 Worker 立即读取。Native Handle 保持 Worker/Adapter/Session 归属。

每次升级固定上游重新核对命令、Header、参数、模式、权限、Helper 和许可证。未分类命令/符号与缺失验收记录阻断完成和发行声明。

当前验收优先完成 macOS，Mac 验收结果可以单独记录。Windows 真机测试延期，Phase 整体在其必验项完成前保持 in_progress。


## 6. 当前构建与交付状态

提交 `d89657aa155387701e5614f6181bfa9e06ca1f3f` 的四目标 CI 46844904892 全通过，机器可读矩阵的 ciVerification 单独记录各目标 package 与真实 Native runner 结果。Mac 正向完整参数/模式与 Windows 真实用户桌面状态继续沿各命令 acceptance，Windows 真机为 deferred。四目标本地 0.0.1 候选包 merge/verify 与 60 文件检查通过，状态 prepared。npm next、Dev 与 ChatGPT 联验待完成。[四目标 CI](https://github.com/bYiyLi/NexumAgent/actions/runs/46844904892)
