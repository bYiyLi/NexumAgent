import abi from "./abi.generated.json" with { type: "json" };

export type Point = { x: number; y: number };
export type Rect = Point & { width: number; height: number };
export type Policy = 0 | 1 | 2;
export interface ExactWindow {
  version: number;
  size: number;
  window: { id: string | null; title: string | null; app_name: string | null; pid: number;
    bounds: Rect; has_bounds: boolean; is_focused: boolean };
  process_instance: string | null;
  accessible: boolean;
}
export interface Drag { from: Point; to: Point; duration_ms?: number; drop_delay_ms?: number }
export interface Action {
  kind: number;
  text?: string | null;
  scroll?: { direction?: number; amount?: number };
  key?: { key?: string | null; modifiers?: readonly number[]; modifier_count?: number };
  drag?: Drag;
}
export interface FindQuery {
  control?: { version?: number; selection?: { kind?: number; nth?: number }; timeout_ms?: number };
  filter?: { identity?: { role?: string | null; name?: string | null; description?: string | null;
    native_id?: string | null; value?: string | null }; has_text?: string | null;
    states?: { items?: readonly { token: string; expected: number }[]; count?: number };
    has?: FindQuery | null; has_not?: FindQuery | null; exact?: boolean };
}
export interface WaitArgs {
  mode?: { pause?: { value?: number; present?: boolean }; element?: string | null; window?: string | null;
    text?: string | null; surfaces?: { menu?: boolean; menu_closed?: boolean; notification?: boolean } };
  predicate?: { predicate?: string | null; value?: string | null; action?: string | null;
    count?: { value?: number; present?: boolean } };
  scope?: { timeout_ms?: number; app?: string | null };
}
export type HandleReference = { readonly nativeHandle: string };
export interface NativeImage { data: Uint8Array; width: number; height: number; format: number; scaleFactor: number }
export interface NativeArgs {
  snapshot: { app?: string | null; surface?: number; maxDepth?: number; interactiveOnly?: boolean; compact?: boolean };
  executeByRef: { ref: string; action: Action; policy?: Policy };
  executeByRefTimeout: { ref: string; action: Action; policy?: Policy; timeoutMs: number };
  executeAction: { handle: HandleReference; action: Action };
  executeActionWithPolicy: { handle: HandleReference; action: Action; policy: Policy };
  checkPermissions: Record<string, never>;
  closeApp: { id: string; force?: boolean };
  launchAppExact: { id: string; timeoutMs?: number };
  listApps: Record<string, never>;
  status: Record<string, never>;
  traceExport: { limit?: number; outPath: string };
  traceShow: { limit?: number; eventPrefix?: string | null };
  version: Record<string, never>;
  wait: { args: WaitArgs };
  listDisplays: Record<string, never>;
  getClipboard: Record<string, never>;
  setClipboard: { text: string };
  clearClipboard: Record<string, never>;
  drag: { headed: true; params: Drag };
  mouseEvent: { headed: true; event: { kind: number; point: Point; button?: number; click_count?: number } };
  mouseEventWithModifiers: NativeArgs["mouseEvent"] & { modifiers: readonly number[] };
  mouseWheel: { headed: true; point: Point; deltaX: number; deltaY: number; modifierMask?: number };
  notificationAction: { request: { index: number; policy?: Policy; action_name?: string | null;
    identity?: { app?: string | null; title?: string | null } } };
  dismissNotification: { index: number; appFilter?: string | null; expectedApp?: string | null; expectedTitle?: string | null };
  dismissAllNotifications: { appFilter?: string | null };
  listNotifications: { filter?: { app?: string | null; text?: string | null; limit?: number; has_limit?: boolean } };
  findExact: { window: ExactWindow; query: FindQuery };
  get: { handle: HandleReference; property: string };
  isExact: { window: ExactWindow; query: FindQuery; property: string };
  freeHandle: { handle: HandleReference };
  screenshot: { target?: { kind?: number; screen_index?: number } };
  screenshotWindowExact: { window: ExactWindow };
  listSurfacesExact: { pid: number };
  getTreeExact: { window: ExactWindow; options?: { max_depth?: number; include_bounds?: boolean;
    interactive_only?: boolean; compact?: boolean; surface?: number } };
  focusWindowExact: { window: ExactWindow };
  listWindowsExact: { appFilter?: string | null; focusedOnly?: boolean };
  windowOpExact: { window: ExactWindow; operation: { kind: number; width?: number; height?: number; x?: number; y?: number } };
}
export type NativeMethod = keyof NativeArgs;
export type NativeRequest = { [K in NativeMethod]: { method: K; args: NativeArgs[K] } }[NativeMethod];
export interface NativeResults {
  snapshot: unknown; executeByRef: unknown; executeByRefTimeout: unknown;
  executeAction: Record<string, unknown>; executeActionWithPolicy: Record<string, unknown>;
  checkPermissions: void; closeApp: void; launchAppExact: ExactWindow; listApps: Record<string, unknown>[];
  status: unknown; traceExport: unknown; traceShow: unknown; version: unknown; wait: unknown;
  listDisplays: Record<string, unknown>[]; getClipboard: string; setClipboard: void; clearClipboard: void;
  drag: void; mouseEvent: void; mouseEventWithModifiers: void; mouseWheel: void;
  notificationAction: Record<string, unknown>; dismissNotification: void;
  dismissAllNotifications: { dismissed: Record<string, unknown>[]; failed: Record<string, unknown>[] };
  listNotifications: Record<string, unknown>[]; findExact: HandleReference; get: string; isExact: boolean;
  freeHandle: void; screenshot: NativeImage; screenshotWindowExact: NativeImage;
  listSurfacesExact: Record<string, unknown>[]; getTreeExact: Record<string, unknown>[];
  focusWindowExact: void; listWindowsExact: ExactWindow[]; windowOpExact: void;
}

const text = { type: "string", maxLength: 131072 };
const nullableText = { anyOf: [text, { type: "null" }] };
const integer = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const uint32 = { ...integer, maximum: 4294967295 };
const signed = { type: "integer", minimum: -2147483648, maximum: 2147483647 };
const number = { type: "number" };
const boolean = { type: "boolean" };
const policy = { enum: [0, 1, 2] };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", additionalProperties: false, properties, required,
});
export const requiredNativeFields: Readonly<Record<string, readonly string[]>> = {
  AdAction: ["kind"], AdWindowOp: ["kind"], AdMouseEvent: ["kind", "point"],
  AdDragParams: ["from", "to"], AdPoint: ["x", "y"],
};
function struct(name: string, depth = 0): unknown {
  if (depth > 6) return { type: "null" };
  const fields = abi.structs[name as keyof typeof abi.structs];
  const properties = Object.fromEntries(fields.map(field => {
    const base = field.type.replace(/\bconst\b|\*/g, "").replace(/\s+/g, " ").trim();
    const pointers = (field.type.match(/\*/g) ?? []).length;
    let schema: unknown;
    if (base === "char") schema = pointers > 1 ? { type: "array", maxItems: 1024, items: nullableText } : nullableText;
    else if (Object.hasOwn(abi.structs, base)) {
      const value = struct(base, depth + 1);
      schema = pointers ? field.name === "items"
        ? { type: "array", maxItems: 1024, items: value }
        : { anyOf: [value, { type: "null" }] } : value;
    } else if (base === "bool") schema = boolean;
    else if (base === "double") schema = number;
    else schema = base === "uint8_t" ? { ...integer, maximum: 255 }
      : base === "uint32_t" ? uint32 : /^u|size_t/.test(base) ? integer : signed;
    if (pointers && base !== "char" && !Object.hasOwn(abi.structs, base)) schema = { type: "array", maxItems: 1024, items: schema };
    return [field.name, schema];
  }));
  const schema = object(properties, [...requiredNativeFields[name] ?? []]);
  return name === "AdAction" ? { ...schema, allOf: [{
    if: { properties: { kind: { const: 20 } }, required: ["kind"] }, then: { properties: { drag: properties.drag }, required: ["drag"] },
  }] } : schema;
}
const window = struct("AdExactWindowInfo");
const handle = object({ nativeHandle: { type: "string", pattern: "^[a-f0-9-]{36}$" } }, ["nativeHandle"]);
const action = struct("AdAction");
const point = struct("AdPoint");
export const nativeArgumentSchemas: Record<NativeMethod, unknown> = {
  snapshot: object({ app: nullableText, surface: signed, maxDepth: { ...integer, maximum: 255 }, interactiveOnly: boolean, compact: boolean }),
  executeByRef: object({ ref: text, action, policy }, ["ref", "action"]),
  executeByRefTimeout: object({ ref: text, action, policy, timeoutMs: integer }, ["ref", "action", "timeoutMs"]),
  executeAction: object({ handle, action }, ["handle", "action"]),
  executeActionWithPolicy: object({ handle, action, policy }, ["handle", "action", "policy"]),
  checkPermissions: object({}), closeApp: object({ id: text, force: boolean }, ["id"]),
  launchAppExact: object({ id: text, timeoutMs: integer }, ["id"]), listApps: object({}), status: object({}),
  traceExport: object({ limit: signed, outPath: text }, ["outPath"]),
  traceShow: object({ limit: signed, eventPrefix: nullableText }), version: object({}),
  wait: object({ args: struct("AdWaitArgs") }, ["args"]), listDisplays: object({}), getClipboard: object({}),
  setClipboard: object({ text }, ["text"]), clearClipboard: object({}), drag: object({ headed: { const: true }, params: struct("AdDragParams") }, ["headed", "params"]),
  mouseEvent: object({ headed: { const: true }, event: struct("AdMouseEvent") }, ["headed", "event"]),
  mouseEventWithModifiers: object({ headed: { const: true }, event: struct("AdMouseEvent"), modifiers: { type: "array", maxItems: 4, items: { enum: [0, 1, 2, 3] } } }, ["headed", "event", "modifiers"]),
  mouseWheel: object({ headed: { const: true }, point, deltaX: number, deltaY: number, modifierMask: uint32 }, ["headed", "point", "deltaX", "deltaY"]),
  notificationAction: object({ request: struct("AdNotificationActionRequest") }, ["request"]),
  dismissNotification: object({ index: uint32, appFilter: nullableText, expectedApp: nullableText, expectedTitle: nullableText }, ["index"]),
  dismissAllNotifications: object({ appFilter: nullableText }), listNotifications: object({ filter: struct("AdNotificationFilter") }),
  findExact: object({ window, query: struct("AdFindQuery") }, ["window", "query"]),
  get: object({ handle, property: text }, ["handle", "property"]),
  isExact: object({ window, query: struct("AdFindQuery"), property: text }, ["window", "query", "property"]),
  freeHandle: object({ handle }, ["handle"]), screenshot: object({ target: struct("AdScreenshotTarget") }),
  screenshotWindowExact: object({ window }, ["window"]), listSurfacesExact: object({ pid: uint32 }, ["pid"]),
  getTreeExact: object({ window, options: struct("AdTreeOptions") }, ["window"]),
  focusWindowExact: object({ window }, ["window"]), listWindowsExact: object({ appFilter: nullableText, focusedOnly: boolean }),
  windowOpExact: object({ window, operation: struct("AdWindowOp") }, ["window", "operation"]),
};
export const nativeInputSchema = {
  oneOf: Object.entries(nativeArgumentSchemas).map(([method, args]) => object({
    command: { const: "native" }, native: object({ method: { const: method }, args }, ["method", "args"]),
  }, ["command", "native"])),
};
