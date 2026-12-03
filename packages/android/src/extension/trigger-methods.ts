import type { Invocation } from "@nexum-hub/sdk";
import {
  triggerDeviceEventTypes,
  type TriggerRuleInput,
} from "../triggers/model.js";
import type { RegisterMethod } from "./android-methods.js";

export interface TriggerConnectionInput {
  connectionId: string;
}
export interface TriggerRuleIdentifierInput extends TriggerConnectionInput {
  ruleId: string;
}

/** Current Invocation and actual publisher ownership stay in the application service. */
export interface AndroidTriggerMethodService {
  triggerCatalog(input: TriggerConnectionInput, call: Invocation): unknown;
  triggerStatus(input: TriggerConnectionInput, call: Invocation): unknown;
  listTriggerRules(input: TriggerConnectionInput, call: Invocation): unknown;
  getTriggerRule(input: TriggerRuleIdentifierInput, call: Invocation): unknown;
  saveTriggerRule(
    input: TriggerConnectionInput & { rule: TriggerRuleInput },
    call: Invocation,
  ): unknown;
  deleteTriggerRule(
    input: TriggerRuleIdentifierInput,
    call: Invocation,
  ): unknown;
  setTriggerRuleEnabled(
    input: TriggerRuleIdentifierInput & { enabled: boolean },
    call: Invocation,
  ): unknown;
  testTriggerRule(input: TriggerRuleIdentifierInput, call: Invocation): unknown;
  listTriggerRuns(
    input: TriggerConnectionInput & { limit?: number; ruleId?: string },
    call: Invocation,
  ): unknown;
  deleteTriggerRun(
    input: TriggerConnectionInput & { runId: string },
    call: Invocation,
  ): unknown;
  clearTriggerRuns(input: TriggerConnectionInput, call: Invocation): unknown;
}

const uuid = {
  type: "string",
  minLength: 36,
  maxLength: 36,
  pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$",
};
const permissions = ["connection", "path", "resource"] as const;
const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const schema = (
  properties: Record<string, unknown> = {},
  required = Object.keys(properties),
) =>
  object(
    {
      connectionId: { type: "string", minLength: 1, maxLength: 1024 },
      ...properties,
    },
    ["connectionId", ...required],
  );
const configuration = {
  oneOf: [
    object({ eventType: { enum: [...triggerDeviceEventTypes] } }),
    object({
      eventType: {
        enum: [
          "app.entered",
          "app.exited",
          "notification.posted",
          "notification.removed",
        ],
      },
      appId: {
        type: "string",
        minLength: 1,
        maxLength: 255,
        pattern: "^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)*$",
      },
    }),
  ],
};
const rule = object(
  {
    id: uuid,
    name: { type: "string", minLength: 1, maxLength: 128 },
    source: { const: "device.event" },
    promptTemplate: { type: "string", minLength: 1, maxLength: 4096 },
    config: configuration,
  },
  ["name", "source", "promptTemplate", "config"],
);

/** Declare implemented rule/history operations without starting resources while cold. */
export function registerTriggerMethods(
  register: RegisterMethod,
  service: AndroidTriggerMethodService,
): void {
  register(
    "triggers.catalog",
    "读取当前设备事件规则目录、能力限制及显式激活要求。",
    schema(),
    (input, call) =>
      service.triggerCatalog({ connectionId: input.connectionId }, call),
    permissions,
  );
  register(
    "triggers.status",
    "读取本设备规则与历史状态；配置启用不等于后台已激活。",
    schema(),
    (input, call) =>
      service.triggerStatus({ connectionId: input.connectionId }, call),
    permissions,
  );
  register(
    "triggers.rules.list",
    "读取当前获准设备的有界规则配置，不自动恢复后台执行。",
    schema(),
    (input, call) =>
      service.listTriggerRules({ connectionId: input.connectionId }, call),
    permissions,
  );
  register(
    "triggers.rules.get",
    "读取一个明确规则及其修订和启用意图。",
    schema({ ruleId: uuid }),
    (input, call) =>
      service.getTriggerRule(
        { connectionId: input.connectionId, ruleId: input.ruleId },
        call,
      ),
    permissions,
  );
  register(
    "triggers.rules.save",
    "保存有限设备事件规则；新增或修改后默认停用，操作说明不执行为代码。",
    schema({ rule }),
    (input, call) =>
      service.saveTriggerRule(
        { connectionId: input.connectionId, rule: input.rule },
        call,
      ),
    permissions,
  );
  register(
    "triggers.rules.delete",
    "删除已停止且无未结算输出的规则，不移用其他来源的授权。",
    schema({ ruleId: uuid }),
    (input, call) =>
      service.deleteTriggerRule(
        { connectionId: input.connectionId, ruleId: input.ruleId },
        call,
      ),
    permissions,
  );
  register(
    "triggers.rules.setEnabled",
    "显式启停本次规则；后台来源需当前授权，修订变化后需重新绑定 Goal。",
    schema({ ruleId: uuid, enabled: { type: "boolean" } }),
    (input, call) =>
      service.setTriggerRuleEnabled(
        {
          connectionId: input.connectionId,
          ruleId: input.ruleId,
          enabled: input.enabled,
        },
        call,
      ),
    permissions,
  );
  register(
    "triggers.rules.test",
    "校验当前规则并记录配置测试，不伪造设备事件或启动 Run。",
    schema({ ruleId: uuid }),
    (input, call) =>
      service.testTriggerRule(
        { connectionId: input.connectionId, ruleId: input.ruleId },
        call,
      ),
    permissions,
  );
  register(
    "triggers.runs.list",
    "读取本设备的有界触发历史，可按规则筛选；接受回执不表示业务完成。",
    schema(
      { limit: { type: "integer", minimum: 1, maximum: 512 }, ruleId: uuid },
      [],
    ),
    (input, call) =>
      service.listTriggerRuns(
        {
          connectionId: input.connectionId,
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.ruleId === undefined ? {} : { ruleId: input.ruleId }),
        },
        call,
      ),
    permissions,
  );
  register(
    "triggers.runs.delete",
    "删除一条可清理的触发历史，保留尚未结算的事实和序列。",
    schema({ runId: uuid }),
    (input, call) =>
      service.deleteTriggerRun(
        { connectionId: input.connectionId, runId: input.runId },
        call,
      ),
    permissions,
  );
  register(
    "triggers.runs.clear",
    "清理已结算触发历史，不跳过待发布事实或重置水位。",
    schema(),
    (input, call) =>
      service.clearTriggerRuns({ connectionId: input.connectionId }, call),
    permissions,
  );
}
