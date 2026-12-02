import { createNativeSDK } from "./native.js";
export { createNativeSDK } from "./native.js";
export type { NativeArgs, NativeResults, NativeRequest, NativeMethod, NativeImage } from "../native/types.js";
import type { NativeRequest } from "../native/types.js";
import type { DesktopArgsByCommand, DesktopCommand } from "./types.generated.js";
export type { DesktopArgsByCommand, DesktopCommand } from "./types.generated.js";
export type { CommandResult as DesktopCommandResult } from "../native/protocol.js";

export interface DesktopOptions {
  headed?: boolean;
  trace?: boolean;
  traceStrict?: boolean;
  verbose?: boolean;
  debug?: boolean;
  waitFor?: string | null;
  waitForGone?: string | null;
  waitTimeoutMs?: number;
  deadlineMs?: number;
}
export type DesktopInput<C extends DesktopCommand = DesktopCommand> = (C extends DesktopCommand ? {
  command: C;
  args?: DesktopArgsByCommand[C];
  options?: DesktopOptions;
  stdin?: C extends "type" | "set-value" | "clipboard-set" ? string : never;
} : never) | { command: "native"; native: NativeRequest };

type ActionCommand = "session" | "cursor-overlay" | "trace" | "skills";
type ActionOf<C extends ActionCommand> = DesktopArgsByCommand[C] extends { action: infer A } ? A : never;
type SubcommandArgs<C extends ActionCommand, A extends ActionOf<C>> =
  Omit<Extract<DesktopArgsByCommand[C], { action: A }>, "action">;

type CamelCase<S extends string> = S extends `${infer First}_${infer Rest}`
  ? `${First}${Capitalize<CamelCase<Rest>>}` : S;
type CamelArgs<T> = T extends object ? { [K in keyof T as K extends string ? CamelCase<K> : K]: T[K] } : never;

function nativeArgs(args: object | undefined) {
  if (!args) return undefined;
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase()), value]));
}

export function createDesktopSDK<Result>(command: (input: DesktopInput) => Promise<Result>) {
  const invoke = <C extends DesktopCommand>(name: C) => (args?: CamelArgs<DesktopArgsByCommand[C]>, options?: DesktopOptions) =>
    command({ command: name, args: nativeArgs(args), options } as DesktopInput<C>);
  const actions = <C extends ActionCommand>(name: C) => <A extends ActionOf<C>>(action: A) =>
    (args?: CamelArgs<SubcommandArgs<C, A>>, options?: DesktopOptions) =>
      command({ command: name, args: { ...nativeArgs(args), action }, options } as DesktopInput);
  const session = actions("session");
  const overlay = actions("cursor-overlay");
  const trace = actions("trace");
  const skills = actions("skills");
  return {
    command,
    native: createNativeSDK(command),
    observe: { snapshot: invoke("snapshot"), find: invoke("find"), screenshot: invoke("screenshot"),
      get: invoke("get"), is: invoke("is") },
    actions: { click: invoke("click"), doubleClick: invoke("double-click"), tripleClick: invoke("triple-click"),
      rightClick: invoke("right-click"), type: invoke("type"), setValue: invoke("set-value"), clear: invoke("clear"),
      focus: invoke("focus"), select: invoke("select"), toggle: invoke("toggle"), check: invoke("check"),
      uncheck: invoke("uncheck"), expand: invoke("expand"), collapse: invoke("collapse"), hover: invoke("hover"),
      scroll: invoke("scroll"), scrollTo: invoke("scroll-to"), press: invoke("press"), keyDown: invoke("key-down"), keyUp: invoke("key-up"), drag: invoke("drag") },
    pointer: { move: invoke("mouse-move"), click: invoke("mouse-click"), down: invoke("mouse-down"), up: invoke("mouse-up"), wheel: invoke("mouse-wheel") },
    apps: { list: invoke("list-apps"), launch: invoke("launch"), close: invoke("close-app") },
    windows: { list: invoke("list-windows"), focus: invoke("focus-window"), resize: invoke("resize-window"),
      move: invoke("move-window"), minimize: invoke("minimize"), maximize: invoke("maximize"), restore: invoke("restore") },
    surfaces: { list: invoke("list-surfaces"), openSystemSurface: invoke("open-system-surface") },
    clipboard: { get: invoke("clipboard-get"), set: invoke("clipboard-set"), clear: invoke("clipboard-clear") },
    notifications: { list: invoke("list-notifications"), dismiss: invoke("dismiss-notification"),
      dismissAll: invoke("dismiss-all-notifications"), action: invoke("notification-action") },
    system: { status: invoke("status"), permissions: invoke("permissions"), version: invoke("version"), displays: invoke("list-displays") },
    wait: invoke("wait"),
    batch: invoke("batch"),
    sessions: { start(input: { name?: string; trace?: boolean; screenshots?: boolean; cursor?: boolean; multiAgent?: boolean } = {},
      options?: DesktopOptions) {
      return session("start")({ name: input.name, noTrace: input.trace !== true, screenshots: input.screenshots,
        cursor: input.cursor, multiAgent: input.multiAgent }, options);
    }, list: session("list"), end: session("end"), gc: session("gc") },
    cursorOverlay: { enable: overlay("enable"), disable: overlay("disable") },
    trace: { show: trace("show"), export: trace("export") },
    skills: { list: skills("list"), get: skills("get"), path: skills("path") },
  };
}
