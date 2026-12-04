# 网络观察、拦截与 HAR

需要当前 Tab 时先按 [初始化与发现](bootstrap.md) 取得真实目标；精确类型按 [API 索引](api-index.md) 查询。

## 观察请求

`tab.network.requests({limit,url,method,resourceType,cursor})` 第一次调用才开始当前 Run 的网络采集，不回填先前历史。limit 为 1..100，默认 50；结果为 requests、truncated 和可选 nextCursor。沿返回的游标续读，不拼造请求 ID 或将另一 Run 的 ID 用于当前目标。

`tab.network.request(id,{requestBody:true,responseBody:true,maxBytes:65536})` 按实际需求显式读取正文。默认只读脱敏摘要与 Header；maxBytes 为 1..262144，每个 Run/Tab 正文总预算 1 MiB。正文可能被截断、脱敏，或因 binary、not_finished、not_available、budget_exhausted 不可用。不可用不等同空正文；不要换用原始 CDP 或其他环境绕过隐去的凭据。

## 请求变更

仅在用户任务授权请求变更时使用 `tab.network.route(matcher,action)`。matcher 为 `{urlPattern,method?,resourceType?}`，URL pattern 使用 `*`、`?`；action 为 `{type:"abort",reason?}` 或 `{type:"fulfill",status,headers?,body?}`。fulfill 只作用于创建规则时精确页面 Origin，不放宽 CORS、不添加跨域凭据权限。

规则返回真实 id，完成后可 `await tab.network.unroute(id)`。最多 64 条、规则数据合计 1 MiB；字符串 body UTF-8 不超过 262144 字节。导航或控制身份变化会使旧规则失效，Run 结束清理本次规则，不清理其他任务的资源。已派发请求效果未知时先核对页面或服务器事实，不自动重放请求。

## 导出 HAR

`tab.network.har.start({maxEntries,maxBytes,maxDurationMs})` 在当前 Run 开始采集；默认 500 项、2 MiB、30000ms，最大 1000 项、4 MiB、120000ms。默认不收集正文，Cookie、Authorization 等凭据字段被脱敏。到达时长或预算后停止新增，结果反映实际截断。

以下片段用于已经授权重新加载页面并导出本次请求记录的任务：

```javascript
await tab.network.har.start({ maxDurationMs: 5000, maxBytes: 1048576 });
await tab.reload();
const har = await tab.network.har.stop();
return { type: "resource_link", path: har.path };
```

HAR 是已保存的 JSON BrowserArtifact，包含真实大小与 SHA-256。直接返回本机路径字符串不等于交付；完整交付规则见 [下载与资源](downloads.md)。
