import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import type { BrowserRemoteCredential, BrowserRemoteCredentialRegistration } from "../client/types.js";
import type { InstallationCredentialSource, InstallationCredentialMetadata, InstallationRemoteConfiguration } from "./installation-bootstrap.js";
import { check, failure, identifier, record } from "./protocol.js";

export const remoteSocketPath = "/nexum-browser/remote/v1";
const maximumFileBytes = 1024 * 1024;
const maximumCredentials = 128;
const credentialId = /^[0-9a-f]{32}$/;
const verifier = /^[0-9a-f]{64}$/;

export interface RemoteConfiguration {
  enabled: boolean;
  publicUrl: string | null;
  port: number;
  portCount: number;
  endpoints?: string[];
  endpointMode?: "automatic" | "configured";
}
export interface RemoteEndpointScope {
  configurationRevision: number;
  publicUrl: string;
  port: number;
  portCount: number;
}
export interface RemoteCredentialBinding extends RemoteEndpointScope {
  id: string;
  revision: number;
  browserProfileId: string;
  credentialScope?: "installation";
  externalEnvironmentId?: string;
}
interface Credential extends BrowserRemoteCredential {
  verifier: string;
}
interface StoredAccess {
  version: 1;
  agentId: string;
  profile: "production" | "development";
  revision: number;
  configuration: RemoteConfiguration;
  credentials: Credential[];
}
type Authorize = (target: { type: "path"; value: string; access: "read" | "write" }) => void;

function exact(value: Record<string, unknown>, keys: readonly string[]): void {
  check(Object.keys(value).every((key) => keys.includes(key)), "INVALID_ARGUMENT", "The remote Browser data contains unsupported fields.");
}
function validPort(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1024 && Number(value) <= 65535;
}
export function remotePublicUrl(value: unknown): string {
  check(typeof value === "string" && value.length > 0 && value.length <= 2048 && !/[\u0000-\u0020\u007f\\?#]/.test(value),
    "INVALID_ARGUMENT", "Remote Browser needs an explicit service address without control characters, credentials, query or fragment.");
  let parsed: URL;
  try { parsed = new URL(/^wss?:\/\//i.test(value) ? value : `ws://${value}`); }
  catch { throw failure("INVALID_ARGUMENT", "Remote Browser needs a valid WebSocket service address."); }
  check(["ws:", "wss:"].includes(parsed.protocol) && !!parsed.hostname && parsed.port !== "0" && !parsed.username && !parsed.password &&
    !parsed.search && !parsed.hash && ["/", remoteSocketPath].includes(parsed.pathname),
  "INVALID_ARGUMENT", "Remote Browser needs a WebSocket address and its exact service path without credentials, query or fragment.");
  parsed.pathname = remoteSocketPath;
  return parsed.href;
}
export function remotePublicPort(publicUrl: string): number {
  const parsed = new URL(publicUrl);
  return Number(parsed.port || (parsed.protocol === "wss:" ? 443 : 80));
}
export function remoteActiveUrl(configuration: RemoteConfiguration, actualPort: number): string | null {
  if (configuration.publicUrl === null) return null;
  const parsed = new URL(configuration.publicUrl);
  parsed.port = String(remotePublicPort(configuration.publicUrl) + actualPort - configuration.port);
  return parsed.href;
}
function metadata(value: Credential): BrowserRemoteCredential {
  const { verifier: _verifier, ...safe } = value;
  return { ...safe };
}
function optionalLabel(value: unknown, maximum: number): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\0\r\n]/.test(value));
}
function registration(value: unknown): asserts value is BrowserRemoteCredentialRegistration {
  check(record(value), "INVALID_ARGUMENT", "Register one explicit Browser credential verifier.");
  exact(value, ["id", "verifier", "browserProfileId", "label", "externalEnvironmentId"]);
  check(typeof value.id === "string" && credentialId.test(value.id) &&
    typeof value.verifier === "string" && verifier.test(value.verifier) &&
    identifier(value.browserProfileId) && optionalLabel(value.label, 128) &&
    optionalLabel(value.externalEnvironmentId, 256),
  "INVALID_ARGUMENT", "Browser credential registration needs its exact ID, verifier and browser Profile binding.");
}
function timestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

/** Browser-owned verifier/configuration data. Never stores or returns the Token. */
export class RemoteAccess {
  readonly directory: string;
  readonly filename: string;
  #state: StoredAccess;
  #unavailable = false;
  #configurationRevision = 0;
  #installation?: InstallationCredentialSource;
  constructor(readonly work: string, readonly agentId: string, readonly profile: "production" | "development", installation?: InstallationCredentialSource) {
    check(path.isAbsolute(work) && identifier(agentId) && ["production", "development"].includes(profile),
      "INVALID_ARGUMENT", "Remote Browser needs the actual Agent identity and work directory.");
    check(!installation || installation.agentId === agentId && installation.profile === profile,
      "PROFILE_MISMATCH", "The Browser installation credential belongs to another Agent or profile.");
    this.#installation = installation;
    this.directory = path.join(work, "data", "browser");
    this.filename = path.join(this.directory, "remote-access.json");
    this.#state = { version: 1, agentId, profile, revision: 0,
      configuration: { enabled: false, publicUrl: null, port: profile === "production" ? 29140 : 29130, portCount: 10 }, credentials: [] };
  }
  get unavailable(): boolean { return this.#unavailable || this.#installation?.unavailable === true; }
  get configuration(): RemoteConfiguration { return this.#installation?.configuration ?? { ...this.#state.configuration }; }
  get allowedPublicUrls(): string[] {
    if (this.#installation) return [...this.#installation.allowedPublicUrls];
    return this.#state.configuration.publicUrl === null ? [] : [this.#state.configuration.publicUrl];
  }
  get credentialCount(): number {
    const installation = this.installationMetadata();
    return this.#state.credentials.filter((value) => value.revokedAt === undefined).length +
      (installation && installation.revokedAt === undefined ? 1 : 0);
  }
  /** Installation credentials are separate from the existing per-Profile registry/API. */
  installationMetadata(): InstallationCredentialMetadata | undefined {
    const value = this.#installation?.metadata();
    if (!value) return;
    return { id: value.id, scope: "installation", agent: { id: value.agent.id, profile: value.agent.profile },
      endpoints: [...value.endpoints], portCount: value.portCount, revision: value.revision,
      enabled: value.enabled, port: value.port, endpointMode: value.endpointMode,
      createdAt: value.createdAt, updatedAt: value.updatedAt,
      ...(value.revokedAt === undefined ? {} : { revokedAt: value.revokedAt }) };
  }
  get endpointScope(): RemoteEndpointScope | undefined {
    const configuration = this.configuration;
    return !this.unavailable && configuration.enabled && configuration.publicUrl !== null
      ? { configurationRevision: this.#installation?.configurationRevision ?? this.#configurationRevision,
        publicUrl: configuration.publicUrl, port: configuration.port, portCount: configuration.portCount } : undefined;
  }
  currentEndpoint(scope: RemoteEndpointScope): boolean {
    const current = this.endpointScope;
    return current !== undefined && current.configurationRevision === scope.configurationRevision &&
      current.publicUrl === scope.publicUrl && current.port === scope.port && current.portCount === scope.portCount;
  }
  #healthy(): void {
    check(!this.unavailable, "REMOTE_CONFIGURATION_UNAVAILABLE", "Remote Browser configuration is unavailable; Local Browser remains independent.");
  }
  async #directories(create: boolean): Promise<boolean> {
    check(await realpath(this.work) === this.work, "PERMISSION_DENIED", "Browser configuration requires its canonical Agent data directory.");
    for (const directory of [path.join(this.work, "data"), this.directory]) {
      let info;
      try { info = await lstat(directory); }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
        if (!create) return false;
        await mkdir(directory, { mode: 0o700 });
        info = await lstat(directory);
      }
      check(info.isDirectory() && !info.isSymbolicLink() && await realpath(directory) === directory,
        "PERMISSION_DENIED", "Browser configuration cannot use a redirected data directory.");
    }
    return true;
  }
  #validate(value: unknown): StoredAccess {
    check(record(value), "INVALID_ARGUMENT", "The saved remote Browser configuration is invalid.");
    exact(value, ["version", "agentId", "profile", "revision", "configuration", "credentials"]);
    check(value.version === 1 && value.agentId === this.agentId && value.profile === this.profile &&
      Number.isSafeInteger(value.revision) && Number(value.revision) >= 0 && record(value.configuration) &&
      Array.isArray(value.credentials) && value.credentials.length <= maximumCredentials,
    "INVALID_ARGUMENT", "The saved remote Browser configuration does not match this Agent.");
    const configuration = value.configuration;
    exact(configuration, ["enabled", "publicUrl", "port", "portCount"]);
    check(typeof configuration.enabled === "boolean" && validPort(configuration.port) &&
      Number.isInteger(configuration.portCount) && Number(configuration.portCount) >= 1 && Number(configuration.portCount) <= 10 &&
      Number(configuration.port) + Number(configuration.portCount) - 1 <= 65535 &&
      (configuration.publicUrl === null ? !configuration.enabled : remotePublicUrl(configuration.publicUrl) === configuration.publicUrl &&
        remotePublicPort(configuration.publicUrl as string) + Number(configuration.portCount) - 1 <= 65535),
    "INVALID_ARGUMENT", "The saved remote Browser endpoint is invalid.");
    const ids = new Set<string>();
    for (const credential of value.credentials) {
      check(record(credential), "INVALID_ARGUMENT", "The saved Browser credential is invalid.");
      exact(credential, ["id", "verifier", "browserProfileId", "label", "externalEnvironmentId", "revision", "createdAt", "updatedAt", "revokedAt"]);
      registration(Object.fromEntries(Object.entries(credential).filter(([key]) => !["revision", "createdAt", "updatedAt", "revokedAt"].includes(key))));
      check(!ids.has(String(credential.id)) && Number.isSafeInteger(credential.revision) && Number(credential.revision) > 0 &&
        timestamp(credential.createdAt) && timestamp(credential.updatedAt) &&
        (credential.revokedAt === undefined || timestamp(credential.revokedAt)),
      "INVALID_ARGUMENT", "The saved Browser credential revision is invalid.");
      ids.add(String(credential.id));
    }
    return value as unknown as StoredAccess;
  }
  async load(authorize: Authorize, signal: AbortSignal): Promise<void> {
    try {
      authorize({ type: "path", value: this.filename, access: "read" });
      signal.throwIfAborted();
      if (!await this.#directories(false)) return;
      const handle = await open(this.filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await handle.stat();
        check(info.isFile() && info.nlink === 1 && info.size <= maximumFileBytes &&
          (process.platform === "win32" || (info.mode & 0o077) === 0),
        "PERMISSION_DENIED", "Browser configuration must be a private regular data file.");
        // Bound the read itself, including a file that grows after stat().
        const body = Buffer.alloc(maximumFileBytes + 1);
        let length = 0;
        while (length < body.length) {
          signal.throwIfAborted();
          const { bytesRead } = await handle.read(body, length, body.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        check(length <= maximumFileBytes, "OUTPUT_TOO_LARGE", "The Browser credential data exceeds its budget.");
        this.#state = this.#validate(JSON.parse(body.toString("utf8", 0, length)));
      } finally { await handle.close(); }
      signal.throwIfAborted();
    } catch (cause) {
      if (signal.aborted) throw cause;
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") this.#unavailable = true;
    }
  }
  configurationFor(value: unknown): RemoteConfiguration {
    this.#healthy();
    if (this.#installation) return this.#installation.configurationFor(value);
    check(record(value), "INVALID_ARGUMENT", "Configure one explicit remote Browser endpoint.");
    exact(value, ["enabled", "publicUrl", "port", "portCount"]);
    check(typeof value.enabled === "boolean" && (value.port === undefined || validPort(value.port)) &&
      (value.portCount === undefined || Number.isInteger(value.portCount) && Number(value.portCount) >= 1 && Number(value.portCount) <= 10),
      "INVALID_ARGUMENT", "Remote Browser configuration needs enabled and a range of at most ten bounded ports.");
    check(!value.enabled || typeof value.publicUrl === "string", "INVALID_ARGUMENT", "Enabling Remote Browser requires its service address.");
    const next = { enabled: value.enabled,
      publicUrl: value.publicUrl === undefined ? this.#state.configuration.publicUrl : remotePublicUrl(value.publicUrl),
      port: value.port === undefined ? this.#state.configuration.port : value.port as number,
      portCount: value.portCount === undefined ? this.#state.configuration.portCount : value.portCount as number };
    check(next.port + next.portCount - 1 <= 65535 && (next.publicUrl === null || remotePublicPort(next.publicUrl) + next.portCount - 1 <= 65535),
      "INVALID_ARGUMENT", "The internal and public Browser port ranges must end at or below 65535.");
    return next;
  }
  async #save(next: StoredAccess, authorize: Authorize, signal: AbortSignal): Promise<void> {
    this.#healthy();
    signal.throwIfAborted();
    this.#validate(next);
    authorize({ type: "path", value: this.directory, access: "write" });
    authorize({ type: "path", value: this.filename, access: "write" });
    await this.#directories(true);
    try {
      const existing = await lstat(this.filename);
      check(existing.isFile() && !existing.isSymbolicLink() && existing.nlink === 1,
        "PERMISSION_DENIED", "Browser credential data cannot redirect to another file.");
    } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
    const body = Buffer.from(JSON.stringify(next) + "\n");
    check(body.length <= maximumFileBytes, "OUTPUT_TOO_LARGE", "The Browser credential data exceeds its budget.");
    const temporary = path.join(this.directory, `.remote-${randomUUID()}.tmp`);
    let published = false;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(body); await handle.sync(); }
      finally { await handle.close(); }
      signal.throwIfAborted();
      authorize({ type: "path", value: this.filename, access: "write" });
      signal.throwIfAborted();
      await rename(temporary, this.filename);
      published = true;
    } finally {
      if (!published) await unlink(temporary).catch((cause) => { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; });
    }
    // No I/O or cancellation check after atomic publication: callers must
    // perform the corresponding credential/listener invalidation.
    this.#state = next;
  }
  async configure(configuration: RemoteConfiguration, authorize: Authorize, signal: AbortSignal): Promise<void> {
    this.#healthy();
    if (this.#installation) {
      check(Array.isArray(configuration.endpoints) && configuration.endpointMode !== undefined,
        "INVALID_ARGUMENT", "Configure the Browser installation using its normalized endpoint ranges.");
      await this.#installation.applyConfiguration(configuration as InstallationRemoteConfiguration, authorize, signal);
      return;
    }
    const previous = this.#state.configuration;
    await this.#save({ ...this.#state, revision: this.#state.revision + 1, configuration: { ...configuration } }, authorize, signal);
    if (previous.enabled !== configuration.enabled || previous.publicUrl !== configuration.publicUrl || previous.port !== configuration.port || previous.portCount !== configuration.portCount)
      this.#configurationRevision++;
  }
  list(): BrowserRemoteCredential[] { this.#healthy(); return this.#state.credentials.map(metadata); }
  async register(input: unknown, authorize: Authorize, signal: AbortSignal): Promise<{ credential: BrowserRemoteCredential; changed: boolean }> {
    this.#healthy();
    registration(input);
    check(input.id !== this.#installation?.metadata()?.id, "INVALID_ARGUMENT", "The Agent installation credential cannot be replaced by per-Profile registration.");
    const previous = this.#state.credentials.find((value) => value.id === input.id);
    if (previous && previous.revokedAt === undefined && previous.verifier === input.verifier &&
      previous.browserProfileId === input.browserProfileId && previous.label === input.label &&
      previous.externalEnvironmentId === input.externalEnvironmentId) return { credential: metadata(previous), changed: false };
    check(previous || this.#state.credentials.length < maximumCredentials, "QUEUE_FULL", "The Browser credential registry is full.", "credential_registry_limit");
    const now = new Date().toISOString();
    const credential: Credential = { ...input, revision: (previous?.revision ?? 0) + 1,
      createdAt: previous?.createdAt ?? now, updatedAt: now };
    await this.#save({ ...this.#state, revision: this.#state.revision + 1,
      credentials: [...this.#state.credentials.filter((value) => value.id !== input.id), credential] }, authorize, signal);
    return { credential: metadata(credential), changed: true };
  }
  async revoke(id: unknown, authorize: Authorize, signal: AbortSignal): Promise<boolean> {
    this.#healthy();
    check(typeof id === "string" && credentialId.test(id), "INVALID_ARGUMENT", "Revoke one exact Browser credential ID.");
    check(id !== this.#installation?.metadata()?.id, "INVALID_ARGUMENT", "The Agent installation credential must be revoked through its installation lifecycle.");
    const previous = this.#state.credentials.find((value) => value.id === id);
    if (!previous || previous.revokedAt !== undefined) return false;
    const now = new Date().toISOString();
    await this.#save({ ...this.#state, revision: this.#state.revision + 1,
      credentials: this.#state.credentials.map((value) => value.id === id
        ? { ...value, revision: value.revision + 1, updatedAt: now, revokedAt: now } : value) }, authorize, signal);
    return true;
  }
  authenticate(token: unknown, browserProfileId: unknown): RemoteCredentialBinding | undefined {
    const configuration = this.configuration, scope = this.endpointScope;
    if (this.unavailable || !configuration.enabled || !scope || typeof token !== "string" || !identifier(browserProfileId)) return;
    const parsed = /^nxbt1\.([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!parsed) return;
    const secret = Buffer.from(parsed[2]!, "base64url");
    if (secret.length !== 32 || secret.toString("base64url") !== parsed[2]) return;
    const installation = this.#installation;
    if (installation && parsed[1] === installation.metadata()?.id) {
      const binding = installation.authenticate(token, browserProfileId);
      if (!binding) return;
      return { ...binding, ...scope };
    }
    const credential = this.#state.credentials.find((value) => value.id === parsed[1]);
    const actual = createHash("sha256").update(token, "utf8").digest();
    const expected = credential ? Buffer.from(credential.verifier, "hex") : Buffer.alloc(32);
    const matches = timingSafeEqual(actual, expected);
    if (!matches || !credential || credential.revokedAt !== undefined || credential.browserProfileId !== browserProfileId) return;
    return { id: credential.id, revision: credential.revision, browserProfileId,
      ...scope,
      ...(credential.externalEnvironmentId === undefined ? {} : { externalEnvironmentId: credential.externalEnvironmentId }) };
  }
  current(binding: RemoteCredentialBinding): boolean {
    if (binding.credentialScope !== undefined) return binding.credentialScope === "installation" &&
      !this.unavailable && !!this.#installation &&
      this.#installation.current({ id: binding.id, revision: binding.revision, browserProfileId: binding.browserProfileId, credentialScope: "installation" }) &&
      this.currentEndpoint(binding);
    if (binding.id === this.#installation?.metadata()?.id) return false;
    const credential = this.#state.credentials.find((value) => value.id === binding.id);
    return !this.unavailable && this.configuration.enabled && credential !== undefined && credential.revokedAt === undefined &&
      credential.revision === binding.revision && credential.browserProfileId === binding.browserProfileId &&
      this.currentEndpoint(binding);
  }
}
