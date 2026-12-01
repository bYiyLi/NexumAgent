# 浏览器错误、恢复与验证

## 区分错误层级

- **参数或目标错误**：`INVALID_ARGUMENT`、`INVALID_TARGET`、`AMBIGUOUS_TARGET`。检查方法签名、元素类型、唯一性和页面状态；不要因为文案包含 Worker 就直接判断扩展进程崩溃。
- **能力或权限问题**：`CAPABILITY_NOT_ALLOWED`、`POLICY_DENIED`、`USER_TAKEOVER` 等。以本次注册能力及实际授权为准；缺方法不能猜调用，拒绝不能绕过。
- **引用/上下文过期**：`STALE_REF` 等。重新发现标签、观察元素、获取新的 ref 或上下文；不能复用旧 ref。
- **事件等待器已失效**：`WAITER_GONE`。停止等待原事件；核对已触发动作的实际结果，不因等待器取消而重复点击或提交。已交还的标签须按用户接管流程取得新控制身份，不能复用旧门面。
- **连接或运行资源问题**：`EXTENSION_OFFLINE`、`PLUGIN_VERSION_MISMATCH`、`PROFILE_MISMATCH`、`PROTOCOL_MISMATCH`、`PORT_IN_USE`、争用/超时等。报告哪个环境、浏览器、连接阶段、实际检测结果；连接、握手或监听异常按 [连接诊断](connection.md) 处理（不要求曾经连接成功）；普通操作超时不证明断连。
- **Agent 脚本层**：`script_execution_failed` 或 `worker_script_failed` 表示脚本/Worker 层失败，**不足以证明 Chrome 扩展 Worker 崩溃**。保留原始错误、Run ID 和可获得的操作记录，检查有无已发生副作用。
- **业务未验证**：`INPUT_UNCONFIRMED`、`EXPECTATION_UNCONFIRMED` 及 `effect: unknown`。已发送的点击/提交可能生效；先回读页面，不能自动重复执行。

只根据实际返回的错误码和诊断描述判断。不能确定内层根因时写“尚未确认”，不编造更具体的错误码、重试保证或异常来源。

当返回值给出具体原因时，按当前 Browser 操作处理：

- 定位或输入失败时，`element_not_found` / `element_not_unique` 要求重新定位；`element_blocked` / `element_not_actionable` 要求观察当前元素。`dialog_already_open` 或 `dialog_opened_after_input` 时先核对已打开的对话框及原动作结果。`invalid_key` 按[表单与键盘](forms.md)核对键名。
- `TAB_ALREADY_CLAIMED` 表明其他 Run 持有目标控制。核对原目标并等待其释放，用户接管后须按[用户接管](takeover.md)交还控制。
- 下载失败或来源不可读时，按[下载与文件](downloads.md)核对原下载记录、文件身份和路径授权。`download_identity_unconfirmed`、`download_record_missing`、`download_interrupted` 都不能证明已交付。`path_not_allowed` 表示当前路径授权不足。

原始 SDK 调用有时只返回公共错误码与派发状态。缺少具体原因时，结合失败方法核对原目标；连接问题可运行已登记的 `browser/discover.js`，按其实际资产检查结果恢复。

## AI 恢复路径

1. 记录已知的 `operation`、原始错误码/消息、`runId` 与浏览器/标签目标（若响应包含），确认是否在浏览器方法内部失败，还是脚本提交/序列化阶段失败。
2. 如果输入校验在分发前明确失败，可以修正参数；如果输入已下发或是否下发不明，先只读核对目标效果。重复提交、重复点击和重复下载可能带来副作用。
3. 页面与连接仍正常时，只修改失败的那一步，不刷新整个页面；若页已导航则重新定位元素。
4. 真正的断连或 lease 失效，需要重新发现/授权后继续；已完成的独立动作保留原结果。用户接管时停止自动控制。
5. 最终对用户说明：已确认完成、明确失败、效果未知各有哪些；错误码不能替代业务结果。

内部故障的端口/连接代次/资源收尾证据在 [内部诊断依据](diagnostics.md)，只在需要深入排查时读取。

SDK 错误可能提供 `reason`、`operationId`、`method` 和 `hint`；公共运行历史保留同一份有界诊断。对未派发、已确认或未知的效果以实际 `dispatched/effect/retryable` 为准；缺失字段不表示无副作用。无法分类的原生操作失败使用 `NATIVE_OPERATION_FAILED`，不把所有原生错误当成权限拒绝；不复制原生堆栈、页面内容或私有路径。恢复提示不是授权，也不会自动恢复旧动作。
