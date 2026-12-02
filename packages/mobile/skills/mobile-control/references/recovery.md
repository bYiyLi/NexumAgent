# 恢复与收尾

错误结果保留 code、effect、retryable 和已知设备状态。恢复先读取原会话和业务状态，按实际失败边界继续。

| 观察结果 | 后续动作 |
|---|---|
| 未发现设备或 offline / unauthorized | 重读当前 discover 结果，使用用户选定的设备；需要设备连接或授权时说明实际缺口 |
| permission_required / configuration_required | 报告具体能力与所需系统权限或扩展配置，继续已获授权且可用的独立工作 |
| MOBILE_STALE_OBSERVATION | 重新 observe 或 ui.find，基于新的引用执行仍有必要的动作 |
| MOBILE_AMBIGUOUS_TARGET | 使用观察中的 resourceId、唯一文本或其他业务依据缩小选择；仍无法判定时询问目标 |
| effect=unknown、超时或动作期间断线 | 读取当前业务状态核实原操作；在确认未执行前保留未知结果 |
| 预取消且 no_effect | 按当前任务取消状态结束或在新的有效调用中继续获准工作 |
| MOBILE_SESSION_CLOSED | 需要继续控制时重新发现并连接，再读取新状态 |
| dispose / close 未确认 | 保留原资源身份与失败诊断，检查原关闭过程，只有实际 closed 后报告释放 |

共享连接不随单次 Run 取消自动视为关闭。设备自身退出、ADB Forward 移除、服务关闭和 Agent 资源 closed 各自反映对应状态。清理只覆盖本任务拥有的会话、订阅和录制。

界面若要求登录凭据或系统权限，先核对当前用户授权与可用的接管路径。凭据通过 `credentials.inputField` 直接输入获准 App，回读仅报告结果状态。录制遇到敏感输入或状态不匹配时停止该回放路径，保留前面已确认的结果。
