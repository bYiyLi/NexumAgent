# iOS 与 Simulator

当前公开接线为 `ios-simulator`，使用扩展已批准配置中明确绑定的 deviceId 和专属 loopback WDA endpoint。设备 ID 来自当次发现，endpoint 由扩展配置管理。当前普通 Client 的 Android 工厂只适用于 Android。

Simulator 需要原生 Mac 上可用的 Xcode、simctl、iOS Runtime 和已启动的 WDA。缺少这些前置条件时报告实际缺口。当前阶段已有 WDA HTTP / XML 契约测试，Simulator 和真实 iPhone 的设备验收仍待完成。真实 iPhone 的公开发现/连接入口、WDA 构建签名和 USB 生命周期尚待交付。用户请求真机操作时报告该缺口与已核对的设备状态，保留原目标供后续恢复。

连接后读取 capabilities，再使用 `screen.observe`、`screen.screenshot`、`ui.tapNode`、`actions.tap/swipe/type` 中实际可用的操作。观察来源为 `wda-xctest`，UI 坐标单位为 pt，截图尺寸单位为 px。坐标动作传入该观察的 coordinateUnit，保留覆盖范围 warnings。

WDA 的输入作用于已聚焦控件。清空、任意按键、Android 全局动作、通知监听和短信网关的可用性分别读取能力及真实错误。Node 内部 WDA 代码存在仅说明相应实现，真实 iPhone 支持需有匹配的设备验收记录。

完成后通过 `devices.disconnect` 关闭本次受管 Session。WDA endpoint 已有其他 Session 时保留占用状态，由用户指定合适的目标或会话归属。
