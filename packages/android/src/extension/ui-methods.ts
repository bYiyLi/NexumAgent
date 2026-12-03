import { MobileError } from "../core/errors.js";
import {
  findNode,
  findNodes,
  tapText,
  type ScrollUntilInput,
  type ScrollUntilResult,
} from "../core/ui.js";
import type { MobileCallContext, MobileSession } from "../core/types.js";
import type { RegisterMethod } from "./android-methods.js";
import type { MobileService } from "./service.js";

export function registerUIMethods(
  register: RegisterMethod,
  service: MobileService,
) {
  const selector = {
    text: { type: "string", maxLength: 4096 },
    resourceId: { type: "string", minLength: 1, maxLength: 4096 },
    exact: { type: "boolean" },
  };
  const schema = (
    properties: Record<string, unknown>,
    required: string[] = [],
    selectable = true,
  ) => ({
    type: "object",
    properties: {
      connectionId: { type: "string", minLength: 1, maxLength: 1024 },
      ...properties,
    },
    required: ["connectionId", ...required],
    additionalProperties: false,
    ...(selectable
      ? {
          anyOf: [
            { properties: { text: selector.text }, required: ["text"] },
            {
              properties: { resourceId: selector.resourceId },
              required: ["resourceId"],
            },
          ],
        }
      : {}),
  });
  register(
    "ui.find",
    "从当前观察匹配唯一可见且启用的 UI 节点。",
    schema(selector),
    (input, call) =>
      findNode(
        service.session(input.connectionId, "read", call),
        input,
        service.context(call),
      ),
  );
  register(
    "ui.findNodes",
    "读取当前观察中匹配的可见且启用的 UI 节点，可返回空数组。",
    schema(selector),
    (input, call) =>
      findNodes(
        service.session(input.connectionId, "read", call),
        input,
        service.context(call),
      ),
  );
  register(
    "ui.tapText",
    "观察后点击唯一匹配文字的可点击节点，过期引用会被拒绝。",
    schema({ text: selector.text, exact: selector.exact }, ["text"], false),
    (input, call) =>
      tapText(
        service.session(input.connectionId, "write", call),
        input,
        service.context(call),
      ),
  );
  register(
    "ui.scrollUntil",
    "在有限次数和期限内滚动寻找唯一目标，停滞、取消或未知动作结果时停止。",
    schema(
      {
        ...selector,
        direction: { enum: ["up", "down", "left", "right"] },
        maxScrolls: { type: "integer", minimum: 0, maximum: 50 },
        timeoutMs: { type: "integer", minimum: 1, maximum: 60000 },
      },
      ["direction"],
    ),
    (input, call) => {
      const session = service.session(
        input.connectionId,
        "write",
        call,
      ) as MobileSession & {
        scrollUntil?: (
          input: ScrollUntilInput,
          context?: MobileCallContext,
        ) => Promise<ScrollUntilResult>;
      };
      if (typeof session.scrollUntil !== "function")
        throw new MobileError(
          "MOBILE_CAPABILITY_UNAVAILABLE",
          "The current driver does not expose atomic scroll search.",
        );
      return session.scrollUntil(input, service.context(call));
    },
  );
}
