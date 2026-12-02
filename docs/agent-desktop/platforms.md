# macOS 与 Windows Native 支持矩阵

## 1. 发行目标

| npm target | Rust target triple | 系统/架构 | 最低支持 | Library |
|---|---|---|---|---|
| `darwin-arm64` | `aarch64-apple-darwin` | macOS Apple Silicon | macOS 13+ | `libagent_desktop_ffi.dylib` |
| `darwin-x64` | `x86_64-apple-darwin` | macOS Intel | macOS 13+ | `libagent_desktop_ffi.dylib` |
| `win32-arm64` | `aarch64-pc-windows-msvc` | Windows ARM64 | Windows 10 1809+ | `agent_desktop_ffi.dll` |
| `win32-x64` | `x86_64-pc-windows-msvc` | Windows x64 | Windows 10 1809+ | `agent_desktop_ffi.dll` |

Phase 57 的平台范围由用户选择为 macOS 和 Windows。每个目标分别构建、装载和验收，平台限制使用实际上游结果。Linux 桌面能力与 Sandbox 虚拟桌面记录为明确排除项。

## 2. Helper

| 系统 | 随包程序 | 用途 | 回收条件 |
|---|---|---|---|
| macOS | `agent-desktop-macos-helper` | 权限 Prompt/Guide、Cursor Overlay、平台所需 Clipboard 辅助协议 | 请求结束、Overlay disable、Session end、父进程失效 |
| Windows | `agent-desktop.exe` helper-only binary | Cursor Overlay | Overlay disable、Session end、父进程失效 |

Helper 仅接受上游固定协议。普通桌面命令由 Native Library 在 Node Host 内执行。Node Host 的 `current_exe()` 指向 Node，因此 Helper Directory 必须显式配置。

扩展先验证包内目录、文件身份、大小与 SHA-256，再加载库并调用 `ad_set_helper_directory`。Rust 再次验证 Helper Directory。路径设置在 Adapter 创建前完成，同一进程只接受同一路径的幂等重设。

## 3. 权限与平台能力

macOS 的 Accessibility、Screen Recording、Automation 按具体操作检查。`permissions` 默认只读，明确调用 `request` 或 `guide` 才显示系统提示。缺少权限时保留系统拒绝及恢复建议。

Windows 使用 UI Automation，目标应用与 Agent 需要可操作的交互用户桌面会话。窗口、通知和系统界面能力受目标应用的 UIA 实现与系统权限限制。Overlay Helper 保持上游 image identity 校验。

Headless/Headed 分别验证。某一模式或平台的拒绝只有在固定上游同样拒绝且有证据时才记为平台限制。编译、空桌面返回或配置中的 capability 字段不能证明真实控制操作。

## 4. 资产与验收

```text
native/
  manifest.json
  darwin-arm64/
    libagent_desktop_ffi.dylib
    agent-desktop-macos-helper
  darwin-x64/
    libagent_desktop_ffi.dylib
    agent-desktop-macos-helper
  win32-arm64/
    agent_desktop_ffi.dll
    agent-desktop.exe
  win32-x64/
    agent_desktop_ffi.dll
    agent-desktop.exe
```

每项目标记录 upstream Commit、Patch Version、Rust triple、Node/Koffi 版本、Library/Helper 路径、大小和 SHA-256。固定源码加可审查 Patch 构建，FFI 使用 `release-ffi`，npm 安装直接使用包内制品。

原生验收分别记录 OS build、CPU、交互 Session、系统权限、测试命令、实际状态和回收结果。Windows ARM64 与 macOS Intel 必须使用各自目标证据。待验收项保留在 [能力矩阵](capability-matrix.json)。

当前实测优先完成 macOS。Windows 代码和 CI 构建继续，真机桌面测试按用户决定延期。延期记录为 deferred，等待设备具备后逐项回填。

## 5. 虚拟光标与输入策略

Mac/Windows 的 AI 可视指示复用上游 Agent Cursor Overlay，支持 Session label、点击 ripple 与目标 highlight。默认 Headless 允许平台支持的可访问性语义动作，并保持用户系统指针与前台应用。默认受管 Session 开启 Overlay，沿现有 disable 可关闭，显式 Session 配置继续遵循上游。输入策略仍由 Headless/Headed 决定。

上游 Windows Overlay 仅随 Headless 语义动作显示，Headed 输入期间抑制 renderer。macOS 与 Windows 仍需各自证明渲染、动作目标、不干扰性和 Helper 回收。用户要求不争用真实鼠标时，语义路径不足按上游策略拒绝并报告限制。


当前四目标构建与原生检查已在 CI Run 46844904892 全通过。Windows 包检查 23/23 passed，Mac 包检查 22 passed、1 项 Windows ACL 条件跳过，各目标真实 Native runner 5/5 passed。Windows 真实桌面测试仍 deferred。[四目标 CI](https://github.com/bYiyLi/NexumAgent/actions/runs/46844904892)
