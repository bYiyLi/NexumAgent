import { MobileError, assertActive } from "../core/errors.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";

export type SmsProbeState =
  "available" | "unsupported" | "permission_required" | "unavailable";
export interface AndroidSmsCapabilities {
  schemaVersion: 1;
  observedAt: number;
  source: "android-native";
  gatewayEnabled: boolean;
  gatewayControl: "device-local-ui";
  hardware: {
    messaging: boolean | null;
    subscriptions: boolean;
    detection: "android-feature" | "legacy-telephony-manager";
  };
  permissions: {
    send: boolean;
    read: boolean;
    receive: boolean;
    phoneState: boolean;
    restrictedPermissionPolicy: "android-installer-and-runtime";
  };
  subscriptions: {
    status: SmsProbeState;
    items: { id: number; simSlot: number | null }[];
    defaultSmsSubscriptionId: number | null;
    reason?: string;
  };
  confirmation: {
    mode: "android-device-auth" | "unavailable";
    deviceSecure: boolean;
    authenticatorStatus: "available" | "unavailable";
    automationProtectionReady: boolean;
  };
  operationApproval: "android-device-auth" | "unavailable";
  operations: {
    send: {
      status: SmsProbeState | "configuration_required";
      reason: string;
    };
    read: {
      status: SmsProbeState | "configuration_required";
      reason: string;
    };
  };
}
export interface SmsCapabilitySession extends MobileSession {
  smsCapabilities(
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
}
const subscriptionReasons = new Set([
  "subscription_feature_absent",
  "read_phone_state_permission_required",
  "subscription_service_unavailable",
  "subscription_permission_changed",
]);
function invalid(): never {
  throw new MobileError(
    "MOBILE_PROTOCOL_ERROR",
    "Nexum Link returned an invalid SMS capability observation.",
  );
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function operation(
  gateway: boolean,
  messaging: boolean | null,
  permission: boolean,
  permissionReason: string,
  confirmation: AndroidSmsCapabilities["confirmation"],
): AndroidSmsCapabilities["operations"]["read"] {
  if (messaging === false)
    return { status: "unsupported", reason: "messaging_feature_absent" };
  if (messaging === null)
    return { status: "unavailable", reason: "messaging_capability_unknown" };
  if (!gateway)
    return { status: "configuration_required", reason: "sms_gateway_disabled" };
  if (!permission)
    return { status: "permission_required", reason: permissionReason };
  if (confirmation.mode !== "android-device-auth")
    return {
      status: "configuration_required",
      reason: "trusted_action_approval_unavailable",
    };
  if (!confirmation.deviceSecure)
    return {
      status: "configuration_required",
      reason: "secure_device_lock_required",
    };
  if (confirmation.authenticatorStatus !== "available")
    return {
      status: "unavailable",
      reason: "device_authenticator_unavailable",
    };
  if (!confirmation.automationProtectionReady)
    return {
      status: "configuration_required",
      reason: "sms_confirmation_protection_unavailable",
    };
  return { status: "available", reason: "device_confirmation_required" };
}

/** Metadata-only projection. No phone number, SIM identifier, message or native extra is returned. */
export function publicSmsCapabilities(
  raw: Record<string, unknown>,
): AndroidSmsCapabilities {
  raw = record(raw);
  const hardware = record(raw.hardware);
  const permissions = record(raw.permissions);
  const subscriptions = record(raw.subscriptions);
  if (
    raw.schemaVersion !== 1 ||
    !nonnegative(raw.observedAt) ||
    raw.source !== "android-native" ||
    typeof raw.gatewayEnabled !== "boolean" ||
    (hardware.messaging !== null && typeof hardware.messaging !== "boolean") ||
    typeof hardware.subscriptions !== "boolean" ||
    !["android-feature", "legacy-telephony-manager"].includes(
      String(hardware.detection),
    ) ||
    !["send", "read", "receive", "phoneState"].every(
      (key) => typeof permissions[key] === "boolean",
    ) ||
    ![
      "available",
      "unsupported",
      "permission_required",
      "unavailable",
    ].includes(String(subscriptions.status)) ||
    !Array.isArray(subscriptions.items) ||
    subscriptions.items.length > 16 ||
    !(
      subscriptions.defaultSmsSubscriptionId === null ||
      nonnegative(subscriptions.defaultSmsSubscriptionId)
    ) ||
    (subscriptions.reason !== undefined &&
      !subscriptionReasons.has(String(subscriptions.reason)))
  )
    invalid();
  const items = subscriptions.items.map((value) => {
    const item = record(value);
    if (
      !nonnegative(item.id) ||
      (item.simSlot !== null && !nonnegative(item.simSlot)) ||
      item.id > 2_147_483_647 ||
      (typeof item.simSlot === "number" && item.simSlot > 2_147_483_647)
    )
      invalid();
    return { id: item.id, simSlot: item.simSlot };
  });
  if (new Set(items.map((item) => item.id)).size !== items.length) invalid();
  const status = subscriptions.status as SmsProbeState;
  if (
    (status !== "available" &&
      (items.length !== 0 ||
        subscriptions.defaultSmsSubscriptionId !== null)) ||
    (status === "available" &&
      (!hardware.subscriptions || !permissions.phoneState)) ||
    (status === "available" && subscriptions.reason !== undefined) ||
    (status !== "available" && subscriptions.reason === undefined) ||
    (status === "unsupported" && hardware.subscriptions !== false) ||
    (status === "permission_required" && permissions.phoneState !== false) ||
    (status === "unsupported" &&
      subscriptions.reason !== "subscription_feature_absent") ||
    (status === "permission_required" &&
      subscriptions.reason !== "read_phone_state_permission_required") ||
    (status === "unavailable" &&
      ![
        "subscription_service_unavailable",
        "subscription_permission_changed",
      ].includes(String(subscriptions.reason))) ||
    (status !== "unsupported" && hardware.subscriptions === false) ||
    (subscriptions.defaultSmsSubscriptionId !== null &&
      !items.some((item) => item.id === subscriptions.defaultSmsSubscriptionId))
  )
    invalid();
  let confirmation: AndroidSmsCapabilities["confirmation"] = {
    mode: "unavailable",
    deviceSecure: false,
    authenticatorStatus: "unavailable",
    automationProtectionReady: false,
  };
  if (raw.confirmation !== undefined) {
    const value = record(raw.confirmation);
    if (
      value.mode !== "android-device-auth" ||
      typeof value.deviceSecure !== "boolean" ||
      !["available", "unavailable"].includes(
        String(value.authenticatorStatus),
      ) ||
      typeof value.automationProtectionReady !== "boolean"
    )
      invalid();
    confirmation = {
      mode: "android-device-auth",
      deviceSecure: value.deviceSecure,
      authenticatorStatus: value.authenticatorStatus as
        "available" | "unavailable",
      automationProtectionReady: value.automationProtectionReady,
    };
  }
  const messaging = hardware.messaging as boolean | null;
  const gateway = raw.gatewayEnabled as boolean;
  const send = permissions.send as boolean;
  const read = permissions.read as boolean;
  let sendOperation = operation(
    gateway,
    messaging,
    send,
    "send_sms_permission_required",
    confirmation,
  );
  if (messaging === true && gateway && send) {
    if (status !== "available")
      sendOperation = {
        status:
          status === "permission_required"
            ? "permission_required"
            : "unavailable",
        reason: subscriptions.reason as string,
      };
    else if (items.length === 0)
      sendOperation = {
        status: "configuration_required",
        reason: "no_active_sms_subscription",
      };
  }
  return {
    schemaVersion: 1,
    observedAt: raw.observedAt,
    source: "android-native",
    gatewayEnabled: gateway,
    gatewayControl: "device-local-ui",
    hardware: {
      messaging,
      subscriptions: hardware.subscriptions,
      detection:
        hardware.detection as AndroidSmsCapabilities["hardware"]["detection"],
    },
    permissions: {
      send,
      read,
      receive: permissions.receive as boolean,
      phoneState: permissions.phoneState as boolean,
      restrictedPermissionPolicy: "android-installer-and-runtime",
    },
    subscriptions: {
      status,
      items,
      defaultSmsSubscriptionId: subscriptions.defaultSmsSubscriptionId as
        number | null,
      ...(subscriptions.reason
        ? { reason: subscriptions.reason as string }
        : {}),
    },
    confirmation,
    operationApproval:
      confirmation.mode === "android-device-auth" &&
      confirmation.deviceSecure &&
      confirmation.authenticatorStatus === "available" &&
      confirmation.automationProtectionReady
        ? "android-device-auth"
        : "unavailable",
    operations: {
      send: sendOperation,
      read: operation(
        gateway,
        messaging,
        read,
        "read_sms_permission_required",
        confirmation,
      ),
    },
  };
}

/** Both ordinary clients and the Extension use the same current authority and strict projection. */
export async function readSmsCapabilities(
  session: MobileSession,
  context?: MobileCallContext,
): Promise<AndroidSmsCapabilities> {
  assertActive(context);
  if (
    typeof (session as Partial<SmsCapabilitySession>).smsCapabilities !==
    "function"
  )
    throw new MobileError(
      "MOBILE_CAPABILITY_UNAVAILABLE",
      "SMS capability inspection requires a current Nexum Link session.",
    );
  context?.authorize?.({
    type: "connection",
    value: session.device.id,
    access: "sms.capabilities",
  });
  const result = await (session as SmsCapabilitySession).smsCapabilities(
    context,
  );
  assertActive(context);
  return publicSmsCapabilities(result);
}
