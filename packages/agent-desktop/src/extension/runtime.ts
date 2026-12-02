import type { ExtensionHost, Invocation, ManagedResource } from "@nexum-hub/sdk";
import { nodeVersion, verifyNative } from "../native/artifacts.js";
import { DesktopFailure, NativePool } from "../native/pool.js";
import type { CommandRequest, CommandResult } from "../native/protocol.js";

import { DesktopRunScope, heldInput, isInputDown, overlapsHeldInput, reconcileHeldInput } from "./run-scope.js";

type Gate = { writer: boolean; enter(): void };

export class DesktopRuntime implements ManagedResource {
  readonly #done = Promise.withResolvers<void>();
  readonly closed = this.#done.promise;
  #start?: Promise<void>;
  #stop?: Promise<void>;
  #pool?: NativePool;
  #active?: string;
  #default?: string;
  #touched = new Set<string>();
  #runs = new Map<string, Promise<DesktopRunScope>>();
  #heldOwner?: string;
  #gate: Gate[] = [];
  #running = 0;
  #writing = false;

  constructor() { void this.closed.catch(() => {}); }

  start(host: ExtensionHost): Promise<void> {
    return this.#start ??= this.#startHost(host);
  }

  async #startHost(host: ExtensionHost) {
    if (process.versions.node !== nodeVersion) throw new Error("Agent Desktop requires the managed Node Host " + nodeVersion);
    if (typeof host.context.agentId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(host.context.agentId)) {
      throw new Error("Node Host did not supply a valid Agent identity");
    }
    const verified = await verifyNative();
    host.signal.throwIfAborted();
    this.#pool = await NativePool.start({ ...verified, agentId: host.context.agentId });
    host.signal.throwIfAborted();
    await this.#defaultSession(Date.now() + 10_000, host.signal);
  }

  async #defaultSession(deadline: number, signal: AbortSignal) {
    if (this.#active) return this.#active;
    const record = (result: CommandResult | undefined) => {
      const id = sessionId(result);
      if (id) {
        this.#default = id;
        this.#active = id;
        this.#touched.add(id);
      }
      return id;
    };
    try {
      const result = await this.#pool!.execute({ command: "session", args: { action: "start", no_trace: true, cursor: true } },
        null, deadline, signal);
      const id = record(result);
      if (!id) throw new Error("Could not establish the Agent Desktop default Session");
      return id;
    } catch (error) {
      if (error instanceof DesktopFailure) record(error.completed);
      throw error;
    }
  }

  async execute(request: CommandRequest, call: Invocation): Promise<CommandResult> {
    if (this.#stop || !this.#pool) throw new DesktopFailure("Desktop runtime is stopping", "not_delivered");
    if (request.command === "sandbox") throw new DesktopFailure("Sandbox is outside this desktop extension", "not_delivered");
    const action = request.args?.action;
    const batch = request.command === "batch" && Array.isArray(request.args?.commands)
      ? request.args.commands : [];
    const transition = (request.command === "session" && action !== "list")
      || batch.some(item => item?.command === "session" && item?.args?.action !== "list");
    const deadline = Math.min(call.deadline, Date.now() + (
      typeof request.options?.deadlineMs === "number" ? request.options.deadlineMs : 60_000
    ));
    const inputs = request.command === "batch" ? batch as CommandRequest[] : [request];
    const held = inputs.some(item => ["key-down", "key-up", "mouse-down", "mouse-up"].includes(item.command));
    const scope = held || request.command === "native" ? await this.#runScope(call) : undefined;
    return this.#enter(transition || held || request.command === "native" || !this.#active, call.signal, async () => {
      if (this.#stop) throw new DesktopFailure("Desktop runtime is stopping", "not_delivered");
      call.signal.throwIfAborted();
      if (scope?.stopping) throw new DesktopFailure("Desktop Run is stopping", "not_delivered");
      if (this.#heldOwner && this.#heldOwner !== call.context.runId) {
        throw new DesktopFailure("Desktop input is held by another Run", "not_delivered");
      }
      if (transition && this.#heldOwner) throw new DesktopFailure("Release held input before changing Session", "not_delivered");
      let requestedSession = this.#active ?? null;
      if (request.command === "session" && action === "start") requestedSession = null;
      else if (!this.#active && request.command !== "session") requestedSession = await this.#defaultSession(deadline, call.signal);
      const record = (result: CommandResult | undefined) => {
        if (request.command === "session") this.#recordSession(action, sessionId(result));
        if (result?.kind === "envelope" && Array.isArray(result.envelope.data?.results)) {
          for (const entry of result.envelope.data.results) {
            const original = batch[entry?.index];
            if (entry?.ok && original?.command === "session" && entry.command === "session") {
              this.#recordSession(original.args?.action, entry.data?.session_id);
            }
          }
        }
      };
      if (request.command === "native") {
        if (!request.native || !scope) throw new DesktopFailure("Invalid native request", "not_delivered");
        return this.#pool!.executeNative(request.native, requestedSession, scope.runId, deadline, call.signal);
      }
      const originalHeld = new Map(scope?.held);
      if (held && scope && requestedSession) {
        const planned = new Map(scope.held);
        for (const input of inputs) {
          const entry = heldInput(input, requestedSession);
          if (!entry) continue;
          if (isInputDown(input)) {
            if (planned.has(entry.key) || [...planned.values()].some(existing => overlapsHeldInput(existing, entry))) {
              throw new DesktopFailure("Input overlaps keys already held by this Run", "not_delivered");
            }
            planned.set(entry.key, entry);
          } else {
            if (!planned.has(entry.key)) throw new DesktopFailure("Input is not owned by this Run", "not_delivered");
            planned.delete(entry.key);
          }
        }
        for (const input of inputs) {
          const entry = heldInput(input, requestedSession);
          if (!entry || !isInputDown(input)) continue;
          if (!scope.held.has(entry.key)) scope.held.set(entry.key, entry);
        }
        this.#heldOwner = scope.runId;
        request.options = { ...request.options, hostedRunId: scope.runId };
      }
      try {
        const result = await this.#pool!.execute(request, requestedSession, deadline, call.signal);
        if (scope && held) {
          const confirmed = reconcileHeldInput(originalHeld, inputs, requestedSession!, result);
          scope.held.clear();
          for (const [key, entry] of confirmed) scope.held.set(key, entry);
          if (!scope.held.size) this.#heldOwner = undefined;
        }
        record(result);
        return result;
      } catch (error) {
        if (error instanceof DesktopFailure) record(error.completed);
        throw error;
      }
    });
  }

  async #runScope(call: Invocation): Promise<DesktopRunScope> {
    const runId = call.context.runId;
    if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(runId)) {
      throw new DesktopFailure("A trusted Run identity is required", "not_delivered");
    }
    let pending = this.#runs.get(runId);
    if (!pending) {
      pending = (async () => {
        const scope = new DesktopRunScope(runId, value => this.#releaseRun(value));
        const ref = await call.resources.register({ kind: "desktop-run", value: scope });
        ref.signal.addEventListener("abort", () => { void scope.dispose().catch(() => {}); }, { once: true });
        if (ref.signal.aborted) await scope.dispose();
        return scope;
      })();
      this.#runs.set(runId, pending);
      void pending.catch(() => { this.#runs.delete(runId); });
    }
    return pending;
  }

  async #releaseRun(scope: DesktopRunScope): Promise<void> {
    await this.#enter(true, undefined, async () => {
      const errors: unknown[] = [];
      for (const [key, entry] of [...scope.held].reverse()) {
        try {
          const request = { ...entry.release, options: { ...entry.release.options, hostedRunId: scope.runId } };
          const result = await this.#pool!.execute(request, entry.session, Date.now() + 5000);
          if (result.kind !== "envelope" || !result.envelope.ok) throw new Error("Held input release was not confirmed");
          scope.held.delete(key);
        } catch (error) { errors.push(error); }
      }
      try { await this.#pool?.releaseNativeRun(scope.runId); } catch (error) { errors.push(error); }
      if (!scope.held.size && this.#heldOwner === scope.runId) this.#heldOwner = undefined;
      if (errors.length) throw new AggregateError(errors, "Desktop Run cleanup was not confirmed");
      this.#runs.delete(scope.runId);
    });
  }

  #recordSession(action: unknown, id: unknown): void {
    if (typeof id !== "string") return;
    if (action === "start") {
      this.#active = id;
      this.#touched.add(id);
    }
    if (action === "end") {
      this.#touched.delete(id);
      if (this.#default === id) this.#default = undefined;
      if (this.#active === id) this.#active = this.#default;
    }
  }

  dispose(): Promise<void> {
    if (!this.#stop) {
      this.#stop = this.#dispose();
      void this.#stop.then(this.#done.resolve, this.#done.reject);
    }
    return this.#stop;
  }

  async #dispose() {
    await this.#start?.catch(() => {});
    const runCleanup = await Promise.allSettled([...this.#runs.values()].map(async pending => (await pending).dispose()));
    return this.#enter(true, undefined, async () => {
      if (!this.#pool) return;
      const errors: unknown[] = runCleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map(result => result.reason);
      for (const id of this.#touched) {
        try {
          const result = await this.#pool.execute({ command: "cursor-overlay", args: { action: "disable" } },
            id, Date.now() + 10_000);
          const envelope = result.kind === "envelope" ? result.envelope : null;
          if (!envelope?.ok && envelope?.error?.code !== "PLATFORM_NOT_SUPPORTED") errors.push(envelope?.error);
        } catch (error) { errors.push(error); }
        try {
          const end = await this.#pool.execute({ command: "session", args: { action: "end", id } }, id, Date.now() + 10_000);
          if (end.kind !== "envelope" || !end.envelope.ok) errors.push(new Error("Desktop Session could not be ended"));
        } catch (error) { errors.push(error); }
      }
      try { await this.#pool.close(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, "Desktop managed resource cleanup was not confirmed");
    });
  }

  #enter<T>(writer: boolean, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (signal && this.#gate.length >= 32) {
      return Promise.reject(new DesktopFailure("Desktop session queue is full", "not_delivered"));
    }
    const gate: Gate = { writer, enter: () => {
      signal?.removeEventListener("abort", abort);
      this.#running++;
      this.#writing = writer;
      void action().then(resolve, reject).finally(() => {
        this.#running--;
        if (writer) this.#writing = false;
        this.#schedule();
      });
    } };
    const abort = () => {
      const index = this.#gate.indexOf(gate);
      if (index < 0) return;
      this.#gate.splice(index, 1);
      reject(new DesktopFailure("Desktop command stopped before session admission", "not_delivered"));
      this.#schedule();
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.#gate.push(gate);
    this.#schedule();
    return promise;
  }

  #schedule() {
    while (!this.#writing && this.#gate.length && (!this.#gate[0]!.writer || this.#running === 0)) {
      this.#gate.shift()!.enter();
    }
  }
}

function sessionId(result: CommandResult | undefined): string | undefined {
  if (result?.kind !== "envelope" || !result.envelope.ok) return undefined;
  const id = result.envelope.data?.session_id;
  return typeof id === "string" ? id : undefined;
}
