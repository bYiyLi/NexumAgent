# Phase 57 · P0-0 Native FFI POC

这是开发期、可重复执行的 Native FFI 技术验证，不是正式 npm Extension，也不会修改当前 Nexum Agent Host。

## 运行

从 agent 仓库根目录执行，必须使用 Nexum 实际 Node Host：

    /Users/yi/.nexum/runtime/bin/node poc/agent-desktop-native/run.mjs

调试时保留临时上游 checkout 和构建产物：

    /Users/yi/.nexum/runtime/bin/node poc/agent-desktop-native/run.mjs --keep

## Harness 做什么

1. 检查 macOS arm64、Node 24.22.1、Koffi 3.3.8。
2. 检出 vercel-labs/agent-desktop v1.4.0，并校验固定 Commit。
3. 将 patches/p0-0-upstream-spike.patch 应用到临时 clone，不触碰正式仓库。
4. 使用上游 release-ffi Profile 构建真实 Rust FFI 动态库和 macOS Helper。
5. 执行 FFI、CLI、macOS crate 回归测试。
6. 对比 C Header 声明和 dylib 实际导出符号。
7. 真实启动 Helper，验证 Helper 自身身份及非法协议 fail-closed。
8. 通过两个 Node Worker Thread + Koffi 调用真实 C ABI，验证 ABI、TLS Error、内存释放、结构体布局、Adapter 生命周期和 Profile 环境变量。
9. 成功后删除临时构建目录；失败时保留目录并输出路径。--keep 可在成功时也保留。

## 前置条件

- macOS arm64。
- Nexum Node Host 24.22.1。
- Agent 仓库中的 Koffi 3.3.8。
- 已安装 Rust 1.89.0；脚本设置 RUSTUP_AUTO_INSTALL=0，不会自动安装工具链。
- Xcode Command Line Tools / macOS SDK。
- Git 与访问固定上游仓库的网络。

## 安全边界

- Rust State Root 指向新建的临时目录，不读取或修改真实 Agent Profile。
- 不请求 Accessibility、Screen Recording 或 Automation 授权。
- 不打开真实应用，不截图、不点击、不输入、不改剪贴板，不启动真实 Cursor Overlay。
- Helper 测试只发送非法协议标记或 POC 自识别标记；非法请求必须 fail-closed。
- Spike Patch 仅应用在临时上游 clone，不是生产补丁，也不会随 npm 发布。
- 当前只验证 macOS arm64；Windows/Linux、macOS Intel 和真实桌面 E2E 属于后续阶段。

## 文件

- run.mjs：固定检出、Patch、构建、测试、ABI 导出审计、Helper 与 Worker 编排。
- worker.mjs：真实 Koffi C ABI 调用。
- patches/p0-0-upstream-spike.patch：Helper-only 和 CLI Library 链接 Spike，仅用于临时验证。
- poc-report.md：本轮真实测试结果、限制和 P0-1 入口。

## 状态

2026-12-02：Harness 已在 Nexum Node Host 24.22.1 上端到端成功运行一次。详见 poc-report.md。