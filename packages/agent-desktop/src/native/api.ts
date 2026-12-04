import { randomUUID } from "node:crypto";
import abi from "./abi.generated.json" with { type: "json" };
import { copyBytes, koffi, lastError, type Functions } from "./bindings.js";
import { requiredNativeFields, type NativeRequest, type NativeImage } from "./types.js";

type Fields = Record<string, any>;
type StoredHandle = { handle: Fields; adapter: unknown; runId: string; sessionId: string | null };
const maxItems = 100_000;

export class NativeInputError extends Error {}

export class NativeCallError extends Error {
  constructor(readonly diagnostic: ReturnType<typeof lastError>) {
    super(diagnostic.message ?? "Native desktop operation failed");
  }
}

/** All methods execute synchronously on the Worker that owns these handles. */
export class NativeAPI {
  readonly #handles = new Map<string, StoredHandle>();
  constructor(private readonly ffi: Functions) {}

  execute(request: NativeRequest, adapter: unknown, runId: string, sessionId: string | null, remainingMs: number): unknown {
    if (Buffer.byteLength(JSON.stringify(request)) > 1024 * 1024) throw new NativeInputError("Native request exceeds 1 MiB");
    validateInput(request.args);
    const a = request.args as Fields;
    if (["drag", "mouseEvent", "mouseEventWithModifiers", "mouseWheel"].includes(request.method) && a.headed !== true) {
      throw new NativeInputError("Physical Native pointer input requires explicit headed: true");
    }
    const f = this.ffi;
    const input = (name: string, value: unknown) => {
      validateStructure(name, value);
      const encoded = encodeStruct(name, value);
      const drag = name === "AdDragParams" ? encoded : name === "AdAction" && encoded.kind === 20 ? encoded.drag : undefined;
      if (drag && (drag.duration_ms + drag.drop_delay_ms > remainingMs)) throw new NativeInputError("Native drag duration exceeds this call deadline");
      return encoded;
    };
    const string = (symbol: keyof Functions, params: unknown[], json = true) => this.#string(symbol, params, json);
    const check = (code: number) => this.#check(code);
    const action = (symbol: keyof Functions, params: unknown[]) => this.#action(symbol, params);
    switch (request.method) {
      case "snapshot": return string("ad_snapshot", [adapter, a.app ?? null, a.surface ?? 0, a.maxDepth ?? 10, a.interactiveOnly ?? false, a.compact ?? false]);
      case "executeByRef": return string("ad_execute_by_ref", [adapter, a.ref, input("AdAction", a.action), a.policy ?? 0]);
      case "executeByRefTimeout": return string("ad_execute_by_ref_timeout", [adapter, a.ref, input("AdAction", a.action), a.policy ?? 0, Math.min(a.timeoutMs, remainingMs)]);
      case "executeAction": return action("ad_execute_action", [adapter, this.#handle(a.handle, adapter, runId, sessionId), input("AdAction", a.action)]);
      case "executeActionWithPolicy": return action("ad_execute_action_with_policy", [adapter, this.#handle(a.handle, adapter, runId, sessionId), input("AdAction", a.action), a.policy]);
      case "checkPermissions": check(f.ad_check_permissions(adapter)); return null;
      case "closeApp": check(f.ad_close_app(adapter, a.id, a.force ?? false)); return null;
      case "launchAppExact": {
        const out: Fields = {};
        try {
          check(f.ad_launch_app_exact(adapter, a.id, Math.min(a.timeoutMs ?? 10_000, remainingMs), out));
          return copyStruct("AdExactWindowInfo", out);
        } finally { f.ad_release_exact_window_fields(out); }
      }
      case "listApps": return this.#list("ad_list_apps", [adapter], "ad_app_list_count", "ad_app_list_get", "ad_app_list_free", "AdAppInfo");
      case "status": return string("ad_status", [adapter]);
      case "traceExport": return string("ad_trace_export", [adapter, a.limit ?? -1, a.outPath]);
      case "traceShow": return string("ad_trace_show", [adapter, a.limit ?? -1, a.eventPrefix ?? null]);
      case "version": return string("ad_version", []);
      case "wait": {
        const args = input("AdWaitArgs", a.args);
        args.scope.timeout_ms = Math.min(a.args?.scope?.timeout_ms ?? remainingMs, remainingMs);
        if (args.mode.pause.present) args.mode.pause.value = Math.min(args.mode.pause.value, remainingMs);
        return string("ad_wait", [adapter, args]);
      }
      case "listDisplays": return this.#list("ad_list_displays", [adapter], "ad_display_list_count", "ad_display_list_get", "ad_display_list_free", "AdDisplayInfo");
      case "getClipboard": return string("ad_get_clipboard", [adapter], false);
      case "setClipboard": check(f.ad_set_clipboard(adapter, a.text)); return null;
      case "clearClipboard": check(f.ad_clear_clipboard(adapter)); return null;
      case "drag": check(f.ad_drag(adapter, input("AdDragParams", a.params))); return null;
      case "mouseEvent": check(f.ad_mouse_event(adapter, input("AdMouseEvent", a.event))); return null;
      case "mouseEventWithModifiers": check(f.ad_mouse_event_with_modifiers(adapter, input("AdMouseEvent", a.event), a.modifiers, a.modifiers.length)); return null;
      case "mouseWheel": check(f.ad_mouse_wheel(adapter, input("AdPoint", a.point), a.deltaX, a.deltaY, a.modifierMask ?? 0)); return null;
      case "notificationAction": return action("ad_notification_action", [adapter, input("AdNotificationActionRequest", a.request)]);
      case "dismissNotification": check(f.ad_dismiss_notification(adapter, a.index, a.appFilter ?? null, a.expectedApp ?? null, a.expectedTitle ?? null)); return null;
      case "dismissAllNotifications": {
        const dismissed = [null], failed = [null];
        try {
          check(f.ad_dismiss_all_notifications(adapter, a.appFilter ?? null, dismissed, failed));
          return { dismissed: this.#copyList(dismissed[0], "ad_notification_list_count", "ad_notification_list_get", "AdNotificationInfo"),
            failed: this.#copyList(failed[0], "ad_notification_list_count", "ad_notification_list_get", "AdNotificationInfo") };
        } finally { f.ad_dismiss_all_notifications_free(dismissed[0], failed[0]); }
      }
      case "listNotifications": return this.#list("ad_list_notifications", [adapter, input("AdNotificationFilter", a.filter)], "ad_notification_list_count", "ad_notification_list_get", "ad_notification_list_free", "AdNotificationInfo");
      case "findExact": {
        const out: Fields = {};
        const query = input("AdFindQuery", a.query);
        query.control.timeout_ms = Math.min(query.control.timeout_ms, remainingMs);
        check(f.ad_find_exact(adapter, input("AdExactWindowInfo", a.window), query, out));
        const token = randomUUID();
        this.#handles.set(token, { handle: out, adapter, runId, sessionId });
        return { nativeHandle: token };
      }
      case "get": return string("ad_get", [adapter, this.#handle(a.handle, adapter, runId, sessionId), a.property], false);
      case "isExact": {
        const out = [false];
        const query = input("AdFindQuery", a.query);
        query.control.timeout_ms = Math.min(query.control.timeout_ms, remainingMs);
        check(f.ad_is_exact(adapter, input("AdExactWindowInfo", a.window), query, a.property, out));
        return out[0];
      }
      case "freeHandle": {
        const handle = this.#handle(a.handle, adapter, runId, sessionId);
        check(f.ad_free_handle(adapter, handle));
        this.#handles.delete(a.handle.nativeHandle);
        return null;
      }
      case "screenshot": return this.#image("ad_screenshot", [adapter, input("AdScreenshotTarget", a.target)]);
      case "screenshotWindowExact": return this.#image("ad_screenshot_window_exact", [adapter, input("AdExactWindowInfo", a.window)]);
      case "listSurfacesExact": return this.#list("ad_list_surfaces_exact", [adapter, a.pid], "ad_exact_surface_list_count", "ad_exact_surface_list_get", "ad_exact_surface_list_free", "AdExactSurfaceInfo");
      case "getTreeExact": {
        const out: Fields = {};
        try {
          check(f.ad_get_tree_exact(adapter, input("AdExactWindowInfo", a.window), input("AdTreeOptions", a.options), out));
          return decodeArray(out.nodes, "AdNode", out.count).map(item => copyStruct("AdNode", item));
        } finally { f.ad_free_tree(out); }
      }
      case "focusWindowExact": check(f.ad_focus_window_exact(adapter, input("AdExactWindowInfo", a.window))); return null;
      case "listWindowsExact": return this.#list("ad_list_windows_exact", [adapter, a.appFilter ?? null, a.focusedOnly ?? false], "ad_exact_window_list_count", "ad_exact_window_list_get", "ad_exact_window_list_free", "AdExactWindowInfo");
      case "windowOpExact": check(f.ad_window_op_exact(adapter, input("AdExactWindowInfo", a.window), input("AdWindowOp", a.operation))); return null;
    }
  }

  releaseRun(runId: string): void {
    this.#release((entry) => entry.runId === runId);
  }
  releaseAdapter(adapter: unknown): void {
    this.#release((entry) => entry.adapter === adapter);
  }
  close(): void { this.#release(() => true); }

  #release(select: (entry: StoredHandle) => boolean) {
    const failures: Error[] = [];
    for (const [token, entry] of this.#handles) {
      if (!select(entry)) continue;
      const code = this.ffi.ad_free_handle(entry.adapter, entry.handle);
      if (code !== 0) failures.push(new NativeCallError(lastError(this.ffi)));
      else this.#handles.delete(token);
    }
    if (failures.length) throw new AggregateError(failures, "Native handle cleanup was not confirmed");
  }
  #handle(reference: Fields, adapter: unknown, runId: string, sessionId: string | null) {
    const entry = this.#handles.get(reference?.nativeHandle);
    if (!entry || entry.adapter !== adapter || entry.runId !== runId || entry.sessionId !== sessionId) {
      throw new NativeInputError("Native handle is unavailable in this Run and Session");
    }
    return entry.handle;
  }
  #check(code: number) { if (code !== 0) throw new NativeCallError(lastError(this.ffi)); }
  #string(symbol: keyof Functions, params: unknown[], json: boolean) {
    const out = [null];
    try {
      this.#check(this.ffi[symbol](...params, out));
      const text = out[0] ? koffi.decode.string(out[0]) : null;
      return json && text !== null ? JSON.parse(text) : text;
    } finally { if (out[0]) this.ffi.ad_free_string(out[0]); }
  }
  #action(symbol: keyof Functions, params: unknown[]) {
    const out: Fields = {};
    try {
      this.#check(this.ffi[symbol](...params, out));
      return copyStruct("AdActionResult", out);
    } finally { this.ffi.ad_free_action_result(out); }
  }
  #list(symbol: keyof Functions, params: unknown[], count: keyof Functions, get: keyof Functions, free: keyof Functions, type: string) {
    const out = [null];
    try {
      this.#check(this.ffi[symbol](...params, out));
      return this.#copyList(out[0], count, get, type);
    } finally { if (out[0]) this.ffi[free](out[0]); }
  }
  #copyList(list: unknown, count: keyof Functions, get: keyof Functions, type: string) {
    if (!list) return [];
    const length = checkedCount(this.ffi[count](list));
    return Array.from({ length }, (_, index) => {
      const pointer = this.ffi[get](list, index);
      if (!pointer) throw new Error("Native list returned an invalid entry");
      return copyStruct(type, koffi.decode(pointer, type));
    });
  }
  #image(symbol: keyof Functions, params: unknown[]): NativeImage {
    const out = [null];
    try {
      this.#check(this.ffi[symbol](...params, out));
      if (!out[0]) throw new Error("Native screenshot returned no image");
      return { data: copyBytes(this.ffi.ad_image_buffer_data(out[0]), this.ffi.ad_image_buffer_size(out[0])),
        width: this.ffi.ad_image_buffer_width(out[0]), height: this.ffi.ad_image_buffer_height(out[0]),
        format: this.ffi.ad_image_buffer_format(out[0]), scaleFactor: this.ffi.ad_image_buffer_scale_factor(out[0]) };
    } finally { if (out[0]) this.ffi.ad_image_buffer_free(out[0]); }
  }
}

function checkedCount(value: number | bigint): number {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0 || count > maxItems) throw new Error("Native array exceeds the item limit");
  return count;
}
function decodeArray(pointer: unknown, type: string, count: number | bigint): Fields[] {
  const length = checkedCount(count);
  if (!length) return [];
  if (!pointer) throw new Error("Native array has a null pointer");
  return koffi.decode(pointer, type, length);
}
function copyStruct(name: string, value: Fields): Fields {
  const fields = abi.structs[name as keyof typeof abi.structs];
  return Object.fromEntries(fields.map(field => {
    const raw = value[field.name];
    const base = field.type.replace(/\bconst\b|\*/g, "").replace(/\s+/g, " ").trim();
    const pointers = (field.type.match(/\*/g) ?? []).length;
    let copied: unknown = raw;
    if (pointers && base === "char") {
      if (pointers === 1) copied = raw ? koffi.decode.string(raw) : null;
      else {
        const count = value[field.name === "states" ? "state_count" : field.name === "actions" ? "action_count" : "count"] ?? 0;
        const items = decodeArray(raw, "void *", count);
        copied = items.map(item => item ? koffi.decode.string(item) : null);
      }
    } else if (Object.hasOwn(abi.structs, base)) {
      if (!pointers) copied = copyStruct(base, raw);
      else if (field.name === "post_state") copied = raw ? copyStruct(base, koffi.decode(raw, base)) : null;
      else {
        const count = value[field.name === "steps" ? "step_count" : "count"] ?? 0;
        copied = decodeArray(raw, base, count).map(item => copyStruct(base, item));
      }
    } else if (typeof raw === "bigint") copied = raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : raw.toString();
    return [field.name, copied];
  }));
}
function validateStructure(name: string, supplied: unknown, depth = 0): void {
  if (depth > 6) throw new NativeInputError("Native structure nesting exceeds the limit");
  const value = supplied as Fields | undefined;
  const required = requiredNativeFields[name] ?? [];
  if (required.some(field => value?.[field] === undefined || value[field] === null)) {
    throw new NativeInputError(name + " requires " + required.join(", "));
  }
  if (!value) return;
  if (typeof value !== "object" || Array.isArray(value)) throw new NativeInputError("Native structure requires an object");
  if (name === "AdAction" && value.kind === 20) validateStructure("AdDragParams", value.drag, depth + 1);
  for (const field of abi.structs[name as keyof typeof abi.structs]) {
    const child = value[field.name];
    if (child === undefined || child === null) continue;
    const base = field.type.replace(/\bconst\b|\*/g, "").replace(/\s+/g, " ").trim();
    if (!Object.hasOwn(abi.structs, base)) continue;
    if (Array.isArray(child)) for (const item of child) validateStructure(base, item, depth + 1);
    else validateStructure(base, child, depth + 1);
  }
}
function encodeStruct(name: string, supplied: unknown, depth = 0): Fields {
  if (depth > 6) throw new NativeInputError("Native structure nesting exceeds the limit");
  const value = (supplied ?? {}) as Fields;
  const fields = abi.structs[name as keyof typeof abi.structs];
  const result: Fields = {};
  for (const field of fields) {
    const base = field.type.replace(/\bconst\b|\*/g, "").replace(/\s+/g, " ").trim();
    const pointers = (field.type.match(/\*/g) ?? []).length;
    const raw = value[field.name];
    if (base === "char") result[field.name] = raw === undefined || raw === null ? null : Buffer.from(raw + "\0");
    else if (Object.hasOwn(abi.structs, base)) {
      if (pointers) {
        if (raw === undefined || raw === null) result[field.name] = null;
        else if (Array.isArray(raw) && field.name === "items") result[field.name] = raw.map(item => encodeStruct(base, item, depth + 1));
        else if (Array.isArray(raw)) throw new NativeInputError("Native structure pointer requires one object");
        else result[field.name] = koffi.as(encodeStruct(base, raw, depth + 1), base + " *");
      } else result[field.name] = encodeStruct(base, raw, depth + 1);
    } else result[field.name] = raw ?? (pointers ? null : base === "bool" ? false : 0);
  }
  if (name === "AdFindControl") result.version = value.version ?? 1;
  if (name === "AdExactWindowInfo") { result.version = value.version ?? 2; result.size = value.size ?? abi.sizes.AdExactWindowInfo; }
  for (const [items, count] of [["modifiers", "modifier_count"], ["items", "count"]]) {
    if (Object.hasOwn(result, items!) && Object.hasOwn(result, count!)) {
      const length = Array.isArray(value[items!]) ? value[items!].length : 0;
      if (length > 1024 || value[count!] !== undefined && value[count!] !== length) throw new NativeInputError("Native array count differs from its contents");
      result[count!] = length;
    }
  }
  if (name === "AdNotificationFilter" && value.limit !== undefined) result.has_limit = value.has_limit ?? true;
  return result;
}

function validateInput(value: unknown, depth = 0): void {
  if (depth > 16) throw new NativeInputError("Native input nesting exceeds the limit");
  if (typeof value === "string" && (value.includes("\0") || Buffer.byteLength(value) > 131072)) throw new NativeInputError("Native input contains an invalid string");
  if (typeof value === "number" && !Number.isFinite(value)) throw new NativeInputError("Native input contains a non-finite number");
  if (Array.isArray(value) && value.length > 1024) throw new NativeInputError("Native input array exceeds the item limit");
  if (value && typeof value === "object") for (const child of Object.values(value)) validateInput(child, depth + 1);
}

/** One row per production operation, including accessors owned by a composite call. */
export const nativeSymbolCoverage = [
  ["ad_snapshot", "commands.snapshot", "public"],
  ["ad_execute_by_ref", "commands.executeByRef", "public"],
  ["ad_execute_action", "actions.executeAction", "public"],
  ["ad_execute_action_with_policy", "actions.executeActionWithPolicy", "public"],
  ["ad_check_permissions", "adapter.checkPermissions", "public"],
  ["ad_close_app", "apps.close", "public"],
  ["ad_launch_app_exact", "apps.launch", "public"],
  ["ad_list_apps", "apps.list", "public"],
  ["ad_execute_by_ref_timeout", "commands.executeByRefTimeout", "public"],
  ["ad_status", "commands.status", "public"],
  ["ad_trace_export", "trace.export", "public"],
  ["ad_trace_show", "trace.show", "public"],
  ["ad_version", "commands.version", "public"],
  ["ad_wait", "commands.wait", "public"],
  ["ad_list_displays", "displays.list", "public"],
  ["ad_get_clipboard", "clipboard.get", "public"],
  ["ad_set_clipboard", "clipboard.set", "public"],
  ["ad_clear_clipboard", "clipboard.clear", "public"],
  ["ad_drag", "pointer.drag", "public"],
  ["ad_mouse_event", "pointer.mouseEvent", "public"],
  ["ad_mouse_event_with_modifiers", "pointer.mouseEventWithModifiers", "public"],
  ["ad_mouse_wheel", "pointer.wheel", "public"],
  ["ad_notification_action", "notifications.action", "public"],
  ["ad_dismiss_notification", "notifications.dismiss", "public"],
  ["ad_dismiss_all_notifications", "notifications.dismissAll", "public"],
  ["ad_list_notifications", "notifications.list", "public"],
  ["ad_find_exact", "observation.findExact", "public"],
  ["ad_is_exact", "observation.isExact", "public"],
  ["ad_image_buffer_data", "screenshots.capture/window", "copied-image"],
  ["ad_image_buffer_width", "screenshots.capture/window", "copied-image"],
  ["ad_image_buffer_height", "screenshots.capture/window", "copied-image"],
  ["ad_image_buffer_format", "screenshots.capture/window", "copied-image"],
  ["ad_image_buffer_scale_factor", "screenshots.capture/window", "copied-image"],
  ["ad_screenshot", "screenshots.capture", "public"],
  ["ad_screenshot_window_exact", "screenshots.window", "public"],
  ["ad_list_surfaces_exact", "surfaces.list", "public"],
  ["ad_get_tree_exact", "observation.getTreeExact", "public"],
  ["ad_focus_window_exact", "windows.focus", "public"],
  ["ad_release_exact_window_fields", "apps.launch", "automatic-free"],
  ["ad_list_windows_exact", "windows.list", "public"],
  ["ad_window_op_exact", "windows.operation", "public"],
].map(([symbol, method, scope]) => ({ symbol, method, scope }));
