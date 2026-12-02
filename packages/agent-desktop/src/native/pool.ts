import { Worker } from "node:worker_threads";
import type { CommandRequest, CommandResult, WorkerConfig, WorkerInput, WorkerOutput } from "./protocol.js";
import type { NativeRequest } from "./types.js";
import type { DesktopNativeDiagnostic } from "./bindings.js";

export class DesktopFailure extends Error {
  constructor(message: string, readonly delivery: "not_delivered" | "unknown",
    readonly diagnostic?: DesktopNativeDiagnostic, readonly completed?: CommandResult) {
    super(message);
    this.name = "DesktopFailure";
  }
}

interface Pending {
  id: number;
  request: CommandRequest;
  sessionId: string | null;
  deadline: number;
  signal?: AbortSignal;
  nativeRunId?: string;
  detach(): void;
  resolve(value: CommandResult): void;
  reject(reason: unknown): void;
}

interface Slot {
  worker: Worker;
  ready: PromiseWithResolvers<void>;
  exited: PromiseWithResolvers<void>;
  online: boolean;
  acknowledgedClose: boolean;
  active?: Pending;
}

const queueLimit = 32;

export class NativePool {
  readonly #slots: Slot[] = [];
  readonly #queued: Pending[] = [];
  readonly #drained = new Set<() => void>();
  #serial = 0;
  #closing = false;
  #closure?: Promise<void>;

  static async start(config: WorkerConfig): Promise<NativePool> {
    const pool = new NativePool();
    try {
      for (let index = 0; index < 2; index++) pool.#spawn(config);
      await Promise.all(pool.#slots.map(slot => slot.ready.promise));
      return pool;
    } catch (error) {
      await pool.close().catch(() => {});
      throw error;
    }
  }

  execute(request: CommandRequest, sessionId: string | null, deadline: number,
    signal?: AbortSignal, nativeRunId?: string): Promise<CommandResult> {
    if (this.#closing || !this.#slots.some(slot => slot.online)) {
      return Promise.reject(new DesktopFailure("Desktop runtime is unavailable", "not_delivered"));
    }
    if (signal?.aborted || deadline <= Date.now()) {
      return Promise.reject(new DesktopFailure("Desktop command stopped before dispatch", "not_delivered"));
    }
    if (this.#queued.length >= queueLimit) {
      return Promise.reject(new DesktopFailure("Desktop command queue is full", "not_delivered"));
    }
    const promise = Promise.withResolvers<CommandResult>();
    const pending: Pending = {
      id: ++this.#serial, request, sessionId, deadline, signal, nativeRunId,
      ...promise, detach: () => {},
    };
    const stopQueued = () => {
      const index = this.#queued.indexOf(pending);
      if (index < 0) return;
      this.#queued.splice(index, 1);
      pending.detach();
      pending.reject(new DesktopFailure("Desktop command stopped before dispatch", "not_delivered"));
    };
    const timer = setTimeout(stopQueued, Math.max(0, deadline - Date.now()));
    timer.unref();
    signal?.addEventListener("abort", stopQueued, { once: true });
    pending.detach = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stopQueued);
    };
    this.#queued.push(pending);
    this.#dispatch();
    return promise.promise;
  }

  executeNative(request: NativeRequest, sessionId: string | null, runId: string, deadline: number,
    signal?: AbortSignal): Promise<CommandResult> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) return Promise.reject(new DesktopFailure("Native calls require a trusted Run identity", "not_delivered"));
    return this.execute({ command: "native", native: request }, sessionId, deadline, signal, runId);
  }

  async releaseNativeRun(runId: string): Promise<void> {
    const result = await this.execute({ command: "__cleanup-native" }, null, Date.now() + 10_000, undefined, runId);
    if (result.kind !== "envelope" || !result.envelope.ok) throw new DesktopFailure("Native Run cleanup was not confirmed", "unknown");
  }

  close(): Promise<void> {
    this.#closing = true;
    return this.#closure ??= this.#close();
  }

  async #close(): Promise<void> {
    for (const pending of this.#queued.splice(0)) {
      pending.detach();
      pending.reject(new DesktopFailure("Desktop runtime is stopping", "not_delivered"));
    }
    if (this.#slots.some(slot => slot.active)) {
      await new Promise<void>(resolve => this.#drained.add(resolve));
    }
    await Promise.all(this.#slots.map(async slot => {
      await slot.ready.promise.catch(() => {});
      if (slot.online) slot.worker.postMessage({ type: "close" } satisfies WorkerInput);
      await slot.exited.promise;
    }));
  }

  #spawn(config: WorkerConfig): void {
    const worker = new Worker(new URL("./worker.js", import.meta.url), { workerData: config, execArgv: [] });
    const slot: Slot = { worker, ready: Promise.withResolvers(), exited: Promise.withResolvers(),
      online: false, acknowledgedClose: false };
    void slot.ready.promise.catch(() => {});
    void slot.exited.promise.catch(() => {});
    this.#slots.push(slot);
    worker.on("message", (message: WorkerOutput) => {
      if (message.type === "ready") {
        slot.online = true;
        slot.ready.resolve();
        return;
      }
      if (message.type === "closed") {
        slot.acknowledgedClose = true;
        slot.online = false;
        return;
      }
      if (message.type === "error" && message.id === undefined) {
        slot.ready.reject(new DesktopFailure(message.message, "not_delivered", message.diagnostic));
        return;
      }
      const pending = slot.active;
      if (!pending || pending.id !== message.id) return;
      slot.active = undefined;
      if (pending.signal?.aborted || pending.deadline <= Date.now()) {
        pending.reject(new DesktopFailure("Desktop command stopped after native dispatch", "unknown",
          undefined, message.type === "done" ? message.result : undefined));
      } else if (message.type === "done") {
        pending.resolve(message.result);
      } else {
        pending.reject(new DesktopFailure(message.message, message.delivery ?? "unknown", message.diagnostic));
      }
      this.#dispatch();
    });
    worker.on("error", error => slot.ready.reject(error));
    worker.once("exit", code => {
      const active = slot.active;
      const wasOnline = slot.online;
      slot.online = false;
      slot.active = undefined;
      slot.ready.reject(new DesktopFailure("Desktop native Worker exited during startup", "not_delivered"));
      active?.reject(new DesktopFailure("Desktop native Worker exited during command", "unknown"));
      if (slot.acknowledgedClose || !wasOnline && code === 0) slot.exited.resolve();
      else slot.exited.reject(new DesktopFailure("Desktop Worker cleanup was not confirmed", "unknown"));
      this.#dispatch();
    });
  }

  #dispatch(): void {
    if (!this.#closing) {
      for (const slot of this.#slots) {
        while (slot.online && !slot.active) {
          const index = this.#queued.findIndex(pending => !pending.nativeRunId || slot === this.#slots[0]);
          if (index < 0) break;
          const pending = this.#queued.splice(index, 1)[0]!;
          pending.detach();
          const remaining = pending.deadline - Date.now();
          if (remaining <= 0 || pending.signal?.aborted) {
            pending.reject(new DesktopFailure("Desktop command stopped before dispatch", "not_delivered"));
            continue;
          }
          slot.active = pending;
          try {
            slot.worker.postMessage({ type: "execute", id: pending.id, sessionId: pending.sessionId,
              request: pending.request, deadlineMs: remaining, nativeRunId: pending.nativeRunId } satisfies WorkerInput);
          } catch (error) {
            slot.active = undefined;
            pending.reject(error);
          }
        }
      }
      if (!this.#slots.some(slot => slot.online)) {
        for (const pending of this.#queued.splice(0)) {
          pending.detach();
          pending.reject(new DesktopFailure("Desktop runtime is unavailable", "not_delivered"));
        }
      }
    }
    if (this.#slots.every(slot => !slot.active)) {
      for (const resolve of this.#drained) resolve();
      this.#drained.clear();
    }
  }
}
