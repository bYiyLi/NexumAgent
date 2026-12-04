# 远程Agent与BitBrowser

用于已授权Agent的专属插件自动配对、Remote多地址配置、安装身份轮换／撤销及BitBrowser环境关联。普通本机页面操作继续用[初始化与发现](bootstrap.md)。精确类型见[API类型索引](api-index.md)的BrowserRemoteAPI／BrowserRemoteInstallationAPI／BrowserRemoteStatus。

## 默认专属插件与发现

1. 核对本次Open的真实Agent／production或development及已登记能力。先client.remote.status()，记录agent、enabled/listening、publicUrls/activeUrls、实际port、可选installation及错误。旧包没有入口时按本次登记的维护流程处理，不猜私有API。
2. 默认加载该Agent安装诊断提供的私有插件副本，加载后自动认证，不要求用户复制Token／JSON或逐Profile注册。公开npm仅是无秘密unconfigured模板；资产ready、目录已复制、显示版本相同均不证明Worker已重读或握手匹配，需重载时按[安装与重载](installation.md)。不读取installation.json、私有bootstrap或Token来代替安装诊断。
3. Options预填多个真实LAN起点及portCount；直接WS专属包保留首选LAN在前并补127.0.0.1作为同机Remote候选。首选1秒未完成发现时，其他配置IP有界并发探测，先通过绑定Agent身份校验的通道进入认证，其余关闭；各IP仍扫描自己的动态端口范围，重连可优先仍在Scope的last-success。Agent在该范围换端口无需刷新插件。用户手改地址／数量跨重启和后续默认值更新保留；明确恢复安装默认才回默认。127只连接同机Agent，不是另一台设备的地址。地址是Browser Service，不是Nexum Cloud网页；IP＋WS不需要域名证书，WSS使用时校验证书，不能忽略证书错误。
4. 候选须先通过remote_agent greeting的Agent ID/Profile、protocol、extensionId/version/assetRevision与私有绑定校验，才发送hello凭据；Ready须同身份。greeting不替代Token或TLS，WS没有传输加密。失败不回落Local、不扫描其他设备。再用client.browsers.list()和BrowserInfo.metadata核实际agentId/agentProfile/connectionMode/credentialId；不按名称／UA／列表顺序猜目标。

```javascript
const { createBrowserClient } = await import("@nexum-hub/browser");
const client = createBrowserClient(browser);
const status = await client.remote.status();
const credentials = await client.remote.credentials.list();
const browsers = await client.browsers.list();
return { agent: status.agent, status, credentials, browsers };
```

status／list只返回安全元数据。installation.scope为installation，同一安装Token可用于多个Profile；各Profile的browserProfileId／Browser／Lease／Session／逐页指针独立。Token不是Agent Token，不从文件、截图、聊天或其他凭据补取，也不回填／输出给AI Host。

## 配置、撤销与明确轮换

仅在本次任务已授权该变更时调用configure。enabled:true须传publicUrl或endpoints之一，二者互斥；publicUrls只是状态输出。publicUrl接受IP:port或完整WS/WSS、补固定路径；endpoints是1–16个完整WS/WSS起点。port/count省略保留，count1–10且默认10，起点≥1024、末端≤65535；默认dev29130–39／prod29140–49。停用可省地址。状态的publicUrls是起点、activeUrls是实际端口映射，不把非空配置当已部署可达。

禁用／撤销跨重启保留，不能靠重新启用包／保存地址复活。credentials.revoke(id)可撤销旧凭据或installation，closingBrowsers是请求关闭数、unconfirmedControls按原值报告，未确认不能称物理释放。用户已明确授权轮换时才调用installation.reset()；它无入参、只返回新安全元数据，会使旧私有副本失效，需重载刷新后的私有目录。网络离线／版本不匹配时不自动reset或生成新Token。

初装没有LAN时不生成Token、合法公开模板保Local。已有automatic安装无LAN会保Store、Remote不监听并提供unavailable状态；私有bootstrap坏／IO失败／无LAN marker阻止包括saveLocal在内的连接变更。保留实际错误，按只读状态／文件诊断修复网络或安装，再由Worker重读，不能删除私有记录、清Token或换模式绕过。Local原边界不放宽。

## 明确选择的手动兼容模式

只有合法公开unconfigured模板或任务明确选择旧手动配对时，才使用Options／Worker生成Token及非秘密登记对象{id,verifier,browserProfileId}；不要把该流程强加给已受管安装。verifier是完整Token UTF-8的SHA-256，register只收该对象及可选label／真实externalEnvironmentId，不收Raw Token或Agent Token。

```javascript
const { createBrowserClient } = await import("@nexum-hub/browser");
const client = createBrowserClient(browser);
const before = await client.remote.status();
const registered = await client.remote.credentials.register(context.input.registration);
const listed = await client.remote.credentials.list();
return { agent: before.agent, registered, listed };
```

本包Options／Popup及bootstrap属于可信设置面；Browser SDK可取普通元数据／登记同步Lease，实际控制或evaluate必须拒绝CAPABILITY_NOT_ALLOWED，不以tabs.get成功推断可读配置。Page.addScriptToEvaluateOnNewDocument、Page.addScriptToEvaluateOnLoad及Page.reload.scriptToEvaluateOnLoad同样拒绝，不换入口重放。

## 环境、Scope与交付

BitBrowser官方MCP负责环境管理，CBM按其已批准原生接口管理；本包只做连接、观察、输入、验证、交付。外部环境ID须由真实管理回执明确关联，不能按名称／UA猜；同installation Token不替代环境ID证据。实际页面按[页面交互](interaction.md)完成观察→同Run Ref→操作→expect→文本／截图，不以Chrome或组件结果替代BitBrowser实际验收。

切Scope先结束旧连接、清旧控制／输入／流，再接新Agent，未确认清理时保持阻塞。旧Run／Ref／动作不在新Scope恢复；same-config Worker只可恢复同文档静态指针，unknown效果按[错误与恢复](errors.md)回读，禁止自动重放。版本、认证、Profile或监听错误按[连接诊断](connection.md)处理，保持原身份与失败事实。完成时交付实际Agent／Browser／外部环境、配置／撤销和页面结果，分别说明未确认项；配置或自动配对完成不等于整个页面任务或整Phase通过。
