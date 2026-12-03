import type { ScrollUntilInput, ScrollUntilResult } from "./ui.js";

export interface AuthorizationTarget {
  type: "path" | "url" | "resource" | "connection";
  value: string;
  access: string;
}

/** Plain clients may omit context. Managed callers supply the current invocation. */
export interface MobileCallContext {
  signal?: AbortSignal;
  deadline?: number;
  operationId?: string;
  authorize?(target: AuthorizationTarget): void;
}

export interface DeviceInfo {
  id: string;
  platform: "android";
  formFactor: "phone" | "tablet" | "emulator" | "unknown";
  name: string;
  model?: string;
  osVersion?: string;
  apiLevel?: number;
  abi?: string;
  transport: "usb" | "tcpip" | "emulator";
  driverId: string;
  status: "online" | "offline" | "unauthorized" | "busy" | "unknown";
}

export interface DisplayMetrics {
  width: number;
  height: number;
  coordinateUnit: "px";
  scale?: number;
  orientation?: "portrait" | "landscape" | "unknown";
}

export interface UINode {
  id: string;
  text?: string;
  hintText?: string;
  showingHintText?: boolean;
  password?: boolean;
  label?: string;
  role?: string;
  resourceId?: string;
  className?: string;
  bounds?: {
    x: number;
    y: number;
    width: number;
    height: number;
    coordinateUnit: "px";
  };
  clickable?: boolean;
  editable?: boolean;
  enabled?: boolean;
  visible?: boolean;
  scrollable?: boolean;
  selected?: boolean;
  checked?: boolean;
  focused?: boolean;
  children: UINode[];
  native?: Record<string, unknown>;
}

export interface ScreenObservation {
  observationId: string;
  deviceId: string;
  sessionGeneration: number;
  observedAt: number;
  foregroundApp?: { id: string; platform: "android" };
  display: DisplayMetrics;
  tree: UINode[];
  coverage: { complete: boolean; warnings: string[]; source: string };
}

export interface MediaResult {
  data: Uint8Array;
  mimeType: string;
  width?: number;
  height?: number;
}

export interface CapabilityStatus {
  id: string;
  status:
    | "available"
    | "permission_required"
    | "configuration_required"
    | "unsupported"
    | "degraded";
  reason?: string;
  requiredPermissions?: string[];
  constraints?: Record<string, unknown>;
}

export interface DeviceCapabilities {
  platform: "android";
  driverId: string;
  driverVersion: string;
  protocolVersion: string;
  items: CapabilityStatus[];
}

export type MobileAction =
  | { type: "tap"; x: number; y: number; coordinateUnit: "px" }
  | {
      type: "swipe";
      startX: number;
      startY: number;
      endX: number;
      endY: number;
      durationMs?: number;
      coordinateUnit: "px";
    }
  | {
      type: "longPress";
      x: number;
      y: number;
      durationMs: number;
      coordinateUnit: "px";
    }
  | { type: "doubleTap"; x: number; y: number; coordinateUnit: "px" }
  | { type: "type"; text: string; clearFirst?: boolean }
  | { type: "clearInput" }
  | { type: "pressKey"; key: string }
  | {
      type: "scroll";
      direction: "up" | "down" | "left" | "right";
      distance?: number;
    }
  | {
      type: "global";
      action:
        | "home"
        | "back"
        | "app_switch"
        | "notifications"
        | "quick_settings"
        | "lock"
        | "power_dialog";
    };

export interface ActionReceipt {
  actionId: string;
  deviceId: string;
  startedAt: number;
  completedAt?: number;
  status: "completed" | "failed" | "cancelled" | "unknown";
  effect: "confirmed" | "no_effect" | "unknown";
  driver: string;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
    effect: "confirmed" | "no_effect" | "unknown";
  };
  verification?: {
    observationId?: string;
    expectedState?: string;
    matched: boolean;
  };
}

export interface NodeReference {
  nodeId: string;
  observationId: string;
}

export interface MobileSession {
  readonly device: DeviceInfo;
  readonly generation: number;
  readonly closed: Promise<void>;
  capabilities(context?: MobileCallContext): Promise<DeviceCapabilities>;
  observe(context?: MobileCallContext): Promise<ScreenObservation>;
  screenshot(context?: MobileCallContext): Promise<MediaResult>;
  act(
    action: MobileAction,
    context?: MobileCallContext,
  ): Promise<ActionReceipt>;
  tapNode(
    reference: NodeReference,
    context?: MobileCallContext,
  ): Promise<ActionReceipt>;
  scrollUntil?(
    input: ScrollUntilInput,
    context?: MobileCallContext,
  ): Promise<ScrollUntilResult>;
  getClipboard?(context?: MobileCallContext): Promise<{ text: string }>;
  setClipboard?(
    input: { text: string },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  setKeepAwake?(
    input: { enabled: boolean },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  setOverlay?(
    input: { visible: boolean; offset?: number },
    context?: MobileCallContext,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
  dispose(): Promise<void>;
}
