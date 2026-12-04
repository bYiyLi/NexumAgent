import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { check, failure, identifier, record } from "./protocol.js";
import { remotePublicPort, remotePublicUrl } from "./remote-access.js";

type Profile = "production" | "development";
type Authorize = (target: { type: "path"; value: string; access: "read" | "write" }) => void;
export interface InstallationConfiguration { endpoints: string[]; portCount: number }
/** Private installation material. This value must never cross a public SDK/result boundary. */
interface BootstrapIdentity extends InstallationConfiguration {
  version: 1;
  kind: "agent-installation";
  agent: { id: string; profile: Profile };
  revision: number;
}
export type AgentInstallationBootstrap = BootstrapIdentity & (
  { credential: { id: string; token: string }; revoked?: never } |
  { credential: { id: string }; revoked: true }
);
export interface UnavailableInstallationBootstrap {
  version: 1;
  kind: "agent-installation-unavailable";
  agent: { id: string; profile: Profile };
  revision: number;
  code: "INSTALLATION_ADDRESS_UNAVAILABLE";
}
export type PluginInstallationBootstrap = AgentInstallationBootstrap | UnavailableInstallationBootstrap;
export interface InstallationRemoteConfiguration {
  enabled: boolean;
  publicUrl: string | null;
  port: number;
  portCount: number;
  endpoints: string[];
  endpointMode: "automatic" | "configured";
}
export interface InstallationCredentialMetadata extends InstallationConfiguration {
  id: string;
  scope: "installation";
  agent: { id: string; profile: Profile };
  revision: number;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
  enabled: boolean;
  port: number;
  endpointMode: "automatic" | "configured";
}
export interface InstallationCredentialBinding {
  id: string;
  revision: number;
  browserProfileId: string;
  credentialScope: "installation";
}
export interface InstallationCredentialSource {
  readonly agentId: string;
  readonly profile: Profile;
  readonly unavailable: boolean;
  readonly configuration: InstallationRemoteConfiguration;
  readonly configurationRevision: number;
  readonly allowedPublicUrls: string[];
  configurationFor(value: unknown): InstallationRemoteConfiguration;
  applyConfiguration(value: InstallationRemoteConfiguration, authorize: Authorize, signal: AbortSignal): Promise<void>;
  metadata(): InstallationCredentialMetadata | undefined;
  authenticate(token: unknown, browserProfileId: unknown): InstallationCredentialBinding | undefined;
  current(binding: InstallationCredentialBinding): boolean;
}
interface StoredInstallation extends BootstrapIdentity {
  credential: { id: string; token: string };
  configuration: { enabled: boolean; port: number; endpointMode: "automatic" | "configured" };
  credentialRevision: number;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
}
const maximumBytes = 64 * 1024;
const tokenPattern = /^nxbt1\.([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  check(Object.keys(value).every(key => keys.includes(key)), "INVALID_ARGUMENT", "The Browser installation data contains unsupported fields.");
const timestamp = (value: unknown): value is string => typeof value === "string" &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
function tokenId(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const parsed = tokenPattern.exec(value);
  if (!parsed) return;
  const bytes = Buffer.from(parsed[2]!, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === parsed[2] ? parsed[1] : undefined;
}
function configuration(value: unknown): InstallationConfiguration {
  check(record(value), "INVALID_ARGUMENT", "Browser installation needs its explicit endpoint ranges.");
  exact(value, ["endpoints", "portCount"]);
  check(Number.isInteger(value.portCount) && Number(value.portCount) >= 1 && Number(value.portCount) <= 10 &&
    Array.isArray(value.endpoints) && value.endpoints.length > 0 && value.endpoints.length <= 16,
  "INVALID_ARGUMENT", "Browser installation needs one to sixteen endpoint ranges of one to ten ports.");
  const endpoints: string[] = [];
  for (const item of value.endpoints) {
    check(typeof item === "string" && /^wss?:\/\//i.test(item), "INVALID_ARGUMENT", "Browser installation endpoints must be complete WS or WSS addresses.");
    const endpoint = remotePublicUrl(item);
    check(remotePublicPort(endpoint) + Number(value.portCount) - 1 <= 65535,
      "INVALID_ARGUMENT", "A Browser installation endpoint range exceeds the valid port limit.");
    if (!endpoints.includes(endpoint)) endpoints.push(endpoint);
  }
  return { endpoints, portCount: value.portCount as number };
}

/** Owns only this Agent/profile's private installation material, never the Core Agent token. */
export class InstallationBootstrapStore implements InstallationCredentialSource {
  readonly directory: string;
  readonly filename: string;
  #state?: StoredInstallation;
  #loaded = false;
  #unavailable = false;
  #configurationRevision = 0;
  #tail: Promise<void> = Promise.resolve();
  constructor(readonly work: string, readonly agentId: string, readonly profile: Profile) {
    check(path.isAbsolute(work) && identifier(agentId) && ["production", "development"].includes(profile),
      "INVALID_ARGUMENT", "Browser installation needs the actual Agent/profile and canonical work directory.");
    this.directory = path.join(work, ".nexum-browser");
    this.filename = path.join(this.directory, "installation.json");
  }
  get unavailable(): boolean { return this.#unavailable; }
  get configurationRevision(): number { return this.#configurationRevision; }
  get configuration(): InstallationRemoteConfiguration {
    const value = this.#unavailable ? undefined : this.#state;
    return { enabled: value?.configuration.enabled ?? false, publicUrl: value?.endpoints[0] ?? null,
      port: value?.configuration.port ?? (this.profile === "development" ? 29130 : 29140),
      portCount: value?.portCount ?? 10, endpoints: [...value?.endpoints ?? []], endpointMode: value?.configuration.endpointMode ?? "automatic" };
  }
  get allowedPublicUrls(): string[] { return this.configuration.endpoints; }
  #configurationKey(value?: StoredInstallation): string {
    return JSON.stringify(value ? [value.configuration.enabled, value.configuration.port, value.portCount, value.endpoints] : null);
  }
  #serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(action, action);
    this.#tail = result.then(() => {}, () => {});
    return result;
  }
  #healthy(): void {
    check(!this.#unavailable, "INSTALLATION_CONFIGURATION_UNAVAILABLE", "Browser installation material is unavailable; it was not regenerated.");
  }
  async #directory(create: boolean): Promise<boolean> {
    check(await realpath(this.work) === this.work, "PERMISSION_DENIED", "Browser installation requires its canonical Agent directory.");
    let info;
    try { info = await lstat(this.directory); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      if (!create) return false;
      await mkdir(this.directory, { mode: 0o700 });
      info = await lstat(this.directory);
    }
    check(info.isDirectory() && !info.isSymbolicLink() && await realpath(this.directory) === this.directory &&
      (process.platform === "win32" || (info.mode & 0o077) === 0),
    "PERMISSION_DENIED", "Browser installation requires a private regular directory.");
    return true;
  }
  #validate(value: unknown): StoredInstallation {
    check(record(value), "INVALID_ARGUMENT", "The Browser installation record is invalid.");
    exact(value, ["version", "kind", "agent", "credential", "endpoints", "portCount", "revision", "credentialRevision", "createdAt", "updatedAt", "revokedAt", "configuration"]);
    check(value.version === 1 && value.kind === "agent-installation" && record(value.agent) && record(value.credential) && record(value.configuration),
      "INVALID_ARGUMENT", "The Browser installation record is invalid.");
    exact(value.agent, ["id", "profile"]);
    exact(value.credential, ["id", "token"]);
    exact(value.configuration, ["enabled", "port", "endpointMode"]);
    check(value.agent.id === this.agentId && value.agent.profile === this.profile &&
      typeof value.credential.id === "string" && tokenId(value.credential.token) === value.credential.id &&
      Number.isSafeInteger(value.revision) && Number(value.revision) > 0 &&
      Number.isSafeInteger(value.credentialRevision) && Number(value.credentialRevision) > 0 && Number(value.credentialRevision) <= Number(value.revision) &&
      timestamp(value.createdAt) && timestamp(value.updatedAt) && (value.revokedAt === undefined || timestamp(value.revokedAt)),
    "INVALID_ARGUMENT", "The Browser installation identity or revision does not match this Agent.");
    const ranges = configuration({ endpoints: value.endpoints, portCount: value.portCount });
    check(typeof value.configuration.enabled === "boolean" && Number.isInteger(value.configuration.port) &&
      Number(value.configuration.port) >= 1024 && Number(value.configuration.port) + ranges.portCount - 1 <= 65535 &&
      ["automatic", "configured"].includes(String(value.configuration.endpointMode)),
    "INVALID_ARGUMENT", "The Browser installation listener configuration is invalid.");
    check(JSON.stringify(ranges.endpoints) === JSON.stringify(value.endpoints), "INVALID_ARGUMENT", "The stored Browser installation endpoints are not canonical.");
    return value as unknown as StoredInstallation;
  }
  async #read(authorize: Authorize, signal: AbortSignal): Promise<StoredInstallation | undefined> {
    authorize({ type: "path", value: this.filename, access: "read" });
    signal.throwIfAborted();
    if (!await this.#directory(false)) return;
    let pathInfo;
    try { pathInfo = await lstat(this.filename); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return; throw cause; }
    check(pathInfo.isFile() && !pathInfo.isSymbolicLink() && pathInfo.nlink === 1,
      "PERMISSION_DENIED", "Browser installation cannot read a redirected file.");
    let handle;
    try { handle = await open(this.filename, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return; throw cause; }
    try {
      const before = await handle.stat();
      check(before.isFile() && before.nlink === 1 && before.dev === pathInfo.dev && before.ino === pathInfo.ino &&
        before.size > 0 && before.size <= maximumBytes &&
        (process.platform === "win32" || (before.mode & 0o077) === 0),
      "PERMISSION_DENIED", "Browser installation must be a private single-link regular file.");
      const body = Buffer.alloc(maximumBytes + 1);
      let size = 0;
      while (size < body.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(body, size, body.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      const after = await lstat(this.filename);
      check(size === before.size && !after.isSymbolicLink() && after.nlink === 1 && after.dev === before.dev &&
        after.ino === before.ino && after.size === before.size && after.mtimeMs === before.mtimeMs,
      "PERMISSION_DENIED", "Browser installation changed while it was being read.");
      signal.throwIfAborted();
      return this.#validate(JSON.parse(body.toString("utf8", 0, size)));
    } finally { await handle.close(); }
  }
  async #load(authorize: Authorize, signal: AbortSignal): Promise<void> {
    this.#healthy();
    try {
      const next = await this.#read(authorize, signal);
      if (this.#configurationKey(next) !== this.#configurationKey(this.#state)) this.#configurationRevision++;
      this.#state = next; this.#loaded = true;
    }
    catch (cause) {
      if (signal.aborted) throw cause;
      this.#unavailable = true;
      this.#state = undefined;
      throw failure("INSTALLATION_CONFIGURATION_UNAVAILABLE", "Browser installation material could not be safely restored; it was not regenerated.");
    }
  }
  load(authorize: Authorize, signal: AbortSignal): Promise<void> {
    return this.#serialize(() => this.#load(authorize, signal));
  }
  async #save(next: StoredInstallation, authorize: Authorize, signal: AbortSignal): Promise<void> {
    this.#healthy();
    this.#validate(next);
    signal.throwIfAborted();
    authorize({ type: "path", value: this.directory, access: "write" });
    authorize({ type: "path", value: this.filename, access: "write" });
    await this.#directory(true);
    const current = await this.#read(authorize, signal);
    check(JSON.stringify(current) === JSON.stringify(this.#state), "INSTALLATION_CONFIGURATION_CONFLICT", "Browser installation changed outside this lifecycle; it was not overwritten.");
    const body = Buffer.from(JSON.stringify(next) + "\n");
    check(body.length <= maximumBytes, "OUTPUT_TOO_LARGE", "Browser installation material exceeds its private budget.");
    const temporary = path.join(this.directory, `.installation-${randomUUID()}.tmp`);
    try {
      authorize({ type: "path", value: temporary, access: "write" });
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(body); await handle.sync(); }
      finally { await handle.close(); }
      await this.#directory(false);
      authorize({ type: "path", value: this.filename, access: "write" });
      signal.throwIfAborted();
      if (current === undefined) {
        // An exclusive first publication cannot replace a concurrently-created installation.
        try { await link(temporary, this.filename); }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw failure("INSTALLATION_CONFIGURATION_CONFLICT", "A Browser installation was already created; it was not replaced."); throw cause; }
      } else {
        const info = await lstat(this.filename);
        check(info.isFile() && !info.isSymbolicLink() && info.nlink === 1,
          "PERMISSION_DENIED", "Browser installation cannot replace a redirected file.");
        await rename(temporary, this.filename);
      }
      // The committed revision is authoritative even if later cleanup reports a failure.
      if (this.#configurationKey(next) !== this.#configurationKey(this.#state)) this.#configurationRevision++;
      this.#state = next;
    } finally {
      await unlink(temporary).catch(cause => { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; });
    }
  }
  #new(configuration: InstallationConfiguration, previous?: StoredInstallation): StoredInstallation {
    const now = new Date().toISOString(), id = randomBytes(16).toString("hex");
    return { version: 1, kind: "agent-installation", agent: { id: this.agentId, profile: this.profile },
      credential: { id, token: `nxbt1.${id}.${randomBytes(32).toString("base64url")}` },
      configuration: previous ? { ...previous.configuration } : { enabled: true, port: this.profile === "development" ? 29130 : 29140, endpointMode: "automatic" },
      ...configuration, revision: (previous?.revision ?? 0) + 1,
      credentialRevision: (previous?.credentialRevision ?? 0) + 1,
      createdAt: previous?.createdAt ?? now, updatedAt: now };
  }
  prepare(input: InstallationConfiguration, authorize: Authorize, signal: AbortSignal): Promise<InstallationCredentialMetadata> {
    return this.#serialize(async () => {
      const ranges = configuration(input);
      if (!this.#loaded) await this.#load(authorize, signal);
      this.#healthy(); signal.throwIfAborted();
      const current = this.#state;
      if (!current) await this.#save(this.#new(ranges), authorize, signal);
      else if (!current.revokedAt && current.configuration.endpointMode === "automatic" &&
        (current.portCount !== ranges.portCount || JSON.stringify(current.endpoints) !== JSON.stringify(ranges.endpoints)))
        await this.#save({ ...current, ...ranges, revision: current.revision + 1, updatedAt: new Date().toISOString() }, authorize, signal);
      return this.metadata()!;
    });
  }
  configurationFor(input: unknown): InstallationRemoteConfiguration {
    this.#healthy();
    check(record(input), "INVALID_ARGUMENT", "Configure one explicit Browser installation endpoint range.");
    exact(input, ["enabled", "publicUrl", "endpoints", "port", "portCount"]);
    check(typeof input.enabled === "boolean" && !(input.publicUrl !== undefined && input.endpoints !== undefined),
      "INVALID_ARGUMENT", "Choose either a primary endpoint or explicit installation endpoint ranges.");
    const previous = this.configuration;
    if (!this.#state && input.enabled === false && input.publicUrl === undefined && input.endpoints === undefined &&
      (input.port === undefined || input.port === previous.port) &&
      (input.portCount === undefined || input.portCount === previous.portCount)) return previous;
    const ranges = configuration({
      endpoints: input.endpoints !== undefined ? input.endpoints : input.publicUrl !== undefined ? [remotePublicUrl(input.publicUrl)] : previous.endpoints,
      portCount: input.portCount === undefined ? previous.portCount : input.portCount,
    });
    const port = input.port === undefined ? previous.port : input.port;
    check(Number.isInteger(port) && Number(port) >= 1024 && Number(port) + ranges.portCount - 1 <= 65535,
      "INVALID_ARGUMENT", "The Browser installation listener range exceeds the valid port limit.");
    const configured = ["publicUrl", "endpoints", "port", "portCount"].some(key => input[key] !== undefined);
    return { enabled: input.enabled, publicUrl: ranges.endpoints[0]!, port: port as number, ...ranges,
      endpointMode: configured ? "configured" : previous.endpointMode };
  }
  async #applyConfiguration(next: InstallationRemoteConfiguration, authorize: Authorize, signal: AbortSignal): Promise<void> {
    this.#healthy();
    if (!this.#state && next.enabled === false && next.publicUrl === null && next.endpoints.length === 0 &&
      next.port === this.configuration.port && next.portCount === this.configuration.portCount && next.endpointMode === "automatic") {
      signal.throwIfAborted();
      return;
    }
    check(this.#state, "INSTALLATION_CONFIGURATION_UNAVAILABLE", "Prepare the Browser installation before configuring it.");
    const ranges = configuration({ endpoints: next.endpoints, portCount: next.portCount });
    check(next.publicUrl === ranges.endpoints[0] && typeof next.enabled === "boolean" &&
      Number.isInteger(next.port) && next.port >= 1024 && next.port + next.portCount - 1 <= 65535 &&
      ["automatic", "configured"].includes(next.endpointMode), "INVALID_ARGUMENT", "The Browser installation configuration is invalid.");
    const current = this.#state, settings = { enabled: next.enabled, port: next.port, endpointMode: next.endpointMode };
    if (JSON.stringify(current.configuration) === JSON.stringify(settings) && current.portCount === ranges.portCount &&
      JSON.stringify(current.endpoints) === JSON.stringify(ranges.endpoints)) { signal.throwIfAborted(); return; }
    await this.#save({ ...current, ...ranges, configuration: settings, revision: current.revision + 1, updatedAt: new Date().toISOString() }, authorize, signal);
  }
  /** Applies only the internally normalized result from configurationFor(). */
  applyConfiguration(next: InstallationRemoteConfiguration, authorize: Authorize, signal: AbortSignal): Promise<void> {
    return this.#serialize(async () => {
      if (!this.#loaded) await this.#load(authorize, signal);
      await this.#applyConfiguration(next, authorize, signal);
    });
  }
  configure(input: unknown, authorize: Authorize, signal: AbortSignal): Promise<InstallationCredentialMetadata | undefined> {
    return this.#serialize(async () => {
      if (!this.#loaded) await this.#load(authorize, signal);
      await this.#applyConfiguration(this.configurationFor(input), authorize, signal);
      return this.metadata();
    });
  }
  reset(input: InstallationConfiguration, authorize: Authorize, signal: AbortSignal): Promise<InstallationCredentialMetadata> {
    return this.#serialize(async () => {
      const ranges = configuration(input);
      if (!this.#loaded) await this.#load(authorize, signal);
      this.#healthy();
      await this.#save(this.#new(ranges, this.#state), authorize, signal);
      return this.metadata()!;
    });
  }
  revoke(id: unknown, authorize: Authorize, signal: AbortSignal): Promise<boolean> {
    return this.#serialize(async () => {
      check(typeof id === "string" && /^[0-9a-f]{32}$/.test(id), "INVALID_ARGUMENT", "Revoke one exact Browser installation credential.");
      if (!this.#loaded) await this.#load(authorize, signal);
      this.#healthy(); signal.throwIfAborted();
      const current = this.#state;
      if (!current || current.credential.id !== id || current.revokedAt) return false;
      const now = new Date().toISOString();
      await this.#save({ ...current, revision: current.revision + 1, credentialRevision: current.credentialRevision + 1, updatedAt: now, revokedAt: now }, authorize, signal);
      return true;
    });
  }
  metadata(): InstallationCredentialMetadata | undefined {
    const value = this.#unavailable ? undefined : this.#state;
    if (!value) return;
    return { id: value.credential.id, scope: "installation", agent: { ...value.agent }, endpoints: [...value.endpoints],
      portCount: value.portCount, revision: value.credentialRevision, createdAt: value.createdAt, updatedAt: value.updatedAt,
      enabled: value.configuration.enabled, port: value.configuration.port, endpointMode: value.configuration.endpointMode,
      ...(value.revokedAt === undefined ? {} : { revokedAt: value.revokedAt }) };
  }
  privateBootstrap(): AgentInstallationBootstrap | undefined {
    const value = this.#unavailable ? undefined : this.#state;
    if (!value) return;
    const identity = { version: 1 as const, kind: "agent-installation" as const, agent: { ...value.agent },
      endpoints: [...value.endpoints], portCount: value.portCount, revision: value.revision };
    return value.revokedAt ? { ...identity, revoked: true, credential: { id: value.credential.id } }
      : { ...identity, credential: { ...value.credential } };
  }
  authenticate(token: unknown, browserProfileId: unknown): InstallationCredentialBinding | undefined {
    const value = this.#unavailable ? undefined : this.#state;
    if (!value || !value.configuration.enabled || value.revokedAt || !identifier(browserProfileId) || tokenId(token) !== value.credential.id) return;
    const actual = createHash("sha256").update(token as string, "utf8").digest();
    const expected = createHash("sha256").update(value.credential.token, "utf8").digest();
    if (!timingSafeEqual(actual, expected)) return;
    return { id: value.credential.id, revision: value.credentialRevision, browserProfileId, credentialScope: "installation" };
  }
  current(binding: InstallationCredentialBinding): boolean {
    const value = this.#unavailable ? undefined : this.#state;
    return !!value && value.configuration.enabled && !value.revokedAt && binding.credentialScope === "installation" && identifier(binding.browserProfileId) &&
      binding.id === value.credential.id && binding.revision === value.credentialRevision;
  }
}
