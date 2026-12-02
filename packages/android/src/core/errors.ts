import type { MobileCallContext } from "./types.js";

export type MobileEffect = "confirmed" | "no_effect" | "unknown";

export class MobileError extends Error {
  readonly code: string;
  readonly effect: MobileEffect;
  readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    options: {
      effect?: MobileEffect;
      retryable?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "MobileError";
    this.code = code;
    this.effect = options.effect ?? "no_effect";
    this.retryable = options.retryable ?? false;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      effect: this.effect,
    };
  }
}

export function assertActive(context?: MobileCallContext): void {
  if (context?.signal?.aborted)
    throw new MobileError("MOBILE_CANCELLED", "The mobile call was cancelled.");
  if (context?.deadline !== undefined && context.deadline <= Date.now()) {
    throw new MobileError(
      "MOBILE_DEADLINE_EXCEEDED",
      "The mobile call deadline expired.",
    );
  }
}

export function callSignal(
  context?: MobileCallContext,
  timeoutMs?: number,
): AbortSignal {
  assertActive(context);
  const signals: AbortSignal[] = context?.signal ? [context.signal] : [];
  const remaining =
    context?.deadline === undefined
      ? timeoutMs
      : Math.min(timeoutMs ?? Infinity, context.deadline - Date.now());
  if (remaining !== undefined && Number.isFinite(remaining))
    signals.push(AbortSignal.timeout(Math.max(1, Math.ceil(remaining))));
  return signals.length
    ? AbortSignal.any(signals)
    : new AbortController().signal;
}
