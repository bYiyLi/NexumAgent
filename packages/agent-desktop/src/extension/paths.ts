import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Invocation } from "@nexum-hub/sdk";
import type { CommandRequest } from "../native/protocol.js";

export interface CommandPaths {
  debug?: string;
  trace?: string;
  artifact?: { path: string; name: string; mimeType: string };
  artifacts?: { path: string; name: string; mimeType: string; batchIndex?: number }[];
  cleanup(): Promise<void>;
}
const outputKeys: Readonly<Record<string, string>> = {
  screenshot: "output_path",
  "clipboard-get": "out",
};

export async function prepareCommandPaths(request: CommandRequest, call: Invocation): Promise<CommandPaths> {
  const paths: CommandPaths = { cleanup: async () => {} };
  const options = request.options;
  const traceExport = request.command === "trace" && request.args?.action === "export";
  const clipboardImage = request.command === "clipboard-get" && !request.args?.out
    && ["auto", "image"].includes(String(request.args?.format));
  const traceRequested = options?.trace === true;
  const debugRequested = options?.debug === true;
  if (options) {
    delete options.trace;
    delete options.tracePath;
    delete options.screenshotPath;
  }
  try {
    if (traceRequested || debugRequested || traceExport && !request.args?.out || clipboardImage) {
      const stateRoot = process.env.AGENT_DESKTOP_HOME;
      if (!stateRoot || !isAbsolute(stateRoot) || await realpath(stateRoot) !== stateRoot) throw new Error("Desktop state root was not supplied by Node Host");
      const temp = join(stateRoot, "nexum-artifacts");
      await mkdir(temp, { recursive: true, mode: 0o700 });
      if (await realpath(temp) !== temp) throw new Error("Desktop artifact directory is redirected");
      const directory = await mkdtemp(join(temp, "run-"));
      if (process.platform !== "win32") await chmod(directory, 0o700);
      paths.cleanup = () => rm(directory, { recursive: true, force: true });
      request.options ??= {};
      if (traceRequested) {
        paths.trace = join(directory, "trace.jsonl");
        request.options.tracePath = paths.trace;
      }
      if (debugRequested) {
        paths.debug = join(directory, "visual-debug.html");
        request.options.screenshotPath = paths.debug;
      }
      if (traceExport && !request.args?.out) {
        paths.artifact = { path: join(directory, "trace.html"), name: "trace.html", mimeType: "text/html" };
      }
      if (clipboardImage) {
        paths.artifact = { path: join(directory, "clipboard.png"), name: "clipboard.png", mimeType: "image/png" };
      }
      if (paths.artifact) request.args = { ...request.args, out: paths.artifact.path };
    }
    await authorizeCommandPaths(request, call, paths.artifact?.path);
    if (request.native?.method === "traceExport") {
      paths.artifact = { path: request.native.args.outPath, name: "trace.html", mimeType: "text/html" };
    }
    paths.artifacts = collectArtifacts(request).filter(item => item.path !== paths.artifact?.path);
    return paths;
  } catch (error) {
    await paths.cleanup();
    throw error;
  }
}

async function authorizeCommandPaths(request: CommandRequest, call: Invocation, managedArtifact?: string) {
  const nativeTrace = request.native?.method === "traceExport";
  const args = nativeTrace ? request.native!.args as Record<string, unknown> : request.args;
  if (!args) return;
  if (request.command === "batch" && Array.isArray(args.commands)) {
    for (const item of args.commands) {
      if (!item || typeof item !== "object" || typeof item.command !== "string" || item.command === "batch") {
        throw new Error("Invalid Desktop batch entry");
      }
      if (item.session !== undefined) throw new Error("Desktop batches use the current Agent Desktop session");
      await authorizeCommandPaths(item as CommandRequest, call);
      if (item.command === "trace" && item.args?.action === "export" && !item.args?.out) {
        throw new Error("Batch trace export needs an explicitly authorized output path");
      }
    }
  }
  const requirePath = async (field: string | undefined, access: "read" | "write") => {
    if (!field || typeof args[field] !== "string" || args[field] === managedArtifact) return;
    const pwd = call.context.pwd;
    if (typeof pwd !== "string") throw new Error("Agent Run path is missing");
    const path = resolve(pwd, args[field]);
    call.authorize({ type: "path", value: path, access });
    const actual = access === "read" ? await realpath(path) : join(await realpath(dirname(path)), path.split(/[/\\]/).at(-1)!);
    if (actual !== path) throw new Error("Desktop file path is redirected");
    if (access === "write") {
      // Rust exclusive writes also refuse an existing output leaf after this check.
      if (await realpath(path).then(() => true, error => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return false;
      })) throw new Error("Desktop output path already exists");
    }
    args[field] = path;
  };
  await requirePath(nativeTrace ? "outPath" : traceExportPath(request) ?? outputKeys[request.command], "write");
  if (request.command === "launch") await requirePath("cwd", "read");
  if (request.command === "clipboard-set") {
    await requirePath("image", "read");
    if (Array.isArray(args.file_url)) {
      const pwd = call.context.pwd;
      if (typeof pwd !== "string") throw new Error("Agent Run path is missing");
      const files = [];
      for (const value of args.file_url) {
        if (typeof value !== "string") throw new Error("Clipboard file references must be paths");
        const path = resolve(pwd, value);
        call.authorize({ type: "path", value: path, access: "read" });
        if (await realpath(path) !== path) throw new Error("Desktop file path is redirected");
        files.push(path);
      }
      args.file_url = files;
    }
  }
  if (request.command === "cursor-overlay" && args.action === "enable") {
    await requirePath("image", "read");
    await requirePath("pointer_image", "read");
  }
}

function traceExportPath(request: CommandRequest): string | undefined {
  return request.command === "trace" && request.args?.action === "export" ? "out" : undefined;
}

function collectArtifacts(request: CommandRequest): NonNullable<CommandPaths["artifacts"]> {
  if (request.command === "batch" && Array.isArray(request.args?.commands)) {
    return request.args.commands.flatMap((item, batchIndex) => collectArtifacts(item as CommandRequest)
      .map(artifact => ({ ...artifact, batchIndex })));
  }
  const field = traceExportPath(request) ?? outputKeys[request.command];
  const path = field ? request.args?.[field] : undefined;
  if (typeof path !== "string") return [];
  const mimeType = request.command === "trace" ? "text/html" : request.args?.format === "jpeg" ? "image/jpeg" : "image/png";
  return [{ path, name: path.split(/[/\\]/).at(-1)!, mimeType }];
}
