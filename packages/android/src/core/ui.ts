import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { assertActive, callSignal, MobileError } from "./errors.js";
import type {
  ActionReceipt,
  MobileCallContext,
  MobileSession,
  NodeReference,
  ScreenObservation,
  UINode,
} from "./types.js";

export interface UIFindInput {
  text?: string;
  resourceId?: string;
  exact?: boolean;
}
export interface UINodeReference extends NodeReference {
  node: UINode;
}
export interface ScrollUntilInput extends UIFindInput {
  direction: "up" | "down" | "left" | "right";
  maxScrolls?: number;
  timeoutMs?: number;
}
export interface ScrollUntilResult extends UINodeReference {
  scrolls: number;
}
export interface ScrollControl {
  observe(context?: MobileCallContext): Promise<ScreenObservation>;
  scroll(
    direction: ScrollUntilInput["direction"],
    context?: MobileCallContext,
  ): Promise<ActionReceipt>;
}

function validateSelector(input: UIFindInput): void {
  if (
    !input ||
    typeof input !== "object" ||
    (input.text === undefined && input.resourceId === undefined) ||
    (input.text !== undefined &&
      (typeof input.text !== "string" || input.text.length > 4096)) ||
    (input.resourceId !== undefined &&
      (typeof input.resourceId !== "string" ||
        !input.resourceId ||
        input.resourceId.length > 4096)) ||
    (input.exact !== undefined && typeof input.exact !== "boolean")
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Specify a bounded text or resourceId selector.",
    );
  }
}
function visible(node: UINode, observation: ScreenObservation): boolean {
  const bounds = node.bounds;
  return (
    node.visible === true &&
    node.enabled !== false &&
    bounds !== undefined &&
    bounds.width > 0 &&
    bounds.height > 0 &&
    bounds.x < observation.display.width &&
    bounds.y < observation.display.height &&
    bounds.x + bounds.width > 0 &&
    bounds.y + bounds.height > 0
  );
}
function matches(node: UINode, input: UIFindInput): boolean {
  const textMatches = () => {
    if (node.password || node.native?.password === true) return false;
    const value = node.text ?? node.label ?? "";
    return input.exact === false
      ? value.includes(input.text!)
      : value === input.text;
  };
  return (
    (input.text === undefined || textMatches()) &&
    (input.resourceId === undefined || node.resourceId === input.resourceId)
  );
}
export function findNodesInObservation(
  observation: ScreenObservation,
  input: UIFindInput,
): UINodeReference[] {
  validateSelector(input);
  const result: UINodeReference[] = [];
  const visit = (nodes: UINode[]) => {
    for (const node of nodes) {
      if (visible(node, observation) && matches(node, input))
        result.push({
          nodeId: node.id,
          observationId: observation.observationId,
          node: structuredClone(node),
        });
      visit(node.children);
    }
  };
  visit(observation.tree);
  return result;
}
function unique(nodes: UINodeReference[]): UINodeReference {
  if (nodes.length !== 1)
    throw new MobileError(
      nodes.length ? "MOBILE_AMBIGUOUS_TARGET" : "MOBILE_NODE_NOT_FOUND",
      "The selector must match one visible enabled node.",
    );
  return nodes[0]!;
}
export async function findNodes(
  control: Pick<MobileSession, "observe">,
  input: UIFindInput,
  context?: MobileCallContext,
): Promise<UINodeReference[]> {
  validateSelector(input);
  assertActive(context);
  const observation = await control.observe(context);
  assertActive(context);
  const matches = findNodesInObservation(observation, input);
  assertActive(context);
  return matches;
}
export async function findNode(
  control: Pick<MobileSession, "observe">,
  input: UIFindInput,
  context?: MobileCallContext,
): Promise<UINodeReference> {
  return unique(await findNodes(control, input, context));
}
export async function tapText(
  control: Pick<MobileSession, "observe" | "tapNode">,
  input: { text: string; exact?: boolean },
  context?: MobileCallContext,
): Promise<ActionReceipt> {
  validateSelector(input);
  assertActive(context);
  const observation = await control.observe(context);
  assertActive(context);
  const selected = unique(findNodesInObservation(observation, input));
  const ancestors: UINode[] = [];
  const locate = (nodes: UINode[], path: UINode[]): boolean => {
    for (const node of nodes) {
      if (node.id === selected.nodeId) {
        ancestors.push(...path, node);
        return true;
      }
      if (locate(node.children, [...path, node])) return true;
    }
    return false;
  };
  locate(observation.tree, []);
  const target = ancestors
    .reverse()
    .find((node) => node.clickable === true && visible(node, observation));
  if (!target)
    throw new MobileError(
      "MOBILE_INVALID_TARGET",
      "The matched text has no visible enabled clickable target.",
    );
  return await control.tapNode(
    { nodeId: target.id, observationId: observation.observationId },
    context,
  );
}
function fingerprint(observation: ScreenObservation): string {
  const facts = (nodes: UINode[]): unknown[] =>
    nodes
      .filter((node) => node.visible === true)
      .map((node) => ({
        resourceId: node.resourceId,
        className: node.className,
        text:
          node.password || node.native?.password === true
            ? undefined
            : node.text,
        label:
          node.password || node.native?.password === true
            ? undefined
            : node.label,
        bounds: node.bounds,
        checked: node.checked,
        selected: node.selected,
        children: facts(node.children),
      }));
  return createHash("sha256")
    .update(
      JSON.stringify({
        app: observation.foregroundApp?.id,
        display: observation.display,
        tree: facts(observation.tree),
      }),
    )
    .digest("hex");
}

/** Call inside the driver's device write lock, using its unlocked observation/scroll primitives. */
export async function scrollUntil(
  control: ScrollControl,
  input: ScrollUntilInput,
  context?: MobileCallContext,
): Promise<ScrollUntilResult> {
  validateSelector(input);
  const maxScrolls = input.maxScrolls ?? 10;
  const timeoutMs = input.timeoutMs ?? 15000;
  if (
    !["up", "down", "left", "right"].includes(input.direction) ||
    !Number.isSafeInteger(maxScrolls) ||
    maxScrolls < 0 ||
    maxScrolls > 50 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60000
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Scroll search requires a direction and bounded scroll/time budgets.",
    );
  }
  assertActive(context);
  const deadline = Math.min(
    context?.deadline ?? Infinity,
    Date.now() + timeoutMs,
  );
  const call = {
    ...context,
    deadline,
    signal: callSignal({ ...context, deadline }),
  };
  let scrolls = 0;
  let stagnant = 0;
  let actionPending = false;
  const check = () => {
    assertActive(context);
    if (Date.now() >= deadline || call.signal.aborted)
      throw new MobileError(
        "MOBILE_SCROLL_BUDGET_EXCEEDED",
        "The scroll search reached its deadline.",
        { effect: scrolls ? "unknown" : "no_effect" },
      );
  };
  try {
    let observation = await control.observe(call);
    const appId = observation.foregroundApp?.id;
    if (!appId)
      throw new MobileError(
        "MOBILE_FOREGROUND_APP_UNKNOWN",
        "The scroll search requires a confirmed foreground app.",
      );
    const checkApp = (view: ScreenObservation) => {
      if (!view.foregroundApp?.id || view.foregroundApp.id !== appId)
        throw new MobileError(
          "MOBILE_FOREGROUND_APP_CHANGED",
          "The foreground app changed during scroll search.",
          { effect: scrolls ? "unknown" : "no_effect" },
        );
    };
    while (true) {
      check();
      checkApp(observation);
      const found = findNodesInObservation(observation, input);
      if (found.length) {
        const result = { ...unique(found), scrolls };
        check();
        return result;
      }
      if (scrolls >= maxScrolls)
        throw new MobileError(
          "MOBILE_NODE_NOT_FOUND",
          "The target was not found within the scroll budget.",
          { effect: scrolls ? "unknown" : "no_effect" },
        );
      observation = await control.observe(call);
      check();
      checkApp(observation);
      const fresh = findNodesInObservation(observation, input);
      if (fresh.length) return { ...unique(fresh), scrolls };
      const before = fingerprint(observation);
      actionPending = true;
      const receipt = await control.scroll(input.direction, call);
      actionPending = false;
      scrolls++;
      if (receipt.status !== "completed")
        throw new MobileError(
          receipt.error?.code ?? "MOBILE_ACTION_EFFECT_UNKNOWN",
          "The scroll request did not complete. Observe before continuing.",
          { effect: receipt.effect },
        );
      const settleDeadline = Math.min(deadline, Date.now() + 300);
      do {
        check();
        observation = await control.observe(call);
        check();
        checkApp(observation);
        if (fingerprint(observation) !== before || Date.now() >= settleDeadline)
          break;
        await delay(Math.min(100, settleDeadline - Date.now()), undefined, {
          signal: call.signal,
        });
      } while (true);
      stagnant = fingerprint(observation) === before ? stagnant + 1 : 0;
      if (stagnant >= 2)
        throw new MobileError(
          "MOBILE_SCROLL_STALLED",
          "The interface did not change after two completed scrolls.",
          { effect: "unknown" },
        );
    }
  } catch (error) {
    if (
      (scrolls || (actionPending && !(error instanceof MobileError))) &&
      (!(error instanceof MobileError) || error.effect === "no_effect")
    ) {
      throw new MobileError(
        error instanceof MobileError ? error.code : "MOBILE_SCROLL_INTERRUPTED",
        "The scroll search ended after a dispatched action. Observe before continuing.",
        { effect: "unknown", cause: error },
      );
    }
    throw error;
  }
}
