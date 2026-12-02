# Native FFI 与 Koffi 合同

## 1. 固定上游 C ABI

- Header：`crates/ffi/include/agent_desktop.h`
- 上游 Commit：`43d839c169979447d3f2773193fc99e41ee7fcde`
- ABI Major：7
- Header 函数符号：90
- 生产声明：89
- 测试专用：1（`ad_test_panic_boundary`，panic-injection feature，不进入 release-ffi/npm）
- 生产声明中明确不支持：2 个 Exact Ref 函数，始终返回 `AD_RESULT_ERR_ACTION_NOT_SUPPORTED`

完整符号、分组、支持状态和 Nexum 映射见 [capability-matrix.md](capability-matrix.md)。本文件不另建第二份函数清单。

## 2. Nexum 新增 ABI

不修改上游已有 struct 布局，不提升既有 ABI Major 7；追加以下函数与独立 struct：

### 2.1 Helper Directory

```c
AdResult ad_set_helper_directory(const char *absolute_path);
```

在创建任何 Adapter 前调用一次，配置随 npm 包发布的 Helper-only binaries 目录。路径必须是当前包内经过 JS Manifest 校验的绝对目录，Rust 侧再次 canonicalize 并校验。设置成功后不可更换；同路径重复调用可幂等，其他路径返回明确冲突错误。

上游部分平台 Helper 通过 `current_exe()` 定位自身；在 Nexum 中 `current_exe()` 是 Node Host。该 API 和对应平台 Patch 必须使上游 Helper spawn 使用显式 Helper Directory，不得启动 Node Host 作为 Helper。

### 2.2 Adapter Context

```c
struct AdAdapter *ad_adapter_create_with_context(
    const char *session_id,
    const char *agent_id
);
```

新增兼容入口，原有 `ad_adapter_create()` 与 `ad_adapter_create_with_session()` 保持原语义。新入口将可信 Agent ID 与 Session 绑定到 Adapter CommandContext。

Multi-Agent 开关保存在 Session manifest；不要再增加 `multi_agent` 参数。上游 `CommandContext::with_agent_id` 从当前 Session/Agent 身份解析对应 cursor profile。

### 2.3 Shared Command Runtime

```c
typedef enum AdCommandOutputKind {
    AD_COMMAND_OUTPUT_JSON_ENVELOPE = 0,
    AD_COMMAND_OUTPUT_PASSTHROUGH = 1
} AdCommandOutputKind;

typedef struct AdCommandOutput {
    uint32_t version;
    uint32_t size;
    int32_t kind;
    char *json;
    uint8_t *stdout_data;
    uint64_t stdout_len;
    int32_t exit_code;
} AdCommandOutput;

AdResult ad_command_execute(
    const struct AdAdapter *adapter,
    const char *request_json,
    struct AdCommandOutput *out
);

size_t ad_command_output_size(void);
void ad_command_output_free(struct AdCommandOutput *out);
```

`request_json` 使用版本化 JSON：
- `schemaVersion`：当前为 1；
- `command`：上游命令名；
- `args`：上游命令参数，字段名 snake_case，严格拒绝未知字段；
- `options`：`headed`、`tracePath`、`traceStrict`、`verbose`、`debug`、`screenshotPath`、`waitFor`、`waitForGone`、`waitTimeoutMs`、`deadlineMs` 和可选 visual-debug 参数；
- `stdin`：需要 CLI stdin 的命令使用显式字符串，不读取 Node Host stdin；
- `sessionId/agentId` 不由 Request 覆盖，来自 Adapter Context。

Nexum 命令输出 `JSON_ENVELOPE`，`json` 是上游 CLI Envelope。`PASSTHROUGH` 与 stdout 字段保留现有独立 struct 布局，当前 Nexum 入口拒绝 Sandbox 请求。所有 Rust 分配字段均由 `ad_command_output_free` 释放。

FFI 返回 AdResult 的基础设施/命令状态，同时保留对应 JSON Error Envelope；Koffi 包装层必须先复制输出、读取同线程 Last Error，再 Free，不得先抛异常丢失上游诊断。

### 2.4 ABI 兼容与 Patch 版本

- `ad_abi_version() == 7`；
- `ad_init(7)`；
- 新增 struct 自带 `version/size`，通过 `ad_command_output_size()` 验证；
- 既有上游 struct 不增删字段；
- Nexum Patch Version、上游 Commit、各平台 Native Library/Helper 路径、大小和 SHA-256 写入 `native/manifest.json`；
- Koffi 加载前验证文件 Hash，加载后验证 ABI Major 和所有使用到的 struct Size；
- 不需要为 Patch Version 再增加一个运行时 FFI 查询函数，Manifest + Hash 是本包的固定版本证据。

## 3. Koffi 绑定策略

- Koffi 3.3.8 为 Extension 包自身的直接依赖。
- Native Worker 在线程内加载 Koffi、Library 和函数声明。
- 统一维护 C `bool`、`size_t`、`uint64_t`、指针、数组、struct padding 和 UTF-8 string 的映射。
- 所有结构体字段偏移必须以 Header 与 Size Getter 验证；禁止手工猜测 Rust struct 对齐。
- 所有传入 C 的字符串必须校验 UTF-8、NUL 和 `AD_MAX_STRING_BYTES` 限制。
- 所有 Rust-owned 字符串/列表/树/ActionResult/ImageBuffer/CommandOutput 必须调用匹配的 Free。
- 列表 Get 返回 borrowed pointer；必须在 list owner 释放前复制数据。
- ImageBuffer Data 是 borrowed bytes；复制到 Node Buffer/Uint8Array 后才能 Free。
- Native Handle 是 opaque、thread-affine；不允许跨 Worker、跨 Session 或跨 Extension Instance 传递。
- 禁止把裸 pointer、Koffi Library、Native Handle 或 Koffi Function 直接返回给 AI。

## 4. 线程与错误

### 4.1 Native Worker

Koffi 同步调用在专属 Native Worker 线程执行：
- `ad_last_error_*` 是 thread-local，必须在发生错误的同一 Worker 立即读取；
- 不使用 Koffi `.async()` 后再从 JS 主线程读取 Last Error；
- `ad_wait` 和其他阻塞操作只阻塞当前 Native Worker；
- Native Worker Pool 初始为 2，压力测试后确定容量。

### 4.2 Log Callback

上游 `ad_set_log_callback` 可能从任意调用线程触发，不能把一个 Worker 的 Koffi JS callback 直接当成跨 Worker 安全回调。第一版 Extension 默认不注册该 callback，日志走 Node Host stderr/诊断通道。只有专门的多线程回调 POC 通过后才可启用；失败时使用 Rust bounded log queue/poll 方案，不得丢失错误主因。

### 4.3 Adapter 与 Handle

- Adapter 可被上游支持的多个 Host Thread 使用，但 Nexum 为每个 Native Worker/Session 保留自己的 Adapter，避免跨线程 Handle。
- Native Handle 必须由创建它的 Worker 使用并释放。
- Adapter destroy 会撤销其资源身份；必须先停止新调用并等待在途调用。
- 不以本地 JS Promise 已结束推断 Rust/OS Helper 已关闭。

## 5. 错误映射

- 保留全部 `AdResult` 数值、错误码和 Error Details；
- `ad_last_error_code/message/suggestion/platform_detail/details/delivery_semantics` 在同线程读取；
- 上游 JSON Envelope 的 `ok:false`、`disposition`、`recovery`、`details` 不删减；
- 不把 `ACTION_NOT_SUPPORTED`、`STALE_REF`、`AMBIGUOUS_TARGET`、`PERM_DENIED` 转成空结果；
- Native FFI 崩溃/ABI mismatch/invalid pointer 是扩展初始化或运行错误，不自动重试；
- 已派发操作结果未知时保持 unknown，不重放。

## 6. 两个 Exact Ref 不支持项

以下函数在固定上游中明确 fail-closed：
- `ad_execute_ref_action_exact_with_policy`
- `ad_resolve_element_exact`

原因是 `AdExactRefEntry` 不包含可保留的原生 Element Token 与 Capture Proof，无法可靠重识别。正确流程是 Snapshot → Qualified Ref → `ad_execute_by_ref`；需要 Native Handle 时使用 `ad_find_exact`。Nexum 保留原始错误，不自建假句柄或绕过身份校验。

## 7. 生产与测试构建

- 生产使用上游 `release-ffi` Cargo profile；
- `panic-injection` 只用于隔离测试，不进入 npm；
- CI 检查 Header 声明与实际导出符号；
- 对所有 89 个生产声明验证：公开 Native wrapper 或内部 binding 已登记；
- 对两个 unsupported API 验证仍返回上游规定错误；
- 对 `ad_test_panic_boundary` 验证 release 制品中不存在；
- License、Notice、upstream Commit、Patch Version 和 SHA-256 必须随包保存。


高级 Native pointer wrapper 在进入原生调用前要求 `args.headed: true`，覆盖 drag、mouseEvent、mouseEventWithModifiers、mouseWheel。该显式意图沿 wrapper Schema 和 preflight 校验，普通命令沿已有 `options.headed`。两条入口默认均保留 Headless 策略。
