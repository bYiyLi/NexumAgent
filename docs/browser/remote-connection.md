# Nexum Browser · Remote Agent Connection

日期：2026-12-04

状态：实施合同；Agent专属私有插件自动配对、多LAN及动态端口已有实现。当前Native0403／Browser184738的主Chrome与BitBrowser A/B闭环、正式Native撤销／跨重启保持／显式reset及新副本恢复已有实证；Options真实表单在同载荷Mac隔离Chrome159中通过，完整矩阵按当前Phase记录，历史121906结果独立保留。CloakBrowser（CBM）验收按用户2026-12-04的决定暂缓，不能记为通过。实施及证据由 [Phase 55](../../../docs/development/55-browser-control-v2/README.md) 记录。用户于 2026-12-03 明确要求支持 IP＋端口和动态发现，替代附件中的 WSS-only 前提。

## 1. 目标与职责

本增量来自用户于 2026-12-03 要求实施的 Remote Agent Connection 方案，继续使用 `@nexum-hub/browser`。BitBrowser MCP 管理环境的创建、查询、启动、关闭、分组、代理及指纹；Nexum Browser 负责浏览器连接、观察、输入、验证和交付。二者通过显式登记的环境 ID 关联，不增加 BitBrowser 专用 SDK 或另一套控制引擎。

Chrome 继续是既有支持目标，BitBrowser 和 CloakBrowser（CBM）作为明确新增的兼容目标分别验收；不据此宣称支持任意 Chromium 浏览器。既有 [V2 交互合同](ai-control-v2.md) 的后台默认、逐页指针、可信输入、Ref 身份及 unknown 不重放继续适用。

2026-12-04 用户确认 CloakBrowser 兼容目标：CBM 负责创建、查询、启动和关闭持久化 Profile，星渡复用已有受管 `cbm` REST 接入；网页观察、输入、验证和结果交付全部由同一 Nexum Browser 包及 MV3 扩展承担。依据 [CBM v0.2.2 启动实现](https://github.com/CloakHQ/CloakBrowser-Manager/blob/v0.2.2/backend/browser_manager.py)，`extension_paths` 会传给 `launch_persistent_context_async`；加载入口存在不代表实际扩展可运行。沿既有 Remote 协议验收真实 Chromium／MV3 支持、固定扩展 ID／Origin 与 assetRevision，遇到不兼容先定位实际缺口。不得为此另建 CDP 后端、重复控制引擎、CBM 专用 SDK 或提取既有管理凭据。

| ID | 必须满足的行为 | 验收入口 |
| --- | --- | --- |
| R01 | 公开unconfigured模板保持Local默认；Agent专属私有副本自动绑定其Agent，Local原发现及Host／Origin／loopback检查不放宽 | 公开模板／私有副本启动及Local原回归 |
| R02 | Remote 只在用户配置的远端主机及端口范围内发现服务，支持 IP＋WS；失败不回退 Local | 首端口占用、重启换端口、认证失败及重连的候选记录 |
| R03 | 独立 Browser Access Token 仅授权 Browser 连接，不向插件提供 Agent Token | 握手、凭据持久化和日志检查 |
| R04 | 未认证连接不得获得 Browser 身份、控制 Lease、页面数据或业务二进制通道 | 认证前业务帧及限额负例 |
| R05 | 配置切换先停止旧控制并确认本地原生资源清理；旧动作与恢复状态不得投递给另一 Agent | 在途输入、旧 Ready／结果／回执、Worker 恢复测试 |
| R06 | Agent ID 与 Profile 由真实 Host 提供，不从插件自报或环境名称推定 | 两 Agent 身份及跨 Profile 拒绝测试 |
| R07 | 同一installation Token可用于多个Profile，browserProfileId／Browser／Lease／逐页指针独立；复制健康身份明确拒绝、不抢占 | 同Token双Profile及复制存储冲突 |
| R08 | Agent 可以撤销连接凭据；撤销与迟到认证／回执竞态不得恢复旧控制 | 撤销、重新登记和断线清理测试 |
| R09 | Options 可独立配置，Popup 显示连接状态并保留欢迎页入口 | 实际扩展 UI 与可信消息来源测试 |
| R10 | BitBrowser 环境 ID 来自官方 MCP 的实际结果及 owner 明确登记 | 专用 Phase55 Remote A／B 环境的联合验收 |
| R11 | 实际网络入口覆盖配置的 Remote 动态范围；WSS 为可选部署方式，不要求用户拥有域名或证书 | 真实 IP／端口发现、握手、换端口恢复及网页闭环 |
| R12 | CBM 用同一 MV3 扩展和 Remote 合同接入，管理 API 与网页控制、管理凭据与 Browser Access Token 分离；真实 CBM Profile ID 由 owner 明确关联 | R5：专用测试 Profile 的真实扩展加载、鉴权、SDK 网页闭环、正常停止与重新启动后的恢复、撤销及资源清理 |

2026-12-04用户批准默认免人工配对：Agent首次启用Browser时生成一次专属Browser Access Token及私有插件副本，用户加载后自动连接，无需复制Token／verifier JSON。同日用户要求坏内网地址不拖住其他候选：专属插件的直接WS默认保留首选LAN地址在前，补同起始端口的127.0.0.1作为同机Remote候选；首选地址1秒未完成发现时，启动其他已配置IP的并发探测，拒绝或明确失败可提前启动。最多同时保留4个探测socket，每个IP串行扫描自己的动态端口范围，优先尚未尝试的IP。先通过匹配Agent／Profile／版本／资产greeting的通道胜出，关闭其他探测后仅由胜出通道发送一次Hello认证；胜出不等于Ready。探测打开期限1秒，打开后greeting期限3秒，每批扫描最多8秒，未完成的候选保留到下一批，暂停约1秒后继续；整轮失败沿既有有界退避重试。胜出后的所有权核对及Ready认证另有3秒期限，超时立即标为离线并封禁该socket的迟到消息。未确认关闭的探测仍占并发名额，胜出交接等待关闭确认最多0.5秒，清理未确认则离线、不发送Token。重连可优先仍在Scope内的last-success，不需要用户刷新插件来跟随Agent在配置范围内换端口。手改地址和端口数量跨重载及默认值更新保留，不擅自向手改列表插入本机地址。WSS保持原证书与端点配置，不自动加入WS回环候选；公开npm仍是无秘密模板，旧手动登记仅作兼容路径。

## 2. 部署与信任边界

Local继续使用独立Profile的`127.0.0.1:29030–29039`（development）或`29040–29049`（production），`/nexum-browser/v1`不接受代理头或Remote凭据。

公开unconfigured模板不自动启动Remote；Agent首次有效启用专属安装时，有真实LAN地址才创建安装身份并启用Remote。已停用／撤销状态跨重启保留，不因重新启用包或地址变化复活。Remote独立池development默认29130–29139、production默认29140–29149；port至少1024、portCount为1–10且首次默认10、范围末端不超过65535；路径固定`/nexum-browser/remote/v1`。

网络候选来自Agent进程实际可见、非internal的RFC1918 IPv4／RFC4193 ULA IPv6，去重、最多16个，确认的默认路由地址优先，其余稳定排序；网卡存在及监听成功不保证路由可达，VPN候选同样受连接期限约束。只绑定经Native／Host真实授权的这些地址，并保留127.0.0.1同端口Remote兼容监听；不绑定wildcard／公网接口。Agent向外公布的网络端点不含loopback／wildcard；插件的自动WS连接默认另在前端补同端口127.0.0.1用于同机发现，列表最多16项（含该项），仍要求匹配Agent／Profile／版本／资产greeting后才发送Token。每个候选监听逐个执行真实connection/listen授权，监听组使用同一选中端口、部分失败须收尾；只有EADDRINUSE才推进下一端口。旧式显式WS loopback反代配置仍只监听127；私有自动LAN安装与公开模板的手动兼容路径分别验证。

`publicUrls`为公开范围起点数组、`publicUrl`为第一项；`activeUrls`按实际内部端口的共同偏移映射各外部起点、`activeUrl`为第一项。持久化保存起点／数量／地址组，不保存上次实际端口。扩展只探测明确候选组及各自端口范围，可先试仍在当前Scope的last-success，随后按限时首选和多IP有界并发发现，不扫其他设备、不回退Local。显式endpoints可保留容器／反代映射，不能从容器内IP推定宿主／公网可达。

首次无LAN不生成Token、合法公开模板保Local；已有automatic安装失去LAN则保留私有Store，物化不含Token的`agent-installation-unavailable` marker、Remote不监听，status据实返回REMOTE_LISTENER_UNAVAILABLE。不能用127假装远端默认地址。显式手配端点不被自动探测覆盖，可用性仍以实际回执判断。

```mermaid
flowchart LR
  E[Chrome / BitBrowser / CloakBrowser 扩展] -->|WS：LAN IP + 动态端口| S[Agent Browser Service]
  E -->|可选 WS / WSS 映射| P[只转发 Remote 的入口]
  P -->|Remote 兼容监听| S
  S --> A[Nexum Agent 受管 Run]
  M[BitBrowser 官方 MCP] -->|显式环境 ID| A
  C[CBM REST API] -->|显式 Profile ID| A
```

2026-12-03 只读前置确认（历史状态）：当时星渡容器只在 `xingdu_default`，Main Caddy 在 `caddy_gateway`。后续生产网络调整已将星渡与 CBM 统一接入 `caddy_gateway`（生产配置提交 `bfb3e89`，星渡实际验收 Run `run_175d05c8ccd96b9a0cf8e799cd7c10e0`）。共享 Docker 网络不等于共享网络命名空间，该历史版本Native监听仅获loopback授权；2026-12-04已批准的LAN增量按实际接口逐个授权，不能据旧限制宣称LAN已接通。R5 应复核实际容器网络、已获准 Remote 转发入口与动态端口可达性，优先复用已有内部网络；不因 CBM 兼容目标自行发布公网端口或把 CBM 管理/CDP 地址当作 Nexum Remote 地址。

容器需外部映射时，可选候选是让sidecar共享Agent netns，以不同内部端口接入，再转发到 Node loopback。以 production 默认池为例，拥有 netns 的 Agent 服务发布外部 `29140–29149` 到 sidecar 的 `39140–39149`，各端口再转发到 `127.0.0.1:29140–29149`，只开放 Remote 路径。Node 与 sidecar 不能在同一 netns 对同端口分别绑定 loopback 和通配地址。这个可选hop解决容器网络与既有loopback反代约束，不增加 Cloud Relay，也不要求 Main Caddy、FRPC、域名或 TLS。

2026-12-03 起，开发构建与验收目标为 `nexum-dev`（`10.168.155.167`），Browser 隔离目录为 `/apps/nexum-browser-test`；Cloud 部署目录和新 Dev 公网入口的配置由主仓 [部署设计](../../../docs/design/deployment-configuration.md) 管理。旧 OpenClaw 仅保留历史证据和待核迁出资产，不再新增构建或测试。隔离测试不改变 Cloud 服务；生产星渡的包安装、端口发布、sidecar 及容器重建仍需对应独立授权。目前没有已部署的 Remote 公网地址，不能把 Dev 域名或候选配置当作可用 Remote 服务。

## 3. 远程入口与认证

Remote listener 独立校验：

- 请求落在当前经授权的LAN或loopback Remote监听上，方法为GET，路径精确匹配Remote路径；代理头不能取得Local准入。
- Host 精确匹配实际选中候选映射后的外部主机及端口；直接LAN安装额外允许已授权127监听上的同机Remote Host，且来源须为loopback，不向LAN绑定或纯WSS反代扩展。Origin 精确匹配该 Profile 编译的扩展 ID；按 WS／WSS 默认端口进行规范化。
- WS 不要求 `X-Forwarded-Proto`，存在时必须为 `http`；可选 WSS 必须为 `https`。`X-Forwarded-Host` 若存在必须等于实际候选 Host。拒绝 `Forwarded`、`X-Original-URL`，不使用 `X-Forwarded-For` 作为授权依据。
- 反代仅向 Remote 入口转发，保留扩展真实 Origin，剥离客户端伪造的代理控制头，并设置核定的 Host／传输事实；不把 Local 路径公开出去。

浏览器原生 WebSocket 不提供任意 Authorization header 参数，凭据不放 URL、query 或 subprotocol。Remote 在 WebSocket 建立后先由服务端发送无秘密的 `remote_agent` greeting：

```text
{ v:1, type:"remote_agent", agent:{id,profile}, profile,
  extensionId, extensionVersion, assetRevision, protocolVersion:1 }
```

扩展先核对私有bootstrap版本／修订及真实Agent绑定，再核对候选greeting的协议、扩展ID／版本／assetRevision、Agent ID／Profile；全部匹配后才发送第一条客户端文本`hello`，增加 `authentication: { token }`。缺少或不匹配 greeting 的候选不接收 Token，避免动态扫描时把凭据主动送给无关服务。该 greeting 不代替 Token 认证或可选 TLS。服务端认证后进入原 hello／版本／assetRevision／Profile 校验；Ready 的 Agent 必须与 greeting 相同。Local 不发送 greeting，原 hello 不携带认证字段。

第一条消息有 `16 KiB` 预算及握手超时，未认证连接有独立配额。认证前业务帧、二进制帧和额外消息被拒绝；不得先持久化 Profile、分配 Browser、发送 Ready 或开始控制。日志只保存固定错误码和连接事实，不保存 Token、认证帧或远端原始异常正文。

Ready 保留原协议与预算字段，并新增真实 `agent: { id, profile }`、`connectionMode`。Remote 另返回非秘密 `credentialId` 及已登记的环境关联。Agent 名称在当前 Host 合同中不可得，Popup 显示真实 ID 的安全缩写和 Profile，不把 owner label 冒充为 Cloud 的 Agent 名称。

## 4. 私有安装、凭据与撤销

### 4.1 Agent专属安装

Agent在真实work的`.nexum-browser/installation.json`持久保存一次生成的安装Token、Agent ID／Profile、凭据代次、端点、启用及撤销状态。secret为256 bit随机数，格式`nxbt1.<32hex credentialId>.<43字符base64url>`。私有目录／文件校验canonical、symlink、单链接、权限和并发变更，原子写入；坏文件、权限或IO失败fail closed，不能删除／覆盖或自动生成另一枚Token。它不是Agent Token，不新增Core Vault／通用secret平台。

公开npm的`nexum-agent-bootstrap.json`固定`{"version":1,"kind":"unconfigured"}`，无Agent私有身份或秘密。Agent复制资产到私有extension目录，用active／revoked／unavailable实例JSON覆盖同一文件；active有绑定、revision、端点及Token，revoked只有安全身份和撤销标记。实例JSON不算代码assetRevision，读取它的固定loader仍参加哈希；不能将排除范围扩大到代码。专属目录／导出副本本身是凭据材料，不进入公开npm／源码／普通日志或模型可读输出。

Worker启动读取校验bootstrap，设置TRUSTED_CONTEXTS后才将Token保存在chrome.storage.local，不使用sync、不公开读回。相同bootstrap不覆盖连接设置；用户显式手改地址／portCount的事实须持久保留，不能靠“是否恰等于某次默认值”猜测。后续bootstrap可更新有效凭据但不冲掉手配；用户明确恢复默认时才返回安装默认。overlay更新不证明运行Worker已重读，重载后以匹配握手确认。

私有bootstrap坏／IO失败／unavailable阻止所有连接配置mutation，save Local不能绕过；只有合法公开unconfigured模板保留原Local／手动路径。修复文件／网络后由Worker重读恢复。已撤销私有副本不回落Local、不靠改endpoint复活。

### 4.2 安装身份与兼容凭据

一个installation Token可用于多个浏览器Profile；每个Profile独立browserProfileId，由Agent原映射取得独立Browser，Lease／Session／Ref／逐页指针／输入资源隔离。Token绑定实际Agent／Profile，不复用到另一Agent或跨development／production；复制浏览器存储导致身份冲突仍报PROFILE_CONFLICT。

Options／Worker WebCrypto生成／粘贴Token及`{id,verifier,browserProfileId}`登记保留为明确选择的兼容模式，不是默认专属包的前置步骤。verifier是完整Token UTF-8的SHA-256，旧凭据只持久verifier并绑定单Profile。外部环境ID仍须由官方管理能力实际取得并明确关联，不能按UA／名称推定。

管理入口仍为`createBrowserClient(browser).remote`，不新增Browser MCP工具：

| 方法 | 输入与结果 |
| --- | --- |
| status() | enabled／listening、真实agent、publicUrls／activeUrls与单地址兼容字段、端口池／实际端口、可选installation安全元数据；不返回Token／verifier／私有路径 |
| configure({enabled,publicUrl?,endpoints?,port?,portCount?}) | publicUrl与endpoints互斥；enabled:true须其一，停用可省略。publicUrl接受ws／wss／裸IP:port；endpoints为1–16个完整WS／WSS起点。port/count省略保留配置，显式设置不被自动探测覆盖 |
| credentials.register({id,verifier,browserProfileId,label?,externalEnvironmentId?}) | 兼容登记非秘密verifier、保留单Profile绑定，不接收原Token或Agent Token |
| credentials.list() | 旧凭据与scope:installation安装身份联合列表；安全字段为id／agent／revision／时间／endpoints／portCount／enabled／port／endpointMode及可选revokedAt |
| credentials.revoke(id) | 兼容撤销旧凭据或installation，持久阻止新连接／新动作、请求关闭匹配peer；closingBrowsers仅请求数、unconfirmedControls保留未知 |
| installation.reset() | 无入参，明确轮换安装ID／Token使旧私有副本失效、刷新私有目录；返回BrowserRemoteInstallation安全元数据，不返回秘密，用户重载后核连接 |

禁用／撤销跨Agent及Worker重启保留；普通prepare、资产刷新、地址变化不清撤销。reset是已授权的明确轮换，不是网络故障自动重试；保留既有启用／端点配置，不把停用改为开启。凭据代次与端点／bootstrap修订分开，地址变化清旧endpoint Scope，不能无端使未轮换的同Token失效。

安装记录的内部访问不使用普通Run的私有根目录权限。JS仅把当前Browser方法的严格自有record／临时文件／必要父目录及extension物化目标转换为内部material scope `read-browser-installation`／`write-browser-installation`；Native核已验证的`@nexum-hub/browser` origin、当前Run／operation／method／args及实际安全路径。`remote.status`／`remote.credentials.list`只读安装材料并返回安全元数据；`remote.configure`／`remote.credentials.revoke`／`remote.installation.reset`才可维护这些自有材料，仍要求`connection browser.remote`对应read／write授权。方法的业务级别决定Run权限，写方法不能借一次文件read或owner_session读权限取得维护权；不扩大generic路径roots，不让普通Run读取Token。精确material准入已在正式Dev的Native0403／Browser184738中实际执行status／list／revoke／reset并取得独立回执，见Phase55 §7.29；authorize-all conformance仍不替代真实Native准入。工厂恢复不绕过生命周期写授权；认证后、Profile持久化await后及安装peer前仍复查凭据代次／撤销，常量时间比较摘要，Token／private bootstrap／内部错误正文不跨公开Schema。

## 5. 连接身份与恢复

Browser 的持久身份仍由真实 Agent work 内的 `browserProfileId → browserId` 映射拥有，不按 Token ID 重造 Browser。编译的 development／production 隔离不放宽；复制存储导致两个健康 Worker 声称同一 Profile 时返回 `PROFILE_CONFLICT`。

`externalEnvironmentId` 由 owner 从官方 BitBrowser MCP 的真实环境 ID，或 CBM REST API 回读的真实 Profile ID 明确登记，并在验收中保留平台来源。它是操作关联元数据，不是插件对外部环境的密码学证明，也不替代真实 Agent／Profile、`browserProfileId` 或凭据scope；不能根据环境名称、UA 或启动顺序生成它。CBM 管理 Token 与独立 Browser Access Token 不混用。

配置的mode、多endpoint起点、端口数量、pinned Agent或credential变化形成明确的连接 scope。监听配置变化推进端点代次，旧候选的迟到 hello 不得在新配置下认证。Worker 串行停止旧连接接纳动作，等待旧 Lease／原生输入／录制及流清理，再持久新配置并创建新 controllers；清理未确认则保持离线，不连接新 Agent。

物理 `browserProfileId` 保持稳定。普通同配置重连或 Worker 恢复保留 Session 和逐页位置；显式切换 scope 轮换 Session，旧 Ref、Run、Lease、operation、关闭回执和二进制流不得盖上新绑定投递给另一 Agent。旧未确认事实按旧 scope 保留，不能为切换成功而丢弃或改为 confirmed。

旧 Agent 已断线时，本地原生资源确认清理后可执行用户明确的切换；旧 Agent 未收到回执仍保持 unknown，不能假称其已确认关闭。静态蓝色指针坐标属于本页实际绘制状态，可在清除旧 Agent 行为元数据后保留；不沿用旧动画、输入资源或动作身份。

配置与 Session Storage 不具备跨区事务。恢复状态必须带 config scope／revision，启动发现不一致时先处理旧 owned journal，再决定联网。保存失败、Worker suspend 和快速连续保存都不得留下两组活动连接或重连定时器。

## 6. Popup 与 Options

Popup显示连接状态、真实Agent ID／Profile、Local／Remote、实际端点，以及连接设置／欢迎页。专属包默认自动配对，不要求复制Token／JSON或逐Profile注册；Options预填LAN起点、直接WS安装的同机Remote候选和端口数量，显示实际连接／错误，允许手改多地址与数量并保留。last-success可优先，随后按有界多IP并发发现，不要求用户知道实际选中端口。

受管凭据不回填、不能在浏览器端随意生成／替换；轮换走Agent明确reset并重载私有目录。坏／无LAN／撤销只给固定安全提示与只读诊断，不以saveLocal或清Token绕过。公开unconfigured模板保留原password和明确手动登记兼容模式。页面使用打包内HTML／module JS／共享CSS，不加UI运行时或远程脚本。

runtime 消息仅接受本扩展 ID 且 sender URL 精确为 Popup／Options，拒绝 content script／普通网页伪造。公开 Browser 对自身扩展可信页面的实际读取、输入和代码执行返回 `CAPABILITY_NOT_ALLOWED`，核对当前及 pending URL，并包含自身 origin 的 blob URL；标签元数据和同步 Lease 登记不被概括为禁止。单纯隐藏标签列表不能替代入口保护。

为避免先在普通页面登记、后随导航进入可信扩展页面执行，Raw CDP 的 `Page.addScriptToEvaluateOnNewDocument`、`Page.addScriptToEvaluateOnLoad` 及带 `scriptToEvaluateOnLoad` 的 `Page.reload` 拒绝登记；普通页面的即时 evaluate 保留。旧版已登记脚本由会话恢复时确认 debugger detach 清除，不能只靠导航后的监听回调。

界面只使用文本节点显示服务端元数据。CSP 在原 loopback `connect-src` 上增加 `ws:`／`wss:`，保持 script／object 为 self，不使用 inline script、eval 或外链字体。

## 7. 必须验证的集成边界

- 公包无Token且固定unconfigured，loader参与哈希；私有overlay active／revoked／unavailable、权限／原子性／坏文件fail-closed真实覆盖。
- Local原矩阵通过，初装无LAN不造Token／保Local，已有automatic无LAN保Store／不监听，坏／撤销不能saveLocal绕过。禁用／撤销跨重启，reset轮换旧副本失效；反代不访问Local。
- 缺失／错误／撤销凭据、跨 Profile、错误 Host／Origin／代理头、超预算首帧、认证前业务帧均拒绝。
- 同安装Token双Profile核独立Browser／Lease／Session／逐页指针及复制存储冲突；跨Agent／Profile／错误greeting零Token发送。
- Remote只扫描多地址组及各自范围，last-success仍须在Scope；手改地址／数量经过默认恰好相同再变化仍保留。未收到有效 greeting 时零 Token 发送；首端口占用、重启换端口、内外端口偏移与范围边界均实际覆盖。网络断开仅恢复连接，不重放已派发或未知动作。
- URL／凭据切换、Worker 重启、旧 Ready／回执／流和持久化失败不会跨 scope 污染。
- IP＋WS 主路径不依赖域名、证书或 TLS 测试工具；可选 WSS 回归严格验证证书及 hostname，不使用忽略证书错误、关闭 sandbox 或修改系统信任仓。
- Chrome、实际 BitBrowser 与 CloakBrowser 分别核对固定 extension ID、Origin、真实内核版本及 assetRevision；不同浏览器或候选的结果不互相替代。
- 官方 MCP 启动用户已批准创建的专用 Phase55 Remote A／B 后，SDK 按真实环境 ID 关联，完成观察、同 Run Ref 点击、两个控件输入与蓝色指针跟随、expect 和文本／截图交付。
- CBM 在获准的专用 Profile 中通过 `extension_paths` 实际加载固定候选，确认 MV3 Worker、Popup／Options、可信 Origin、真实 Agent 和非秘密登记材料；核对缺失／错误／撤销凭据拒绝及正常 Remote 连接。经 CBM 原生 API 读取真实 Profile ID 并关联同一 SDK，完成专用测试页的观察、同 Run Ref 点击／输入、expect 回读、文本／截图交付，再核对断线／正常停止／重新启动后的重新发现和身份恢复、取消／撤销及清理。使用已批准的测试环境，不依赖真实业务登录或规避站点访问限制；不通过关闭鉴权或借助裸 CDP 代替扩展验收。实际 Profile、版本、候选和结果由 Phase 55 R5 记录。
- 撤销、取消和断线的原生输入／流清理有实际结果，缺少必需环境或生产批准时明确保持待验，不以单元测试替代。
