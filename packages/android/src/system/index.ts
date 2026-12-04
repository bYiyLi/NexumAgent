import { isIP } from "node:net";
import { MobileError, assertActive, callSignal } from "../core/errors.js";
import {
  advanceDeviceGeneration,
  deviceLockKey,
  withDeviceLock,
} from "../core/locks.js";
import type { CapabilityStatus, MobileCallContext } from "../core/types.js";
import { deviceSerial } from "../drivers/android-adb/process.js";

export interface SystemWriteCapability {
  status: CapabilityStatus["status"];
  basis: string[];
  requiredPermissions?: string[];
}
export interface AndroidSystemStatus {
  observedAt: number;
  language: {
    tags: string[];
    source: "android-locale-manager" | "android-system-resources";
    write: SystemWriteCapability;
  };
  timezone: {
    id: string | null;
    automatic: boolean | null;
    write: SystemWriteCapability;
  };
  proxy: {
    kind: "none" | "direct" | "pac" | "unknown";
    host: string | null;
    port: number | null;
    pacConfigured: boolean | null;
    exclusionCount: number | null;
    write: SystemWriteCapability;
  };
  location: {
    hardware: boolean | null;
    enabled: boolean | null;
    coarseGranted: boolean;
    fineGranted: boolean;
    write: SystemWriteCapability;
  };
  telephony: {
    hardware: boolean | null;
    carrierPrivileges: boolean | null;
    esimHardware: boolean | null;
    esimEnabled: boolean | null;
    writeEmbeddedSubscriptionsGranted: boolean;
    writeApnSettingsGranted: boolean;
  };
  management: {
    deviceOwner: boolean | null;
    profileOwner: boolean | null;
    ownAdmin: boolean | null;
  };
  kiosk: {
    mode: "none" | "locked" | "pinned" | "unknown";
    allowlisted: boolean | null;
    foreground: boolean | null;
    sessionOwned: boolean;
    write: SystemWriteCapability;
  };
  controls: {
    overlayPermission: boolean | null;
    interactive: boolean | null;
    keepAwakeMaximumMs: number;
  };
  coverage: { complete: boolean; warnings: string[] };
}
export interface SystemActionResult {
  performed: boolean;
  verified: boolean;
  effect: "confirmed" | "unknown" | "no_effect";
  state: AndroidSystemStatus;
}
export interface SystemProxyInput {
  host: string;
  port: number;
  exclusions?: string[];
}
export interface AndroidEsimStatus {
  hardware: boolean | null;
  enabled: boolean | null;
  carrierPrivileges: boolean | null;
  writeEmbeddedSubscriptionsGranted: boolean;
  management: AndroidSystemStatus["management"];
  mutationExposed: false;
}
export interface AndroidApnStatus {
  hardware: boolean | null;
  carrierPrivileges: boolean | null;
  writeApnSettingsGranted: boolean;
  management: AndroidSystemStatus["management"];
  mutationExposed: false;
}
export interface SystemReadResults {
  "device.system.status": AndroidSystemStatus;
  "device.language.get": AndroidSystemStatus["language"];
  "device.timezone.get": AndroidSystemStatus["timezone"];
  "device.proxy.status": AndroidSystemStatus["proxy"];
  "device.kiosk.status": AndroidSystemStatus["kiosk"];
  "device.location.status": AndroidSystemStatus["location"];
  "device.esim.status": AndroidEsimStatus;
  "device.apn.status": AndroidApnStatus;
}
/** Shared business projection for the ordinary Client and managed Extension adapters. */
export function projectSystemStatus<K extends keyof SystemReadResults>(
  name: K,
  state: AndroidSystemStatus,
): SystemReadResults[K] {
  const results: SystemReadResults = {
    "device.system.status": state,
    "device.language.get": state.language,
    "device.timezone.get": state.timezone,
    "device.proxy.status": state.proxy,
    "device.kiosk.status": state.kiosk,
    "device.location.status": state.location,
    "device.esim.status": {
      hardware: state.telephony.esimHardware,
      enabled: state.telephony.esimEnabled,
      carrierPrivileges: state.telephony.carrierPrivileges,
      writeEmbeddedSubscriptionsGranted:
        state.telephony.writeEmbeddedSubscriptionsGranted,
      management: state.management,
      mutationExposed: false,
    },
    "device.apn.status": {
      hardware: state.telephony.hardware,
      carrierPrivileges: state.telephony.carrierPrivileges,
      writeApnSettingsGranted: state.telephony.writeApnSettingsGranted,
      management: state.management,
      mutationExposed: false,
    },
  };
  return results[name];
}
/** Supplied only by the existing paired Companion session; no token or endpoint is public input. */
export type CompanionSystemRequest = (
  endpoint: string,
  input: Record<string, unknown>,
  context: MobileCallContext,
  sideEffect: boolean,
) => Promise<Record<string, unknown>>;

const statusNames = [
  "available",
  "permission_required",
  "configuration_required",
  "unsupported",
  "degraded",
] as const;
function protocol(effect: "no_effect" | "unknown" = "no_effect"): never {
  throw new MobileError(
    "MOBILE_PROTOCOL_ERROR",
    "Nexum Link returned an invalid system-state response.",
    { effect },
  );
}
function object(value: unknown): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    protocol();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (
    Object.values(descriptors).some(
      (descriptor) =>
        descriptor.get !== undefined || descriptor.set !== undefined,
    )
  )
    protocol();
  return value as Record<string, unknown>;
}
function bool(value: unknown): boolean {
  if (typeof value !== "boolean") protocol();
  return value;
}
function nullableBool(value: unknown): boolean | null {
  return value === null ? null : bool(value);
}
function string(value: unknown, maximum = 256): string {
  if (
    typeof value !== "string" ||
    value.length > maximum ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    protocol();
  return value;
}
function nullableString(value: unknown, maximum = 256): string | null {
  return value === null ? null : string(value, maximum);
}
function count(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maximum
  )
    protocol();
  return value;
}
function codes(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    !value.every(
      (item) => typeof item === "string" && /^[a-z][a-z0-9_]{0,95}$/.test(item),
    )
  )
    protocol();
  return [...value];
}
function capability(value: unknown): SystemWriteCapability {
  const data = object(value);
  if (!statusNames.includes(data.status as (typeof statusNames)[number]))
    protocol();
  const basis = codes(data.basis);
  if (!basis.length) protocol();
  const result: SystemWriteCapability = {
    status: data.status as SystemWriteCapability["status"],
    basis,
  };
  if (data.requiredPermissions !== undefined) {
    if (
      !Array.isArray(data.requiredPermissions) ||
      data.requiredPermissions.length > 16 ||
      !data.requiredPermissions.every(
        (item) =>
          typeof item === "string" &&
          /^[A-Za-z][A-Za-z0-9_.]{0,159}$/.test(item),
      )
    )
      protocol();
    result.requiredPermissions = [...data.requiredPermissions];
  }
  return result;
}

/** Explicit projection: PAC URLs, APN values, subscription identities and Native extras never escape. */
export function parseSystemStatus(value: unknown): AndroidSystemStatus {
  const data = object(value);
  const language = object(data.language);
  const timezone = object(data.timezone);
  const proxy = object(data.proxy);
  const location = object(data.location);
  const telephony = object(data.telephony);
  const management = object(data.management);
  const kiosk = object(data.kiosk);
  const controls = object(data.controls);
  const coverage = object(data.coverage);
  if (
    !Array.isArray(language.tags) ||
    language.tags.length > 32 ||
    !language.tags.every(
      (tag) =>
        typeof tag === "string" &&
        /^[A-Za-z0-9]{1,8}(?:-[A-Za-z0-9]{1,8})*$/.test(tag) &&
        tag.length <= 128,
    ) ||
    typeof language.source !== "string" ||
    !["android-locale-manager", "android-system-resources"].includes(
      language.source,
    ) ||
    typeof proxy.kind !== "string" ||
    !["none", "direct", "pac", "unknown"].includes(proxy.kind) ||
    typeof kiosk.mode !== "string" ||
    !["none", "locked", "pinned", "unknown"].includes(kiosk.mode)
  )
    protocol();
  const port = proxy.port === null ? null : count(proxy.port, 65535);
  if (port === 0) protocol();
  const warnings = codes(coverage.warnings);
  const result: AndroidSystemStatus = {
    observedAt: count(data.observedAt),
    language: {
      tags: [...language.tags] as string[],
      source: language.source as AndroidSystemStatus["language"]["source"],
      write: capability(language.write),
    },
    timezone: {
      id: nullableString(timezone.id, 128),
      automatic: nullableBool(timezone.automatic),
      write: capability(timezone.write),
    },
    proxy: {
      kind: proxy.kind as AndroidSystemStatus["proxy"]["kind"],
      host: nullableString(proxy.host, 253),
      port,
      pacConfigured: nullableBool(proxy.pacConfigured),
      exclusionCount:
        proxy.exclusionCount === null
          ? null
          : count(proxy.exclusionCount, 65536),
      write: capability(proxy.write),
    },
    location: {
      hardware: nullableBool(location.hardware),
      enabled: nullableBool(location.enabled),
      coarseGranted: bool(location.coarseGranted),
      fineGranted: bool(location.fineGranted),
      write: capability(location.write),
    },
    telephony: {
      hardware: nullableBool(telephony.hardware),
      carrierPrivileges: nullableBool(telephony.carrierPrivileges),
      esimHardware: nullableBool(telephony.esimHardware),
      esimEnabled: nullableBool(telephony.esimEnabled),
      writeEmbeddedSubscriptionsGranted: bool(
        telephony.writeEmbeddedSubscriptionsGranted,
      ),
      writeApnSettingsGranted: bool(telephony.writeApnSettingsGranted),
    },
    management: {
      deviceOwner: nullableBool(management.deviceOwner),
      profileOwner: nullableBool(management.profileOwner),
      ownAdmin: nullableBool(management.ownAdmin),
    },
    kiosk: {
      mode: kiosk.mode as AndroidSystemStatus["kiosk"]["mode"],
      allowlisted: nullableBool(kiosk.allowlisted),
      foreground: nullableBool(kiosk.foreground),
      sessionOwned: bool(kiosk.sessionOwned),
      write: capability(kiosk.write),
    },
    controls: {
      overlayPermission: nullableBool(controls.overlayPermission),
      interactive: nullableBool(controls.interactive),
      keepAwakeMaximumMs: count(controls.keepAwakeMaximumMs, 600000),
    },
    coverage: {
      complete: bool(coverage.complete) && warnings.length === 0,
      warnings,
    },
  };
  if (
    result.proxy.host !== null &&
    !safeHost(result.proxy.host) &&
    isIP(result.proxy.host) !== 6
  )
    protocol();
  if (
    result.proxy.kind === "direct" &&
    (result.proxy.host === null ||
      result.proxy.port === null ||
      result.proxy.pacConfigured !== false)
  )
    protocol();
  result.coverage.complete =
    result.coverage.complete &&
    result.language.tags.length > 0 &&
    result.timezone.id !== null &&
    result.timezone.automatic !== null &&
    result.proxy.kind !== "unknown" &&
    result.proxy.pacConfigured !== null &&
    result.kiosk.mode !== "unknown" &&
    result.kiosk.allowlisted !== null &&
    result.kiosk.foreground !== null &&
    result.management.deviceOwner !== null &&
    result.management.profileOwner !== null &&
    result.management.ownAdmin !== null &&
    result.controls.overlayPermission !== null &&
    result.controls.interactive !== null &&
    result.location.hardware !== null &&
    (result.location.hardware === false || result.location.enabled !== null) &&
    result.telephony.hardware !== null &&
    (result.telephony.hardware === false ||
      result.telephony.carrierPrivileges !== null) &&
    result.telephony.esimHardware !== null &&
    (result.telephony.esimHardware === false ||
      result.telephony.esimEnabled !== null);
  return result;
}
function invalid(): never {
  throw new MobileError(
    "MOBILE_INVALID_ARGUMENT",
    "The Android system operation input is invalid.",
  );
}
function inputObject(value: unknown, names: readonly string[]) {
  let data: Record<string, unknown>;
  try {
    data = object(value);
  } catch {
    invalid();
  }
  if (Object.keys(data).some((key) => !names.includes(key))) invalid();
  return data;
}
function safeHost(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 253 &&
    (isIP(value) === 4 ||
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/.test(
        value,
      ))
  );
}
function proxyInput(input: SystemProxyInput): Record<string, unknown> {
  const data = inputObject(input, ["host", "port", "exclusions"]);
  if (
    typeof data.host !== "string" ||
    !safeHost(data.host) ||
    typeof data.port !== "number" ||
    !Number.isInteger(data.port) ||
    data.port < 1 ||
    data.port > 65535
  )
    invalid();
  const exclusions: string[] = [];
  if (data.exclusions !== undefined) {
    const values = data.exclusions;
    if (
      !Array.isArray(values) ||
      values.length > 64 ||
      Reflect.ownKeys(values).some(
        (key) =>
          typeof key !== "string" ||
          (key !== "length" && !/^(0|[1-9][0-9]*)$/.test(key)),
      )
    )
      invalid();
    for (let index = 0; index < values.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(values, String(index));
      const value = descriptor?.value;
      if (
        !descriptor ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined ||
        typeof value !== "string" ||
        !safeHost(value.startsWith("*.") ? value.slice(2) : value)
      )
        invalid();
      exclusions.push(value);
    }
  }
  return {
    host: data.host,
    port: data.port,
    exclusions,
  };
}
function actionResult(value: unknown): SystemActionResult {
  try {
    const data = object(value);
    if (
      typeof data.effect !== "string" ||
      !["confirmed", "unknown", "no_effect"].includes(data.effect)
    )
      protocol("unknown");
    const performed = bool(data.performed);
    const verified = bool(data.verified);
    if (
      (data.effect === "confirmed" && !verified) ||
      (data.effect === "no_effect" && performed)
    )
      protocol("unknown");
    return {
      performed,
      verified,
      effect: data.effect as SystemActionResult["effect"],
      state: parseSystemStatus(data.state),
    };
  } catch (error) {
    throw new MobileError(
      "MOBILE_PROTOCOL_ERROR",
      "The Android system action could not be verified. Read current state before continuing.",
      { effect: "unknown", cause: error },
    );
  }
}

export class AndroidSystemControls {
  readonly #key: string;
  constructor(
    readonly deviceId: string,
    private readonly request: CompanionSystemRequest,
  ) {
    this.#key = deviceLockKey(deviceSerial(deviceId));
    if (typeof request !== "function") invalid();
  }
  #context(context?: MobileCallContext): MobileCallContext {
    if (context?.deadline !== undefined && !Number.isFinite(context.deadline))
      invalid();
    assertActive(context);
    const deadline = Math.min(
      context?.deadline ?? Infinity,
      Date.now() + 30000,
    );
    return {
      ...context,
      deadline,
      signal: callSignal({ ...context, deadline }),
    };
  }
  #authorize(context: MobileCallContext, access: string, domain: string) {
    assertActive(context);
    context.authorize?.({
      type: "connection",
      value: this.deviceId,
      access,
    });
    context.authorize?.({
      type: "resource",
      value: "android-system:" + this.deviceId + ":" + domain,
      access,
    });
  }
  async status(context?: MobileCallContext): Promise<AndroidSystemStatus> {
    const call = this.#context(context);
    this.#authorize(call, "system.status.read", "status");
    const result = await this.request("system/status", {}, call, false);
    assertActive(call);
    return parseSystemStatus(result);
  }
  async #write(
    endpoint: string,
    input: Record<string, unknown>,
    access: string,
    domain: string,
    context?: MobileCallContext,
  ): Promise<SystemActionResult> {
    const call = this.#context(context);
    this.#authorize(call, access, domain);
    return await withDeviceLock(this.#key, call, async () => {
      this.#authorize(call, access, domain);
      advanceDeviceGeneration(this.#key);
      let received = false;
      try {
        const value = await this.request(endpoint, input, call, true);
        received = true;
        assertActive(call);
        return actionResult(value);
      } catch (error) {
        if (error instanceof MobileError) {
          if (!received || error.effect !== "no_effect") throw error;
          throw new MobileError(error.code, error.message, {
            effect: "unknown",
            cause: error,
          });
        }
        throw new MobileError(
          "MOBILE_SYSTEM_OPERATION_FAILED",
          "The Android system operation result is unknown. Read current state before continuing.",
          { effect: "unknown", cause: error },
        );
      }
    });
  }
  setTimezone(
    input: { id: string },
    context?: MobileCallContext,
  ): Promise<SystemActionResult> {
    const data = inputObject(input, ["id"]);
    if (
      typeof data.id !== "string" ||
      !data.id ||
      data.id.length > 128 ||
      /[\x00-\x20\x7f]/.test(data.id)
    )
      invalid();
    try {
      new Intl.DateTimeFormat("en", { timeZone: data.id }).format(0);
    } catch {
      invalid();
    }
    return this.#write(
      "system/timezone/set",
      { id: data.id },
      "system.timezone.write",
      "timezone",
      context,
    );
  }
  connectProxy(input: SystemProxyInput, context?: MobileCallContext) {
    const value = proxyInput(input);
    return this.#write(
      "system/proxy/connect",
      value,
      "system.proxy.write",
      "proxy",
      context,
    );
  }
  disconnectProxy(context?: MobileCallContext) {
    return this.#write(
      "system/proxy/disconnect",
      {},
      "system.proxy.write",
      "proxy",
      context,
    );
  }
  enableKiosk(context?: MobileCallContext) {
    return this.#write(
      "system/kiosk/enable",
      {},
      "system.kiosk.write",
      "kiosk",
      context,
    );
  }
  disableKiosk(context?: MobileCallContext) {
    return this.#write(
      "system/kiosk/disable",
      {},
      "system.kiosk.write",
      "kiosk",
      context,
    );
  }
}

/** Domain summaries retain partial/restricted support; a successful probe is not an action receipt. */
export function systemCapabilities(
  state: AndroidSystemStatus,
): CapabilityStatus[] {
  const summary = (
    id: string,
    status: CapabilityStatus["status"],
    reason: string,
    constraints: Record<string, unknown>,
    requiredPermissions?: string[],
  ): CapabilityStatus => ({
    id,
    status,
    reason,
    constraints,
    ...(requiredPermissions?.length ? { requiredPermissions } : {}),
  });
  return [
    summary(
      "SYS-02",
      state.location.hardware === false ? "unsupported" : "degraded",
      "Location hardware, enabled state and permission grants are probed; coordinate reads and mock-location writes are not exposed.",
      {
        statusOnly: true,
        ...state.location,
        write: state.location.write.status,
      },
    ),
    summary(
      "SYS-03",
      "degraded",
      "System locale and timezone are observed; global locale writes are unavailable through this public Android API.",
      {
        timezoneWrite: state.timezone.write.status,
        languageWrite: state.language.write.status,
      },
    ),
    summary(
      "SYS-04",
      state.proxy.write.status === "available" ? "available" : "degraded",
      "Only the effective default HTTP proxy is observed. Device-owner writes are recommendations, not enforced traffic routing.",
      {
        write: state.proxy.write.status,
        authenticatedProxy: false,
        pacConfiguration: false,
        writeHostFormats: ["dns", "ipv4"],
      },
      state.proxy.write.requiredPermissions,
    ),
    summary(
      "SYS-05",
      state.telephony.hardware === false &&
        state.telephony.esimHardware === false
        ? "unsupported"
        : "degraded",
      "Only hardware, eUICC enabled state and current permission or role gates are probed. Subscription and APN mutations are not exposed.",
      { statusOnly: true, ...state.telephony },
    ),
    summary(
      "SYS-06",
      state.kiosk.write.status,
      "Kiosk is limited to this foreground Companion Activity already allowlisted by Android; only a lock started by this session can be stopped.",
      {
        ownAppOnly: true,
        mode: state.kiosk.mode,
        allowlisted: state.kiosk.allowlisted,
      },
      state.kiosk.write.requiredPermissions,
    ),
    summary(
      "ACT-06",
      state.controls.overlayPermission === true ? "available" : "degraded",
      "Keep-awake uses the existing bounded managed wake lock. Overlay still requires the actual Android overlay grant.",
      {
        overlayPermission: state.controls.overlayPermission,
        keepAwakeMaximumMs: state.controls.keepAwakeMaximumMs,
      },
    ),
  ];
}
