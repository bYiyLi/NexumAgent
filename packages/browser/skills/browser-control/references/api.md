# 公开接口与数据类型

此引用由本包的 `src/client/types.ts` 自动生成；仅当需要精确签名时按 [类型索引](api-index.md) 和 [成员索引](api-members.md) 找到对应行号，再读取本文件所需范围。

类型存在不代表当前 Agent 已注册对应方法。实际可调用方法和输入 Schema 仍以本次 `agent.open` / SDK 注册能力为准。

入口：`import { createBrowserClient } from "@nexum-hub/browser"`；`createBrowserClient(browser)` 使用当前 Run 注入的 `browser` 方法容器。不要把控制对象当成 MCP 结果输出。

```typescript
/** Public browser SDK data and facade contracts. Runtime control objects never cross managed calls. */
import type { OutputIntent } from "@nexum-hub/sdk";
export type { OutputIntent } from "@nexum-hub/sdk";

export type BrowserCapabilityCollection = {
  get(id: "management"): Promise<ManagementCapability>;
  get(id: "visibility"): Promise<VisibilityCapability>;
  get(id: "viewport"): Promise<ViewportCapability>;
  get(id: string): Promise<CapabilityInfo>;
  list(): Promise<CapabilityInfo[]>;
};

export interface BrowserHistoryOptions {
  from?: string | Date;
  limit?: number;
  queries?: Array<string>;
  to?: string | Date;
}

export interface BrowserHistoryEntry {
  dateVisited: string;
  title?: string;
  url: string;
}

/** A native download from the selected browser profile; filename is its local path. */
export interface BrowserDownloadRecord {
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

export interface BrowserUserTabInfo {
  id: string;
  windowId?: string;
  incognito?: boolean;
  lastOpened?: string;
  providerTabId?: string;
  tabGroup?: string;
  title?: string;
  url?: string;
}

export type BrowserUserTabContext =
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

export interface TabsContentOptions {
  contentType: TabsContentType;
  timeoutMs?: number;
  urls: Array<string>;
}

export interface TabsContentResult {
  truncated: boolean;
  content: null | string;
  title: null | string;
  url: string;
}

export interface TabInfo {
  id: string;
  windowId?: string;
  /** Native private-window flag; absent on legacy results. */
  incognito?: boolean;
  providerTabId?: string;
  title?: string;
  url?: string;
}

export type TabCapabilityCollection = {
  get(id: "pageAssets"): Promise<PageAssetsCapability>;
  get(id: "cdp"): Promise<CdpCapability>;
  get(id: "webmcp"): Promise<WebMcpCapability>;
  get(id: string): Promise<CapabilityInfo>;
  list(): Promise<CapabilityInfo[]>;
};

export type Dialog =
  AlertDialog | BeforeUnloadDialog | ConfirmDialog | PromptDialog;

export type ScreenshotOptions = {
  clip?: ClipRect;
  fullPage?: boolean;
  quality?: number;
  maxEdgePx?: number;
};

export type AXPoint = { x: number; y: number };

export type AXClickOptions = {
  clickCount?: number;
  duration?: number;
  key?: string;
  mouseButton?: AXMouseButton;
};

export type AXStateOptions = {
  disableDiffing?: boolean;
};

export type AXPasteOptions = {
  format?: "text" | "md" | "html";
};

export type AXPressKeyOptions = {
  duration?: number;
};

export type AXDirection =
  "up" | "down" | "left" | "right" | "u" | "d" | "l" | "r";

export type AXSelectTextOptions = {
  prefix?: string;
  selectionType?: AXSelectionType;
  suffix?: string;
};

export type ClickOptions = {
  button?: 1 | 2 | 3 | 4 | 5;
  keypress?: Array<string>;
  x: number;
  y: number;
};

export type DoubleClickOptions = {
  keypress?: Array<string>;
  x: number;
  y: number;
};

export type CuaDownloadMediaOptions = {
  timeoutMs?: number;
  x: number;
  y: number;
};

export type DragOptions = {
  keys?: Array<string>;
  path: Array<{ x: number; y: number }>;
};

export type KeypressOptions = {
  duration?: number;
  /** Case-sensitive native key names (Backspace, Enter, ArrowLeft, ControlOrMeta), F1–F24, or single characters. Chords are arrays of key names. */
  keys: Array<string>;
};

export type MoveOptions = {
  keys?: Array<string>;
  x: number;
  y: number;
};

export type ScrollOptions = {
  keypress?: Array<string>;
  scrollX: number;
  scrollY: number;
  x: number;
  y: number;
};

export type TypeOptions = {
  text: string;
};

export type DomClickOptions = {
  node_id: NodeId;
};

export type DomDownloadMediaOptions = {
  node_id: NodeId;
  timeoutMs?: number;
};

export type DomKeypressOptions = {
  /** Same native key names and character rules as KeypressOptions. */
  keys: Array<string>;
};

export type DomScrollOptions = {
  node_id?: NodeId;
  x: number;
  y: number;
};

export type DomTypeOptions = {
  text: string;
};

export type ElementInfoOptions = {
  includeNonInteractable?: boolean;
  x: number;
  y: number;
};

export type ElementInfo = {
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

export type ElementScreenshotOptions = {
  includeNonInteractable?: boolean;
  x: number;
  y: number;
};

export type PlaywrightEvaluateFunction<TArg, TResult> = string;

export type PlaywrightEvaluateOptions = {
  timeoutMs?: number;
};

export type LoadState = "load" | "domcontentloaded" | "networkidle";

export type TextMatcher = string | RegExp;

export type WaitForEventOptions = {
  timeoutMs?: number;
};

export type PageWaitForLoadStateOptions = {
  state?: LoadState;
  timeoutMs?: number;
};

export type PageWaitForURLOptions = {
  timeoutMs?: number;
  waitUntil?: WaitUntil;
};

export type LocatorCheckOptions = {
  timeoutMs?: number;
  expect?: WaitCondition | Extract<ElementPostcondition, { kind: "checked" }>;
};
export type LocatorFillOptions = {
  timeoutMs?: number;
  expect?: WaitCondition | Extract<ElementPostcondition, { kind: "value" }>;
};
export type LocatorSelectOptionOptions = {
  timeoutMs?: number;
  expect?: WaitCondition | Extract<ElementPostcondition, { kind: "selected" }>;
};

export type LocatorClickOptions = {
  button?: MouseButton;
  clickCount?: number;
  position?: { x: number; y: number };
  modifiers?: Array<KeyboardModifier>;
  timeoutMs?: number;
  /** Optional observable completion condition. Never replay input on timeout. */
  expect?: WaitCondition;
};

export type LocatorDownloadMediaOptions = {
  timeoutMs?: number;
};

export type LocatorEvaluateFunction<TArg, TResult> = string;

export type LocatorEvaluateAllFunction<TArg, TResult> = string;

export type LocatorFilterOptions = {
  has?: PlaywrightLocator;
  hasNot?: PlaywrightLocator;
  hasNotText?: TextMatcher;
  hasText?: TextMatcher;
  visible?: boolean;
};

export type LocatorLocatorOptions = {
  has?: PlaywrightLocator;
  hasNot?: PlaywrightLocator;
  hasNotText?: TextMatcher;
  hasText?: TextMatcher;
};

export type LocatorPressSequentiallyOptions = {
  timeoutMs?: number;
};

export type SelectOptionInput = string | SelectOptionDescriptor;

export type LocatorWaitForOptions = {
  state: WaitForState;
  timeoutMs?: number;
};

export type FileChooserFiles = string | Array<string | BrowserFileSource>;

export type TabClipboardItem = {
  entries: Array<TabClipboardEntry>;
  presentationStyle?: "unspecified" | "inline" | "attachment";
};

export interface TabDevLogsOptions {
  filter?: string;
  levels?: Array<"debug" | "info" | "log" | "warn" | "error" | "warning">;
  limit?: number;
}

export interface TabDevLogEntry {
  level: "debug" | "info" | "log" | "warn" | "error";
  message: string;
  timestamp: string;
  url?: string;
}

export type TabsContentType = "html" | "text" | "domSnapshot";

export type ClipRect = {
  height: number;
  width: number;
  x: number;
  y: number;
};

export type AXMouseButton = "left" | "right" | "middle" | "l" | "r" | "m";

export type AXSelectionType = "text" | "cursor_before" | "cursor_after";

export type ElementInfoRect = {
  height: number;
  width: number;
  x: number;
  y: number;
};

export type ElementInfoSelector = {
  candidates: Array<string>;
  frameSelectors?: Array<string>;
  primary?: string | null;
};

export type WaitUntil = LoadState | "commit";

export type MouseButton = "left" | "right" | "middle";

export type KeyboardModifier =
  "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift";

export type SelectOptionDescriptor = {
  index?: number;
  label?: string;
  value?: string;
};

export type WaitForState = "attached" | "detached" | "visible" | "hidden";

export type TabClipboardEntry =
  | { mimeType: string; text: string; data?: never }
  | { mimeType: string; data: Uint8Array; text?: never };

export type BrowserTarget = {
  browserId: string;
  tabId?: string;
  generation: number;
  bootId: string;
  browserSessionId: string;
  /** Fixed native control identity; obtaining a new Tab never refreshes an older facade. */
  controlEpoch?: string;
  pageVersion?: number;
};

export type BrowserFileSource =
  | { path: string; name?: string; mimeType?: string }
  | { data: Uint8Array | ArrayBuffer | Blob; name: string; mimeType?: string };

export type BrowserError = Error & {
  code: string;
  /** Absent when the platform cannot confirm dispatch facts. */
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
export type SdkError = BrowserError;
// 以下为 Nexum browser 便捷操作与额外能力的完整数据合同。
export type BrowserId = string;
export type TabId = string;
export type Generation = number;
export type ElementRef = string;
export type NodeId = string;
export interface BrowserTab {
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
export interface SnapshotNode {
  ref: ElementRef;
  role: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  children?: SnapshotNode[];
}
export interface PageSnapshot {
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
export interface ObservationFilterOptions {
  interactiveOnly?: boolean;
  compact?: boolean;
  /** Maximum retained tree depth, from 0 through 64. */
  maxDepth?: number;
  /** Maximum UTF-8 JSON metadata bytes; image bytes use the existing output budget. */
  maxBytes?: number;
  /** One CSS scope in the current document, without crossing frame boundaries. */
  scope?: string;
}
export interface TabSnapshotOptions extends ObservationFilterOptions {
  root?: ElementRef;
  frame?: string;
}
export type FrameSnapshotOptions = ObservationFilterOptions;
export interface ActionResult {
  ok: true;
  operationId: string;
  target: BrowserTarget & { tabId: string; pageVersion: number };
  changed: boolean;
}
export interface CapabilityInfo {
  id: string;
  name: string;
  title: string;
  description: string;
  supported: boolean;
  reason?: string;
  revision: string;
}
export type WaitCondition = (
  | { kind: "element"; selector: string; state?: WaitForState }
  | { kind: "selector"; value: string; state?: WaitForState }
  | { kind: "text" | "url"; value: string }
  | { kind: "navigation"; url?: string; waitUntil?: WaitUntil }
  | { kind: "state"; state: LoadState }
) & { timeoutMs?: number; pollingMs?: number };
export type ElementPostcondition =
  | { kind: "value"; value: string }
  | { kind: "checked"; checked: boolean }
  | { kind: "selected"; values: string[] };
export type ActionExpectation = WaitCondition | ElementPostcondition;
export interface WaitResult {
  matched: true;
  snapshot: PageSnapshot;
}
/** One bounded AI-oriented observation; AX text keeps its existing full/diff semantics. */
export interface PageObservation {
  tabId: string;
  title?: string;
  url?: string;
  accessibility: string;
  mode: "full" | "diff";
}
/** Bounds in CSS pixels in the document identified by framePath (or the main document). */
export interface SemanticBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export type SemanticRefUnavailableReason =
  | "native_identity_unavailable"
  | "node_unavailable"
  | "reference_budget_exhausted";
/** A compact preorder projection of the current native DOM and AX observations.
 * depth represents retained ancestor context, not a direct-child CSS path.
 * Ref is an opaque, current-Run identity and is emitted only for actionable nodes. */
export interface SemanticDomNode {
  depth: number;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  attributes?: Readonly<Record<string, string>>;
  states?: Readonly<Record<string, string | boolean | number>>;
  /** Positive signal that this node is a supported interaction candidate; disabled state remains separate. */
  actionable?: boolean;
  /** Ref from the existing page resolver; valid only for this document version and Run lease. */
  ref?: ElementRef;
  /** Current document CSS-pixel bounds, when native layout exposes a non-empty rectangle. */
  bounds?: SemanticBounds;
  /** CSS selectors from the main document through each owning iframe. */
  framePath?: readonly string[];
  /** Why an actionable node could not be bound to a Ref. */
  refUnavailable?: SemanticRefUnavailableReason;
  frameSelector?: string;
  /** Boundary marker for an observed closed shadow root, not an open-root locator restriction. */
  locatorSupported?: false;
}
export interface SemanticPageObservation {
  target: BrowserTarget & { tabId: string; pageVersion: number };
  title: string;
  url: string;
  readyState: "loading" | "interactive" | "complete" | "unknown";
  /** Coverage of the supported rendered/mounted projection, not the whole site. */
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
export interface SemanticAnnotation {
  label: string;
  ref: ElementRef;
  role?: string;
  name?: string;
  /** CSS-pixel rectangle in the captured top-level viewport. */
  bounds: SemanticBounds;
  framePath?: readonly string[];
}
export interface SemanticObservationOptions extends ObservationFilterOptions {
  screenshot?: boolean;
  annotate?: boolean;
  diff?: boolean;
}
export interface NavigationOptions {
  waitUntil?: WaitUntil;
  timeoutMs?: number;
}
export interface BrowserWindow {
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
export interface BrowserTabGroup {
  id: string;
  windowId: string;
  title: string;
  color: string;
  collapsed: boolean;
}
export interface BrowserBookmark {
  id: string;
  parentId?: string;
  index?: number;
  title: string;
  url?: string;
  children?: BrowserBookmark[];
}
export interface BrowserArtifact {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
}

export interface NetworkRequestSummary {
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
export interface NetworkBody {
  mimeType: string;
  size?: number;
  text?: string;
  truncated?: boolean;
  redacted?: boolean;
  unavailableReason?: "binary" | "not_finished" | "not_available" | "budget_exhausted";
}
export interface NetworkRequest extends NetworkRequestSummary {
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: NetworkBody;
  responseBody?: NetworkBody;
}
export interface NetworkRequestsOptions {
  cursor?: string;
  limit?: number;
  url?: string;
  method?: string;
  resourceType?: string;
}
export interface NetworkRequests {
  requests: NetworkRequestSummary[];
  truncated: boolean;
  nextCursor?: string;
}
export interface NetworkRouteMatcher {
  urlPattern: string;
  method?: string;
  resourceType?: string;
}
export type NetworkRouteAction =
  | { type: "abort"; reason?: "Failed" | "Aborted" | "TimedOut" | "AccessDenied" | "BlockedByClient" }
  | { type: "fulfill"; status: number; headers?: Record<string, string>; body?: string };
export interface TabNetworkAPI {
  /** Starts collection when first called; only requests observed by this Run are available. */
  requests(options?: NetworkRequestsOptions): Promise<NetworkRequests>;
  request(id: string, options?: { requestBody?: boolean; responseBody?: boolean; maxBytes?: number }): Promise<NetworkRequest>;
  route(matcher: NetworkRouteMatcher, action: NetworkRouteAction): Promise<{ id: string }>;
  unroute(id: string): Promise<{ removed: boolean }>;
  har: {
    start(options?: { maxEntries?: number; maxBytes?: number; maxDurationMs?: number }): Promise<{ id: string }>;
    stop(): Promise<BrowserArtifact>;
  };
}

export interface StorageReadOptions {
  origin?: string;
  cursor?: string;
  limit?: number;
  maxBytes?: number;
}
export interface StorageEntry {
  key: string;
  value: string | null;
  keyRedacted?: boolean;
  valueRedacted?: boolean;
  valueUnavailable?: "byte_budget";
}
export interface StorageItems<T> {
  origin: string;
  area: "local" | "session";
  items: T[];
  truncated: boolean;
  nextCursor?: string;
}
export interface StorageValue extends StorageEntry {
  origin: string;
  area: "local" | "session";
  found: boolean;
  truncated: boolean;
}
export interface StorageAreaAPI {
  keys(options?: StorageReadOptions): Promise<StorageItems<string>>;
  entries(options?: StorageReadOptions): Promise<StorageItems<StorageEntry>>;
  get(key: string, options?: Pick<StorageReadOptions, "origin" | "maxBytes">): Promise<StorageValue>;
}
export interface CookieMetadata {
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
export interface CookieMetadataItems {
  origin: string;
  items: CookieMetadata[];
  truncated: boolean;
  nextCursor?: string;
}
export interface BrowserCookiesAPI {
  /** Only metadata for cookies applicable to this authorized Tab's current main-document URL. */
  list(options: StorageReadOptions & { tabId: string }): Promise<CookieMetadataItems>;
}

export type DiagnosticLevel = "log" | "debug" | "info" | "warn" | "error";
export interface DiagnosticLocation {
  url: string;
  lineNumber: number;
  columnNumber: number;
}
export interface DiagnosticConsoleEntry {
  id: string;
  level: DiagnosticLevel;
  timestamp: number;
  argumentTypes: string[];
  text?: string;
  textRedacted: boolean;
  location?: DiagnosticLocation;
}
export interface DiagnosticErrorEntry {
  id: string;
  exceptionId: number;
  timestamp: number;
  text?: string;
  textRedacted: boolean;
  stack: DiagnosticLocation[];
  revoked?: boolean;
}
export interface DiagnosticReadOptions {
  cursor?: string;
  limit?: number;
  /** Opt in before collection; text omitted earlier cannot be recovered later. */
  includeText?: boolean;
}
export interface DiagnosticEntries<T> {
  entries: T[];
  nextCursor: string;
  truncated: boolean;
  hasMore: boolean;
}
export interface DiagnosticTraceOptions {
  maxDurationMs?: number;
  maxEvents?: number;
  maxBytes?: number;
}
export interface DiagnosticTrace {
  id: string;
  source: "target-cdp-events";
  startedAt: number;
  maxDurationMs: number;
  maxEvents: number;
  maxBytes: number;
}
export interface TabDiagnosticsAPI {
  console(options?: DiagnosticReadOptions & { levels?: DiagnosticLevel[] }): Promise<DiagnosticEntries<DiagnosticConsoleEntry>>;
  errors(options?: DiagnosticReadOptions): Promise<DiagnosticEntries<DiagnosticErrorEntry>>;
  trace: {
    /** Captures a bounded current-target CDP event trace, not a browser-global tracing session. */
    start(options?: DiagnosticTraceOptions): Promise<DiagnosticTrace>;
    stop(): Promise<BrowserArtifact>;
  };
}

export interface VisualCapture {
  id: string;
  target: BrowserTarget & { tabId: string; pageVersion: number };
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
}
export interface VisualDifference {
  changed: boolean;
  changedPixels: number;
  totalPixels: number;
  pixelChangeRatio: number;
  image?: Uint8Array;
  mimeType?: "image/png";
}
export interface VisualRecordingOptions {
  durationMs?: number;
  frameRate?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
}
export interface VisualRecording extends Required<VisualRecordingOptions> {
  id: string;
  target: BrowserTarget & { tabId: string; pageVersion: number };
  state: "recording";
}
export interface VisualRecordingResult {
  artifact: BrowserArtifact;
  mimeType: "video/mp4";
  bytes: number;
  durationMs: number;
  stopReason: "requested" | "duration" | "byte_budget";
  /** Native screen recording does not currently report encoder drops. */
  droppedFrames: number | null;
  state: "closed";
}
export interface TabVisualAPI {
  capture(options?: { maxEdgePx?: number }): Promise<VisualCapture>;
  diff(id: string, options?: { image?: boolean; threshold?: number }): Promise<VisualDifference>;
  recording: {
    start(options?: VisualRecordingOptions): Promise<VisualRecording>;
    stop(id: string): Promise<VisualRecordingResult>;
  };
}

export interface ResourceTiming {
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
export interface NavigationTiming extends ResourceTiming {
  type: "navigate" | "reload" | "back_forward" | "prerender" | "unknown";
  domInteractive?: number;
  domContentLoadedEventStart?: number;
  domContentLoadedEventEnd?: number;
  domComplete?: number;
  loadEventStart?: number;
  loadEventEnd?: number;
  redirectCount?: number;
}
export type ObservedWebVital =
  | { status: "provisional"; value: number; unit: "ms" | "score"; observedEntries: number }
  | { status: "unavailable"; reason: "entry_type_unsupported" | "not_observed" | "observation_unavailable" | "insufficient_buffered_history" };
export interface PerformanceTiming {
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
export interface PerformanceMetrics {
  target: BrowserTarget & { tabId: string; pageVersion: number };
  metrics: Array<{ name: string; value: number }>;
  truncated: boolean;
}
export interface TabPerformanceAPI {
  /** Reads current document timing and provisional buffered Web Vitals, not a finalized page-lifetime score. */
  timing(options?: { limit?: number; maxBytes?: number }): Promise<PerformanceTiming>;
  metrics(): Promise<PerformanceMetrics>;
}

export type AccessibilityAuditTag = "wcag2a" | "wcag2aa" | "wcag21a" | "wcag21aa" | "wcag22aa" | "wcag2aaa" | "best-practice";
export interface AccessibilityAuditOptions {
  framePath?: string[];
  runOnly?: AccessibilityAuditTag[];
  maxNodes?: number;
  maxBytes?: number;
  timeoutMs?: number;
}
export interface AccessibilityAuditNode {
  ref?: ElementRef;
  refUnavailable?: "node_unavailable" | "reference_budget_exhausted";
  framePath?: string[];
}
export interface AccessibilityAuditIssue {
  id: string;
  kind: "violations" | "incomplete";
  impact: "minor" | "moderate" | "serious" | "critical" | null;
  tags: string[];
  help: string;
  helpUrl?: string;
  nodeCount: number;
  nodes: AccessibilityAuditNode[];
}
export interface AccessibilityAudit {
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
export interface TabAuditAPI {
  /** Runs the packaged rules in the selected document; returns static guidance and real Refs, no page HTML or values. */
  accessibility(options?: AccessibilityAuditOptions): Promise<AccessibilityAudit>;
}
export interface BrowserDownload {
  /** Page download identity, not a Chrome DownloadItem ID. */
  id: string;
  /** Present only while the exact native record association is proven. */
  nativeRecordId?: number;
  target: BrowserTarget;
  url?: string;
  suggestedFilename: string;
  state: "in_progress" | "complete" | "cancelled" | "interrupted" | "unknown";
  bytesReceived: number;
  totalBytes?: number;
  error?: string;
}
export interface ManagementAuditEntry {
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
export interface ManagementCapability {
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
export type PageAssetKind =
  "other" | "script" | "font" | "image" | "stylesheet" | "video";
export interface PageAsset {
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
export interface PageAssetInventory {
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
export interface PageAssetBundle {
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
export interface PageAssetsCapability {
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
export type CdpTarget =
  | { sessionId: string; targetId?: never }
  | { sessionId?: never; targetId: string };
export interface CdpEvent {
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
export interface CdpEventsOptions {
  afterSequence?: number;
  limit?: number;
  methods?: string[];
  target?: CdpTarget;
  timeoutMs?: number;
}
export interface CdpCapability {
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
export interface WebMcpTool {
  documentRevision: string;
  registrationRevision: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** Present when the native protocol resolves a tool by frame and name, not an opaque registration ID. */
  invocationBinding?: "name";
}
export interface WebMcpTools {
  documentRevision: string;
  registrationRevision: string;
  tools: readonly WebMcpTool[];
  invokeTool(name: string, args: unknown): Promise<unknown>;
}
export interface WebMcpCapability {
  listTools(): Promise<WebMcpTool[]>;
  /** Name binding is opt-in; the browser may resolve a replacement between observation and dispatch. */
  invokeTool(name: string, args: unknown, options?: { binding: "name" }): Promise<unknown>;
  fetchTools(): Promise<WebMcpTools>;
}
export interface VisibilityCapability {
  get(): Promise<boolean>;
  set(visible: boolean): Promise<void>;
}
export interface ViewportCapability {
  set(options: {
    tabId?: string;
    width: number;
    height: number;
  }): Promise<ActionResult>;
  reset(tabId?: string): Promise<ActionResult>;
}

export interface Browser {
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
export interface Tabs {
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
export interface Tab {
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
export interface Frame {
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
export interface PlaywrightAPI {
  waitForDownload(options?: WaitForEventOptions): Promise<PlaywrightDownload>;
  waitForFileChooser(
    options?: WaitForEventOptions,
  ): Promise<PlaywrightFileChooser>;
}
export interface AXAPI {
  snapshot(options?: AXStateOptions): Promise<{
    target: BrowserTarget & { tabId: string; pageVersion: number };
    nodes: { index: number; role: string; name?: string }[];
    truncated: boolean;
  }>;
}
export interface DomCUAAPI {
  fill(nodeId: NodeId, text: string): Promise<ActionResult>;
}
export interface BrowserInfo {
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
export interface BrowserRemoteStatus {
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
export type BrowserRemoteConfiguration =
  | { enabled: true; publicUrl: string; endpoints?: never; port?: number; portCount?: number }
  | { enabled: true; publicUrl?: never; endpoints: string[]; port?: number; portCount?: number }
  | { enabled: false; publicUrl?: string; endpoints?: never; port?: number; portCount?: number }
  | { enabled: false; publicUrl?: never; endpoints?: string[]; port?: number; portCount?: number };
export interface BrowserRemoteCredentialRegistration {
  id: string;
  /** SHA-256 verifier of a separately generated Browser Access Token; never an Agent Token. */
  verifier: string;
  browserProfileId: string;
  label?: string;
  externalEnvironmentId?: string;
}
export interface BrowserRemoteCredential {
  id: string;
  browserProfileId: string;
  label?: string;
  externalEnvironmentId?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
}
export interface BrowserRemoteCredentialRevocation {
  id: string;
  revoked: boolean;
  /** Matching peers asked to close; this count is not proof that physical closure completed. */
  closingBrowsers: number;
  unconfirmedControls: boolean;
}
/** Safe metadata only: the installation Token and verifier are never returned. */
export interface BrowserRemoteInstallation {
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
export interface BrowserRemoteInstallationAPI {
  /** Invalidates old copies, refreshes the private installation directory, then requires the user to reload it. */
  reset(): Promise<BrowserRemoteInstallation>;
}
export interface BrowserRemoteCredentialsAPI {
  register(input: BrowserRemoteCredentialRegistration): Promise<BrowserRemoteCredential>;
  list(): Promise<(BrowserRemoteCredential | BrowserRemoteInstallation)[]>;
  revoke(id: string): Promise<BrowserRemoteCredentialRevocation>;
}
export interface BrowserRemoteAPI {
  status(): Promise<BrowserRemoteStatus>;
  configure(input: BrowserRemoteConfiguration): Promise<BrowserRemoteStatus>;
  credentials: BrowserRemoteCredentialsAPI;
  installation: BrowserRemoteInstallationAPI;
}
export type TextMatcherData =
  | { kind: "text"; value: string; exact?: boolean }
  | { kind: "regexp"; source: string; flags: string };
export type LocatorData =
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
export interface LocatorDescription {
  target: BrowserTarget & { tabId: string };
  framePath: readonly string[];
  query: LocatorData;
}
export interface BrowserWaiterInfo {
  id: string;
  target: BrowserTarget & { tabId: string };
  expiresAt: number;
}
export type BrowserWaiterEvent =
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
// browser.waiters is a registered data-method table; it never returns a controller.
export interface BrowserWaiterMethods {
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
export interface VisibleDomTree {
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

export interface BrowserClient {
  browsers: Browsers;
  remote: BrowserRemoteAPI;
}

export interface Browsers {
  get(id: string): Promise<Browser>;
  getDefault(): Promise<Browser>;
  getForUrl(url: string): Promise<Browser>;
  list(): Promise<BrowserInfo[]>;
}

export interface Browser {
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

export interface BrowserUser {
  claimTab(tab: string | BrowserUserTabInfo): Promise<Tab>;
  getTabContext(
    tab?: string | BrowserUserTabInfo,
  ): Promise<BrowserUserTabContext>;
  openTabs(): Promise<Array<BrowserUserTabInfo>>;
}

export interface Tabs {
  content(options: TabsContentOptions): Promise<Array<TabsContentResult>>;
  get(id: string): Promise<Tab>;
  list(): Promise<Array<TabInfo>>;
  new: (url?: string, options?: { active?: boolean; windowId?: string }) => Promise<Tab>;
  select(id: string): Promise<ActionResult>;
  selected(): Promise<undefined | Tab>;
}

export interface Tab {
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

export interface AXAPI {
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

export interface ContentAPI {
  export(): Promise<BrowserArtifact>;
  exportGsuite(
    type: "pdf" | "md" | "xlsx" | "csv" | "docx" | "pptx",
  ): Promise<BrowserArtifact>;
  exportYouTubeTranscript(): Promise<BrowserArtifact>;
}

export interface CUAAPI {
  click(options: ClickOptions): Promise<void>;
  doubleClick(options: DoubleClickOptions): Promise<void>;
  downloadMedia(options: CuaDownloadMediaOptions): Promise<BrowserArtifact>;
  drag(options: DragOptions): Promise<void>;
  keypress(options: KeypressOptions): Promise<void>;
  move(options: MoveOptions): Promise<void>;
  scroll(options: ScrollOptions): Promise<void>;
  type(options: TypeOptions): Promise<void>;
}

export interface DomCUAAPI {
  click(options: DomClickOptions): Promise<void>;
  doubleClick(options: DomClickOptions): Promise<void>;
  downloadMedia(options: DomDownloadMediaOptions): Promise<BrowserArtifact>;
  getVisibleTree(): Promise<VisibleDomTree>;
  keypress(options: DomKeypressOptions): Promise<void>;
  scroll(options: DomScrollOptions): Promise<void>;
  type(options: DomTypeOptions): Promise<void>;
}

export interface PlaywrightAPI {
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

export interface PlaywrightFrameLocator {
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

export interface PlaywrightLocator {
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

export interface PlaywrightDownload {
  readonly id: string;
  /** Actual page-reported name; it can contain the download correlation marker. */
  readonly suggestedFilename: string;
  path(options?: { timeoutMs?: number }): Promise<null | string>;
}

export interface PlaywrightFileChooser {
  isMultiple(): boolean;
  setFiles(
    files: FileChooserFiles,
    options?: { timeoutMs?: number },
  ): Promise<void>;
}

export interface TabClipboardAPI {
  read(): Promise<Array<TabClipboardItem>>;
  readText(): Promise<string>;
  write(items: Array<TabClipboardItem>): Promise<void>;
  writeText(text: string): Promise<void>;
}

export interface TabDevAPI {
  logs(options?: TabDevLogsOptions): Promise<Array<TabDevLogEntry>>;
}

export interface AlertDialog {
  type: "alert";
  message: string;
  dismiss(): Promise<void>;
}

export interface BeforeUnloadDialog {
  type: "beforeunload";
  message: string;
  dismiss(): Promise<void>;
}

export interface ConfirmDialog {
  type: "confirm";
  message: string;
  accept(): Promise<void>;
  dismiss(): Promise<void>;
}


export interface PromptDialog {
  type: "prompt";
  message: string;
  accept(text: string): Promise<void>;
  dismiss(): Promise<void>;
}

/** Managed discovery result. This fixes a connection; it is not a live controller. */
export interface TabDescriptor extends TabInfo {
  target: BrowserTarget & { tabId: string };
}
export interface DialogDescriptor {
  target: BrowserTarget & { tabId: string };
  dialogId: string;
  pageVersion: number;
  type: "alert" | "beforeunload" | "confirm" | "prompt";
  message: string;
}
export interface DownloadDescriptor {
  target: BrowserTarget & { tabId: string };
  downloadId: string;
  suggestedFilename: string;
}
export interface FileChooserDescriptor {
  target: BrowserTarget & { tabId: string };
  chooserId: string;
  pageVersion: number;
  multiple: boolean;
}
export interface FrameDescriptor {
  target: BrowserTarget & { tabId: string };
  framePath: readonly string[];
}
export interface WebMcpToolsDescriptor {
  documentRevision: string;
  registrationRevision: string;
  tools: readonly WebMcpTool[];
}
```
