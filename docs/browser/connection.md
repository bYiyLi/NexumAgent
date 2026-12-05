# Nexum browser 插件连接与协议

## 安装和接入

用户在 Agent 中安装 `@nexum-hub/browser`、确认启用，再在目标 Chrome/Edge 配置安装配套 **Nexum browser** 插件。用户在浏览器原生界面确认扩展安装及其权限。Agent 默认不安装本包、不监听此端口。浏览器启动或插件唤醒后主动连接对应 profile 的本机 WS；包内服务可已就绪而没有任何浏览器在线，空连接集合不影响 Agent 的其他能力。

development 仅使用 `29030–29039`，production 仅使用 `29040–29049`，都监听 `127.0.0.1`，路径为 `/nexum-browser/v1`。Agent 在当前 profile 的十个端口中依次尝试，遇到端口占用或系统拒绝绑定则尝试下一端口；全段不可用返回 `PORT_IN_USE`。浏览器插件仅依次连接本 profile 的端口段，未获有效 ready 的连接最多探测 3 秒；扫描失败后按原有退避重试，不将固定端口失效当作另一环境的许可。两个插件使用不同、稳定的 manifest key/ID 与 storage。浏览器界面显示产品名 **Nexum browser**，开发构建显示环境后缀。固定 ID 是来源检查条件，不宣称密码学身份。

## 本机信任与远程边界

沿用已确认的本机自动接入体验：不要求复制 token、手动逐页授权或扫码配对。服务仅监听 loopback，校验请求 Host、Upgrade 路径、精确匹配的 extension Origin、插件 ID、协议、profile 和实例绑定；拒绝网页 origin、缺失/错误来源、公网代理路径和错环境。

同一 OS 用户可模拟本地程序或 Origin，这不是本协议提供的强隔离。边界是受信本机用户与外部网页/网络；不重新把同机自动连接宣传为硬件认证。Nexum 的公网 MCP/Agent 认证、当前 Grant、扩展启用和方法授权继续生效；插件不会得到 Agent/Cloud Token。本机端口不接收 run.start、脚本、maintenance 或任意远程 JSON-RPC。

MV3 manifest 仅声明实现所需的 debugger、tabs、scripting、storage、alarms、downloads、history、tabGroups、bookmarks、clipboardRead/clipboardWrite 等及所需 HTTP(S) host 权限；最终权限清单逐方法对照验收。浏览器系统页面不伪装为可控；Chrome 原生无法开放的协议域如实错误。页面或 WebMCP 输入不能改变连接配置、授予权限或调用管理面。

## 无痕窗口

使用 MV3 `incognito: "spanning"`；同一个浏览器 Profile、连接、Browser ID 与控制租约覆盖普通窗口及 Chrome 原生授权可见的无痕窗口。扩展读取 `chrome.extension.isAllowedIncognitoAccess()`，未授权或状态未知时不发现或控制无痕目标；不修改浏览器设置、不增加 Nexum 逐次审批。握手的可选 `metadata.incognitoAllowed` 表示实际观察值，缺省为未知；执行时重新核对目标及原生权限。窗口和标签页使用原生 `incognito` 标志，旧返回缺省为未知，不把它作为身份凭据。沿用现有目标失效、连接代际、租约和收尾规则。

普通与无痕数据由浏览器原生隔离；不跨上下文移动标签、共享 Cookie 或复制登录状态。无痕发现仍执行现有 URL 脱敏；管理审计不保留无痕页面标题/URL，显式截图、导出和下载遵守既有授权及产物生命周期。关闭窗口、扩展重载及撤销权限后原目标不得自动重绑定。连接快照、既有心跳与每次业务派发前核对原生权限及原连接身份，发生变化时停止原连接的业务派发、关闭原连接并重新协商，旧 Generation 及租约失效；浏览器未授权的无痕目标不进入 Agent 快照。

原生权限已开启或状态未知时，同一 spanning 连接的自动错误回执仅传递固定安全错误信息、实际操作状态及允许的结构化原因；`diagnosticRestricted=true` 表示不传递原始 Error、stack、cause 或其他原生诊断内容。由于浏览器级操作和错误未必能可靠归属于单个标签，该保护也覆盖同一连接的普通标签。权限确认关闭时保留既有诊断与 Agent 脱敏规则；异常路径重新核对权限，不能确认关闭时采用限制回执。此约束针对自动错误诊断，不代表用户显式请求的页面内容、截图或下载不产生经授权的输出。

依据：[Chrome 扩展无痕权限](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions)、[windows API](https://developer.chrome.com/docs/extensions/reference/api/windows)、[tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs)（2026-12-05 查阅）。

## 协商与身份

初次建立后插件发送 `hello`：`{v:1,type:"hello",profile,extensionId,extensionVersion,assetRevision,protocol:{min,max},browserProfileId,browserSessionId,clientInstanceId,attemptSequence,metadata}`。

- browserProfileId 首次随机生成并保存在本插件 storage.local，禁止 storage.sync；它只标识浏览器配置，不作认证。browserSessionId 放在插件私有 storage.session，区分完整浏览器重启与 MV3 worker 重启；clientInstanceId 在每次 worker 启动随机生成，attemptSequence 在该实例内单调递增。
- 同一 profile 身份下，仅同一 clientInstanceId 的更高 attemptSequence 可替换自己的旧连接。另一实例占用且健康时拒绝 PROFILE_CONFLICT，不把克隆的 profileId 或晚到 hello 当作“最后连接胜出”。worker 重启等原连接实际断开/租约到期后才能替换；复制配置导致冲突时显式重置该插件本地身份，不能偷偷抢占。
- 服务校验后分配/恢复本 profile 的不透明 browserId，回复 `ready`：`{v:1,type:"ready",profile,bootId,connectionId,browserId,browserSessionId,generation,protocolVersion:1,assetRevision,limits}`。每次成功接纳的新连接增加 generation；服务重启产生新 bootId。旧 close/event 和迟到握手不能撤下新连接。
- 配套插件实际构建的 `assetRevision` 必须在 hello 和 ready 中一致，即使 manifest 版本号相同也不接受缺失或错误的摘要；拒绝码沿用 `PLUGIN_VERSION_MISMATCH`，不建立业务连接。摘要是版本一致性条件，不替代现有 Origin、profile、权限及身份校验。
- ready 前不发送标签、能力、动作或二进制；两边不能用客户端自报 agentId/profile 改绑 host 真实身份。metadata 含有界名称/版本及其来源，不按 UA 推断确定版本。

随后插件发送 capabilities/tabs 完整快照，后续变化发送有界增量或重做快照。快照需带 snapshotId、分片序号/总数，服务组齐且校验预算后原子发布，不能把前一代和后一代片段混合或将被截断的数组伪装成全部标签。tabId 是该配置内原生 ID 的字符串形式，目标由 bootId/browserId/browserSessionId/generation/tabId 共同解释。导航更新 pageVersion；元素、AX/DOM 索引、dialog、WebMCP、inventory 绑定相应文档修订；下载绑定原始下载事件/连接且可跨导航等待完成；CDP child target 按真实 session/target 生命周期失效，不互相代作凭据。

普通发现默认只传有界标题和去除 userinfo/query/fragment 的 URL，不在连接时上传所有正文/截图。实际任务需要的页面内容和完整位置由受管方法按当前授权读取，审计保持脱敏。

## 消息与关联

| 消息                                  | 方向       | 必须含的事实                                                                                            |
| ------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------- |
| hello / ready                         | 双向初始化 | 协议、profile、插件及真实连接身份                                                                       |
| capabilities / tabs / metadata        | 插件 → 包  | 当前连接的真实能力、标签/版本；过期连接消息拒绝                                                         |
| action                                | 包 → 插件  | actionId、runId、operationId、connection/generation、target、method、规范化 args、剩余时间预算 budgetMs |
| action_result                         | 插件 → 包  | actionId、operationId、generation、ok；value 或 code/message/dispatched/effect、pageVersion             |
| cancel_action                         | 包 → 插件  | 原 actionId、当前连接和原因；不能被解释为远端已停止                                                     |
| event                                 | 插件 → 包  | 连接/目标、递增 sequence、类型、关联 action/等待器或有界内容                                            |
| lease_open / lease_end / lease_closed | 双向       | RunScope 的真实 run/目标/leaseId、租约就绪、幂等停止和实际清理证据                                      |
| binary_start / binary_end             | 双向       | streamId、operation/action 绑定、方向、MIME/name、声明大小/hash及最终实测值                             |
| ping / pong / error                   | 双向       | liveness 或有界协议错误；不授予额外权限                                                                 |

控制帧为 UTF-8 JSON，单帧上限 1 MiB；普通 args/value 按方法声明的数据预算，超限不把大文件塞进 JSON。二进制在同一已校验 WS 的 binary frame 传输：4-byte big-endian 无符号 headerLength（最多 4 KiB）+ UTF-8 JSON header + payload（最多 64 KiB）。header 含 streamId、sequence、actionId、operationId、generation、kind；streamId 在 binary_start 中先声明。完整 JSON 只在该流的结束/大小/hash 都核对后解析，不能让一块半帧先进入 handler。总 bytes 按平台文件/媒体预算计量。流先建关联，再接受数据；乱序/重复、错操作、错连接、超量、大小/hash不符均失败并清理未提交内容。ws.bufferedAmount 高水位 1 MiB 时暂停生产，回落再继续；不得无限排队。每连接最多 8 条活动流，发送调度优先控制/cancel/ping，二进制生产每片让出事件循环；同 WS 仍有 TCP 顺序和事件循环限制，不承诺零延迟取消。流和 args/value 的总预算也从 ready.limits 固定，不用无限 metadata/tabs 或循环开流绕过。拆片不是绕过总大小/期限检查。

动作 method 是已登记 SDK/插件路由名；CDP method 是经过结构校验的真实命令名，两者不可混淆。CDP 所有该浏览器后端可达的域与事件均可调用，不按业务类别、origin、Cookie/JS 增加白名单；浏览器 debugger 原生域限制、target 限制、扩展权限和企业策略错误原样映射。

动作在插件调度实际浏览器调用前再次核对目标、连接代次、租约、取消/期限与内部锁。budgetMs 是扩展依据方法期限、call.deadline 和本机已消耗时间计算的剩余预算；本机参数打包消耗同一方法预算，插件接收 action 时固定本地单调截止，附件接收/校验、排队及子操作不得重新取得完整 budgetMs。两个进程不信任彼此 wall clock 恰好相同；各自验证单调剩余时间，子等待只能缩小父期限。原生探测返回后重新检查期限，过期不再创建业务等待或派发新输入。timeout/取消不能证明已运行的网页同步代码可被强制抢占。同一 actionId 仅在本连接内去重：保留在途和有界完成回执 5 分钟/最多 1024 条，活跃项不可为新请求淘汰；容量不足返回忙碌。回执只帮助核对，Nexum 仍不自动重发结果未知动作；不能把它宣称为外部网站副作用 exactly-once。

## 断连、重连、故障与事件

- 握手完成后每 20 秒发送带当前 connectionId/generation 的 ping，pong 同样绑定当前连接；心跳不豁免连接身份检查。有动作待完成时，本包使用 Node 定时器为该浏览器额外发送 100ms 间隔的现有心跳，唤醒可能被浏览器延迟的插件等待；本机写入队列满或连接关闭时不绕过既有背压和断连规则。插件按自己的单调时钟确认 action、延时、轮询与事件等待期限；即使 Worker timer 迟到，心跳与实际结果/事件处理仍核对同一截止。心跳不缩短等待、不重放动作，动作完成、取消或断连后停止额外心跳。连续 60 秒无有效消息判离线，立即清空旧实时标签/能力；旧 socket 后续 close/event 不能覆盖新代次。
- 插件按 1、2、4、8、16、30 秒上限并带抖动退避，结合 startup/alarms/browser 事件恢复；只重连和重新同步，不重放网页动作。初始化期间的多个恢复通知共享同一次初始化；旧连接关闭前不得被新连接覆盖，关闭后先开始取消和收尾，真实关闭回执可能在重连后才到达，不能提前记为完成。
- 服务停止时主动关闭所有 WS；浏览器保持打开。Agent 重启后重新握手，不从磁盘恢复旧 CDP session、输入等待或 action。
- 浏览器侧遵守原生 WebSocket `close()` 的参数约束：正常关闭使用 1000，失联使用私有码 4001，协议或快照失败使用 4002。不能从浏览器 API 主动传入 1001/1002 等只允许协议层使用的状态码，导致关闭本身抛异常。关闭码只作诊断，不替代租约关闭或实际资源释放的证据。
- 未发出动作可报 effect=none；已发出但失去确认报 UNKNOWN_RESULT。新操作先重观察目标；不能因连接恢复继续发送旧 click/submit。
- CDP 事件序列单调递增，保留最近 1000 个/合计 1 MiB；分页有 cursor/hasMore/truncated。等待器有当前 run/operation 归属，先登记再触发，完成/取消清理。
- 同一浏览器两个配置的 tabId 相同不能串线；用户关闭标签、更新插件、睡眠唤醒、调试器被其他工具占用或用户点原生取消，都要返回真实状态。
- 协议版本不兼容拒绝建立动作通道，提示包/插件版本；不退回 Avru 旧自动连接、旧配对 token 或另一环境。

首发 Chrome/Edge 稳定 ID/最低浏览器版本由配套制品与真实测试固化；不在设计中虚构已安装、已兼容或已通过市场审核。

## 原始 CDP 大响应

CDP 原始参数和返回值保留浏览器协议类型，包括某些命令原生的 base64 字段；不改字段名或伪装成普通截图 API。超过控制帧预算的原始 JSON 参数/响应以 kind=json 的有界 UTF-8 二进制流传输，接收完成再还原对象；双方限额由 ready.limits 协商，初始上限不得超过本轮平台 128 MiB，仍受当前方法输入/最终输出各自预算约束，真实 bytes/期限/背压均检查。该流只改变本机传输，不能把 1 MiB 控制帧上限当成所有 CDP 方法的结果上限。

高层截图/文件 SDK 返回原生 bytes/产物，不携带 base64。脚本需要将 raw CDP 媒体交给 Host 时，先将原生编码字段解码为 bytes，直接 return 真实媒体 bytes，或显式返回标准 resource_link 文件描述；SDK 不自动把 raw CDP payload 塞入日志、审计或 structuredContent。普通 Node 代码能自行编码数据不构成本协议的隔离保证。

具名 `browser/screenshot.js` 在必填 browserId/tabId 基础上开放原截图参数 fullPage、clip、quality、maxEdgePx：默认当前视口、质量 75、原始像素密度，不自动缩放；质量 0–100 整数，maxEdgePx 仅在显式传入正整数时限制实际图片最长边，clip 是非负文档 CSS 坐标及正宽高，与 fullPage:true 互斥。脚本 Schema 在选择目标前校验输入，只选择原浏览器/标签并调用一次 tab.screenshot，直接 return 原 Uint8Array JPEG；不声明伪造的 JSON 输出 Schema，不自动重试、切换、导航、拼接或额外编码。删除 Browser 层默认 1920、最长边 16384、4000 万像素和 10 MiB JPEG 固定限制；保留显式缩放、浏览器原生限制、平台通用媒体格式/尺寸合法性校验及传输/结果预算；Core 不另设像素数量限制。合法 SDK 错误码大小写原样传递，目标失效先重新发现，不绕过授权。

## 用户加载插件与版本核对

包启用后先准备当前 profile 的稳定插件目录，再向用户给出实际路径、预期插件版本和环境。由 Browser 生命周期发布稳定插件资产与版本描述；AI 从本次实际登记的 `browser/installation.js` 获取经过验证的路径、环境和版本，不推导 npm 布局，不新增 SDK 方法。脚本只验证该包自己的固定资产；失败不返回猜测路径。Chrome 使用 chrome://extensions、Edge 使用 edge://extensions 的浏览器原生“加载已解压的扩展程序”流程选择该目录；安装权限和企业策略由浏览器处理，文档不承诺已获市场发布或静默安装。

插件显示 Nexum browser/对应开发环境名称；用户加载后自动握手，上线事实来自 ready/metadata/tabs，而不是文件夹已存在。包更新后插件仍运行旧版本时明确需要重新加载；握手核对实际 extensionVersion/assetRevision/protocol/ID。没有兼容在线实例且存在最近 120 秒内的明确版本拒绝时，原有浏览器发现方法返回 PLUGIN_VERSION_MISMATCH，而非空列表；已知被拒绝的 browserId 查询同样返回该码。拒绝记录按 profile 有界保存，正确握手清除对应记录，不能阻断其他兼容在线实例，也不把过期拒绝冒充当前状态。维护卸载按通用授权处理本包目录与连接，不静默移除浏览器插件或用户配置。

具名 `browser/discover.js` 输入保持空对象，返回按授权可见浏览器组织的紧凑文本；保留浏览器、profile、实际版本和标签身份/已观察标题 URL，不展示内部连接代次、boot/session/provider 标识。不获取控制权，不选择/修改标签；每个已分类的标签查询失败独立呈现，成功结果保留，未知运行错误及取消不伪装成正常报告。无可见在线连接或已确认连接异常时，复用 installation 的只读资产检查；正常发现不扫描资产。两个脚本通过包内明确导出的 `@nexum-hub/browser/installation` 共享校验，校验稳定目录、文件及与当前包生成的 profile/build revision 一致性，不新增注册 SDK 方法。资产校验失败不提供路径，在线列表为空不推断未安装或禁用；真实安装状态由浏览器原生扩展管理界面确认。包未初始化或未登记时从平台维护状态诊断，不假设 discover 可运行；握手错误只在真实方法返回时分类，不扩展底层协议或泄漏未授权连接。

具名 `browser/installation.js` 保持空对象输入，直接返回与 discover 共用的安装诊断文本。共享校验保留内部结构化资产事实和固定失败原因：缺稳定目录、必要资产缺失、无效描述、路径不安全、profile 不符、完整性不符、当前包构建不符、检查期间变化、读取失败或无法确认。两脚本保留 `browser_assets_unavailable` 主错误码及安全 Reason，不回显私有异常或失败路径。只在当前稳定资产与包构建验证通过时返回实际目录、插件身份和版本；installation 同时提供 Chrome/Edge 安装、按需重载和 discover 连接确认步骤。不读取浏览器用户配置，不修改资产、安装插件或绕过浏览器策略。资产校验与运行中插件握手是不同事实。

## 租约与等待消息的约束

lease_open 只有当前已登记 RunScope 能发出；插件 ack 前动作不派发。lease_end/closed 遵守 lifecycle.md 的真实收尾：断线后停止新派发、清理本包附着/等待/视觉，重连只核对关闭回执，不重续已停止 run。并发完成的关闭回执按顺序写入 session，避免较早的存储结果覆盖较新的记录；写入失败不能冒充回执已保存。旧代次的清理回执有显式 originalGeneration，只匹配原 lease，绝不能使旧 action_result 成为新 run 的结果。插件 worker 恢复时以实际 debugger/target 状态核对本插件的最小 session 记录，不能借新实例连接身份接管其他工具。

SDK 的 waiters.arm 在插件安装真实事件监听并确认 ready 后才返回；浏览器事件先缓冲后交付，目标命令队列不能等待一个尚需后续命令触发的事件。独立 arm 的等待器有效期与读取回执的单次 I/O 期限区分；组合导航或点击的内部等待受父操作剩余期限约束。waiters.get 主要等待本包缓冲，不在插件上占住唯一调度槽；单次观察超时不撤销仍有效的独立 waiter；超出原 waiter 单调期限才到达的事件不能让它重新成功。cancel 撤监听与缓冲，不把原生下载开始误记为下载完成。每个浏览器事件除 sequence 还带 leaseId/waiterId 或明确的订阅身份，错误关联事件不能进入其他 run。

正常候选端口探测和握手期间工具栏显示 connecting（…），单个候选连接被拒绝不是最终离线；仅全轮失败、初始化失败或已在线连接断开时显示 offline（OFF）。浏览器自身 DevTools 的 WebSocket 网络诊断可能仍显示候选拒绝，不关闭这些原生诊断。

整轮连接失败在插件内部状态与工具栏保留已确证的 profile/扩展身份、插件版本、协议不匹配或 profile 争用分类；普通候选拒绝不覆盖该分类，成功握手清除旧提示。startup/alarms 遵守已有退避窗口，不因唤醒事件额外发起扫描。不将未知原生网络失败编造为具体权限原因。

具名 `browser/observe.js` 输入必填 browserId/tabId，可选 screenshot（默认 false）；通过同一已授权目标的 `tab.writeObservation` 直接交付语义 DOM 树文本与可选原生 JPEG。与 discover、installation、screenshot 分工，观察依据与边界见 [SDK 综合观察](sdk.md#semantic-dom-综合观察)。
