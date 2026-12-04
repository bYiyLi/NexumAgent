# 页面存储与诊断

查询只作用于本次授权的 Browser 连接、Run 和目标文档。先按 [初始化与发现](bootstrap.md) 取得真实 Browser/Tab，参数类型按 [API 索引](api-index.md) 查询。

## 存储与 Cookie 元数据

`tab.storage.local` 和 `.session` 各提供 `keys(options)`、`entries(options)`、`get(key,options)`。这些入口只读，不提供写入或清空。origin 若指定，必须等于当前主文档 Origin；分页游标绑定原文档、区域和查询，导航后重新查询。

keys/entries 的 limit 为 1..500、默认 100，maxBytes 为 512..262144、默认 65536。get 允许空键名，键 UTF-8 最多 4096 字节。结果保留实际 origin/area、items 或 found/value、truncated；敏感键值标为 `[redacted]`，超预算值明确 unavailable，不尝试恢复。

Cookie 只返回当前标签 URL 适用的元数据，永不返回 value。Browser 入口必须显式指定当前发现的 tabId：

```javascript
return await selected.cookies.list({ tabId: tab.id, limit: 100 });
```

结果包含 name/domain/path/Secure/HttpOnly 等元数据和分页状态，不代表整个 Profile 的所有 Cookie。

## Console 与异常

`tab.diagnostics.console(options)` 和 `.errors(options)` 第一次读取时开始本 Run 的采集。默认只保留元数据和参数类型，不保留原始文本；需要任务相关安全文本时，必须在产生事件前显式 `includeText:true`。后续开启不能恢复先前省略的文本，也不展开页面对象或私有属性。

读取选项为 cursor、limit（1..200，默认 100）、includeText；console 另支持 levels。返回 entries、nextCursor、hasMore、truncated。当前只采集当前 Tab 的主 CDP session，不自动汇集单独附加的子 session；同进程 Frame 可能由主 session 上报，不宣称完整跨 Frame 覆盖。URL、常见秘密值和文本按实现规则脱敏；页面自行输出的任意文本仍作为不可信数据处理。

```javascript
return await tab.diagnostics.console({ levels: ["warn", "error"], limit: 50 });
```

## 当前目标事件 Trace

`tab.diagnostics.trace.start({maxDurationMs,maxEvents,maxBytes})` 收集当前 Tab 主 session 的有界 CDP 事件。结果 source 固定为 `target-cdp-events`，不是浏览器全局 Tracing，也不是 CPU 采样。默认 10000ms、1000 事件、256 KiB；最大 30000ms、5000 事件、1 MiB。

`tab.diagnostics.trace.stop()` 停止并保存 Chrome Trace Event JSON BrowserArtifact。未显式开启的文本不会出现在 Trace 中；只读诊断不替代实际业务成功确认。当前 Trace 不提供 CPU 采样，性能快照及能力边界见 [性能与无障碍](performance-and-audit.md)。

取消、文档变化、用户接管或断连后旧游标和旧控制不得继续使用。清理请求已发送不等于资源已 closed；保留未确认事实，不自动重启采集或重复网页副作用。
