# Phase 57 · P0-0 Native FFI 最小真实 POC 验收报告

日期：2026-12-02

结论：P0-0 macOS arm64 最小真实技术链路通过，可进入 P0-1 生产集成设计与实施。

## 1. 固定基线

| 项目 | 实测值 |
|---|---|
| 上游仓库 | vercel-labs/agent-desktop |
| Tag / Commit | v1.4.0 / 43d839c169979447d3f2773193fc99e41ee7fcde |
| OS / CPU | macOS / arm64 |
| Node Host | 24.22.1 (/Users/yi/.nexum/runtime/bin/node) |
| Koffi | 3.3.8 |
| Rust / Cargo | 1.89.0 |
| 构建 Profile | release-ffi（unwind） |

终端默认 Node 22.22.0 不是本次运行时；Harness 以 Nexum Node Host 的 Node 24.22.1 执行。

## 2. 原生制品构建

- cargo build --profile release-ffi -p agent-desktop-ffi：通过。
- cargo build --profile release-ffi -p agent-desktop-macos --bin agent-desktop-macos-helper：通过。
- dylib：Mach-O arm64 dynamically linked shared library。
- Helper：Mach-O arm64 executable。
- otool -L：依赖为系统框架及系统动态库。
- 使用 release-ffi，未使用普通 --release，避免 panic=abort 破坏 FFI panic 捕获边界。

## 3. C ABI 导出审计

| 项目 | 数量 / 结果 |
|---|---:|
| Header 声明函数 | 90 |
| dylib 生产导出 | 89 |
| 缺失 | 仅 ad_test_panic_boundary（测试专用符号） |
| 非 Header 额外 ad_* 导出 | 0 |
| 测试 panic 符号进入生产 dylib | 否 |

生产动态库精确导出 Header 所需的 89 个生产函数；唯一不导出的是测试专用 panic 注入符号。

## 4. Koffi → Rust FFI → Native Adapter

在两个独立 Node Worker Thread 中通过 Koffi 加载真实 libagent_desktop_ffi.dylib：

| 验证项 | 真实结果 |
|---|---|
| ad_abi_version() | 7 |
| ad_init(7) | 成功 |
| ad_init(6) | 返回 ABI mismatch -10 |
| TLS Error 写入线程 | -10 错误保留 |
| TLS Error 另一线程 | Writer 已报错后 Reader 初始值仍为 0 |
| 成功调用后的 Last Error | 保留原错误，符合上游 errno 式生命周期 |
| ad_version + ad_free_string | 连续 1000 次成功 |
| AdDragParams | Rust size getter 48，Koffi size 48 |
| Null Adapter | 返回 -10，错误信息为 adapter is null |
| Adapter create/destroy | 成功 |
| ad_status | 返回真实 ok: true 状态 JSON |
| Rust state_root | 与父 Node Host 注入的临时目录一致 |

以上均为真实动态库调用，不是 Mock。

## 5. Node Worker 环境变量边界

父 Node Host 设置临时 AGENT_DESKTOP_HOME。Worker 内将 JS process.env.AGENT_DESKTOP_HOME 改成另一个值后：
- Worker JS 读取到修改后的 Worker 值；
- C getenv 仍读到父 Node Host 注入值；
- Rust ad_status 返回的 state_root 也等于父 Node Host 注入值。

结论：Profile 环境变量应由 Go Node Host 在启动 Worker/Native Host 前注入；不能依赖 Extension Worker 修改 JS process.env 来改变 Native C/Rust 进程环境。

## 6. Helper-only Spike

上游 macOS 辅助流程存在不同入口：Clipboard Owner 是独立 Helper；Permission Prompt、Permission Guide、Cursor Overlay 默认通过 CLI 主程序 current_exe() 启动。直接嵌入 Node Host 时，current_exe() 会错误地指向 Node。

临时 Spike 验证了：
- 一个专用 agent-desktop-macos-helper 可承接 Cursor Overlay、Permission Prompt、Permission Guide、Clipboard Owner 的环境变量 dispatch。
- 四处使用 current_exe() 的 spawn/child 路径可在 Spike 中改为统一的 HelperIdentity 显式路径。
- 复用上游 AGENT_DESKTOP_MACOS_HELPER_PATH，校验绝对路径、文件身份、目录身份与 revalidate。
- Rust 单测真实启动 Helper 后，Helper 报告的 current_exe() 是 Helper 自身路径，不是 Node。
- Permission Prompt、Cursor Overlay、Clipboard 三种非法协议请求均 fail-closed；没有打开系统 UI。

注意：Permission Guide 入口已编入 Helper dispatch，但本轮没有单独触发 Permission Guide 的 invalid-marker 子流程。生产版 ad_set_helper_directory / Helper Directory 配置尚未实现，属于 P0-1。

## 7. CLI / Shared Command Runtime 可行性

- 上游 CLI 已有 JSON → 强类型 CLI Args 的 Batch parser。
- every_cli_subcommand_is_known_to_batch_parser 测试通过。
- FFI crate 通过临时 Cargo POC 依赖 CLI Library，没有 dependency cycle；ffi_can_link_cli_package_as_shared_runtime_library_without_cycle 测试通过。
- 临时 Cargo POC 增加了一个最小 CLI Library target，并验证 FFI crate 可以无循环依赖地链接该 Library。
- 这只证明 Cargo 依赖方向可行；没有把现有 main.rs、Args、Dispatcher 模块真正抽进 Library，因此还不能证明现有 CLI 运行时代码可直接复用，也没有完成 CLI/FFI 命令 parity。

本轮只验证最小 Library 依赖方向与既有 JSON Args parser 的识别覆盖，不代表现有 CLI Runtime 已能被 FFI 复用，也不代表生产 Shared Dispatcher 已经实现。P0-1 必须先实际抽取模块并以真实 CLI/FFI 双入口测试证明无环与语义一致。cursor-overlay、sandbox、顶层 batch 需要从嵌套 Batch 限制中解耦；MCP Server/Transport 继续留在 CLI Binary；sandbox exec 必须保留原始 stdout bytes 和 exit code。

## 8. 上游回归

| 测试范围 | Passed | Failed | Ignored |
|---|---:|---:|---:|
| FFI crate（Stub Adapter） | 280 | 0 | 1 |
| CLI Binary | 255 | 0 | 0 |
| macOS crate | 963 | 0 | 1 |

macOS crate 的 1 个测试被显式过滤：a_token_whose_element_has_no_open_window_is_stale。首次完整运行时，它因当前 Mac 没有可用的 Accessibility 授权目标进程而失败（测试前置条件报错 a running process that serves accessibility）；在相同条件下跳过该权限依赖测试后，其余 963 项全部通过。没有把该项伪报为通过。

## 9. 当前限制

- 当前 macOS Accessibility 与 Screen Recording 均为 Denied；ad_check_permissions 如实返回 Denied。没有触发授权弹窗或执行真实 UI 操作。
- 仅 macOS arm64；Windows、Linux、macOS Intel 尚未构建。
- 没有完成真实桌面应用 E2E、Helper 权限 UI E2E 或跨平台 Helper 验收。
- 没有实现正式 ad_set_helper_directory、共享 Dispatcher、完整 CLI/FFI 命令 parity。
- 没有改动正式 Nexum Agent 业务代码、发布 npm、提交/推送 Git、部署或重启 Agent。

## 10. 下一阶段建议：P0-1

1. 将上游 CLI crate 拆成可被 CLI Binary 与 FFI 共用的 Library / Command Runtime；保留唯一参数解析、校验、权限预检、上下文和错误语义。
2. 由 FFI 接收 JSON command + JSON args，复用 Rust CLI Args/Dispatcher，建立 CLI 与 FFI 的全命令 parity 测试；特别处理 batch、sandbox、cursor-overlay、mcp 的边界。
3. 正式加入 Helper Directory C ABI 配置及安全校验，Helper-only 二进制纳入平台构建与 npm 包布局。
4. Go Node Host 在 Worker 启动前注入 Profile 环境；明确 Native Library 加载/卸载、Adapter/Worker 生命周期和并发约束。
5. 先完成 macOS arm64 生产接线，再扩展 Windows/Linux/Intel；分别构建、测试、验证 Helper、权限和真实桌面 E2E。
6. 最后再实现 npm Extension 包装、SDK 暴露、Skill 文档和发布流程。

P0-0 验收结论：最小真实 Native FFI 技术链路通过。可以进入 P0-1；不能据此宣称 Native FFI 已生产集成、跨平台可用或已发布。