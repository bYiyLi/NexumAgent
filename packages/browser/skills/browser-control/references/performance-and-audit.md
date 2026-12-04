# 性能与无障碍审计

按 [初始化与发现](bootstrap.md) 取得当前目标，仅在任务需要时运行专项诊断；完整参数和返回类型见 [API 索引](api-index.md)。

## 性能快照

`tab.performance.timing({limit,maxBytes})` 读取当前文档 Navigation/Resource Timing 和可用的缓冲 Web Vitals。limit 为 1..500、默认 100，maxBytes 为 4096..1048576、默认 262144。URL 脱敏，观察器读取后断开。

LCP/CLS/INP 只能是 provisional 或 unavailable；coverage 明确 snapshot、complete=false。后台、晚接入、缺少真实交互或缓冲历史不足时，不能将缺失值写成 0，也不能宣称最终 Core Web Vitals 或跨 Frame 汇总。

`tab.performance.metrics()` 读取当前目标的原生 Chrome Performance 数值指标。

CPU Profile 的可行性结论为 no-go，没有公开采样入口。Chrome 扩展 debugger 的[允许协议域](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted-domains)包含 Performance，未包含 Profiler；不要猜测调用方法或改用其他通道绕过该边界。[当前目标事件 Trace](storage-and-diagnostics.md)也不提供 CPU 采样。

## 无障碍审计

`tab.audit.accessibility(options)` 使用随包的 axe-core，在指定文档中运行规则并给问题节点绑定真实 Ref。可选 framePath 是最多 8 层实际 Frame selector；不自动审计所有子 Frame。runOnly 支持 `wcag2a`、`wcag2aa`、`wcag21a`、`wcag21aa`、`wcag22aa`、`wcag2aaa`、`best-practice`。

输出只保留静态规则帮助、计数、影响级别与 Ref，不输出 HTML、输入值、选择器或内部检查数据。maxNodes 为 1..1000、默认 100；maxBytes 为 1024..1048576、默认 262144。10,000 个 DOM 元素是工作预算，maxNodes 是返回节点预算，两者不同。coverage/warnings/truncated 表达未审计 Frame、无法绑定节点及预算限制。

```javascript
return await tab.audit.accessibility({ runOnly: ["wcag2a", "wcag2aa"], maxNodes: 100 });
```

timeoutMs 与 Run 剩余期限共同约束审计等待，但不承诺硬抢占已经派发的 axe 执行；取消后的实际原生任务和注入清理仍须确认。审计结果不是完整 WCAG 合规认证。通用 React Tree Inspector 当前为可行性 no-go 结论，没有可调用的猜测入口，也不读取 React 私有 Fiber、props 或 state。
