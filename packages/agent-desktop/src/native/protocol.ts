import type { NativeRequest } from "./types.js";
import type { VerifiedNative } from "./artifacts.js";
import type { DesktopNativeDiagnostic } from "./bindings.js";

export type Envelope = {
  version: string;
  command: string;
  ok: boolean;
  data?: Record<string, unknown>;
  error?: Record<string, unknown>;
};
export type CommandResult =
  | { kind: "envelope"; envelope: Envelope; diagnostic?: DesktopNativeDiagnostic }
  | { kind: "passthrough"; stdout: Uint8Array; exitCode: number };
export interface CommandRequest {
  command: string;
  args?: Record<string, unknown>;
  options?: Record<string, unknown>;
  stdin?: string;
  native?: NativeRequest;
}
export type WorkerConfig = VerifiedNative & { agentId: string };

export type WorkerInput =
  | { type: "execute"; id: number; sessionId: string | null; request: CommandRequest; deadlineMs: number; nativeRunId?: string }
  | { type: "close" };
export type WorkerOutput =
  | { type: "ready" }
  | { type: "done"; id: number; result: CommandResult }
  | { type: "error"; id?: number; message: string; diagnostic?: DesktopNativeDiagnostic; delivery?: "not_delivered" | "unknown" }
  | { type: "closed" };
