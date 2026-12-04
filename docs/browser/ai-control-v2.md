# Nexum Browser · AI Browser Control V2

状态：Phase 55 整阶段实施中；前序候选验证按开发计划的实际身份保留。2026-12-03 新增 Remote Agent Connection 和 BitBrowser 明确兼容目标，2026-12-04 进一步纳入 CloakBrowser（CBM）兼容验收；适用合同见下方链接，其余浏览器引擎评估仍取消。约定功能已实现，当前Mac真实最小化与原生Cancel X055已补验通过，适用分组及其身份边界见开发计划7.28–7.30；Windows真机／真实锁屏／CBM验收按用户决定暂缓，恢复并通过前不宣布整阶段全部验收完成；CPU Profile／通用 React Inspector 为 NO-GO。

日期：2026-12-02

连接增量更新：2026-12-03；CloakBrowser 兼容范围更新：2026-12-04。

责任范围：Agent 仓库中的可选包 @nexum-hub/browser。对应开发计划：[Phase 55](../../../docs/development/55-browser-control-v2/README.md)。

2026-12-02 用户确认本 Phase 仅支持 Google Chrome，并取消 P2-4 多浏览器评估。设计和验收保留 Chrome 的 macOS、Linux、Windows 矩阵；历史其他浏览器基线仅按原证据保留。

2026-12-03 用户明确新增 BitBrowser 兼容及远程 Agent 连接，仍使用同一 Browser 包和控制引擎。其连接、认证、配置切换及环境 ID 关联由 [Remote Agent Connection](remote-connection.md) 拥有；本文件既有观察、输入和逐页可视化合同继续适用。

2026-12-04用户批准Agent专属私有插件一次Token自动配对与真实LAN多地址默认发现；公开npm无秘密、专属副本私有bootstrap、last-success及手改保留、禁用／撤销／reset与NoLAN行为由[Remote连接合同](remote-connection.md)统一拥有。本文件继续定义页面观察与交互，不另建配对或控制引擎。

2026-12-04 用户确认追加 CloakBrowser（CBM）兼容目标，管理生命周期走 CBM REST，网页操作仍由同一 Nexum Browser 扩展与 Remote 连接承担；适配责任和独立真实验收见 [Remote Agent Connection](remote-connection.md) 与 Phase 55 R5。该目标不恢复通用多引擎评估或独立远程 CDP 后端。

## 1. 目标与核心决策

AI Browser Control V2 不是重建浏览器、替换现有 Browser SDK 或增加第二套执行器，而是把 Nexum 已有的浏览器发现、语义观察、Ref、Locator、原生输入、结果验证、诊断和交付能力组织成 AI 容易选择、组合和验证的完整工作流。

本次确定以下决策：

1. **复用现有 Browser SDK 和运行时。** 保留 Browser / Tab / Frame / Locator、CDP、RunScope、Lease、受管等待器、标准 Output / Resource / Transfer 和用户接管机制。
2. **统一观察身份。** Semantic DOM 与 AX 观察中的可操作节点使用现有 Ref 身份；截图标注复用同一 Ref，不创建第二套坐标或元素 ID 系统。
3. **观察与操作分离。** 观察可以压缩、过滤和做差异比较；真正操作时仍由原生 Locator / Ref / Frame / CUA 路径重新验证目标。
4. **动作和业务结果分层。** 浏览器收到输入不等于业务成功；超时、取消或断连后的未知副作用不自动重放。
5. **诊断能力类型化。** Network、Storage、Console、Errors 和 Trace 提供受管接口，不要求 AI 自己拼接大量 CDP 命令。
6. **渐进扩展。** P0 统一 AI 操作闭环；P1 扩展诊断；P2 评估 Google Chrome 内的专项审计、性能和 React 检查。

## 2. 当前基线与已存在能力

本设计以当前仓库实际状态为依据，不把历史计划或候选实现当作已验收能力。

| 项目 | 当前事实 |
| --- | --- |
| npm 包 | 源码版本 @nexum-hub/browser 0.0.1；Phase 55 固定 Dev 候选及其验收结果见开发计划 |
| 实现台账 | status=in_progress；nativeBrowserAcceptance=in_progress |
| 浏览器安装验收 | test_profiles_only |
| 受管原生路由 | 当前 MV3 183；旧台账 131 个漏列 31 个既有路由，前序本轮新增 21 个。Node受管方法为196，Remote六个管理方法不进入MV3 |
| 当前公开成员 | 294；X151／X152静态台账的not_run不代表当前没有实证，隔离Chrome及正式Native0403的实际回执见Phase55 §7.29；不同候选、平台与配置分别记录 |
| 原始接口基线 | 22 个来源接口、148 个成员；其中 3 个独立文档成员已撤销 |
| 原始额外项 | X001–X102，共 102 项 |
| 后续语义观察成员 | X103 tab.semanticSnapshot、X104 tab.writeObservation，共 2 项 |
| 本轮 P1/P2 新增成员 | X105–X143 排除 CPU Profile 的 X139–X141，当前活动 36 项 |
| 本轮Remote新增成员 | X144–X152，三个门面和六个Node管理方法，共9项；含安装身份管理与reset |

当前294个活动公开成员为145个仍活动来源成员、102个原始额外项、2个语义观察成员及本轮45个活动新增成员（诊断等36项、Remote9项）。公开成员包含属性、门面与别名，和 183 个 MV3 原生路由分别计数。此前带 CPU Profile 的 288 成员/185 路由及撤除后的 285 成员候选结果按原身份保留，当前完整原生矩阵仍须闭合。

前序候选截至 2026-12-03 的状态如下，不代表新增 Remote 代码已通过这些检查；后续固定候选、具体环境、原生发现和收尾证据由 Phase 55 开发记录维护。

| 验证面 | 前序事实（历史，当前结果见 Phase 55） |
| --- | --- |
| 自动化门禁 | asset807 修复候选 Browser 514/514，0 失败、取消、跳过；Agent 沿用已核对身份的 702 项中 674 通过、28 条 Windows 条件跳过；前序候选结果分别保留 |
| 实际原生状态 | c5 候选 macOS 观察 2/2、新 API 11/11、Core 72/72、系统鼠标 1/1、外站交付 4/4 通过；交互 6/7，最小化前置未建立。Linux 同候选观察 2/2、新 API 11/11 通过；只读恢复的最终 Core 为 71/72、外站 0/4（TIMEOUT）、Cancel 0/1，不能补成平台通过 |
| 支持声明 | asset807 历史原生记录为 WebMCP 7/7、macOS 观察 2/2、新 API 11/11、外站 4/4；Core 71/72，Clipboard 权限/焦点失败保留。本机原报告当前不可回读，不跨资产累计 c5 成员通过数，也不覆盖 Remote 新代码。Linux c5 Core 为 71/72，下载场景证据 unknown。X055 当时 AX denied，2026-12-03 当前 granted 仅解除该项权限前提，真实 Cancel 尚未通过；最小化前置阻塞，锁屏/Windows 暂缓，整体保持 in_progress |
| Dev 安装 | 194241 候选已获批准安装、另获安全重启授权并生效；2026-12-03 只读核对仍 installed/active、enabled。安装与重启不替代新代码的 Dev/真实 Host 页面验收，准确 Run 与证据可用性见 Phase 55 §7.4 |

当前能力边界：

- client.browsers.list/get、Browser.tabs.list/get/new、capabilities.list/get 已提供浏览器和标签发现。
- tab.snapshot() 返回带 Ref 的 PageSnapshot；Ref 由当前页面和 Run 租约管理。
- tab.semanticSnapshot() 已接入 DOM / AX 语义节点、Coverage、Warnings，以及复用现有 Resolver 的 Ref、bounds 和 framePath；P0-1 已有完整本地门禁、原生专项及 Dev/真实 ChatGPT 固定闭环证据，后续增量继续沿用该身份合同。
- tab.writeObservation() 已把语义观察作为 OutputIntent 交付。
- tab.observe() 保留既有 AX full/diff 合同，不等同于 Semantic Observation。
- Locator 已支持角色、Label、Placeholder、Text、TestId、CSS、Frame、开放 Shadow DOM 和 Slot 定位。
- Locator click/dblclick、fill、selectOption、check/uncheck/setChecked 及 Tab/Frame 对应入口已接入业务 expect 和原目标回读，类型与返回值见 §5.3。
- WebMCP 已有真实异步响应等待、取消和结果大小限制，不能再次把它列为待从零建设的能力。
- Network、Storage、Console、Errors、target-cdp-events Trace、Visual、Audit 与 Performance 的类型化门面已有实现，完整门禁及原生验收仍在进行。
- tab.devLogs() 保留兼容入口，新增诊断由 tab.diagnostics 提供，tab.performance 仅公开 Timing/Metrics 和 provisional Vitals。

## 3. 目标工作流

Browser Discovery → Smart Observation → Target Resolution → Safe Interaction → Expectation & Verification → Diagnostics（按需介入）→ Result Delivery → Lifecycle & Handoff

| 环节 | Nexum 负责的行为 | 现有基础 |
| --- | --- | --- |
| Browser Discovery | 发现实际在线 Browser、Profile、Tab 和能力 | client.browsers、Browser.tabs、capabilities |
| Smart Observation | Ref、Semantic DOM、交互过滤、视觉标注和差异 | tab.snapshot、tab.semanticSnapshot、tab.writeObservation |
| Target Resolution | Ref、语义 Locator、Frame 和唯一性验证 | Locator AST、Frame、page.js Ref |
| Safe Interaction | 原生点击、输入、键盘、滚动、拖拽、文件选择 | Locator、AX、DOM、CUA |
| Expectation & Verification | 前置条件、输入回读、业务后置条件、事件等待 | WaitCondition、waiters、ActionResult |
| Diagnostics | 请求、存储、Console、错误和 Trace | CDP、tab.devLogs、RunScope |
| Result Delivery | 图片、文件、导出和资源交付 | OutputIntent、Resource、Transfer、BrowserArtifact |
| Lifecycle & Handoff | 取消、资源释放、断连、用户接管 | RunScope、Lease、原生停止回执 |

Discovery、Result Delivery 和 Lifecycle 不新建平行系统；重点是让新诊断资源和观察结果使用现有公共协议。

## 4. Smart Observation：统一 Ref 与 Semantic DOM

### 4.1 统一入口

tab.semanticSnapshot() 成为 AI 结构化观察的主入口；tab.writeObservation() 使用同一份观察结果生成模型可读文本和图片输出。两者不能各自采集一套 DOM 再按数组位置或猜测 CSS Selector 拼接。

tab.snapshot() 继续保留现有 AX PageSnapshot 和 Ref 兼容合同；tab.observe() 继续保留 AX full/diff 语义。新增能力以可选字段和选项扩展，不改变旧方法的既有含义。

### 4.2 目标类型

以下是 P0 目标合同，实际 TypeScript、JSON Schema 和生成资料必须在实现时同步：

~~~typescript
interface ObservationFilterOptions {
  interactiveOnly?: boolean;
  compact?: boolean;
  maxDepth?: number;
  maxBytes?: number;
  scope?: string;
}

interface TabSnapshotOptions extends ObservationFilterOptions {
  root?: ElementRef;
  frame?: string;
}

type FrameSnapshotOptions = ObservationFilterOptions;

interface SemanticObservationOptions extends ObservationFilterOptions {
  screenshot?: boolean;
  annotate?: boolean;
  diff?: boolean;
}

interface ObservedBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface SemanticDomNode {
  ref?: ElementRef;
  actionable?: boolean;
  bounds?: ObservedBounds;
  framePath?: string[];
  refUnavailable?: SemanticRefUnavailableReason;
}

type SemanticRefUnavailableReason =
  | "native_identity_unavailable"
  | "node_unavailable"
  | "reference_budget_exhausted";
~~~

上述 SemanticDomNode 字段是对现有类型的增量补充，不替换已有 depth、tag、role、name、text、attributes、states、frameSelector 和 locatorSupported。actionable=true 表示可靠的交互候选，不保证控件启用；aria-hidden=true 和 inert 子树不标记为 actionable。bounds 是所属 document 的 CSS 像素矩形，framePath 标识其坐标所属文档；没有可靠非空矩形时省略 bounds。Ref 缺失时用 refUnavailable 给出固定原因，不暴露 backendNodeId 或 CDP RemoteObject。

### 4.3 过滤和预算

- interactiveOnly 只保留原生语义或当前观察器能可靠识别的交互目标；不通过猜测网页 JavaScript 事件处理器来扩大可操作集合。
- compact 删除无有效内容的结构分支，但保留足够的祖先上下文。
- maxDepth 限制观察树深度，合法范围由 Schema 固定；不得用负值或超大值绕过预算。
- scope 是当前文档内的显式 CSS 作用域；不隐式跨 Frame。跨 Frame 仍通过 Frame API 进入。
- root / frame 等既有 PageSnapshot 选项保持原义。互相冲突的 scope / root 组合必须明确拒绝。
- maxBytes 使用现有运行和结果预算；截断必须返回 truncated / partial / warning 等真实状态，不得把部分结果描述为完整页面。
- 过滤顺序、字节计量和输出格式在客户端、受管 Schema 与 Skill 中保持一致。

### 4.4 Ref 规则

1. Semantic 节点 Ref 必须复用现有 page.js Ref 解析和 getRef 校验，绑定当前 Browser、Tab、pageVersion、controlEpoch 和 Run Lease。
2. 只有能可靠映射到实际 DOM 节点的元素才返回 Ref；无法映射时省略 Ref 并保留原因，禁止制造伪 Ref。
3. Ref 必须指向实际 DOM 节点，不使用节点序号、易变 CSS 路径或可访问名称代替身份。
4. 导航、文档替换、目标代次变化、Lease 结束或用户接管后，旧 Ref 必须失效并返回 STALE_REF。
5. STALE_REF 不自动退化为同名元素、首个匹配项或坐标点击；AI 必须重新观察并重新确认目标。
6. 同一节点在同一有效文档和 Lease 中可以保留 Ref；跨 Run 不承诺 Ref 可复用。

### 4.5 Annotated Screenshot

调用 tab.semanticSnapshot({screenshot:true, annotate:true}) 时：

- 截图上的编号与同一观察结果中的 Ref 一一对应。
- 返回 annotation legend，至少包含 label、ref、role/name 和 bounds。
- 只标注当前可见且有可靠 bounds 的交互节点；不可见、被裁剪或无法定位的节点不伪造标记。
- bounds 使用当前截图对应的 CSS 像素坐标；P0 先验收当前视口截图，不把整页拼接截图纳入首版合同。
- 标注必须在页面之外合成，不能向用户页面插入按钮、属性、样式或覆盖层。
- annotate=true 必须同时请求 screenshot；参数不完整时明确报 INVALID_ARGUMENT。
- 页面或控制身份在观察期间变化时失败，不返回旧图或混合两个文档的结果。

### 4.6 Semantic Diff（后续增量，不属于 P0-1）

- diff 仅在同一 Run、同一 Browser / Tab / pageVersion / controlEpoch 内维护基线。
- 第一次请求返回完整观察；后续请求返回 added / removed / changed，并保留可用于操作的当前 Ref。
- 导航、文档替换、用户接管或 Run 结束会清空基线。
- 不把跨 Run、跨 Profile 或持久磁盘缓存作为默认行为。
- Diff 不能代替业务后置验证；它只说明观察到的页面变化。

### 4.7 Frame 与 Shadow DOM

- 保留现有跨 Frame 观察、显式 Frame Locator 和 framePath 语义。
- 开放 Shadow DOM 和 Slot 继续由现有 Locator 规则解析。
- closed Shadow / UA Shadow 仍只暴露边界和限制，不读取内部内容。
- Ref、bounds 和截图标注必须属于对应 Frame 的实际文档坐标系；不能把子 Frame 坐标直接当顶层视口坐标。
- 嵌套 Frame 使用现有 frameLocator 链；最后一层 locator 接受 LocatorData 的 ref 查询，并携带观察返回的 pageVersion，避免为嵌套 Ref 另建执行路由。

## 5. Target Resolution 与 Safe Interaction

### 5.1 目标选择顺序

1. 当前观察产生且仍有效的 Ref：精确指向已观察节点。
2. 语义 Locator：getByRole、getByLabel、getByPlaceholder、getByText、getByTestId。
3. 用户或脚本明确给出的 CSS / 其他 Selector。
4. 显式 Frame Locator。
5. CUA 坐标操作：仅在视觉目标无法可靠语义定位时使用，并重新核验截图、视口、遮挡和坐标。

不因 Ref 失效自动切换到名称匹配；不自动选 first()/nth(0) 消除歧义；不把 closed Shadow 或无权限 Frame 当作普通空结果。

### 5.2 操作前置条件

对点击、输入、选择和文件操作继续执行现有的目标唯一性、可见性、遮挡、元素类型、disabled / readonly、Frame、页面修订和 Lease 检查。force 不开放；原生可信事件确认不能被 DOM dispatchEvent 或坐标相同替代。

### 5.3 Action Verification

当前实现为 Locator.click/dblclick、fill、selectOption、check、uncheck、setChecked，以及 Tab/Frame 的对应写入口提供 expect。click/dblclick 使用 WaitCondition；其余控件写入允许页面级 WaitCondition 或与操作匹配的 value、checked、selected 条件。主文档 tab.locator / tab.playwright.locator 接收 CSS 字符串，结构化 Ref Locator 由 FrameLocator.locator 接收；Ref 便捷操作继续使用 tab.click(ref) 等入口。

Locator 带 expect 的重载成功返回 WaitResult。未提供 expect 时沿用公开签名，locator.selectOption 的底层回执保留实际选中值 string[]。Tab/Frame 的 Ref 便捷入口仍返回 ActionResult，并在返回前完成已指定 expect。fill 与 selectOption 复用同一原生节点身份进行本地值回读，check/uncheck/setChecked 复用原控件 checked 回读。逐字符 type、pressSequentially 和原始键盘入口沿原合同执行。

新增的元素级后置条件只针对当前操作的同一 Locator / Ref 目标：

~~~typescript
type ElementPostcondition =
  | { kind: "value"; value: string }
  | { kind: "checked"; checked: boolean }
  | { kind: "selected"; values: string[] };

type ActionExpectation = WaitCondition | ElementPostcondition;
~~~

click / dblclick 使用页面级 WaitCondition；fill 使用 value，check / uncheck / setChecked 使用 checked，selectOption 使用 selected。文件下载和文件选择仍使用专用事件等待器，不伪装成普通页面状态。

验证分两层：

- **本地动作后置条件**：fill 回读实际 value；check / uncheck 回读 checked；selectOption 回读实际选项。页面格式化、截断或重写输入时不能静默报告成功。
- **业务后置条件**：可选 expect 使用现有 WaitCondition（文字、URL、导航、Selector、状态）。下载和文件选择继续使用先 arm 再触发的现有事件等待器。

失败语义：

| 阶段 | 结果 |
| --- | --- |
| 前置校验失败、尚未派发 | 原错误；effect=none |
| 输入已派发但本地状态无法确认 | INPUT_UNCONFIRMED；effect=unknown |
| 输入已派发但业务 expect 未满足 | EXPECTATION_UNCONFIRMED；effect=unknown |
| 浏览器确认输入且后置条件满足 | 返回既有 ActionResult / WaitResult |

不因 TIMEOUT、取消、断连或等待器丢失自动重发 click、submit、upload、download 或 WebMCP。先只读核对原目标效果；仍无法确定时保留 UNKNOWN_RESULT。

不另建第二套动作状态机；继续使用现有 Operation、RunScope、Waiter、Lease 和错误合同。

### 5.4 后台优先与逐页交互可视化

普通 tabs.new 省略 active 时创建后台标签，默认 followSessionTab=false。普通导航、点击、输入和观察保留用户当前活动标签。tabs.select 与 active:true 表达显式展示。visibility.set(true) 仅允许在派发前确认后台输入能力不可用时激活当前 Run 新建且仍拥有控制权的标签；已有用户标签、最小化窗口和系统窗口焦点由用户掌控。派发后的未知结果不触发激活或自动重放。

后台原生输入可在当前受管目标上临时启用 Emulation.setFocusEmulationEnabled，作用域限定为一次原生输入操作。Chrome 的页面焦点模拟可能令 document.visibilityState 变为 visible；策略选择和诊断分别记录模拟前的原生 tab.active、窗口状态，以及页面的焦点与可见性，保留真实后台身份。页面焦点模拟不能证明原生鼠标按下不会改变窗口焦点，普通只读观察维持原页面状态。

原生鼠标按下前核对目标窗口焦点。窗口已确认聚焦时可以继续；窗口失焦或焦点无法确认，且浏览器可信 `chrome.runtime.getPlatformInfo().os` 为 `linux` 或平台无法确认时，在派发前返回 `CAPABILITY_NOT_ALLOWED`。高层点击、双击、拖拽、AX 点击和 Raw `Input.dispatchMouseEvent(mousePressed)` 使用同一边界，按钮释放与清理仍须执行。该判断不使用网页 UA、指纹平台、远端 Agent OS 或 Headless 名称。SDK 根据实际 `dispatched/effect` 表达派发事实；全新点击在首次输入前被拒绝时为 `dispatched=false / effect=none`，若同一操作已有原生输入，继续按实际派发与结果回执保留 unknown，禁止自动重放。此限制不自动激活窗口；显式展示仍遵循上方标签所有权与派发前限制。

`background_input_unavailable` 是组件内诊断，由 guard 组件测试验证。Core 对普通扩展包错误过滤未受信任的 `reason`，SDK 不保证该字段透传；公开调用按 `CAPABILITY_NOT_ALLOWED` 和实际派发事实处理，不能从 code 补造 reason。组件诊断与 SDK 边界分别按[验收合同](acceptance.md)核对。

焦点模拟启用前将目标和清理意图写入现有持久控制日志，正常完成、错误、超时、取消及控制释放均尝试停用；Worker 恢复依据原控制身份执行遗留清理。原生连接仍可用而停用未确认时，保留持久清理意图并拒绝关闭；已确认物理 debugger detach 时按实际 detach 与输入释放证据收尾，未确认的控制状态通过 unconfirmedControls=true 保留在 closed 回执。旧控制身份失效，网页效果未知时保留 unknown 并禁止重放。诊断记录启用、停用及确认状态，输入的 dispatched、observed 和业务效果仍分别核对。

交互计划复用现有 runId、operationId、actionId、leaseId、target、moveSequence 和方法截止。视觉通道与原生输入共享目标和轨迹算法，各自维护位置、进度、错误及预算，所有任务继续归现有 RunScope 和 Lease 收尾。

蓝色指针位置按 browserSession、tab 与实际 document 身份保存，只推进到实际绘制的位置。切换标签、同文档导航和结束 Run 保留各页位置；加载新文档使用初始位置。Worker 恢复后核对原生文档身份再恢复静态位置，关闭标签时清理。原生输入通道另记最后确认的坐标；新轨迹分别从各自位置起步。Frame 目标沿现有 Frame 几何映射转换为顶层视口 CSS 坐标。

前台视觉使用 requestAnimationFrame 独立播放距离自适应曲线，平滑起步、到位减速；短距离减少运动，Reduced Motion 或隐藏文档立即更新最终位置。原生输入不逐帧等待视觉回执。前台保留动作语义需要的原生轨迹，后台点击只保留目标准备所需移动，Hover 保留真实到达事件，Drag 保留按下、连续移动与释放。

fill、type、pressSequentially 和指定控件的按键动作，先通过现有 Ref、Locator、AX 或焦点回执确定同一控件，再安排一次蓝色指针轨迹。无显式目标的文字输入跟随已确认的可编辑焦点，覆盖开放 Shadow DOM 和嵌套 Frame。全局快捷键、焦点不明、不可见或坐标不可用时保留当前位置。键盘联动只驱动视觉层，输入仍走既有填值和键盘路径，不新增鼠标移动或点击事件。

`ControlOrMeta` 的键盘与鼠标修饰键，以及平台相关的原生编辑命令，依据浏览器扩展的 `chrome.runtime.getPlatformInfo().os` 解析。远端 Agent 的操作系统与网页或指纹浏览器提供的 `navigator.platform`／UA 不能代替浏览器实际运行平台。原生平台信息不可用时，含 `ControlOrMeta` 的动作在派发前明确失败；显式 `Control`／`Meta` 仍按指定按键执行。

原生动作完成后，正常操作最多用 500ms 且受原方法剩余期限约束，等待本次已启动视觉轨迹完成一次；短 Run 由此保留指针到位效果。取消时直接停止实际动画，保留中途已绘制位置。

按真实回执更新 aiming、pressing、released、click-confirmed、effect-confirmed、typing、hover 和 drag 等反馈。视觉到达、原生可信输入与业务 expect 分别确认，成功波纹及结果状态必须有对应回执。操作内仅保留有界坐标、阶段和时间，不记录输入值或页面正文。取消时立即撤销待播帧和定时器，保留最后已绘制位置；导航、断连、用户接管和 Worker 重启后拒绝旧身份的迟到反馈，并核对实际动画、等待器和输入资源已收尾。

任务组只自动组织当前 Run 新建的标签。已有用户标签保留原窗口、位置与分组，使用页面内指针和 favicon 提示状态。用户显式布局管理继续优先，静态标识独立于控制权。

## 6. Diagnostics：Network、Storage 与浏览器诊断

### 6.1 Network（P1）

以一个受管 tab.network 命名空间提供最小必要接口：

- requests(options)：读取当前 Run 观察到的请求摘要，支持有界过滤和 cursor。
- request(id, options)：读取指定请求详情；Body 必须显式请求且受字节预算约束。
- route(matcher, action) / unroute(id)：按 URL、Method、Resource Type 匹配并执行 abort 或受控 fulfill。
- har.start(options) / har.stop()：开始和结束本次 Run 的 HAR 采集，返回真实 BrowserArtifact。

合同要求：

- 使用当前 Browser 的 CDP / Fetch 能力，不建立独立本机代理或网络服务。
- route、Fetch interception、HAR recorder 和事件缓冲均归当前 RunScope；正常结束、失败、取消和断连后都必须验证清理。
- 默认脱敏 Cookie、Authorization、Bearer、API Key、Set-Cookie 和常见凭据字段；HAR 默认导出脱敏数据。
- Request / Response Body 默认不读取；显式读取文本 Body 时按单项和总预算限制，二进制默认只提供 MIME、大小和状态。
- CORS / 跨 Origin fulfill 不默认放宽；若支持 allowOrigin，必须显式绑定精确页面 Origin。
- 页面请求、URL、Header 和 Body 都是不可信数据，不授予新的工具或系统权限。

### 6.2 Storage 与 Cookies（P1）

- tab.storage.local / session 提供只读 keys、entries 和指定 key 查询。
- selectedBrowser.cookies.list 提供 Profile 级 Cookie 元数据查询。
- Cookie value 不返回模型上下文；只返回名称、域、路径、Secure、HttpOnly、SameSite、过期时间等必要元数据。
- LocalStorage / SessionStorage 的敏感键和值按既有敏感字段规则脱敏；默认不提供写入、清空或导出凭据接口。
- 读操作必须绑定当前 Browser / Tab / Origin；不能跨 Profile、跨 Run 或跨 Origin 扩大读取范围。

### 6.3 Console、Errors、Trace（P1）

以一个受管 tab.diagnostics 命名空间提供：

- console：有界读取 Console API 消息和等级。
- errors：读取未捕获异常、Promise rejection 和可安全提供的堆栈摘要。
- trace.start / trace.stop：在当前 Run 内启动和结束当前标签主 CDP session 的 target-cdp-events Trace，最终交付 Chrome TraceEvent JSON 格式的 BrowserArtifact。

Trace 只记录当前目标主 session 的固定白名单事件，包括页面导航/加载/原生弹窗、Console、异常与上下文清理。metadata.source=target-cdp-events、scope=current-tab-main-session，并明确 cpuProfile=false、browserGlobalTrace=false。事件数、期限和字节预算约束缓冲，截断记录 droppedEvents。

继续保留 tab.devLogs 兼容入口；不把页面正文、输入值、Cookie 或 Token 写入审计。Trace、Console 和 Errors 的收集均有明确预算、截止时间、cursor / truncated 语义及 RunScope 清理。

## 7. Visual Debugging（P1）

- **Screenshot Diff**：比较同一目标、同一视口尺寸和可比滚动位置的两次截图；返回 changed / pixelChangeRatio，并可选返回差异图片。尺寸、目标或截图范围不一致时明确拒绝比较。
- **Video Recording**：通过当前目标的 Page.startScreenRecording / Page.stopScreenRecording 获取真实 MP4，Chrome 159 的原生接口可用性已有专项探查。durationMs、frameRate、maxWidth/maxHeight 与返回字节预算约束采集和结果，停止后校验实际 MP4 容器并交付 BrowserArtifact；完整三平台及 Host 结果仍须验收。
- **Live Streaming**：AI Host 实时收帧必须复用通用 Host 媒体流合同。若当前 Host 仅支持一次性 Output / Resource，则首期只提供本地预览或最终视频 Artifact；不得新造 Browser 专用 MCP 事件、Host 私有接口或伪实时返回。

原生编码内部的帧队列和丢帧计数当前无法测量，结果 droppedFrames=null。扩展对读取块和保留结果字节执行预算，超出即停止并报告；停止请求、原生采集停止和资源 closed 分别按实际回执确认。Host 实时流继续依赖通用媒体合同。

## 8. WebMCP：复用现有异步能力

当前实现已经：

- 通过 WebMCP.invokeTool 触发调用，并等待真实 WebMCP.toolResponded；
- 处理响应事件早于 invocationId 回执的竞态；
- Run 取消时发送 WebMCP.cancelInvocation；
- 在取消无法确认时返回 UNKNOWN_RESULT；
- 对结果执行 1 MiB 内联预算，并绑定当前 Document / Registration Revision。

正常 Run 返回时，宿主先结算已接纳 invocation 并排空其回调，随后确认资源关闭。主动取消触发 cancelInvocation，并依据真实 abort 及工作停止事实确认收尾。

WebMCP pending 与早到响应绑定原 pageVersion 和 controlEpoch。确认新文档提交后，原调用以 UNKNOWN_RESULT、dispatched=true、effect=unknown 结算；原生 ack 跨提交及迟到结果均复核该身份，旧注册返回 STALE_REGISTRATION。同文档导航及无关子 Frame 不终止原调用。结果未知不表示页面副作用已回滚，禁止自动重放。

因此 P1 不新增第二套 WebMCP Result / Cancel API，也不引入 Detached Result。工作只包括补齐真实原生验收：快速响应、迟到响应、事件早到、取消成功/失败、页面导航、重复注册、Lease 关闭、超预算和结果未知。

## 9. P2 专项能力

| 能力 | 准入与实现 | 限制 |
| --- | --- | --- |
| Accessibility Audit（P2-1） | GO；固定 axe-core 4.14.1 / MPL-2.0，已实现 tab.audit.accessibility | 单文档或显式 Frame；真实审计结束后才能确认清理 |
| Performance（P2-2） | Timing/Metrics 与 provisional Vitals 为 GO；CPU Profile 为 NO-GO | 缺少或不完整指标保留 unavailable / provisional；当前扩展域限制不支持 Profiler |
| React Inspector（P2-3） | 任意已加载页面的通用 Inspector 为 NO-GO | 公开 Profiler 需应用预先接入，当前不登记私有 Fiber 查询入口 |
| Multi-browser（P2-4） | 用户于 2026-12-02 明确取消 | 当前 Phase 范围仅 Google Chrome，退出验收范围 |

准入依据与 primary 来源见 [Chrome 专项诊断研究](../../../docs/research/competitive/browser-diagnostics-2026-12-02.md)。P2-1 与 P2-2 的 Timing/Metrics 已实现，并在固定候选 macOS 新 API 原生组取得通过结果，Chrome 三平台完整矩阵仍须闭合。CPU Profile 依据官方扩展域限制与真实拒绝结果形成 NO-GO。React 的 MIT 许可具备复用条件，当前 NO-GO 来自公开 Profiler 的应用预接入、生产 profiling 构建和 DevTools 后端同上下文及早于 React 导入的初始化要求。应用主动接入 Profiler 保留为后续可行路径。

### 9.1 Accessibility Audit

包内固定 axe-core 4.14.1 脚本与 MPL-2.0 许可，单次调用在选定 ISOLATED world 运行。framePath 最深 8 层，默认 WCAG 2.0 A/AA、2.1 A/AA 和 2.2 AA。启动前 DOM 元素最多 10000，输出节点关联默认 100、上限 1000，结果默认 256 KiB、上限 1 MiB。问题仅返回规则说明、等级、标签、计数和现有 Resolver 绑定的同 Run Ref；原始 HTML、页面 selector、check data 和输入值不进入结果。

axe.run 未提供可中止在途审计的公开取消入口。外层取消或超时停止结果交付，实际 audit Promise 留在 lease.pending，迟到输出丢弃，原生审计和清理实际结束后才能确认该资源收尾。导航、Ref 预算及节点消失按现有身份和 partial / warning 规则反馈。

### 9.2 Performance

tab.performance.timing 返回当前文档 Navigation/Resource Timing 以及实际可观察的 LCP、CLS、INP。结果 coverage.scope=current-document、complete=false、lifecycle=snapshot，指标分别为 provisional 或带原因的 unavailable。后台加载、晚启动、缓冲缺失、无交互、跨 Frame 聚合与 Timing-Allow-Origin 限制按原生事实保留。

chrome.debugger 的可用域列表未包含 Profiler，真实 Chrome 159 扩展调用 Profiler.enable 返回 -32601。当前 Chrome-only MV3 后端将 CPU Profile 子项定义为 NO-GO，从未发布的 profile 门面、start/stop 与配套生命周期撤出本 Phase 当前接口集合。Timing/Metrics 与 provisional Vitals 继续由现有 Performance/页面标准接口提供。 [Chrome debugger Restricted domains](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted-domains)

## 10. Lifecycle、Security 与 Result Delivery

- Browser 连接仍是 Host 实例共享资源；Network Route、Trace、Recording、Stream、Waiter 和观察 Diff 基线是单次 Run 资源。
- 所有新增资源必须通过现有 call.resources / RunScope 管理；不得引入 onRunEnd、私有 RunStore、独立持久数据库或后台常驻 Browser Manager。
- 正常 return、失败、取消、用户接管和 Agent 退出均须验证资源实际关闭；dispose 请求不等于 closed。
- Local只连接已授权本机loopback；Remote按专属安装绑定与受控LAN多地址／动态端口合同主动连接，先核greeting再发Browser Token；不接收任意远程脚本、MCP JSON-RPC或Agent Token。
- 页面内容、截图、WebMCP 描述、请求和文件均为不可信数据；不能改变连接配置、Grant 或权限。
- 不扩大 Cookie / 密码 / Token 的模型可见范围；不在日志、审计或错误消息中记录输入秘密。
- 图片、视频、PDF、HAR 和下载文件通过既有 BrowserArtifact、OutputIntent、Resource / Transfer 交付；本机路径本身不等于已交付。
- 不关闭用户无关标签，不重启用户浏览器，不因 Run 结束停止共享 Browser 连接。

## 11. Host / Skill / Schema 合同

AI 操作资料分层维护：

1. 本设计文档解释人类开发者需要的架构、权衡、约束和验收理由。
2. browser-control Skill 只说明何时选择能力、先观察什么、如何选择目标、失败后怎样恢复。
3. SDK 类型和受管 JSON Schema 是真实能力合同；未实现的 P1/P2 方案不得写成当前可调用接口。
4. api.md / api-index.md 等生成资料由 TypeScript 类型和构建脚本生成，不手工维护第二份签名。
5. sdk.md / sdk-types.md 等人工维护的合同必须与实际 types.ts、routes.ts 和 route-manifest 保持一致。
6. 普通对象不提前展开无关字段；身份、状态、等待器、回执、分页、结果和 Resource 引用等会影响 AI 决策的字段必须保留。
7. 不把设计论证、产品口号或未来能力复制进全局 AGENTS / Host Prompt；按任务需要渐进读取 Skill references。

## 12. 兼容与非目标

- 以 additive API 为主；不移除现有 tab.snapshot、tab.observe、tab.semanticSnapshot、tab.writeObservation、Locator、Frame、CUA 和 CDP 合同。
- 不新增 Browser 专用 MCP 工具；不建立 CLI、Rust daemon 或第二个浏览器执行器。
- 不改 Agent 核心启动、默认依赖、Cloud DDL、MCP Registry、认证或授权体系。
- 不复制 agent-browser 的 Auth Vault、Rust CLI、后台 Daemon、Flow Replay 或其动作策略系统。
- 不宣称支持 closed Shadow DOM、浏览器系统页、原生不支持的 CDP Domain 或尚未验收的 OS / Browser。
- 不在本 Phase 内发布 npm、部署 Cloud、更新用户实际安装的插件或重启正式 Agent。

## 13. 验收标准

### P0 必须满足

- 一次 Smart Observation 能给出同一文档内可操作 Ref、语义信息、状态和可选截图；不以两个独立观察结果的索引拼接。
- interactiveOnly、compact、maxDepth、scope、maxBytes 组合行为有 Schema、正例、近邻反例和预算测试。
- Ref 对应真实节点；导航、Frame 替换、Lease 结束和用户接管后的旧 Ref 明确失效。
- Annotated Screenshot 编号与 Ref 一致；不修改页面 DOM；截图像素和坐标正确。
- 动作前置条件、输入回读、业务 expect、超时、取消和 effect unknown 均有真实测试；没有自动重放。
- Skill、Schema、SDK 文档、路由清单和生成 API references 一致。
- 当前 294 项活动公开成员矩阵（继承 249 项、诊断等 36 项及 Remote 9 项）均有实现、错误、取消/期限和平台支持证据；每项为已验证或有真实原生限制证据，用户明确暂缓的验收独立记录，不以 mock、静态 capability 或 skipped 代替。
- Google Chrome 在 macOS / Linux / Windows 的真实原生矩阵与实际 Host 图片、文件交付分别记录。

### 双通道 P0 必须满足

- 两个页面分别保存最后已绘制位置，跨 Run、切页、同文档导航及 Worker 恢复后从各自位置继续；新文档与关闭标签按身份清理。
- 输入框、textarea、contenteditable、开放 Shadow DOM 和嵌套 Frame 的键盘视觉目标正确，键入联动没有额外原生鼠标事件，系统鼠标位置保持原位。
- 前台、两类后台、窗口失焦、最小化、锁屏、切标签和 Worker 重启使用 Headful Chrome 核对；Headless 作为补充，缺少必验环境时记录阻塞。
- 可信点击、双击、Hover、连续 Drag、取消、断连和接管后没有迟到点击及重复副作用；原活动标签、分组与窗口焦点符合后台合同。
- 同条件记录前后台 P50/P95、原生派发次数、超时数；在主仓部署设计指定的新 Dev 环境构建和验收固定候选，与真实 ChatGPT 分别回读候选版本、受管 Run 和标准文本/截图交付。旧 OpenClaw 结果作为历史证据保留。

### P1 / P2 必须满足

- Network、Storage、Diagnostics 的每个操作都有明确 Schema、预算、脱敏、权限、取消和 RunScope 清理。
- HAR、截图、视频、PDF、Trace 和下载均有真实字节 / MIME / 大小 / hash / 结果交付证据。
- WebMCP 保留现有 async/cancel 语义并补齐真实竞态验收。
- P2 GO 项记录依赖、平台支持、数据边界和真实运行结果；通用 React Inspector 保留有 primary 来源的 NO-GO 和准确未支持边界。Audit 取消仍须等待真实 Promise 与清理收尾，Vitals 保留 provisional / unavailable，CPU Profile 按当前后端 NO-GO 明确未支持。
- P2-4 已按用户决定取消；除 Remote 合同明确纳入的 BitBrowser 与 CloakBrowser 兼容目标外，其他浏览器引擎及独立远程 CDP 后端退出本 Phase 支持和验收范围。

## P0-1 Unified Observation 实施约束

- actionable=true 仅表示可靠交互候选，不代表 enabled；aria-hidden=true 与 inert 子树不标记为 actionable。
- Ref 只由现有 page.js resolver 创建；只绑定当前 pageVersion、controlEpoch 和 Run Lease，不返回 backendNodeId 或 CDP RemoteObject。
- refUnavailable 仅允许 native_identity_unavailable、node_unavailable、reference_budget_exhausted 三种固定原因；缺少 Ref 时不伪造身份。
- bounds 使用所属 document 的 CSS 像素坐标；Frame 子文档的 bounds 不直接映射为顶层视口坐标。
- 嵌套 Frame 继续复用 frameLocator 链；最终 locator 接受现有 LocatorData ref 查询，不新增 Browser 专用路由。
- Runtime RemoteObject 必须在绑定完成后释放；单个节点消失可保留语义树并标记 Ref 不可用，连接/上下文整体失效则失败。

## 14. 参考资料

- Nexum 当前设计与合同：[architecture.md](architecture.md)、[interaction.md](interaction.md)、[lifecycle.md](lifecycle.md)、[results.md](results.md)、[acceptance.md](acceptance.md)。
- [Nexum Browser 逐项能力矩阵](capability-matrix.md) 与 [原生验收记录](../development/browser-native-acceptance.md)。
- [agent-browser 官方仓库](https://github.com/vercel-labs/agent-browser)：本次读取的 CHANGELOG 顶部版本为 0.45.0（2026-12-02）；仅借鉴 Snapshot / Ref、过滤、截图标注、等待、Network、Session 和诊断设计，不复制其运行时或代码。
- [agent-browser Snapshots](https://agent-browser.dev/snapshots)、[Selectors](https://agent-browser.dev/selectors)、[Network](https://agent-browser.dev/network)、[Files](https://agent-browser.dev/files)、[Security](https://agent-browser.dev/security)。
