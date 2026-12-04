# Nexum browser 逐成员开发与验收清单

22 个来源接口、148 个来源成员及 X001–X102 共 102 条原始额外验收项保留稳定 ID；B002/B011/B145 的独立文档方法已撤销，改用 browser-control Skill 引用。另有 X103–X104 两项后续语义观察成员。Phase 55 的 X105–X143 保留原 ID，其中 CPU Profile 的 X139–X141 为 NO-GO，诊断等活动新增 36 项；Remote 的 X144–X152 另增 9 项（6 个方法、3 个门面属性），包括安装身份管理门面与重置方法。当前活动公开成员为 145 + 102 + 2 + 45 = 294。本文与 [JSON 清单](capability-matrix.json) 只定义稳定 ID、目标和契约映射，不维护一份重复的实现状态。公开入口和路由范围见 [implementation.json](../../packages/browser/implementation.json)，实际环境、源码和通过/失败证据见 [原生验收记录](../development/browser-native-acceptance.md)。完整签名和类型见 [SDK 契约](sdk.md) 与 [类型](sdk-types.md)。

| ID   | 来源接口/成员                           | Nexum browser 对应                    |
| ---- | --------------------------------------- | ------------------------------------- |
| B001 | Agent.browsers                          | `client.browsers`                     |
| B002 | Agent.documentation                     | 已撤销；读取 Skill 引用                |
| B003 | Browsers.get                            | `client.browsers.get`                 |
| B004 | Browsers.getDefault                     | `client.browsers.getDefault`          |
| B005 | Browsers.getForUrl                      | `client.browsers.getForUrl`           |
| B006 | Browsers.list                           | `client.browsers.list`                |
| B007 | Browser.browserId                       | `selectedBrowser.browserId`           |
| B008 | Browser.capabilities                    | `selectedBrowser.capabilities`        |
| B009 | Browser.tabs                            | `selectedBrowser.tabs`                |
| B010 | Browser.user                            | `selectedBrowser.user`                |
| B011 | Browser.documentation                   | 已撤销；读取 Skill 引用       |
| B012 | Browser.history                         | `selectedBrowser.history`             |
| B013 | Browser.nameSession                     | `selectedBrowser.nameSession`         |
| B014 | BrowserUser.claimTab                    | `selectedBrowser.user.claimTab`       |
| B015 | BrowserUser.getTabContext               | `selectedBrowser.user.getTabContext`  |
| B016 | BrowserUser.openTabs                    | `selectedBrowser.user.openTabs`       |
| B017 | Tabs.content                            | `selectedBrowser.tabs.content`        |
| B018 | Tabs.get                                | `selectedBrowser.tabs.get`            |
| B019 | Tabs.list                               | `selectedBrowser.tabs.list`           |
| B020 | Tabs.new                                | `selectedBrowser.tabs.new`            |
| B021 | Tabs.selected                           | `selectedBrowser.tabs.selected`       |
| B022 | Tab.ax                                  | `tab.ax`                              |
| B023 | Tab.capabilities                        | `tab.capabilities`                    |
| B024 | Tab.clipboard                           | `tab.clipboard`                       |
| B025 | Tab.content                             | `tab.content`                         |
| B026 | Tab.cua                                 | `tab.cua`                             |
| B027 | Tab.dev                                 | `tab.dev`                             |
| B028 | Tab.dom_cua                             | `tab.dom`                             |
| B029 | Tab.id                                  | `tab.id`                              |
| B030 | Tab.playwright                          | `tab.playwright`                      |
| B031 | Tab.back                                | `tab.goBack`                          |
| B032 | Tab.close                               | `tab.close`                           |
| B033 | Tab.forward                             | `tab.forward`                         |
| B034 | Tab.getJsDialog                         | `tab.getJsDialog`                     |
| B035 | Tab.goto                                | `tab.navigate`                        |
| B036 | Tab.markDeliverable                     | `tab.markDeliverable`                 |
| B037 | Tab.markHandoff                         | `tab.markHandoff`                     |
| B038 | Tab.reload                              | `tab.reload`                          |
| B039 | Tab.requestManualHandoff                | `tab.requestUserTakeover`             |
| B040 | Tab.requestUserTakeover                 | `tab.requestUserTakeover`             |
| B041 | Tab.screenshot                          | `tab.screenshot`                      |
| B042 | Tab.title                               | `tab.title`                           |
| B043 | Tab.url                                 | `tab.url`                             |
| B044 | AXAPI.click                             | `tab.ax.click`                        |
| B045 | AXAPI.drag                              | `tab.ax.drag`                         |
| B046 | AXAPI.get                               | `tab.ax.get`                          |
| B047 | AXAPI.paste                             | `tab.ax.paste`                        |
| B048 | AXAPI.performSecondaryAction            | `tab.ax.performSecondaryAction`       |
| B049 | AXAPI.pressKey                          | `tab.ax.pressKey`                     |
| B050 | AXAPI.scroll                            | `tab.ax.scroll`                       |
| B051 | AXAPI.selectText                        | `tab.ax.selectText`                   |
| B052 | AXAPI.setValue                          | `tab.ax.setValue`                     |
| B053 | AXAPI.typeText                          | `tab.ax.typeText`                     |
| B054 | AXAPI.write                             | `tab.ax.write`                        |
| B055 | ContentAPI.export                       | `tab.content.export`                  |
| B056 | ContentAPI.exportGsuite                 | `tab.content.exportGsuite`            |
| B057 | ContentAPI.exportYouTubeTranscript      | `tab.content.exportYouTubeTranscript` |
| B058 | CUAAPI.click                            | `tab.cua.click`                       |
| B059 | CUAAPI.double_click                     | `tab.cua.doubleClick`                 |
| B060 | CUAAPI.downloadMedia                    | `tab.cua.downloadMedia`               |
| B061 | CUAAPI.drag                             | `tab.cua.drag`                        |
| B062 | CUAAPI.keypress                         | `tab.cua.keypress`                    |
| B063 | CUAAPI.move                             | `tab.cua.move`                        |
| B064 | CUAAPI.scroll                           | `tab.cua.scroll`                      |
| B065 | CUAAPI.type                             | `tab.cua.type`                        |
| B066 | DomCUAAPI.click                         | `tab.dom.click`                       |
| B067 | DomCUAAPI.double_click                  | `tab.dom.doubleClick`                 |
| B068 | DomCUAAPI.downloadMedia                 | `tab.dom.downloadMedia`               |
| B069 | DomCUAAPI.get_visible_dom               | `tab.dom.getVisibleTree`              |
| B070 | DomCUAAPI.keypress                      | `tab.dom.keypress`                    |
| B071 | DomCUAAPI.scroll                        | `tab.dom.scroll`                      |
| B072 | DomCUAAPI.type                          | `tab.dom.type`                        |
| B073 | PlaywrightAPI.domSnapshot               | `tab.playwright.domSnapshot`          |
| B074 | PlaywrightAPI.elementInfo               | `tab.playwright.elementInfo`          |
| B075 | PlaywrightAPI.elementScreenshot         | `tab.playwright.elementScreenshot`    |
| B076 | PlaywrightAPI.evaluate                  | `tab.playwright.evaluate`             |
| B077 | PlaywrightAPI.expectNavigation          | `tab.playwright.expectNavigation`     |
| B078 | PlaywrightAPI.frameLocator              | `tab.playwright.frameLocator`         |
| B079 | PlaywrightAPI.getByLabel                | `tab.playwright.getByLabel`           |
| B080 | PlaywrightAPI.getByPlaceholder          | `tab.playwright.getByPlaceholder`     |
| B081 | PlaywrightAPI.getByRole                 | `tab.playwright.getByRole`            |
| B082 | PlaywrightAPI.getByTestId               | `tab.playwright.getByTestId`          |
| B083 | PlaywrightAPI.getByText                 | `tab.playwright.getByText`            |
| B084 | PlaywrightAPI.locator                   | `tab.playwright.locator`              |
| B085 | PlaywrightAPI.waitForEvent              | `tab.playwright.waitForEvent`         |
| B086 | PlaywrightAPI.waitForLoadState          | `tab.playwright.waitForLoadState`     |
| B087 | PlaywrightAPI.waitForTimeout            | `tab.playwright.waitForTimeout`       |
| B088 | PlaywrightAPI.waitForURL                | `tab.playwright.waitForURL`           |
| B089 | PlaywrightFrameLocator.frameLocator     | `frame.frameLocator`                  |
| B090 | PlaywrightFrameLocator.getByLabel       | `frame.getByLabel`                    |
| B091 | PlaywrightFrameLocator.getByPlaceholder | `frame.getByPlaceholder`              |
| B092 | PlaywrightFrameLocator.getByRole        | `frame.getByRole`                     |
| B093 | PlaywrightFrameLocator.getByTestId      | `frame.getByTestId`                   |
| B094 | PlaywrightFrameLocator.getByText        | `frame.getByText`                     |
| B095 | PlaywrightFrameLocator.locator          | `frame.locator`                       |
| B096 | PlaywrightLocator.all                   | `locator.all`                         |
| B097 | PlaywrightLocator.allTextContents       | `locator.allTextContents`             |
| B098 | PlaywrightLocator.and                   | `locator.and`                         |
| B099 | PlaywrightLocator.check                 | `locator.check`                       |
| B100 | PlaywrightLocator.click                 | `locator.click`                       |
| B101 | PlaywrightLocator.count                 | `locator.count`                       |
| B102 | PlaywrightLocator.dblclick              | `locator.dblclick`                    |
| B103 | PlaywrightLocator.downloadMedia         | `locator.downloadMedia`               |
| B104 | PlaywrightLocator.evaluate              | `locator.evaluate`                    |
| B105 | PlaywrightLocator.evaluateAll           | `locator.evaluateAll`                 |
| B106 | PlaywrightLocator.fill                  | `locator.fill`                        |
| B107 | PlaywrightLocator.filter                | `locator.filter`                      |
| B108 | PlaywrightLocator.first                 | `locator.first`                       |
| B109 | PlaywrightLocator.getAttribute          | `locator.getAttribute`                |
| B110 | PlaywrightLocator.getByLabel            | `locator.getByLabel`                  |
| B111 | PlaywrightLocator.getByPlaceholder      | `locator.getByPlaceholder`            |
| B112 | PlaywrightLocator.getByRole             | `locator.getByRole`                   |
| B113 | PlaywrightLocator.getByTestId           | `locator.getByTestId`                 |
| B114 | PlaywrightLocator.getByText             | `locator.getByText`                   |
| B115 | PlaywrightLocator.innerText             | `locator.innerText`                   |
| B116 | PlaywrightLocator.isEnabled             | `locator.isEnabled`                   |
| B117 | PlaywrightLocator.isVisible             | `locator.isVisible`                   |
| B118 | PlaywrightLocator.last                  | `locator.last`                        |
| B119 | PlaywrightLocator.locator               | `locator.locator`                     |
| B120 | PlaywrightLocator.nth                   | `locator.nth`                         |
| B121 | PlaywrightLocator.or                    | `locator.or`                          |
| B122 | PlaywrightLocator.press                 | `locator.press`                       |
| B123 | PlaywrightLocator.pressSequentially     | `locator.pressSequentially`           |
| B124 | PlaywrightLocator.selectOption          | `locator.selectOption`                |
| B125 | PlaywrightLocator.setChecked            | `locator.setChecked`                  |
| B126 | PlaywrightLocator.textContent           | `locator.textContent`                 |
| B127 | PlaywrightLocator.type                  | `locator.type`                        |
| B128 | PlaywrightLocator.uncheck               | `locator.uncheck`                     |
| B129 | PlaywrightLocator.waitFor               | `locator.waitFor`                     |
| B130 | PlaywrightDownload.path                 | `download.path`                       |
| B131 | PlaywrightFileChooser.isMultiple        | `fileChooser.isMultiple`              |
| B132 | PlaywrightFileChooser.setFiles          | `fileChooser.setFiles`                |
| B133 | TabClipboardAPI.read                    | `tab.clipboard.read`                  |
| B134 | TabClipboardAPI.readText                | `tab.clipboard.readText`              |
| B135 | TabClipboardAPI.write                   | `tab.clipboard.write`                 |
| B136 | TabClipboardAPI.writeText               | `tab.clipboard.writeText`             |
| B137 | TabDevAPI.logs                          | `tab.dev.logs`                        |
| B138 | AlertDialog.type                        | `dialog.type`                         |
| B139 | AlertDialog.dismiss                     | `dialog.dismiss`                      |
| B140 | BeforeUnloadDialog.type                 | `dialog.type`                         |
| B141 | BeforeUnloadDialog.dismiss              | `dialog.dismiss`                      |
| B142 | ConfirmDialog.type                      | `dialog.type`                         |
| B143 | ConfirmDialog.accept                    | `dialog.accept`                       |
| B144 | ConfirmDialog.dismiss                   | `dialog.dismiss`                      |
| B145 | Documentation.get                       | 已撤销；读取 Skill 引用            |
| B146 | PromptDialog.type                       | `dialog.type`                         |
| B147 | PromptDialog.accept                     | `dialog.accept`                       |
| B148 | PromptDialog.dismiss                    | `dialog.dismiss`                      |

## 计数与完成规则

每个属性、同步组合、异步方法、重载和公开别名都要证明语义；一个底层实现可以覆盖多个别名，但每行必须保留映射与用例。接口数 22、来源成员数 148、来源成员键与 SHA-256 按参考基线核对；B002/B011/B145 已退出活动公开成员。X001–X102 是 102 项原始额外验收项；X103–X104 是后续新增的 2 项语义观察成员。原始参考资料不随公开仓库分发。

每行在实现阶段补入实际文件/导出、Schema/类型、支持的 OS/浏览器、正常与失败/取消/失效用例、执行命令及精确 revision、结果与限制。浏览器原生拒绝的用例可证明错误路径；包未实现不能标为原生不支持或视作通过。

## 额外能力逐项台账

额外能力与 148 成员一起验收；方法别名共用实现，视觉项需要真实页面证据。

| ID   | 组           | 目标                                     |
| ---- | ------------ | ---------------------------------------- |
| X001 | 页面便捷     | tab.snapshot                             |
| X002 | 页面便捷     | tab.click                                |
| X003 | 页面便捷     | tab.fill                                 |
| X004 | 页面便捷     | tab.press                                |
| X005 | 页面便捷     | tab.selectOption                         |
| X006 | 页面便捷     | tab.scroll                               |
| X007 | 页面便捷     | tab.hover                                |
| X008 | 页面便捷     | tab.focus                                |
| X009 | 页面便捷     | tab.waitFor                              |
| X010 | 页面便捷     | tab.locator                              |
| X011 | 文件         | tab.setFiles                             |
| X012 | 文件         | tab.downloads                            |
| X013 | 文件         | tab.saveDownload                         |
| X014 | 视口         | tab.setViewport                          |
| X015 | 视口         | tab.resetViewport                        |
| X016 | 窗口         | selectedBrowser.windows.list             |
| X017 | 窗口         | selectedBrowser.windows.getAll           |
| X018 | 窗口         | selectedBrowser.windows.create           |
| X019 | 窗口         | selectedBrowser.windows.update           |
| X020 | 标签组织     | selectedBrowser.tabs.query               |
| X021 | 标签组织     | selectedBrowser.tabs.move                |
| X022 | 标签组织     | selectedBrowser.tabs.update              |
| X023 | 标签组织     | selectedBrowser.tabs.group               |
| X024 | 标签组织     | selectedBrowser.tabs.ungroup             |
| X025 | 标签组织     | selectedBrowser.tabs.close               |
| X026 | 标签组       | selectedBrowser.tabGroups.query          |
| X027 | 标签组       | selectedBrowser.tabGroups.get            |
| X028 | 标签组       | selectedBrowser.tabGroups.update         |
| X029 | 标签组       | selectedBrowser.tabGroups.move           |
| X030 | 书签         | selectedBrowser.bookmarks.search         |
| X031 | 书签         | selectedBrowser.bookmarks.getTree        |
| X032 | 书签         | selectedBrowser.bookmarks.create         |
| X033 | 书签         | selectedBrowser.bookmarks.update         |
| X034 | 书签         | selectedBrowser.bookmarks.move           |
| X035 | 书签         | selectedBrowser.bookmarks.remove         |
| X036 | 审计         | selectedBrowser.management.getAuditTrail |
| X037 | 资产         | tab.assets.list                          |
| X038 | 资产         | tab.assets.download                      |
| X039 | 资产         | tab.assets.bundle                        |
| X040 | 导出         | tab.exportFile                           |
| X041 | WebMCP       | tab.webmcp.listTools                     |
| X042 | WebMCP       | tab.webmcp.invokeTool                    |
| X043 | WebMCP       | tab.webmcp.fetchTools                    |
| X044 | CDP          | tab.cdp.send                             |
| X045 | CDP          | tab.cdp.events                           |
| X046 | CDP          | tab.cdp.cursor                           |
| X047 | CDP          | tab.cdp.readEvents                       |
| X048 | 可见性       | selectedBrowser.visibility.get           |
| X049 | 可见性       | selectedBrowser.visibility.set           |
| X050 | 无障碍便捷   | tab.ax.snapshot                          |
| X051 | DOM 便捷     | tab.dom.fill                             |
| X052 | 视觉         | virtualCursor                            |
| X053 | 视觉         | taskTabGroup                             |
| X054 | 视觉         | faviconActiveAndResult                   |
| X055 | 视觉         | nativeDebuggerCancel                     |
| X056 | 视觉         | followSessionTab                         |
| X057 | 开发日志便捷 | tab.devLogs                              |
| X058 | 页面便捷     | `tab.evaluate`                           |
| X059 | 键盘         | `tab.keyboardDown`                       |
| X060 | 键盘         | `tab.keyboardUp`                         |
| X061 | Frame        | `tab.frame`                              |
| X062 | 对话框       | `tab.dialogAccept`                       |
| X063 | 对话框       | `tab.dialogDismiss`                      |
| X064 | 内容便捷     | `tab.contentExport`                      |
| X065 | 导出便捷     | `tab.exportGsuite`                       |
| X066 | 导出便捷     | `tab.exportYouTubeTranscript`            |
| X067 | 剪贴板便捷   | `tab.clipboardReadText`                  |
| X068 | 剪贴板便捷   | `tab.clipboardWriteText`                 |
| X069 | 剪贴板便捷   | `tab.clipboardRead`                      |
| X070 | 剪贴板便捷   | `tab.clipboardWrite`                     |
| X071 | 事件等待便捷 | `tab.playwright.waitForDownload`         |
| X072 | 事件等待便捷 | `tab.playwright.waitForFileChooser`      |
| X073 | Frame        | `frame.snapshot`                         |
| X074 | Frame        | `frame.click`                            |
| X075 | Frame        | `frame.fill`                             |
| X076 | Frame        | `frame.locator`                          |
| X077 | Frame        | `frame.frameLocator`                     |
| X078 | Frame        | `frame.getByLabel`                       |
| X079 | Frame        | `frame.getByPlaceholder`                 |
| X080 | Frame        | `frame.getByRole`                        |
| X081 | Frame        | `frame.getByTestId`                      |
| X082 | Frame        | `frame.getByText`                        |
| X083 | Frame        | `frame.waitFor`                          |
| X084 | 视口能力     | `selectedBrowser.viewport.set`           |
| X085 | 视口能力     | `selectedBrowser.viewport.reset`         |
| X086 | 绑定 WebMCP  | `webMcpTools.invokeTool`                 |
| X087 | 受管等待器   | `browser.waiters.arm`                    |
| X088 | 受管等待器   | `browser.waiters.get`                    |
| X089 | 受管等待器   | `browser.waiters.cancel`                 |
| X090 | 能力发现     | `selectedBrowser.capabilities.list`      |
| X091 | 能力发现     | `selectedBrowser.capabilities.get`       |
| X092 | 能力发现     | `tab.capabilities.list`                  |
| X093 | 能力发现     | `tab.capabilities.get`                   |
| X094 | 浏览器元数据 | `selectedBrowser.name`                   |
| X095 | 浏览器元数据 | `selectedBrowser.type`                   |
| X096 | 浏览器元数据 | `selectedBrowser.profileName`            |
| X097 | 标签便捷     | `selectedBrowser.tabs.select`            |
| X098 | 对话框元数据 | `AlertDialog.message`                    |
| X099 | 对话框元数据 | `BeforeUnloadDialog.message`             |
| X100 | 对话框元数据 | `ConfirmDialog.message`                  |
| X101 | 对话框元数据 | `PromptDialog.message`                   |
| X102 | 组织元数据   | `selectedBrowser.management.tabs.get`    |

## 后续语义观察成员

以下两项不计入原始 X001–X102 的 102 项额外验收基线，但计入当前活动公开成员总数。

| ID | 组 | 目标 |
| --- | --- | --- |
| X103 | 语义观察 | tab.semanticSnapshot |
| X104 | 语义观察 | tab.writeObservation |

原始额外项 X001–X102 仍为 102 条；X103–X104 是另外 2 项语义观察成员。当前活动公开成员为 294 项，不改变来源基线 22 个接口/148 个成员的历史计数。参数/返回适配以 SDK 正文与机器清单 declarations 为准；Avru 类型字段的明确转换见 sourceTypeAdaptations，不能仅按方法名计数宣称完整。此前 292 项、288 项及 285 项候选的原始原生证据按其实际身份保留，不改写为本候选结果。

## Phase 55 诊断、视觉与专项审计成员

X105–X143 保留本阶段分配的稳定 ID；下表列诊断等 36 项与 Remote 9 项，共 45 项活动公开方法与门面属性。状态及实际原生证据由 implementation.json 与原生验收记录维护；新增 X151/X152 的声明不代表原生验收通过。

| ID | 组 | 目标 |
| --- | --- | --- |
| X105 | 网络 | `tab.network` |
| X106 | 网络 | `tab.network.requests` |
| X107 | 网络 | `tab.network.request` |
| X108 | 网络 | `tab.network.route` |
| X109 | 网络 | `tab.network.unroute` |
| X110 | 网络 | `tab.network.har` |
| X111 | 网络 | `tab.network.har.start` |
| X112 | 网络 | `tab.network.har.stop` |
| X113 | 存储 | `tab.storage` |
| X114 | 存储 | `tab.storage.local` |
| X115 | 存储 | `tab.storage.local.keys` |
| X116 | 存储 | `tab.storage.local.entries` |
| X117 | 存储 | `tab.storage.local.get` |
| X118 | 存储 | `tab.storage.session` |
| X119 | 存储 | `tab.storage.session.keys` |
| X120 | 存储 | `tab.storage.session.entries` |
| X121 | 存储 | `tab.storage.session.get` |
| X122 | 存储 | `selectedBrowser.cookies` |
| X123 | 存储 | `selectedBrowser.cookies.list` |
| X124 | 诊断 | `tab.diagnostics` |
| X125 | 诊断 | `tab.diagnostics.console` |
| X126 | 诊断 | `tab.diagnostics.errors` |
| X127 | 诊断 | `tab.diagnostics.trace` |
| X128 | 诊断 | `tab.diagnostics.trace.start` |
| X129 | 诊断 | `tab.diagnostics.trace.stop` |
| X130 | 视觉诊断 | `tab.visual` |
| X131 | 视觉诊断 | `tab.visual.capture` |
| X132 | 视觉诊断 | `tab.visual.diff` |
| X133 | 视觉诊断 | `tab.visual.recording` |
| X134 | 视觉诊断 | `tab.visual.recording.start` |
| X135 | 视觉诊断 | `tab.visual.recording.stop` |
| X136 | 性能 | `tab.performance` |
| X137 | 性能 | `tab.performance.timing` |
| X138 | 性能 | `tab.performance.metrics` |
| X142 | 可访问性审计 | `tab.audit` |
| X143 | 可访问性审计 | `tab.audit.accessibility` |
| X144 | 远程连接管理 | `client.remote` |
| X145 | 远程连接管理 | `client.remote.status` |
| X146 | 远程连接管理 | `client.remote.configure` |
| X147 | 远程连接管理 | `client.remote.credentials` |
| X148 | 远程连接管理 | `client.remote.credentials.register` |
| X149 | 远程连接管理 | `client.remote.credentials.list` |
| X150 | 远程连接管理 | `client.remote.credentials.revoke` |
| X151 | 远程连接管理 | `client.remote.installation` |
| X152 | 远程连接管理 | `client.remote.installation.reset` |

X139（原 CPU Profile 门面）、X140（原启动入口）和 X141（原停止入口）已取消并保留 ID，结论为 NO-GO。Chrome debugger 的[允许协议域](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted-domains)不包含 Profiler，真实 Chrome 159 扩展调用 `Profiler.enable` 返回 `-32601`。三项撤出尚未发布的活动接口，不作为待实现入口；机器清单的 `cancelledMembers` 保留原因与 primary 来源，X142/X143 不重排。
