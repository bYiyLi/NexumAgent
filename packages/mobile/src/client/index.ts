import type { MobileKnowledgeService } from "./knowledge-service.js";
import type { AppCard } from "../knowledge/app-cards.js";
import type { MacroReplayResult } from "../recording/index.js";
import type { MemoryInput, MemoryEntry } from "../knowledge/memory.js";
import type { CredentialFieldInput } from "../knowledge/credentials.js";
import type {
  AndroidAppInfo,
  AndroidFileInfo,
} from "../drivers/android-adb/services.js";
import { MobileError } from "../core/errors.js";
import type {
  ActionReceipt,
  DeviceCapabilities,
  DeviceInfo,
  MobileAction,
  NodeReference,
  ScreenObservation,
  UINode,
} from "../core/types.js";

export type * from "../core/types.js";
export { MobileError } from "../core/errors.js";

export type RecordingSnapshot = ReturnType<MobileKnowledgeService["get"]>;
export type RecordingStepSnapshot = Awaited<
  ReturnType<MobileKnowledgeService["step"]>
>;

export interface MobileConnectionInfo {
  connectionId: string;
  deviceId: string;
  driverId: string;
  generation: number;
  state: "ready";
}
export interface ConnectInput {
  deviceId: string;
  driverId?: "android-adb" | "android-companion" | "ios-simulator";
}
export interface FindInput {
  text?: string;
  resourceId?: string;
  exact?: boolean;
}
export interface MobileNodeReference extends NodeReference {
  node: UINode;
}

type ManagedMethod = (input: Record<string, unknown>) => unknown;
const paths = [
  "devices.discover",
  "devices.connect",
  "devices.disconnect",
  "devices.capabilities",
  "screen.observe",
  "screen.screenshot",
  "ui.tapNode",
  "actions.tap",
  "actions.swipe",
  "actions.type",
  "actions.pressKey",
  "actions.clearInput",
  "actions.global",
  "actions.longPress",
  "actions.doubleTap",
  "actions.scroll",
  "apps.list",
  "apps.info",
  "apps.launch",
  "apps.stop",
  "apps.install",
  "apps.uninstall",
  "apps.grantPermission",
  "apps.revokePermission",
  "apps.openDeepLink",
  "packages.list",
  "files.list",
  "files.download",
  "files.upload",
  "files.delete",
  "screen.phoneState",
  "events.poll",
  "events.ack",
  "appCards.load",
  "memory.list",
  "memory.save",
  "memory.remove",
  "credentials.inputField",
  "recordings.start",
  "recordings.step",
  "recordings.list",
  "recordings.get",
  "recordings.stop",
  "recordings.delete",
  "recordings.screenshot",
  "macros.replay",
  "clipboard.get",
  "clipboard.set",
  "actions.screen.keepAwake",
  "actions.overlay.show",
  "actions.overlay.hide",
] as const;

function managedMethods(source: unknown): Map<string, ManagedMethod> {
  if (!source || typeof source !== "object")
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Supply the current mobile method container.",
    );
  const methods = new Map<string, ManagedMethod>();
  for (const name of paths) {
    let node: unknown = source;
    for (const part of name.split(".")) {
      if (!node || typeof node !== "object") {
        node = undefined;
        break;
      }
      const descriptor = Object.getOwnPropertyDescriptor(node, part);
      if (!descriptor) {
        node = undefined;
        break;
      }
      if (!("value" in descriptor))
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "Mobile method containers cannot contain accessors.",
        );
      node = descriptor.value;
    }
    if (node !== undefined) {
      if (typeof node !== "function")
        throw new MobileError(
          "MOBILE_INVALID_ARGUMENT",
          "A mobile method must be a function.",
        );
      methods.set(name, node as ManagedMethod);
    }
  }
  return methods;
}

/** Wraps current Nexum methods without exposing session or resource controllers. */
export function createMobileClient<Screenshot = unknown, Download = unknown>(
  source: unknown,
) {
  const methods = managedMethods(source);
  async function call<T>(
    name: (typeof paths)[number],
    input: Record<string, unknown>,
  ): Promise<T> {
    const method = methods.get(name);
    if (!method)
      throw new MobileError(
        "MOBILE_METHOD_UNAVAILABLE",
        `The mobile method ${name} is unavailable.`,
      );
    return (await Reflect.apply(method, undefined, [input])) as T;
  }
  function device(info: MobileConnectionInfo) {
    const target = { connectionId: info.connectionId };
    const observe = () => call<ScreenObservation>("screen.observe", target);
    const tapNode = (reference: NodeReference) =>
      call<ActionReceipt>("ui.tapNode", {
        ...target,
        nodeId: reference.nodeId,
        observationId: reference.observationId,
      });
    return Object.freeze({
      info: Object.freeze({ ...info }),
      observe,
      phoneState: () =>
        call<Record<string, unknown>>("screen.phoneState", target),
      events: Object.freeze({
        poll: (input: { sinceSequence?: number } = {}) =>
          call<Record<string, unknown>>("events.poll", { ...input, ...target }),
        ack: (input: { sequence: number }) =>
          call<Record<string, unknown>>("events.ack", { ...input, ...target }),
      }),
      screenshot: () => call<Screenshot>("screen.screenshot", target),
      capabilities: () =>
        call<DeviceCapabilities>("devices.capabilities", target),
      disconnect: () =>
        call<{ connectionId: string; state: "closed" }>(
          "devices.disconnect",
          target,
        ),
      ui: Object.freeze({
        async find(input: FindInput): Promise<MobileNodeReference> {
          if (input.text === undefined && input.resourceId === undefined) {
            throw new MobileError(
              "MOBILE_INVALID_ARGUMENT",
              "Specify text or resourceId for the node search.",
            );
          }
          const observation = await observe();
          const matches: UINode[] = [];
          const visit = (nodes: UINode[]) => {
            for (const node of nodes) {
              const text = node.text ?? node.label ?? "";
              const textMatches =
                input.text === undefined ||
                (input.exact === false
                  ? text.includes(input.text)
                  : text === input.text);
              const idMatches =
                input.resourceId === undefined ||
                node.resourceId === input.resourceId;
              if (
                textMatches &&
                idMatches &&
                node.visible !== false &&
                node.enabled !== false
              )
                matches.push(node);
              visit(node.children);
            }
          };
          visit(observation.tree);
          if (matches.length !== 1)
            throw new MobileError(
              matches.length
                ? "MOBILE_AMBIGUOUS_TARGET"
                : "MOBILE_NODE_NOT_FOUND",
              "The node search must match exactly one visible enabled node.",
            );
          return {
            nodeId: matches[0]!.id,
            observationId: observation.observationId,
            node: matches[0]!,
          };
        },
        tapNode,
      }),
      apps: Object.freeze({
        list: (input: { includeSystem?: boolean } = {}) =>
          call<AndroidAppInfo[]>("apps.list", { ...input, ...target }),
        info: (input: { appId: string }) =>
          call<AndroidAppInfo>("apps.info", { ...input, ...target }),
        launch: (input: { appId: string }) =>
          call<{ appId: string; dispatched: boolean; effect: "unknown" }>(
            "apps.launch",
            { ...input, ...target },
          ),
        stop: (input: { appId: string }) =>
          call<{ appId: string; dispatched: boolean; effect: "unknown" }>(
            "apps.stop",
            { ...input, ...target },
          ),
        install: (input: {
          apkPath: string;
          packageId: string;
          replace?: boolean;
        }) => call<AndroidAppInfo>("apps.install", { ...input, ...target }),
        uninstall: (input: { appId: string }) =>
          call<{ appId: string; removed: boolean }>("apps.uninstall", {
            ...input,
            ...target,
          }),
        grantPermission: (input: { appId: string; permission: string }) =>
          call<{ appId: string; permission: string; granted: boolean }>(
            "apps.grantPermission",
            { ...input, ...target },
          ),
        revokePermission: (input: { appId: string; permission: string }) =>
          call<{ appId: string; permission: string; granted: boolean }>(
            "apps.revokePermission",
            { ...input, ...target },
          ),
        openDeepLink: (input: { uri: string; appId?: string }) =>
          call<{ dispatched: boolean; effect: "unknown" }>(
            "apps.openDeepLink",
            { ...input, ...target },
          ),
      }),
      packages: Object.freeze({
        list: () => call<AndroidAppInfo[]>("packages.list", target),
      }),
      files: Object.freeze({
        list: (input: { path: string; limit?: number }) =>
          call<{ items: AndroidFileInfo[]; truncated: boolean }>("files.list", {
            ...input,
            ...target,
          }),
        download: (input: { path: string }) =>
          call<Download>("files.download", { ...input, ...target }),
        async upload(input: { path: string; data: Uint8Array }) {
          if (
            !(input.data instanceof Uint8Array) ||
            input.data.byteLength > 16 * 1024 * 1024
          )
            throw new MobileError(
              "MOBILE_INVALID_ARGUMENT",
              "Upload bytes must fit the file transfer budget.",
            );
          return call<{ path: string; size: number; sha256: string }>(
            "files.upload",
            { path: input.path, data: Array.from(input.data), ...target },
          );
        },
        delete: (input: { path: string }) =>
          call<{ deleted: boolean }>("files.delete", { ...input, ...target }),
      }),
      appCards: Object.freeze({
        load: () => call<AppCard | null>("appCards.load", target),
      }),
      credentials: Object.freeze({
        inputField: (input: CredentialFieldInput) =>
          call<{
            appId: string;
            field: string;
            status: ActionReceipt["status"];
            effect: ActionReceipt["effect"];
          }>("credentials.inputField", { ...input, ...target }),
      }),
      recordings: Object.freeze({
        start: (
          input: { includeScreenshots?: boolean; maxSteps?: number } = {},
        ) =>
          call<RecordingSnapshot>("recordings.start", { ...input, ...target }),
        step: (input: {
          recordingId: string;
          action: MobileAction;
          retainNonSensitiveText?: boolean;
        }) =>
          call<RecordingStepSnapshot>("recordings.step", {
            ...input,
            ...target,
          }),
        list: () => call<RecordingSnapshot[]>("recordings.list", target),
        get: (input: { recordingId: string }) =>
          call<RecordingSnapshot>("recordings.get", { ...input, ...target }),
        stop: (input: { recordingId: string }) =>
          call<RecordingSnapshot>("recordings.stop", { ...input, ...target }),
        delete: (input: { recordingId: string }) =>
          call<{ recordingId: string; deleted: boolean }>("recordings.delete", {
            ...input,
            ...target,
          }),
        screenshot: (input: { recordingId: string; stepIndex: number }) =>
          call<Screenshot>("recordings.screenshot", { ...input, ...target }),
      }),
      macros: Object.freeze({
        replay: (input: { recordingId: string }) =>
          call<MacroReplayResult>("macros.replay", { ...input, ...target }),
      }),
      clipboard: Object.freeze({
        get: () => call<Record<string, unknown>>("clipboard.get", target),
        set: (input: { text: string }) =>
          call<Record<string, unknown>>("clipboard.set", {
            ...input,
            ...target,
          }),
      }),
      actions: Object.freeze({
        screen: Object.freeze({
          keepAwake: (input: { enabled: boolean }) =>
            call<Record<string, unknown>>("actions.screen.keepAwake", {
              ...input,
              ...target,
            }),
        }),
        overlay: Object.freeze({
          show: (input: { offset?: number } = {}) =>
            call<Record<string, unknown>>("actions.overlay.show", {
              ...input,
              ...target,
            }),
          hide: () =>
            call<Record<string, unknown>>("actions.overlay.hide", target),
        }),
        longPress: (
          input: Omit<Extract<MobileAction, { type: "longPress" }>, "type">,
        ) => call<ActionReceipt>("actions.longPress", { ...input, ...target }),
        doubleTap: (
          input: Omit<Extract<MobileAction, { type: "doubleTap" }>, "type">,
        ) => call<ActionReceipt>("actions.doubleTap", { ...input, ...target }),
        scroll: (
          input: Omit<Extract<MobileAction, { type: "scroll" }>, "type">,
        ) => call<ActionReceipt>("actions.scroll", { ...input, ...target }),
        tap: (input: Omit<Extract<MobileAction, { type: "tap" }>, "type">) =>
          call<ActionReceipt>("actions.tap", { ...input, ...target }),
        swipe: (
          input: Omit<Extract<MobileAction, { type: "swipe" }>, "type">,
        ) => call<ActionReceipt>("actions.swipe", { ...input, ...target }),
        type: (input: Omit<Extract<MobileAction, { type: "type" }>, "type">) =>
          call<ActionReceipt>("actions.type", { ...input, ...target }),
        pressKey: (input: { key: string }) =>
          call<ActionReceipt>("actions.pressKey", { ...input, ...target }),
        clearInput: () => call<ActionReceipt>("actions.clearInput", target),
        global: (
          input: Omit<Extract<MobileAction, { type: "global" }>, "type">,
        ) => call<ActionReceipt>("actions.global", { ...input, ...target }),
        tapNode,
      }),
    });
  }
  return Object.freeze({
    memory: Object.freeze({
      list: (input: { appId: string }) =>
        call<MemoryEntry[]>("memory.list", { ...input }),
      save: (input: MemoryInput) =>
        call<MemoryEntry>("memory.save", { ...input }),
      remove: (input: { appId: string; key: string }) =>
        call<{ removed: boolean }>("memory.remove", { ...input }),
    }),
    devices: Object.freeze({
      discover: (input: { platforms?: ("android" | "ios")[] } = {}) =>
        call<DeviceInfo[]>("devices.discover", { ...input }),
      async connect(input: ConnectInput) {
        return device(
          await call<MobileConnectionInfo>("devices.connect", { ...input }),
        );
      },
    }),
  });
}

export type MobileClient = ReturnType<typeof createMobileClient>;
export type MobileDevice = Awaited<
  ReturnType<MobileClient["devices"]["connect"]>
>;

export {
  createAndroidAdbClient,
  createAndroidCompanionClient,
} from "./local.js";
export type { LocalAndroidClientOptions } from "./local.js";

export { verifyState } from "../core/verification.js";
