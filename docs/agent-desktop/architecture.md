# Agent Desktop 集成架构

## 1. 组件与执行路径

```text
AI Host → Nexum Cloud/Run → Go Native Agent → Node Host
  → Extension Worker → 2 个 Native Worker → Koffi → Rust FFI
  → Shared Rust Command Runtime / macOS 或 Windows Adapter → 用户真实桌面
```

Rust 是桌面执行实现。CLI 解析 Clap 参数后调用 Shared Runtime，FFI `ad_command_execute` 解析版本化 JSON 后调用同一 Runtime。两条入口共享 Args、参数验证、Permission Preflight、CommandContext、Deadline、Session、平台分发和错误。MCP Server/Transport 留在上游 CLI 的独立入口。

上游基线有 61 个命令变体，Nexum 提供 60 个入口。59 个普通命令走 FFI，`skills` 从包内固定资源读取。`sandbox` 根据用户选择排除。macOS/Windows 对上游实际支持的桌面操作逐项验收。

## 2. FFI 与 JSON 接口

ABI Major 保持 7，已有 struct 布局保持既有合同。追加 `ad_set_helper_directory`、`ad_adapter_create_with_context`、`ad_command_execute`、`ad_command_output_size`、`ad_command_output_free`。

```json
{
  "schemaVersion": 1,
  "command": "snapshot",
  "args": { "app": "Example", "interactive_only": true },
  "options": { "headed": false, "deadlineMs": 15000 }
}
```

- `args` 采用上游 JSON 字段名 snake_case，严格验证未知字段和输入限制。
- `options` 保留全局 Headed、Trace、调试、post-action wait 和 deadline。命令的 `timeout_ms` 保持命令自己的语义。
- stdin 使用显式请求字符串，身份从可信 Adapter/Host Context 取得。
- Shared Runtime 保留上游 Envelope、AdResult、错误和 disposition。Sandbox 在 Hosted 分发前拒绝。
- `AdCommandOutput` 有 version/size，Rust 分配字段由 `ad_command_output_free` 一次释放。当前命令返回 JSON Envelope，ABI 字段详情见 [ffi.md](ffi.md)。

## 3. Native API 与安全绑定

| 层 | Nexum 责任 |
|---|---|
| Command | 60 个入口与上游参数/模式/错误逐项对应 |
| C ABI | 41 项公开 API、46 项内部 binding、2 项 unsupported、1 项 test-only 逐项登记 |
| Native wrapper | typed JS 数据、确定释放、Worker/Session 归属和受管句柄 |
| AI SDK | `desktop.command`、camelCase convenience API、`desktop.native`，使用同一 Extension MethodDefinition |

Koffi 3.3.8 是扩展直接依赖。每个 Native Worker 同步调用本线程库与 Adapter，立刻读取 TLS 错误。Rust-owned 数据释放前复制，Native Handle 仅由所属 Worker 操作和释放。模型接收安全 JS 值及不透明引用，不接触 Koffi 对象或 C pointer。

两个 Exact Ref API 的 `ACTION_NOT_SUPPORTED` 是上游固有限制。普通 Snapshot Ref 操作和 `ad_find_exact` 的 Native Handle 路径保持完整。

## 4. Session 与 Run 输入

Extension 默认 Session 使用 cursor=true 与 no-trace，显式要求 Trace 才启用。Agent ID 由可信 Host 提供，Multi-Agent 配置来自 Session manifest。切换/结束 Session 先等待相关在途调用，释放该 Session 的句柄和输入。

固定上游四个 held-input 命令目前始终拒绝独立边沿。Nexum 集成目标通过 Run 级 HeldInputScope 管理输入归属、配对释放、取消/异常释放与 Session 互斥。实际状态由能力矩阵记录，不能把 Session 存在视为按住输入已可用。

## 5. Helper 与 Profile

macOS 供应 `agent-desktop-macos-helper`，Windows 供应 `agent-desktop.exe` helper-only binary。它们仅执行上游固定权限/Overlay/Clipboard 辅助协议。扩展先验证 Manifest 路径、身份、大小与 Hash，再在 Adapter 创建前设置 Helper Directory，Rust 再次校验。Helper 监测父进程失效并退出。

Go 从经过核验的 Profile 计算 `<AgentProfile>/state/agent-desktop`，过滤继承的同名环境，再注入受支持平台 Node Host。Session、Snapshot Refmap、Trace 与本地引擎状态归此目录。npm/pnpm 安装子进程使用安装环境。

Worker 中 JS `process.env` 是独立视图，不能用它代替父进程 native getenv 配置。

## 6. Extension、结果与发行

公共 Extension metadata 为 apiVersion 1、namespace `desktop`、permissions `[]`。方法复用现有 Invocation signal/deadline、资源、授权与 Maintenance。OS 权限继续由原生系统约束，明确调用 permissions request/guide 才弹提示。

Snapshot/Find/Get/Is 返回结构化数据，截图交付标准 image，Trace 和文件使用 Output/Transfer。原生动作取消后结果未知时保留 unknown，在观察目标状态前禁止重放。

一个 npm 包供应 macOS x64/arm64、Windows x64/arm64 四目标资产，安装使用包内制品。原生构建固定 Commit、Patch、Rust Toolchain 与 `release-ffi`。Dev 通过候选 next 包完成真实安装/更新/移除与 ChatGPT 控制闭环后回填验收。

## 7. AI 虚拟光标与用户输入

用户要求 Mac/Windows 桌面控制有可见的 AI 光标，同时保留自己使用系统鼠标和前台应用的空间。复用上游 Session Cursor Overlay，显示 label、位置、点击 ripple 和目标 outline。Overlay 表示已核验动作的目标，渲染到达后才继续动作派发，并遵循上游有界等待。

展示与输入策略分别由已有机制负责。Headless 路径使用平台可访问性语义动作，维持用户系统指针与前台应用。默认受管 Session 开启 cursor 并保持 no-trace，沿现有 Overlay disable 可以关闭显示。显式创建 Session 仍由请求中的 cursor 参数决定。Headed 保留上游显式物理输入合同，上游 Windows renderer 在 Headed 输入期间抑制显示。

用户要求不争用系统鼠标时，保持 Headless。平台缺少对应语义动作时保留准确策略错误。虚拟光标的存在不提供另一套物理输入通道，物理动作仍受上游 Interaction Policy 与交互锁控制。

配置和动作成功需要分别核验显示像素、目标系统状态、系统指针/前台稳定性和 Helper 清理。逐项实测、构建和交付结果由 [Phase 57 验收与交付账本](https://github.com/bYiyLi/Nexum/blob/main/docs/development/57-agent-desktop-automation/README.md) 与 [能力矩阵](capability-matrix.json) 记录。固定语义依据见 [来源](sources.md)。
