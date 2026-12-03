import type { ManagedResource } from "@nexum-hub/sdk";
import type { CommandRequest, CommandResult } from "../native/protocol.js";

export interface HeldInput {
  key: string;
  atoms: string[];
  release: CommandRequest;
  session: string;
}

/** Registered before dispatch so cancellation also owns uncertain input effects. */
export class DesktopRunScope implements ManagedResource {
  readonly held = new Map<string, HeldInput>();
  readonly #done = Promise.withResolvers<void>();
  readonly closed = this.#done.promise;
  #disposal?: Promise<void>;
  stopping = false;

  constructor(readonly runId: string, private readonly cleanup: (scope: DesktopRunScope) => Promise<void>) {
    void this.closed.catch(() => {});
  }

  dispose(): Promise<void> {
    if (!this.#disposal) {
      this.stopping = true;
      this.#disposal = this.cleanup(this);
      void this.#disposal.then(this.#done.resolve, this.#done.reject);
    }
    return this.#disposal;
  }
}

export function heldInput(request: CommandRequest, session: string): HeldInput | undefined {
  const args = request.args ?? {};
  if (request.command === "key-down" || request.command === "key-up") {
    if (typeof args.combo !== "string") throw new Error("Held key requires a combo");
    const atoms = keyAtoms(args.combo);
    const combo = atoms.slice().sort().join("+");
    return { key: "key:" + combo, atoms, session,
      release: { command: "key-up", args: { ...args }, options: { headed: true } } };
  }
  if (request.command === "mouse-down" || request.command === "mouse-up") {
    return { key: "mouse:" + String(args.button ?? "left").toLowerCase(),
      atoms: ["mouse:" + String(args.button ?? "left").toLowerCase(), ...(Array.isArray(args.modifiers) ? args.modifiers.flatMap(value => keyAtoms(String(value))) : [])], session,
      release: { command: "mouse-up", args: { ...args }, options: { headed: true } } };
  }
  return undefined;
}

export function isInputDown(request: CommandRequest): boolean {
  return request.command === "key-down" || request.command === "mouse-down";
}

/** Reconcile in command order so a later down survives an earlier successful up. */
export function reconcileHeldInput(
  original: ReadonlyMap<string, HeldInput>,
  inputs: readonly CommandRequest[],
  session: string,
  result: CommandResult,
): Map<string, HeldInput> {
  type Outcome = { index: number; ok: boolean; error?: { disposition?: { delivery?: string } } };
  const rows = result.kind === "envelope" ? result.envelope.data?.results : undefined;
  const outcomes = Array.isArray(rows) ? rows as Outcome[] : undefined;
  const confirmed = new Map(original);
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index]!;
    const entry = heldInput(input, session);
    if (!entry) continue;
    const outcome = outcomes?.find(item => item.index === index);
    const success = outcomes ? outcome?.ok === true : result.kind === "envelope" && result.envelope.ok;
    const failure = outcome?.error ?? (result.kind === "envelope" ? result.envelope.error : undefined);
    const notDelivered = outcomes && !outcome
      || (failure?.disposition as { delivery?: string } | undefined)?.delivery === "not_delivered";
    if (isInputDown(input) && (success || !notDelivered)) confirmed.set(entry.key, entry);
    if (!isInputDown(input) && success) confirmed.delete(entry.key);
  }
  return confirmed;
}

function keyAtoms(combo: string): string[] {
  const aliases: Record<string, string> = { cmd: "meta", command: "meta", super: "meta", win: "meta", control: "ctrl", option: "alt" };
  const parts = combo.split("+").map(value => value.trim());
  const keys = parts.map(value => aliases[value.toLowerCase()] ?? value.toLowerCase());
  if (parts.some(value => /^[A-Z]$/.test(value)) && !keys.includes("shift")) keys.push("shift");
  return [...new Set(keys)];
}

export function overlapsHeldInput(first: HeldInput, second: HeldInput): boolean {
  return first.atoms.some(atom => second.atoms.includes(atom));
}
