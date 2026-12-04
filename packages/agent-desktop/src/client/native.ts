import type { CommandResult } from "../native/protocol.js";
import type { NativeArgs, NativeMethod, NativeRequest, NativeResults, HandleReference, NativeImage } from "../native/types.js";
export type { Action, Drag, ExactWindow, FindQuery, NativeImage, Point, Policy, Rect, WaitArgs } from "../native/types.js";

declare const handleBrand: unique symbol;
export interface NativeHandle { readonly [handleBrand]: true }
export type NativeImageResult = Omit<NativeImage, "data"> & { data?: Uint8Array; content?: readonly unknown[] };
type SDKResults = Omit<NativeResults, "screenshot" | "screenshotWindowExact"> & { screenshot: NativeImageResult; screenshotWindowExact: NativeImageResult };

export class DesktopNativeError extends Error {
  constructor(readonly error: Record<string, unknown>) {
    super(typeof error.message === "string" ? error.message : "Native desktop call failed");
    this.name = "DesktopNativeError";
  }
}

export function createNativeSDK(command: (input: { command: "native"; native: NativeRequest }) => Promise<unknown>) {
  const handles = new WeakMap<NativeHandle, HandleReference>();
  const call = async <K extends NativeMethod>(method: K, args: NativeArgs[K]): Promise<SDKResults[K]> => {
    const response = await command({ command: "native", native: { method, args } as NativeRequest });
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      throw new Error("Native call returned an invalid envelope");
    }
    const returned = response as { kind?: unknown; value?: unknown };
    const body = returned.kind === "result" ? returned.value : response;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Native call returned an invalid envelope");
    }
    const wrapped = body as { structuredContent?: CommandResult; content?: readonly unknown[] };
    const hasOutput = returned.kind === "result" || Object.hasOwn(body, "structuredContent");
    if (hasOutput && (!Array.isArray(wrapped.content) || !Object.hasOwn(body, "structuredContent"))) {
      throw new Error("Native call returned an invalid envelope");
    }
    const result = (hasOutput ? wrapped.structuredContent : body) as CommandResult | undefined;
    if (!result || result.kind !== "envelope" || !result.envelope || typeof result.envelope.ok !== "boolean") {
      throw new Error("Native call returned an invalid envelope");
    }
    if (!result.envelope.ok) throw new DesktopNativeError(result.envelope.error ?? {});
    const value = result.envelope.data?.value;
    if ((method === "screenshot" || method === "screenshotWindowExact" || method === "traceExport") && wrapped.content && value && typeof value === "object") {
      return { ...value, content: wrapped.content } as SDKResults[K];
    }
    return value as SDKResults[K];
  };
  const invoke = <K extends NativeMethod>(method: K) => (args: NativeArgs[K]) => call(method, args);
  const empty = <K extends NativeMethod>(method: K) => () => call(method, {} as NativeArgs[K]);
  const reference = (handle: NativeHandle) => {
    const value = handles.get(handle);
    if (!value) throw new Error("Native handle is closed or belongs to another SDK instance");
    return value;
  };
  const find = async (args: NativeArgs["findExact"]): Promise<NativeHandle> => {
    const value = await call("findExact", args);
    const handle = Object.freeze({}) as NativeHandle;
    handles.set(handle, value);
    return handle;
  };
  return {
    commands: {
      snapshot: invoke("snapshot"), executeByRef: invoke("executeByRef"), executeByRefTimeout: invoke("executeByRefTimeout"),
      status: empty("status"), version: empty("version"), wait: invoke("wait"),
    },
    actions: {
      executeAction: (args: Omit<NativeArgs["executeAction"], "handle"> & { handle: NativeHandle }) =>
        call("executeAction", { ...args, handle: reference(args.handle) }),
      executeActionWithPolicy: (args: Omit<NativeArgs["executeActionWithPolicy"], "handle"> & { handle: NativeHandle }) =>
        call("executeActionWithPolicy", { ...args, handle: reference(args.handle) }),
      findExact: find,
      async freeHandle(handle: NativeHandle) {
        await call("freeHandle", { handle: reference(handle) });
        handles.delete(handle);
      },
    },
    observation: {
      findExact: find, getTreeExact: invoke("getTreeExact"), isExact: invoke("isExact"),
      get: (args: { handle: NativeHandle; property: string }) => call("get", { handle: reference(args.handle), property: args.property }),
    },
    apps: { launch: invoke("launchAppExact"), close: invoke("closeApp"), list: empty("listApps") },
    windows: { list: invoke("listWindowsExact"), focus: invoke("focusWindowExact"), operation: invoke("windowOpExact") },
    surfaces: { list: invoke("listSurfacesExact") },
    displays: { list: empty("listDisplays") },
    screenshots: { capture: invoke("screenshot"), window: invoke("screenshotWindowExact") },
    clipboard: { get: empty("getClipboard"), set: invoke("setClipboard"), clear: empty("clearClipboard") },
    pointer: { drag: invoke("drag"), mouseEvent: invoke("mouseEvent"), mouseEventWithModifiers: invoke("mouseEventWithModifiers"), wheel: invoke("mouseWheel") },
    notifications: { list: invoke("listNotifications"), action: invoke("notificationAction"), dismiss: invoke("dismissNotification"), dismissAll: invoke("dismissAllNotifications") },
    trace: { show: invoke("traceShow"), export: invoke("traceExport") },
    adapter: { checkPermissions: empty("checkPermissions") },
  };
}
