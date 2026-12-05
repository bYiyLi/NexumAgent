import { browserRoutes } from "../client/routes.js";

/** Result contracts of the raw managed routes, not the convenience client.
 * Binary/host output, undefined, and externally defined values intentionally
 * have no JSON Schema: their result semantics are documented instead.
 */
type Schema = Record<string, unknown>;
const str = { type: "string" };
const num = { type: "number" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const nil = { type: "null" };
const list = (items: Schema): Schema => ({ type: "array", items });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
  type: "object", properties, required, additionalProperties: false,
});
const nullable = (value: Schema): Schema => ({ anyOf: [value, nil] });
const binding = { browserId: str, bootId: str, browserSessionId: str, generation: int };
const target = obj({ ...binding, tabId: str, pageVersion: int, controlEpoch: str }, [...Object.keys(binding), "tabId", "pageVersion"]);
const browserInfo = obj({
  id: str, name: str, type: { const: "extension" }, status: { const: "online" },
  generation: int, bootId: str, browserSessionId: str, profileName: str, family: str,
  metadata: obj({ browserVersion: str, extensionVersion: str, incognitoAllowed: bool, versionSource: { enum: ["clientHints", "userAgent", "unknown"] },
    agentId: str, agentProfile: { enum: ["production", "development"] },
    connectionMode: { enum: ["local", "remote"] },
    credentialId: { type: "string", pattern: "^[0-9a-f]{32}$" }, externalEnvironmentId: str,
  }, ["extensionVersion", "versionSource"]),
}, ["id", "name", "type", "status", "generation", "bootId", "browserSessionId"]);
const tabSummary = { id: str, providerTabId: str, title: str, url: str, windowId: str, incognito: bool };
const tabInfo = obj({ ...tabSummary, target }, ["id", "target"]);
const artifact = obj({ path: str, name: str, mimeType: str, size: int, sha256: str });
const action = obj({ ok: { const: true }, operationId: str, target, changed: bool });
const nativeTab = obj({ ...binding, tabId: str, title: str, url: str, active: bool, windowId: str,
  index: int, pinned: bool, muted: bool, groupId: str, incognito: bool }, [...Object.keys(binding), "tabId", "title", "url", "active", "windowId"]);
const nativeWindow = obj({ id: str, focused: bool, incognito: bool, state: str, left: int, top: int, width: int, height: int, tabs: list(nativeTab) }, ["id"]);
const nativeGroup = obj({ id: str, windowId: str, title: str, color: str, collapsed: bool });
const contracts = new Map<string, { description: string; outputSchema?: Schema }>();
function add(paths: string, description: string, outputSchema?: Schema) {
  for (const path of paths.split(" ")) {
    if (contracts.has(path)) throw new Error("Duplicate browser result contract: " + path);
    contracts.set(path, { description, ...(outputSchema === undefined ? {} : { outputSchema }) });
  }
}
add("browsers.list", "列出当前已授权且在线的浏览器连接，返回真实浏览器身份列表。", list(browserInfo));
add("browsers.get browsers.getDefault browsers.getForUrl", "选择当前已授权且在线的浏览器，返回连接身份；目标不存在时失败。", browserInfo);
const remoteCredentialId = { type: "string", pattern: "^[0-9a-f]{32}$", minLength: 32, maxLength: 32 };
const remoteIdentifier = { type: "string", minLength: 1, maxLength: 256, pattern: "^[^\\u0000\\r\\n]+$" };
const remoteTimestamp = { type: "string", minLength: 1, maxLength: 64 };
const remoteAgent = obj({ id: remoteIdentifier, profile: { enum: ["production", "development"] } });
const remoteUrl = { type: "string", minLength: 1, maxLength: 2048, pattern: "^wss?://" };
const remoteInstallation = obj({
  id: remoteCredentialId, scope: { const: "installation" }, agent: remoteAgent,
  revision: { type: "integer", minimum: 1 },
  createdAt: remoteTimestamp, updatedAt: remoteTimestamp, revokedAt: remoteTimestamp,
  endpoints: { type: "array", items: remoteUrl, minItems: 1, maxItems: 16 },
  portCount: { type: "integer", minimum: 1, maximum: 10 },
  enabled: bool, port: { type: "integer", minimum: 1024, maximum: 65535 },
  endpointMode: { enum: ["automatic", "configured"] },
}, ["id", "scope", "agent", "revision", "createdAt", "updatedAt", "endpoints", "portCount", "enabled", "port", "endpointMode"]);
const remoteStatus = obj({
  agent: remoteAgent,
  enabled: bool,
  publicUrl: nullable(remoteUrl),
  publicUrls: { type: "array", items: remoteUrl, maxItems: 16 },
  portStart: { type: "integer", minimum: 1024, maximum: 65535 },
  portEnd: { type: "integer", minimum: 1024, maximum: 65535 },
  portCount: { type: "integer", minimum: 1, maximum: 10 },
  port: nullable({ type: "integer", minimum: 1024, maximum: 65535 }),
  activeUrl: nullable(remoteUrl),
  activeUrls: { type: "array", items: remoteUrl, maxItems: 16 },
  publicPortEnd: nullable({ type: "integer", minimum: 1, maximum: 65535 }),
  listening: bool,
  connectedBrowsers: { type: "integer", minimum: 0 },
  credentialCount: { type: "integer", minimum: 0 },
  installation: remoteInstallation,
  error: { enum: ["REMOTE_CONFIGURATION_UNAVAILABLE", "REMOTE_LISTENER_UNAVAILABLE"] },
}, ["agent", "enabled", "publicUrl", "publicUrls", "portStart", "portEnd", "portCount", "port", "activeUrl", "activeUrls", "publicPortEnd", "listening", "connectedBrowsers", "credentialCount"]);
const remoteCredential = obj({
  id: remoteCredentialId, browserProfileId: remoteIdentifier,
  label: { type: "string", minLength: 1, maxLength: 128 },
  externalEnvironmentId: remoteIdentifier,
  revision: { type: "integer", minimum: 1 },
  createdAt: remoteTimestamp, updatedAt: remoteTimestamp, revokedAt: remoteTimestamp,
}, ["id", "browserProfileId", "revision", "createdAt", "updatedAt"]);
add("remote.status remote.configure", "读取或更新当前 Agent 的 Browser 远程接入配置。configure 输入在 publicUrl 单地址与 endpoints 地址数组间二选一，最多 16 个地址；启用必须提供其中一种，停用可省略并保留原配置。publicUrl 接受 ws、wss 或 IP:port 并由后端补齐服务路径，endpoints 使用完整 WS/WSS 地址。配置的 port 是内部范围起点，portCount 首次默认 10、最多 10，范围不超出 65535。状态 publicUrls 表示外部起点数组，activeUrls 表示实际监听端口映射的地址数组；publicUrl、activeUrl 保留单地址兼容，无监听时 port 和 activeUrl 为 null、activeUrls 为空。可选 installation 仅包含安装身份的安全元数据，不返回 Token 或 verifier。", remoteStatus);
add("remote.credentials.register", "登记当前 Agent 专用 Browser Access Token 的单向 verifier，绑定明确浏览器 Profile 并返回元数据；不接收 Agent Token 或原始 Token，不返回 verifier。", remoteCredential);
add("remote.credentials.list", "列出当前 Agent 的旧 Browser 远程连接凭据或 scope:installation 安装身份安全元数据，不返回原始 Token 或 verifier。", list({ oneOf: [remoteCredential, remoteInstallation] }));
add("remote.credentials.revoke", "撤销指定的旧 Browser 凭据或安装身份并请求关闭匹配连接；closingBrowsers 仅表示请求关闭的数量，未确认的原生输入仍保留 unconfirmedControls，不自动重放。", obj({
  id: remoteCredentialId, revoked: bool, closingBrowsers: { type: "integer", minimum: 0 }, unconfirmedControls: bool,
}));
add("remote.installation.reset", "重置当前 Agent 的 Browser 安装身份，使旧私有插件副本失效；自动刷新私有安装目录后由用户重新加载插件。无入参，只返回新安装身份的安全元数据，不返回 Token 或 verifier，不自动重放旧操作。", remoteInstallation);
add("tabs.list user.openTabs", "读取连接中已观察到的标签摘要，不取得控制权；返回 ID、标题及 URL（后两项可能缺失）。", list(obj(tabSummary, ["id", "providerTabId"])));
add("tabs.get tabs.new user.claimTab", "取得、创建或认领指定标签，返回真实标签身份和后续调用所需 target。", tabInfo);
add("tabs.selected", "读取当前选中的标签身份及 target；无选中标签时返回 undefined。");
add("tab.title tab.url", "读取当前目标的标题或 URL，返回字符串；浏览器未提供该值时返回 undefined。");
add("tab.getJsDialog", "读取当前页面的原生对话框及 dialogId、pageVersion；没有对话框时返回 undefined。");
add("tab.requestUserTakeover", "将控制交还用户，等待实际用户输入确认后恢复控制；无 JSON 业务结果。");
add("tabs.select tab.goBack tab.forward tab.reload tab.navigate tab.click tab.fill tab.press tab.selectOption tab.scroll tab.hover tab.focus tab.keyboardDown tab.keyboardUp frame.click frame.fill dom.click dom.doubleClick dom.fill clipboard.write clipboard.writeText dialogs.accept dialogs.dismiss tab.dialogAccept tab.dialogDismiss viewport.set viewport.reset tab.setViewport tab.resetViewport", "在实际目标执行操作，返回操作回执、target 及 changed；回执不证明页面业务提交已成功。", action);
add("tab.close browsers.nameSession visibility.set management.tabs.ungroup management.tabs.close management.bookmarks.remove tab.markDeliverable locator.waitFor locator.type locator.press locator.pressSequentially playwright.waitForTimeout playwright.waitForURL playwright.waitForLoadState cua.click cua.doubleClick cua.move cua.scroll cua.type cua.keypress cua.drag dom.type dom.keypress dom.scroll ax.click ax.drag ax.scroll ax.pressKey ax.typeText ax.selectText ax.paste", "执行指定操作或等待条件；成功返回 null。操作失败或超时应读取实际错误，不把 null 当成页面业务提交证明。", nil);
add("locator.count", "统计匹配元素数量。", { type: "integer", minimum: 0 });
add("locator.allTextContents", "返回匹配文本列表。", list(str));
add("locator.textContent locator.getAttribute", "读取匹配元素的文本或指定属性；缺失时返回 null。", nullable(str));
add("locator.innerText clipboard.readText playwright.domSnapshot cdp.cursor", "读取当前目标的文本、快照或事件游标；返回字符串。", str);
add("locator.isEnabled locator.isVisible visibility.get", "读取当前状态，返回布尔值。", bool);
add("tab.frame", "解析目标 iframe，返回当前 target 和实际 framePath。", obj({ target, framePath: list(str) }));
add("tab.contentExport", "按指定格式导出页面内容，返回数据文本及截断标志。", obj({ data: str, truncated: bool }));
add("user.getTabContext", "读取已保留标签的文本上下文、标题、URL 和截断标志。", obj({ kind: { const: "text" }, text: str, title: str, url: str, truncated: bool }));
add("management.windows.list management.windows.getAll", "读取窗口列表及浏览器提供的属性；请求 populate 时包含标签。", list(nativeWindow));
add("management.windows.create management.windows.update", "创建或更新指定窗口，返回实际窗口属性。", nativeWindow);
add("management.tabs.query", "按条件查询真实标签，返回原生标签属性列表。", list(nativeTab));
add("management.tabs.get management.tabs.move management.tabs.update", "读取、移动或更新指定标签，返回实际标签属性。", nativeTab);
add("management.tabs.group", "将指定标签加入实际标签组，返回 groupId。", obj({ groupId: str }));
add("management.tabGroups.query", "查询标签组列表。", list(nativeGroup));
add("management.tabGroups.get management.tabGroups.update management.tabGroups.move", "读取或修改指定标签组，返回实际标签组属性。", nativeGroup);
add("browsers.history", "根据条件读取浏览历史；返回真实 URL、标题（可能缺失）和访问时间。", list(obj({ url: str, title: str, dateVisited: str }, ["dateVisited"])));
add("browsers.downloads", "读取浏览器原生下载记录及下载状态、大小和时间；可按实际数字 id 精确查询。", list(obj({ id: int, filename: str, state: str, startTime: str, endTime: str, fileSize: num, totalBytes: num, bytesReceived: num, mime: str, exists: bool }, ["id"])));
add("tab.saveDownload content.export content.exportGsuite content.exportYouTubeTranscript tab.exportFile cua.downloadMedia dom.downloadMedia locator.downloadMedia", "取得经过授权并实际保存到 Agent 工作区的文件，返回路径、名称、媒体类型、字节数及 SHA-256；需要交付时使用文件输出。", artifact);
add("downloads.path", "取得已完成下载的本地路径；尚无完成文件时返回 null。", nullable(str));
add("tab.markHandoff", "将真实标签释放给用户；运行时验证原生 released 回执后返回 undefined。");
add("waiters.arm", "在当前运行和标签上预先登记事件等待器，返回 ID、target 和到期时间；在触发事件前调用。", obj({ id: str, target, expiresAt: num }));
add("waiters.cancel", "取消属于当前运行的指定等待器。", obj({ cancelled: { const: true } }));
add("waiters.get", "等待已登记事件实际完成；返回 navigation、download 或 filechooser 的真实事件。", { oneOf: [
  obj({ type: { const: "navigation" }, target, url: str, pageVersion: int }),
  obj({ type: { const: "download" }, target, downloadId: str, suggestedFilename: str }),
  obj({ type: { const: "filechooser" }, target, chooserId: str, pageVersion: int, multiple: bool }),
] });
add("tab.screenshot playwright.elementScreenshot", "拍摄实际页面或元素的 JPEG 图像，返回 Uint8Array；直接 return 原生 JPEG 字节，由平台自动识别并交付图片，不包装为 JSON。");
add("tab.semanticSnapshot tab.writeObservation", "按 interactiveOnly、compact、maxDepth、scope、maxBytes 读取当前已授权页面的 DOM/AX 语义投影。diff 在同 Run 文档内返回 full 或 added/removed/changed；annotate 必须配合 screenshot，返回页面外合成 JPEG 与 Ref 编号图例。semanticSnapshot 返回结构化观察，writeObservation 交付文本和图像。截断及不可用边界见 truncated/coverage/warnings。");
add("ax.get ax.write", "按 mode 读取辅助功能状态文本、截图字节或两者；write 返回 Host 原生文本/图像结果。不要将媒体伪造成 JSON。");
add("tab.evaluate playwright.evaluate locator.evaluate locator.evaluateAll", "在当前受控页面执行表达式，结果取决于表达式的真实序列化值；无固定业务结构。");
add("cdp.send", "调用实际 CDP method；返回结构由该 CDP method 决定，不使用统一的伪造结果 Schema。");
add("webmcp.invokeTool", "执行当前发现且修订有效的页面工具；默认精确注册。仅名称绑定工具需要显式 binding:name，原生解析可能命中派发前替换的注册；结果由实际工具合同决定。");
// The page snapshot has a flattened target and an explicitly described DOM tree.
const snapshotNode = obj({ ref: str, role: str, name: str, disabled: bool, checked: bool,
  children: list({ $ref: "#/definitions/SnapshotNode" }) }, ["ref", "role"]);
const snapshot = obj({ ...binding, tabId: str, pageVersion: int, controlEpoch: str,
  url: str, title: str, root: { $ref: "#/definitions/SnapshotNode" }, truncated: bool },
  [...Object.keys(binding), "tabId", "pageVersion", "url", "title", "root", "truncated"]);
const snapshotDefinitions = { definitions: { SnapshotNode: snapshotNode } };
const waitResult = obj({ matched: { const: true }, snapshot });
add("tab.snapshot frame.snapshot", "按 interactiveOnly、compact、maxDepth、scope 和 maxBytes 观察实际页面结构与可交互引用；scope 与旧 root 互斥，Frame 观察保持当前文档作用域。返回当前文档身份、标题、URL、节点及真实 truncated 状态。", { ...snapshot, ...snapshotDefinitions });
add("dom.getVisibleTree", "读取真实可见 DOM 节点、位置和 target。", obj({ target, nodes: list(obj({ nodeId: str, role: str, name: str, rect: obj({ x: num, y: num, width: num, height: num }) })), truncated: bool }));
add("ax.snapshot", "读取原生无障碍树的当前 target、索引、角色、名称及截断状态。", obj({ target, nodes: list(obj({ index: int, role: str, name: str }, ["index", "role"])), truncated: bool }));
add("playwright.elementInfo", "读取指定坐标实际匹配的元素信息列表，包括位置、语义名称及引用。", list(obj({ preview: str, tagName: str, role: str, ariaName: str, visibleText: str, boundingBox: obj({ x: num, y: num, width: num, height: num }), testId: nullable(str), selector: obj({ candidates: list(str), primary: nullable(str) }), ref: str })));
// Reuse the actual Locator wire AST instead of maintaining another copy.
const locatorInput = browserRoutes.find((route) => route.path === "locator.count")!.inputSchema;
const locatorProperties = locatorInput.properties as Record<string, Schema>;
add("locator.all", "观察匹配元素，返回每个元素的实际定位器描述及 target；保持引用与页面版本，不重新猜测选择器。", {
  ...list(locatorProperties.locator!), definitions: locatorInput.definitions,
});
add("tab.waitFor frame.waitFor", "等待实际条件；返回已匹配标记与真实页面快照。", { ...waitResult, ...snapshotDefinitions });
add("locator.click locator.dblclick", "执行定位器点击；无 expect 返回 null，有 expect 时返回实际匹配标记和页面快照。超时或验证失败先观察页面。", { ...nullable(waitResult), ...snapshotDefinitions });
add("locator.fill locator.check locator.uncheck locator.setChecked", "操作后回读原控件状态；无 expect 返回 null，有 expect 时返回实际匹配标记和页面快照。未确认的副作用不自动重放。", { ...nullable(waitResult), ...snapshotDefinitions });
add("locator.selectOption", "选择后回读原控件选项；无 expect 返回实际选项值，有 expect 时返回匹配标记和页面快照。", { anyOf: [list(str), waitResult], ...snapshotDefinitions });
add("tabs.content", "对指定 URL 集合读取内容；未获得内容的页面返回 null，保持原 URL 与截断标志。", list(obj({ url: str, title: nullable(str), content: nullable(str), truncated: bool })));
add("clipboard.read", "读取真实剪贴板项目及其 MIME 内容；可能含二进制，不假定固定 JSON。");
add("ax.performSecondaryAction ax.setValue", "针对实际辅助功能元素执行指定动作；成功返回 null。核对真实页面状态。", nil);
add("tab.setFiles fileChoosers.setFiles", "向实际文件输入或选择器提交已授权文件；返回操作回执，不将文件路径当业务上传成功证明。", action);
const capability = obj({ id: str, name: str, title: str, description: str, supported: bool, reason: str, revision: str }, ["id", "name", "title", "description", "supported", "revision"]);
add("capabilities.browserList capabilities.tabList", "列出当前浏览器或标签的实际能力及支持状态。", list(capability));
add("capabilities.browserGet capabilities.tabGet", "查询指定能力的真实支持状态和修订。", capability);
const bookmark = obj({ id: str, parentId: str, index: int, title: str, url: str, children: list({ $ref: "#/definitions/Bookmark" }) }, ["id", "title"]);
const bookmarkDefinitions = { definitions: { Bookmark: bookmark } };
add("management.bookmarks.search management.bookmarks.getTree", "搜索或读取实际书签树列表，保留真实书签 ID 与层级。", { ...list({ $ref: "#/definitions/Bookmark" }), ...bookmarkDefinitions });
add("management.bookmarks.create management.bookmarks.update management.bookmarks.move", "创建、更新或移动实际书签，返回真实节点。", { $ref: "#/definitions/Bookmark", ...bookmarkDefinitions });
// Audit snapshots omit URLs that cannot be safely retained; raw tab results keep their contract.
const auditTab = { ...nativeTab,
  required: [...Object.keys(binding), "tabId", "title", "active", "windowId"],
};
const audit = obj({ id: str, createdAt: num, runId: str, operationId: str,
  namespace: { enum: ["windows", "tabs", "tabGroups", "bookmarks"] }, method: str,
  before: obj({ windows: list(nativeWindow), tabs: list(auditTab), groups: list(nativeGroup), bookmarks: list({ $ref: "#/definitions/Bookmark" }) }, []),
  changedIds: list(str), outcome: { enum: ["confirmed", "failed", "unknown"] },
});
add("management.getAuditTrail", "分页读取当前浏览器管理操作的真实审计记录及后续游标。", { ...obj({ changes: list(audit), truncated: bool, nextCursor: str }, ["changes", "truncated"]), ...bookmarkDefinitions });
const assetKind = { enum: ["other", "script", "font", "image", "stylesheet", "video"] };
const artifactProperties = { path: str, name: str, mimeType: str, size: int, sha256: str };
const asset = obj({ id: str, kind: assetKind, name: str, url: str, sources: list(obj({ kind: { enum: ["attribute", "computedStyle", "resource"] }, nodeId: int, property: str }, ["kind"])) });
add("pageAssets.list", "读取实际页面资产清单及真实 inventoryId、target；依据清单选择后续下载，不猜测 URL。", obj({
  id: str, target, assets: list(asset), inlineSvgs: list(obj({ id: str, markup: str, name: str })), pageUrl: nullable(str),
  summary: obj({ byKind: obj(Object.fromEntries(assetKind.enum.map(kind => [kind, int])), []), inlineSvgCount: int, totalCount: int }),
}));
add("pageAssets.download", "下载实际授权资产，返回每项保存的文件或失败原因。", obj({ files: list(obj({ ...artifactProperties, url: str })), failures: list(obj({ url: str, reason: str })) }));
add("pageAssets.bundle", "打包实际资产并返回已保存的目录、清单、资产、失败与统计。", obj({ directoryPath: str, manifestPath: str, assets: list(obj({ ...artifactProperties, id: str, kind: assetKind, url: str })), failures: list(obj({ id: str, url: str, name: str, reason: str })), summary: obj({ requestedCount: int, downloadedCount: int, failedCount: int, elapsedMs: num }) }));
const webTool = obj({ documentRevision: str, registrationRevision: str, name: str, description: str, inputSchema: { type: "object" }, annotations: { type: "object" }, invocationBinding: { enum: ["name"] } }, ["documentRevision", "registrationRevision", "name", "inputSchema"]);
add("webmcp.listTools", "列出当前页面真实 WebMCP 工具、输入 Schema 和修订；invocationBinding:name 表示原生协议仅支持名称绑定。", list(webTool));
add("webmcp.fetchTools", "读取当前页面真实 WebMCP 工具集合及文档/注册修订。", obj({ documentRevision: str, registrationRevision: str, tools: list(webTool) }));
const eventSource = obj({ ...binding, tabId: str, sessionId: str, targetId: str, controlEpoch: str, pageVersion: int }, Object.keys(binding));
const cdpEvent = obj({ method: str, params: { type: "object" }, sequence: int, source: eventSource }, ["method", "sequence", "source"]);
add("cdp.events cdp.readEvents", "读取实际 CDP 事件及游标，事件参数随 CDP 方法变化；核对截断及后续分页。", obj({ cursor: int, events: list(cdpEvent), nextCursor: str, hasMore: bool, truncated: bool }, ["cursor", "events", "nextCursor", "hasMore", "truncated"]));
add("tab.downloads", "读取当前运行相关的真实页面下载记录；nativeRecordId 仅在可靠关联原生记录时提供。", list(obj({ id: str, nativeRecordId: int, target, suggestedFilename: str, url: str, state: str, bytesReceived: num, totalBytes: num }, ["id", "target", "suggestedFilename", "state", "bytesReceived"])));
add("dev.logs tab.devLogs", "读取实际开发者日志记录，按级别、时间和条数筛选。", list(obj({ level: str, message: str, timestamp: str, url: str }, ["level", "message", "timestamp"])));

const networkSummaryFields = {
  id: str, url: str, urlRedacted: bool, method: str, resourceType: str,
  state: { enum: ["pending", "complete", "failed", "redirect"] }, startedAt: num,
  status: num, mimeType: str, encodedDataLength: num, error: str,
};
const networkSummaryRequired = ["id", "url", "urlRedacted", "method", "resourceType", "state", "startedAt"];
const networkBody = obj({ mimeType: str, size: num, text: str, truncated: bool, redacted: bool,
  unavailableReason: { enum: ["binary", "not_finished", "not_available", "budget_exhausted"] } }, ["mimeType"]);
const stringMap = { type: "object", additionalProperties: str };
add("network.requests", "读取当前 Run 在该标签上已观察的有界请求摘要；第一次调用开始采集，不回填历史请求，不读取正文。URL 默认脱敏，分页游标绑定当前控制身份。", obj({ requests: list(obj(networkSummaryFields, networkSummaryRequired)), truncated: bool, nextCursor: str }, ["requests", "truncated"]));
add("network.request", "读取当前 Run 请求的脱敏详情；仅显式请求且预算允许时读取文本正文，二进制或不可用正文返回实际原因。", obj({ ...networkSummaryFields, requestHeaders: stringMap, responseHeaders: stringMap, requestBody: networkBody, responseBody: networkBody }, [...networkSummaryRequired, "requestHeaders"]));
add("network.route", "登记当前 Run 的实际请求拦截规则，返回规则 ID；仅受控 abort 或当前页面同 Origin fulfill，不放宽 CORS。", obj({ id: str }));
add("network.unroute", "移除当前 Run 的指定请求规则，返回实际移除状态。", obj({ removed: bool }));
add("network.har.start", "开始当前标签和 Run 内的有界 HAR 采集；不默认读取请求或响应正文。", obj({ id: str }));
add("network.har.stop", "停止实际 HAR 采集，将脱敏的真实记录保存为 Artifact；返回文件路径、媒体类型、大小及摘要。", artifact);

const storageEntryFields = { key: str, value: nullable(str), keyRedacted: bool, valueRedacted: bool, valueUnavailable: { const: "byte_budget" } };
const storagePageFields = { origin: str, area: { enum: ["local", "session"] }, truncated: bool, nextCursor: str };
add("storage.keys", "只读列出当前文档 Origin 的 LocalStorage 或 SessionStorage 键；敏感键脱敏，按预算分页并绑定当前文档身份。", obj({ ...storagePageFields, items: list(str) }, ["origin", "area", "items", "truncated"]));
add("storage.entries", "只读列出当前文档 Origin 的存储条目；敏感键值在页面隔离上下文内脱敏，超预算值准确标为不可用。", obj({ ...storagePageFields, items: list(obj(storageEntryFields, ["key", "value"])) }, ["origin", "area", "items", "truncated"]));
add("storage.get", "读取当前文档 Origin 的指定存储键；区分未找到、脱敏和字节预算，不改变存储。", obj({ ...storageEntryFields, origin: str, area: storagePageFields.area, found: bool, truncated: bool }, ["origin", "area", "key", "found", "value", "truncated"]));
const cookieMetadata = obj({
  name: str, domain: str, path: str, secure: bool, httpOnly: bool,
  sameSite: { enum: ["Strict", "Lax", "None"] }, expires: num, session: bool, size: num,
  priority: { enum: ["Low", "Medium", "High"] },
  partitionKey: obj({ topLevelSite: str, hasCrossSiteAncestor: bool }), partitionKeyOpaque: bool,
}, ["name", "domain", "path", "secure", "httpOnly"]);
add("cookies.list", "只读列出明确授权标签当前主文档 URL 适用的 Cookie 元数据；不返回 Cookie value，不扩展到其他 Origin 或 Profile。", obj({ origin: str, items: list(cookieMetadata), truncated: bool, nextCursor: str }, ["origin", "items", "truncated"]));

const diagnosticLocation = obj({ url: str, lineNumber: num, columnNumber: num });
const diagnosticPage = (entry: Schema) => obj({ entries: list(entry), nextCursor: str, truncated: bool, hasMore: bool });
add("diagnostics.console", "读取当前 Run 和文档的有界 Console 元数据；includeText 仅显式开启后采集脱敏文本，先前省略的文本不可恢复。", diagnosticPage(obj({ id: str, level: { enum: ["log", "debug", "info", "warn", "error"] }, timestamp: num, argumentTypes: list(str), text: str, textRedacted: bool, location: diagnosticLocation }, ["id", "level", "timestamp", "argumentTypes", "textRedacted"])));
add("diagnostics.errors", "读取当前 Run 和文档的真实未捕获异常与拒绝信息；文本显式启用并脱敏，堆栈位置有界，不展开页面对象。", diagnosticPage(obj({ id: str, exceptionId: num, timestamp: num, text: str, textRedacted: bool, stack: list(diagnosticLocation), revoked: bool }, ["id", "exceptionId", "timestamp", "textRedacted", "stack"])));
add("diagnostics.trace.start", "开始有界的当前目标 CDP 事件 Trace，准确标记 source=target-cdp-events；不启动浏览器全局 Tracing 或宣称 CPU 采样。", obj({ id: str, source: { const: "target-cdp-events" }, startedAt: num, maxDurationMs: num, maxEvents: int, maxBytes: int }));
add("diagnostics.trace.stop", "停止当前目标事件 Trace 并保存 Chrome Trace Event JSON Artifact；返回实际文件大小和摘要。", artifact);

add("visual.capture", "在当前 Run 保存有界截图比较基线，返回不透明 ID、文档身份、实际图像尺寸和滚动位置；基线不跨 Run 复用。", obj({ id: str, target, width: int, height: int, scrollX: num, scrollY: num }));
add("visual.diff", "将当前截图与同一目标、文档、视口、尺寸和滚动位置的基线作真实像素比较，返回 changed、changedPixels、totalPixels、pixelChangeRatio；image:true 时追加原生 PNG Uint8Array 和 mimeType:image/png，不伪装为 JSON 数组。");
add("visual.recording.start", "在有界时长、帧率、分辨率和字节预算内启动当前目标的原生屏幕录制；仅实际协议支持时成功，旧版 Chrome 准确失败。", obj({ id: str, target, state: { const: "recording" }, durationMs: int, frameRate: int, maxWidth: int, maxHeight: int, maxBytes: int }));
add("visual.recording.stop", "停止或领取已自动停止的真实原生 MP4，确认原生流关闭并保存 Artifact；统计停止原因、字节和时长。原生未报告编码丢帧时 droppedFrames=null，不伪造零丢帧。", obj({ artifact, mimeType: { const: "video/mp4" }, bytes: int, durationMs: num, stopReason: { enum: ["requested", "duration", "byte_budget"] }, droppedFrames: nullable(int), state: { const: "closed" } }));

const resourceTimingFields = {
  url: str, startTime: num, duration: num, workerStart: num, redirectStart: num, redirectEnd: num,
  fetchStart: num, domainLookupStart: num, domainLookupEnd: num, connectStart: num,
  secureConnectionStart: num, connectEnd: num, requestStart: num, responseStart: num, responseEnd: num,
  transferSize: num, encodedBodySize: num, decodedBodySize: num,
};
const observedVital = { anyOf: [
  obj({ status: { const: "provisional" }, value: num, unit: { enum: ["ms", "score"] }, observedEntries: int }),
  obj({ status: { const: "unavailable" }, reason: { enum: ["entry_type_unsupported", "not_observed", "observation_unavailable", "insufficient_buffered_history"] } }),
] };
add("performance.timing", "读取当前文档 Navigation/Resource Timing 与已缓冲的临时 Web Vitals；coverage 明确 snapshot、不完整，不把晚接入或后台观测宣称为最终页面分数。URL 脱敏，观察器读取后断开。", obj({
  target,
  navigation: nullable(obj({ ...resourceTimingFields,
    domInteractive: num, domContentLoadedEventStart: num, domContentLoadedEventEnd: num,
    domComplete: num, loadEventStart: num, loadEventEnd: num, redirectCount: num,
    type: { enum: ["navigate", "reload", "back_forward", "prerender", "unknown"] },
  }, ["url", "type"])),
  resources: list(obj(resourceTimingFields, ["url"])),
  vitals: obj({ lcp: observedVital, cls: observedVital, inp: observedVital }),
  coverage: obj({ scope: { const: "current-document" }, complete: { const: false }, lifecycle: { const: "snapshot" }, visibility: { enum: ["visible", "hidden"] }, warnings: list(str) }),
  truncated: bool,
}));
add("performance.metrics", "读取当前目标的原生 Chrome Performance 指标；返回固定目标及经过白名单投影的有界数值指标，不读取页面正文。", obj({ target, metrics: list(obj({ name: str, value: num })), truncated: bool }));
const auditNode = obj({ ref: str, refUnavailable: { enum: ["node_unavailable", "reference_budget_exhausted"] }, framePath: list(str) }, []);
add("audit.accessibility", "在选定文档运行随包的 axe-core 规则并绑定真实 Ref，返回静态规则帮助、计数及有界问题节点；不输出 HTML、输入值、选择器或检查数据。Frame 未审计或预算截断时明确 partial。", obj({
  target, framePath: list(str), engine: { const: "axe-core" }, engineVersion: { const: "4.14.1" },
  coverage: { enum: ["complete", "partial"] }, truncated: bool, warnings: list(str),
  counts: obj({ violations: int, incomplete: int, passes: int, inapplicable: int }),
  elementCount: int, affectedNodes: int,
  issues: list(obj({ id: str, kind: { enum: ["violations", "incomplete"] }, impact: nullable({ enum: ["minor", "moderate", "serious", "critical"] }), tags: list(str), help: str, helpUrl: str, nodeCount: int, nodes: list(auditNode) }, ["id", "kind", "impact", "tags", "help", "nodeCount", "nodes"])),
}));

export function browserResultContract(path: string): { description: string; outputSchema?: Schema } {
  const contract = contracts.get(path);
  if (!contract) throw new Error("Browser route missing result semantics: " + path);
  return {
    description: path + "： " + contract.description,
    ...(contract.outputSchema === undefined ? {} : { outputSchema: { $schema: "http://json-schema.org/draft-07/schema#", ...contract.outputSchema } }),
  };
}
