import {
  findNode,
  findNodes,
  tapText,
  type UIFindInput,
  type ScrollUntilInput,
} from "../core/ui.js";
import { MobileKnowledgeService } from "./knowledge-service.js";
import { VideoRecordingService, type VideoPrepareInput } from "../recording/video.js";
import type { CredentialFieldInput } from "../knowledge/credentials.js";
import type { MemoryInput } from "../knowledge/memory.js";
import type { AppCardProviderOptions } from "../knowledge/app-cards.js";
import { readSmsCapabilities } from "../sms/capabilities.js";
import { systemMethods } from "../extension/system-methods.js";
import {
  projectSystemStatus,
  type SystemReadResults,
  type SystemProxyInput,
} from "../system/index.js";
import { randomUUID } from "node:crypto";
import { AndroidAdbDriver } from "../drivers/android-adb/index.js";
import { AndroidCompanionDriver } from "../drivers/android-companion/index.js";
import {
  companionMethods,
  companionPhoneState,
  companionSystemMethods,
} from "../extension/companion-methods.js";
import { AndroidDeviceServices } from "../drivers/android-adb/services.js";
import { MobileError, assertActive } from "../core/errors.js";
import type {
  MediaResult,
  MobileAction,
  MobileCallContext,
  MobileSession,
} from "../core/types.js";
import { createAndroidClient } from "./index.js";

export interface LocalAndroidClientOptions {
  adbPath: string;
  context?: MobileCallContext;
  allowedDeviceRoots?: readonly string[];
  dataDirectory?: string;
  appCards?: AppCardProviderOptions;
}

function createLocalAndroidClient(
  options: LocalAndroidClientOptions,
  driverId: "android-adb" | "android-companion",
) {
  const driver =
    driverId === "android-adb"
      ? new AndroidAdbDriver(options)
      : new AndroidCompanionDriver(options);
  const android = new AndroidDeviceServices({
    adbPath: options.adbPath,
    allowedDeviceRoots: options.allowedDeviceRoots ?? [],
  });
  const knowledge = new MobileKnowledgeService(
    options.dataDirectory,
    options.appCards,
  );
  const videos = new VideoRecordingService();
  const connections = new Map<string, MobileSession>();
  const controller = new AbortController();
  const context: MobileCallContext = {
    ...options.context,
    signal: options.context?.signal
      ? AbortSignal.any([options.context.signal, controller.signal])
      : controller.signal,
  };
  const session = (connectionId: string) => {
    assertActive(context);
    const value = connections.get(connectionId);
    if (!value)
      throw new MobileError(
        "MOBILE_CONNECTION_CLOSED",
        "The Android connection is unavailable.",
      );
    return value;
  };
  const act = (input: Record<string, unknown>, type: MobileAction["type"]) => {
    const { connectionId, ...parameters } = input;
    return session(String(connectionId)).act(
      { ...parameters, type } as MobileAction,
      context,
    );
  };
  const target = (input: { connectionId: string }) => ({
    deviceId: session(input.connectionId).device.id,
  });
  const systemRead = async <K extends keyof SystemReadResults>(
    name: K,
    input: { connectionId: string },
  ): Promise<SystemReadResults[K]> =>
    projectSystemStatus(
      name,
      await systemMethods(session(input.connectionId)).systemStatus(context),
    );
  const client = createAndroidClient<
    MediaResult,
    { data: Uint8Array; mimeType: string; sha256: string }
  >({
    memory: {
      list: (input: { appId: string }) => knowledge.memoryList(input, context),
      save: (input: MemoryInput) => knowledge.memorySave(input, context),
      remove: (input: { appId: string; key: string }) =>
        knowledge.memoryRemove(input, context),
    },
    devices: {
      discover: (input: Record<string, never>) => {
        if (Object.keys(input).length)
          throw new MobileError(
            "MOBILE_INVALID_ARGUMENT",
            "Android discovery accepts an empty input object.",
          );
        return driver.discover(context);
      },
      async connect(input: { deviceId: string; driverId?: string }) {
        assertActive(context);
        if (input.driverId !== undefined && input.driverId !== driverId) {
          throw new MobileError(
            "MOBILE_DRIVER_NOT_FOUND",
            "The local client uses its selected Android driver.",
          );
        }
        const value = driver.prepare({ deviceId: input.deviceId });
        const id = randomUUID();
        connections.set(id, value);
        void value.closed.then(() => connections.delete(id));
        try {
          await value.start(context);
          assertActive(context);
          return {
            connectionId: id,
            deviceId: input.deviceId,
            driverId,
            generation: value.generation,
            state: "ready",
          };
        } catch (error) {
          await value.close();
          throw error;
        }
      },
      async disconnect(input: { connectionId: string }) {
        const value = session(input.connectionId);
        await value.close();
        await value.closed;
        return { connectionId: input.connectionId, state: "closed" };
      },
      health: (input: { connectionId: string }) =>
        android.health(target(input), context),
      diagnose: (input: { connectionId: string }) =>
        android.diagnose(target(input), context),
      capabilities: (input: { connectionId: string }) =>
        session(input.connectionId).capabilities(context),
    },
    device: {
      system: {
        status: (input: { connectionId: string }) =>
          systemRead("device.system.status", input),
      },
      language: {
        get: (input: { connectionId: string }) =>
          systemRead("device.language.get", input),
      },
      timezone: {
        get: (input: { connectionId: string }) =>
          systemRead("device.timezone.get", input),
        set: (input: { connectionId: string; id: string }) => {
          const { connectionId, ...parameters } = input;
          return systemMethods(session(connectionId)).setSystemTimezone(
            parameters,
            context,
          );
        },
      },
      proxy: {
        status: (input: { connectionId: string }) =>
          systemRead("device.proxy.status", input),
        connect: (input: SystemProxyInput & { connectionId: string }) => {
          const { connectionId, ...parameters } = input;
          return systemMethods(session(connectionId)).connectSystemProxy(
            parameters,
            context,
          );
        },
        disconnect: (input: { connectionId: string }) =>
          systemMethods(session(input.connectionId)).disconnectSystemProxy(
            context,
          ),
      },
      kiosk: {
        status: (input: { connectionId: string }) =>
          systemRead("device.kiosk.status", input),
        enable: (input: { connectionId: string }) =>
          systemMethods(session(input.connectionId)).enableSystemKiosk(context),
        disable: (input: { connectionId: string }) =>
          systemMethods(session(input.connectionId)).disableSystemKiosk(
            context,
          ),
      },
      location: {
        status: (input: { connectionId: string }) =>
          systemRead("device.location.status", input),
      },
      esim: {
        status: (input: { connectionId: string }) =>
          systemRead("device.esim.status", input),
      },
      apn: {
        status: (input: { connectionId: string }) =>
          systemRead("device.apn.status", input),
      },
    },
    events: {
      poll: (input: { connectionId: string; sinceSequence?: number }) =>
        companionMethods(session(input.connectionId)).events(
          { sinceSequence: input.sinceSequence },
          context,
        ),
      ack: (input: { connectionId: string; sequence: number }) =>
        companionMethods(session(input.connectionId)).acknowledgeEvents(
          { sequence: input.sequence },
          context,
        ),
    },
    sms: {
      capabilities: (input: { connectionId: string }) =>
        readSmsCapabilities(session(input.connectionId), context),
    },
    screen: {
      time: (input: { connectionId: string }) =>
        android.time(target(input), context),
      timezone: (input: { connectionId: string }) =>
        android.timezone(target(input), context),
      phoneState: (input: { connectionId: string }) =>
        companionPhoneState(session(input.connectionId), context),
      observe: (input: { connectionId: string }) =>
        session(input.connectionId).observe(context),
      screenshot: (input: { connectionId: string }) =>
        session(input.connectionId).screenshot(context),
    },
    ui: {
      find: (input: UIFindInput & { connectionId: string }) =>
        findNode(session(input.connectionId), input, context),
      findNodes: (input: UIFindInput & { connectionId: string }) =>
        findNodes(session(input.connectionId), input, context),
      tapText: (input: {
        text: string;
        exact?: boolean;
        connectionId: string;
      }) => tapText(session(input.connectionId), input, context),
      scrollUntil: (input: ScrollUntilInput & { connectionId: string }) => {
        const value = session(input.connectionId);
        if (!value.scrollUntil)
          throw new MobileError(
            "MOBILE_CAPABILITY_UNAVAILABLE",
            "The driver does not expose atomic scroll search.",
          );
        return value.scrollUntil(input, context);
      },
      tapNode: (input: {
        connectionId: string;
        nodeId: string;
        observationId: string;
      }) => session(input.connectionId).tapNode(input, context),
    },
    apps: {
      permissionState: (input: {
        connectionId: string;
        appId: string;
        permission: string;
      }) =>
        android.permissionState(
          {
            ...target(input),
            appId: input.appId,
            permission: input.permission,
          },
          context,
        ),
      resolveDeepLink: (input: {
        connectionId: string;
        uri: string;
        appId?: string;
      }) =>
        android.resolveDeepLink(
          { ...target(input), uri: input.uri, appId: input.appId },
          context,
        ),
      inspectDeepLinks: (input: { connectionId: string; appId: string }) =>
        android.inspectDeepLinks(
          { ...target(input), appId: input.appId },
          context,
        ),
      list: (input: { connectionId: string; includeSystem?: boolean }) =>
        android.listApps(
          { ...target(input), includeSystem: input.includeSystem },
          context,
        ),
      info: (input: { connectionId: string; appId: string }) =>
        android.appInfo({ ...target(input), appId: input.appId }, context),
      launch: (input: { connectionId: string; appId: string }) =>
        android.launchApp({ ...target(input), appId: input.appId }, context),
      stop: (input: { connectionId: string; appId: string }) =>
        android.stopApp({ ...target(input), appId: input.appId }, context),
      install: (input: {
        connectionId: string;
        apkPath: string;
        packageId: string;
        replace?: boolean;
      }) =>
        android.installApp(
          {
            ...target(input),
            apkPath: input.apkPath,
            packageId: input.packageId,
            replace: input.replace,
          },
          context,
        ),
      uninstall: (input: { connectionId: string; appId: string }) =>
        android.uninstallApp({ ...target(input), appId: input.appId }, context),
      grantPermission: (input: {
        connectionId: string;
        appId: string;
        permission: string;
      }) =>
        android.setPermission(
          {
            ...target(input),
            appId: input.appId,
            permission: input.permission,
            granted: true,
          },
          context,
        ),
      revokePermission: (input: {
        connectionId: string;
        appId: string;
        permission: string;
      }) =>
        android.setPermission(
          {
            ...target(input),
            appId: input.appId,
            permission: input.permission,
            granted: false,
          },
          context,
        ),
      openDeepLink: (input: {
        connectionId: string;
        uri: string;
        appId?: string;
      }) =>
        android.openDeepLink(
          { ...target(input), uri: input.uri, appId: input.appId },
          context,
        ),
    },
    packages: {
      list: (input: { connectionId: string }) =>
        android.listApps({ ...target(input), includeSystem: true }, context),
    },
    files: {
      list: (input: { connectionId: string; path: string; limit?: number }) =>
        android.listFiles(
          { ...target(input), path: input.path, limit: input.limit },
          context,
        ),
      download: (input: { connectionId: string; path: string }) =>
        android.downloadFile({ ...target(input), path: input.path }, context),
      upload: (input: { connectionId: string; path: string; data: number[] }) =>
        android.uploadFile(
          {
            ...target(input),
            path: input.path,
            data: Uint8Array.from(input.data),
          },
          context,
        ),
      delete: (input: { connectionId: string; path: string }) =>
        android.deleteFile({ ...target(input), path: input.path }, context),
    },
    appCards: {
      load: (input: { connectionId: string }) =>
        knowledge.appCard(session(input.connectionId), context),
    },
    credentials: {
      inputField: (input: CredentialFieldInput & { connectionId: string }) =>
        knowledge.credential(
          session(input.connectionId),
          {
            appId: input.appId,
            credentialsPath: input.credentialsPath,
            field: input.field,
          },
          context,
        ),
    },
    recordings: {
      video: {
        prepare: (input: VideoPrepareInput & { connectionId: string }) => videos.prepare(session(input.connectionId), {durationMs: input.durationMs, audio: input.audio}, context),
        status: (input: { connectionId: string; recordingId: string }) => videos.status(session(input.connectionId), input.recordingId, context),
        stop: (input: { connectionId: string; recordingId: string }) => videos.stop(session(input.connectionId), input.recordingId, context),
        download: (input: { connectionId: string; recordingId: string }) => videos.download(session(input.connectionId), input.recordingId, context),
        discard: (input: { connectionId: string; recordingId: string }) => videos.discard(session(input.connectionId), input.recordingId, context),
      },
      start: (input: {
        connectionId: string;
        includeScreenshots?: boolean;
        maxSteps?: number;
      }) =>
        knowledge.start(
          session(input.connectionId),
          {
            includeScreenshots: input.includeScreenshots,
            maxSteps: input.maxSteps,
          },
          context,
        ),
      step: (input: {
        connectionId: string;
        recordingId: string;
        action: MobileAction;
        retainNonSensitiveText?: boolean;
      }) => knowledge.step(session(input.connectionId), input, context),
      list: (input: { connectionId: string }) =>
        knowledge.list(session(input.connectionId), context),
      get: (input: { connectionId: string; recordingId: string }) =>
        knowledge.get(session(input.connectionId), input.recordingId, context),
      stop: (input: { connectionId: string; recordingId: string }) =>
        knowledge.stop(session(input.connectionId), input.recordingId, context),
      delete: (input: { connectionId: string; recordingId: string }) =>
        knowledge.remove(
          session(input.connectionId),
          input.recordingId,
          context,
        ),
      screenshot: (input: {
        connectionId: string;
        recordingId: string;
        stepIndex: number;
      }) => knowledge.screenshot(session(input.connectionId), input, context),
    },
    macros: {
      replay: (input: { connectionId: string; recordingId: string }) =>
        knowledge.replay(
          session(input.connectionId),
          input.recordingId,
          context,
        ),
    },
    clipboard: {
      get: (input: { connectionId: string }) =>
        companionSystemMethods(session(input.connectionId)).getClipboard(
          context,
        ),
      set: (input: { connectionId: string; text: string }) =>
        companionSystemMethods(session(input.connectionId)).setClipboard(
          { text: input.text },
          context,
        ),
    },
    actions: {
      screen: {
        keepAwake: (input: { connectionId: string; enabled: boolean }) =>
          companionSystemMethods(session(input.connectionId)).setKeepAwake(
            { enabled: input.enabled },
            context,
          ),
      },
      overlay: {
        show: (input: { connectionId: string; offset?: number }) =>
          companionSystemMethods(session(input.connectionId)).setOverlay(
            { visible: true, offset: input.offset },
            context,
          ),
        hide: (input: { connectionId: string }) =>
          companionSystemMethods(session(input.connectionId)).setOverlay(
            { visible: false },
            context,
          ),
      },
      longPress: (input: Record<string, unknown>) => act(input, "longPress"),
      doubleTap: (input: Record<string, unknown>) => act(input, "doubleTap"),
      scroll: (input: Record<string, unknown>) => act(input, "scroll"),
      tap: (input: Record<string, unknown>) => act(input, "tap"),
      swipe: (input: Record<string, unknown>) => act(input, "swipe"),
      type: (input: Record<string, unknown>) => act(input, "type"),
      pressKey: (input: Record<string, unknown>) => act(input, "pressKey"),
      clearInput: (input: Record<string, unknown>) => act(input, "clearInput"),
      global: (input: Record<string, unknown>) => act(input, "global"),
    },
  });
  return Object.freeze({
    ...client,
    async dispose() {
      knowledge.dispose();
      controller.abort();
      const results = await Promise.allSettled(
        [...connections.values()].map(async (value) => {
          await value.close();
          await value.closed;
        }),
      );
      const videoCleanup = await Promise.allSettled([videos.dispose()]);
      if ([...results, ...videoCleanup].some((result) => result.status === "rejected")) {
        throw new MobileError(
          "MOBILE_CLOSE_FAILED",
          "Local Android resources have not all closed.",
        );
      }
    },
  });
}

export function createAndroidAdbClient(options: LocalAndroidClientOptions) {
  return createLocalAndroidClient(options, "android-adb");
}

export function createAndroidCompanionClient(
  options: LocalAndroidClientOptions,
) {
  return createLocalAndroidClient(options, "android-companion");
}
