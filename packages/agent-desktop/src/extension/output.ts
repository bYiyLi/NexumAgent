import { open } from "node:fs/promises";
import { constants } from "node:fs";
import type { Invocation } from "@nexum-hub/sdk";
import type { CommandResult } from "../native/protocol.js";
import type { CommandPaths } from "./paths.js";

const sizeLimit = 32 * 1024 * 1024;
const fileTypes: Record<string, string> = {
  png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg",
};

async function readOwnFile(name: string): Promise<Buffer | undefined> {
  const file = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > sizeLimit) throw new Error("Desktop output exceeds the managed file limit");
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (bytesRead === 0) throw new Error("Desktop artifact changed while reading");
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error("Desktop artifact changed while reading");
    return buffer;
  } finally {
    await file.close();
  }
}

export async function deliver(result: CommandResult, call: Invocation, paths: CommandPaths) {
  if (result.kind === "passthrough") {
    throw new Error("Unexpected Desktop passthrough output");
  }
  const { envelope } = result;
  const data = envelope.data;
  const content = [];
  const nativeImage = data?.value;
  if (envelope.ok && envelope.command === "native" && nativeImage && typeof nativeImage === "object"
      && "data" in nativeImage && nativeImage.data instanceof Uint8Array && "format" in nativeImage) {
    const format = nativeImage.format;
    const mimeType = format === 0 ? "image/png" : format === 1 ? "image/jpeg" : undefined;
    if (!mimeType) throw new Error("Unsupported native Desktop image format");
    content.push(call.output.image({ data: nativeImage.data, mimeType, name: "desktop." + (format === 0 ? "png" : "jpg") }));
    const { data: bytes, ...metadata } = nativeImage;
    data!.value = metadata;
  }
  const observations = [{ command: envelope.command, ok: envelope.ok, data }];
  if (envelope.command === "batch" && Array.isArray(data?.results)) {
    observations.push(...data.results as typeof observations);
  }
  for (const observation of observations) {
    const imageData = observation.data;
    if (!observation.ok || observation.command !== "screenshot" || !imageData
        || typeof imageData.data !== "string" || typeof imageData.format !== "string") continue;
    const mimeType = fileTypes[imageData.format];
    if (!mimeType || imageData.data.length > 4 * Math.ceil(sizeLimit / 3)) throw new Error("Unsupported Desktop screenshot payload");
    const image = Buffer.from(imageData.data, "base64");
    content.push(call.output.image({ data: image, mimeType, name: "desktop." + imageData.format }));
    delete imageData.data;
  }
  const artifacts = paths.artifacts?.filter(item => item.batchIndex === undefined ? envelope.ok
    : Array.isArray(data?.results) && data.results.some(entry => entry?.index === item.batchIndex && entry?.ok));
  const topArtifact = envelope.ok ? paths.artifact : undefined;
  for (const [path, name, mimeType] of [
    [topArtifact?.path, topArtifact?.name, topArtifact?.mimeType],
    [paths.debug, "visual-debug.html", "text/html"],
    [paths.trace, "trace.jsonl", "application/jsonl"],
    ...(artifacts ?? []).map(item => [item.path, item.name, item.mimeType] as const),
  ] as const) {
    if (!path || !mimeType) continue;
    const bytes = await readOwnFile(path);
    if (bytes) {
      const source = { data: bytes, mimeType, name };
      content.push(mimeType.startsWith("image/") ? call.output.image(source) : call.output.file(source));
    }
    if (data?.path === path) delete data.path;
  }
  return content.length
    ? call.output.result({ content, structuredContent: result })
    : result;
}
