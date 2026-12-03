import type { ExtensionFactory, Invocation } from "@nexum-hub/sdk";
import { nativeInputSchema } from "../native/types.js";
import commandData from "../client/commands.generated.json" with { type: "json" };
import { DesktopFailure } from "../native/pool.js";
import type { CommandRequest } from "../native/protocol.js";
import { readSkill } from "./skills.js";
import { DesktopRuntime } from "./runtime.js";
import { prepareCommandPaths } from "./paths.js";
import { deliver } from "./output.js";

const options = {
  type: "object",
  additionalProperties: false,
  properties: {
    headed: { type: "boolean" },
    trace: { type: "boolean" },
    traceStrict: { type: "boolean" },
    verbose: { type: "boolean" },
    debug: { type: "boolean" },
    waitFor: { type: ["string", "null"], maxLength: 8192 },
    waitForGone: { type: ["string", "null"], maxLength: 8192 },
    waitTimeoutMs: { type: "integer", minimum: 0, maximum: 86_400_000 },
    deadlineMs: { type: "integer", minimum: 1, maximum: 86_400_000 },
  },
};

export const inputSchema = { definitions: { options }, oneOf: [...commandData.map(({ command, description, args }) => ({
  type: "object",
  additionalProperties: false,
  description,
  required: ["command"],
  properties: { command: { const: command }, args, options: { $ref: "#/definitions/options" },
    ...(["type", "set-value", "clipboard-set"].includes(command) && {
      stdin: { type: "string", maxLength: 131_072 },
    }),
  },
})), ...nativeInputSchema.oneOf] };

const createExtension: ExtensionFactory = async host => {
  const runtime = new DesktopRuntime();
  const resource = await host.resources.register({ kind: "desktop-runtime", value: runtime });
  const onStop = () => { void runtime.dispose().catch(() => {}); };
  resource.signal.addEventListener("abort", onStop, { once: true });
  try {
    resource.signal.throwIfAborted();
    await runtime.start(host);
    resource.signal.throwIfAborted();
  } catch (error) {
    resource.signal.removeEventListener("abort", onStop);
    await runtime.dispose().catch(() => {});
    throw error;
  }
  async function command(input: CommandRequest, call: Invocation) {
    call.signal.throwIfAborted();
    if (input.command === "skills") return readSkill(input.args);
    if (input.command === "sandbox") throw new DesktopFailure("Sandbox is outside this desktop extension", "not_delivered");
    const request = structuredClone(input);
    const paths = await prepareCommandPaths(request, call);
    try {
      const result = await runtime.execute(request, call);
      return await deliver(result, call, paths);
    } catch (error) {
      if (!(error instanceof DesktopFailure) || call.signal.aborted) throw error;
      return { kind: "envelope", envelope: {
        version: "2.7", command: input.command, ok: false, error: {
          code: "DESKTOP_RUNTIME", message: error.message, operationId: call.operationId,
          disposition: { delivery: error.delivery, retry: error.delivery === "unknown" ? "never" : "safe" },
          ...(error.diagnostic && { native: error.diagnostic }),
        },
      } };
    } finally {
      await paths.cleanup().catch(error => {
        call.log({ level: "warn", message: "Could not remove temporary Desktop output",
          data: { reason: (error as NodeJS.ErrnoException).code ?? "cleanup_failed" } });
      });
    }
  }
  return {
    methods: { command: {
      description: "Use native desktop accessibility and input to observe, locate, act, wait and verify. Read the Desktop Control skill for argument shapes, permissions and platform availability.",
      callStyle: "input-object",
      permissions: [],
      schemaDialect: "draft7",
      inputSchema,
      handle: command,
    } },
    async dispose() {
      resource.signal.removeEventListener("abort", onStop);
      await runtime.dispose();
    },
  };
};
export { createExtension };
export default createExtension;
