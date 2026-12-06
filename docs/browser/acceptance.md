# Nexum browser 开发与验收

本文件定义完整交付条件，不承担当前实现状态。候选实现、组件与部分真实浏览器验证已经存在，实际源码、环境和结果由[原生验收记录](../development/browser-native-acceptance.md)维护。代码存在、Avru 历史通过、静态 capability=true、只用 mock 或一份本机候选均不等于本包完成。执行顺序与 Phase 48 的 A–G 依赖一致。

V2 增量能力按 [Phase 55](../../../docs/development/55-browser-control-v2/README.md) 的 P0–P2 门禁验收。用户于 2026-12-02 将当前产品范围收敛为 Google Chrome，Chrome 三平台验收保留；2026-12-03 明确新增同一扩展的 Remote Agent Connection 与 BitBrowser 适配，2026-12-04 用户确认追加 CloakBrowser（CBM）兼容目标，按 R0–R5 和 [Remote 合同](remote-connection.md) 分别验收。除明确纳入的兼容目标外，其他引擎评估不属于当前退出门槛，历史结果和 Phase 48 原始 NB01–NB09 基线保留。

P0-1 Unified Observation 的隔离原生用例通过 `NEXUM_BROWSER_NATIVE_BINARY=/path/to/Chrome-for-Testing NEXUM_BROWSER_NATIVE_HEADFUL=1 pnpm test:native` 运行，使用专用 Chrome for Testing Profile。双通道专项同样在 Headful 环境运行，Headless 用作对照；专项结果按实际覆盖范围记录。

## 能力完成台账

- B001–B148 对应原始参考基线的 22 个接口/148 成员；B002/B011/B145 的独立文档能力已由 Skill 引用替代，退出当前公开成员验收，活动成员为 145 加额外 102 项；[机器清单](capability-matrix.json) 保留适配签名与契约映射，原始参考资料不随公开仓库分发。属性、重载、同步 locator/frame 组合、别名也要有实际证据，当前状态由开发记录维护。
- X001–X102 共 102 条额外验收项（含属性、同语义别名与接线方法），包含 Avru 的便捷接口、窗口/标签组/书签组织、资产、导出、WebMCP、CDP、可视化和文件/媒体。完整清单与类型在 SDK 文档，不因不计入 148 而省略。
- X103–X104 是后续增加的 2 项语义观察成员：tab.semanticSnapshot 与 tab.writeObservation。本轮前的活动基线为 145 + 102 + 2 = 249；Phase 55 新增诊断成员继续接续编号，当前总数以机器清单为准，不混入原始 X001–X102 的 102 项基线。
- X144–X152是Remote的三个门面和六个后端管理方法（含安装门面X151与reset X152），不复用已取消的 X139–X141。它们的组件、HTTP/WS 集成与真实 Chrome/BitBrowser/CloakBrowser 证据分别记录，只有覆盖实际原生场景的结果可推进对应原生状态。
- 每项记录实际实现文件/导出/Schema、正常用例、非法输入/当前权限、失效目标/页面、取消/超时/断连、结果交付、适用 OS/浏览器、精确 revision 与命令/结果。
- 环境原生不支持时，准确错误和限制是该环境的验收结果；至少在支持该能力的真实环境实现/验证。包未实现、文档缺项、测试跳过不能当原生不支持或完成。

## A. 通用协议与不侵入核心

1. 只装 Agent、不装 browser：无 browser 依赖、端口、扫描、SDK/资料注入；Agent 启动、运行、维护、既有 8 工具不受影响。
2. 用通用维护安装、启用、停用、更新、移除本包；Agent 主入口、内部 DDL、MCP 注册无 browser 硬编码，包不导入私有源码/manager、不写内部数据库或终态。
3. 普通 import/客户端构造无监听/I/O；SDK 返回控制对象的负例被阻止；公开 Browser/Tab/Locator 由客户端业务描述构造，实际 I/O 全部有 operation/Schema/当前 call。
4. 四类贡献整体发布/撤下，来源版本一致；命名空间冲突、旧脚本/Skill 引用、旧 ESM 不能切换时按公共协议反馈，无旁路强换版。
5. 公共 API conformance 以正式导出和真实第三方式接入验证，不能给测试工厂额外注入私有服务后声称扩展等价。
6. 正常 return、失败、取消均仅靠已登记 RunScope 的 dispose/closed 收尾；不注入 onRunEnd/RunStore/内部 ArtifactStore，收尾不调用已失效的旧 call 服务。

## B. 插件、身份与连接

1. Chrome 真实 MV3 插件加载、自动接入、多个 Chrome Profile/两个配置、相同 tabId 不串线；没有用户先选目标或手动认领前置。
2. Local 的 dev/prod 同机监听、插件 ID/storage/数据隔离；错 Host/Origin/profile/协议/插件 ID、远程代理、网页 WS、未知自定义 profile 均拒绝。Remote 使用下节的独立监听与鉴权，不能放宽 Local；两种模式均不读取/传递 Agent Token。
3. 端口冲突仅扩展初始化失败，不抢占/杀进程或偷偷换端口；没有浏览器在线时服务可用但列表为空，离线/服务失败不伪造空成功。
4. socket 替换、旧 close/metadata/事件、Plugin/Agent/完整浏览器重启、睡眠唤醒、MV3 worker 恢复均遵守 boot/browserSession/generation；同 worker attemptSequence 防迟到覆盖，克隆 profileId 的健康连接冲突不抢占，原生 tabId 重用不串线；不重放动作。
5. action/result/cancel/事件/二进制正确关联；乱序、重复、超大、背压、hash/大小不符、断流、回执丢失及缓存容量受控；同 action 去重不被宣传为网站 exactly-once。
6. 完整 tabs/capabilities 快照分片组齐后原子发布；错误总数/遗漏/超预算不能变成完整列表。二进制 headerLength/sequence/流并发预算、控制消息优先、CDP 大 JSON 参数与响应真实验证，不能只测小图片。

## B-Incognito. Chrome 无痕窗口

1. 同一 Browser 连接下枚举普通与无痕窗口、标签，回传真实 `windowId`／`incognito`；握手报告原生 `incognitoAllowed`，缺失或无法确认权限按未授权处理。关闭权限时不得枚举或操作无痕目标。
2. 在浏览器原生允许无痕访问后，显式创建无痕窗口、按指定窗口创建/查询标签，真实页面观察、导航、输入、点击及截图字节可用。权限拒绝与跨上下文移动等前置失败应为 `dispatched=false / effect=none`。未指定窗口的 `tabs.new` 和临时内容只使用真实普通标准窗口；当前窗口查询失败时从普通标准窗口列表选择，没有合格窗口则失败，不回退到无痕或 popup。
3. 验证同站点普通与无痕 Cookie／localStorage／sessionStorage 隔离，管理审计不留无痕标题和 URL；权限开启、未知或在执行中变化时，自动异常诊断不得传递原生敏感内容。确认最后一个无痕窗口关闭后，旧目标和对应在途等待返回 TARGET_GONE，其他普通目标仍可用，重新创建无痕上下文不恢复已关闭会话的站点数据；区分已关闭与用户取消调试。接管及恢复使用新控制 epoch，旧固定引用拒绝。
4. 活跃 Run 撤销原生权限时，禁止后续旧代际业务派发、保留已派发动作的实际结果或 unknown，旧连接/目标失效；重新连接后无痕目标不可见，普通目标仍可用。组件门禁覆盖这些负向场景、诊断传输、快照/SDK/schema 一致性。原生专项在独立 Chrome for Testing Profile 中运行 `node --experimental-vm-modules --test --test-concurrency=1 test/native-incognito.acceptance.mjs`（按上文配置原生二进制及 Headful 环境）。按实际平台和 Local/Remote 分别记录证据；截图字节格式检查不能替代整 Phase 的像素级验收，没有实际执行的组合不得标记通过。

## B-Remote. 远程 Agent 与 BitBrowser／CloakBrowser

1. 公包固定unconfigured无秘密、原Local默认与隔离不变；首次专属启用有LAN才生成一次安装Token并物化私有副本，包／Agent／Worker重启保持身份。公包／私有overlay的代码hash边界、真实文件权限／原子更新／symlink正负例通过；实例JSON不参与assetRevision，固定loader参与。Node只监听获授权的实际私网接口与127兼容组，Remote池dev29130–39／prod29140–49、count1–10；多地址共同偏移、占用换口／重启重发现、不扫描或回退Local均实测。
2. 使用真实 IP＋端口范围的 WS 主路径，裸 `IP:端口` 和省略路径正确规范化；WSS 为可选回归，使用时验证 TLS/hostname。路径和 Host/Origin/转发头按 Remote 合同逐项正负验证；直连 loopback 的 Local 仍拒绝代理与网页 Origin。先发送无秘密 `remote_agent` greeting，核对协议、扩展 ID/版本/资产、Profile 和已有 Agent 绑定后才接受 hello Token；不匹配候选必须为零 Token 发送，Ready 与 greeting 保持同一真实 Agent 身份。鉴权前零 Browser 身份发布、零控制和二进制准入；覆盖错误/撤销/过期版本凭据、超时、16 KiB 限额、并发上限及原始凭据不落日志/Artifact。
3. 专属包加载后免Token／JSON／逐Profile注册；同installation Token两个Profile具有独立browserProfileId／Browser／Lease／Session／逐页指针，复制身份冲突不抢占。多LAN默认路由优先／去重、逐候选／last-success仅仍在Scope优先、手改地址／数量跨默认值碰合再变化仍保留。公开模板手工兼容仍只交非秘密登记材料；所有SDK／状态／日志不返回Token／verifier，storage.local先限制TRUSTED_CONTEXTS、无sync／回填。
4. 切换 A→B、Local→Remote 和 Remote→Local 时，旧动作、租约、等待器、结果、清理意图、二进制和迟到 Worker 回调不能串 Scope；原生清理未确认阻止新连接。相同配置 Worker 恢复保持同文档静态指针，跨 Scope 只保留该页已绘制的安全静态位置，不恢复动作。撤销与正在认证/执行/清理的连接竞态均保留真实回执；请求关闭数不得冒充物理释放。
5. 在新 Dev 主机 `nexum-dev` 的 Browser 隔离目录先构建和验收固定候选，环境配置见 [Remote 部署边界](remote-connection.md#2-部署与信任边界)。核对源码/制品摘要、server_url、真实 Agent profile、assetRevision 与 IP/端口实际连接身份。核实际LAN绑定及127反代兼容组，容器／外部映射仅转发Remote，不暴露Local；无接口不能造127远端候选。HTTP/WS 组件或可选 TLS 集成只覆盖各自测试层，不能替代实际 Dev 栈或 Chrome、BitBrowser、CloakBrowser 各自的原生验收；无域名/证书不能作为 WS 主路径的缺少前提。安装、重启、入口和生产服务变更分别遵守当前任务授权。
6. Chrome 与 BitBrowser 分别运行真实扩展：从 BitBrowser 官方 MCP 回读专用 A/B 实际环境 ID，覆盖两个独立 Profile、克隆 Profile 冲突、环境 ID 绑定、取消、重连、撤销及控制清理；完成语义观察 → 同 Run Ref 点击 → 两控件键入与逐页指针跟随 → expect 回读 → 文本/截图交付。本包自身 Popup/Options 可保持普通元数据发现和同步 Lease 登记，实际控制或 evaluate 必须拒绝为 `CAPABILITY_NOT_ALLOWED`；不能只测 `tabs.get` 失败代替该保护。覆盖 current/pending URL、扩展 Origin 的 blob 及三种延后文档注入负例；除该三种注入限制外，不把自身页面保护扩大为其他 Target 一律不可控制。可信 UI 通过真实用户配置路径验证。记录可信事件、业务状态、原活动标签与窗口焦点；缺少真实环境只保留待验/阻塞，不按 Chrome 或组件结果代判。

7. CloakBrowser（CBM）按 Remote 合同 R12 与 Phase 55 R5 独立验收：在获准的专用测试 Profile 记录固定 Manager/内核版本、实际扩展加载路径、扩展 ID/Origin、assetRevision 和真实 Agent/Browser/Profile 身份；用现有 CBM REST API 启停、显式关联实际 Profile ID，复用独立 Browser Access Token 及受控 Remote 入口。真实 Nexum SDK 完成观察、Ref 点击/输入、expect、文本/截图交付，并实际验证认证拒绝、撤销、取消、重新发现、正常停止/重启恢复、资源清理及其他 Profile 不受影响。不得以 CBM REST 成功、临时 CDP 成功、Chrome 或 BitBrowser 的结果替代该项；使用专用测试页，正式环境变更仍须独立授权。
8. 初装无LAN不生成Token且合法公开模板保Local；已有automatic无LAN保Store／不监听／unavailable，坏文件／IO／撤销不能saveLocal绕过，修复后Worker重读。停用／撤销跨重启，reset明确轮换、旧副本失效、私有目录刷新／重载后新握手成立；请求关闭和unknown不重放按原合同。配置endpoint修订与凭据代次分开，端点改变须收旧scope；不新增必须以GUI触发最小化的要求。


## C. 生命周期、竞态和真实停止

1. 注册冷对象 → listen → ready；并发初始化只有一个监听；初始化每个失败阶段、静态/方法/资料失败、启动/取消竞态均无端口/连接泄漏。
2. run 结束/取消收尾本次锁、等待器、订阅与临时后台标签，保留共享连接和用户/结果标签；锁重入、多个 run 冲突、跨目标原子保留/动态追加冲突无等待环；正常 return 与未 await 的已准入操作均被公共运行机制实际监督。
3. 点击/提交/下载已发出后断连/超时保持 effect=unknown，不自动重发；停止请求、真实停止、闭合证据分开。
4. host.signal、dispose、closed/清理拒绝、清理观察超时、并发/重试、晚到启动/结果、markHandoff 失败与自然关闭竞态均有实际资源验证。
5. 在途调用/脚本/后台业务资源使停用忙碌；空闲共享连接不永久阻塞；stopping 未确认不发布新版/释放身份。停用/退出释放监听及本包资源，不结束用户浏览器。
6. 用户原生调试取消/接管后，本 run 浏览器写入口失效，等待结束、UI 状态恢复，真实错误与运行结论分别保存；重启不恢复原 JS/CDP/Promise/action。
7. arm ready 前的事件、arm 失败后的 action、action 失败后的 cancel、事件早于 get、重复 get/cancel、事件到期/目标失效/运行收尾全部覆盖；pending waitForEvent → click → await pending 不自锁，导航/下载等待不占住命令队列。
8. lease_open/close 回执、socket 断连/Agent 崩溃/worker 重启/保活过期、远端清理失败或未知均验证；本机 closed 不冒充远端租约 closed，网页 effect=unknown 与真实控制已关闭可以同时存在。
9. markDeliverable 不等于 run succeeded；markHandoff 封闭该目标后重新 get 也不可写；主动 takeover 释放控制、输入续接后新观察/新租约，不能拿用户回复直接证明登录成功。
10. 同一文档跨 100 个连续租约、每次观察 2,000 节点不积累旧固定 Ref；连续求值不创建持久 Ref，10,000 次内部动作引用使用/释放后原公开 Ref 仍有效。验证迟到清理、旧所有者/动作失效、真实容量耗尽、固定诊断分类和任意诊断拒绝；保留事件等待器的有效回执语义和到期回收。组件压力场景与独立真实 Chrome 的多次运行、实际下载/点击/跨 frame 资源验证分别记录，不以模拟次数代替真实业务现场。

## D. 页面控制与高级能力

1. 逐项 B001–B148；搜索框填入 → 点击 → 等待 → 新观察的真实页面流程；旧连接门面及固定 ref/节点/dialog/inventory/WebMCP 失效、查询式 Locator/Frame 在当前文档正确重解、动态 DOM、多目标、跨 frame/子 target、页面导航失败。
2. 窗口/标签/组/书签逐方法、before 审计与实际顺序；跨浏览器 ID/窗口、共享组、书签目录/叶子、部分失败、用户并发变化均明确反馈。
3. 全量浏览器可达 CDP 命令、params、attached child session、事件游标/背压/截断/原生域限制；不能只测 Page/DOM 两个例子就称全部接口实现，也不要求枚举未来所有 CDP 命令。
4. 内容/资产 inventory 与 bundle、PDF/HTML/Markdown/Gsuite/YouTube transcript、视口/剪贴板/JS dialog/WebMCP 均有实际可用内容与失败路径；无注册工具不伪造。
5. 视觉与原生双通道按同一目标独立执行；逐文档记忆位置、分组命名/固定品牌色、active/结果 favicon、静态位置恢复、后台默认与显式展示、原生调试取消按已定体验验证。已有用户标签保持分组，当前 Run 新建标签才自动任务分组。
6. 对登录/权限/企业策略/系统页面等原生限制准确反馈；不把资料中的旧确认分级、单 origin 或 CDP 白名单重新实施。
7. Avru 的 Tab/Frame/Playwright 便捷入口、Tabs.new/select、截图 quality/maxEdgePx、clickCount/position、Locator type.delayMs/press.modifiers、DOM NodeId 与 node_id 同型且不和原生 CDP nodeId 混用、导航 options、selector/text/url 等待、Dialog message/快照 dialog、Browser 元数据逐项验证；force 和未知字段拒绝，AXPoint 具名坐标与剪贴板 bytes 按当前合同。
8. AST 嵌套/跨 frame/跨目标/无效正则/环/上限、all() 固定成员与旧节点不重用；WebMCP 同名工具重新注册不得自动执行新版本，绑定门面保真；CDP 已 detach child 的缓冲事件仍可筛选，send 则明确失效。
9. Locator 自动查询当前 scope 的开放 Shadow DOM，包括嵌套根与 Slot；CSS 保持各原生根的匹配语义，跨根通过宿主链式定位，Frame 仍显式进入。覆盖同名 ID/名称歧义、组合查询、根内 IDREF 与布局分隔的名称、Slot 限定作用域及动态重分配、失活嵌套 Slot、固定引用失效（含 adopt 到其他文档）、内外层遮挡、可信点击、键盘焦点丢失、表单回读、普通及跨源 Frame 中的开放根；观察不导出闭合根内容或宣称不可验证的定位能力。文件选择和媒体读取使用实际节点、原有授权及原始字节。
10. 超时、等待与取消：从实际传输剩余时间到 MV3 原生队列、Frame 渲染、轮询和事件回执使用一致截止；测试探测耗尽预算后的真实失败和无负数定时器、过期事件与排队动作拒绝、延迟字节发送/租约确认取消后的收尾和其他任务正常执行。截图专项故障注入覆盖布局尺寸查询及捕获命令长期未返回、实际 detach 前保持锁、迟到图片不得发布或污染新租约、诊断的原动作关联与顺序。原生截图除 JPEG 合法性和尺寸外还须解码核对已知页面实际像素（含正常深色区域），不得将格式正确当成画面正确。

## D-V2. 逐页交互与双通道专项

1. 两个页面分别停在不同坐标，切换页面、结束 Run、同文档导航和 Worker 重启后，各自轨迹从最后实际绘制位置起步。刷新或加载新文档时重置，关闭标签后清理登记；旧文档和旧控制身份的迟到回调被拒绝。
2. 普通输入框、textarea、contenteditable、开放 Shadow DOM 与嵌套跨源 Frame 中，fill/type/pressSequentially 及目标按键的蓝色指针与实际输入目标一致。无目标文字输入跟随已确认的可编辑焦点，全局快捷键或无坐标时留在原位；键盘联动为零额外原生鼠标事件，系统鼠标坐标保持原位。
3. 前台距离自适应轨迹、到位反馈、Hover、按下/释放、可信点击、连续 Drag、键入与业务结果按真实回执表现。后台和 Reduced Motion 不依赖绘制帧。正常短 Run 在原生动作完成后，只用方法剩余期限内至多 500ms 等待本次轨迹到位一次；取消时停止实际动画和定时器，保留中途已绘制位置，零迟到点击及零重复副作用。
4. Headful 独立覆盖前台、曾激活后台、从未激活后台、窗口失焦、最小化、锁屏、切标签、断连、Worker 重启和用户接管。核对真实可信事件顺序、原活动标签与窗口焦点。缺少必验环境时保留阻塞，准确区分原生能力限制与包实现缺陷。
   macOS最小化须同时记录Chrome窗口状态和按自有PID／唯一标题匹配的独立AX状态；台前调度侧边缩略图、页面隐藏或用户表示已操作不能单独证明真实最小化。先确认目标AXMinimized=true，再派发一次业务动作并核对状态保持。临时改变台前调度等系统设置需要本次明确授权，测试后恢复；这不是Browser运行依赖，也不引入旧Desktop扩展。

   Linux 窗口失焦或焦点无法确认时，点击、双击、拖拽、AX 点击及 Raw 鼠标按下须在派发前返回 `CAPABILITY_NOT_ALLOWED`，检查无鼠标按下、点击副作用和窗口抢焦点；聚焦窗口继续验证正常输入。全新点击拒绝的 SDK 回执须为 `dispatched=false / effect=none`，原生采样覆盖所有目标并核对零 Native Input、页面零 down/up/click、原窗口焦点及状态不变、清理已确认。另覆盖窗口与平台都无法确认、准备后才失焦、取消、期限和已有按钮释放。此前已派发的移动继续按实际 dispatched/unknown 记录。

   `background_input_unavailable` 是组件内诊断，由 guard 组件测试严格验证。SDK 层沿用 Core 的既有安全边界：[componentError](../../src/extensions/worker-entry.ts) 对普通扩展包错误放行 [failureFacts](../../src/contracts/error-data.ts) 中的规范化派发事实；仅 `QUEUE_FULL` 的固定容量分类有独立白名单，`background_input_unavailable` 不在其中。[边界测试](../../test/extension-worker-boundary.test.mjs) 验证任意 reason 仍被过滤。Native SDK 验收保留实际 reason 投影（当前缺失记为 `null`），不要求 reason 透传，也不从 code 补造它。

   首次 Linux 失焦专项执行 `run-SIu6io`（受管 Run `run_a2261027c41cd7ea4eadbefa93c9a01a`）保持 **FAIL**：错误投影实际为 `CAPABILITY_NOT_ALLOWED / dispatched=false / effect=none / reason=null`，页面 clicks=0、events=[]、全目标 Native Input=[]、窗口 focused=false→false、清理 closed=1/unconfirmed=[]；旧夹具在 reason 必达断言处失败。原 NativeSource SHA-256 为 `5811fe378a209645cacd46f9f7b10628dbb76013a946518401774b00f13cfc27`，原报告 SHA-256 为 `8782c49332d665b6455503b06f9a8c82e75818e3c9b9861c654ad49fb51c3369`，安全事实文件 SHA-256 为 `23950a22315a0ff5ca05284dfa1a693181a4eb65e36ee691b49288d1c1614e21`。原场没有保存原始 wire cause/details，不能补称已观察到 details.reason。此次纠正 SDK/Core 合同假设，后续以独立的 fixture overlay 与 NativeSource 身份记录授权新场，不能修改原结果或以组件通过替代 Native 通过。
5. 固定浏览器版本、测试页和移动距离，比较改动前后前后台 P50/P95、原生派发次数及超时数。后台点击只保留必要原生事件，Drag 保留连续事件；原 Run 和方法预算约束整段操作。焦点模拟单独记录启用前原生 tab.active/窗口状态与模拟后的页面可见性，原活动标签、窗口焦点和系统鼠标保持原位；可信输入及业务结果仍须由原目标回执确认。
6. 焦点模拟只在当前受管原生输入操作内启用，核对正常、异常、超时、取消、断连、用户接管和 Worker 重启后的停用与持久清理。只读观察保持页面原状态。连接仍可用而模拟停用失败时，保留持久意图并拒绝关闭；已确认物理 debugger detach 时按实际输入释放证据收尾，仍有未确认控制状态时在 closed 回执保留 unconfirmedControls=true。旧身份失效且网页效果未知时不重放。
7. 新 Dev 主机以固定源码快照构建候选，隔离 development Agent 加载前核对当前已验收的 server_url、包摘要和插件 assetRevision。新公网入口未经 DNS、TLS、Cloud 健康与 Agent 回连验收前不切换现有 Agent profile。经 Dev MCP 核对受管 Run、取消与实际收尾；OpenClaw 仅保留历史结果。
8. Chrome 上的真实 ChatGPT 专用测试对话经 Nexum Dev 完成语义观察、同 Run Ref 点击、控件间输入、expect 回读及文本/截图交付。候选身份、页面可信事件和最终业务状态共同作为证据。

## E. 文件、多媒体与 Host 交付

1. 多附件经平台完整准备；文件选择支持本机路径和真实 bytes，大于旧 64 KiB 的文件正常使用；失败/取消不交付半份文件。
2. 下载先等待再触发，实际完成/存在/可读、目标 no-replace、文件变化、丢失、流中断、权限撤销、大小/hash不符覆盖；未知副作用不再次点击。
3. 图片让模型实际收到标准 ImageContent；文本、JSON、音频、文件/文档/视频、混合结果按支持 Host 与预算真实交付；bytes 不落结构化结果或历史。
4. 标准 resources/read 按原 Run 交付的 URI 返回真实 text/blob；resources/list 不暴露 Run 产物；资源归属/profile、有效期、Task 保护和离线错误验证。资源预读不消费用户 Offer；历史回看不重截图/下载/读变化源。
5. 所有数据量/尺寸/时长/编码预算和背压按当前平台与本地协议分别检查；超限/截断明确，不能以小 fixture 或改 MIME 代替媒体支持验收。
6. 大快照先返回真实本机 artifact，不虚构 resourceUri/nextCursor；显式 output 后才注册真实资源；run 收尾不提前删除待物化结果源。下载跨页面导航仍按原 downloadId 查询，重复同名文件不误匹配。
7. 文本/多 MIME 剪贴板是真实浏览器原生能力，bytes 不 base64 落盘；权限拒绝不可用时不伪造成功或在 Agent 增加 OS 剪贴板旁路。

## F. npm、浏览器制品与支持矩阵

1. 固定本包 source SHA、Node/pnpm、公开协议版本、锁文件、浏览器/插件版本、manifest ID 和最终 tarball digest；普通与 extension 两入口均可从干净安装使用。
2. macOS、Linux、Windows 原生环境验证安装/启用/连接/停用/更新与重启；Mac 不使用 VM/依赖本地 VM 的容器。CI/授权远程机器和用户现有浏览器验收分别记录。
3. Chrome 及两个配置真实接入，在用户已有标签与独立测试标签均有证据；临时测试 Profile 结果不能冒充三平台登录或用户实际安装，旧版 Chrome 的原生限制需有真实错误证据。
4. npm pack 实际字节白名单：自己的 Skill 引用与四类贡献完整，原始 Codex/Avru/平台档案、运行时依赖副本、秘密与本机状态全部不在制品。npm 发布和浏览器市场/插件安装分别授权和验证。
5. 完整 Phase 48 review：不新增核心 browser 特例；所有结论性问题修复并复验，文档/矩阵反映实际结果，按 Phase 完成门槛提交。真实发布/生产部署保留独立交付状态。

## G. Phase 55 观察、验证与诊断

1. interactiveOnly、compact、maxDepth、scope、maxBytes 的组合、边界、Frame/开放 Shadow、旧 root/frame 兼容与错误输入均按真实 Schema 验证；截断、partial 和元数据装不下的失败不能报告为完整观察。Semantic Diff 的同 Run/文档/epoch/过滤选项基线正确，失效后不复用。
2. Annotated Screenshot 编号与同次 Ref 一一对应，主文档和嵌套 Frame 的顶层视口坐标、裁剪、像素与 legend 实测一致；标注在页面外合成，不改变页面 DOM。
3. fill/check/select 回读同一实际控件，页面改值、节点替换、取消、断连和业务 expect 不满足分别有结果。派发前 effect=none 与派发后 unknown 分开，不通过自动重放制造成功。
4. Network 采集、请求 ID、游标、显式文本正文、脱敏和总预算均有测试；拦截仅作用当前 Run 和允许 Origin，与下载 Fetch 拦截不覆盖。HAR 到期/截断/取消及真实 JSON Artifact 字节核对。
5. Storage/Cookie 保持文档、Origin、Profile、Run 隔离；敏感键和值、嵌套字符串与常见凭据脱敏，Cookie 元数据不含 value。Console/Errors 默认无正文，显式提前 includeText 只影响随后采集的安全文本；旧原生重放记录不能恢复被省略秘密。
6. 事件 Trace 明确为当前 Tab 主 CDP session 的 target-cdp-events，导出真实 Chrome Trace Event JSON，不能声称浏览器全局 Tracing 或 CPU 采样。采集、计时器、游标和持久清理按实际回执确认。
7. Screenshot Diff 验证真实像素与身份/视口/尺寸/滚动位置一致性。录制验证真实 MP4 MIME/容器/字节/大小/摘要、时长和字节停止、取消、断连、导航及 Worker 恢复；原生未提供方法时准确 UNSUPPORTED，droppedFrames 未知时为 null。最终视频 Artifact 与 Host 实时帧流分别记录，缺少通用媒体流合同不建立私有通道。
8. Performance Timing/Web Vitals 返回临时和不完整覆盖，缓冲不足或未观察到时明确 unavailable；Metrics 使用实际 Performance 域回执。CPU Profile 因 Chrome debugger [允许协议域](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted-domains)不含 Profiler，结论为 no-go，不列作已实现采样接口。无障碍审计核对随包引擎、真实 Ref、Frame、覆盖和预算，不输出 HTML、输入值或检查内部数据；取消不冒充 axe 已硬停止。
9. 新增公开方法的 Schema、SDK、具名脚本、Skill、人工类型文档及生成索引一致；组件与真实 Chrome 结果分别记录，不用接口存在替代原生验收。React 通用 Tree Inspector 的 no-go 是明确能力边界，不是已实现接口。

## 设计文档验证

应验证参考基线的 22/148/67 计数、成员键与目标映射完整、额外能力无遗漏、Markdown/JSON/TypeScript 片段和本地链接、Phase 48 范围/依赖/验收一致，以及实际 diff 范围。原始参考资料的许可和完整性在本地单独核验，不作为公开仓库文件。Agent AGENTS 要求的 pnpm check 结果另记录，不能替代本文件要求的真实浏览器验收。
