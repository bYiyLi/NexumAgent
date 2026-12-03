import path from "node:path";
import { once } from "node:events";
import { types } from "node:util";
import { Blob, File } from "node:buffer";
import {
  AgentError,
  isAgentError,
  requireCondition,
} from "../contracts/errors.js";
import { authorizeCall, type Caller } from "../contracts/caller.js";
import {
  canonicalJson,
  digest,
  newId,
  isPlainRecord,
} from "../contracts/json.js";
import type {
  ContributionOrigin,
  JsonObject,
  JsonValue,
} from "../contracts/types.js";
import { compileMethodSchema } from "../contracts/validation.js";
import type { RunServices } from "../runtime/invocation.js";
import {
  bindHostRequests,
  type HostRequestBinding,
  type HostRequestServices,
} from "./host-requests.js";
import {
  unavailableMaintenance,
  type MaintenanceScope,
  type MaintenanceService,
} from "./maintenance.js";
import { extensionNamespace } from "../runtime/names.js";
import { NativePromiseAudit } from "../runtime/promises.js";
import { isIsolatedHandler, isolatedHandlerNormalizes, bindIsolatedHandlerInput } from "./worker-bridge.js";
import {
  createOutput,
  outputIntent,
  rebuildOutputIntent,
  type OutputOptions,
} from "../sdk/output.js";
import { unavailableState, type StateService } from "./state.js";
import { unavailableTransfer, type TransferService } from "./transfer.js";
import {
  compileEventCatalog, eventJSON, eventRegistration, eventTarget,
  type EventConsumerService, type EventPublisher, type EventSourceService,
  type EventTypeDefinition, type RegistryEventServices,
} from "./events.js";
import { snapshotBlob } from "../results/artifacts.js";
import {
  mcpResult,
  rebuildMcpResult,
  mcpLogSnapshot,
  type McpSourceIdentity,
  type McpReadScope,
  type McpResourceReader,
  type McpResolvedReader,
  type McpAccess,
} from "../results/mcp.js";
import {
  transferOffer,
  rebuildTransferOffer,
  transferSafeJSON,
} from "../transfer/offers.js";
import {
  ResourceManager,
  type ResourceInstance,
  type ResourceService,
  type ManagedResource,
} from "./resources.js";
import type {
  AccessTarget,
  ExtensionFactory,
  ExtensionHost,
  ExtensionInstance,
  Invocation,
  LogEntry,
  MethodDefinition,
  StorageReservation,
  StorageService,
} from "./api.js";

export interface ExtensionSource {
  apiVersion: 1;
  origin: ContributionOrigin;
  permissions: readonly string[];
  config?: JsonObject;
}
export interface ExtensionHandle {
  readonly id: string;
  readonly origin: ContributionOrigin;
  readonly methods: readonly JsonObject[];
  readonly eventTypes: Readonly<Record<string, EventTypeDefinition>>;
}
/** Core-only proof of one prepared successor; never passed to an extension host. */
export interface ExtensionReplacement {
  readonly previous: ExtensionHandle;
  readonly candidate: ExtensionHandle;
}
export interface RegistryPolicy {
  origin: ContributionOrigin;
  action: "prepare" | "publish" | "invoke" | "resource" | "disable";
  permissions: readonly string[];
  method?: string;
  runId?: string;
  context?: Readonly<JsonObject>;
  input?: unknown;
  target?: AccessTarget;
  scriptOrigin?: ContributionOrigin;
}
export interface RegistryOptions {
  cleanupTimeoutMs?: number;
  permissions: ReadonlySet<string>;
  /** Core's profile retention service. Only the narrow facade enters SDK code. */
  storage?: StorageService;
  events?: RegistryEventServices;
  hostRequests?(binding: HostRequestBinding): HostRequestServices | undefined;
  maintenance?(binding: MaintenanceScope): MaintenanceService;
  state?(binding: {
    readonly context: Readonly<JsonObject>;
    readonly signal: AbortSignal;
    assertCurrent(): void;
    authorize(target: AccessTarget): void;
  }): StateService;
  transfer?(binding: {
    readonly context: Readonly<JsonObject>;
    readonly runId: string;
    readonly signal: AbortSignal;
    readonly deadline: number;
    assertCurrent(): void;
    authorize(target: AccessTarget): void;
  }): TransferService;
  authorize(policy: RegistryPolicy): void;
  log(
    origin: ContributionOrigin,
    entry: LogEntry,
    runId?: string,
    operationId?: string,
  ): void;
  progress(
    origin: ContributionOrigin,
    runId: string,
    operationId: string,
    value: JsonObject,
  ): void;
}
function retiredMethodInput(_value: unknown): void {
  throw new AgentError("extension_unavailable",
    "The originating extension instance has been retired.");
}

interface Method {
  name: string;
  path: readonly string[];
  metadata: JsonObject;
  permissions: readonly string[];
  normalize?: MethodDefinition["normalize"];
  handle: MethodDefinition["handle"];
  input(value: unknown): void;
  output?: (value: unknown) => void;
}
interface Entry {
  source: ExtensionSource;
  key: string;
  factory: ExtensionFactory;
  handle: ExtensionHandle;
  controller: AbortController;
  resources: ResourceInstance;
  protected: WeakSet<object>;
  storage: Set<() => void>;
  storagePending: Set<Promise<unknown>>;
  storageDone?: AbortController;
  methods: Method[];
  eventCatalog: ReturnType<typeof compileEventCatalog>;
  state:
    "preparing" | "ready" | "published" | "stopping" | "failed" | "disabled";
  calls: number;
  scripts: number;
  instance?: ExtensionInstance;
  preparation: Promise<ExtensionHandle>;
  recovery?: Promise<ExtensionHandle>;
  disposal?: Promise<JsonObject>;
  disposeTask?: Promise<void>;
  disposeDone?: AbortController;
  disposed?: boolean;
  disposeFailed?: boolean;
  dispose?: ExtensionInstance["dispose"];
  resourceTask?: Promise<void>;
  resourceDone?: AbortController;
  resourceReport?: JsonObject;
  resourceFailed?: boolean;
  replaces?: Entry;
  replacement?: Entry;
  replacementPreparation?: Promise<ExtensionReplacement>;
}
interface Replacement {
  previous: Entry;
  candidate: Entry;
  state: "prepared" | "retiring" | "retired" | "published";
  retirement?: Promise<JsonObject>;
}
function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}
const json = <T>(value: T): T => frozen(JSON.parse(canonicalJson(value)) as T);
// V8's native lazy stack accessor is data-bearing infrastructure, not an
// extension getter. It must remain usable without evaluating arbitrary getters.
const nativeStack = Object.getOwnPropertyDescriptor(new Error(), "stack");
const blobInternals = new Set(Reflect.ownKeys(new Blob([])));
const fileInternals = new Set(Reflect.ownKeys(new File([], "snapshot")));
const dataConstructors = [
  Object,
  Array,
  Date,
  RegExp,
  Map,
  Set,
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
  AggregateError,
  ArrayBuffer,
  SharedArrayBuffer,
  DataView,
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
];
const nativeDataConstructors = new Set(
  dataConstructors.map((value) => Function.prototype.toString.call(value)),
);
const dataPrototypes = new Set<object>([
  ...dataConstructors.map((value) => value.prototype),
  Object.getPrototypeOf(Uint8Array.prototype),
  Buffer.prototype,
  URL.prototype,
  Blob.prototype,
  File.prototype,
  AgentError.prototype,
]);
for (const sample of [new Blob([]), new File([], "snapshot")]) {
  for (const key of Reflect.ownKeys(sample)) {
    const value = Reflect.get(sample, key);
    if (value && typeof value === "object")
      dataPrototypes.add(Object.getPrototypeOf(value));
  }
}
type ViewConstructor = {
  new (
    buffer: ArrayBufferLike,
    byteOffset?: number,
    length?: number,
  ): ArrayBufferView;
  readonly BYTES_PER_ELEMENT: number;
};
const byteViews = new Map<string, ViewConstructor>([
  ["Int8Array", Int8Array],
  ["Uint8Array", Uint8Array],
  ["Uint8ClampedArray", Uint8ClampedArray],
  ["Int16Array", Int16Array],
  ["Uint16Array", Uint16Array],
  ["Int32Array", Int32Array],
  ["Uint32Array", Uint32Array],
  ["Float32Array", Float32Array],
  ["Float64Array", Float64Array],
  ["BigInt64Array", BigInt64Array],
  ["BigUint64Array", BigUint64Array],
]);
const float16 = Reflect.get(globalThis, "Float16Array");
if (typeof float16 === "function") {
  byteViews.set("Float16Array", float16 as ViewConstructor);
  dataPrototypes.add(float16.prototype);
  nativeDataConstructors.add(Function.prototype.toString.call(float16));
}
const typedPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
nativeDataConstructors.add(
  Function.prototype.toString.call(
    Object.getOwnPropertyDescriptor(typedPrototype, "constructor")!.value,
  ),
);
const intrinsicGet = (prototype: object, key: PropertyKey) =>
  Object.getOwnPropertyDescriptor(prototype, key)!.get!;
const typedBuffer = intrinsicGet(typedPrototype, "buffer");
const typedOffset = intrinsicGet(typedPrototype, "byteOffset");
const typedLength = intrinsicGet(typedPrototype, "byteLength");
const typedName = intrinsicGet(typedPrototype, Symbol.toStringTag);
const typedValues = Uint8Array.prototype.values;
const typedSet = Uint8Array.prototype.set;
const viewBuffer = intrinsicGet(DataView.prototype, "buffer");
const viewOffset = intrinsicGet(DataView.prototype, "byteOffset");
const viewLength = intrinsicGet(DataView.prototype, "byteLength");
const bufferLength = intrinsicGet(ArrayBuffer.prototype, "byteLength");
const sharedLength = intrinsicGet(SharedArrayBuffer.prototype, "byteLength");
const urlHref = intrinsicGet(URL.prototype, "href");
const regexpSource = intrinsicGet(RegExp.prototype, "source");
const regexpFlags = [
  ["hasIndices", "d"],
  ["global", "g"],
  ["ignoreCase", "i"],
  ["multiline", "m"],
  ["dotAll", "s"],
  ["unicode", "u"],
  ["unicodeSets", "v"],
  ["sticky", "y"],
].map(
  ([name, flag]) => [intrinsicGet(RegExp.prototype, name!), flag!] as const,
);
interface ResultSnapshot {
  copies: Map<object, object>;
  internalOnly: Set<object>;
  bytes: number;
  nodes: number;
  diagnostic?: boolean;
}
// Match the largest supported inline byte budget; transport/encoder still
// applies the configured media limits and counts repeated delivery occurrences.
const snapshotByteLimit = 128 * 1024 * 1024;
const segment = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  Buffer.byteLength(value) <= 1024 &&
  !/[\0\r\n]/.test(value);
const same = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

/** Core factory/method lifecycle. Package parsing and five-contribution preparation own publication readiness. */
export class ExtensionRegistry {
  readonly resources: ResourceManager;
  #options: RegistryOptions;
  #entries = new Set<Entry>();
  #handles = new WeakMap<ExtensionHandle, Entry>();
  #preparationFailures = new WeakMap<object, ExtensionHandle>();
  #packageMaintenance = new Set<Entry>();
  #replacements = new WeakMap<ExtensionReplacement, Replacement>();
  constructor(resources: ResourceManager, options: RegistryOptions) {
    this.resources = resources;
    this.#options = { ...options, permissions: new Set(options.permissions) };
    requireCondition(
      Number.isSafeInteger(options.cleanupTimeoutMs ?? 5000) &&
        (options.cleanupTimeoutMs ?? 5000) > 0 &&
        (options.cleanupTimeoutMs ?? 5000) <= 30000,
      "invalid_extension_options",
      "Extension cleanup observation must be positive and bounded.",
    );
  }
  #authorize(policy: RegistryPolicy): void {
    authorizeCall(() => this.#options.authorize(policy));
  }
  prepare(
    value: ExtensionSource,
    factory: ExtensionFactory,
  ): Promise<ExtensionHandle> {
    return this.#prepare(value, factory);
  }
  /** Prepare exactly one hidden successor while its published predecessor keeps serving. */
  prepareReplacement(
    previousHandle: ExtensionHandle,
    value: ExtensionSource,
    factory: ExtensionFactory,
  ): Promise<ExtensionReplacement> {
    const previous = this.#entry(previousHandle);
    this.#instance(previous);
    requireCondition(
      previous.state === "published",
      "extension_not_ready",
      "A replacement must name this Registry's published source instance.",
    );
    if (previous.replacement) {
      const candidate = previous.replacement;
      requireCondition(
        candidate.key === digest(json(value)) && candidate.factory === factory,
        "extension_busy",
        "Another successor already reserves this source instance.",
      );
      return candidate.replacementPreparation!;
    }
    const prepared = this.#prepare(value, factory, previous);
    const preparation = prepared.then((handle) => {
      const candidate = this.#entry(handle);
      const token: ExtensionReplacement = Object.freeze({
        previous: previous.handle,
        candidate: handle,
      });
      this.#replacements.set(token, {
        previous,
        candidate,
        state: "prepared",
      });
      return token;
    });
    const candidate = previous.replacement as Entry | undefined;
    if (candidate) candidate.replacementPreparation = preparation;
    void preparation.catch(() => {});
    return preparation;
  }
  #prepare(
    value: ExtensionSource,
    factory: ExtensionFactory,
    replaces?: Entry,
  ): Promise<ExtensionHandle> {
    const source = json(value);
    requireCondition(
      source.apiVersion === 1 &&
        source.origin &&
        segment(source.origin.version) &&
        segment(source.origin.revision) &&
        segment(source.origin.owner) &&
        segment(source.origin.namespace) &&
        ["platform", "extension"].includes(source.origin.type) &&
        typeof factory === "function",
      "invalid_extension",
      "An extension needs its actual source/version, supported API and factory.",
    );
    if (source.origin.type === "extension")
      extensionNamespace(source.origin.namespace);
    else
      requireCondition(
        [
          "nexum",
          "sh",
          "output",
          "transfer",
          "runtime",
          "state",
          "maintenance",
        ].includes(source.origin.namespace),
        "invalid_namespace",
        "A platform source must use its registered namespace.",
      );
    requireCondition(
      Array.isArray(source.permissions) &&
        new Set(source.permissions).size === source.permissions.length &&
        source.permissions.every(
          (permission) =>
            typeof permission === "string" &&
            this.#options.permissions.has(permission),
        ),
      "invalid_extension_permissions",
      "The extension must declare known permissions explicitly.",
    );
    requireCondition(
      !Object.hasOwn(source, "bindingPath") &&
        !Object.hasOwn(source, "scriptName"),
      "invalid_namespace",
      "An SDK uses its registered namespace directly; alternate bindings are not supported.",
    );
    this.#authorize({
      origin: source.origin,
      action: "prepare",
      permissions: source.permissions,
    });
    const key = digest(source);
    if (replaces)
      requireCondition(
        replaces.source.origin.type === source.origin.type &&
          replaces.source.origin.owner === source.origin.owner &&
          replaces.source.origin.namespace === source.origin.namespace,
        "extension_replacement_mismatch",
        "A successor must keep its exact source owner and SDK root.",
      );
    const previous = [...this.#entries].find(
      (entry) =>
        entry !== replaces &&
        entry.source.origin.namespace!.toLowerCase() ===
          source.origin.namespace!.toLowerCase(),
    );
    if (previous) {
      requireCondition(
        previous.key === key &&
          previous.factory === factory &&
          ["preparing", "ready", "published", "failed"].includes(
            previous.state,
          ),
        "namespace_conflict",
        "A source already owns this namespace.",
      );
      if (previous.state === "failed") {
        if (!previous.recovery) {
          const recovery = this.#cleanup(previous).then((cleanup) => {
            if (cleanup.status !== "disabled") {
              const failure = new AgentError(
                "extension_cleanup_pending",
                "The failed instance must finish cleanup before another initialization.",
                { extensionId: previous.handle.id, cleanup },
              );
              this.#preparationFailures.set(failure, previous.handle);
              throw failure;
            }
            this.#forget(previous);
            return this.prepare(source, factory);
          });
          previous.recovery = recovery;
          void recovery
            .finally(() => {
              if (previous.recovery === recovery) previous.recovery = undefined;
            })
            .catch(() => {});
        }
        return previous.recovery;
      }
      return previous.preparation;
    }
    const controller = new AbortController();
    const handle = {
      id: newId("extension"),
      origin: source.origin,
      methods: [] as JsonObject[],
      eventTypes: {} as Readonly<Record<string, EventTypeDefinition>>,
    };
    const preparation = Promise.withResolvers<ExtensionHandle>();
    void preparation.promise.catch(() => {});
    const entry: Entry = {
      source,
      key,
      factory,
      controller,
      state: "preparing",
      calls: 0,
      scripts: 0,
      methods: [],
      eventCatalog: compileEventCatalog(undefined),
      protected: new WeakSet(),
      storage: new Set(),
      storagePending: new Set(),
      preparation: preparation.promise,
      handle,
      resources: undefined!,
      ...(replaces ? { replaces } : {}),
    };
    this.#entries.add(entry);
    this.#handles.set(handle, entry);
    if (replaces) replaces.replacement = entry;
    try {
      entry.resources = this.resources.instance(source.origin, {
        signal: controller.signal,
        assertActive: () => this.#instance(entry),
        authorize: () =>
          this.#authorize({
            origin: source.origin,
            action: "resource",
            permissions: source.permissions,
          }),
      });
    } catch (error) {
      this.#forget(entry);
      this.#handles.delete(handle);
      preparation.reject(error);
      return preparation.promise;
    }
    // Defer initialization until this one shared promise and namespace reservation exist.
    void Promise.resolve()
      .then(() => this.#initialize(entry))
      .then(preparation.resolve, preparation.reject);
    return entry.preparation;
  }
  #forget(entry: Entry): void {
    this.#entries.delete(entry);
    // Forget is reached only after confirmed retirement (or before any
    // method was registered). Old handle metadata remains inspectable, but
    // a retained handle or stale binding must not pin compiled validators.
    for (const method of entry.methods) {
      method.input = retiredMethodInput;
      method.output = undefined;
    }
    entry.methods = [];
    entry.eventCatalog = compileEventCatalog(undefined);
    if (entry.replaces?.replacement === entry)
      entry.replaces.replacement = undefined;
    entry.replaces = undefined;
    entry.replacementPreparation = undefined;
  }
  #instance(entry: Entry): void {
    requireCondition(
      !this.#packageMaintenance.has(entry),
      "extension_busy",
      "The package is reserved for an approved dependency change.",
    );
    requireCondition(
      this.#entries.has(entry) &&
        ["preparing", "ready", "published"].includes(entry.state) &&
        !entry.controller.signal.aborted,
      "extension_unavailable",
      "The originating extension instance is not available.",
    );
  }
  #protectResources(entry: Entry, inner: ResourceService): ResourceService {
    const protect = <T extends { value: object }>(value: T): T => {
      entry.protected.add(value);
      entry.protected.add(value.value);
      return value;
    };
    const api: ResourceService = Object.freeze({
      register: async <T extends ManagedResource>(input: {
        kind: string;
        value: T;
      }) => {
        // A synchronous handler may start registration without awaiting it and
        // immediately return its controller. Protect the value before yielding.
        if (
          input?.value &&
          (typeof input.value === "object" || typeof input.value === "function")
        )
          entry.protected.add(input.value);
        return protect(await inner.register(input));
      },
      get: async <T extends ManagedResource>(id: string) =>
        protect(await inner.get<T>(id)),
      handoff: (id: string) => inner.handoff(id),
      describe: (id: string) => inner.describe(id),
      list: (query?: Parameters<ResourceService["list"]>[0]) =>
        inner.list(query),
    });
    entry.protected.add(api);
    return api;
  }
  #storage(
    entry: Entry,
    signal: AbortSignal,
    assertAllowed: () => void,
  ): StorageService {
    const check = () => {
      signal.throwIfAborted();
      this.#instance(entry);
      requireCondition(
        entry.source.permissions.includes("storage.reserve"),
        "undeclared_permission",
        "The source must declare storage.reserve before reserving managed space.",
      );
      assertAllowed();
      signal.throwIfAborted();
      this.#instance(entry);
    };
    const api: StorageService = Object.freeze({
      reserve: async (bytes: number) => {
        check();
        requireCondition(
          Number.isSafeInteger(bytes) && bytes > 0,
          "invalid_storage_reservation",
          "Reserve a positive safe byte count before managed allocation.",
        );
        const provider = this.#options.storage;
        requireCondition(
          provider,
          "storage_unavailable",
          "No profile storage reservation provider is configured.",
        );
        requireCondition(
          typeof provider === "object" &&
            !types.isProxy(provider) &&
            !types.isPromise(provider),
          "storage_configuration",
          "Storage must use the trusted synchronous service facade.",
        );
        let owner: object | null = provider,
          descriptor: PropertyDescriptor | undefined;
        while (owner && !descriptor) {
          requireCondition(
            !types.isProxy(owner),
            "storage_configuration",
            "Storage service prototypes cannot be proxies.",
          );
          descriptor = Object.getOwnPropertyDescriptor(owner, "reserve");
          owner = Object.getPrototypeOf(owner);
        }
        requireCondition(
          descriptor &&
            "value" in descriptor &&
            typeof descriptor.value === "function" &&
            !types.isProxy(descriptor.value),
          "storage_configuration",
          "Storage must expose its ordinary reserve method.",
        );
        const reserve = descriptor.value as StorageService["reserve"];
        entry.protected.add(provider);
        entry.protected.add(reserve);
        const pending = (async () => {
          const ticket: unknown = await Reflect.apply(reserve, provider, [
            bytes,
          ]);
          requireCondition(
            ticket &&
              typeof ticket === "object" &&
              !types.isProxy(ticket) &&
              !types.isPromise(ticket),
            "storage_configuration",
            "Storage must return its narrow reservation ticket.",
          );
          entry.protected.add(ticket);
          let owner: object | null = ticket,
            releaseDescriptor: PropertyDescriptor | undefined;
          while (owner && !releaseDescriptor) {
            requireCondition(
              !types.isProxy(owner),
              "storage_configuration",
              "Storage ticket prototypes cannot be proxies.",
            );
            releaseDescriptor = Object.getOwnPropertyDescriptor(
              owner,
              "release",
            );
            owner = Object.getPrototypeOf(owner);
          }
          requireCondition(
            releaseDescriptor &&
              "value" in releaseDescriptor &&
              typeof releaseDescriptor.value === "function" &&
              !types.isProxy(releaseDescriptor.value),
            "storage_configuration",
            "Storage tickets must expose their ordinary synchronous release method.",
          );
          const innerRelease =
            releaseDescriptor.value as StorageReservation["release"];
          entry.protected.add(innerRelease);
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            entry.storage.delete(release);
            // Cleanup intentionally does not consult the ended invocation or
            // revoked authority. The Core ticket itself owns the one refund.
            authorizeCall(() => Reflect.apply(innerRelease, ticket, []));
          };
          const facade = Object.freeze({ release });
          entry.protected.add(facade);
          entry.protected.add(release);
          entry.storage.add(release);
          try {
            check();
            return facade;
          } catch (cause) {
            release();
            throw cause;
          }
        })();
        if (!entry.storagePending.size)
          entry.storageDone = new AbortController();
        entry.storagePending.add(pending);
        entry.calls++;
        try {
          return await pending;
        } finally {
          entry.calls--;
          entry.storagePending.delete(pending);
          if (!entry.storagePending.size) entry.storageDone?.abort();
        }
      },
    });
    entry.protected.add(api);
    entry.protected.add(api.reserve);
    return api;
  }
  #protectMaintenance(
    entry: Entry,
    inner: MaintenanceService,
    assertAllowed: (access: string) => void,
  ): MaintenanceService {
    if (types.isPromise(inner))
      void Promise.prototype.then.call(inner, undefined, () => {});
    requireCondition(
      isPlainRecord(inner),
      "maintenance_configuration",
      "A maintenance provider must synchronously return the public service.",
    );
    const api: Record<string, unknown> = {};
    entry.protected.add(inner);
    const method = (
      owner: Record<string, unknown>,
      name: string,
      access: string,
    ) => {
      const descriptor = Object.getOwnPropertyDescriptor(owner, name);
      requireCondition(
        descriptor &&
          "value" in descriptor &&
          typeof descriptor.value === "function" &&
          !types.isProxy(descriptor.value),
        "maintenance_configuration",
        "A maintenance provider must expose the documented ordinary methods.",
      );
      const handler = descriptor.value as (...args: unknown[]) => unknown;
      entry.protected.add(handler);
      const wrapper = (...args: unknown[]) => {
        assertAllowed(access);
        return Reflect.apply(handler, owner, args);
      };
      entry.protected.add(wrapper);
      return wrapper;
    };
    for (const [group, names] of Object.entries({
      packages: ["install", "update", "remove"],
      extensions: ["enable", "disable"],
      mcp: ["add", "update", "remove"],
      api: ["import", "update", "remove"],
    })) {
      const descriptor = Object.getOwnPropertyDescriptor(inner, group);
      requireCondition(
        descriptor && "value" in descriptor && isPlainRecord(descriptor.value),
        "maintenance_configuration",
        "The maintenance provider is missing a public method group.",
      );
      const owner = descriptor.value as Record<string, unknown>;
      entry.protected.add(owner);
      const groupApi: Record<string, unknown> = {};
      for (const name of names)
        groupApi[name] = method(owner, name, `${group}.${name}`);
      api[group] = Object.freeze(groupApi);
      entry.protected.add(groupApi);
    }
    for (const name of ["get", "list", "cancel"])
      api[name] = method(
        inner as unknown as Record<string, unknown>,
        name,
        name,
      );
    entry.protected.add(api);
    return Object.freeze(api) as unknown as MaintenanceService;
  }
  #protectTransfer(
    entry: Entry,
    inner: TransferService,
    assertAllowed: (method: string) => void,
  ): TransferService {
    if (types.isPromise(inner))
      void Promise.prototype.then.call(inner, undefined, () => {});
    requireCondition(
      inner &&
        typeof inner === "object" &&
        !types.isProxy(inner) &&
        !types.isPromise(inner) &&
        ["createUpload", "createDownload", "get", "list", "cancel"].every(
          (name) => typeof Reflect.get(inner, name) === "function",
        ),
      "transfer_configuration",
      "A transfer provider must synchronously return the five public methods.",
    );
    const invoke = <T>(method: string, action: () => T): T => {
      assertAllowed(method);
      return action();
    };
    const api: TransferService = Object.freeze({
      createUpload: (options: Parameters<TransferService["createUpload"]>[0]) =>
        invoke("createUpload", () => inner.createUpload(options)),
      createDownload: (
        options: Parameters<TransferService["createDownload"]>[0],
      ) => invoke("createDownload", () => inner.createDownload(options)),
      get: (
        id: Parameters<TransferService["get"]>[0],
        options?: Parameters<TransferService["get"]>[1],
      ) => invoke("get", () => inner.get(id, options)),
      list: (options?: Parameters<TransferService["list"]>[0]) =>
        invoke("list", () => inner.list(options)),
      cancel: (id: Parameters<TransferService["cancel"]>[0]) =>
        invoke("cancel", () => inner.cancel(id)),
    });
    entry.protected.add(inner);
    entry.protected.add(api);
    for (const method of Object.values(api)) entry.protected.add(method);
    return api;
  }
  #eventSources(entry: Entry): EventSourceService {
    const current = () => {
      this.#instance(entry);
      requireCondition(entry.state === "published", "event_source_not_published",
        "An event source can start only after its complete extension is published.");
      requireCondition(entry.source.permissions.includes("resource"), "undeclared_permission",
        "An event producer must declare resource permission.");
    };
    const inner = this.#options.events!.source({ sourceInstanceId: entry.resources.id,
      signal: entry.controller.signal, assertCurrent: current });
    requireCondition(inner && typeof inner === "object" && !types.isProxy(inner) &&
      !types.isPromise(inner) && typeof inner.register === "function",
    "event_service_configuration", "Core must supply an actual event source service.");
    const api: EventSourceService = Object.freeze<EventSourceService>({
      register: async (input) => {
        current();
        const fixed = eventRegistration(input, entry.eventCatalog.definitions);
        const publisher = await inner.register(fixed);
        current();
        requireCondition(publisher && typeof publisher === "object" && !types.isProxy(publisher) &&
          segment(publisher.sourceId) && Number.isSafeInteger(publisher.acceptedThroughSequence) &&
          publisher.acceptedThroughSequence >= 0 &&
          ["authorize", "publish", "reportGap", "checkpoint"].every((name) =>
            typeof Reflect.get(publisher, name) === "function"),
        "event_service_configuration", "Core did not return an actual event publisher.");
        const wrapped: EventPublisher = Object.freeze<EventPublisher>({
          sourceId: publisher.sourceId,
          acceptedThroughSequence: publisher.acceptedThroughSequence,
          authorize: (target) => {
            current();
            const result = publisher.authorize(eventTarget(target));
            requireCondition(result === undefined, "event_service_configuration",
              "Event authorization must finish synchronously in Core.");
            current();
          },
          publish: async (event) => {
            current();
            const value = entry.eventCatalog.validate(event);
            requireCondition(fixed.eventTypes.includes(value.type), "invalid_extension_event",
              "The event type was not registered for this source.");
            const receipt = await publisher.publish(value);
            current();
            return eventJSON(receipt, 4096);
          },
          reportGap: async (input) => {
            current();
            const value = eventJSON(input, 4096);
            requireCondition(isPlainRecord(value) &&
              Object.keys(value).every((key) => ["fromSequence", "toSequence", "reason"].includes(key)) &&
              Number.isSafeInteger(value.fromSequence) && value.fromSequence > 0 &&
              Number.isSafeInteger(value.toSequence) && value.toSequence >= value.fromSequence &&
              ["upstream_retention", "upstream_overflow", "upstream_already_consumed", "upstream_unavailable"].includes(value.reason),
            "invalid_extension_event", "A gap needs its exact sequence range and reason.");
            const receipt = await publisher.reportGap(value);
            current();
            return eventJSON(receipt, 4096);
          },
          checkpoint: async (input) => {
            current();
            const value = eventJSON(input, 4096);
            requireCondition(isPlainRecord(value) && Object.keys(value).length === 1 &&
              Number.isSafeInteger(value.producedThroughSequence) && value.producedThroughSequence >= 0,
            "invalid_extension_event", "A checkpoint needs the observed stream high-water mark.");
            await publisher.checkpoint(value);
            current();
          },
        });
        entry.protected.add(publisher);
        entry.protected.add(wrapped);
        for (const value of Object.values(wrapped))
          if (typeof value === "function") entry.protected.add(value);
        return wrapped;
      },
    });
    entry.protected.add(inner);
    entry.protected.add(api);
    entry.protected.add(api.register);
    return api;
  }
  #eventConsumer(entry: Entry, runId: string, signal: AbortSignal,
    current: () => void, permissions: readonly string[]): EventConsumerService | undefined {
    if (!this.#options.events) return undefined;
    const allowed = () => {
      current();
      requireCondition(permissions.includes("resource"), "undeclared_permission",
        "Event consumption requires declared resource permission.");
    };
    const inner = this.#options.events.consumer({ sourceInstanceId: entry.resources.id,
      runId, signal, assertCurrent: allowed });
    requireCondition(inner && typeof inner === "object" && !types.isProxy(inner) &&
      !types.isPromise(inner) && inner.sources && typeof inner.sources.list === "function" &&
      typeof inner.poll === "function" && typeof inner.ack === "function",
    "event_service_configuration", "Core must supply an actual event consumer service.");
    const api: EventConsumerService = Object.freeze<EventConsumerService>({
      sources: Object.freeze({ list: async () => {
        allowed();
        const result = await inner.sources.list();
        allowed();
        return eventJSON(result, 60 * 1024);
      } }),
      poll: async (input) => {
        allowed();
        const value = eventJSON(input, 16 * 1024);
        requireCondition(isPlainRecord(value) && segment(value.sourceId) &&
          Object.keys(value).every((key) => ["sourceId", "cursor", "limit"].includes(key)) &&
          (value.cursor === undefined || segment(value.cursor)) &&
          (value.limit === undefined || (Number.isSafeInteger(value.limit) && value.limit >= 1 && value.limit <= 100)),
        "invalid_extension_event", "Poll needs one current source and a bounded cursor/page size.");
        const result = await inner.poll(value);
        allowed();
        return eventJSON(result, 60 * 1024);
      },
      ack: async (input) => {
        allowed();
        const value = eventJSON(input, 16 * 1024);
        requireCondition(isPlainRecord(value) && Object.keys(value).length === 2 &&
          segment(value.sourceId) && segment(value.cursor), "invalid_extension_event",
        "ACK needs the exact source and Core-issued cursor.");
        await inner.ack(value);
        allowed();
      },
    });
    for (const value of [inner, api, api.sources, ...Object.values(api), api.sources.list])
      if (value && (typeof value === "object" || typeof value === "function")) entry.protected.add(value);
    return api;
  }
  async #initialize(entry: Entry): Promise<ExtensionHandle> {
    const audit = new NativePromiseAudit();
    const root = this.resources.store.root;
    const eventSources = this.#options.events ? this.#eventSources(entry) : undefined;
    const host: ExtensionHost = Object.freeze({
      context: json({
        agentId: this.resources.store.binding.agentId,
        profile: this.resources.store.binding.profile,
        paths: {
          work: root,
          resources: path.join(root, "resources"),
          logs: path.join(root, "logs"),
        },
      }),
      config: json(entry.source.config ?? {}),
      signal: entry.controller.signal,
      resources: this.#protectResources(entry, entry.resources.resources),
      storage: this.#storage(entry, entry.controller.signal, () =>
        this.#authorize({
          origin: entry.source.origin,
          action: "resource",
          permissions: ["storage.reserve"],
        }),
      ),
      ...(eventSources ? { events: eventSources } : {}),
      authorize: (target: AccessTarget) => {
        this.#instance(entry);
        const fixed = json(target) as unknown as AccessTarget;
        requireCondition(
          Object.keys(fixed).every((key) =>
            ["type", "value", "access"].includes(key),
          ) &&
            ["path", "url", "resource", "connection"].includes(fixed.type) &&
            segment(fixed.value) &&
            segment(fixed.access),
          "invalid_access_target",
          "Instance authorization needs an explicit path, URL, resource or connection target.",
        );
        this.#authorize({
          origin: entry.source.origin,
          action: "resource",
          permissions: entry.source.permissions,
          target: fixed,
        });
        this.#instance(entry);
      },
      log: (value: LogEntry) => this.#log(entry, value),
    });
    entry.protected.add(host);
    entry.protected.add(host.config);
    entry.protected.add(host.context);
    try {
      const candidate = await audit.run(() => entry.factory(host));
      requireCondition(
        candidate && typeof candidate === "object" && !types.isProxy(candidate),
        "invalid_extension",
        "A factory must return a complete method table.",
      );
      entry.instance = candidate;
      entry.protected.add(candidate);
      const eventDeclaration = Object.getOwnPropertyDescriptor(candidate, "eventTypes");
      requireCondition(!eventDeclaration || "value" in eventDeclaration,
        "invalid_event_catalog", "Event declarations must be stable data properties.");
      entry.eventCatalog = compileEventCatalog(eventDeclaration?.value);
      let prototype: object | null = candidate;
      while (prototype) {
        requireCondition(
          !types.isProxy(prototype),
          "invalid_extension",
          "An instance cannot hide lifecycle callbacks behind a proxy.",
        );
        const dispose = Object.getOwnPropertyDescriptor(prototype, "dispose");
        if (dispose) {
          requireCondition(
            "value" in dispose &&
              (dispose.value === undefined ||
                typeof dispose.value === "function"),
            "invalid_extension",
            "dispose must be an actual lifecycle function.",
          );
          entry.dispose = dispose.value;
          break;
        }
        prototype = Object.getPrototypeOf(prototype);
      }
      const table = Object.getOwnPropertyDescriptor(candidate, "methods");
      requireCondition(
        table && "value" in table && isPlainRecord(table.value),
        "invalid_extension",
        "The method table must be a stable data property.",
      );
      const declarations = table.value as Readonly<
        Record<string, MethodDefinition>
      >;
      const methods: Method[] = [];
      for (const name of Object.keys(declarations)) {
        requireCondition(
          segment(name),
          "invalid_method",
          "A method name must be bounded text.",
        );
        const descriptor = Object.getOwnPropertyDescriptor(declarations, name);
        requireCondition(
          descriptor &&
            "value" in descriptor &&
            descriptor.value &&
            typeof descriptor.value === "object" &&
            !types.isProxy(descriptor.value),
          "invalid_method",
          "Method declarations must be stable data properties.",
        );
        const fields = Object.getOwnPropertyDescriptors(descriptor.value);
        requireCondition(
          Object.values(fields).every((field) => "value" in field),
          "invalid_method",
          "Method metadata cannot execute getters.",
        );
        const def = Object.fromEntries(
          Object.entries(fields).map(([key, field]) => [key, field.value]),
        ) as unknown as MethodDefinition;
        requireCondition(
          typeof def.description === "string" &&
            def.description.length > 0 &&
            def.description.length <= 4096 &&
            typeof def.handle === "function" &&
            Array.isArray(def.permissions) &&
            new Set(def.permissions).size === def.permissions.length &&
            def.permissions.every((permission) =>
              entry.source.permissions.includes(permission),
            ) &&
            (def.normalize === undefined ||
              typeof def.normalize === "function"),
          "invalid_method",
          "A method needs a description, explicit permission subset and handler.",
        );
        const target = def.path ?? [name];
        requireCondition(
          target.length > 0 &&
            target.length <= 8 &&
            target.every(segment) &&
            !methods.some(
              (method) =>
                (method.path.length <= target.length &&
                  method.path.every(
                    (value, index) => value === target[index],
                  )) ||
                (target.length <= method.path.length &&
                  target.every((value, index) => value === method.path[index])),
            ),
          "method_conflict",
          "Two methods cannot claim the same SDK path or its parent/child.",
        );
        const metadata = json({
          name,
          path: [...target],
          description: def.description,
          ...(def.callStyle === "input-object" ? { callStyle: def.callStyle } : {}),
          normalizes: isolatedHandlerNormalizes(def.handle) ?? typeof def.normalize === "function",
          permissions: [...def.permissions],
          inputSchema: def.inputSchema,
          ...(def.schemas ? { schemas: def.schemas } : {}),
          ...(def.schemaDialect ? { schemaDialect: def.schemaDialect } : {}),
          ...(def.outputSchema === undefined
            ? {}
            : { outputSchema: def.outputSchema }),
          ...(def.outputSchemaDialect
            ? { outputSchemaDialect: def.outputSchemaDialect }
            : {}),
        }) as unknown as JsonObject;
        const input = compileMethodSchema(
          metadata.inputSchema,
          def.schemaDialect,
          metadata.schemas as readonly unknown[] | undefined,
        );
        const output =
          def.outputSchema === undefined
            ? undefined
            : compileMethodSchema(
                metadata.outputSchema,
                def.outputSchemaDialect ??
                  (typeof def.outputSchema === "object" &&
                  def.outputSchema &&
                  "$schema" in def.outputSchema
                    ? undefined
                    : def.schemaDialect),
                metadata.schemas as readonly unknown[] | undefined,
              );
        // Remote normalization must still cross this trusted input gate.
        // Use the same compiled immutable metadata instead of recompiling it
        // in the bridge on every invocation.
        bindIsolatedHandlerInput(def.handle, {
          schema: metadata.inputSchema,
          dialect: def.schemaDialect,
          references: metadata.schemas as readonly unknown[] | undefined,
        }, input);
        entry.protected.add(def.handle);
        methods.push({
          name,
          path: Object.freeze([...target]),
          metadata,
          permissions: Object.freeze([...def.permissions]),
          normalize: def.normalize,
          handle: def.handle,
          input,
          output,
        });
      }
      await audit.checkpoint();
      this.#instance(entry);
      this.#authorize({
        origin: entry.source.origin,
        action: "prepare",
        permissions: entry.source.permissions,
      });
      entry.methods = methods;
      Object.assign(entry.handle, {
        methods: Object.freeze(methods.map((method) => method.metadata)),
        eventTypes: entry.eventCatalog.definitions,
      });
      Object.freeze(entry.handle);
      entry.state = "ready";
      return entry.handle;
    } catch (cause) {
      entry.state = "failed";
      entry.controller.abort(
        new AgentError(
          "extension_initialization_failed",
          "The extension failed before publication.",
        ),
      );
      const cleanup = await this.#cleanup(entry).catch(() => null);
      if (cleanup?.status === "disabled") this.#forget(entry);
      const failure = new AgentError(
        "extension_initialization_failed",
        "The extension's factory or declared method table could not be prepared.",
        { extensionId: entry.handle.id, ...(cleanup ? { cleanup } : {}) },
        { cause },
      );
      if (this.#entries.has(entry))
        this.#preparationFailures.set(failure, entry.handle);
      throw failure;
    } finally {
      audit.close();
    }
  }
  #entry(handle: ExtensionHandle): Entry {
    const entry = this.#handles.get(handle);
    requireCondition(
      entry,
      "extension_unavailable",
      "This is not an extension instance from this Agent/profile.",
    );
    return entry;
  }
  /** Core-only identity proof for retrying this exact failed initialization. */
  preparationFailure(
    cause: unknown,
    expectedSource?: ExtensionSource,
  ): ExtensionHandle | null {
    if (typeof cause !== "object" || cause === null) return null;
    const handle = this.#preparationFailures.get(cause);
    const entry = handle ? this.#handles.get(handle) : undefined;
    return entry &&
      this.#entries.has(entry) &&
      (expectedSource === undefined ||
        entry.key === digest(json(expectedSource))) &&
      (entry.state === "failed" || entry.state === "stopping")
      ? handle!
      : null;
  }
  /** Whether this exact unpublished instance still needs a Core cleanup decision. */
  preparationRetained(handle: ExtensionHandle): boolean {
    const entry = this.#handles.get(handle);
    return !!(
      entry &&
      this.#entries.has(entry) &&
      ["ready", "failed", "stopping"].includes(entry.state)
    );
  }
  /** Core Resources bridge; never exposed through host, Invocation or script bindings. */
  async resolveMcpResource(
    source: McpSourceIdentity,
    scope: McpReadScope,
  ): Promise<McpResolvedReader> {
    requireCondition(
      source.agentId === this.resources.store.binding.agentId &&
        source.profileRoot === this.resources.store.root,
      "mcp_profile_mismatch",
      "The MCP resource must target this actual Agent/profile.",
    );
    const entry = [...this.#entries].find(
      (candidate) => candidate.handle.id === source.extensionId,
    );
    requireCondition(
      entry &&
        canonicalJson(entry.source.origin) === canonicalJson(source.origin),
      "mcp_source_unavailable",
      "The original MCP extension instance is no longer available.",
    );
    const current = () => {
      scope.signal?.throwIfAborted();
      authorizeCall(() => scope.assertCurrent());
      this.#instance(entry);
      requireCondition(
        entry.state === "published",
        "mcp_source_unavailable",
        "The MCP source is not admitting new resource reads.",
      );
      authorizeCall(() =>
        scope.authorizeConnection(source.connection, undefined, "result"),
      );
      this.#authorize({
        origin: entry.source.origin,
        action: "resource",
        permissions: entry.source.permissions,
        target: {
          type: "resource",
          value: source.connectionResourceId,
          access: "get",
        },
      });
    };
    current();
    // Standard Resources requests do not have a JS run. Use the exact original
    // instance's resource facade after fresh request authorization; never forge
    // a runId or relax the run-bound facade contract.
    const ref = await entry.resources.resources.get<McpResourceReader>(
      source.connectionResourceId,
    );
    current();
    requireCondition(
      ref.kind === "mcp.connection" &&
        ref.value.connection === source.connection &&
        typeof ref.value.assertCurrent === "function" &&
        typeof ref.value.readResource === "function",
      "mcp_source_unavailable",
      "The original resource is not a live MCP connection reader.",
    );
    const reader = ref.value;
    const invoke = async <T>(
      authority: McpReadScope,
      access: McpAccess,
      uri: string | undefined,
      action: () => Promise<T>,
    ): Promise<T> => {
      requireCondition(
        authority === scope,
        "mcp_authorization_configuration",
        "A resource reader cannot replace the current request authority.",
      );
      entry.calls++;
      try {
        current();
        authorizeCall(() =>
          scope.authorizeConnection(source.connection, uri, access),
        );
        const result = await action();
        current();
        authorizeCall(() =>
          scope.authorizeConnection(source.connection, uri, access),
        );
        return result;
      } finally {
        entry.calls--;
      }
    };
    return Object.freeze({
      connection: reader.connection,
      assertCurrent: () => {
        current();
        authorizeCall(() => reader.assertCurrent());
        current();
      },
      readResource: (uri: string, authority: McpReadScope) =>
        invoke(authority, "resources.read", uri, () =>
          reader.readResource(uri, authority),
        ),
      ...(reader.listResources
        ? {
            listResources: (authority: McpReadScope, cursor?: string) =>
              invoke(authority, "resources.list", undefined, () =>
                reader.listResources!(authority, cursor),
              ),
          }
        : {}),
    });
  }
  #commitContributions(commit?: () => void): void {
    if (commit === undefined) return;
    requireCondition(
      typeof commit === "function" &&
        !types.isProxy(commit) &&
        !types.isAsyncFunction(commit),
      "extension_publication_configuration",
      "Core contribution publication must be a synchronous commit.",
    );
    const result = commit();
    if (types.isPromise(result))
      void Promise.prototype.then.call(result, undefined, () => {});
    requireCondition(
      result === undefined,
      "extension_publication_configuration",
      "Core contribution publication must finish synchronously.",
    );
  }
  /** Core-only collaboration: commit prepared discovery indexes after all admission checks. */
  publish(handle: ExtensionHandle, commitContributions?: () => void): void {
    const entry = this.#entry(handle);
    this.#instance(entry);
    requireCondition(
      !entry.replaces,
      "extension_replacement_required",
      "A prepared successor must retire its exact predecessor before publication.",
    );
    this.#authorize({
      origin: entry.source.origin,
      action: "publish",
      permissions: entry.source.permissions,
    });
    requireCondition(
      entry.state === "ready" || entry.state === "published",
      "extension_not_ready",
      "Only a completely prepared extension may be published.",
    );
    // The supplied Core commit only changes already-prepared indexes. There is
    // no await or extension callback between it and the SDK visibility change.
    this.#commitContributions(commitContributions);
    entry.state = "published";
  }
  #replacement(token: ExtensionReplacement): Replacement {
    const replacement = this.#replacements.get(token);
    requireCondition(
      replacement,
      "extension_replacement_unavailable",
      "This is not a replacement prepared by this Agent/profile Registry.",
    );
    return replacement;
  }
  /** Fence new business calls synchronously, then observe the old instance's real cleanup. */
  retireReplacement(token: ExtensionReplacement): Promise<JsonObject> {
    const replacement = this.#replacement(token);
    const { previous, candidate } = replacement;
    this.#instance(candidate);
    requireCondition(
      candidate.state === "ready" && candidate.replaces === previous,
      "extension_not_ready",
      "The prepared successor is no longer available for this cutover.",
    );
    if (replacement.state === "retired")
      return Promise.resolve({ status: "disabled" });
    requireCondition(
      replacement.state !== "published",
      "extension_replacement_committed",
      "This successor has already been published.",
    );
    if (replacement.retirement) return replacement.retirement;
    requireCondition(
      !this.#packageMaintenance.has(previous),
      "extension_busy",
      "An approved package change already reserves the old instance.",
    );
    requireCondition(
      ["published", "stopping", "disabled"].includes(previous.state),
      "extension_unavailable",
      "The original source instance cannot be retired for this successor.",
    );
    // No await occurs between these checks and disable's state transition.
    // Instance-owned shared connections are not business occupancy; their real
    // closure is joined by disable, without interrupting them during prepare.
    this.assertIdle(candidate.handle);
    this.assertIdle(previous.handle);
    const work = this.disable(previous.handle);
    replacement.state = "retiring";
    const retirement = work.then((report) => {
      if (report.status === "disabled") replacement.state = "retired";
      return report;
    });
    replacement.retirement = retirement;
    void retirement
      .finally(() => {
        if (replacement.retirement === retirement)
          replacement.retirement = undefined;
      })
      .catch(() => {});
    return retirement;
  }
  /** Publish already-prepared discovery and SDK bindings only after confirmed old closure. */
  publishReplacement(
    token: ExtensionReplacement,
    commitContributions?: () => void,
  ): void {
    const replacement = this.#replacement(token);
    const { previous, candidate } = replacement;
    this.#instance(candidate);
    if (replacement.state === "published") {
      requireCondition(
        candidate.state === "published",
        "extension_unavailable",
        "The published successor is no longer available.",
      );
      return;
    }
    requireCondition(
      replacement.state === "retired" &&
        previous.state === "disabled" &&
        !this.#entries.has(previous) &&
        candidate.state === "ready" &&
        candidate.replaces === previous,
      "extension_replacement_not_retired",
      "The old instance must finish actual disposal and resource closure before publication.",
    );
    this.#authorize({
      origin: candidate.source.origin,
      action: "publish",
      permissions: candidate.source.permissions,
    });
    // The caller has already prepared these indexes and committed its approved
    // configuration. There is no extension callback or await during visibility.
    this.#commitContributions(commitContributions);
    candidate.replaces = undefined;
    candidate.replacementPreparation = undefined;
    previous.replacement = undefined;
    candidate.state = "published";
    replacement.state = "published";
  }
  bindings(services: RunServices): Readonly<Record<string, unknown>> {
    const result = Object.create(null) as Record<string, unknown>;
    const add = (keys: readonly string[], entry: Entry, method: Method) => {
      let node = result;
      for (const key of keys.slice(0, -1)) {
        if (!Object.hasOwn(node, key))
          Object.defineProperty(node, key, {
            value: Object.create(null),
            enumerable: true,
          });
        node = node[key] as Record<string, unknown>;
      }
      Object.defineProperty(node, keys.at(-1)!, {
        value: (...args: unknown[]) => this.#invoke(entry, method, services, args),
        enumerable: true,
      });
    };
    for (const entry of this.#entries)
      if (entry.state === "published")
        for (const method of entry.methods)
          add([entry.source.origin.namespace!, ...method.path], entry, method);
    const freeze = (node: Record<string, unknown>): void => {
      for (const value of Object.values(node))
        if (value && typeof value === "object")
          freeze(value as Record<string, unknown>);
      Object.freeze(node);
    };
    freeze(result);
    return result;
  }
  #invoke(
    entry: Entry,
    method: Method,
    services: RunServices,
    args: readonly unknown[],
  ): unknown {
    services.assertActive();
    this.#instance(entry);
    requireCondition(
      entry.state === "published",
      "extension_unavailable",
      "This extension is no longer admitting SDK calls.",
    );
    let input: unknown;
    const isolated = isIsolatedHandler(method.handle);
    if (isolated) {
      // A Worker normalizer cannot execute on Core's event loop. Retain exact
      // positional arguments and perform the approved declared normalization
      // and Schema validation inside that Worker. Core still authorizes this
      // method and every privileged SDK callback at the trusted call boundary.
      requireCondition(args.length <= 8,
        "invalid_arguments", "Worker SDK argument count is too large.");
      input = { __nexumWorkerArgs: [...args] };
    } else if (method.normalize) {
      try {
        input = Reflect.apply(method.normalize, undefined, [
          Object.freeze([...args]),
        ]);
      } catch (cause) {
        throw this.#failure(entry, cause);
      }
      if (types.isPromise(input)) {
        void Promise.prototype.then.call(input, undefined, () => {});
        throw new AgentError(
          "invalid_normalizer",
          "A method normalizer must return data synchronously.",
        );
      }
    } else {
      requireCondition(
        args.length <= 1,
        "invalid_arguments",
        "This method accepts at most one input argument.",
      );
      input = args.length ? args[0] : {};
    }
    if (!isolated) method.input(input);
    const policy: RegistryPolicy = {
      origin: entry.source.origin,
      action: "invoke",
      permissions: method.permissions,
      method: method.name,
      runId: services.runId,
      context: services.context,
      input,
    };
    this.#authorize(policy);
    entry.calls++;
    let active = true;
    const current = () => {
      requireCondition(
        active,
        "invocation_closed",
        "The originating method invocation has already settled.",
      );
      services.assertCurrent();
      this.#instance(entry);
      this.#authorize(policy);
    };
    const close = () => {
      if (active) {
        active = false;
        entry.calls--;
      }
    };
    let entered = false;
    try {
      return services.operation(
        entry.source.origin,
        method.name,
        (operationId) => {
          entered = true;
          const resources = this.#protectResources(
            entry,
            entry.resources.bind({
              runId: services.runId,
              signal: services.signal,
              assertActive: current,
              authorize: (action, id) =>
                this.#authorize({
                  ...policy,
                  action: "resource",
                  ...(id
                    ? {
                        target: { type: "resource", value: id, access: action },
                      }
                    : {}),
                }),
            }),
          );
          const authorize = (target: AccessTarget) => {
            current();
            requireCondition(
              target &&
                [
                  "path",
                  "url",
                  "resource",
                  "connection",
                  "agent-state",
                  "user-state",
                  "transfer",
                  "maintenance",
                ].includes(target.type) &&
                segment(target.value) &&
                segment(target.access),
              "invalid_access_target",
              "An access check needs a bounded target and action.",
            );
            if (target.type === "agent-state" || target.type === "user-state") {
              const permission = `state.${target.type === "agent-state" ? "agent" : "user"}.${target.access}`;
              requireCondition(
                ["read", "write"].includes(target.access) &&
                  method.permissions.includes(permission),
                "undeclared_permission",
                "A method must declare the shared-state capability it uses.",
              );
            }
            if (target.type === "transfer") {
              requireCondition(
                [
                  "createUpload",
                  "createDownload",
                  "get",
                  "list",
                  "cancel",
                ].includes(target.access) &&
                  method.permissions.includes(`transfer.${target.access}`),
                "undeclared_permission",
                "A method must declare the transfer capability it uses.",
              );
            }
            if (target.type === "maintenance") {
              requireCondition(
                method.permissions.includes(`maintenance.${target.access}`),
                "undeclared_permission",
                "A method must declare the maintenance capability it uses.",
              );
            }
            this.#authorize({ ...policy, target: json(target) });
          };
          const state =
            this.#options.state?.({
              context: services.context,
              signal: services.signal,
              assertCurrent: current,
              authorize,
            }) ?? unavailableState(current);
          entry.protected.add(state);
          entry.protected.add(state.agent);
          entry.protected.add(state.user);
          const transfer = this.#protectTransfer(
            entry,
            this.#options.transfer?.({
              context: services.context,
              runId: services.runId,
              signal: services.signal,
              deadline: services.deadlineAt,
              assertCurrent: current,
              authorize,
            }) ?? unavailableTransfer(current),
            (access) => {
              current();
              requireCondition(
                method.permissions.includes(`transfer.${access}`),
                "undeclared_permission",
                "A method must declare the transfer capability it uses.",
              );
            },
          );
          const maintenance = this.#protectMaintenance(
            entry,
            this.#options.maintenance?.({
              caller: services.context.caller as unknown as Caller,
              pwd: services.context.pwd as string,
              operationId,
              runId: services.runId,
              signal: services.signal,
              assertCurrent: current,
              authorize,
            }) ?? unavailableMaintenance(current),
            (access) => {
              current();
              requireCondition(
                method.permissions.includes(`maintenance.${access}`),
                "undeclared_permission",
                "A method must declare the maintenance capability it uses.",
              );
            },
          );
          const hostBinding: HostRequestBinding = {
            context: services.context,
            runId: services.runId,
            signal: services.signal,
            deadline: services.deadlineAt,
            assertCurrent: current,
          };
          const hostProvider = this.#options.hostRequests?.(hostBinding);
          const hostRequests = hostProvider
            ? bindHostRequests(hostProvider, hostBinding)
            : undefined;
          if (hostProvider) entry.protected.add(hostProvider);
          if (hostRequests) {
            entry.protected.add(hostRequests);
            for (const value of Object.values(hostRequests))
              if (typeof value === "function") entry.protected.add(value);
          }
          const events = this.#eventConsumer(entry, services.runId, services.signal,
            current, method.permissions);
          const call: Invocation = Object.freeze({
            context: services.context,
            operationId,
            signal: services.signal,
            deadline: services.deadlineAt,
            resources,
            storage: this.#storage(entry, services.signal, () => {
              current();
              requireCondition(
                method.permissions.includes("storage.reserve"),
                "undeclared_permission",
                "The method must declare storage.reserve before reserving managed space.",
              );
              this.#authorize({
                ...policy,
                action: "resource",
                permissions: ["storage.reserve"],
              });
              current();
            }),
            output: createOutput(services.context.pwd as string, current, {
              agentId: this.resources.store.binding.agentId,
              profileRoot: this.resources.store.root,
              extensionId: entry.handle.id,
              origin: entry.source.origin,
            }),
            state,
            transfer,
            maintenance,
            ...(events ? { events } : {}),
            ...(hostRequests ? { hostRequests } : {}),
            log: (value: LogEntry) => {
              current();
              this.#log(entry, value, services.runId, operationId);
            },
            progress: (value: JsonObject) => {
              current();
              const data = frozen(
                JSON.parse(transferSafeJSON(value, 16384, mcpLogSnapshot)),
              ) as JsonObject;
              canonicalJson(data, 16384);
              this.#options.progress(
                entry.source.origin,
                services.runId,
                operationId,
                data,
              );
            },
            authorize,
            requestInput: (
              request: Parameters<Invocation["requestInput"]>[0],
            ) => {
              current();
              return services.requestInput(request);
            },
          });
          entry.protected.add(call);
          entry.protected.add(call.output);
          return Reflect.apply(method.handle, undefined, [input, call]);
        },
        {
          complete: (value) => {
            value = this.#result(entry, value);
            if (method.output) {
              const result = outputIntent(value);
              const remote = mcpResult(value);
              if (remote) {
                if (Object.hasOwn(remote.model, "structuredContent"))
                  method.output(remote.model.structuredContent);
              } else if (result?.kind === "result") {
                const payload = result.value as {
                  isError?: boolean;
                  structuredContent?: unknown;
                };
                if (
                  !payload.isError &&
                  Object.hasOwn(payload, "structuredContent")
                )
                  method.output(payload.structuredContent);
              } else if (result?.kind === "json") method.output(result.value);
              else if (!result && !this.#media(value)) method.output(value);
            }
            return value;
          },
          // The Run owns cancellation/deadline semantics. A cancelled SDK
          // method must not attempt to serialize a native AbortError (which
          // may carry private symbols or a native cause) as guest result data.
          failure: (cause) => services.signal.aborted
            ? new AgentError("operation_aborted",
              "The SDK operation stopped after the Run signal was aborted.")
            : this.#failure(entry, cause),
          settled: close,
        },
      );
    } catch (error) {
      // Once admitted, only the operation's actual settlement releases its
      // occupancy. An observation failure does not prove the work stopped.
      if (!entered) close();
      throw error;
    }
  }
  #media(value: unknown): boolean {
    if (mcpResult(value)) return true;
    if (transferOffer(value)) return true;
    if (outputIntent(value)) return true;
    if (Array.isArray(value))
      return value.length > 0 && value.every((item) => this.#media(item));
    if (!isPlainRecord(value)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, "type");
    if (
      !descriptor ||
      !("value" in descriptor) ||
      !["text", "image", "audio", "resource_link", "resource"].includes(
        descriptor.value,
      )
    )
      return false;
    // Reuse the public content validator; a type tag by itself is not media.
    createOutput(this.resources.store.root, () => {}).result({
      content: [value],
    });
    return true;
  }
  #failure(entry: Entry, cause: unknown): unknown {
    try {
      return this.#result(entry, cause, {
        copies: new Map(),
        internalOnly: new Set(),
        bytes: 0,
        nodes: 0,
        diagnostic: true,
      });
    } catch {
      return new AgentError(
        "invalid_sdk_result",
        "The SDK failure contains a private control value or unsupported data.",
      );
    }
  }
  #bytes(value: object, snapshot: ResultSnapshot, bufferView: boolean): object {
    try {
      let backing: ArrayBufferLike,
        offset = 0,
        length: number;
      const dataView = types.isDataView(value);
      const typed = types.isTypedArray(value);
      if (typed) {
        // Validation is O(1). Intrinsic length alone reports zero for detached
        // or out-of-bounds resizable views, which must not become empty success.
        Reflect.apply(typedValues, value, []);
        backing = Reflect.apply(typedBuffer, value, []) as ArrayBufferLike;
        offset = Reflect.apply(typedOffset, value, []) as number;
        length = Reflect.apply(typedLength, value, []) as number;
      } else if (dataView) {
        backing = Reflect.apply(viewBuffer, value, []) as ArrayBufferLike;
        offset = Reflect.apply(viewOffset, value, []) as number;
        length = Reflect.apply(viewLength, value, []) as number;
      } else {
        backing = value as ArrayBufferLike;
        length = Reflect.apply(
          types.isSharedArrayBuffer(value) ? sharedLength : bufferLength,
          value,
          [],
        ) as number;
      }
      requireCondition(
        Number.isSafeInteger(length) &&
          length >= 0 &&
          length <= snapshotByteLimit - snapshot.bytes,
        "data_too_large",
        "SDK byte snapshots exceed the supported result budget.",
      );
      snapshot.bytes += length;
      const copy = types.isSharedArrayBuffer(backing)
        ? new SharedArrayBuffer(length)
        : new ArrayBuffer(length);
      // Both views are core-created. No iterator, constructor, species, getter,
      // or metadata on the source view participates in reading its byte range.
      Reflect.apply(typedSet, new Uint8Array(copy), [
        new Uint8Array(backing, offset, length),
      ]);
      if (!typed && !dataView) return copy;
      if (dataView) return new DataView(copy);
      if (bufferView) return Buffer.from(copy, 0, length);
      const name = Reflect.apply(typedName, value, []) as string;
      const constructor = byteViews.get(name);
      requireCondition(
        constructor,
        "invalid_sdk_result",
        "The native byte view type is unsupported.",
      );
      return new constructor(copy, 0, length / constructor.BYTES_PER_ELEMENT);
    } catch (cause) {
      if (cause instanceof AgentError) throw cause;
      throw new AgentError(
        "invalid_sdk_result",
        "The native byte source is detached, out of bounds, or unavailable.",
        undefined,
        { cause },
      );
    }
  }
  #result(
    entry: Entry,
    value: unknown,
    snapshot: ResultSnapshot = {
      copies: new Map(),
      internalOnly: new Set(),
      bytes: 0,
      nodes: 0,
    },
    internal = false,
    depth = 0,
  ): unknown {
    requireCondition(
      ++snapshot.nodes <= 100000 && depth <= 64,
      "data_too_large",
      "The SDK result exceeds its item or depth budget.",
    );
    if (
      value === null ||
      (typeof value !== "object" && typeof value !== "function")
    )
      return value;
    requireCondition(
      !entry.protected.has(value) &&
        typeof value !== "function" &&
        !types.isProxy(value),
      "invalid_sdk_result",
      "A method cannot return its host, invocation, handler or raw resource controls.",
    );
    requireCondition(
      internal || !snapshot.internalOnly.has(value),
      "invalid_sdk_result",
      "Native implementation handles cannot become public SDK data.",
    );
    const existing = snapshot.copies.get(value);
    if (existing) return existing;
    const remote = mcpResult(value);
    if (remote) {
      const data = this.#result(
        entry,
        snapshot.diagnostic ? mcpLogSnapshot(value) : remote.model,
        snapshot,
        false,
        depth + 1,
      );
      const copy = snapshot.diagnostic ? data : rebuildMcpResult(value, data);
      snapshot.copies.set(value, copy as object);
      return copy;
    }
    const offer = transferOffer(value);
    if (offer) {
      const data = this.#result(
        entry,
        offer.snapshot,
        snapshot,
        false,
        depth + 1,
      );
      const copy = snapshot.diagnostic
        ? (data as object)
        : rebuildTransferOffer(value, data);
      snapshot.copies.set(value, copy);
      return copy;
    }
    requireCondition(
      snapshot.copies.size < 100000,
      "data_too_large",
      "The SDK result exceeds its object or depth budget.",
    );
    let prototype = Object.getPrototypeOf(value),
      prototypeDepth = 0,
      bufferView = false,
      file = false;
    while (prototype) {
      requireCondition(
        ++prototypeDepth <= 64 &&
          !types.isProxy(prototype) &&
          !entry.protected.has(prototype),
        "invalid_sdk_result",
        "SDK result prototypes cannot expose private controls.",
      );
      const constructor = Object.getOwnPropertyDescriptor(
        prototype,
        "constructor",
      );
      const native =
        constructor &&
        "value" in constructor &&
        typeof constructor.value === "function" &&
        !types.isProxy(constructor.value) &&
        nativeDataConstructors.has(
          Function.prototype.toString.call(constructor.value),
        ) &&
        Object.getOwnPropertyDescriptor(constructor.value, "prototype")
          ?.value === prototype;
      requireCondition(
        dataPrototypes.has(prototype) || native,
        "invalid_sdk_result",
        "SDK data must retain its ordinary built-in prototype, not a custom control prototype.",
      );
      if (prototype === Buffer.prototype) bufferView = true;
      if (prototype === File.prototype) file = true;
      prototype = Object.getPrototypeOf(prototype);
    }
    if (types.isArrayBufferView(value) || types.isAnyArrayBuffer(value)) {
      const copy = this.#bytes(value, snapshot, bufferView);
      snapshot.copies.set(value, copy);
      return copy;
    }
    const intent = outputIntent(value);
    const array = Array.isArray(value),
      plain = isPlainRecord(value),
      map = types.isMap(value),
      set = types.isSet(value);
    const date = types.isDate(value),
      regexp = types.isRegExp(value),
      error = types.isNativeError(value);
    const blob = value instanceof Blob,
      url = value instanceof URL;
    requireCondition(
      internal ||
        array ||
        plain ||
        intent ||
        map ||
        set ||
        date ||
        regexp ||
        error ||
        url ||
        blob,
      "invalid_sdk_result",
      "An SDK result contains an unsupported class or control object.",
    );
    const remaining = 100000 - snapshot.nodes;
    if (array)
      requireCondition(
        Object.getOwnPropertyDescriptor(value, "length")!.value <= remaining,
        "data_too_large",
        "The SDK array exceeds its remaining item budget.",
      );
    if (map)
      requireCondition(
        Reflect.apply(intrinsicGet(Map.prototype, "size"), value, []) * 2 <=
          remaining,
        "data_too_large",
        "The SDK map exceeds its remaining item budget.",
      );
    if (set)
      requireCondition(
        Reflect.apply(intrinsicGet(Set.prototype, "size"), value, []) <=
          remaining,
        "data_too_large",
        "The SDK set exceeds its remaining item budget.",
      );
    if (intent) {
      // Intents are issued and frozen by core. Rebuild only through that module
      // so copied payloads retain their brand without accepting forged shapes.
      const copy = rebuildOutputIntent(
        intent,
        this.#result(entry, intent.value, snapshot, false, depth + 1),
        this.#result(
          entry,
          intent.options,
          snapshot,
          false,
          depth + 1,
        ) as Readonly<OutputOptions>,
      );
      snapshot.copies.set(value, copy);
      return copy;
    }
    let copy: object;
    if (array) copy = [];
    else if (plain)
      copy = Object.create(
        Object.getPrototypeOf(value) === null ? null : Object.prototype,
      ) as object;
    else if (map) copy = new Map();
    else if (set) copy = new Set();
    else if (date)
      copy = new Date(
        Reflect.apply(Date.prototype.getTime, value, []) as number,
      );
    else if (regexp)
      copy = new RegExp(
        Reflect.apply(regexpSource, value, []) as string,
        regexpFlags
          .filter(([getter]) => Reflect.apply(getter, value, []))
          .map(([, flag]) => flag)
          .join(""),
      );
    else if (error) {
      copy = isAgentError(value)
        ? new AgentError("sdk_operation_failed", "The SDK operation failed.")
        : new Error();
      Object.setPrototypeOf(copy, Object.getPrototypeOf(value));
    } else if (url) copy = new URL(Reflect.apply(urlHref, value, []) as string);
    else if (blob) {
      // Node's public Blob/File intrinsics read forgeable Symbol fields. Only
      // the shared descriptor/receiver-checked helper may reach those internals.
      const fixed = snapshotBlob(value, snapshotByteLimit - snapshot.bytes);
      requireCondition(
        fixed,
        "invalid_sdk_result",
        "The Blob result has no valid native source.",
      );
      snapshot.bytes += fixed.size;
      copy = file
        ? new File([fixed.blob], fixed.name!, {
            type: fixed.mimeType,
            lastModified: fixed.lastModified,
          })
        : fixed.blob;
    } else {
      // Keep this internal-only cache distinct from a publishable data copy.
      // A later ordinary field must not return the original Blob handle merely
      // because an earlier Blob validated the same implementation object.
      copy = value;
      snapshot.internalOnly.add(value);
    }
    snapshot.copies.set(value, copy);
    const keys = Reflect.ownKeys(value);
    requireCondition(
      keys.length <= 100000 - snapshot.nodes,
      "data_too_large",
      "The SDK object exceeds its remaining property budget.",
    );
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      // Node's createBlob/slice adds this own intrinsic constructor. It is
      // implementation metadata, not user-provided behavior or public data.
      if (
        blob &&
        key === "constructor" &&
        "value" in descriptor &&
        descriptor.value === Blob
      )
        continue;
      if (
        error &&
        key === "stack" &&
        descriptor.get === nativeStack?.get &&
        descriptor.set === nativeStack?.set &&
        !descriptor.enumerable
      )
        continue;
      const nativeBlobField =
        blob && (file ? fileInternals : blobInternals).has(key);
      requireCondition(
        (typeof key === "string" || nativeBlobField) && "value" in descriptor,
        "invalid_sdk_result",
        "SDK result data cannot hide controls behind accessors or Symbol keys.",
      );
      if (nativeBlobField) continue;
      const child = this.#result(
        entry,
        descriptor.value,
        snapshot,
        internal,
        depth + 1,
      );
      if (copy !== value)
        Object.defineProperty(copy, key, { ...descriptor, value: child });
    }
    if (map)
      Map.prototype.forEach.call(value, (item: unknown, key: unknown) => {
        Map.prototype.set.call(
          copy,
          this.#result(entry, key, snapshot, false, depth + 1),
          this.#result(entry, item, snapshot, false, depth + 1),
        );
      });
    else if (set)
      Set.prototype.forEach.call(value, (item: unknown) => {
        Set.prototype.add.call(
          copy,
          this.#result(entry, item, snapshot, false, depth + 1),
        );
      });
    return copy;
  }
  #log(
    entry: Entry,
    value: LogEntry,
    runId?: string,
    operationId?: string,
  ): void {
    const data = frozen(
      JSON.parse(transferSafeJSON(value, 16384, mcpLogSnapshot)),
    ) as LogEntry;
    requireCondition(
      ["debug", "info", "warn", "error"].includes(data.level) &&
        typeof data.message === "string",
      "invalid_log",
      "A log entry needs an explicit level and text message.",
    );
    canonicalJson(data, 16384);
    this.#options.log(entry.source.origin, data, runId, operationId);
  }
  lease(origin: ContributionOrigin): () => void {
    const entries = [...this.#entries].filter(
      (item) =>
        item.state === "published" &&
        same(
          [
            item.source.origin.owner,
            item.source.origin.namespace!,
            item.source.origin.version!,
          ],
          [origin.owner, origin.namespace!, origin.version!],
        ),
    );
    const entry = entries.length === 1 ? entries[0] : undefined;
    requireCondition(
      entry && entry.state === "published",
      "extension_unavailable",
      "The script source is not the published extension revision.",
    );
    this.#instance(entry);
    this.#authorize({
      origin: entry.source.origin,
      action: "invoke",
      permissions: [],
      scriptOrigin: json(origin),
    });
    entry.scripts++;
    let active = true;
    return () => {
      if (active) {
        active = false;
        entry.scripts--;
      }
    };
  }
  /** Synchronous preflight; does not stop an instance or withdraw its contributions. */
  assertIdle(handle: ExtensionHandle): void {
    const entry = this.#entry(handle);
    requireCondition(
      entry.state !== "preparing" &&
        entry.calls === 0 &&
        entry.scripts === 0 &&
        !entry.resources.busy(),
      "extension_busy",
      "Calls, active source scripts or independent business resources still use this version.",
    );
  }
  /** Reserve all affected idle instances before the first asynchronous package mutation. */
  reservePackageChanges(handles: readonly ExtensionHandle[]): () => void {
    const entries = [...new Set(handles.map((handle) => this.#entry(handle)))];
    for (const entry of entries) {
      requireCondition(
        !this.#packageMaintenance.has(entry),
        "extension_busy",
        "Another approved package change already holds this instance.",
      );
      this.assertIdle(entry.handle);
    }
    for (const entry of entries) this.#packageMaintenance.add(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      for (const entry of entries) this.#packageMaintenance.delete(entry);
    };
  }
  /** Core-only withdrawal occurs before abort/dispose can invoke extension callbacks. */
  disable(
    handle: ExtensionHandle,
    withdrawContributions?: () => void,
  ): Promise<JsonObject> {
    const entry = this.#entry(handle);
    this.#authorize({
      origin: entry.source.origin,
      action: "disable",
      permissions: entry.source.permissions,
    });
    if (entry.state === "disabled") {
      this.#commitContributions(withdrawContributions);
      return Promise.resolve({ status: "disabled" });
    }
    this.assertIdle(handle);
    if (entry.disposal) return entry.disposal;
    this.#commitContributions(withdrawContributions);
    entry.state = "stopping";
    entry.controller.abort(
      new AgentError(
        "extension_stopping",
        "The originating extension instance is stopping.",
      ),
    );
    const work = this.#cleanup(entry).then((report) => {
      if (report.status === "disabled") {
        entry.state = "disabled";
        this.#forget(entry);
      }
      return report;
    });
    entry.disposal = work;
    void work
      .finally(() => {
        if (entry.disposal === work) entry.disposal = undefined;
      })
      .catch(() => {});
    return work;
  }
  async #cleanup(entry: Entry): Promise<JsonObject> {
    if (!entry.disposed && !entry.disposeTask) {
      const done = new AbortController();
      entry.disposeDone = done;
      entry.disposeFailed = false;
      const task = Promise.resolve().then(() =>
        entry.dispose
          ? Reflect.apply(entry.dispose, entry.instance, [])
          : undefined,
      );
      entry.disposeTask = task;
      void task.then(
        () => {
          entry.disposed = true;
          done.abort();
        },
        () => {
          entry.disposeFailed = true;
          if (entry.disposeTask === task) entry.disposeTask = undefined;
          done.abort();
        },
      );
    }
    if (!entry.resourceTask) {
      const done = new AbortController();
      entry.resourceDone = done;
      entry.resourceFailed = false;
      entry.resourceTask = Promise.resolve()
        .then(() => entry.resources.stop())
        .then(
          (report) => {
            entry.resourceReport = report;
            done.abort();
          },
          () => {
            entry.resourceFailed = true;
            done.abort();
          },
        );
    }
    const observer = new AbortController();
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(),
      this.#options.cleanupTimeoutMs ?? 5000,
    );
    try {
      const waits = [entry.disposeDone, entry.resourceDone, entry.storageDone]
        .filter(
          (done): done is AbortController => !!done && !done.signal.aborted,
        )
        .map((done) => once(done.signal, "abort", { signal: observer.signal }));
      if (waits.length)
        await Promise.race([
          Promise.all(waits),
          once(timeout.signal, "abort", { signal: observer.signal }),
        ]);
    } finally {
      clearTimeout(timer);
      observer.abort();
    }
    const resourcePending = !entry.resourceDone?.signal.aborted;
    const report = entry.resourceReport ?? { pending: resourcePending };
    const unconfirmed = Array.isArray(report.unconfirmed)
      ? report.unconfirmed.length > 0
      : true;
    const complete =
      entry.disposed &&
      !entry.disposeFailed &&
      !resourcePending &&
      !entry.resourceFailed &&
      !unconfirmed &&
      entry.storagePending.size === 0;
    if (complete) for (const release of [...entry.storage]) release();
    if (!resourcePending && (entry.resourceFailed || unconfirmed))
      entry.resourceTask = undefined;
    return {
      status: complete ? "disabled" : "stopping",
      disposeFailed: !!entry.disposeFailed,
      disposePending: !entry.disposed && !entry.disposeFailed,
      cleanup: report,
      ...(entry.resourceFailed ? { resourceCleanupFailed: true } : {}),
    };
  }
}
