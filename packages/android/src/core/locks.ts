import { callSignal, MobileError } from "./errors.js";
import type { MobileCallContext } from "./types.js";

interface Waiter {
  acquire(): void;
}

const queues = new Map<string, Waiter[]>();
const generations = new Map<string, number>();

/** Different ADB executables may address the same physical transport. */
export function deviceLockKey(serial: string): string {
  return `android:${serial}`;
}

export function deviceGeneration(key: string): number {
  return generations.get(key) ?? 0;
}

export function advanceDeviceGeneration(key: string): number {
  const next = deviceGeneration(key) + 1;
  generations.set(key, next);
  return next;
}

/** The same physical transport is serialized across sessions and drivers. */
export async function withDeviceLock<T>(
  key: string,
  context: MobileCallContext | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const signal = callSignal(context);
  let queue = queues.get(key);
  if (!queue) {
    queue = [];
    queues.set(key, queue);
  }
  const waiting = queue;
  const ready = Promise.withResolvers<void>();
  const waiter: Waiter = { acquire: () => ready.resolve() };
  const abort = () =>
    ready.reject(
      new MobileError(
        "MOBILE_CANCELLED",
        "Waiting for the device was cancelled.",
      ),
    );
  waiting.push(waiter);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  else if (waiting.length === 1) waiter.acquire();
  try {
    await ready.promise;
    if (signal.aborted)
      throw new MobileError(
        "MOBILE_CANCELLED",
        "The mobile call was cancelled.",
      );
    return await task();
  } finally {
    signal.removeEventListener("abort", abort);
    const index = waiting.indexOf(waiter);
    if (index >= 0) waiting.splice(index, 1);
    if (index === 0) waiting[0]?.acquire();
    if (!waiting.length) queues.delete(key);
  }
}
