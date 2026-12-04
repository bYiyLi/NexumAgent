# 截图比较与有界录制

先按 [初始化与发现](bootstrap.md) 取得真实 Tab；普通截图与 Ref 标注见 [观察与截图](observation.md)，精确参数见 [API 索引](api-index.md)。

## 截图像素比较

`tab.visual.capture({maxEdgePx?})` 为当前 Run 保存截图比较基线，返回 id、目标文档身份、实际尺寸和滚动位置。maxEdgePx 仅显式设置时缩小，范围 1..16384。每 Run 最多 4 个基线，保留像素数据总预算 32 MiB。

在同一 Run 执行已授权页面操作后，使用 `tab.visual.diff(id,{threshold:0,image:true})`。threshold 是 0..255 的通道差阈值；返回 changed、changedPixels、totalPixels、pixelChangeRatio，可选 image 为原生 PNG Uint8Array。目标、文档、视口、图像尺寸或滚动位置不一致时拒绝比较，不将两个不相干页面解释为变化。

基线 ID 不跨 Run 或导航复用；需要新文档比较时重新建立基线。Diff 只说明像素变化，不证明提交、支付或其他业务已成功。

## MP4 录制

`tab.visual.recording.start(options)` 使用 Chrome 原生屏幕录制，返回当前 Run 的录制 id。参数范围：durationMs 100..30000、frameRate 1..30、maxWidth 1..1920、maxHeight 1..1080、maxBytes 1024..33554432；默认 5000ms、10fps、1280×720、8 MiB。旧版 Chrome 未提供该原生方法时返回 UNSUPPORTED，不改用系统录屏或虚构视频。

到达时长会自动停止；同一 Run 通过 `stop(id)` 领取完整结果。超过字节预算时停止并丢弃数据，`stop(id)` 返回 OUTPUT_TOO_LARGE，不交付截断 MP4。成功结果包括真实 MP4 Artifact、bytes、durationMs、stopReason 和 state=closed。原生没有报告编码丢帧数，droppedFrames=null，不能解释为零丢帧。一个连接最多保留 4 条录制记录，每 Run 最多 2 条，未领取结果也计入保留预算。

以下片段用于已授权录制当前页面的任务：

```javascript
const recording = await tab.visual.recording.start({ durationMs: 1000, maxBytes: 1048576 });
await tab.playwright.waitForTimeout(1100);
const result = await tab.visual.recording.stop(recording.id);
return { type: "resource_link", path: result.artifact.path };
```

Run 结束时未领取的视频数据会丢弃并清理采集资源；这不等于已经交付文件。当前没有通用 AI Host 增量媒体合同，不提供 Host 实时帧流；使用最终视频 Artifact，不创建浏览器私有实时消息通道。
