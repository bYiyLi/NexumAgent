# Nexum browser

这是 Nexum 的可选浏览器客户端、受管扩展与匹配 MV3 插件源码。Agent 默认不安装或启用它；普通 `import "@nexum-hub/browser"` 和 `createBrowserClient(browser)` 不监听端口、不扫描浏览器。

本包当前处于开发验证阶段，产品支持范围为 Google Chrome，计划先通过 npm 的 `next` 标签发行。客户端接口、Node loopback 服务和 MV3 原生路由正在组合验证；本机 fixture 结果不表示 Chrome 三平台、全部高阶能力或 npm 发行已验收。当前进度与具体缺口见 [实现台账](implementation.json)。

普通入口：

```javascript
import { createBrowserClient } from "@nexum-hub/browser";
const client = createBrowserClient(browser);
const choices = await client.browsers.list();
const selected = await client.browsers.get(choices[0].id);
const tabs = await selected.tabs.list();
const tab = await selected.tabs.get(tabs[0].id);
return await tab.writeObservation();
```

需要结构化数据时使用 `tab.semanticSnapshot()`；需要文本加原生 JPEG 时使用 `tab.writeObservation({screenshot:true})`。已登记的具名 `browser/observe.js` 可直接从发现结果传 browserId/tabId。观察树覆盖当前支持的已挂载/渲染语义结构，不是全部 HTML 或业务数据；开放 Shadow DOM 可直接使用现有 Locator；Frame 必须显式定位，closed Shadow 不穿透，不可用范围通过 coverage/warnings 表达。旧 AX 与 DOM 快照接口仍可独立调用。

观察支持 interactiveOnly、compact、maxDepth、maxBytes 和当前文档 scope。annotate:true 配合 screenshot:true 返回页面外合成的 Ref 编号截图，diff:true 在同 Run 文档内维护基线。写操作回读同一控件，并可通过 expect 核对本地或业务条件；效果未知不自动重放。

当前候选另提供 `tab.network`、`tab.storage`、`selected.cookies`、`tab.diagnostics`、`tab.visual`、`tab.performance` 和 `tab.audit`。存储与 Cookie 查询只读且不返回 Cookie value；Console/异常默认只保留元数据，事件 Trace 是当前 Tab 主 session 的 target-cdp-events。截图 Diff 比较同一身份和视口，录制返回有界原生 MP4；当前没有 AI Host 实时帧流。性能快照明确临时覆盖，无障碍审计返回规则与 Ref，实际可用性及参数以匹配版本 SDK/Schema 为准。

`browser` 来自当前运行注入的受管方法表。普通 Node 客户端只构造公开门面；实际 I/O 逐项调用已经注册的公共扩展方法。未实现或未注册的方法明确失败。

平台注册入口为 `@nexum-hub/browser/nexum` 的默认 `createExtension(host)`。它只使用 `@nexum-hub/sdk` 当前公开类型和标准 Node/WS。模块顶层不初始化服务，工厂先登记冷资源，启用成功才监听本 profile 固定 loopback 端口。

[浏览器 Skill](skills/browser-control/SKILL.md) · [连接](skills/browser-control/references/connection.md) · [生命周期](skills/browser-control/references/lifecycle.md)
