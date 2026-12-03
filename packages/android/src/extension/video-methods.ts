import type { Invocation } from "@nexum-hub/sdk";
import { VideoRecordingService } from "../recording/video.js";
import type { MobileService } from "./service.js";
import type { RegisterMethod } from "./android-methods.js";

/** Thin transport adapter; ordinary Clients use the same VideoRecordingService. */
export function registerVideoMethods(
  register: RegisterMethod,
  service: MobileService,
  videos: VideoRecordingService,
): void {
  const connectionId = { type: "string", minLength: 1, maxLength: 1024 };
  const recordingId = {
    type: "string",
    minLength: 36,
    maxLength: 36,
    pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$",
  };
  const schema = (
    properties: Record<string, unknown>,
    required = Object.keys(properties),
  ) => ({ type: "object", properties, required, additionalProperties: false });
  const session = (
    input: { connectionId: string },
    access: string,
    call: Invocation,
  ) => service.session(input.connectionId, `recordings.video.${access}`, call);
  register(
    "recordings.video.prepare",
    "准备有界 MP4 录制并返回等待系统授权状态；此结果不代表已开始采集。",
    schema(
      {
        connectionId,
        durationMs: { type: "integer", minimum: 1000, maximum: 30_000 },
        audio: { type: "boolean" },
      },
      ["connectionId"],
    ),
    (input, call) =>
      videos.prepare(
        session(input, "prepare", call),
        { durationMs: input.durationMs, audio: input.audio },
        service.context(call),
        call.resources,
      ),
  );
  for (const action of ["status", "stop", "discard"] as const)
    register(
      `recordings.video.${action}`,
      action === "status"
        ? "读取本会话拥有的视频录制状态与必要元数据。"
        : action === "stop"
          ? "停止本次视频录制，回读编码器与录屏服务状态。"
          : "删除本次视频并等待实际采集、传输和私有文件释放。",
      schema({ connectionId, recordingId }),
      (input, call) =>
        videos[action](
          session(input, action, call),
          input.recordingId,
          service.context(call),
        ),
    );
  register(
    "recordings.video.download",
    "下载本会话已完成的 MP4，校验长度与摘要后通过 Nexum 原生文件结果交付。",
    schema({ connectionId, recordingId }),
    async (input, call) => {
      const recording = session(input, "download", call);
      const budget = await call.storage.reserve(32 * 1024 * 1024);
      try {
        const file = await videos.download(
          recording,
          input.recordingId,
          service.context(call),
        );
        return call.output.file({
          data: file.data,
          mimeType: file.mimeType,
          name: "nexum-recording.mp4",
        });
      } finally {
        budget.release();
      }
    },
  );
}
