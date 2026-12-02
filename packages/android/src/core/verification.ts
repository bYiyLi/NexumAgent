import { setTimeout } from "node:timers/promises";
import { assertActive, callSignal, MobileError } from "./errors.js";
import type { MobileCallContext, ScreenObservation } from "./types.js";

/** Re-observes after dispatch without repeating the action that caused the change. */
export async function verifyState(
  observe: (context: MobileCallContext) => Promise<ScreenObservation>,
  matches: (observation: ScreenObservation) => boolean,
  context?: MobileCallContext,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<ScreenObservation> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const intervalMs = options.intervalMs ?? 100;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120000 ||
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1 ||
    intervalMs > timeoutMs
  ) {
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Verification requires a bounded positive timeout and polling interval.",
    );
  }
  assertActive(context);
  const deadline = Math.min(
    context?.deadline ?? Infinity,
    Date.now() + timeoutMs,
  );
  const signal = callSignal(context, timeoutMs);
  const call = { ...context, deadline, signal };
  while (Date.now() < deadline) {
    assertActive(context);
    const observation = await observe(call);
    assertActive(context);
    if (signal.aborted || Date.now() >= deadline) break;
    const matched = matches(observation);
    assertActive(context);
    if (signal.aborted || Date.now() >= deadline) break;
    if (matched) return observation;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      await setTimeout(Math.min(intervalMs, remaining), undefined, { signal });
    } catch {
      assertActive(context);
      break;
    }
  }
  assertActive(context);
  throw new MobileError(
    "MOBILE_VERIFICATION_FAILED",
    "The expected device state was not observed before the verification deadline.",
  );
}
