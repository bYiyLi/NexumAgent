# Nexum browser SDK 类型

本文件与 [SDK 契约](sdk.md) 记录当前候选公开类型，签名按 packages/browser/src/client/types.ts 同步。原始 67 个来源类型是历史基线；Phase 55 的观察、验证和诊断类型属于增量，不混入原始基线计数。当前产品范围为 Google Chrome，并明确适配 BitBrowser；Remote 配置与非秘密凭据类型属于同一 SDK，实际验收状态见 [Phase 55](../../../docs/development/55-browser-control-v2/README.md)。

图像/二进制为真实字节，方法不返回 WebSocket、CDP session 控制器、host/call 或 Agent 私有对象。OutputIntent 使用 [公共运行服务](platform-contract.md) 的类型。生成的完整声明和逐成员行号另见 [API 类型索引](../../packages/browser/skills/browser-control/references/api-index.md)。

```typescript
import type { OutputIntent } from "@nexum-hub/sdk";

type BrowserCapabilityCollection = {
  get(id: "management"): Promise<ManagementCapability>;
  get(id: "visibility"): Promise<VisibilityCapability>;
  get(id: "viewport"): Promise<ViewportCapability>;
  get(id: string): Promise<CapabilityInfo>;
  list(): Promise<CapabilityInfo[]>;
};

interface BrowserHistoryOptions {
  from?: string | Date;
  limit?: number;
  queries?: Array<string>;
  to?: string | Date;
}

interface BrowserHistoryEntry {
  dateVisited: string;
  title?: string;
  url: string;
}

interface BrowserDownloadRecord {
  id: number;
  filename: string;
  state: "in_progress" | "interrupted" | "complete";
  startTime: string;
  endTime?: string;
  fileSize: number;
  totalBytes: number;
  bytesReceived: number;
  mime: string;
  exists: boolean;
}

interface BrowserUserTabInfo {
  id: string;
  windowId?: string;
  incognito?: boolean;
  lastOpened?: string;
  providerTabId?: string;
  tabGroup?: string;
  title?: string;
  url?: string;
}

type BrowserUserTabContext =
  | { kind: "artifact"; artifact: BrowserArtifact; title: string; url: string }
  | {
      kind: "text";
      text: string;
      title: string;
      truncated: boolean;
      artifact?: BrowserArtifact;
      url: string;
    }
  | {
      kind: "document";
      data: Uint8Array;
      fileName: string;
      mimeType: string;
      title: string;
      url: string;
    }
  | {
      kind: "resource";
      uri: string;
      fileName: string;
      mimeType: string;
      title: string;
      url: string;
    };

interface TabsContentOptions {
  contentType: TabsContentType;
  timeoutMs?: number;
  urls: Array<string>;
}

interface TabsContentResult {
  truncated: boolean;
  content: null | string;
  title: null | string;
  url: string;
}

interface TabInfo {
  id: string;
  windowId?: string;
  /** Native private-window flag; absent on legacy results. */
  incognito?: boolean;
  providerTabId?: string;
  title?: string;
  url?: string;
}

type TabCapabilityCollection = {
  get(id: "pageAssets"): Promise<PageAssetsCapability>;
  get(id: "cdp"): Promise<CdpCapability>;
  get(id: "webmcp"): Promise<WebMcpCapability>;
  get(id: string): Promise<CapabilityInfo>;
  list(): Promise<CapabilityInfo[]>;
};

type Dialog =
  AlertDialog | BeforeUnloadDialog | ConfirmDialog | PromptDialog;

type ScreenshotOptions = {
  clip?: ClipRect;
  fullPage?: boolean;
  quality?: number;
  maxEdgePx?: number;
};

type AXPoint = { x: number; y: number };

type AXClickOptions = {
  clickCount?: number;
  duration?: number;
  key?: string;
  mouseButton?: AXMouseButton;
};

type AXStateOptions = {
  disableDiffing?: boolean;
};

type AXPasteOptions = {
  format?: "text" | "md" | "html";
};

type AXPressKeyOptions = {
  duration?: number;
};

type AXDirection =
  "up" | "down" | "left" | "right" | "u" | "d" | "l" | "r";

type AXSelectTextOptions = {
  prefix?: string;
  selectionType?: AXSelectionType;
  suffix?: string;
};

type ClickOptions = {
  button?: 1 | 2 | 3 | 4 | 5;
  keypress?: Array<string>;
  x: number;
  y: number;
};

type DoubleClickOptions = {
  keypress?: Array<string>;
  x: number;
  y: number;
};

type CuaDownloadMediaOptions = {
  timeoutMs?: number;
  x: number;
  y: number;
};

type DragOptions = {
  keys?: Array<string>;
  path: Array<{ x: number; y: number }>;
};

type KeypressOptions = {
  duration?: number;

  keys: Array<string>;
};

type MoveOptions = {
  keys?: Array<string>;
  x: number;
  y: number;
};

type ScrollOptions = {
  keypress?: Array<string>;
  scrollX: number;
  scrollY: number;
  x: number;
  y: number;
};

type TypeOptions = {
  text: string;
};

type DomClickOptions = {
  node_id: NodeId;
};

type DomDownloadMediaOptions = {
  node_id: NodeId;
  timeoutMs?: number;
};

type DomKeypressOptions = {

  keys: Array<string>;
};

type DomScrollOptions = {
  node_id?: NodeId;
  x: number;
  y: number;
};

type DomTypeOptions = {
  text: string;
};

type ElementInfoOptions = {
  includeNonInteractable?: boolean;
  x: number;
  y: number;
};

type ElementInfo = {
  ariaName?: string | null;
  boundingBox?: ElementInfoRect | null;
  nodeId?: number | null;
  preview: string;
  role?: string | null;
  selector: ElementInfoSelector;
  tagName: string;
  testId?: string | null;
  visibleText?: string | null;
};

type ElementScreenshotOptions = {
  includeNonInteractable?: boolean;
  x: number;
  y: number;
};

type PlaywrightEvaluateFunction<TArg, TResult> = string;

type PlaywrightEvaluateOptions = {
  timeoutMs?: number;
};

type LoadState = "load" | "domcontentloaded" | "networkidle";

type TextMatcher = string | RegExp;

type WaitForEventOptions = {
  timeoutMs?: number;
};

type PageWaitForLoadStateOptions = {
  state?: LoadState;
  timeoutMs?: number;
};

type PageWaitForURLOptions = {
  timeoutMs?: number;
  waitUntil?: WaitUntil;
};

type LocatorCheckOptions = {
  timeoutMs?: number;
  expect?: WaitCondition | Extract<ElementPostcondition, { kind: "checked" }>;
};

type LocatorFillOptions = {
  timeoutMs?: number;
  expect?: WaitCondition | Extract<ElementPostcondition, { kind: "value" }>;
};

type LocatorSelectOptionOptions = {
  timeoutMs?: number;
  expect?: WaitCondition | Extract<ElementPostcondition, { kind: "selected" }>;
};

type LocatorClickOptions = {
  button?: MouseButton;
  clickCount?: number;
  position?: { x: number; y: number };
  modifiers?: Array<KeyboardModifier>;
  timeoutMs?: number;

  expect?: WaitCondition;
};

type LocatorDownloadMediaOptions = {
  timeoutMs?: number;
};

type LocatorEvaluateFunction<TArg, TResult> = string;

type LocatorEvaluateAllFunction<TArg, TResult> = string;

type LocatorFilterOptions = {
  has?: PlaywrightLocator;
  hasNot?: PlaywrightLocator;
  hasNotText?: TextMatcher;
  hasText?: TextMatcher;
  visible?: boolean;
};

type LocatorLocatorOptions = {
  has?: PlaywrightLocator;
  hasNot?: PlaywrightLocator;
  hasNotText?: TextMatcher;
  hasText?: TextMatcher;
};

type LocatorPressSequentiallyOptions = {
  timeoutMs?: number;
};

type SelectOptionInput = string | SelectOptionDescriptor;

type LocatorWaitForOptions = {
  state: WaitForState;
  timeoutMs?: number;
};

type FileChooserFiles = string | Array<string | BrowserFileSource>;

type TabClipboardItem = {
  entries: Array<TabClipboardEntry>;
  presentationStyle?: "unspecified" | "inline" | "attachment";
};

interface TabDevLogsOptions {
  filter?: string;
  levels?: Array<"debug" | "info" | "log" | "warn" | "error" | "warning">;
  limit?: number;
}

interface TabDevLogEntry {
  level: "debug" | "info" | "log" | "warn" | "error";
  message: string;
  timestamp: string;
  url?: string;
}

type TabsContentType = "html" | "text" | "domSnapshot";

type ClipRect = {
  height: number;
  width: number;
  x: number;
  y: number;
};

type AXMouseButton = "left" | "right" | "middle" | "l" | "r" | "m";

type AXSelectionType = "text" | "cursor_before" | "cursor_after";

type ElementInfoRect = {
  height: number;
  width: number;
  x: number;
  y: number;
};

type ElementInfoSelector = {
  candidates: Array<string>;
  frameSelectors?: Array<string>;
  primary?: string | null;
};

type WaitUntil = LoadState | "commit";

type MouseButton = "left" | "right" | "middle";

type KeyboardModifier =
  "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift";

type SelectOptionDescriptor = {
  index?: number;
  label?: string;
  value?: string;
};

type WaitForState = "attached" | "detached" | "visible" | "hidden";

type TabClipboardEntry =
  | { mimeType: string; text: string; data?: never }
  | { mimeType: string; data: Uint8Array; text?: never };

type BrowserTarget = {
  browserId: string;
  tabId?: string;
  generation: number;
  bootId: string;
  browserSessionId: string;

  controlEpoch?: string;
  pageVersion?: number;
};

type BrowserFileSource =
  | { path: string; name?: string; mimeType?: string }
  | { data: Uint8Array | ArrayBuffer | Blob; name: string; mimeType?: string };

type BrowserError = Error & {
  code: string;

  dispatched?: boolean;
  effect?: "none" | "confirmed" | "unknown";
  retryable?: boolean;
  operationId?: string;
  method?: string;
  reason?: string;
  hint?: string;
  ref?: ElementRef;
  target?: BrowserTarget;
};

type SdkError = BrowserError;

type BrowserId = string;

type TabId = string;

type Generation = number;

type ElementRef = string;

type NodeId = string;

interface BrowserTab {
  browserId: string;
  tabId: string;
  generation: number;
  bootId: string;
  browserSessionId: string;
  title?: string;
  url?: string;
  active: boolean;
  windowId?: string;
  incognito?: boolean;
  groupId?: string;
  index?: number;
  pinned?: boolean;
  muted?: boolean;
}

interface SnapshotNode {
  ref: ElementRef;
  role: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  children?: SnapshotNode[];
}

interface PageSnapshot {
  browserId: string;
  tabId: string;
  generation: number;
  bootId: string;
  browserSessionId: string;
  pageVersion: number;
  url: string;
  title: string;
  root: SnapshotNode;
  dialog?: { type: Dialog["type"]; message: string };
  truncated: boolean;
  artifact?: BrowserArtifact;
}

interface ObservationFilterOptions {
  interactiveOnly?: boolean;
  compact?: boolean;

  maxDepth?: number;

  maxBytes?: number;

  scope?: string;
}

interface TabSnapshotOptions extends ObservationFilterOptions {
  root?: ElementRef;
  frame?: string;
}

type FrameSnapshotOptions = ObservationFilterOptions;

interface ActionResult {
  ok: true;
  operationId: string;
  target: BrowserTarget & { tabId: string; pageVersion: number };
  changed: boolean;
}

interface CapabilityInfo {
  id: string;
  name: string;
  title: string;
  description: string;
  supported: boolean;
  reason?: string;
  revision: string;
}

type WaitCondition = (
  | { kind: "element"; selector: string; state?: WaitForState }
  | { kind: "selector"; value: string; state?: WaitForState }
  | { kind: "text" | "url"; value: string }
  | { kind: "navigation"; url?: string; waitUntil?: WaitUntil }
  | { kind: "state"; state: LoadState }
) & { timeoutMs?: number; pollingMs?: number };

type ElementPostcondition =
  | { kind: "value"; value: string }
  | { kind: "checked"; checked: boolean }
  | { kind: "selected"; values: string[] };

type ActionExpectation = WaitCondition | ElementPostcondition;

interface WaitResult {
  matched: true;
  snapshot: PageSnapshot;
}

interface PageObservation {
  tabId: string;
  title?: string;
  url?: string;
  accessibility: string;
  mode: "full" | "diff";
}

interface SemanticBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

type SemanticRefUnavailableReason =
  | "native_identity_unavailable"
  | "node_unavailable"
  | "reference_budget_exhausted";

interface SemanticDomNode {
  depth: number;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  attributes?: Readonly<Record<string, string>>;
  states?: Readonly<Record<string, string | boolean | number>>;

  actionable?: boolean;

  ref?: ElementRef;

  bounds?: SemanticBounds;

  framePath?: readonly string[];

  refUnavailable?: SemanticRefUnavailableReason;
  frameSelector?: string;

  locatorSupported?: false;
}

interface SemanticPageObservation {
  target: BrowserTarget & { tabId: string; pageVersion: number };
  title: string;
  url: string;
  readyState: "loading" | "interactive" | "complete" | "unknown";

  coverage: "complete" | "partial";
  warnings: readonly string[];
  nodes: readonly SemanticDomNode[];
  dialog?: { type: Dialog["type"]; message: string };
  screenshot?: Uint8Array;
  screenshotMimeType?: "image/jpeg";
  truncated?: boolean;
  mode?: "full" | "diff";
  diff?: {
    added: readonly SemanticDomNode[];
    removed: readonly SemanticDomNode[];
    changed: readonly { before: SemanticDomNode; after: SemanticDomNode }[];
  };
  annotations?: readonly SemanticAnnotation[];
}

interface SemanticAnnotation {
  label: string;
  ref: ElementRef;
  role?: string;
  name?: string;

  bounds: SemanticBounds;
  framePath?: readonly string[];
}

interface SemanticObservationOptions extends ObservationFilterOptions {
  screenshot?: boolean;
  annotate?: boolean;
  diff?: boolean;
}

interface NavigationOptions {
  waitUntil?: WaitUntil;
  timeoutMs?: number;
}

interface BrowserWindow {
  id: string;
  incognito?: boolean;
  focused: boolean;
  state: "normal" | "minimized" | "maximized" | "fullscreen";
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  tabs?: BrowserTab[];
}

interface BrowserTabGroup {
  id: string;
  windowId: string;
  title: string;
  color: string;
  collapsed: boolean;
}

interface BrowserBookmark {
  id: string;
  parentId?: string;
  index?: number;
  title: string;
  url?: string;
  children?: BrowserBookmark[];
}

interface BrowserArtifact {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
}

interface NetworkRequestSummary {
  id: string;
  url: string;
  urlRedacted: boolean;
  method: string;
  resourceType: string;
  state: "pending" | "complete" | "failed" | "redirect";
  startedAt: number;
  status?: number;
  mimeType?: string;
  encodedDataLength?: number;
  error?: string;
}

interface NetworkBody {
  mimeType: string;
  size?: number;
  text?: string;
  truncated?: boolean;
  redacted?: boolean;
  unavailableReason?: "binary" | "not_finished" | "not_available" | "budget_exhausted";
}

interface NetworkRequest extends NetworkRequestSummary {
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: NetworkBody;
  responseBody?: NetworkBody;
}

interface NetworkRequestsOptions {
  cursor?: string;
  limit?: number;
  url?: string;
  method?: string;
  resourceType?: string;
}

interface NetworkRequests {
  requests: NetworkRequestSummary[];
  truncated: boolean;
  nextCursor?: string;
}

interface NetworkRouteMatcher {
  urlPattern: string;
  method?: string;
  resourceType?: string;
}

type NetworkRouteAction =
  | { type: "abort"; reason?: "Failed" | "Aborted" | "TimedOut" | "AccessDenied" | "BlockedByClient" }
  | { type: "fulfill"; status: number; headers?: Record<string, string>; body?: string };

interface TabNetworkAPI {

  requests(options?: NetworkRequestsOptions): Promise<NetworkRequests>;
  request(id: string, options?: { requestBody?: boolean; responseBody?: boolean; maxBytes?: number }): Promise<NetworkRequest>;
  route(matcher: NetworkRouteMatcher, action: NetworkRouteAction): Promise<{ id: string }>;
  unroute(id: string): Promise<{ removed: boolean }>;
  har: {
    start(options?: { maxEntries?: number; maxBytes?: number; maxDurationMs?: number }): Promise<{ id: string }>;
    stop(): Promise<BrowserArtifact>;
  };
}

interface StorageReadOptions {
  origin?: string;
  cursor?: string;
  limit?: number;
  maxBytes?: number;
}

interface StorageEntry {
  key: string;
  value: string | null;
  keyRedacted?: boolean;
  valueRedacted?: boolean;
  valueUnavailable?: "byte_budget";
}

interface StorageItems<T> {
  origin: string;
  area: "local" | "session";
  items: T[];
  truncated: boolean;
  nextCursor?: string;
}

interface StorageValue extends StorageEntry {
  origin: string;
  area: "local" | "session";
  found: boolean;
  truncated: boolean;
}

interface StorageAreaAPI {
  keys(options?: StorageReadOptions): Promise<StorageItems<string>>;
  entries(options?: StorageReadOptions): Promise<StorageItems<StorageEntry>>;
  get(key: string, options?: Pick<StorageReadOptions, "origin" | "maxBytes">): Promise<StorageValue>;
}

interface CookieMetadata {
  name: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  expires?: number;
  session?: boolean;
  size?: number;
  priority?: "Low" | "Medium" | "High";
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
  partitionKeyOpaque?: boolean;
}

interface CookieMetadataItems {
  origin: string;
  items: CookieMetadata[];
  truncated: boolean;
  nextCursor?: string;
}

interface BrowserCookiesAPI {

  list(options: StorageReadOptions & { tabId: string }): Promise<CookieMetadataItems>;
}

type DiagnosticLevel = "log" | "debug" | "info" | "warn" | "error";

interface DiagnosticLocation {
  url: string;
  lineNumber: number;
  columnNumber: number;
}

interface DiagnosticConsoleEntry {
  id: string;
  level: DiagnosticLevel;
  timestamp: number;
  argumentTypes: string[];
  text?: string;
  textRedacted: boolean;
  location?: DiagnosticLocation;
}

interface DiagnosticErrorEntry {
  id: string;
  exceptionId: number;
  timestamp: number;
  text?: string;
  textRedacted: boolean;
  stack: DiagnosticLocation[];
  revoked?: boolean;
}

interface DiagnosticReadOptions {
  cursor?: string;
  limit?: number;

  includeText?: boolean;
}

interface DiagnosticEntries<T> {
  entries: T[];
  nextCursor: string;
  truncated: boolean;
  hasMore: boolean;
}

interface DiagnosticTraceOptions {
  maxDurationMs?: number;
  maxEvents?: number;
  maxBytes?: number;
}

interface DiagnosticTrace {
  id: string;
  source: "target-cdp-events";
  startedAt: number;
  maxDurationMs: number;
  maxEvents: number;
  maxBytes: number;
}

interface TabDiagnosticsAPI {
  console(options?: DiagnosticReadOptions & { levels?: DiagnosticLevel[] }): Promise<DiagnosticEntries<DiagnosticConsoleEntry>>;
  errors(options?: DiagnosticReadOptions): Promise<DiagnosticEntries<DiagnosticErrorEntry>>;
  trace: {

    start(options?: DiagnosticTraceOptions): Promise<DiagnosticTrace>;
    stop(): Promise<BrowserArtifact>;
  };
}

interface VisualCapture {
  id: string;
  target: BrowserTarget & { tabId: string; pageVersion: number };
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
}

interface VisualDifference {
  changed: boolean;
  changedPixels: number;
  totalPixels: number;
  pixelChangeRatio: number;
  image?: Uint8Array;
  mimeType?: "image/png";
}

interface VisualRecordingOptions {
  durationMs?: number;
  frameRate?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
}

interface VisualRecording extends Required<VisualRecordingOptions> {
  id: string;
  target: BrowserTarget & { tabId: string; pageVersion: number };
  state: "recording";
}

interface VisualRecordingResult {
  artifact: BrowserArtifact;
  mimeType: "video/mp4";
  bytes: number;
  durationMs: number;
  stopReason: "requested" | "duration" | "byte_budget";

  droppedFrames: number | null;
  state: "closed";
}

interface TabVisualAPI {
  capture(options?: { maxEdgePx?: number }): Promise<VisualCapture>;
  diff(id: string, options?: { image?: boolean; threshold?: number }): Promise<VisualDifference>;
  recording: {
    start(options?: VisualRecordingOptions): Promise<VisualRecording>;
    stop(id: string): Promise<VisualRecordingResult>;
  };
}

interface ResourceTiming {
  url: string;
  startTime?: number;
  duration?: number;
  workerStart?: number;
  redirectStart?: number;
  redirectEnd?: number;
  fetchStart?: number;
  domainLookupStart?: number;
  domainLookupEnd?: number;
  connectStart?: number;
  secureConnectionStart?: number;
  connectEnd?: number;
  requestStart?: number;
  responseStart?: number;
  responseEnd?: number;
  transferSize?: number;
  encodedBodySize?: number;
  decodedBodySize?: number;
}

interface NavigationTiming extends ResourceTiming {
  type: "navigate" | "reload" | "back_forward" | "prerender" | "unknown";
  domInteractive?: number;
  domContentLoadedEventStart?: number;
  domContentLoadedEventEnd?: number;
  domComplete?: number;
  loadEventStart?: number;
  loadEventEnd?: number;
  redirectCount?: number;
}

type ObservedWebVital =
  | { status: "provisional"; value: number; unit: "ms" | "score"; observedEntries: number }
  | { status: "unavailable"; reason: "entry_type_unsupported" | "not_observed" | "observation_unavailable" | "insufficient_buffered_history" };

interface PerformanceTiming {
  target: BrowserTarget & { tabId: string; pageVersion: number };
  navigation: NavigationTiming | null;
  resources: ResourceTiming[];
  vitals: { lcp: ObservedWebVital; cls: ObservedWebVital; inp: ObservedWebVital };
  coverage: {
    scope: "current-document";
    complete: false;
    lifecycle: "snapshot";
    visibility: "visible" | "hidden";
    warnings: string[];
  };
  truncated: boolean;
}

interface PerformanceMetrics {
  target: BrowserTarget & { tabId: string; pageVersion: number };
  metrics: Array<{ name: string; value: number }>;
  truncated: boolean;
}

interface TabPerformanceAPI {

  timing(options?: { limit?: number; maxBytes?: number }): Promise<PerformanceTiming>;
  metrics(): Promise<PerformanceMetrics>;
}

type AccessibilityAuditTag = "wcag2a" | "wcag2aa" | "wcag21a" | "wcag21aa" | "wcag22aa" | "wcag2aaa" | "best-practice";

interface AccessibilityAuditOptions {
  framePath?: string[];
  runOnly?: AccessibilityAuditTag[];
  maxNodes?: number;
  maxBytes?: number;
  timeoutMs?: number;
}

interface AccessibilityAuditNode {
  ref?: ElementRef;
  refUnavailable?: "node_unavailable" | "reference_budget_exhausted";
  framePath?: string[];
}

interface AccessibilityAuditIssue {
  id: string;
  kind: "violations" | "incomplete";
  impact: "minor" | "moderate" | "serious" | "critical" | null;
  tags: string[];
  help: string;
  helpUrl?: string;
  nodeCount: number;
  nodes: AccessibilityAuditNode[];
}

interface AccessibilityAudit {
  target: BrowserTarget & { tabId: string; pageVersion: number };
  framePath: string[];
  engine: "axe-core";
  engineVersion: "4.14.1";
  coverage: "complete" | "partial";
  truncated: boolean;
  warnings: string[];
  counts: { violations: number; incomplete: number; passes: number; inapplicable: number };
  elementCount: number;
  affectedNodes: number;
  issues: AccessibilityAuditIssue[];
}

interface TabAuditAPI {

  accessibility(options?: AccessibilityAuditOptions): Promise<AccessibilityAudit>;
}

interface BrowserDownload {

  id: string;

  nativeRecordId?: number;
  target: BrowserTarget;
  url?: string;
  suggestedFilename: string;
  state: "in_progress" | "complete" | "cancelled" | "interrupted" | "unknown";
  bytesReceived: number;
  totalBytes?: number;
  error?: string;
}

interface ManagementAuditEntry {
  id: string;
  createdAt: number;
  runId: string;
  operationId: string;
  namespace: "windows" | "tabs" | "tabGroups" | "bookmarks";
  method: string;
  before: {
    windows?: BrowserWindow[];
    tabs?: BrowserTab[];
    groups?: BrowserTabGroup[];
    bookmarks?: BrowserBookmark[];
  };
  changedIds: string[];
  outcome: "confirmed" | "failed" | "unknown";
}

interface ManagementCapability {
  windows: {
    list(): Promise<BrowserWindow[]>;
    getAll(options?: { populate?: boolean }): Promise<BrowserWindow[]>;
    create(options?: {
      tabId?: string;
      incognito?: boolean;
      url?: string;
      focused?: boolean;
      left?: number;
      top?: number;
      width?: number;
      height?: number;
    }): Promise<BrowserWindow>;
    update(
      id: string,
      options: {
        focused?: boolean;
        state?: BrowserWindow["state"];
        left?: number;
        top?: number;
        width?: number;
        height?: number;
      },
    ): Promise<BrowserWindow>;
  };
  tabs: {
    query(options?: {
      windowId?: string;
      incognito?: boolean;
      url?: string | string[];
      active?: boolean;
      pinned?: boolean;
      groupId?: string;
    }): Promise<BrowserTab[]>;
    get(id: string): Promise<BrowserTab>;
    move(
      id: string,
      options: { index: number; windowId?: string },
    ): Promise<BrowserTab>;
    update(
      id: string,
      options: { pinned?: boolean; muted?: boolean },
    ): Promise<BrowserTab>;
    group(options: {
      tabIds: string[];
      groupId?: string;
      createProperties?: { windowId?: string };
    }): Promise<{ groupId: string }>;
    ungroup(ids: string[]): Promise<void>;
    close(id: string): Promise<void>;
  };
  tabGroups: {
    query(options?: {
      windowId?: string;
      title?: string;
      color?: string;
      collapsed?: boolean;
    }): Promise<BrowserTabGroup[]>;
    get(id: string): Promise<BrowserTabGroup>;
    update(
      id: string,
      options: { title?: string; color?: string; collapsed?: boolean },
    ): Promise<BrowserTabGroup>;
    move(
      id: string,
      options: { index: number; windowId?: string },
    ): Promise<BrowserTabGroup>;
  };
  bookmarks: {
    search(
      query: string | { query?: string; title?: string; url?: string },
    ): Promise<BrowserBookmark[]>;
    getTree(): Promise<BrowserBookmark[]>;
    create(options: {
      parentId?: string;
      index?: number;
      title?: string;
      url?: string;
    }): Promise<BrowserBookmark>;
    update(
      id: string,
      options: { title?: string; url?: string },
    ): Promise<BrowserBookmark>;
    move(
      id: string,
      options: { parentId?: string; index?: number },
    ): Promise<BrowserBookmark>;
    remove(id: string): Promise<void>;
  };
  getAuditTrail(options?: {
    limit?: number;
    cursor?: string;
  }): Promise<{
    changes: ManagementAuditEntry[];
    nextCursor?: string;
    truncated: boolean;
  }>;
}

type PageAssetKind =
  "other" | "script" | "font" | "image" | "stylesheet" | "video";

interface PageAsset {
  id: string;
  kind: PageAssetKind;
  name: string;
  url: string;
  sources: {
    kind: "attribute" | "computedStyle" | "resource";
    nodeId?: number;
    property?: string;
  }[];
}

interface PageAssetInventory {
  id: string;
  target: BrowserTarget;
  assets: PageAsset[];
  inlineSvgs: { id: string; markup: string; name: string }[];
  pageUrl: string | null;
  summary: {
    byKind: Partial<Record<PageAssetKind, number>>;
    inlineSvgCount: number;
    totalCount: number;
  };
}

interface PageAssetBundle {
  directoryPath: string;
  manifestPath: string;
  assets: (BrowserArtifact & {
    id: string;
    kind: PageAssetKind;
    url: string;
  })[];
  failures: { id: string; url: string; name: string; reason: string }[];
  summary: {
    requestedCount: number;
    downloadedCount: number;
    failedCount: number;
    elapsedMs: number;
  };
}

interface PageAssetsCapability {
  list(): Promise<PageAssetInventory>;
  download(urls: string[]): Promise<{
    files: (BrowserArtifact & { url: string })[];
    failures: { url: string; reason: string }[];
  }>;
  bundle(options: {
    inventoryId: string;
    assetIds?: string[];
    kinds?: ("font" | "image" | "stylesheet" | "video")[];
  }): Promise<PageAssetBundle>;
}

type CdpTarget =
  | { sessionId: string; targetId?: never }
  | { sessionId?: never; targetId: string };

interface CdpEvent {
  method: string;
  params?: Record<string, unknown>;
  sequence: number;
  source: {
    browserId: string;
    bootId: string;
    browserSessionId: string;
    generation: number;
    tabId?: string;
    sessionId?: string;
    targetId?: string;
  };
}

interface CdpEventsOptions {
  afterSequence?: number;
  limit?: number;
  methods?: string[];
  target?: CdpTarget;
  timeoutMs?: number;
}

interface CdpCapability {
  send(
    method: string,
    params?: Record<string, unknown>,
    options?: { target?: CdpTarget; timeoutMs?: number },
  ): Promise<unknown>;
  events(cursor?: string): Promise<{
    events: CdpEvent[];
    nextCursor?: string;
    hasMore: boolean;
    truncated: boolean;
  }>;
  cursor(): Promise<string>;
  readEvents(options?: CdpEventsOptions): Promise<{
    cursor: number;
    events: CdpEvent[];
    hasMore: boolean;
    truncated: boolean;
  }>;
}

interface WebMcpTool {
  documentRevision: string;
  registrationRevision: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;

  invocationBinding?: "name";
}

interface WebMcpTools {
  documentRevision: string;
  registrationRevision: string;
  tools: readonly WebMcpTool[];
  invokeTool(name: string, args: unknown): Promise<unknown>;
}

interface WebMcpCapability {
  listTools(): Promise<WebMcpTool[]>;

  invokeTool(name: string, args: unknown, options?: { binding: "name" }): Promise<unknown>;
  fetchTools(): Promise<WebMcpTools>;
}

interface VisibilityCapability {
  get(): Promise<boolean>;
  set(visible: boolean): Promise<void>;
}

interface ViewportCapability {
  set(options: {
    tabId?: string;
    width: number;
    height: number;
  }): Promise<ActionResult>;
  reset(tabId?: string): Promise<ActionResult>;
}

interface Browser {
  name: string;
  type: "extension";
  profileName?: string;
  windows: ManagementCapability["windows"];
  tabGroups: ManagementCapability["tabGroups"];
  bookmarks: ManagementCapability["bookmarks"];
  management: ManagementCapability;
  visibility: VisibilityCapability;
  viewport: ViewportCapability;
}

interface Tabs {
  query(options?: {
    windowId?: string;
    incognito?: boolean;
    url?: string | string[];
    active?: boolean;
    pinned?: boolean;
    groupId?: string;
  }): Promise<BrowserTab[]>;
  move(
    id: string,
    options: { index: number; windowId?: string },
  ): Promise<BrowserTab>;
  update(
    id: string,
    options: { pinned?: boolean; muted?: boolean },
  ): Promise<BrowserTab>;
  group(options: {
    tabIds: string[];
    groupId?: string;
    createProperties?: { windowId?: string };
  }): Promise<{ groupId: string }>;
  ungroup(ids: string[]): Promise<void>;
  close(id: string): Promise<void>;
}

interface Tab {
  snapshot(options?: TabSnapshotOptions): Promise<PageSnapshot>;
  click(
    ref: ElementRef,
    options?: LocatorClickOptions,
  ): Promise<ActionResult>;
  fill(
    ref: ElementRef,
    text: string,
    options?: LocatorFillOptions,
  ): Promise<ActionResult>;
  press(
    key: string,
    options?: { timeoutMs?: number; modifiers?: KeyboardModifier[] },
  ): Promise<ActionResult>;
  selectOption(
    ref: ElementRef,
    values: SelectOptionInput | SelectOptionInput[],
    options?: LocatorSelectOptionOptions,
  ): Promise<ActionResult>;
  scroll(options: {
    x?: number;
    y?: number;
    ref?: ElementRef;
    behavior?: "auto" | "smooth";
  }): Promise<ActionResult>;
  hover(
    ref: ElementRef,
    options?: { timeoutMs?: number },
  ): Promise<ActionResult>;
  focus(ref: ElementRef): Promise<ActionResult>;
  waitFor(condition: WaitCondition): Promise<WaitResult>;
  locator(selector: string): PlaywrightLocator;
  evaluate<TResult = unknown>(
    expression: string,
    args?: unknown,
  ): Promise<TResult>;
  keyboardDown(key: string): Promise<ActionResult>;
  keyboardUp(key: string): Promise<ActionResult>;
  frame(selector: string): Promise<Frame>;
  dialogAccept(text?: string): Promise<ActionResult>;
  dialogDismiss(): Promise<ActionResult>;
  contentExport(options: {
    format: "html" | "markdown" | "text";
  }): Promise<{ data: string; truncated: boolean; artifact?: BrowserArtifact }>;
  exportGsuite(
    type: "pdf" | "md" | "xlsx" | "csv" | "docx" | "pptx",
  ): Promise<BrowserArtifact>;
  exportYouTubeTranscript(): Promise<BrowserArtifact>;
  clipboardReadText(): Promise<string>;
  clipboardWriteText(text: string): Promise<ActionResult>;
  clipboardRead(): Promise<TabClipboardItem[]>;
  clipboardWrite(items: TabClipboardItem[]): Promise<ActionResult>;
  setFiles(ref: ElementRef, files: BrowserFileSource[]): Promise<ActionResult>;
  downloads(): Promise<BrowserDownload[]>;
  saveDownload(id: string, path?: string): Promise<BrowserArtifact>;
  setViewport(size: { width: number; height: number }): Promise<ActionResult>;
  resetViewport(): Promise<ActionResult>;
  devLogs(
    options?: TabDevLogsOptions & { since?: number },
  ): Promise<TabDevLogEntry[]>;
  assets: PageAssetsCapability;
  exportFile(options: {
    format: "pdf" | "html" | "markdown";
  }): Promise<BrowserArtifact>;
  webmcp: WebMcpCapability;
  cdp: CdpCapability;
}

interface Frame {
  snapshot(options?: FrameSnapshotOptions): Promise<PageSnapshot>;
  click(
    ref: ElementRef,
    options?: LocatorClickOptions,
  ): Promise<ActionResult>;
  fill(
    ref: ElementRef,
    text: string,
    options?: LocatorFillOptions,
  ): Promise<ActionResult>;
  locator(selector: string): PlaywrightLocator;
  frameLocator(frameSelector: string): PlaywrightFrameLocator;
  getByLabel(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  getByPlaceholder(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  getByRole(
    role: string,
    options?: { exact?: boolean; name?: TextMatcher },
  ): PlaywrightLocator;
  getByTestId(testId: string): PlaywrightLocator;
  getByText(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  waitFor(condition: WaitCondition): Promise<WaitResult>;
}

interface PlaywrightAPI {
  waitForDownload(options?: WaitForEventOptions): Promise<PlaywrightDownload>;
  waitForFileChooser(
    options?: WaitForEventOptions,
  ): Promise<PlaywrightFileChooser>;
}

interface AXAPI {
  snapshot(options?: AXStateOptions): Promise<{
    target: BrowserTarget & { tabId: string; pageVersion: number };
    nodes: { index: number; role: string; name?: string }[];
    truncated: boolean;
  }>;
}

interface DomCUAAPI {
  fill(nodeId: NodeId, text: string): Promise<ActionResult>;
}

interface BrowserInfo {
  id: string;
  name: string;
  profileName?: string;
  family?: string;
  type: "extension";
  status: "online";
  generation: number;
  bootId: string;
  browserSessionId: string;
  metadata?: {
    browserVersion?: string;
    extensionVersion: string;
    /** Native permission observed at connection handshake; absent if unknown. */
    incognitoAllowed?: boolean;
    versionSource: "clientHints" | "userAgent" | "unknown";
    agentId?: string;
    agentProfile?: "production" | "development";
    connectionMode?: "local" | "remote";
    credentialId?: string;
    externalEnvironmentId?: string;
  };
}
interface BrowserRemoteStatus {
  agent: { id: string; profile: "production" | "development" };
  enabled: boolean;
  /** Normalized external URL at the beginning of the configured port range. */
  publicUrl: string | null;
  /** Normalized external starting URLs, in configured order. */
  publicUrls: string[];
  portStart: number;
  portEnd: number;
  portCount: number;
  /** Actual listening port and its mapped external URL, or null while no listener is active. */
  port: number | null;
  activeUrl: string | null;
  /** URLs mapped to the actual listening port; empty while no listener is active. */
  activeUrls: string[];
  publicPortEnd: number | null;
  listening: boolean;
  connectedBrowsers: number;
  credentialCount: number;
  installation?: BrowserRemoteInstallation;
  error?: "REMOTE_CONFIGURATION_UNAVAILABLE" | "REMOTE_LISTENER_UNAVAILABLE";
}
type BrowserRemoteConfiguration =
  | { enabled: true; publicUrl: string; endpoints?: never; port?: number; portCount?: number }
  | { enabled: true; publicUrl?: never; endpoints: string[]; port?: number; portCount?: number }
  | { enabled: false; publicUrl?: string; endpoints?: never; port?: number; portCount?: number }
  | { enabled: false; publicUrl?: never; endpoints?: string[]; port?: number; portCount?: number };
interface BrowserRemoteCredentialRegistration {
  id: string;
  /** SHA-256 verifier of a separately generated Browser Access Token; never an Agent Token. */
  verifier: string;
  browserProfileId: string;
  label?: string;
  externalEnvironmentId?: string;
}
interface BrowserRemoteCredential {
  id: string;
  browserProfileId: string;
  label?: string;
  externalEnvironmentId?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
}
interface BrowserRemoteCredentialRevocation {
  id: string;
  revoked: boolean;
  /** Matching peers asked to close; this count is not proof that physical closure completed. */
  closingBrowsers: number;
  unconfirmedControls: boolean;
}
/** Safe metadata only: the installation Token and verifier are never returned. */
interface BrowserRemoteInstallation {
  id: string;
  scope: "installation";
  agent: { id: string; profile: "production" | "development" };
  revision: number;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
  endpoints: string[];
  portCount: number;
  enabled: boolean;
  port: number;
  endpointMode: "automatic" | "configured";
}
interface BrowserRemoteInstallationAPI {
  /** Invalidates old copies, refreshes the private installation directory, then requires the user to reload it. */
  reset(): Promise<BrowserRemoteInstallation>;
}
interface BrowserRemoteCredentialsAPI {
  register(input: BrowserRemoteCredentialRegistration): Promise<BrowserRemoteCredential>;
  list(): Promise<(BrowserRemoteCredential | BrowserRemoteInstallation)[]>;
  revoke(id: string): Promise<BrowserRemoteCredentialRevocation>;
}
interface BrowserRemoteAPI {
  status(): Promise<BrowserRemoteStatus>;
  configure(input: BrowserRemoteConfiguration): Promise<BrowserRemoteStatus>;
  credentials: BrowserRemoteCredentialsAPI;
  installation: BrowserRemoteInstallationAPI;
}
type TextMatcherData =
  | { kind: "text"; value: string; exact?: boolean }
  | { kind: "regexp"; source: string; flags: string };

type LocatorData =
  | { kind: "selector"; selector: string }
  | { kind: "role"; role: string; name?: TextMatcherData; exact?: boolean }
  | { kind: "label" | "placeholder" | "text"; matcher: TextMatcherData }
  | { kind: "testId"; value: string }
  | { kind: "descendant"; root: LocatorData; query: LocatorData }
  | { kind: "and" | "or"; left: LocatorData; right: LocatorData }
  | { kind: "position"; query: LocatorData; at: "first" | "last" | number }
  | {
      kind: "filter";
      query: LocatorData;
      has?: LocatorData;
      hasNot?: LocatorData;
      hasText?: TextMatcherData;
      hasNotText?: TextMatcherData;
      visible?: boolean;
    }
  | { kind: "ref"; ref: ElementRef; pageVersion: number };

interface LocatorDescription {
  target: BrowserTarget & { tabId: string };
  framePath: readonly string[];
  query: LocatorData;
}

interface BrowserWaiterInfo {
  id: string;
  target: BrowserTarget & { tabId: string };
  expiresAt: number;
}

type BrowserWaiterEvent =
  | {
      type: "navigation";
      target: BrowserTarget;
      url: string;
      pageVersion: number;
    }
  | {
      type: "download";
      target: BrowserTarget;
      downloadId: string;
      suggestedFilename: string;
    }
  | {
      type: "filechooser";
      target: BrowserTarget;
      chooserId: string;
      pageVersion: number;
      multiple: boolean;
    };

interface BrowserWaiterMethods {
  arm(input: {
    target: BrowserTarget & { tabId: string };
    event: "navigation" | "download" | "filechooser";
    timeoutMs?: number;
    url?: string;
    waitUntil?: WaitUntil;
  }): Promise<BrowserWaiterInfo>;
  get(input: { id: string }): Promise<BrowserWaiterEvent>;
  cancel(input: { id: string }): Promise<{ cancelled: boolean }>;
}

interface VisibleDomTree {
  target: BrowserTarget;
  nodes: {
    nodeId: NodeId;
    role: string;
    name?: string;
    rect?: { x: number; y: number; width: number; height: number };
    children?: NodeId[];
  }[];
  truncated: boolean;
  artifact?: BrowserArtifact;
}

interface BrowserClient {
  browsers: Browsers;
  remote: BrowserRemoteAPI;
}

interface Browsers {
  get(id: string): Promise<Browser>;
  getDefault(): Promise<Browser>;
  getForUrl(url: string): Promise<Browser>;
  list(): Promise<BrowserInfo[]>;
}

interface Browser {
  browserId: string;
  capabilities: BrowserCapabilityCollection;
  cookies: BrowserCookiesAPI;
  downloads: {
    list(options?: { limit?: number; id?: number }): Promise<BrowserDownloadRecord[]>;
  };
  tabs: Tabs;
  user: BrowserUser;
  history(options?: BrowserHistoryOptions): Promise<Array<BrowserHistoryEntry>>;
  nameSession(name: string): Promise<void>;
}

interface BrowserUser {
  claimTab(tab: string | BrowserUserTabInfo): Promise<Tab>;
  getTabContext(
    tab?: string | BrowserUserTabInfo,
  ): Promise<BrowserUserTabContext>;
  openTabs(): Promise<Array<BrowserUserTabInfo>>;
}

interface Tabs {
  content(options: TabsContentOptions): Promise<Array<TabsContentResult>>;
  get(id: string): Promise<Tab>;
  list(): Promise<Array<TabInfo>>;
  new: (url?: string, options?: { active?: boolean; windowId?: string }) => Promise<Tab>;
  select(id: string): Promise<ActionResult>;
  selected(): Promise<undefined | Tab>;
}

interface Tab {
  ax: AXAPI;
  capabilities: TabCapabilityCollection;
  clipboard: TabClipboardAPI;
  content: ContentAPI;
  cua: CUAAPI;
  dev: TabDevAPI;
  dom: DomCUAAPI;
  network: TabNetworkAPI;
  storage: { local: StorageAreaAPI; session: StorageAreaAPI };
  diagnostics: TabDiagnosticsAPI;
  visual: TabVisualAPI;
  performance: TabPerformanceAPI;
  audit: TabAuditAPI;
  id: string;
  playwright: PlaywrightAPI;
  goBack(options?: NavigationOptions): Promise<ActionResult>;
  close(): Promise<void>;
  forward(options?: NavigationOptions): Promise<ActionResult>;
  getJsDialog(): Promise<undefined | Dialog>;
  navigate(url: string, options?: NavigationOptions): Promise<ActionResult>;
  markDeliverable(): Promise<void>;
  markHandoff(): Promise<void>;
  reload(options?: NavigationOptions): Promise<ActionResult>;
  requestUserTakeover(): Promise<void>;
  requestUserTakeover(
    reason?: "authentication" | "captcha" | "user_requested" | "other",
  ): Promise<void>;
  screenshot(options?: ScreenshotOptions): Promise<Uint8Array>;
  observe(options?: { timeoutMs?: number; full?: boolean }): Promise<PageObservation>;
  semanticSnapshot(options?: SemanticObservationOptions): Promise<SemanticPageObservation>;
  writeObservation(options?: SemanticObservationOptions): Promise<OutputIntent>;
  title(): Promise<undefined | string>;
  url(): Promise<undefined | string>;
}

interface AXAPI {
  click(target: number | AXPoint, options?: AXClickOptions): Promise<void>;
  drag(from: AXPoint, to: AXPoint): Promise<void>;
  get(mode?: "state", options?: AXStateOptions): Promise<string>;
  get(mode: "screenshot"): Promise<Uint8Array>;
  get(
    mode: "both",
    options?: AXStateOptions,
  ): Promise<{ screenshot?: Uint8Array; state: string }>;
  paste(
    elementIndex: null | number,
    text: string,
    options?: AXPasteOptions,
  ): Promise<void>;
  performSecondaryAction(elementIndex: number, action: string): Promise<void>;
  pressKey(
    elementIndex: null | number,
    key: string,
    options?: AXPressKeyOptions,
  ): Promise<void>;
  scroll(
    target: number | AXPoint,
    direction: AXDirection,
    pages?: number,
  ): Promise<void>;
  selectText(
    elementIndex: number,
    text: string,
    options?: AXSelectTextOptions,
  ): Promise<void>;
  setValue(elementIndex: number, value: string): Promise<void>;
  typeText(elementIndex: null | number, text: string): Promise<void>;
  write(mode?: "state", options?: AXStateOptions): Promise<OutputIntent>;
  write(mode: "screenshot"): Promise<OutputIntent>;
  write(mode: "both", options?: AXStateOptions): Promise<OutputIntent>;
}

interface ContentAPI {
  export(): Promise<BrowserArtifact>;
  exportGsuite(
    type: "pdf" | "md" | "xlsx" | "csv" | "docx" | "pptx",
  ): Promise<BrowserArtifact>;
  exportYouTubeTranscript(): Promise<BrowserArtifact>;
}

interface CUAAPI {
  click(options: ClickOptions): Promise<void>;
  doubleClick(options: DoubleClickOptions): Promise<void>;
  downloadMedia(options: CuaDownloadMediaOptions): Promise<BrowserArtifact>;
  drag(options: DragOptions): Promise<void>;
  keypress(options: KeypressOptions): Promise<void>;
  move(options: MoveOptions): Promise<void>;
  scroll(options: ScrollOptions): Promise<void>;
  type(options: TypeOptions): Promise<void>;
}

interface DomCUAAPI {
  click(options: DomClickOptions): Promise<void>;
  doubleClick(options: DomClickOptions): Promise<void>;
  downloadMedia(options: DomDownloadMediaOptions): Promise<BrowserArtifact>;
  getVisibleTree(): Promise<VisibleDomTree>;
  keypress(options: DomKeypressOptions): Promise<void>;
  scroll(options: DomScrollOptions): Promise<void>;
  type(options: DomTypeOptions): Promise<void>;
}

interface PlaywrightAPI {
  domSnapshot(): Promise<string>;
  elementInfo(options: ElementInfoOptions): Promise<Array<ElementInfo>>;
  elementScreenshot(options: ElementScreenshotOptions): Promise<Uint8Array>;
  evaluate<TResult, TArg>(
    pageFunction: PlaywrightEvaluateFunction<TArg, TResult>,
    arg?: TArg,
    options?: PlaywrightEvaluateOptions,
  ): Promise<TResult>;
  expectNavigation<T>(
    action: () => Promise<T>,
    options?: { timeoutMs?: number; url?: string; waitUntil?: WaitUntil },
  ): Promise<T>;
  frameLocator(frameSelector: string): PlaywrightFrameLocator;
  getByLabel(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  getByPlaceholder(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  getByRole(
    role: string,
    options?: { exact?: boolean; name?: TextMatcher },
  ): PlaywrightLocator;
  getByTestId(testId: string): PlaywrightLocator;
  getByText(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  locator(selector: string): PlaywrightLocator;
  waitForEvent(
    event: "download",
    options?: WaitForEventOptions,
  ): Promise<PlaywrightDownload>;
  waitForEvent(
    event: "filechooser",
    options?: WaitForEventOptions,
  ): Promise<PlaywrightFileChooser>;
  waitForLoadState(options?: PageWaitForLoadStateOptions): Promise<void>;
  waitForTimeout(timeoutMs: number): Promise<void>;
  waitForURL(url: string, options?: PageWaitForURLOptions): Promise<void>;
}

interface PlaywrightFrameLocator {
  frameLocator(frameSelector: string): PlaywrightFrameLocator;
  getByLabel(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  getByPlaceholder(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  getByRole(
    role: string,
    options?: { exact?: boolean; name?: TextMatcher },
  ): PlaywrightLocator;
  getByTestId(testId: string): PlaywrightLocator;
  getByText(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  locator(selector: string | LocatorData): PlaywrightLocator;
}

interface PlaywrightLocator {
  all(): Promise<Array<PlaywrightLocator>>;
  allTextContents(options?: { timeoutMs?: number }): Promise<Array<string>>;
  and(locator: PlaywrightLocator): PlaywrightLocator;
  check(options: LocatorCheckOptions & { expect: ActionExpectation }): Promise<WaitResult>;
  check(options?: LocatorCheckOptions): Promise<void>;
  click(options: LocatorClickOptions & { expect: WaitCondition }): Promise<WaitResult>;
  click(options?: LocatorClickOptions): Promise<void>;
  count(): Promise<number>;
  dblclick(options: LocatorClickOptions & { expect: WaitCondition }): Promise<WaitResult>;
  dblclick(options?: LocatorClickOptions): Promise<void>;
  downloadMedia(
    options?: LocatorDownloadMediaOptions,
  ): Promise<BrowserArtifact>;
  evaluate<TResult, TArg>(
    pageFunction: LocatorEvaluateFunction<TArg, TResult>,
    arg?: TArg,
    options?: PlaywrightEvaluateOptions,
  ): Promise<TResult>;
  evaluateAll<TResult, TArg>(
    pageFunction: LocatorEvaluateAllFunction<TArg, TResult>,
    arg?: TArg,
    options?: PlaywrightEvaluateOptions,
  ): Promise<TResult>;
  fill(value: string, options: LocatorFillOptions & { expect: ActionExpectation }): Promise<WaitResult>;
  fill(value: string, options?: LocatorFillOptions): Promise<void>;
  filter(options: LocatorFilterOptions): PlaywrightLocator;
  first(): PlaywrightLocator;
  getAttribute(
    name: string,
    options?: { timeoutMs?: number },
  ): Promise<null | string>;
  getByLabel(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  getByPlaceholder(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  getByRole(
    role: string,
    options?: { exact?: boolean; name?: TextMatcher },
  ): PlaywrightLocator;
  getByTestId(testId: string): PlaywrightLocator;
  getByText(
    text: TextMatcher,
    options?: { exact?: boolean },
  ): PlaywrightLocator;
  innerText(options?: { timeoutMs?: number }): Promise<string>;
  isEnabled(): Promise<boolean>;
  isVisible(): Promise<boolean>;
  last(): PlaywrightLocator;
  locator(selector: string, options?: LocatorLocatorOptions): PlaywrightLocator;
  nth(index: number): PlaywrightLocator;
  or(locator: PlaywrightLocator): PlaywrightLocator;
  press(
    value: string,
    options?: { timeoutMs?: number; modifiers?: KeyboardModifier[] },
  ): Promise<void>;
  pressSequentially(
    value: string,
    options?: LocatorPressSequentiallyOptions,
  ): Promise<void>;
  selectOption(
    value: SelectOptionInput | Array<SelectOptionInput>,
    options: LocatorSelectOptionOptions & { expect: ActionExpectation },
  ): Promise<WaitResult>;
  selectOption(
    value: SelectOptionInput | Array<SelectOptionInput>,
    options?: LocatorSelectOptionOptions,
  ): Promise<void>;
  setChecked(checked: boolean, options: LocatorCheckOptions & { expect: ActionExpectation }): Promise<WaitResult>;
  setChecked(checked: boolean, options?: LocatorCheckOptions): Promise<void>;
  textContent(options?: { timeoutMs?: number }): Promise<null | string>;
  type(
    value: string,
    options?: { timeoutMs?: number; delayMs?: number },
  ): Promise<void>;
  uncheck(options: LocatorCheckOptions & { expect: ActionExpectation }): Promise<WaitResult>;
  uncheck(options?: LocatorCheckOptions): Promise<void>;
  waitFor(options: LocatorWaitForOptions): Promise<void>;
}

interface PlaywrightDownload {
  readonly id: string;

  readonly suggestedFilename: string;
  path(options?: { timeoutMs?: number }): Promise<null | string>;
}

interface PlaywrightFileChooser {
  isMultiple(): boolean;
  setFiles(
    files: FileChooserFiles,
    options?: { timeoutMs?: number },
  ): Promise<void>;
}

interface TabClipboardAPI {
  read(): Promise<Array<TabClipboardItem>>;
  readText(): Promise<string>;
  write(items: Array<TabClipboardItem>): Promise<void>;
  writeText(text: string): Promise<void>;
}

interface TabDevAPI {
  logs(options?: TabDevLogsOptions): Promise<Array<TabDevLogEntry>>;
}

interface AlertDialog {
  type: "alert";
  message: string;
  dismiss(): Promise<void>;
}

interface BeforeUnloadDialog {
  type: "beforeunload";
  message: string;
  dismiss(): Promise<void>;
}

interface ConfirmDialog {
  type: "confirm";
  message: string;
  accept(): Promise<void>;
  dismiss(): Promise<void>;
}

interface PromptDialog {
  type: "prompt";
  message: string;
  accept(text: string): Promise<void>;
  dismiss(): Promise<void>;
}

interface TabDescriptor extends TabInfo {
  target: BrowserTarget & { tabId: string };
}

interface DialogDescriptor {
  target: BrowserTarget & { tabId: string };
  dialogId: string;
  pageVersion: number;
  type: "alert" | "beforeunload" | "confirm" | "prompt";
  message: string;
}

interface DownloadDescriptor {
  target: BrowserTarget & { tabId: string };
  downloadId: string;
  suggestedFilename: string;
}

interface FileChooserDescriptor {
  target: BrowserTarget & { tabId: string };
  chooserId: string;
  pageVersion: number;
  multiple: boolean;
}

interface FrameDescriptor {
  target: BrowserTarget & { tabId: string };
  framePath: readonly string[];
}

interface WebMcpToolsDescriptor {
  documentRevision: string;
  registrationRevision: string;
  tools: readonly WebMcpTool[];
}
```
