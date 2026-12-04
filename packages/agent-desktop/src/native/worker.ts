import { NativeAPI, NativeCallError, NativeInputError } from "./api.js";
import { parentPort, workerData } from "node:worker_threads";
import { copyBytes, koffi, lastError, loadBindings } from "./bindings.js";
import type { CommandResult, Envelope, WorkerConfig, WorkerInput, WorkerOutput } from "./protocol.js";

const port = parentPort;
if (!port) throw new Error("Agent Desktop Native must run in a Worker");
const send = (message: WorkerOutput) => port.postMessage(message);
const config = workerData as WorkerConfig;

interface CommandOutput {
  version?: number;
  size?: number;
  kind?: number;
  json?: unknown;
  stdout_data?: unknown;
  stdout_len?: number | bigint;
  exit_code?: number;
}

try {
  const { ffi, library } = loadBindings(config.library);
  if (ffi.ad_set_helper_directory(config.directory) !== 0) {
    send({ type: "error", message: "Could not configure packaged Desktop helpers", diagnostic: lastError(ffi) });
    library.unload();
    port.close();
  } else {
    const stateless: unknown = ffi.ad_adapter_create_with_context(null, config.agentId);
    if (!stateless) {
      send({ type: "error", message: "Could not create Desktop adapter", diagnostic: lastError(ffi) });
      library.unload();
      port.close();
    } else {
      const native = new NativeAPI(ffi);
      let session: { id: string; adapter: unknown } | undefined;
      const adapter = (id: string | null): unknown => {
        if (!id) return stateless;
        if (session?.id !== id) {
          if (session) { native.releaseAdapter(session.adapter); ffi.ad_adapter_destroy(session.adapter); }
          session = undefined;
          const handle = ffi.ad_adapter_create_with_context(id, config.agentId);
          if (!handle) return null;
          session = { id, adapter: handle };
        }
        return session.adapter;
      };

      const execute = (message: Extract<WorkerInput, { type: "execute" }>) => {
        if (message.request.command === "__cleanup-native" && message.nativeRunId) {
          native.releaseRun(message.nativeRunId);
          send({ type: "done", id: message.id, result: { kind: "envelope", envelope: { version: "2.7", command: "native", ok: true, data: { value: null } } } });
          return;
        }
        const handle = adapter(message.sessionId);
        if (!handle) {
          send({ type: "error", id: message.id, message: "Could not create a session Desktop adapter", diagnostic: lastError(ffi) });
          return;
        }
        if (message.request.native && message.nativeRunId) {
          const value = native.execute(message.request.native, handle, message.nativeRunId, message.sessionId, message.deadlineMs);
          send({ type: "done", id: message.id, result: { kind: "envelope", envelope: { version: "2.7", command: "native", ok: true, data: { value } } } });
          return;
        }
        if (message.request.command === "native") throw new Error("Native calls require a trusted Run identity");
        const request = JSON.stringify({
          ...message.request,
          schemaVersion: 1,
          options: { ...message.request.options, deadlineMs: message.deadlineMs },
        });
        if (Buffer.byteLength(request) > 1024 * 1024) {
          send({ type: "error", id: message.id, message: "Desktop request exceeds 1 MiB" });
          return;
        }
        const output: CommandOutput = {};
        try {
          const code = ffi.ad_command_execute(handle, request, output);
          const diagnostic = code === 0 ? undefined : lastError(ffi);
          if (output.version !== 1 || output.size !== koffi.sizeof("AdCommandOutput")) {
            throw new Error("Invalid Agent Desktop command output layout");
          }
          let result: CommandResult;
          if (output.kind === 0 && output.json) {
            const envelope = JSON.parse(koffi.decode.string(output.json)) as Envelope;
            result = { kind: "envelope", envelope, ...(diagnostic && { diagnostic }) };
          } else if (output.kind === 1 && code === 0) {
            result = { kind: "passthrough", stdout: copyBytes(output.stdout_data, output.stdout_len ?? 0), exitCode: output.exit_code ?? 1 };
          } else {
            send({ type: "error", id: message.id, message: diagnostic?.message ?? "The native command returned no result", diagnostic });
            return;
          }
          send({ type: "done", id: message.id, result });
        } finally {
          if (output.version === 1) ffi.ad_command_output_free(output);
        }
      };

      port.on("message", (message: WorkerInput) => {
        if (message.type === "close") {
          native.close();
          if (session) { native.releaseAdapter(session.adapter); ffi.ad_adapter_destroy(session.adapter); }
          ffi.ad_adapter_destroy(stateless);
          library.unload();
          send({ type: "closed" });
          port.close();
          return;
        }
        try {
          execute(message);
        } catch (error) {
          send({ type: "error", id: message.id, message: error instanceof Error ? error.message : "Native command failed",
            ...(error instanceof NativeCallError && { diagnostic: error.diagnostic }),
            delivery: error instanceof NativeInputError || error instanceof NativeCallError
              && (error.diagnostic.disposition as { delivery?: number } | null)?.delivery === 1 ? "not_delivered" : "unknown" });
        }
      });
      send({ type: "ready" });
    }
  }
} catch (error) {
  send({ type: "error", message: error instanceof Error ? error.message : "Native initialization failed" });
  port.close();
}
