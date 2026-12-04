import type { Invocation, EventTypeDefinition } from "@nexum-hub/sdk";
import type { RegisterMethod } from "./android-methods.js";
import type { MobileService } from "./service.js";
import {
  AndroidSmsService,
  type SmsConsentRegistration,
} from "../sms/actions.js";

/** Root merges these immutable metadata definitions into the Android factory catalog. */
export const androidSmsEventTypes: Readonly<Record<string, EventTypeDefinition>> = Object.freeze({
  "sms.received": {
    description: "已启用网关收到 Android 系统短信广播，仅包含实际分段数量。",
    schemaDialect: "draft7",
    inputSchema: {type: "object", properties: {partCount: {type: "integer", minimum: 1, maximum: 2147483647}}, required: ["partCount"], additionalProperties: false},
  },
  "sms.sendStateChanged": {
    description: "自有短信的实际发送回调与送达报告计数，不包含号码或正文。",
    schemaDialect: "draft7",
    inputSchema: {type: "object", properties: {
      messageId: {type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"},
      state: {enum: ["dispatch_committed", "unknown", "sent", "failed", "delivery_report_received"]},
      partCount: {type: "integer", minimum: 1, maximum: 10},
      sentPartCount: {type: "integer", minimum: 0, maximum: 10},
      failedPartCount: {type: "integer", minimum: 0, maximum: 10},
      deliveryReportCount: {type: "integer", minimum: 0, maximum: 10},
    }, required: ["messageId", "state", "partCount", "sentPartCount", "failedPartCount", "deliveryReportCount"], additionalProperties: false},
  },
});

/** Every protected action remains in the caller's live Invocation and owns its consent resource. */
export function registerSmsMethods(
  register: RegisterMethod,
  service: MobileService,
  sms = new AndroidSmsService(),
) {
  const connectionId = { type: "string", minLength: 1, maxLength: 1024 };
  const id = { type: "string", pattern: "^[1-9][0-9]{0,18}$", maxLength: 19 };
  const schema = (
    properties: Record<string, unknown>,
    required: string[] = [],
  ) => ({
    type: "object",
    properties: { connectionId, ...properties },
    required: ["connectionId", ...required],
    additionalProperties: false,
  });
  const target = (
    input: { connectionId: string },
    access: string,
    call: Invocation,
  ) => service.session(input.connectionId, access, call);
  const consent =
    (call: Invocation): SmsConsentRegistration =>
    async (resource) => {
      const reference = await call.resources.register({
        kind: "android.sms-confirmation",
        value: resource,
      });
      resource.bindReporter((details) => reference.report(details));
    };
  register(
    "sms.capabilities",
    "探测短信硬件、订阅、权限、默认关闭的本机网关及设备域确认能力，不读取号码或正文。",
    schema({}),
    (input, call) =>
      sms.capabilities(
        target(input, "sms.capabilities", call),
        service.context(call),
      ),
    ["connection", "url"],
  );
  register(
    "sms.send",
    "从获准短信引用读取固定收件人和内容，在手机本机确认与系统认证后发送一次；派发未知时不自动重试。",
    schema(
      {
        credentialRef: {
          type: "string",
          pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
          maxLength: 128,
        },
        subscriptionId: { type: "integer", minimum: 0, maximum: 2147483647 },
        deliveryReport: { type: "boolean" },
      },
      ["credentialRef", "subscriptionId"],
    ),
    (input, call) =>
      sms.send(
        target(input, "sms.send", call),
        {
          credentialRef: input.credentialRef,
          subscriptionId: input.subscriptionId,
          ...(input.deliveryReport === undefined
            ? {}
            : { deliveryReport: input.deliveryReport }),
        },
        service.context(call),
        consent(call),
      ),
    ["connection", "url", "path", "resource"],
  );
  register(
    "sms.status",
    "读取 Nexum Link 自有短信派发回执元数据；发送回调与送达报告分别记录，不返回号码或正文。",
    schema(
      {
        messageId: {
          type: "string",
          pattern:
            "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
        },
      },
      ["messageId"],
    ),
    (input, call) =>
      sms.status(
        target(input, "sms.status", call),
        { messageId: input.messageId },
        service.context(call),
      ),
    ["connection", "url", "resource"],
  );
  register(
    "sms.messages.list",
    "经本机逐次确认读取有界短信页，以原生 JSON 文件结果交付敏感内容，普通回执不包含号码或正文。",
    schema({
      box: { enum: ["inbox", "sent", "draft", "all"] },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      beforeId: id,
    }),
    async (input, call) => {
      const { connectionId: _, ...query } = input;
      const file = await sms.listMessages(
        target(input, "sms.read", call),
        query,
        service.context(call),
        consent(call),
      );
      return call.output.file({
        data: file.data,
        mimeType: file.mimeType,
        name: file.name,
      });
    },
    ["connection", "url", "resource"],
  );
  register(
    "sms.messages.get",
    "经本机逐次确认读取一个固定短信 ID，以原生文件结果交付；不扩大为其他消息或普通日志。",
    schema({ messageId: id }, ["messageId"]),
    async (input, call) => {
      const file = await sms.getMessage(
        target(input, "sms.read", call),
        { messageId: input.messageId },
        service.context(call),
        consent(call),
      );
      return call.output.file({
        data: file.data,
        mimeType: file.mimeType,
        name: file.name,
      });
    },
    ["connection", "url", "resource"],
  );
}
