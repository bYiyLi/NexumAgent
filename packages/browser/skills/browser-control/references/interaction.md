# 页面交互与业务确认

需要当前 Tab 时先按 [初始化与发现](bootstrap.md) 取得真实目标。

## 导航与等待

`expectNavigation(action)` 的 action 留在 Node；先建立真实导航等待条件，再触发当前已确认的页面操作，避免漏掉导航结果。

`tab.navigate(url,{waitUntil})` 等待实际顶层导航的指定阶段，允许站点正常重定向；完成后用 `await tab.url()` 观察最终地址。方法 timeoutMs 不会延长 Run 期限；出现 TIMEOUT/取消时先检查原操作的 dispatched/effect 和实际目标状态。若原操作可能已派发，不重新点击或提交以制造同一个事件；按原目标查询事实。`waitForURL` 或显式带 `url` 的导航等待仍按指定地址精确匹配；它们不会因某个不同地址已经加载而返回成功。

## 观察、定位与业务确认

页面操作先用已登记的 `browser/observe.js` 或 `tab.semanticSnapshot()` 获取当前结构及定位属性；需要同一 Run AX 增量时再使用 `tab.observe({full:true})`。再用 `tab.playwright.getByRole/getByLabel/getByText/locator` 定位当前元素。Locator 会在操作时重新查询，包括开放 Shadow DOM 与实际生效的 Slot 分配；CSS 在各实际根内匹配，不制造跨根或 Slot 父子关系。跨组件使用 `tab.playwright.locator("#host").getByRole(...)`，进入 iframe 仍使用 `frameLocator`。同名目标先缩小范围，不自动取首个；closed Shadow 不猜测内部元素。固定 ref、dialog、chooser 等过期后需重新观察，不能把旧 ID 改猜成另一个元素。

`locator.click({position:{x:20,y:15}})` 和 `dblclick` 的位置相对元素当前矩形左上角，使用元素所在文档的 CSS 坐标，不填时取中心；iframe 的偏移和缩放由 SDK 转换。指定位置必须在元素矩形内，且该点未被遮挡；中心可用不能替代指定点可用。越界报 `INVALID_ARGUMENT`，持续遮挡可能报 `INVALID_TARGET` 或在外层期限到达时返回 `TIMEOUT`，不会点击覆盖层。先重新观察，不盲目重试。

点击或输入后检查返回的实际状态。若出现 `INPUT_UNCONFIRMED` 或 `effect: unknown`，输入可能已送达：先重新观察，不自动再次点击、提交或选择文件。

点击成功只说明网页接收了输入，不代表异步业务完成。保存、支付或提交后，应等待或回读可观察的完成结果（例如确认文字或目标 URL）；确认不了就报告未知，不重复提交。

若使用 AX 增量观察，首次用 `tab.observe({full:true})`，后续可用 `tab.observe()` 获取变化；需要验证点击后的业务结果时，在点击之前提供等待条件：

以下片段的 `tab` 必须先在同一次脚本中按上方方式获取，不能单独提交为完整脚本。

```javascript
const before = await tab.observe({ full: true });
const result = await tab.playwright.getByRole("button", { name: "保存" }).click({
  expect: { kind: "text", value: "保存成功", timeoutMs: 15000 },
  timeoutMs: 20000,
});
return { before: before.url, matched: result.matched, after: await tab.observe() };
```

`PlaywrightLocator.click({expect})`、`dblclick({expect})` 和 `tab.click(ref,{expect})` 会等待已指定的页面条件，例如文字、导航或 URL 匹配。返回 `EXPECTATION_UNCONFIRMED` 表示业务完成尚未证实，原输入可能已经发生，不能自动重放。无 `expect` 的点击不证明异步业务结果。

同步触发原生 JavaScript 弹窗时，Browser 可依据本次输入后观察到的新弹窗返回控制权；此时使用 `tab.getJsDialog()` 查看并按用户授权处理，不要重复点击。若已指定业务 `expect`，弹窗出现不代表业务条件满足，仍返回 `EXPECTATION_UNCONFIRMED`，并保留原始输入效果未知的语义。

只需要文本 DOM 快照时，在取得当前 tab 后使用 `return await tab.playwright.domSnapshot();`，不必加载全部 API 声明。

## 后台交互与视觉反馈

普通操作保持后台执行；用户明确要求展示时，使用 tabs.select 或 tabs.new(url,{active:true})。已有用户标签保留其窗口与分组。需要解释 visibility 或交还控制时读 [用户接管](takeover.md)。

Linux Chrome 窗口失焦或焦点无法确认时，点击、双击、拖拽、AX 点击及 Raw 鼠标按下会在派发前返回 `CAPABILITY_NOT_ALLOWED`；窗口焦点与浏览器原生平台均无法确认时也拒绝。释放和清理仍执行。`background_input_unavailable` 是组件内诊断，SDK 不保证 `reason` 透传，不从 code 补造该字段。依据实际 `code/dispatched/effect` 与页面状态处理：全新点击在首次输入前被拒绝时为 `false/none`，已有输入仍保留实际 unknown。不自动聚焦窗口或重放。用户明确要求展示时仍须遵守现有标签所有权和 visibility 限制。

键入前蓝色指针跟随已确认的控件；无目标文字输入跟随可靠的可编辑焦点。全局快捷键或坐标不可用时保持当前位置。每页指针独立记忆，视觉会按实际输入和业务回执反馈。操作完成仍按当前页面信号确认，取消、超时或断连后效果未知时先重新观察。

`ControlOrMeta` 按浏览器原生平台解析。原生平台无法确认时，含该键的动作在派发前明确失败；按实际 `code/dispatched/effect` 判断，不依赖组件内诊断标识透传。核实浏览器实际平台后可使用显式 `Control` 或 `Meta`，不要从远端 Agent 系统或网页指纹猜测。

## 使用 Unified Observation Ref

当前 Run 的 tab.semanticSnapshot() 返回 actionable=true 且带 ref 的节点时，优先使用该 Ref。主文档使用 `await tab.click(ref)`。单层 Frame 使用 `await (await tab.frame(framePath[0])).click(ref)`。嵌套 Frame 按 framePath 顺序构造 frameLocator 链，再用 locator({kind:"ref",ref,pageVersion:observation.target.pageVersion})。结构化 Ref 对象由 FrameLocator.locator 接收，主文档的 tab.locator 和 tab.playwright.locator 接收 CSS 字符串。refUnavailable 或无 Ref 时再使用语义 Locator。遇到 STALE_REF 必须重新观察。不得按名称、首个匹配项或旧坐标自动重试。

当前 `tab.click(ref)` 的 options 接受 timeoutMs、button、modifiers、clickCount、position 和页面级 expect。以下示例适用于页面中有唯一“保存”按钮的情形，Ref 在同一 Run 内观察并使用。

```javascript
const observation = await tab.semanticSnapshot();
const matches = observation.nodes.filter(
  node => node.tag === "button" && node.name === "保存" && node.actionable === true,
);
if (matches.length !== 1 || !matches[0]?.ref) {
  throw new Error("未观察到唯一的保存按钮 Ref");
}
return await tab.click(matches[0].ref, {
  expect: { kind: "text", value: "保存成功", timeoutMs: 15000 },
});
```

需要在点击前建立导航等待时，使用已有的 `tab.playwright.expectNavigation(() => tab.click(ref), options)`。
