# AI SDK 与 Native API

## 1. 接入合同

`@nexum-hub/agent-desktop` 是可选 Extension，apiVersion 1、namespace `desktop`、permissions `[]`，Instructions、Scripts 和 Skills 指向包内文件。安装、更新、启停和移除使用现有 Maintenance。

`desktop.command` 使用 input-object MethodDefinition。普通命令分支按 `command` 判别，Schema 从固定 Rust Args 生成。Native 分支供类型化 `desktop.native` 使用，复用同一方法。未知字段、未登记 native 方法和包外 Helper 路径拒绝。

## 2. 命令与便利 API

```typescript
type DesktopOptions = {
  headed?: boolean;
  trace?: boolean;
  traceStrict?: boolean;
  verbose?: boolean;
  debug?: boolean;
  waitFor?: string | null;
  waitForGone?: string | null;
  waitTimeoutMs?: number;
  deadlineMs?: number;
};

desktop.command({
  command: "snapshot",
  args: { app: "Example", interactive_only: true },
  options: { headed: false }
});
```

低层 command 的 args 使用上游 snake_case，convenience API 采用 camelCase 并显式转换。60 个命令入口覆盖固定上游除 sandbox 外的命令，59 个调用 Rust FFI，skills 读取包内固定资料。

| 分组 | API |
|---|---|
| Observe | snapshot、find、screenshot、get、is |
| Actions | click、doubleClick、tripleClick、rightClick、type、setValue、clear、focus、select、toggle、check、uncheck、expand、collapse、scroll、scrollTo、press、hover、drag、按住输入 |
| Pointer | move、click、wheel、按住/释放 |
| Apps / Windows | list、launch、close、focus、resize、move、minimize、maximize、restore |
| Surfaces / Displays | list、openSystemSurface、displays |
| Clipboard | get、set、clear |
| Notifications | list、dismiss、dismissAll、action |
| System | status、permissions、version |
| Orchestration | wait、batch、sessions、cursorOverlay、trace、skills |

具体参数与子命令由生成 Schema 和 [能力矩阵](capability-matrix.json) 逐项登记。每个会改变行为的字段、子命令和输入模式都属于验收范围。

默认受管 Session 使用 cursor=true 与 no-trace。显式 `trace: true` 创建启用 Trace 的 Session，screenshots 依赖 Trace，multiAgent 依赖 cursor。`skills.path()` 无 name 参数。Overlay 需要活动 Session，Trace show/export 需要启用且已有记录的 Trace。

固定上游四个 held-input 命令拒绝独立边沿，Nexum 的目标是通过 Run 级资源管理其配对、归属和清理。Schema 中有入口不证明当前版本已通过真实输入验收。

## 3. Native API

`desktop.native` 包装生产 C ABI 的公开能力。41 项 public Native 操作逐项映射，46 项 Free/Size/TLS/borrowed accessor 等内部 binding 通过安全 wrapper 使用，两个 Exact Ref API 保留原始错误。5 个 Nexum 增补负责 Helper 配置、Adapter Context 与共用命令输出。

| 组 | 原生能力 |
|---|---|
| Adapter / Commands | 受管 Adapter、Session Context、snapshot、executeByRef、wait、status、version、trace、commandExecute |
| Actions / Observation | action/policy、findExact、get、isExact、tree |
| Apps / Windows / Surfaces / Displays | 启动关闭、枚举、精确窗口身份、聚焦与窗口操作、Surface、显示器 |
| Screenshots | 屏幕/窗口截图、ImageBuffer 数据及 metadata |
| Clipboard / Pointer / Notifications | 文本剪贴板、drag/mouse/wheel、通知枚举和动作 |

Rust-owned 数据在匹配 Free 前复制为 JS 数据。不透明引用绑定 Native Worker、Adapter、Session 和归属生命周期，跨 Worker/Session 误用拒绝。截图 ImageBuffer 复制后释放 owner。公开方法不返回裸 pointer、Koffi Library 或 function。

## 4. 错误与结果

保留 AdResult、上游 Envelope、message/suggestion/details/platform detail、delivery/retry disposition 与 Nexum operation 诊断。`ACTION_NOT_SUPPORTED`、`PERM_DENIED`、`STALE_REF`、`AMBIGUOUS_TARGET` 和 `APP_UNRESPONSIVE` 明确返回错误。

排队取消返回 not_delivered，派发后无法确认实际结果时返回 unknown 并先观察目标变化。点击、提交和输入禁止自动重放。

Snapshot/Find/Get/Is 等返回结构化数据。Screenshot 交付 `Invocation.output.image`，Trace 与文件使用标准 Output/Transfer。命令结果和交付后的文件/图片均须在真实 Run 验收。

## 5. 加载、平台与资料

运行时从四目标 Manifest 选择当前 macOS/Windows 资产，校验路径、大小、Hash、ABI 和布局，再设置 Helper Directory 和创建 Adapter。其他平台在加载库前返回明确不支持。

Skill 说明真实设备观察、定位、动作、等待与验证，保留权限请求、Headless/Headed、失效引用、未知结果和平台限制。随包资料只引导本包交付范围，SDK、Schema、Instructions 与实际实现一致后才标记验收。

## 6. AI 虚拟光标

现有 `desktop.sessions.start({ cursor: true })` 和 `desktop.cursorOverlay.enable(...)` 控制上游展示光标，参数沿用 label、外观、ripple/highlight 与移动时序。默认受管 Session 开启 cursor 并保持 no-trace，用户可用现有 Overlay disable 关闭显示。显式创建 Session 的参数继续按上游。默认 Headless 操作使用平台支持的语义通道，用户系统指针和前台应用的稳定性在真实测试中核对。

用户要求保留真实鼠标操作时，继续使用 Headless，按平台返回的策略/能力结果决定下一步。Headed 的真实物理输入沿用上游行为，Overlay 不增加独立物理指针能力。


高级 Native pointer 接口的物理输入在 `args` 内显式要求 `headed: true`。例如 `desktop.native.pointer.drag({ headed: true, params: { from: { x: 100, y: 100 }, to: { x: 200, y: 100 } } })`。mouseEvent、mouseEventWithModifiers、mouseWheel 同样要求 `args.headed`，普通 command 仍使用 `options.headed`。用户要求不争用真实鼠标时不选择这些物理输入分支，平台支持的 Headless 语义动作继续使用原入口。
