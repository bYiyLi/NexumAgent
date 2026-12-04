import type { Invocation, MethodDefinition } from "@nexum-hub/sdk";
import { MobileKnowledgeService } from "../client/knowledge-service.js";
import type { MobileService } from "./service.js";
import type { RegisterMethod } from "./android-methods.js";

export function registerKnowledgeMethods(
  register: RegisterMethod,
  service: MobileService,
  knowledge: MobileKnowledgeService,
  methods: Readonly<Record<string, MethodDefinition>>,
) {
  const identifier = {
    type: "string",
    minLength: 1,
    maxLength: 255,
    pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$",
  };
  const connectionId = { type: "string", minLength: 1, maxLength: 1024 };
  const recordingId = { type: "string", minLength: 1, maxLength: 64 };
  const schema = (
    properties: Record<string, unknown>,
    required = Object.keys(properties),
  ) => ({ type: "object", properties, required, additionalProperties: false });
  const target = (
    input: { connectionId: string },
    access: string,
    call: Invocation,
  ) => service.session(input.connectionId, access, call);
  register(
    "appCards.load",
    "按当前前台 App 读取用户覆盖、显式远程来源或官方 App Card，保留来源、版本摘要与不可信资料标记。",
    schema({ connectionId }),
    (input, call) =>
      knowledge.appCard(target(input, "read", call), service.context(call)),
  );
  register(
    "memory.list",
    "读取指定 App 的非敏感操作经验。",
    schema({ appId: identifier }),
    (input, call) => knowledge.memoryList(input, service.context(call)),
    ["path"],
  );
  register(
    "memory.save",
    "保存调用方明确确认已验证且非敏感的操作摘要。",
    schema({
      appId: identifier,
      key: identifier,
      summary: { type: "string", minLength: 1, maxLength: 4096 },
      verified: { const: true },
      sensitivity: { const: "non-sensitive" },
    }),
    (input, call) => knowledge.memorySave(input, service.context(call)),
    ["path"],
  );
  register(
    "memory.remove",
    "删除指定 App 的一条已保存操作经验。",
    schema({ appId: identifier, key: identifier }),
    (input, call) => knowledge.memoryRemove(input, service.context(call)),
    ["path"],
  );
  register(
    "credentials.inputField",
    "从当前获准 App 级凭据文件读取一个字段，直接输入到同一 App 的设备控件，仅返回状态。",
    schema({
      connectionId,
      appId: identifier,
      credentialsPath: { type: "string", minLength: 1, maxLength: 4096 },
      field: { enum: ["username", "password", "otp"] },
    }),
    (input, call) =>
      knowledge.credential(
        target(input, "credentials.input", call),
        {
          appId: input.appId,
          credentialsPath: input.credentialsPath,
          field: input.field,
        },
        service.context(call),
      ),
  );
  register(
    "recordings.start",
    "开始有界内存动作录制，截图需显式开启。",
    schema(
      {
        connectionId,
        includeScreenshots: { type: "boolean" },
        maxSteps: { type: "integer", minimum: 1, maximum: 1000 },
      },
      ["connectionId"],
    ),
    (input, call) =>
      knowledge.start(
        target(input, "recording.write", call),
        {
          includeScreenshots: input.includeScreenshots,
          maxSteps: input.maxSteps,
        },
        service.context(call),
      ),
  );
  const actionNames = [
    "tap",
    "swipe",
    "longPress",
    "doubleTap",
    "scroll",
    "type",
    "pressKey",
    "clearInput",
    "global",
  ];
  const actions = actionNames.map((name) => {
    const existing = methods[`actions.${name}`]!.inputSchema as {
      properties: Record<string, unknown>;
      required: string[];
    };
    const { connectionId: _connection, ...properties } = existing.properties;
    return schema({ type: { const: name }, ...properties }, [
      "type",
      ...existing.required.filter((key) => key !== "connectionId"),
    ]);
  });
  register(
    "recordings.step",
    "录制一次动作及前后状态。保存普通输入文本需要显式声明非敏感，密码控件拒绝录制。",
    schema(
      {
        connectionId,
        recordingId,
        action: { oneOf: actions },
        retainNonSensitiveText: { type: "boolean" },
      },
      ["connectionId", "recordingId", "action"],
    ),
    (input, call) =>
      knowledge.step(
        target(input, "recording.write", call),
        {
          recordingId: input.recordingId,
          action: input.action,
          retainNonSensitiveText: input.retainNonSensitiveText,
        },
        service.context(call),
      ),
  );
  register(
    "recordings.list",
    "列出当前会话的内存动作录制，截图仅返回元数据。",
    schema({ connectionId }),
    (input, call) =>
      knowledge.list(
        target(input, "recording.read", call),
        service.context(call),
      ),
  );
  register(
    "recordings.get",
    "读取录制动作、状态指纹与回执，截图仅返回元数据。",
    schema({ connectionId, recordingId }),
    (input, call) =>
      knowledge.get(
        target(input, "recording.read", call),
        input.recordingId,
        service.context(call),
      ),
  );
  register(
    "recordings.stop",
    "停止当前动作录制并保留有界内存记录。",
    schema({ connectionId, recordingId }),
    (input, call) =>
      knowledge.stop(
        target(input, "recording.write", call),
        input.recordingId,
        service.context(call),
      ),
  );
  register(
    "recordings.delete",
    "释放当前会话的一份内存录制。",
    schema({ connectionId, recordingId }),
    (input, call) =>
      knowledge.remove(
        target(input, "recording.delete", call),
        input.recordingId,
        service.context(call),
      ),
  );
  register(
    "recordings.screenshot",
    "以 Nexum 原生图片结果交付显式保留的录制截图。",
    schema({
      connectionId,
      recordingId,
      stepIndex: { type: "integer", minimum: 0, maximum: 999 },
    }),
    (input, call) => {
      const media = knowledge.screenshot(
        target(input, "recording.screenshot", call),
        input,
        service.context(call),
      );
      return call.output.image({ data: media.data, mimeType: media.mimeType });
    },
  );
  register(
    "macros.replay",
    "重新观察并核对每步前后状态后回放本会话录制，未知效果立即停止。",
    schema({ connectionId, recordingId }),
    (input, call) =>
      knowledge.replay(
        target(input, "macro.replay", call),
        input.recordingId,
        service.context(call),
      ),
  );
}
