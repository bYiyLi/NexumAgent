import { createHash, randomUUID } from "node:crypto";
import { assertActive, MobileError } from "../core/errors.js";
import { verifyState } from "../core/verification.js";
import type {
  ActionReceipt,
  MediaResult,
  MobileAction,
  MobileCallContext,
  MobileSession,
  ScreenObservation,
  UINode,
} from "../core/types.js";
import { assertNonSensitiveSummary } from "../knowledge/memory.js";

export interface RecordedStep {
  action: MobileAction;
  beforeFingerprint: string;
  afterFingerprint?: string;
  startedAt: number;
  completedAt?: number;
  receipt?: ActionReceipt;
  screenshot?: MediaResult;
  errorCode?: string;
}
export interface MobileRecording {
  schemaVersion: 1;
  id: string;
  deviceId: string;
  platform: "android";
  status: "recording" | "stopped" | "failed";
  createdAt: number;
  steps: RecordedStep[];
}

/** Semantic state excludes volatile IDs, generation and raw native metadata. */
export function observationFingerprint(observation: ScreenObservation): string {
  let count = 0;
  const nodes = (items: UINode[], depth: number): unknown[] => {
    if (depth > 128)
      throw new MobileError(
        "MOBILE_OUTPUT_LIMIT",
        "The recording tree exceeds its depth limit.",
      );
    return items.map((node) => {
      if (++count > 20_000)
        throw new MobileError(
          "MOBILE_OUTPUT_LIMIT",
          "The recording tree exceeds its node limit.",
        );
      const password = passwordClassification(node);
      return {
        resourceId: node.resourceId,
        className: node.className,
        role: node.role,
        password: password ?? "unknown",
        text: node.editable || password ? undefined : node.text,
        label: password ? undefined : node.label,
        bounds: node.bounds,
        clickable: node.clickable,
        editable: node.editable,
        enabled: node.enabled,
        visible: node.visible,
        scrollable: node.scrollable,
        selected: node.selected,
        checked: node.checked,
        focused: node.focused,
        children: nodes(node.children, depth + 1),
      };
    });
  };
  const state = {
    app: observation.foregroundApp,
    display: observation.display,
    source: observation.coverage.source,
    tree: nodes(observation.tree, 0),
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(state)).digest("hex")}`;
}

function focusedInputs(observation: ScreenObservation): UINode[] {
  const collect = (nodes: UINode[]): UINode[] =>
    nodes.flatMap((node) => [
      ...(node.focused &&
      node.editable &&
      node.visible !== false &&
      node.enabled !== false
        ? [node]
        : []),
      ...collect(node.children),
    ]);
  return collect(observation.tree);
}

function passwordClassification(node: UINode): boolean | undefined {
  const direct = (node as UINode & { password?: boolean }).password;
  if (direct === true || node.native?.password === true) return true;
  if (direct === false || node.native?.password === false) return false;
  return undefined;
}

function requireRecordableTextTarget(observation: ScreenObservation): void {
  const focused = focusedInputs(observation);
  if (focused.length !== 1 || passwordClassification(focused[0]!) !== false) {
    throw new MobileError(
      "MOBILE_SENSITIVE_RECORDING",
      "Recording text requires one focused editable control with a confirmed non-password classification.",
    );
  }
}

function inputValueMatches(
  before: ScreenObservation,
  after: ScreenObservation,
  action: Extract<MobileAction, { type: "type" | "clearInput" }>,
): boolean {
  const previous = focusedInputs(before);
  const current = focusedInputs(after);
  if (
    previous.length !== 1 ||
    current.length !== 1 ||
    passwordClassification(previous[0]!) !== false ||
    passwordClassification(current[0]!) !== false
  )
    return false;
  const first = previous[0]!,
    last = current[0]!;
  const sameTarget =
    first.resourceId && last.resourceId
      ? first.resourceId === last.resourceId
      : first.className === last.className &&
        JSON.stringify(first.bounds) === JSON.stringify(last.bounds);
  const previousValue = first.showingHintText === true ? "" : first.text;
  const currentValue = last.showingHintText === true ? "" : last.text;
  const expected =
    action.type === "clearInput"
      ? ""
      : action.clearFirst === true
        ? action.text
        : previousValue !== undefined
          ? previousValue + action.text
          : undefined;
  return Boolean(
    sameTarget &&
    expected !== undefined &&
    previousValue !== expected &&
    currentValue === expected,
  );
}

/** Waits for two matching observations after a real change, without another dispatch. */
async function verifiedAfterState(
  session: MobileSession,
  before: ScreenObservation,
  action: MobileAction,
  context?: MobileCallContext,
  expectedFingerprint?: string,
): Promise<ScreenObservation> {
  const beforeFingerprint = observationFingerprint(before);
  let previousFingerprint: string | undefined;
  return await verifyState(
    async (call) => {
      const observation = await session.observe(call);
      assertActive(call);
      return observation;
    },
    (observation) => {
      const fingerprint = observationFingerprint(observation);
      const changed =
        action.type === "type" || action.type === "clearInput"
          ? inputValueMatches(before, observation, action)
          : fingerprint !== beforeFingerprint;
      if (
        !changed ||
        (expectedFingerprint !== undefined &&
          fingerprint !== expectedFingerprint)
      ) {
        previousFingerprint = undefined;
        return false;
      }
      const stable = previousFingerprint === fingerprint;
      previousFingerprint = fingerprint;
      return stable;
    },
    context,
  );
}

function unverifiedFailure(error: unknown): MobileError {
  return new MobileError(
    error instanceof MobileError ? error.code : "MOBILE_VERIFICATION_FAILED",
    "The dispatched Android action could not be verified. Read its actual state before another action.",
    { effect: "unknown", cause: error },
  );
}

function markUnverified(receipt: ActionReceipt, failure: MobileError): void {
  receipt.status = "unknown";
  receipt.effect = "unknown";
  receipt.verification = { matched: false };
  receipt.error = failure.toJSON();
}

function checkAction(action: MobileAction, retainText: boolean): MobileAction {
  const fields: Record<MobileAction["type"], readonly string[]> = {
    tap: ["x", "y", "coordinateUnit"],
    doubleTap: ["x", "y", "coordinateUnit"],
    longPress: ["x", "y", "durationMs", "coordinateUnit"],
    swipe: ["startX", "startY", "endX", "endY", "durationMs", "coordinateUnit"],
    type: ["text", "clearFirst"],
    clearInput: [],
    pressKey: ["key"],
    scroll: ["direction", "distance"],
    global: ["action"],
  };
  if (
    !action ||
    typeof action !== "object" ||
    Object.getPrototypeOf(action) !== Object.prototype
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "The recording action must be a plain data object.",
    );
  }
  const properties = Object.getOwnPropertyDescriptors(action);
  const type = properties.type?.value as MobileAction["type"] | undefined;
  if (
    !type ||
    !Object.hasOwn(fields, type) ||
    Object.keys(properties).some(
      (key) =>
        !("value" in properties[key]!) ||
        (key !== "type" && !fields[type].includes(key)),
    )
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "The recording action contains unsupported fields.",
    );
  }
  for (const [key, property] of Object.entries(properties)) {
    const value = property.value;
    if (
      value !== undefined &&
      !["string", "number", "boolean"].includes(typeof value)
    ) {
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Recording action fields must contain primitive values.",
      );
    }
    if (typeof value === "number" && !Number.isFinite(value))
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Recording action numbers must be finite.",
      );
    if (
      typeof value === "string" &&
      value.length > (key === "text" ? 4096 : 64)
    )
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "A recording action field exceeds its size limit.",
      );
  }
  if (type === "type") {
    if (!retainText)
      throw new MobileError(
        "MOBILE_SENSITIVE_RECORDING",
        "Text retention requires an explicit non-sensitive recording choice.",
      );
    assertNonSensitiveSummary(properties.text?.value as string);
  }
  return structuredClone(action);
}

/** Records explicit action calls in memory. Screenshots require a separate opt-in. */
export class MobileRecorder {
  readonly #session: MobileSession;
  readonly #recording: MobileRecording;
  readonly #maxSteps: number;
  readonly #includeScreenshots: boolean;
  readonly #maxScreenshotBytes: number;
  #screenshotBytes = 0;
  #busy = false;

  constructor(input: {
    session: MobileSession;
    includeScreenshots?: boolean;
    maxSteps?: number;
    maxScreenshotBytes?: number;
  }) {
    this.#session = input.session;
    this.#maxSteps = input.maxSteps ?? 100;
    this.#maxScreenshotBytes = input.maxScreenshotBytes ?? 32 * 1024 * 1024;
    if (
      !Number.isSafeInteger(this.#maxSteps) ||
      this.#maxSteps < 1 ||
      this.#maxSteps > 1000 ||
      !Number.isSafeInteger(this.#maxScreenshotBytes) ||
      this.#maxScreenshotBytes < 1 ||
      this.#maxScreenshotBytes > 128 * 1024 * 1024
    ) {
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Recording limits are outside their supported range.",
      );
    }
    this.#includeScreenshots = input.includeScreenshots === true;
    this.#recording = {
      schemaVersion: 1,
      id: randomUUID(),
      deviceId: input.session.device.id,
      platform: input.session.device.platform,
      status: "recording",
      createdAt: Date.now(),
      steps: [],
    };
  }

  snapshot(): MobileRecording {
    return structuredClone(this.#recording);
  }

  stop(): MobileRecording {
    if (this.#busy)
      throw new MobileError(
        "MOBILE_RECORDER_BUSY",
        "Wait for the current action before stopping the recording.",
      );
    if (this.#recording.status === "recording")
      this.#recording.status = "stopped";
    return this.snapshot();
  }

  async step(
    action: MobileAction,
    input: { retainNonSensitiveText?: boolean } = {},
    context?: MobileCallContext,
  ): Promise<RecordedStep> {
    assertActive(context);
    if (this.#busy)
      throw new MobileError(
        "MOBILE_RECORDER_BUSY",
        "Another recording action is active.",
      );
    if (this.#recording.status !== "recording")
      throw new MobileError(
        "MOBILE_RECORDING_STOPPED",
        "The recording has stopped.",
      );
    if (this.#recording.steps.length >= this.#maxSteps)
      throw new MobileError(
        "MOBILE_OUTPUT_LIMIT",
        "The recording reached its step limit.",
      );
    const selected = checkAction(action, input.retainNonSensitiveText === true);
    context?.authorize?.({
      type: "connection",
      value: this.#session.device.id,
      access: "recording.write",
    });
    this.#busy = true;
    let step: RecordedStep | undefined;
    let actionInvoked = false;
    let stateVerified = false;
    try {
      const before = await this.#session.observe(context);
      if (selected.type === "type" || selected.type === "clearInput")
        requireRecordableTextTarget(before);
      step = {
        action: selected,
        beforeFingerprint: observationFingerprint(before),
        startedAt: Date.now(),
      };
      this.#recording.steps.push(step);
      actionInvoked = true;
      step.receipt = structuredClone(
        await this.#session.act(selected, context),
      );
      if (
        step.receipt.status !== "completed" ||
        step.receipt.effect === "no_effect"
      ) {
        this.#recording.status = "failed";
        return structuredClone(step);
      }
      const after = await verifiedAfterState(
        this.#session,
        before,
        selected,
        context,
      );
      step.afterFingerprint = observationFingerprint(after);
      stateVerified = true;
      step.receipt.effect = "confirmed";
      step.receipt.verification = {
        observationId: after.observationId,
        matched: true,
      };
      if (this.#includeScreenshots) {
        context?.authorize?.({
          type: "connection",
          value: this.#session.device.id,
          access: "recording.screenshot",
        });
        const screenshot = await this.#session.screenshot(context);
        if (
          screenshot.data.byteLength > 8 * 1024 * 1024 ||
          this.#screenshotBytes + screenshot.data.byteLength >
            this.#maxScreenshotBytes
        ) {
          throw new MobileError(
            "MOBILE_OUTPUT_LIMIT",
            "The recording screenshot budget was exceeded.",
          );
        }
        this.#screenshotBytes += screenshot.data.byteLength;
        step.screenshot = structuredClone(screenshot);
      }
      step.completedAt = Date.now();
      return structuredClone(step);
    } catch (error) {
      let failure = error;
      if (actionInvoked && step?.receipt) {
        if (stateVerified) {
          failure = new MobileError(
            error instanceof MobileError
              ? error.code
              : "MOBILE_RECORDING_FAILED",
            "The action was verified, but its recording result could not be retained.",
            { effect: "confirmed", cause: error },
          );
        } else {
          const verificationError = unverifiedFailure(error);
          failure = verificationError;
          markUnverified(step.receipt, verificationError);
        }
      } else if (
        actionInvoked &&
        !(error instanceof MobileError && error.effect === "no_effect")
      ) {
        failure = unverifiedFailure(error);
      }
      if (step) {
        step.errorCode =
          failure instanceof MobileError
            ? failure.code
            : "MOBILE_RECORDING_FAILED";
        step.completedAt = Date.now();
        this.#recording.status = "failed";
      }
      throw failure;
    } finally {
      this.#busy = false;
    }
  }
}

export interface MacroReplayResult {
  status: "completed" | "state_mismatch" | "unknown" | "failed";
  completedSteps: number;
  receipts: ActionReceipt[];
}

/** Re-observes each recorded before/after state and never retries an action. */
export async function replayMacro(
  session: MobileSession,
  recording: MobileRecording,
  context?: MobileCallContext,
): Promise<MacroReplayResult> {
  assertActive(context);
  if (
    !recording ||
    recording.schemaVersion !== 1 ||
    recording.status !== "stopped" ||
    recording.platform !== session.device.platform ||
    !Array.isArray(recording.steps) ||
    recording.steps.length > 1000
  ) {
    throw new MobileError(
      "MOBILE_INVALID_MACRO",
      "Replay requires a stopped, complete recording for the current platform.",
    );
  }
  // Snapshot only replay inputs before the first await. Screenshot bytes are not needed for replay.
  const steps = recording.steps.map((step) => {
    if (
      !step ||
      !/^sha256:[a-f0-9]{64}$/.test(step.beforeFingerprint) ||
      !step.afterFingerprint ||
      !/^sha256:[a-f0-9]{64}$/.test(step.afterFingerprint) ||
      step.receipt?.status !== "completed" ||
      step.errorCode
    ) {
      throw new MobileError(
        "MOBILE_INVALID_MACRO",
        "Replay requires complete successful recorded steps.",
      );
    }
    return {
      action: checkAction(step.action, true),
      beforeFingerprint: step.beforeFingerprint,
      afterFingerprint: step.afterFingerprint,
    };
  });
  const receipts: ActionReceipt[] = [];
  let completedSteps = 0;
  for (const step of steps) {
    assertActive(context);
    context?.authorize?.({
      type: "connection",
      value: session.device.id,
      access: "macro.replay",
    });
    const before = await session.observe(context);
    if (observationFingerprint(before) !== step.beforeFingerprint)
      return { status: "state_mismatch", completedSteps, receipts };
    if (step.action.type === "type" || step.action.type === "clearInput")
      requireRecordableTextTarget(before);
    assertActive(context);
    const receipt = structuredClone(
      await session.act(structuredClone(step.action), context),
    );
    receipts.push(receipt);
    if (receipt.status !== "completed")
      return {
        status: receipt.effect === "unknown" ? "unknown" : "failed",
        completedSteps,
        receipts,
      };
    if (receipt.effect === "no_effect")
      return { status: "failed", completedSteps, receipts };
    let after: ScreenObservation;
    try {
      after = await verifiedAfterState(
        session,
        before,
        step.action,
        context,
        step.afterFingerprint,
      );
    } catch (error) {
      const failure = unverifiedFailure(error);
      markUnverified(receipt, failure);
      if (failure.code === "MOBILE_VERIFICATION_FAILED")
        return { status: "unknown", completedSteps, receipts };
      throw failure;
    }
    receipt.verification = {
      observationId: after.observationId,
      matched: true,
    };
    receipt.effect = "confirmed";
    completedSteps++;
  }
  return { status: "completed", completedSteps, receipts };
}
