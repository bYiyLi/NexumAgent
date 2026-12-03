import { MobileError } from "./errors.js";

export interface AndroidPhoneState {
  observedAt: number;
  foregroundApp: { id: string } | null;
  focus: {
    resourceId: string | null;
    className: string | null;
    editable: boolean;
    password: boolean;
  } | null;
  keyboard: {
    visible: boolean | null;
    source: "android-accessibility-windows";
    reason?: string;
  };
  interactive: boolean | null;
  locked: boolean | null;
  coverage: {
    source: "android-native" | "companion-status-only";
    complete: boolean;
    warnings: string[];
  };
  name?: string;
  model?: string;
  osVersion?: string;
  apiLevel?: number;
  accessibilityEnabled?: boolean;
  protocolVersion?: string;
  sessionCount?: number;
  controls: Record<string, boolean | number>;
  media: Record<string, string | number>;
  capabilities: string[];
  permissions: {
    accessibility?: boolean;
    notificationAccess?: boolean;
    notificationListenerConnected?: boolean;
  };
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown, limit = 256): string | undefined {
  return typeof value === "string" &&
    value.length <= limit &&
    !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : undefined;
}
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}
function nullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === "boolean";
}
function nullableText(value: unknown, limit: number): value is string | null {
  return value === null || text(value, limit) !== undefined;
}
function invalid(): never {
  throw new MobileError(
    "MOBILE_PROTOCOL_ERROR",
    "Nexum Link returned an invalid phone-state observation.",
  );
}

/** Public state is an explicit business projection. Native installation/event identities stay internal. */
export function publicPhoneState(
  device: Record<string, unknown>,
  native?: Record<string, unknown>,
): AndroidPhoneState {
  const permissions = record(device.permissions);
  const controls: Record<string, boolean | number> = {};
  for (const key of [
    "clipboardRequiresCompanionForeground",
    "companionForeground",
    "overlayPermission",
    "interactive",
    "batteryOptimizationExempt",
  ]) {
    const value = record(device.controls)[key];
    if (typeof value === "boolean") controls[key] = value;
  }
  const keepAwakeMaximumMs = count(record(device.controls).keepAwakeMaximumMs);
  if (keepAwakeMaximumMs !== undefined)
    controls.keepAwakeMaximumMs = keepAwakeMaximumMs;
  const media: Record<string, string | number> = {};
  for (const key of ["fileCount", "bytes", "activeTransfers"]) {
    const value = count(record(device.media)[key]);
    if (value !== undefined) media[key] = value;
  }
  const currentState = record(device.media).currentState;
  if (typeof currentState === "string" && /^[a-z_]{1,64}$/.test(currentState))
    media.currentState = currentState;
  const common = {
    name: text(device.name),
    model: text(device.model),
    osVersion: text(device.osVersion),
    apiLevel: count(device.apiLevel),
    protocolVersion: text(device.protocolVersion),
    sessionCount: count(device.sessionCount),
    controls,
    media,
    capabilities: Array.isArray(device.capabilities)
      ? device.capabilities.filter(
          (value): value is string =>
            typeof value === "string" &&
            /^(ui|actions|screen|events|media|clipboard)\.[A-Za-z][A-Za-z0-9_.]{0,95}$/.test(
              value,
            ),
        )
      : [],
    ...(typeof device.accessibilityEnabled === "boolean"
      ? { accessibilityEnabled: device.accessibilityEnabled }
      : {}),
    permissions: {
      ...(typeof permissions.accessibility === "boolean"
        ? { accessibility: permissions.accessibility }
        : {}),
      ...(typeof permissions.notificationAccess === "boolean"
        ? { notificationAccess: permissions.notificationAccess }
        : {}),
      ...(typeof permissions.notificationListenerConnected === "boolean"
        ? {
            notificationListenerConnected:
              permissions.notificationListenerConnected,
          }
        : {}),
    },
  };
  if (native === undefined)
    return {
      ...common,
      observedAt: Date.now(),
      foregroundApp: null,
      focus: null,
      keyboard: {
        visible: null,
        source: "android-accessibility-windows",
        reason: "phone_state_protocol_unavailable",
      },
      interactive:
        typeof record(device.controls).interactive === "boolean"
          ? (record(device.controls).interactive as boolean)
          : null,
      locked: null,
      coverage: {
        source: "companion-status-only",
        complete: false,
        warnings: ["phone_state_protocol_unavailable"],
      },
    };
  const foreground = record(native.foregroundApp);
  const focus = record(native.focus);
  const keyboard = record(native.keyboard);
  const coverage = record(native.coverage);
  const code = (value: unknown): value is string =>
    typeof value === "string" && /^[a-z][a-z0-9_]{0,95}$/.test(value);
  if (
    count(native.observedAt) === undefined ||
    !nullableBoolean(native.interactive) ||
    !nullableBoolean(native.locked) ||
    !nullableBoolean(keyboard.visible) ||
    keyboard.source !== "android-accessibility-windows" ||
    (keyboard.visible === null && !code(keyboard.reason)) ||
    (keyboard.reason !== undefined && !code(keyboard.reason)) ||
    (native.foregroundApp !== null &&
      (!text(foreground.id) ||
        !/^[A-Za-z][A-Za-z0-9_.]*$/.test(String(foreground.id)))) ||
    (native.focus !== null &&
      (!nullableText(focus.resourceId, 1024) ||
        !nullableText(focus.className, 512) ||
        typeof focus.editable !== "boolean" ||
        typeof focus.password !== "boolean")) ||
    coverage.source !== "android-native" ||
    typeof coverage.complete !== "boolean" ||
    !Array.isArray(coverage.warnings) ||
    coverage.warnings.length > 32 ||
    !coverage.warnings.every(code)
  )
    invalid();
  return {
    ...common,
    observedAt: native.observedAt as number,
    foregroundApp:
      native.foregroundApp === null ? null : { id: foreground.id as string },
    focus:
      native.focus === null
        ? null
        : {
            resourceId: focus.resourceId as string | null,
            className: focus.className as string | null,
            editable: focus.editable as boolean,
            password: focus.password as boolean,
          },
    keyboard: {
      visible: keyboard.visible as boolean | null,
      source: "android-accessibility-windows",
      ...(keyboard.reason === undefined
        ? {}
        : { reason: keyboard.reason as string }),
    },
    interactive: native.interactive as boolean | null,
    locked: native.locked as boolean | null,
    coverage: {
      source: "android-native",
      complete:
        coverage.complete === true &&
        coverage.warnings.length === 0 &&
        native.foregroundApp !== null &&
        typeof keyboard.visible === "boolean" &&
        typeof native.interactive === "boolean" &&
        typeof native.locked === "boolean",
      warnings: [...coverage.warnings] as string[],
    },
  };
}
