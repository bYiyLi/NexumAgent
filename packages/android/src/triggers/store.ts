import { randomUUID } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertActive, MobileError } from "../core/errors.js";
import { withDeviceLock } from "../core/locks.js";
import type { AuthorizationTarget, MobileCallContext } from "../core/types.js";
import {
  absolutePath,
  canonicalDirectory,
  isMissing,
} from "../knowledge/storage.js";
import {
  triggerCatalog,
  triggerEventDigest,
  triggerFailure,
  triggerLimits,
  triggerMatches,
  triggerRuleId,
  triggerSequence,
  triggerSourceId,
  validateTriggerEvent,
  validateTriggerRule,
  type TriggerActivation,
  type TriggerFiredEvent,
  type TriggerInputEvent,
  type TriggerRule,
  type TriggerRuleInput,
  type TriggerRun,
} from "./model.js";

type Row = Record<string, unknown>;
type DatabaseIdentity = Readonly<{ directory: string; file: string }>;
/** Private owned-resource cleanup; never expose this controller through a method result. */
export interface TriggerActivationCleanup {
  dispose(): Promise<void>;
}
const schema = `
CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
INSERT OR IGNORE INTO metadata VALUES ('schema',1);
CREATE TABLE IF NOT EXISTS rules (
 id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL,
 prompt TEXT NOT NULL, config TEXT NOT NULL, enabled INTEGER NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS outputs (
 source_id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, revision INTEGER NOT NULL,
 input_source_id TEXT NOT NULL, after_sequence INTEGER NOT NULL,
 produced INTEGER NOT NULL, accepted INTEGER NOT NULL, session_id TEXT NOT NULL,
 active INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS inputs (
 source_id TEXT PRIMARY KEY, through_sequence INTEGER NOT NULL, last_event_id TEXT NOT NULL,
 last_digest TEXT NOT NULL, lost INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pending (
 source_id TEXT NOT NULL, sequence INTEGER NOT NULL, event_json TEXT NOT NULL,
 PRIMARY KEY(source_id,sequence), FOREIGN KEY(source_id) REFERENCES outputs(source_id)) STRICT;
CREATE TABLE IF NOT EXISTS history (
 id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL,
 created_at INTEGER NOT NULL, source_id TEXT, sequence INTEGER,
 input_event_id TEXT, input_sequence INTEGER, input_type TEXT) STRICT;
`;

function rule(row: Row): TriggerRule {
  const valid = validateTriggerRule({
    id: String(row.id),
    name: String(row.name),
    source: String(row.source) as TriggerRuleInput["source"],
    promptTemplate: String(row.prompt),
    config: JSON.parse(String(row.config)),
  });
  triggerSequence(row.revision, true);
  triggerSequence(row.created_at);
  triggerSequence(row.updated_at);
  if (row.enabled !== 0 && row.enabled !== 1)
    triggerFailure(
      "MOBILE_TRIGGER_STATE_INVALID",
      "The retained trigger enablement is invalid.",
    );
  return {
    ...valid,
    revision: Number(row.revision),
    enabled: row.enabled === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
function run(row: Row): TriggerRun {
  return {
    id: String(row.id),
    ruleId: String(row.rule_id),
    revision: Number(row.revision),
    status: row.status as TriggerRun["status"],
    createdAt: Number(row.created_at),
    ...(row.source_id === null
      ? {}
      : { sourceId: String(row.source_id), sequence: Number(row.sequence) }),
    ...(row.input_event_id === null
      ? {}
      : {
          inputEventId: String(row.input_event_id),
          inputSequence: Number(row.input_sequence),
          inputType: String(row.input_type),
        }),
  };
}

/** Extension-private state. It never opens the Go-owned Agent/Profile database. */
export class AndroidTriggerStore {
  readonly #directory: string;
  readonly #file: string;
  readonly #deviceId: string;
  readonly #session = randomUUID();
  #closed = false;
  constructor(input: { dataDirectory: string; deviceId: string }) {
    if (
      typeof input.deviceId !== "string" ||
      !input.deviceId ||
      input.deviceId.length > 1024 ||
      /[\0\r\n]/.test(input.deviceId)
    )
      triggerFailure(
        "MOBILE_INVALID_ARGUMENT",
        "The trigger store needs its selected device.",
      );
    this.#directory = path.join(absolutePath(input.dataDirectory), "triggers");
    this.#file = path.join(this.#directory, "state.sqlite");
    this.#deviceId = input.deviceId;
  }
  catalog() {
    return triggerCatalog;
  }
  /** Exact paths used by SQLite; no root or profile-wide authorization is implied. */
  backgroundTargets(): readonly AuthorizationTarget[] {
    return Object.freeze([
      { type: "connection" as const, value: this.#deviceId, access: "read" },
      {
        type: "connection" as const,
        value: this.#deviceId,
        access: "triggers.write",
      },
      {
        type: "path" as const,
        value: path.dirname(this.#directory),
        access: "metadata",
      },
      { type: "path" as const, value: this.#directory, access: "write" },
    ]);
  }
  #assert(context?: MobileCallContext, cleanup = false) {
    assertActive(context);
    if (this.#closed && !cleanup)
      triggerFailure("MOBILE_EXTENSION_CLOSED", "The trigger store is closed.");
  }
  async #safePath(
    write: boolean,
    context?: MobileCallContext,
    identity?: DatabaseIdentity,
  ): Promise<boolean> {
    this.#assert(context, identity !== undefined);
    const access = write ? "write" : "read";
    context?.authorize?.({
      type: "connection",
      value: this.#deviceId,
      access: "read",
    });
    context?.authorize?.({
      type: "connection",
      value: this.#deviceId,
      access: `triggers.${access}`,
    });
    context?.authorize?.({
      type: "path",
      value: path.dirname(this.#directory),
      access: "metadata",
    });
    // A SQLite transaction is one logical operation in this fixed private directory.
    // Every DB/sidecar below is still independently checked; no caller supplies a filename.
    context?.authorize?.({ type: "path", value: this.#directory, access });
    await canonicalDirectory(path.dirname(this.#directory));
    try {
      await lstat(this.#directory);
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (identity) this.#cleanupUnconfirmed();
      if (!write) return false;
      try {
        await mkdir(this.#directory, { mode: 0o700 });
      } catch (created) {
        if (!(
          created instanceof Error &&
          "code" in created &&
          created.code === "EEXIST"
        ))
          throw created;
      }
    }
    await canonicalDirectory(this.#directory);
    const directory = await lstat(this.#directory);
    if (
      !directory.isDirectory() ||
      (process.platform !== "win32" && (directory.mode & 0o077) !== 0)
    )
      triggerFailure(
        "MOBILE_UNSAFE_PATH",
        "The trigger directory must be private to its owner.",
      );
    let exists = false;
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      const file = this.#file + suffix;
      try {
        const stat = await lstat(file);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.nlink !== 1 ||
          (process.platform !== "win32" &&
            ((stat.mode & 0o077) !== 0 ||
              (process.getuid && stat.uid !== process.getuid())))
        )
          triggerFailure(
            "MOBILE_UNSAFE_PATH",
            "Trigger databases and sidecars must be private regular files.",
          );
        if (stat.size > 8 * 1024 * 1024)
          triggerFailure(
            "MOBILE_OUTPUT_LIMIT",
            "The trigger database exceeded its physical budget.",
          );
        if (suffix === "") exists = true;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    if (!exists && write) {
      if (identity) this.#cleanupUnconfirmed();
      try {
        const handle = await open(
          this.#file,
          constants.O_CREAT |
            constants.O_EXCL |
            constants.O_RDWR |
            constants.O_NOFOLLOW,
          0o600,
        );
        await handle.close();
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "EEXIST"
        ))
          throw error;
        const stat = await lstat(this.#file);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.nlink !== 1 ||
          (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
        )
          triggerFailure(
            "MOBILE_UNSAFE_PATH",
            "The trigger database changed during creation.",
          );
      }
      exists = true;
    }
    if (identity) this.#assertIdentity(identity);
    return exists;
  }
  #identity(): DatabaseIdentity {
    const key = (file: string) => {
      const stat = lstatSync(file, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    };
    return Object.freeze({ directory: key(this.#directory), file: key(this.#file) });
  }
  #cleanupUnconfirmed(): never {
    throw new MobileError("MOBILE_TRIGGER_CLEANUP_UNCONFIRMED", "The original trigger state file is unavailable; resource cleanup is not confirmed.", { effect: "unknown" });
  }
  #assertIdentity(expected: DatabaseIdentity): void {
    let current: DatabaseIdentity;
    try { current = this.#identity(); } catch { this.#cleanupUnconfirmed(); }
    if (current.directory !== expected.directory || current.file !== expected.file)
      this.#cleanupUnconfirmed();
  }
  async #withDB<T>(
    write: boolean,
    context: MobileCallContext | undefined,
    action: (db: DatabaseSync) => T,
    empty?: () => T,
    identity?: DatabaseIdentity,
  ): Promise<T> {
    this.#assert(context, identity !== undefined);
    return withDeviceLock(
      `android-triggers:${this.#file}`,
      context,
      async () => {
        if (!(await this.#safePath(write, context, identity))) {
          if (empty) return empty();
          triggerFailure(
            "MOBILE_TRIGGER_RULE_NOT_FOUND",
            "The trigger rule is unavailable.",
          );
        }
        this.#assert(context, identity !== undefined);
        const db = new DatabaseSync(this.#file, {
          readOnly: !write,
          timeout: 100,
          allowExtension: false,
          defensive: true,
        });
        let transaction = false;
        let commitAttempted = false;
        try {
          if (identity) this.#assertIdentity(identity);
          db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON");
          if (write) {
            // Rollback journals avoid a retained WAL after resource shutdown. Every possible sidecar is nevertheless authorized and checked.
            db.exec(
              "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA page_size=4096; PRAGMA max_page_count=2048",
            );
            db.exec("BEGIN IMMEDIATE");
            transaction = true;
            if (!identity) db.exec(schema);
          }
          const version = db
            .prepare("SELECT value FROM metadata WHERE key='schema'")
            .get();
          if (version?.value !== 1)
            triggerFailure(
              "MOBILE_TRIGGER_STATE_INVALID",
              "The trigger database schema is incompatible.",
            );
          const value = action(db);
          this.#assert(context, identity !== undefined);
          if (write) {
            const bytes = db
              .prepare(
                `SELECT
            (SELECT coalesce(sum(length(CAST(id||name||prompt||config AS BLOB))+96),0) FROM rules) +
            (SELECT coalesce(sum(length(CAST(source_id||rule_id||input_source_id||session_id AS BLOB))+96),0) FROM outputs) +
            (SELECT coalesce(sum(length(CAST(source_id||last_event_id||last_digest AS BLOB))+48),0) FROM inputs) +
            (SELECT coalesce(sum(length(CAST(event_json AS BLOB))+80),0) FROM pending) +
            (SELECT coalesce(sum(length(CAST(id||rule_id||coalesce(source_id,'')||coalesce(input_event_id,'')||coalesce(input_type,'') AS BLOB))+96),0) FROM history) AS bytes`,
              )
              .get();
            if (Number(bytes?.bytes) > triggerLimits.logicalBytes)
              triggerFailure(
                "MOBILE_OUTPUT_LIMIT",
                "The trigger state exceeded its logical byte budget.",
              );
            commitAttempted = true;
            db.exec("COMMIT");
            transaction = false;
          }
          return structuredClone(value);
        } catch (error) {
          if (transaction && db.isTransaction) {
            try {
              db.exec("ROLLBACK");
            } catch {
              /* Preserve the uncertain original outcome. */
            }
          }
          if (error instanceof MobileError) throw error;
          throw new MobileError(
            "MOBILE_TRIGGER_STORAGE_FAILED",
            "The trigger state could not be accessed.",
            { effect: commitAttempted ? "unknown" : "no_effect" },
          );
        } finally {
          db.close();
        }
      },
    );
  }
  #get(db: DatabaseSync, id: string): TriggerRule {
    const row = db
      .prepare("SELECT * FROM rules WHERE id=?")
      .get(triggerRuleId(id));
    if (!row)
      triggerFailure(
        "MOBILE_TRIGGER_RULE_NOT_FOUND",
        "The trigger rule is unavailable.",
      );
    return rule(row);
  }
  #idle(db: DatabaseSync, id: string) {
    if (
      db
        .prepare(
          "SELECT 1 FROM outputs WHERE rule_id=? AND active=1 AND session_id=? LIMIT 1",
        )
        .get(id, this.#session)
    )
      triggerFailure(
        "MOBILE_TRIGGER_RULE_ACTIVE",
        "Stop the current rule producer before editing or disabling it.",
      );
    if (
      db
        .prepare(
          "SELECT 1 FROM pending JOIN outputs USING(source_id) WHERE rule_id=? LIMIT 1",
        )
        .get(id)
    )
      triggerFailure(
        "MOBILE_TRIGGER_PENDING",
        "Settle the current rule's pending facts before editing, disabling or deleting its definition.",
      );
  }
  async listRules(context?: MobileCallContext): Promise<TriggerRule[]> {
    return this.#withDB(
      false,
      context,
      (db) =>
        db
          .prepare("SELECT * FROM rules ORDER BY created_at,id")
          .all()
          .map(rule),
      () => [],
    );
  }
  async getRule(id: string, context?: MobileCallContext): Promise<TriggerRule> {
    triggerRuleId(id);
    return this.#withDB(false, context, (db) => this.#get(db, id));
  }
  async saveRule(
    input: TriggerRuleInput,
    context?: MobileCallContext,
  ): Promise<TriggerRule> {
    const valid = validateTriggerRule(input);
    return this.#withDB(true, context, (db) => {
      const row = db.prepare("SELECT * FROM rules WHERE id=?").get(valid.id);
      const previous = row ? rule(row) : undefined;
      if (!previous && input.id !== undefined)
        triggerFailure(
          "MOBILE_TRIGGER_RULE_NOT_FOUND",
          "A supplied rule ID must identify an existing rule; create a new rule without an ID.",
        );
      const config = JSON.stringify(valid.config);
      if (
        previous &&
        previous.name === valid.name &&
        previous.promptTemplate === valid.promptTemplate &&
        JSON.stringify(previous.config) === config
      )
        return previous;
      if (previous) this.#idle(db, valid.id);
      if (
        !previous &&
        Number(db.prepare("SELECT count(*) n FROM rules").get()?.n) >=
          triggerLimits.rules
      )
        triggerFailure(
          "MOBILE_OUTPUT_LIMIT",
          "At most eight trigger rules may be retained.",
        );
      // IDs cannot be recreated at revision 1 after a rule deletion.
      const oldRevision = Number(
        db
          .prepare(
            "SELECT coalesce(max(revision),0) n FROM outputs WHERE rule_id=?",
          )
          .get(valid.id)?.n,
      );
      const revision = Math.max(previous?.revision ?? 0, oldRevision) + 1;
      triggerSequence(revision, true);
      const now = Date.now();
      const entry: TriggerRule = {
        ...valid,
        revision,
        enabled: false,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };
      db.prepare(
        `INSERT INTO rules VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        revision=excluded.revision,name=excluded.name,source=excluded.source,prompt=excluded.prompt,config=excluded.config,enabled=0,updated_at=excluded.updated_at`,
      ).run(
        entry.id,
        revision,
        entry.name,
        entry.source,
        entry.promptTemplate,
        config,
        0,
        entry.createdAt,
        now,
      );
      return entry;
    });
  }
  async setRuleEnabled(
    id: string,
    enabled: boolean,
    context?: MobileCallContext,
  ): Promise<TriggerRule> {
    triggerRuleId(id);
    if (typeof enabled !== "boolean")
      triggerFailure(
        "MOBILE_INVALID_ARGUMENT",
        "Trigger enablement must be explicit.",
      );
    return this.#withDB(true, context, (db) => {
      this.#get(db, id);
      if (!enabled) this.#idle(db, id);
      // Persist the disable fence so a second instance cannot revive an old activation via false -> true.
      if (!enabled)
        db.prepare("UPDATE outputs SET active=0 WHERE rule_id=?").run(id);
      db.prepare("UPDATE rules SET enabled=?,updated_at=? WHERE id=?").run(
        enabled ? 1 : 0,
        Date.now(),
        id,
      );
      return this.#get(db, id);
    });
  }
  async deleteRule(
    id: string,
    context?: MobileCallContext,
  ): Promise<{ deleted: true }> {
    triggerRuleId(id);
    return this.#withDB(true, context, (db) => {
      this.#get(db, id);
      this.#idle(db, id);
      if (
        db
          .prepare(
            "SELECT 1 FROM pending JOIN outputs USING(source_id) WHERE rule_id=? LIMIT 1",
          )
          .get(id)
      )
        triggerFailure(
          "MOBILE_TRIGGER_PENDING",
          "Settle the rule's retained pending facts before deleting its definition.",
        );
      db.prepare("DELETE FROM rules WHERE id=?").run(id);
      return { deleted: true };
    });
  }
  /** Call only after actual Core publisher registration, using its returned opaque IDs. */
  async activate(
    input: TriggerActivation,
    context?: MobileCallContext,
    onCleanup?: (cleanup: TriggerActivationCleanup) => void,
  ): Promise<TriggerActivationCleanup> {
    input = { ruleId: input.ruleId, revision: input.revision, sourceId: input.sourceId,
      inputSourceId: input.inputSourceId, afterSequence: input.afterSequence,
      acceptedThroughSequence: input.acceptedThroughSequence };
    triggerSourceId(input.sourceId);
    triggerSourceId(input.inputSourceId);
    triggerRuleId(input.ruleId);
    triggerSequence(input.revision, true);
    triggerSequence(input.afterSequence);
    triggerSequence(input.acceptedThroughSequence);
    let cleanup: TriggerActivationCleanup | undefined;
    await this.#withDB(true, context, (db) => {
      const current = this.#get(db, input.ruleId);
      if (!current.enabled || current.revision !== input.revision)
        triggerFailure(
          "MOBILE_TRIGGER_REVISION_MISMATCH",
          "Explicitly enable the selected current rule revision first.",
        );
      const old = db
        .prepare("SELECT * FROM outputs WHERE source_id=?")
        .get(input.sourceId);
      if (
        old &&
        (old.rule_id !== input.ruleId ||
          old.revision !== input.revision ||
          old.input_source_id !== input.inputSourceId)
      )
        triggerFailure(
          "MOBILE_TRIGGER_SOURCE_MISMATCH",
          "The Core source belongs to another rule, revision or upstream source.",
        );
      if (
        db
          .prepare(
            "SELECT 1 FROM outputs WHERE rule_id=? AND active=1 AND session_id=? AND source_id<>? LIMIT 1",
          )
          .get(input.ruleId, this.#session, input.sourceId)
      )
        triggerFailure(
          "MOBILE_TRIGGER_RULE_ACTIVE",
          "This rule already has a current producer.",
        );
      if (
        !old &&
        Number(db.prepare("SELECT count(*) n FROM outputs").get()?.n) >=
          triggerLimits.sources
      )
        triggerFailure(
          "MOBILE_OUTPUT_LIMIT",
          "Trigger source identity retention reached its 64-source limit.",
        );
      const produced = Number(old?.produced ?? 0),
        accepted = Number(old?.accepted ?? 0);
      if (
        input.acceptedThroughSequence < accepted ||
        input.acceptedThroughSequence > produced
      )
        triggerFailure(
          "MOBILE_TRIGGER_CHECKPOINT_MISMATCH",
          "The local trigger journal and current Core checkpoint disagree.",
        );
      if (
        !db
          .prepare("SELECT 1 FROM inputs WHERE source_id=?")
          .get(input.sourceId)
      ) {
        if (
          Number(db.prepare("SELECT count(*) n FROM inputs").get()?.n) >=
          triggerLimits.sources
        )
          triggerFailure(
            "MOBILE_OUTPUT_LIMIT",
            "Trigger upstream identity retention reached its 64-source limit.",
          );
        db.prepare("INSERT INTO inputs VALUES (?,?, '', '',0)").run(
          input.sourceId,
          input.afterSequence,
        );
      }
      db.prepare(
        `INSERT INTO outputs VALUES (?,?,?,?,?,?,?, ?,1,?) ON CONFLICT(source_id) DO UPDATE SET
        session_id=excluded.session_id,active=1,accepted=excluded.accepted`,
      ).run(
        input.sourceId,
        input.ruleId,
        input.revision,
        input.inputSourceId,
        old?.after_sequence === undefined
          ? input.afterSequence
          : Number(old.after_sequence),
        produced,
        input.acceptedThroughSequence,
        this.#session,
        Date.now(),
      );
      this.#settle(db, input.sourceId, input.acceptedThroughSequence);
      cleanup = this.#activationCleanup(input.sourceId, this.#identity());
      // Pass the private capability before COMMIT so an unknown COMMIT outcome
      // can still close this one activation without retrying business work.
      onCleanup?.(cleanup);
    });
    return cleanup!;
  }
  #activationCleanup(sourceId: string, identity: DatabaseIdentity): TriggerActivationCleanup {
    const session = this.#session;
    let closed = false;
    let pending: Promise<void> | undefined;
    return Object.freeze({
      dispose: () => {
        if (closed) return Promise.resolve();
        if (pending) return pending;
        // This capability closes only the activation created above. It carries no
        // Invocation, publisher authority, arbitrary path or mutable source ID.
        const attempt = this.#withDB(true, { deadline: Date.now() + 5000 }, (db) => {
          const row = db.prepare("SELECT session_id FROM outputs WHERE source_id=?").get(sourceId);
          // A rolled-back activation or an older Store session is not ours to mutate.
          if (!row || row.session_id !== session) return;
          db.prepare("UPDATE outputs SET active=0 WHERE source_id=? AND session_id=?").run(sourceId, session);
        }, undefined, identity).then(() => { closed = true; });
        pending = attempt;
        void attempt.catch(() => { if (pending === attempt) pending = undefined; });
        return attempt;
      },
    });
  }
  async deactivate(
    sourceId: string,
    context?: MobileCallContext,
  ): Promise<void> {
    triggerSourceId(sourceId);
    return this.#withDB(true, context, (db) => {
      db.prepare(
        "UPDATE outputs SET active=0 WHERE source_id=? AND session_id=?",
      ).run(sourceId, this.#session);
    });
  }
  #assertCurrentOutput(db: DatabaseSync, sourceId: string): void {
    const output = db
      .prepare(
        "SELECT o.rule_id,o.revision,r.revision AS current_revision,r.enabled FROM outputs o LEFT JOIN rules r ON r.id=o.rule_id WHERE o.source_id=? AND o.active=1 AND o.session_id=?",
      )
      .get(sourceId, this.#session);
    if (!output)
      triggerFailure(
        "MOBILE_TRIGGER_SOURCE_INACTIVE",
        "Explicitly activate this exact current Core producer first.",
      );
    if (output.revision !== output.current_revision || output.enabled !== 1)
      triggerFailure(
        "MOBILE_TRIGGER_REVISION_STALE",
        "The rule changed. Stop this derived producer without closing the shared Native event pump.",
      );
  }
  /** The coordinator must stop only this derived resource when the revision is stale. */
  async assertActivationCurrent(
    sourceId: string,
    context?: MobileCallContext,
  ): Promise<void> {
    triggerSourceId(sourceId);
    return this.#withDB(true, context, (db) =>
      this.#assertCurrentOutput(db, sourceId),
    );
  }
  /** Used for replaying a Native prefix which Core accepted before local derivation completed. */
  async inputCheckpoint(
    sourceId: string,
    context?: MobileCallContext,
  ): Promise<{ throughSequence: number; lostCount: number }> {
    triggerSourceId(sourceId);
    return this.#withDB(true, context, (db) => {
      this.#assertCurrentOutput(db, sourceId);
      const row = db
        .prepare("SELECT through_sequence,lost FROM inputs WHERE source_id=?")
        .get(sourceId);
      if (!row)
        triggerFailure(
          "MOBILE_TRIGGER_SOURCE_MISMATCH",
          "The trigger upstream checkpoint is unavailable.",
        );
      return {
        throughSequence: Number(row.through_sequence),
        lostCount: Number(row.lost),
      };
    });
  }
  /** Publish this actually observed durable high-water before reporting a derived source caught up. */
  async outputCheckpoint(
    sourceId: string,
    context?: MobileCallContext,
  ): Promise<{
    producedThroughSequence: number;
    acceptedThroughSequence: number;
  }> {
    triggerSourceId(sourceId);
    return this.#withDB(true, context, (db) => {
      this.#assertCurrentOutput(db, sourceId);
      const row = db
        .prepare("SELECT produced,accepted FROM outputs WHERE source_id=?")
        .get(sourceId)!;
      return {
        producedThroughSequence: Number(row.produced),
        acceptedThroughSequence: Number(row.accepted),
      };
    });
  }
  /** One publisher's rule match, pending fact and input watermark commit atomically. Native ACK waits for all sinks. */
  async observe(
    sourceId: string,
    raw: TriggerInputEvent,
    context?: MobileCallContext,
  ): Promise<{ duplicate: boolean; matched: number; throughSequence: number }> {
    triggerSourceId(sourceId);
    const event = validateTriggerEvent(raw),
      digest = triggerEventDigest(event);
    return this.#withDB(true, context, (db) => {
      this.#assertCurrentOutput(db, sourceId);
      const checkpoint = db
        .prepare("SELECT * FROM inputs WHERE source_id=?")
        .get(sourceId);
      if (!checkpoint)
        triggerFailure(
          "MOBILE_TRIGGER_SOURCE_MISMATCH",
          "Explicitly activate a rule for this upstream source first.",
        );
      const through = Number(checkpoint.through_sequence);
      if (event.sequence <= through) {
        if (
          event.sequence === through &&
          checkpoint.last_event_id &&
          (checkpoint.last_event_id !== event.eventId ||
            checkpoint.last_digest !== digest)
        )
          triggerFailure(
            "MOBILE_TRIGGER_INPUT_CONFLICT",
            "A trigger input sequence was reused with different metadata.",
          );
        return { duplicate: true, matched: 0, throughSequence: through };
      }
      if (event.sequence !== through + 1)
        triggerFailure(
          "MOBILE_TRIGGER_INPUT_GAP",
          "Persist an explicit upstream gap before advancing the trigger input.",
        );
      const selected = db
        .prepare(
          `SELECT o.source_id,o.revision AS output_revision,r.* FROM outputs o JOIN rules r ON r.id=o.rule_id
        WHERE o.source_id=? AND o.active=1 AND o.session_id=? AND r.enabled=1 AND o.revision=r.revision AND o.after_sequence<?`,
        )
        .all(sourceId, this.#session, event.sequence)
        .filter((row) => triggerMatches(rule(row), event));
      const pendingCount = Number(
        db.prepare("SELECT count(*) n FROM pending").get()?.n,
      );
      if (pendingCount + selected.length > triggerLimits.pending)
        triggerFailure(
          "MOBILE_TRIGGER_QUEUE_FULL",
          "The trigger pending queue is full; the upstream event remains unacknowledged.",
        );
      for (const row of selected) {
        const sourceId = String(row.source_id),
          id = randomUUID(),
          createdAt = Date.now();
        const sequence =
          Number(
            db
              .prepare("SELECT produced FROM outputs WHERE source_id=?")
              .get(sourceId)?.produced,
          ) + 1;
        triggerSequence(sequence, true);
        const fired: TriggerFiredEvent = {
          eventId: id,
          sequence,
          type: "trigger.fired",
          occurredAt: event.occurredAt,
          data: {
            ruleId: String(row.id),
            revision: Number(row.revision),
            runId: id,
            inputEventId: event.eventId,
            inputSequence: event.sequence,
            inputType: event.type,
          },
        };
        db.prepare("INSERT INTO pending VALUES (?,?,?)").run(
          sourceId,
          sequence,
          JSON.stringify(fired),
        );
        db.prepare("UPDATE outputs SET produced=? WHERE source_id=?").run(
          sequence,
          sourceId,
        );
        db.prepare(
          "INSERT INTO history VALUES (?,?,?,'pending',?,?,?,?,?,?)",
        ).run(
          id,
          String(row.id),
          Number(row.revision),
          createdAt,
          sourceId,
          sequence,
          event.eventId,
          event.sequence,
          event.type,
        );
      }
      db.prepare(
        "UPDATE inputs SET through_sequence=?,last_event_id=?,last_digest=? WHERE source_id=?",
      ).run(event.sequence, event.eventId, digest, sourceId);
      this.#trimHistory(db);
      return {
        duplicate: false,
        matched: selected.length,
        throughSequence: event.sequence,
      };
    });
  }
  async observeGap(
    input: {
      sourceId: string;
      throughSequence: number;
      reason:
        | "upstream_retention"
        | "upstream_overflow"
        | "upstream_already_consumed"
        | "upstream_unavailable";
    },
    context?: MobileCallContext,
  ): Promise<void> {
    triggerSourceId(input.sourceId);
    triggerSequence(input.throughSequence);
    if (
      ![
        "upstream_retention",
        "upstream_overflow",
        "upstream_already_consumed",
        "upstream_unavailable",
      ].includes(input.reason)
    )
      triggerFailure(
        "MOBILE_INVALID_ARGUMENT",
        "The trigger gap reason is invalid.",
      );
    return this.#withDB(true, context, (db) => {
      this.#assertCurrentOutput(db, input.sourceId);
      const row = db
        .prepare("SELECT through_sequence FROM inputs WHERE source_id=?")
        .get(input.sourceId);
      if (!row)
        triggerFailure(
          "MOBILE_TRIGGER_SOURCE_MISMATCH",
          "The trigger upstream source is unavailable.",
        );
      const from = Number(row.through_sequence);
      if (input.throughSequence <= from) return;
      db.prepare(
        "UPDATE inputs SET through_sequence=?,last_event_id='',last_digest='',lost=lost+? WHERE source_id=?",
      ).run(
        input.throughSequence,
        input.throughSequence - from,
        input.sourceId,
      );
    });
  }
  async pending(
    sourceId: string,
    context?: MobileCallContext,
  ): Promise<TriggerFiredEvent[]> {
    triggerSourceId(sourceId);
    return this.#withDB(true, context, (db) => {
      // Only an explicitly activated current publisher may recover its own pending partition.
      if (
        !db
          .prepare(
            "SELECT 1 FROM outputs WHERE source_id=? AND active=1 AND session_id=?",
          )
          .get(sourceId, this.#session)
      )
        triggerFailure(
          "MOBILE_TRIGGER_SOURCE_INACTIVE",
          "Explicitly activate this exact Core source before reading pending facts.",
        );
      return db
        .prepare(
          "SELECT event_json FROM pending WHERE source_id=? ORDER BY sequence",
        )
        .all(sourceId)
        .map((row) => JSON.parse(String(row.event_json)) as TriggerFiredEvent);
    });
  }
  #settle(db: DatabaseSync, sourceId: string, sequence: number) {
    db.prepare("DELETE FROM pending WHERE source_id=? AND sequence<=?").run(
      sourceId,
      sequence,
    );
    db.prepare(
      "UPDATE history SET status='accepted' WHERE source_id=? AND sequence<=?",
    ).run(sourceId, sequence);
    db.prepare("UPDATE outputs SET accepted=? WHERE source_id=?").run(
      sequence,
      sourceId,
    );
  }
  async accepted(
    sourceId: string,
    input: {
      sequence: number;
      eventId: string;
      status: "accepted" | "duplicate";
      acceptedThroughSequence: number;
    },
    context?: MobileCallContext,
  ): Promise<void> {
    triggerSourceId(sourceId);
    triggerSequence(input.sequence, true);
    triggerSequence(input.acceptedThroughSequence);
    if (
      !["accepted", "duplicate"].includes(input.status) ||
      input.acceptedThroughSequence < input.sequence
    )
      triggerFailure(
        "MOBILE_TRIGGER_RECEIPT_INVALID",
        "The trigger did not receive a matching durable Core receipt.",
      );
    return this.#withDB(true, context, (db) => {
      const output = db
        .prepare(
          "SELECT * FROM outputs WHERE source_id=? AND active=1 AND session_id=?",
        )
        .get(sourceId, this.#session);
      if (!output)
        triggerFailure(
          "MOBILE_TRIGGER_SOURCE_INACTIVE",
          "The current trigger producer is unavailable.",
        );
      const row = db
        .prepare(
          "SELECT event_json FROM pending WHERE source_id=? AND sequence=?",
        )
        .get(sourceId, input.sequence);
      if (
        !row ||
        JSON.parse(String(row.event_json)).eventId !== input.eventId ||
        input.sequence !== Number(output.accepted) + 1
      )
        triggerFailure(
          "MOBILE_TRIGGER_RECEIPT_INVALID",
          "The receipt does not match the next retained trigger fact.",
        );
      // A higher remote checkpoint never authorizes skipping unverified local records.
      this.#settle(db, sourceId, input.sequence);
    });
  }
  #trimHistory(db: DatabaseSync) {
    const overflow =
      Number(db.prepare("SELECT count(*) n FROM history").get()?.n) -
      triggerLimits.history;
    if (overflow > 0)
      db.prepare(
        "DELETE FROM history WHERE id IN (SELECT id FROM history WHERE status<>'pending' ORDER BY created_at,id LIMIT ?)",
      ).run(overflow);
    if (
      Number(db.prepare("SELECT count(*) n FROM history").get()?.n) >
      triggerLimits.history
    )
      triggerFailure(
        "MOBILE_TRIGGER_QUEUE_FULL",
        "Pending trigger history cannot be evicted.",
      );
  }
  async testRule(id: string, context?: MobileCallContext): Promise<TriggerRun> {
    triggerRuleId(id);
    return this.#withDB(true, context, (db) => {
      const current = this.#get(db, id),
        entry: TriggerRun = {
          id: randomUUID(),
          ruleId: id,
          revision: current.revision,
          status: "tested",
          createdAt: Date.now(),
        };
      db.prepare(
        "INSERT INTO history VALUES (?,?,?,'tested',?,NULL,NULL,NULL,NULL,NULL)",
      ).run(entry.id, id, current.revision, entry.createdAt);
      this.#trimHistory(db);
      return entry;
    });
  }
  async listRuns(
    input: { limit?: number; ruleId?: string } = {},
    context?: MobileCallContext,
  ): Promise<TriggerRun[]> {
    const limit = input.limit ?? 20;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > triggerLimits.history
    )
      triggerFailure(
        "MOBILE_INVALID_ARGUMENT",
        "The trigger history limit is invalid.",
      );
    if (input.ruleId !== undefined) triggerRuleId(input.ruleId);
    return this.#withDB(
      false,
      context,
      (db) =>
        (input.ruleId === undefined
          ? db
              .prepare(
                "SELECT * FROM history ORDER BY created_at DESC,id DESC LIMIT ?",
              )
              .all(limit)
          : db
              .prepare(
                "SELECT * FROM history WHERE rule_id=? ORDER BY created_at DESC,id DESC LIMIT ?",
              )
              .all(input.ruleId, limit)
        ).map(run),
      () => [],
    );
  }
  async deleteRun(
    id: string,
    context?: MobileCallContext,
  ): Promise<{ deleted: boolean }> {
    triggerRuleId(id);
    return this.#withDB(true, context, (db) => {
      if (
        db
          .prepare("SELECT 1 FROM history WHERE id=? AND status='pending'")
          .get(id)
      )
        triggerFailure(
          "MOBILE_TRIGGER_PENDING",
          "A pending trigger fact cannot be deleted as history.",
        );
      return {
        deleted:
          Number(
            db.prepare("DELETE FROM history WHERE id=?").run(id).changes,
          ) === 1,
      };
    });
  }
  async clearRuns(
    context?: MobileCallContext,
  ): Promise<{ deleted: number; retainedPending: number }> {
    return this.#withDB(true, context, (db) => ({
      deleted: Number(
        db.prepare("DELETE FROM history WHERE status<>'pending'").run().changes,
      ),
      retainedPending: Number(
        db.prepare("SELECT count(*) n FROM pending").get()?.n,
      ),
    }));
  }
  async status(context?: MobileCallContext) {
    return this.#withDB(
      false,
      context,
      (db) => ({
        ruleCount: Number(db.prepare("SELECT count(*) n FROM rules").get()?.n),
        enabledRuleCount: Number(
          db.prepare("SELECT count(*) n FROM rules WHERE enabled=1").get()?.n,
        ),
        activeCount: Number(
          db
            .prepare(
              "SELECT count(*) n FROM outputs WHERE active=1 AND session_id=?",
            )
            .get(this.#session)?.n,
        ),
        runCount: Number(db.prepare("SELECT count(*) n FROM history").get()?.n),
        pendingCount: Number(
          db.prepare("SELECT count(*) n FROM pending").get()?.n,
        ),
        sourceCount: Number(
          db.prepare("SELECT count(*) n FROM outputs").get()?.n,
        ),
        lostInputCount: Number(
          db.prepare("SELECT coalesce(sum(lost),0) n FROM inputs").get()?.n,
        ),
        runtimeState: "explicit_activation_required",
        timeSources: "not_implemented",
        limits: triggerLimits,
      }),
      () => ({
        ruleCount: 0,
        enabledRuleCount: 0,
        activeCount: 0,
        runCount: 0,
        pendingCount: 0,
        sourceCount: 0,
        lostInputCount: 0,
        runtimeState: "explicit_activation_required",
        timeSources: "not_implemented",
        limits: triggerLimits,
      }),
    );
  }
  /** No SQLite handle or authorization is kept across calls. */
  dispose(): void {
    this.#closed = true;
  }
}
