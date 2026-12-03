import type { EventSourceService, Invocation } from "@nexum-hub/sdk";
import { MobileError } from "../core/errors.js";
import type { MobileService } from "./service.js";
import type { RegisterMethod } from "./android-methods.js";
import { AndroidStreamingService } from "../streaming/session.js";

/** Root creates this once with the actual ExtensionHost event service and signal. */
export function createManagedStreamingService(events: EventSourceService | undefined, signal: AbortSignal): AndroidStreamingService {
  return new AndroidStreamingService({ events, signal });
}
export function registerStreamingMethods(register: RegisterMethod, service: MobileService, streams: AndroidStreamingService): void {
  const connectionId = { type: "string", minLength: 1, maxLength: 1024 };
  const streamId = { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" };
  const schema = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
  const session = (input: { connectionId: string }, access: string, call: Invocation) => service.session(input.connectionId, access, call);
  register("streaming.start", "准备最长30秒的自有屏幕流，等待手机系统授权；此结果不代表已采集媒体。",
    schema({ connectionId, video: { const: true }, audio: { type: "boolean" }, durationMs: { type: "integer", minimum: 1000, maximum: 30000 },
      maxFrameRate: { type: "integer", minimum: 1, maximum: 30 }, retainVideo: { type: "boolean" }, retainAudio: { type: "boolean" } }, ["connectionId", "video"]),
    (input, call) => {
      if (!call.events) throw new MobileError("MOBILE_CAPABILITY_UNAVAILABLE", "Managed streaming requires current event-source discovery and authorization.");
      return streams.start(session(input, "streaming.write", call), {
        video: input.video, audio: input.audio, durationMs: input.durationMs, maxFrameRate: input.maxFrameRate,
        retainVideo: input.retainVideo, retainAudio: input.retainAudio,
      }, service.context(call), { resources: call.resources, consumer: call.events });
    });
  register("streaming.status", "读取本会话流状态、编解码统计和实际关闭证据，不返回SDP或媒体正文。",
    schema({ connectionId, streamId }), (input, call) => streams.status(session(input, "streaming.read", call), input.streamId, service.context(call)));
  register("streaming.stop", "停止本次拥有的原生与Node媒体资源，清理未确认时保留待清理状态。",
    schema({ connectionId, streamId, discardData: { type: "boolean" } }, ["connectionId", "streamId"]),
    (input, call) => streams.stop(session(input, "streaming.write", call), input.streamId, { discardData: input.discardData }, service.context(call)));
  for (const [name, enabled] of [["enable", true], ["disable", false]] as const)
    register(`streaming.audio.${name}`, enabled ? "开启本次已协商的实际音轨；未协商时需要新建流。" : "停止本次音轨的实际录音与播放。",
      schema({ connectionId, streamId }), (input, call) => streams.audio(session(input, "streaming.audio", call), input.streamId, enabled, service.context(call)));
  for (const kind of ["video", "audio"] as const)
    register(kind === "video" ? "streaming.video" : "streaming.audio.data",
      kind === "video" ? "以原生文件交付显式保留的VP8 IVF码流；不是WebM或MP4。" : "以原生文件交付显式保留的8kHz单声道PCM16 WAV音频。",
      schema({ connectionId, streamId }), async (input, call) => {
        const current = session(input, kind === "audio" ? "streaming.audio" : "streaming.read", call);
        const budget = await call.storage.reserve(kind === "video" ? 32 * 1024 * 1024 : 1024 * 1024 + 44);
        try {
          const file = streams.file(current, input.streamId, kind, service.context(call));
          return call.output.file({ data: file.data, mimeType: file.mimeType, name: kind === "video" ? "nexum-stream.ivf" : "nexum-stream.wav" });
        } finally { budget.release(); }
      });
}
