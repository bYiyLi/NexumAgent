import { EventEmitter, once } from "node:events";
import { isIP, type Socket as NetSocket } from "node:net";
import { createServer, type Server } from "node:http";
import {
  readFile,
  writeFile,
  rename,
  mkdir,
  lstat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  setImmediate as yieldTurn,
  setTimeout as delay,
} from "node:timers/promises";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { ExtensionHost } from "@nexum-hub/sdk";
import { browserConnectionGuidance } from "../client/connection-diagnostics.js";
import type { BrowserInfo, BrowserRemoteCredential, BrowserRemoteStatus } from "../client/types.js";
import { RemoteAccess, remoteSocketPath, remoteActiveUrl, remotePublicPort, type RemoteConfiguration, type RemoteCredentialBinding, type RemoteEndpointScope } from "./remote-access.js";
import type { InstallationBootstrapStore, InstallationCredentialMetadata } from "./installation-bootstrap.js";
import { isPrivateRemoteAddress } from "./network-addresses.js";
import {
  BinaryInbox,
  check,
  control,
  data,
  failure,
  frames,
  identifier,
  limits,
  pack,
  parseControl,
  record,
  socketPath,
  unpack,
  type Target,
  type RecordData,
  type StreamBinding,
} from "./protocol.js";

function remoteProxyEndpoint(endpoint: URL): boolean {
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  return endpoint.protocol === "wss:" || isIP(host) === 0 || host === "::1" ||
    host.startsWith("127.") || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host);
}

export interface BrowserServiceOptions {
  agentId: string;
  profile: "production" | "development";
  port: number;
  portEnd?: number;
  authorizePort?: (port: number) => void;
  /** Undefined keeps the legacy Remote loopback listener; [] means no LAN. */
  remoteHosts?: readonly string[];
  authorizeRemoteListen?: (host: string, port: number) => void;
  work: string;
  extensionId: string;
  extensionVersion: string;
  assetRevision: string;
  defaultBrowserId?: string;
  remote?: RemoteAccess;
  installation?: InstallationBootstrapStore;
  refreshInstallation?: (authorize: ExtensionHost["authorize"], signal: AbortSignal) => Promise<void>;
}
export interface BrowserConnectionDiagnostic {
  event: "protocol_rejected" | "closed";
  browserId: string | null;
  generation: number | null;
  code: string | null;
  closeCode: number | null;
  operationIds: string[];
}
export interface BrowserVisualDiagnostic {
  browserId: string;
  generation: number;
  runId: string;
  operationId: string | null;
  tabId: string | null;
  reason: string;
}
const interactionStages = [
  "target-resolved", "visual-start", "native-dispatched", "native-acknowledged",
  "click-confirmed", "effect-confirmed", "typing", "hover", "drag",
] as const;
export interface BrowserInteractionDiagnostic {
  browserId: string;
  generation: number;
  leaseId: string;
  runId: string;
  operationId: string;
  tabId: string;
  timeline: Array<{ stage: typeof interactionStages[number]; elapsedMs: number }>;
  nativeEvents: number;
  outcome: "confirmed" | "failed" | "unknown";
}
const screenshotStages = ["ready", "layout", "scale", "capture", "decode", "complete"];
interface ScreenshotProgress {
  stage: string;
  elapsedMs: number;
}
interface Pending {
  actionId: string;
  operationId: string;
  runId: string;
  leaseId: string;
  target: Target;
  generation: number;
  resolve(value: unknown): void;
  reject(cause: unknown): void;
  cleanup(): void;
  expire(): boolean;
  dispatched: boolean;
  onScreenshotStage?: (progress: ScreenshotProgress) => void;
  lastScreenshotStage?: number;
  lastScreenshotElapsedMs?: number;
  interactionReported?: boolean;
}
export interface BrowserPeer {
  readonly id: string;
  readonly generation: number;
  readonly browserSessionId: string;
  readonly clientInstanceId: string;
  readonly attemptSequence: number;
  readonly profileId: string;
  readonly socket: WebSocket;
  readonly connectionId: string;
  readonly connectionMode: "local" | "remote";
  readonly credential?: RemoteCredentialBinding;
  readonly inbox: BinaryInbox;
  info: BrowserInfo;
  tabs: Map<string, RecordData>;
  capabilities: RecordData[];
  lastSeen: number;
  sequence: number;
  snapshots: Map<
    string,
    {
      id: string;
      total: number;
      parts: Map<number, unknown[]>;
      bytes: number;
      created: number;
    }
  >;
  tabsReady: boolean;
  capabilitiesReady: boolean;
  pending: Map<string, Pending>;
  completed: Map<string, { operationId: string; at: number }>;
}
interface RemoteListener {
  bindings: Array<{ host: string; server: Server; wss: WebSocketServer }>;
  sockets: Set<WebSocket>;
  tcpSockets: Set<NetSocket>;
  hosts: string[];
  port: number;
  ready: boolean;
}
type RemoteAuthorize = ExtensionHost["authorize"];
export interface LeaseEvidence {
  unconfirmedControls?: boolean;
}
interface LeaseWait {
  peer: BrowserPeer;
  generation: number;
  runId: string;
  operationId: string;
  resolve(): void;
  reject(cause: unknown): void;
  opened: boolean;
  onClosed?: (evidence?: LeaseEvidence) => void;
}
const versionMismatchTTL = 120000;
/** Cold, package-owned native listener. Only explicit start performs filesystem/network I/O. */
export class BrowserService extends EventEmitter {
  readonly bootId = randomUUID();
  readonly closed: Promise<void>;
  #closed = Promise.withResolvers<void>();
  #stop = new AbortController();
  #server?: Server;
  #wss?: WebSocketServer;
  #start?: Promise<void>;
  #disposing?: Promise<void>;
  #started = false;
  #stopping = false;
  #timer?: NodeJS.Timeout;
  #wakeTimer?: NodeJS.Timeout;
  #port: number;
  #sockets = new Set<WebSocket>();
  #peers = new Map<string, BrowserPeer>();
  #profiles = new Map<string, BrowserPeer>();
  #generations = new Map<string, number>();
  #identities = new Map<string, string>();
  #claims = new Map<string, object>();
  #versionMismatches = new Map<string, number>();
  #leases = new Map<string, LeaseWait>();
  #tasks = new Set<Promise<unknown>>();
  #persist = Promise.resolve();
  #remoteListener?: RemoteListener;
  #remoteListeners = new Set<RemoteListener>();
  #remoteUnauthenticated = new Set<WebSocket>();
  #remoteChanges: Promise<unknown> = Promise.resolve();
  #remoteListenerUnavailable = false;
  constructor(readonly options: BrowserServiceOptions) {
    super();
    this.setMaxListeners(0);
    this.closed = this.#closed.promise;
    this.#port = options.port;
    check(
      identifier(options.agentId) && ["production", "development"].includes(options.profile) &&
        Number.isInteger(options.port) &&
        options.port >= 0 &&
        options.port <= 65535 &&
        Number.isInteger(options.portEnd ?? options.port) &&
        (options.portEnd ?? options.port) >= options.port &&
        (options.portEnd ?? options.port) <= 65535 &&
        path.isAbsolute(options.work) &&
        /^[a-p]{32}$/.test(options.extensionId) &&
        identifier(options.extensionVersion) &&
        /^[0-9a-f]{64}$/.test(options.assetRevision) &&
        (options.remote === undefined || (options.remote.agentId === options.agentId && options.remote.profile === options.profile && options.remote.work === options.work)) &&
        (options.installation === undefined || (options.installation.agentId === options.agentId && options.installation.profile === options.profile && options.installation.work === options.work)) &&
        (options.remoteHosts === undefined || Array.isArray(options.remoteHosts) && options.remoteHosts.length <= 16 &&
          options.remoteHosts.every((host) => typeof host === "string" && isPrivateRemoteAddress(host)) &&
          new Set(options.remoteHosts).size === options.remoteHosts.length),
      "INVALID_ARGUMENT",
      "Browser service requires one explicit profile, port and matching extension identity.",
    );
  }
  get address(): { host: "127.0.0.1"; port: number; path: string } | null {
    return this.#started && !this.#stopping
      ? { host: "127.0.0.1", port: this.#port, path: socketPath }
      : null;
  }
  #remoteAccess(): RemoteAccess {
    check(this.options.remote && !this.#stopping, "REMOTE_CONFIGURATION_UNAVAILABLE", "Remote Browser management is unavailable.");
    return this.options.remote;
  }
  remoteStatus(): BrowserRemoteStatus {
    const access = this.#remoteAccess();
    const configuration = access.configuration;
    const port = !this.#stopping ? this.#remoteListener?.port ?? null : null;
    const publicUrls = access.allowedPublicUrls;
    const installation = access.installationMetadata();
    return {
      agent: { id: this.options.agentId, profile: this.options.profile },
      enabled: configuration.enabled,
      publicUrl: configuration.publicUrl,
      publicUrls,
      portStart: configuration.port,
      portEnd: configuration.port + configuration.portCount - 1,
      portCount: configuration.portCount,
      port,
      activeUrl: port === null ? null : remoteActiveUrl(configuration, port),
      activeUrls: port === null ? [] : publicUrls.map((publicUrl) => remoteActiveUrl({ ...configuration, publicUrl }, port)!),
      publicPortEnd: configuration.publicUrl === null ? null : remotePublicPort(configuration.publicUrl) + configuration.portCount - 1,
      listening: port !== null,
      connectedBrowsers: [...this.#peers.values()].filter((peer) => peer.connectionMode === "remote").length,
      credentialCount: access.credentialCount,
      ...(installation ? { installation } : {}),
      ...(access.unavailable ? { error: "REMOTE_CONFIGURATION_UNAVAILABLE" as const }
        : this.#remoteListenerUnavailable ? { error: "REMOTE_LISTENER_UNAVAILABLE" as const } : {}),
    };
  }
  #changeRemote<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.#remoteChanges.catch(() => {}).then(operation);
    this.#remoteChanges = task;
    return this.#track(task);
  }
  async configureRemote(input: unknown, authorize: RemoteAuthorize, signal: AbortSignal): Promise<BrowserRemoteStatus> {
    signal = AbortSignal.any([signal, this.#stop.signal]);
    return this.#changeRemote(async () => {
      signal.throwIfAborted();
      const access = this.#remoteAccess(), next = access.configurationFor(input), previous = access.configuration;
      const oldListener = this.#remoteListener;
      const hosts = next.enabled ? this.#remoteHosts(next) : undefined;
      let candidate: RemoteListener | undefined;
      if (next.enabled && (!oldListener || previous.port !== next.port || previous.portCount !== next.portCount ||
        JSON.stringify(oldListener.hosts) !== JSON.stringify(hosts)))
        candidate = await this.#listenRemoteRange(next, signal, authorize, oldListener);
      try { await access.configure(next, authorize, signal); }
      catch (cause) { if (candidate && candidate !== oldListener) await this.#closeRemote(candidate); throw cause; }
      if (next.enabled) this.#remoteListener = candidate ?? oldListener;
      else this.#remoteListener = undefined;
      this.#remoteListenerUnavailable = false;
      if (previous.enabled !== next.enabled || previous.publicUrl !== next.publicUrl || previous.port !== next.port || previous.portCount !== next.portCount ||
        JSON.stringify(previous.endpoints ?? []) !== JSON.stringify(next.endpoints ?? []))
      {
        this.#invalidateRemote(() => true);
        // This also ends old upgrades which authenticated but have not yet
        // installed a peer, as well as sockets still waiting for hello.
        for (const socket of oldListener?.sockets ?? []) socket.close(1008, "Remote Browser endpoint changed");
      }
      try { await this.#refreshInstallation(authorize, signal); }
      finally { if (oldListener && oldListener !== this.#remoteListener) await this.#closeRemote(oldListener); }
      return this.remoteStatus();
    });
  }
  async #refreshInstallation(authorize: RemoteAuthorize, signal: AbortSignal): Promise<void> {
    if (!this.options.refreshInstallation) return;
    try { await this.options.refreshInstallation(authorize, signal); }
    catch {
      // Persistence already completed. Never leak a private bootstrap or make
      // an automatic retry rotate/revoke a second credential.
      throw failure("INSTALLATION_REFRESH_FAILED", "The Browser state was saved, but its private installation files could not be refreshed.",
        { dispatched: true, effect: "confirmed", retryable: false });
    }
  }
  listRemoteCredentials(): Array<BrowserRemoteCredential | InstallationCredentialMetadata> {
    const access = this.#remoteAccess(), installation = access.installationMetadata();
    return [...access.list(), ...(installation ? [installation] : [])];
  }
  async resetRemoteInstallation(authorize: RemoteAuthorize, signal: AbortSignal): Promise<InstallationCredentialMetadata> {
    signal = AbortSignal.any([signal, this.#stop.signal]);
    return this.#changeRemote(async () => {
      signal.throwIfAborted();
      const installation = this.options.installation;
      check(installation && !this.#stopping, "INSTALLATION_CONFIGURATION_UNAVAILABLE", "This Browser service has no Agent installation credential.");
      const oldId = installation.metadata()?.id, configuration = installation.configuration;
      const result = await installation.reset({ endpoints: configuration.endpoints, portCount: configuration.portCount }, authorize, signal);
      try { await this.#refreshInstallation(authorize, signal); }
      finally { if (oldId) this.#invalidateRemote((peer) => peer.credential?.id === oldId); }
      return result;
    });
  }
  async registerRemoteCredential(input: unknown, authorize: RemoteAuthorize, signal: AbortSignal): Promise<BrowserRemoteCredential> {
    signal = AbortSignal.any([signal, this.#stop.signal]);
    return this.#changeRemote(async () => {
      signal.throwIfAborted();
      const result = await this.#remoteAccess().register(input, authorize, signal);
      if (result.changed) this.#invalidateRemote((peer) => peer.credential?.id === result.credential.id);
      return result.credential;
    });
  }
  async revokeRemoteCredential(id: unknown, authorize: RemoteAuthorize, signal: AbortSignal): Promise<{
    id: string; revoked: boolean; closingBrowsers: number; unconfirmedControls: boolean;
  }> {
    signal = AbortSignal.any([signal, this.#stop.signal]);
    return this.#changeRemote(async () => {
      signal.throwIfAborted();
      const installation = this.options.installation;
      const installationMetadata = installation?.metadata();
      let revoked: boolean;
      let closing = { closingBrowsers: 0, unconfirmedControls: false };
      if (installation && installationMetadata?.id === id) {
        revoked = await installation.revoke(id, authorize, signal);
        try { await this.#refreshInstallation(authorize, signal); }
        finally { closing = this.#invalidateRemote((peer) => peer.credential?.id === id); }
      } else {
        revoked = await this.#remoteAccess().revoke(id, authorize, signal);
        closing = this.#invalidateRemote((peer) => peer.credential?.id === id);
      }
      return { id: id as string, revoked, ...closing };
    });
  }
  #invalidateRemote(matches: (peer: BrowserPeer) => boolean): { closingBrowsers: number; unconfirmedControls: boolean } {
    let closingBrowsers = 0, unconfirmedControls = false;
    for (const peer of [...this.#peers.values()]) {
      if (peer.connectionMode !== "remote" || !matches(peer)) continue;
      closingBrowsers++;
      for (const [id, lease] of this.#leases) {
        if (lease.peer !== peer) continue;
        unconfirmedControls = true;
        void this.endLease(id).catch(() => {});
      }
      if ([...peer.pending.values()].some((pending) => pending.dispatched)) unconfirmedControls = true;
      // Send the existing cleanup intent before closing. The socket close is
      // not proof that the browser physically released its native controls.
      this.#offline(peer);
      peer.socket.close(1008, "Remote Browser authorization changed");
    }
    return { closingBrowsers, unconfirmedControls };
  }
  #remoteHosts(configuration: RemoteConfiguration): string[] {
    const hosts = this.options.remoteHosts;
    if (hosts === undefined) return ["127.0.0.1"];
    const start = this.options.profile === "development" ? 29130 : 29140;
    const endpoints = configuration.endpoints ?? (configuration.publicUrl ? [configuration.publicUrl] : []);
    const proxy = endpoints.length > 0 && endpoints.every((value) => remoteProxyEndpoint(new URL(value)));
    if (configuration.port < start || configuration.port + configuration.portCount > start + 10) {
      check(proxy, "INVALID_ARGUMENT", "Direct LAN Browser listeners must stay within this profile's Remote port pool.");
      return ["127.0.0.1"];
    }
    if (!hosts.length && proxy) return ["127.0.0.1"];
    check(hosts.length > 0, "REMOTE_LISTENER_UNAVAILABLE", "No private network interface is currently available for Remote Browser.");
    return [...hosts, "127.0.0.1"];
  }
  #authorizeRemoteListen(host: string, port: number, authorize?: RemoteAuthorize): void {
    const address = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
    authorize?.({ type: "connection", value: address, access: "listen" });
    if (this.options.authorizeRemoteListen) this.options.authorizeRemoteListen(host, port);
    else {
      check(host === "127.0.0.1", "PERMISSION_DENIED", "LAN Browser listeners require explicit host and port authorization.");
      this.options.authorizePort?.(port);
    }
  }
  async #listenRemoteRange(configuration: RemoteConfiguration, signal: AbortSignal, authorize?: RemoteAuthorize, existing?: RemoteListener): Promise<RemoteListener> {
    const hosts = this.#remoteHosts(configuration);
    for (let port = configuration.port; port < configuration.port + configuration.portCount; port++) {
      signal.throwIfAborted();
      // Authorize every member before binding any member of this candidate.
      for (const host of hosts) this.#authorizeRemoteListen(host, port, authorize);
      if (existing?.port === port && JSON.stringify(existing.hosts) === JSON.stringify(hosts)) return existing;
      try { return await this.#listenRemote(port, hosts, signal); }
      catch (cause) {
        if (signal.aborted || (cause as NodeJS.ErrnoException).code !== "EADDRINUSE") throw cause;
      }
    }
    throw failure("PORT_IN_USE", "No Remote Browser port is available for all selected interfaces in the configured range.");
  }
  async #listenRemote(port: number, hosts: string[], signal: AbortSignal): Promise<RemoteListener> {
    const listener: RemoteListener = { bindings: [], port, hosts, ready: false, sockets: new Set(), tcpSockets: new Set() };
    this.#remoteListeners.add(listener);
    try {
      for (const host of hosts) {
        signal.throwIfAborted();
        const server = createServer({ maxHeaderSize: 16384 }, (_request, response) => { response.writeHead(404); response.end(); });
        server.maxHeadersCount = 64;
        server.maxConnections = 96;
        server.headersTimeout = 5000;
        server.requestTimeout = 5000;
        server.keepAliveTimeout = 1000;
        server.setTimeout(5000, (socket) => socket.destroy());
        const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false,
          maxPayload: limits.controlBytes, maxFragments: 32, maxBufferedChunks: 256 });
        listener.bindings.push({ host, server, wss });
        server.on("connection", (socket) => {
          listener.tcpSockets.add(socket);
          socket.once("close", () => listener.tcpSockets.delete(socket));
        });
        server.on("error", () => {});
        server.on("upgrade", (request, socket, head) => {
          const configuration = this.options.remote?.configuration;
          const scope = this.options.remote?.endpointScope;
          const endpoints = configuration ? this.options.remote!.allowedPublicUrls.map((publicUrl) =>
            new URL(remoteActiveUrl({ ...configuration, publicUrl }, listener.port)!)) : [];
          // Direct LAN installations also bind an explicitly authorized local
          // Remote listener. It still uses Origin, Agent pin and Token auth;
          // this is not a fallback to the unauthenticated Local protocol.
          if (host === "127.0.0.1" &&
              ["127.0.0.1", "::ffff:127.0.0.1"].includes((socket as NetSocket).remoteAddress ?? "") &&
              this.options.remoteHosts?.length && endpoints.some(value => value.protocol === "ws:" && !remoteProxyEndpoint(value)))
            endpoints.push(new URL(`ws://127.0.0.1:${listener.port}${remoteSocketPath}`));
          const endpoint = endpoints.find((value) => value.host === request.headers.host);
          const authority = endpoint?.host, forwardedProto = request.headers["x-forwarded-proto"];
          const invalid = this.#stopping || !listener.ready || this.#remoteListener !== listener || !configuration?.enabled || !scope || !endpoint ||
            request.method !== "GET" || request.url !== remoteSocketPath ||
            request.headers.origin !== `chrome-extension://${this.options.extensionId}` ||
            (remoteProxyEndpoint(endpoint) && (host !== "127.0.0.1" ||
              !["127.0.0.1", "::ffff:127.0.0.1"].includes((socket as NetSocket).remoteAddress ?? ""))) ||
            (endpoint.protocol === "wss:" ? forwardedProto !== "https" : forwardedProto !== undefined && forwardedProto !== "http") ||
            (request.headers["x-forwarded-host"] !== undefined && request.headers["x-forwarded-host"] !== authority) ||
            request.headers.forwarded !== undefined || request.headers["x-original-url"] !== undefined ||
            this.#remoteUnauthenticated.size >= 8 || this.#sockets.size >= 64;
          if (invalid) { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
          (socket as NetSocket).setTimeout(0);
          wss.handleUpgrade(request, socket, head, (ws) => {
            listener.sockets.add(ws);
            ws.once("close", () => listener.sockets.delete(ws));
            this.#connection(ws, "remote", scope);
          });
        });
        server.listen(port, host);
        await once(server, "listening", { signal });
        signal.throwIfAborted();
      }
      listener.ready = true;
      return listener;
    } catch (cause) {
      await this.#closeRemote(listener);
      throw cause;
    }
  }
  async #closeRemote(listener: RemoteListener): Promise<void> {
    listener.ready = false;
    const closed = listener.bindings.flatMap(({ server, wss }) => {
      const serverClosed = new Promise<void>((resolve, reject) => server.close((cause) =>
        cause && (cause as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING" ? reject(cause) : resolve()));
      server.closeAllConnections();
      return [serverClosed, new Promise<void>((resolve) => wss.close(() => resolve()))];
    });
    for (const socket of listener.sockets) socket.close(1001, "Remote Browser listener stopped");
    const terminate = () => {
      for (const socket of listener.sockets) socket.terminate();
      for (const socket of listener.tcpSockets) socket.destroy();
    };
    const grace = setTimeout(terminate, 5000);
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all(closed), new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          terminate();
          reject(failure("REMOTE_LISTENER_CLOSE_UNCONFIRMED", "Remote Browser listener closure could not be confirmed.",
            { dispatched: true, effect: "unknown", retryable: false }));
        }, 6000);
      })]);
      this.#remoteListeners.delete(listener);
    } finally { clearTimeout(grace); if (deadline) clearTimeout(deadline); }
  }
  #track<T>(task: Promise<T>): Promise<T> {
    this.#tasks.add(task);
    void task.finally(() => this.#tasks.delete(task)).catch(() => {});
    return task;
  }
  #wakeActiveActions(): void {
    if (this.#wakeTimer || this.#stopping) return;
    // Some MV3 workers defer their own timers while a controlled page is
    // active. Existing bound heartbeat messages provide a Node-timed wakeup;
    // they neither repeat an action nor change its deadline.
    this.#wakeTimer = setInterval(() => {
      for (const peer of this.#peers.values()) {
        if (!peer.pending.size || peer.socket.readyState !== WebSocket.OPEN)
          continue;
        try {
          void this.#send(peer, { v: 1, type: "ping", at: Date.now() }).catch(
            () => {},
          );
        } catch {
          // The peer may close or its existing write budget may be full.
        }
      }
      this.#stopWakeIfIdle();
    }, 100);
    this.#wakeTimer.unref();
  }
  #stopWakeIfIdle(): void {
    if ([...this.#peers.values()].some((peer) => peer.pending.size)) return;
    if (this.#wakeTimer) clearInterval(this.#wakeTimer);
    this.#wakeTimer = undefined;
  }
  start(signal: AbortSignal): Promise<void> {
    check(
      !this.#stopping,
      "EXTENSION_OFFLINE",
      "The browser service is stopping.",
    );
    if (this.#start) return this.#start;
    const task = this.#startNative(signal);
    this.#start = task;
    void task.catch(() => {});
    return task;
  }
  async #startNative(signal: AbortSignal): Promise<void> {
    const combined = AbortSignal.any([signal, this.#stop.signal]);
    combined.throwIfAborted();
    const directory = path.join(this.options.work, ".nexum-browser");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    check(
      !(await lstat(directory)).isSymbolicLink(),
      "PERMISSION_DENIED",
      "Browser state cannot use a symbolic-link directory.",
    );
    try {
      const body = await readFile(path.join(directory, "profiles.json"));
      check(
        body.length <= 1024 * 1024,
        "OUTPUT_TOO_LARGE",
        "The browser profile map is too large.",
      );
      const value = JSON.parse(body.toString("utf8")) as unknown;
      check(
        value && typeof value === "object" && !Array.isArray(value),
        "PROTOCOL_MISMATCH",
        "The stored browser profile map is invalid.",
      );
      for (const [key, id] of Object.entries(value)) {
        check(
          identifier(key) && identifier(id) && this.#identities.size < 1000,
          "PROTOCOL_MISMATCH",
          "The stored browser profile map is invalid.",
        );
        this.#identities.set(key, id);
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    combined.throwIfAborted();
    const server = createServer(
      { maxHeaderSize: 16384 },
      (_request, response) => {
        response.writeHead(404);
        response.end();
      },
    );
    this.#server = server;
    server.maxHeadersCount = 64;
    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: limits.controlBytes,
      maxFragments: 32,
      maxBufferedChunks: 256,
    });
    this.#wss = wss;
    server.on("upgrade", (request, socket, head) => {
      const invalid =
        this.#stopping ||
        !["127.0.0.1", "::ffff:127.0.0.1"].includes(
          (socket as import("node:net").Socket).remoteAddress ?? "",
        ) ||
        request.method !== "GET" ||
        request.url !== socketPath ||
        request.headers.host !== `127.0.0.1:${this.#port}` ||
        request.headers.origin !==
          `chrome-extension://${this.options.extensionId}` ||
        Object.keys(request.headers).some(
          (name) =>
            name === "forwarded" ||
            name.startsWith("x-forwarded-") ||
            name === "x-original-url",
        ) ||
        this.#sockets.size >= 64;
      if (invalid) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => this.#connection(ws));
    });
    server.on("error", () => {});
    let bound = false;
    for (
      let port = this.options.port;
      port <= (this.options.portEnd ?? this.options.port);
      port++
    ) {
      combined.throwIfAborted();
      this.options.authorizePort?.(port);
      try {
        server.listen(port, "127.0.0.1");
        await once(server, "listening", { signal: combined });
        bound = true;
        break;
      } catch (cause) {
        if (
          !["EADDRINUSE", "EACCES"].includes(
            (cause as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw cause;
      }
    }
    check(
      bound,
      "PORT_IN_USE",
      "No browser extension port is available in this profile's range.",
    );
    const address = server.address();
    check(
      address && typeof address === "object",
      "EXTENSION_OFFLINE",
      "Browser service did not become ready.",
    );
    this.#port = address.port;
    combined.throwIfAborted();
    this.#started = true;
    if (this.options.remote?.configuration.enabled && !this.options.remote.unavailable) {
      try { this.#remoteListener = await this.#listenRemoteRange(this.options.remote.configuration, combined); }
      catch (cause) {
        if (combined.aborted) throw cause;
        this.#remoteListenerUnavailable = true;
      }
    }
    this.#timer = setInterval(() => {
      const now = Date.now();
      for (const socket of this.#sockets) {
        const peer = [...this.#peers.values()].find(
          (value) => value.socket === socket,
        );
        if (peer && now - peer.lastSeen > 60000) {
          socket.terminate();
          continue;
        }
        if (peer && socket.readyState === WebSocket.OPEN)
          socket.send(
            control({
              v: 1,
              type: "ping",
              at: now,
              connectionId: peer.connectionId,
              generation: peer.generation,
            }),
          );
      }
    }, 20000);
  }
  #connection(socket: WebSocket, connectionMode: "local" | "remote" = "local", endpointScope?: RemoteEndpointScope): void {
    this.#sockets.add(socket);
    if (connectionMode === "remote") this.#remoteUnauthenticated.add(socket);
    let peer: BrowserPeer | undefined;
    let credential: RemoteCredentialBinding | undefined;
    let acceptingRemoteHello = false;
    const handshake = setTimeout(() => {
      if (!peer) socket.terminate();
    }, 5000);
    socket.on("error", () => {});
    socket.on("message", (raw: RawData, binary: boolean) => {
      const task = (async () => {
        const body = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
        if (!peer && connectionMode === "remote")
          check(!binary && body.length <= 16 * 1024 && !acceptingRemoteHello,
            "AUTHENTICATION_FAILED", "Remote Browser authentication failed.");
        if (binary) {
          check(
            peer && this.#peers.get(peer.id) === peer && (!peer.credential || this.options.remote?.current(peer.credential)),
            "PROTOCOL_MISMATCH",
            "Binary data arrived before a current handshake.",
          );
          peer.inbox.push(body);
          return;
        }
        const message = parseControl(body);
        if (!peer) {
          check(
            message.type === "hello",
            connectionMode === "remote" ? "AUTHENTICATION_FAILED" : "PROTOCOL_MISMATCH",
            "Browser hello must be the first message.",
          );
          if (connectionMode === "remote") {
            acceptingRemoteHello = true;
            check(endpointScope && this.options.remote?.currentEndpoint(endpointScope), "AUTHENTICATION_FAILED", "Remote Browser authentication failed.");
            const auth = message.authentication;
            credential = record(auth) && Object.keys(auth).length === 1
              ? this.options.remote?.authenticate(auth.token, message.browserProfileId) : undefined;
            check(credential, "AUTHENTICATION_FAILED", "Remote Browser authentication failed.");
            this.#remoteUnauthenticated.delete(socket);
          } else check(!Object.hasOwn(message, "authentication"), "PROTOCOL_MISMATCH", "Local Browser hello cannot carry Remote credentials.");
          peer = await this.#hello(socket, message, connectionMode, credential);
          clearTimeout(handshake);
          return;
        }
        check(
          this.#peers.get(peer.id) === peer &&
            message.generation === peer.generation &&
            message.connectionId === peer.connectionId,
          "PROTOCOL_MISMATCH",
          "Message belongs to a stale browser connection.",
        );
        if (peer.credential) check(this.options.remote?.current(peer.credential), "AUTHENTICATION_FAILED", "Remote Browser authorization is no longer current.");
        peer.lastSeen = Date.now();
        this.#message(peer, message);
      })();
      void this.#track(task).catch((cause) => {
        this.#diagnose(
          "protocol_rejected",
          peer,
          identifier((cause as { code?: unknown })?.code)
            ? (cause as { code: string }).code
            : "PROTOCOL_MISMATCH",
          null,
        );
        if (socket.readyState === WebSocket.OPEN)
          socket.send(
            control({
              v: 1,
              type: "error",
              code: identifier((cause as { code?: unknown })?.code)
                ? (cause as { code: string }).code
                : "PROTOCOL_MISMATCH",
              message: (cause as { code?: unknown })?.code === "PLUGIN_VERSION_MISMATCH"
                ? browserConnectionGuidance.PLUGIN_VERSION_MISMATCH
                : "The browser connection could not accept this message.",
            }),
            () => socket.close(1008, "Invalid browser protocol"),
          );
        else socket.terminate();
      });
    });
    socket.once("close", (code) => {
      clearTimeout(handshake);
      this.#sockets.delete(socket);
      this.#remoteUnauthenticated.delete(socket);
      this.#diagnose("closed", peer, null, code);
      if (peer) this.#offline(peer);
    });
    if (connectionMode === "remote") {
      // This contains no Browser identity or credential. Remote discovery must
      // recognize the intended Agent/build before its first authenticated hello.
      socket.send(control({ v: 1, type: "remote_agent", agent: { id: this.options.agentId, profile: this.options.profile },
        profile: this.options.profile, extensionId: this.options.extensionId, extensionVersion: this.options.extensionVersion,
        assetRevision: this.options.assetRevision, protocolVersion: 1 }), (cause) => { if (cause) socket.terminate(); });
    }
  }
  #diagnose(
    event: BrowserConnectionDiagnostic["event"],
    peer: BrowserPeer | undefined,
    code: string | null,
    closeCode: number | null,
  ): void {
    const diagnostic: BrowserConnectionDiagnostic = {
      event,
      browserId: peer?.id ?? null,
      generation: peer?.generation ?? null,
      code,
      closeCode,
      operationIds: [...(peer?.pending.values() ?? [])]
        .slice(0, 8)
        .map((pending) => pending.operationId),
    };
    this.emit("diagnostic", diagnostic);
  }
  async #hello(
    socket: WebSocket,
    value: Record<string, unknown>,
    connectionMode: "local" | "remote",
    credential?: RemoteCredentialBinding,
  ): Promise<BrowserPeer> {
    if (connectionMode === "remote") check(credential && this.options.remote?.current(credential), "AUTHENTICATION_FAILED", "Remote Browser authentication failed.");
    check(value.profile === this.options.profile && value.extensionId === this.options.extensionId,
      "PROFILE_MISMATCH", "The browser hello does not match this profile and extension identity.");
    check(record(value.protocol) && value.protocol.min === 1 && value.protocol.max === 1,
      "PROTOCOL_MISMATCH", "The browser hello uses an incompatible protocol version.");
    check(identifier(value.browserProfileId) && identifier(value.browserSessionId) &&
      identifier(value.clientInstanceId) && Number.isSafeInteger(value.attemptSequence) &&
      Number(value.attemptSequence) > 0,
      "PROTOCOL_MISMATCH", "The browser hello has no valid connection identity.");
    const profileId = value.browserProfileId,
      claim = {};
    if (value.extensionVersion !== this.options.extensionVersion ||
        value.assetRevision !== this.options.assetRevision) {
      // Record only a bounded, recent rejection for a validated profile
      // identity. A stale claimant cannot downgrade an already online peer.
      if (!this.#profiles.has(profileId)) {
        this.#versionMismatches.delete(profileId);
        if (this.#versionMismatches.size >= 1000)
          this.#versionMismatches.delete(this.#versionMismatches.keys().next().value!);
        this.#versionMismatches.set(profileId, Date.now());
      }
      throw failure("PLUGIN_VERSION_MISMATCH", browserConnectionGuidance.PLUGIN_VERSION_MISMATCH, { reason: "plugin_version_or_build_mismatch" });
    }
    let old = this.#profiles.get(profileId);
    if (old && Date.now() - old.lastSeen > 60000) {
      this.#offline(old);
      old.socket.terminate();
      old = undefined;
    }
    check(
      !this.#claims.has(profileId),
      "PROFILE_CONFLICT",
      "Another handshake already owns this browser profile.",
    );
    check(
      !old ||
        (old.clientInstanceId === value.clientInstanceId &&
          Number(value.attemptSequence) > old.attemptSequence),
      "PROFILE_CONFLICT",
      "Another healthy browser worker owns this profile identity.",
    );
    this.#claims.set(profileId, claim);
    try {
      let id = this.#identities.get(profileId);
      if (!id) {
        const candidate = randomUUID(),
          directory = path.join(this.options.work, ".nexum-browser");
        // Build from the last durable map inside the serial write, then publish it.
        // A failed write never installs a nondurable identity in the live map.
        const persist = this.#persist
          .catch(() => {})
          .then(async () => {
            check(
              this.#identities.size < 1000,
              "QUEUE_FULL",
              "The browser profile map is full.",
              "profile_registry_limit",
            );
            const next = new Map(this.#identities);
            next.set(profileId, candidate);
            const temporary = path.join(
              directory,
              `.profiles-${randomUUID()}.tmp`,
            );
            try {
              await writeFile(
                temporary,
                JSON.stringify(Object.fromEntries(next)),
                { flag: "wx", mode: 0o600 },
              );
              await rename(temporary, path.join(directory, "profiles.json"));
              this.#identities = next;
            } finally {
              await unlink(temporary).catch((cause) => {
                if ((cause as NodeJS.ErrnoException).code !== "ENOENT")
                  throw cause;
              });
            }
          });
        this.#persist = persist;
        await persist;
        id = candidate;
      }
      check(
        !this.#stopping &&
          socket.readyState === WebSocket.OPEN &&
          this.#claims.get(profileId) === claim,
        "EXTENSION_OFFLINE",
        "The browser handshake ended before acceptance.",
      );
      if (connectionMode === "remote") check(credential && this.options.remote?.current(credential), "AUTHENTICATION_FAILED", "Remote Browser authentication failed.");
      if (old) {
        this.#offline(old);
        old.socket.close(1000, "Newer connection attempt");
      }
      const generation = (this.#generations.get(id) ?? 0) + 1;
      this.#generations.set(id, generation);
      const metadata = data(value.metadata ?? {}, 16384) as RecordData;
      const info: BrowserInfo = {
        id,
        name: typeof metadata.name === "string" ? metadata.name : "Chromium",
        type: "extension",
        status: "online",
        generation,
        bootId: this.bootId,
        browserSessionId: value.browserSessionId,
        metadata: {
          agentId: this.options.agentId,
          agentProfile: this.options.profile,
          connectionMode,
          ...(credential ? { credentialId: credential.id,
            ...(credential.externalEnvironmentId === undefined ? {} : { externalEnvironmentId: credential.externalEnvironmentId }) } : {}),
          extensionVersion: this.options.extensionVersion,
          ...(typeof metadata.incognitoAllowed === "boolean" ? { incognitoAllowed: metadata.incognitoAllowed } : {}),
          versionSource: ["clientHints", "userAgent", "unknown"].includes(
            String(metadata.versionSource),
          )
            ? (metadata.versionSource as "unknown")
            : "unknown",
          ...(typeof metadata.browserVersion === "string"
            ? { browserVersion: metadata.browserVersion }
            : {}),
        },
        ...(typeof metadata.profileName === "string"
          ? { profileName: metadata.profileName }
          : {}),
        ...(typeof metadata.family === "string"
          ? { family: metadata.family }
          : {}),
      };
      const peer: BrowserPeer = {
        id,
        generation,
        browserSessionId: value.browserSessionId,
        clientInstanceId: value.clientInstanceId,
        attemptSequence: Number(value.attemptSequence),
        profileId,
        socket,
        connectionId: randomUUID(),
        connectionMode,
        ...(credential ? { credential } : {}),
        inbox: new BinaryInbox(),
        info,
        tabs: new Map(),
        capabilities: [],
        lastSeen: Date.now(),
        sequence: 0,
        snapshots: new Map(),
        tabsReady: false,
        capabilitiesReady: false,
        pending: new Map(),
        completed: new Map(),
      };
      this.#peers.set(id, peer);
      this.#profiles.set(profileId, peer);
      for (const [leaseId, lease] of this.#leases)
        if (
          lease.peer.id === id &&
          lease.peer.browserSessionId !== peer.browserSessionId
        ) {
          lease.onClosed?.();
          this.#leases.delete(leaseId);
        }
      await this.#send(peer, {
        v: 1,
        type: "ready",
        agent: { id: this.options.agentId, profile: this.options.profile },
        connectionMode,
        ...(credential ? { credentialId: credential.id,
          ...(credential.externalEnvironmentId === undefined ? {} : { externalEnvironmentId: credential.externalEnvironmentId }) } : {}),
        profile: this.options.profile,
        bootId: this.bootId,
        connectionId: peer.connectionId,
        browserId: id,
        browserSessionId: peer.browserSessionId,
        generation,
        protocolVersion: 1,
        assetRevision: this.options.assetRevision,
        limits,
      });
      this.#versionMismatches.delete(profileId);
      this.emit("online", info);
      return peer;
    } finally {
      if (this.#claims.get(profileId) === claim) this.#claims.delete(profileId);
    }
  }
  #message(peer: BrowserPeer, message: Record<string, unknown>): void {
    if (message.type === "pong" || message.type === "ping") {
      if (message.type === "ping")
        void this.#send(peer, { v: 1, type: "pong", at: Date.now() }).catch(
          () => {},
        );
      return;
    }
    if (message.type === "tabs" || message.type === "capabilities") {
      check(
        identifier(message.snapshotId) &&
          Number.isSafeInteger(message.index) &&
          Number.isSafeInteger(message.total) &&
          Number(message.total) > 0 &&
          Number(message.total) <= 128 &&
          Number(message.index) >= 0 &&
          Number(message.index) < Number(message.total) &&
          Array.isArray(message.items),
        "PROTOCOL_MISMATCH",
        "Invalid browser snapshot partition.",
      );
      let snapshot = peer.snapshots.get(message.type);
      if (!snapshot || snapshot.id !== message.snapshotId) {
        snapshot = {
          id: message.snapshotId,
          total: Number(message.total),
          parts: new Map(),
          bytes: 0,
          created: Date.now(),
        };
        peer.snapshots.set(message.type, snapshot);
      }
      check(
        snapshot.total === message.total &&
          !snapshot.parts.has(Number(message.index)) &&
          Date.now() - snapshot.created <= 30000,
        "PROTOCOL_MISMATCH",
        "Browser snapshot partitions conflict.",
      );
      snapshot.bytes += Buffer.byteLength(JSON.stringify(message.items));
      check(
        snapshot.bytes <= limits.snapshotBytes &&
          [...snapshot.parts.values()].reduce(
            (n, items) => n + items.length,
            0,
          ) +
            message.items.length <=
            limits.snapshotItems,
        "OUTPUT_TOO_LARGE",
        "The browser snapshot exceeds its negotiated budget.",
      );
      snapshot.parts.set(Number(message.index), message.items);
      if (snapshot.parts.size === snapshot.total) {
        const items = [...Array(snapshot.total).keys()].flatMap((index) =>
          snapshot!.parts.get(index)!,
        );
        if (message.type === "tabs") {
          const next = new Map<string, RecordData>();
          for (const item of items) {
            const value = data(item, 16384) as RecordData;
            check(
              identifier(value.id) && !next.has(value.id) &&
                (value.incognito === undefined || typeof value.incognito === "boolean") &&
                (value.incognito !== true || peer.info.metadata?.incognitoAllowed === true) &&
                (value.windowId === undefined || identifier(value.windowId)),
              "PROTOCOL_MISMATCH",
              "Browser tab snapshot contains an invalid identity or inaccessible private target.",
            );
            next.set(value.id, value);
          }
          peer.tabs = next;
          peer.tabsReady = true;
        } else {
          peer.capabilities = items.map(
            (item) => data(item, 16384) as RecordData,
          );
          peer.capabilitiesReady = true;
        }
        peer.snapshots.delete(message.type);
        this.emit("snapshot", peer.info, message.type);
      }
      return;
    }
    if (message.type === "binary_start") {
      const late =
        typeof message.actionId === "string" &&
        !peer.pending.has(message.actionId) &&
        peer.completed.get(message.actionId)?.operationId ===
          message.operationId;
      peer.inbox.begin(
        message,
        (binding) => {
          const known =
            peer.pending.get(binding.actionId) ??
            peer.completed.get(binding.actionId);
          return (
            !!known &&
            known.operationId === binding.operationId &&
            binding.generation === peer.generation
          );
        },
        late,
      );
      return;
    }
    if (message.type === "binary_end") {
      peer.inbox.end(message);
      return;
    }
    if (message.type === "action_result") {
      check(
        identifier(message.actionId) && identifier(message.operationId),
        "PROTOCOL_MISMATCH",
        "Browser action result has no correlation.",
      );
      const pending = peer.pending.get(message.actionId);
      if (
        !pending &&
        peer.completed.get(message.actionId)?.operationId ===
          message.operationId
      ) {
        peer.inbox.discard(message.actionId);
        return;
      }
      check(
        pending && pending.operationId === message.operationId,
        "PROTOCOL_MISMATCH",
        "Browser result belongs to an unknown action.",
      );
      if (pending.expire()) return;
      try {
        if (message.ok === true) {
          const value = unpack(
            message.value,
            message.attachments,
            message.valueStream,
            peer.inbox,
            pending,
          );
          if (!pending.expire()) pending.resolve(value);
        }
        else {
          const original = failure(
              identifier(message.code) ? message.code : "UNKNOWN_RESULT",
              typeof message.message === "string"
                ? message.message.slice(0, 1024)
                : "The browser extension reported a failed operation without a public reason. Inspect operationId, dispatched and effect before retrying; unknown effects must be observed first.",
              {
                dispatched: message.dispatched !== false || message.effect === "confirmed" || message.effect === "unknown",
                effect:
                  message.effect === "none"
                    ? "none"
                    : message.effect === "confirmed"
                      ? "confirmed"
                      : "unknown",
                retryable: message.retryable === true && message.effect === "none" && message.dispatched === false,
                ...(typeof message.reason === "string" && /^[a-z][a-z0-9_]{0,95}$/.test(message.reason)
                  ? { reason: message.reason } : {}),
                operationId: pending.operationId,
              },
            );
          // A diagnostic is not a new result and cannot change dispatch/effect
          // evidence or replace a known action failure.
          try {
            if (message.value !== undefined || message.valueStream) {
              const diagnostic = unpack(message.value, message.attachments,
                message.valueStream, peer.inbox, pending);
              if (typeof diagnostic === "string")
                Object.defineProperty(original, "cause", { value: new Error(diagnostic) });
            } else if (typeof message.message === "string") {
              Object.defineProperty(original, "cause", { value: new Error(message.message) });
            }
          } catch {
            Object.defineProperty(original, "cause", { value: new Error("Browser diagnostic transport was incomplete.") });
          }
          if (message.diagnosticUnavailable === true)
            Object.defineProperty(original, "diagnosticIncomplete", { value: true });
          if (message.diagnosticRestricted === true)
            Object.defineProperty(original, "diagnosticRestricted", { value: true });
          pending.reject(original);
        }
      } catch (cause) {
        pending.reject(cause);
        throw cause;
      } finally {
        pending.cleanup();
        peer.inbox.discard(pending.actionId);
      }
      return;
    }
    if (message.type === "lease_opened" || message.type === "lease_closed") {
      check(
        identifier(message.leaseId),
        "PROTOCOL_MISMATCH",
        "A browser lease reply has no identity.",
      );
      const lease = this.#leases.get(message.leaseId);
      if (!lease && message.type === "lease_closed") return;
      check(
        lease &&
          peer.id === lease.peer.id &&
          peer.browserSessionId === lease.peer.browserSessionId &&
          message.runId === lease.runId &&
          (message.originalGeneration ?? message.generation) ===
            lease.generation,
        "PROTOCOL_MISMATCH",
        "Browser lease evidence belongs to another run or connection.",
      );
      if (message.type === "lease_opened") {
        check(
          lease.peer === peer,
          "PROTOCOL_MISMATCH",
          "A new connection cannot open an old lease.",
        );
        lease.opened = true;
        lease.resolve();
      } else {
        if (!lease.opened)
          lease.reject(
            failure(
              identifier(message.code) ? message.code : "INVALID_TARGET",
              typeof message.message === "string"
                ? message.message.slice(0, 1024)
                : "The browser closed this lease before control was ready.",
            ),
          );
        lease.onClosed?.({
          unconfirmedControls: message.unconfirmedControls === true,
        });
        this.#leases.delete(message.leaseId);
      }
      return;
    }
    if (message.type === "event") {
      check(
        Number.isSafeInteger(message.sequence) &&
          Number(message.sequence) > peer.sequence,
        "PROTOCOL_MISMATCH",
        "Browser event sequence is stale.",
      );
      const event = data(message, limits.controlBytes);
      peer.sequence = Number(message.sequence);
      if (message.event === "interaction_receipt") {
        const lease = identifier(message.leaseId)
          ? this.#leases.get(message.leaseId)
          : undefined;
        const target = record(message.target) ? message.target : undefined;
        const pending = [...peer.pending.values()].find((item) =>
          item.dispatched && !item.interactionReported &&
          item.leaseId === message.leaseId && item.runId === message.runId &&
          item.operationId === message.operationId && item.generation === peer.generation &&
          target?.bootId === item.target.bootId &&
          target.browserId === item.target.browserId &&
          target.browserSessionId === item.target.browserSessionId &&
          target.generation === item.target.generation &&
          target.tabId === item.target.tabId &&
          target.pageVersion === item.target.pageVersion &&
          target.controlEpoch === item.target.controlEpoch,
        );
        if (!lease?.opened || lease.peer !== peer || lease.generation !== peer.generation ||
            lease.runId !== message.runId || !pending || !pending.target.tabId ||
            !/^\d{1,20}$/.test(pending.target.tabId) ||
            !Array.isArray(message.timeline) || message.timeline.length > 64 ||
            typeof message.nativeEvents !== "number" || !Number.isSafeInteger(message.nativeEvents) ||
            message.nativeEvents < 0 || message.nativeEvents > 2147483647 ||
            typeof message.outcome !== "string" ||
            !["confirmed", "failed", "unknown"].includes(message.outcome)) return;
        const timeline: BrowserInteractionDiagnostic["timeline"] = [];
        let elapsedMs = 0;
        for (const entry of message.timeline) {
          if (!record(entry) || typeof entry.stage !== "string" ||
              !interactionStages.includes(entry.stage as typeof interactionStages[number]) ||
              typeof entry.elapsedMs !== "number" || !Number.isSafeInteger(entry.elapsedMs) ||
              entry.elapsedMs < elapsedMs || entry.elapsedMs > 2147483647) return;
          elapsedMs = entry.elapsedMs;
          timeline.push({ stage: entry.stage as typeof interactionStages[number], elapsedMs });
        }
        pending.interactionReported = true;
        const diagnostic: BrowserInteractionDiagnostic = {
          browserId: peer.id, generation: peer.generation,
          leaseId: pending.leaseId, runId: pending.runId,
          operationId: pending.operationId, tabId: pending.target.tabId,
          timeline, nativeEvents: message.nativeEvents,
          outcome: message.outcome as BrowserInteractionDiagnostic["outcome"],
        };
        try {
          this.emit("interaction-diagnostic", diagnostic);
        } catch {
          // Diagnostic availability does not change the browser action's result.
        }
        return;
      }
      if (message.event === "screenshot_stage") {
        const pending = identifier(message.actionId)
          ? peer.pending.get(message.actionId)
          : undefined;
        const target = record(message.target) ? message.target : undefined;
        const lease = identifier(message.leaseId)
          ? this.#leases.get(message.leaseId)
          : undefined;
        const stageIndex = typeof message.stage === "string"
          ? screenshotStages.indexOf(message.stage)
          : -1;
        if (
          pending?.onScreenshotStage && pending.dispatched &&
          lease?.opened && lease.peer === peer &&
          pending.leaseId === message.leaseId &&
          pending.runId === message.runId && lease.runId === pending.runId &&
          pending.operationId === message.operationId &&
          pending.generation === peer.generation &&
          target?.bootId === pending.target.bootId &&
          target.browserId === pending.target.browserId &&
          target.browserSessionId === pending.target.browserSessionId &&
          target.generation === pending.target.generation &&
          target.tabId === pending.target.tabId &&
          target.controlEpoch === pending.target.controlEpoch &&
          typeof message.stage === "string" &&
          stageIndex > (pending.lastScreenshotStage ?? -1) &&
          typeof message.elapsedMs === "number" &&
          Number.isSafeInteger(message.elapsedMs) &&
          message.elapsedMs >= (pending.lastScreenshotElapsedMs ?? 0) &&
          message.elapsedMs <= 2147483647
        ) {
          pending.lastScreenshotStage = stageIndex;
          pending.lastScreenshotElapsedMs = message.elapsedMs;
          try {
            pending.onScreenshotStage({
              stage: message.stage,
              elapsedMs: message.elapsedMs,
            });
          } catch {
            // An expired or unavailable Run log is not a browser action failure.
          }
        }
        return;
      }
      if (
        message.event === "tab_closed" &&
        message.target &&
        typeof message.target === "object" &&
        identifier((message.target as { tabId?: unknown }).tabId)
      )
        peer.tabs.delete((message.target as { tabId: string }).tabId);
      if (message.event === "visual_degraded" && identifier(message.leaseId)) {
        const lease = this.#leases.get(message.leaseId);
        if (
          lease?.opened &&
          lease.peer === peer &&
          lease.generation === peer.generation &&
          lease.runId === message.runId
        ) {
          const target = record(message.target) ? message.target : undefined;
          const pending = [...peer.pending.values()].find(
            (item) =>
              item.leaseId === message.leaseId &&
              item.runId === lease.runId &&
              item.operationId === message.operationId &&
              target?.bootId === item.target.bootId &&
              target.browserId === item.target.browserId &&
              target.browserSessionId === item.target.browserSessionId &&
              target.generation === item.target.generation &&
              target.tabId === item.target.tabId,
          );
          const reasons = [
            "VISUAL_BUSY",
            "VISUAL_CANCELLED",
            "VISUAL_GROUP_UNAVAILABLE",
            "VISUAL_MOVE_SUPERSEDED",
            "VISUAL_TARGET_RELEASED",
            "VISUAL_TIMEOUT",
            "VISUAL_UNAVAILABLE",
          ];
          const diagnostic: BrowserVisualDiagnostic = {
            browserId: peer.id,
            generation: peer.generation,
            runId: lease.runId,
            operationId: pending?.operationId ?? null,
            tabId:
              pending?.target.tabId && /^\d{1,20}$/.test(pending.target.tabId)
                ? pending.target.tabId
                : null,
            reason:
              typeof message.reason === "string" &&
              reasons.includes(message.reason)
                ? message.reason
                : "VISUAL_UNAVAILABLE",
          };
          try {
            this.emit("visual-diagnostic", diagnostic);
          } catch {
            // Diagnostics never change the outcome of the actual browser action.
          }
        }
      }
      this.emit("browser-event", peer, event);
      return;
    }
    check(
      message.type === "metadata",
      "PROTOCOL_MISMATCH",
      "Unknown browser protocol message.",
    );
  }
  #offline(peer: BrowserPeer): void {
    if (this.#peers.get(peer.id) !== peer) return;
    this.#peers.delete(peer.id);
    if (this.#profiles.get(peer.profileId) === peer)
      this.#profiles.delete(peer.profileId);
    peer.tabs.clear();
    peer.capabilities = [];
    peer.snapshots.clear();
    for (const lease of this.#leases.values())
      if (lease.peer === peer && !lease.opened)
        lease.reject(
          failure(
            "EXTENSION_OFFLINE",
            "The browser disconnected before its control lease was ready.",
          ),
        );
    for (const pending of [...peer.pending.values()]) {
      pending.reject(
        failure(
          "UNKNOWN_RESULT",
          "The browser connection ended before the operation outcome was confirmed.",
          {
            dispatched: pending.dispatched,
            effect: pending.dispatched ? "unknown" : "none",
            operationId: pending.operationId,
          },
        ),
      );
      pending.cleanup();
    }
    peer.inbox.discard();
    this.emit("offline", peer.info);
  }
  list(): BrowserInfo[] {
    return [...this.#peers.values()]
      .filter((peer) => !peer.credential || this.options.remote?.current(peer.credential))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((peer) => JSON.parse(JSON.stringify(peer.info)) as BrowserInfo);
  }
  #hasVersionMismatch(id?: string): boolean {
    const now = Date.now();
    let found = false;
    for (const [profile, at] of this.#versionMismatches) {
      if (now - at > versionMismatchTTL) this.#versionMismatches.delete(profile);
      else if (!this.#profiles.has(profile) &&
          (id === undefined || this.#identities.get(profile) === id)) found = true;
    }
    return found;
  }
  requireCurrentAssets(): void {
    if (!this.#peers.size && this.#hasVersionMismatch())
      throw failure("PLUGIN_VERSION_MISMATCH", browserConnectionGuidance.PLUGIN_VERSION_MISMATCH, { reason: "plugin_version_or_build_mismatch" });
  }
  get(id: string): BrowserPeer {
    const peer = this.#peers.get(id);
    if (!peer && this.#hasVersionMismatch(id))
      throw failure("PLUGIN_VERSION_MISMATCH", browserConnectionGuidance.PLUGIN_VERSION_MISMATCH, { reason: "plugin_version_or_build_mismatch" });
    check(
      peer && !this.#stopping,
      "EXTENSION_OFFLINE",
      "The selected browser is offline. Check that the browser is running and the matching extension is enabled, then discover it again; offline alone does not prove a version mismatch.",
    );
    if (peer.credential) check(this.options.remote?.current(peer.credential), "AUTHENTICATION_FAILED", "Remote Browser authorization is no longer current.");
    return peer;
  }
  target(target: Target): BrowserPeer {
    check(
      target.bootId === this.bootId,
      "INVALID_TARGET",
      "The browser target belongs to an old Agent boot.",
    );
    const peer = this.get(target.browserId);
    check(
      peer.generation === target.generation &&
        peer.browserSessionId === target.browserSessionId,
      "INVALID_TARGET",
      "The browser target belongs to a stale connection.",
    );
    if (target.tabId)
      check(
        peer.tabs.has(target.tabId),
        "TARGET_GONE",
        "The selected browser tab is no longer available.",
      );
    return peer;
  }
  async waitSnapshot(
    peer: BrowserPeer,
    kind: "tabs" | "capabilities",
    signal: AbortSignal,
    budgetMs = 30000,
  ): Promise<void> {
    signal.throwIfAborted();
    if (kind === "tabs" ? peer.tabsReady : peer.capabilitiesReady) return;
    await new Promise<void>((resolve, reject) => {
      const done = (info: BrowserInfo, type: string) => {
        if (info.id === peer.id && type === kind) {
          cleanup();
          resolve();
        }
      };
      const offline = (info: BrowserInfo) => {
        if (info.id === peer.id) {
          cleanup();
          reject(
            failure(
              "EXTENSION_OFFLINE",
              "The browser disconnected before its complete snapshot was ready.",
            ),
          );
        }
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      const timer = setTimeout(
        () => {
          cleanup();
          reject(
            failure(
              "TIMEOUT",
              "The browser did not publish a complete discovery snapshot.",
            ),
          );
        },
        Math.max(1, Math.min(budgetMs, 30000)),
      );
      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener("snapshot", done);
        this.removeListener("offline", offline);
        signal.removeEventListener("abort", abort);
      };
      this.on("snapshot", done);
      this.on("offline", offline);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else if (this.#peers.get(peer.id) !== peer) offline(peer.info);
      else if (kind === "tabs" ? peer.tabsReady : peer.capabilitiesReady)
        done(peer.info, kind);
    });
  }
  #send(
    peer: BrowserPeer,
    value: Record<string, unknown>,
    binding = true,
  ): Promise<void> {
    if (peer.credential && !["lease_end", "cancel_action"].includes(String(value.type)))
      check(this.options.remote?.current(peer.credential), "AUTHENTICATION_FAILED", "Remote Browser authorization is no longer current.");
    check(
      peer.socket.readyState === WebSocket.OPEN &&
        (!this.#stopping ||
          value.type === "lease_end" ||
          value.type === "cancel_action"),
      "EXTENSION_OFFLINE",
      "The browser connection is closed.",
    );
    const body = control(
      binding
        ? {
            ...value,
            connectionId: peer.connectionId,
            generation: peer.generation,
          }
        : value,
    );
    check(
      value.type === "lease_end" ||
        value.type === "cancel_action" ||
        peer.socket.bufferedAmount + Buffer.byteLength(body) <=
          2 * limits.controlBytes,
      "QUEUE_FULL",
      "The browser connection write buffer is full.",
      "connection_buffer_limit",
    );
    return new Promise((resolve, reject) =>
      peer.socket.send(body, (cause) => (cause ? reject(cause) : resolve())),
    );
  }
  async #binary(
    peer: BrowserPeer,
    prepared: ReturnType<typeof pack>,
    signal: AbortSignal,
    checkSending: () => void,
  ): Promise<void> {
    for (const stream of prepared.streams) {
      checkSending();
      await this.#send(peer, { v: 1, type: "binary_start", ...stream.meta });
      for (const frame of frames(stream.meta, stream.bytes)) {
        while (peer.socket.bufferedAmount > 1024 * 1024) {
          checkSending();
          await delay(4, undefined, { signal });
        }
        checkSending();
        await new Promise<void>((resolve, reject) =>
          peer.socket.send(frame, { binary: true }, (cause) =>
            cause ? reject(cause) : resolve(),
          ),
        );
        await yieldTurn(undefined, { signal });
      }
      checkSending();
      await this.#send(peer, { v: 1, type: "binary_end", ...stream.meta });
    }
  }
  action(
    peer: BrowserPeer,
    input: {
      method: string;
      args: unknown;
      target: Target;
      runId: string;
      operationId: string;
      leaseId: string;
      budgetMs: number;
      signal: AbortSignal;
      onDispatched?: () => void;
      onScreenshotStage?: (progress: ScreenshotProgress) => void;
    },
  ): Promise<unknown> {
    input.signal.throwIfAborted();
    check(
      Number.isFinite(input.budgetMs) &&
        input.budgetMs > 0 &&
        input.budgetMs <= 2147483647,
      "INVALID_ARGUMENT",
      "The browser action deadline is invalid.",
    );
    const deadlineAt = performance.now()+input.budgetMs;
    this.target(input.target);
    check(peer.pending.size < limits.inFlight,"QUEUE_FULL","This browser has too many in-flight actions.","action_inflight_limit");
    const actionId = randomUUID(),
      binding = {actionId,operationId:input.operationId,generation:peer.generation},
      packed = pack(input.args,binding);
    input.signal.throwIfAborted();
    check(performance.now()<deadlineAt,"TIMEOUT","The browser action expired before dispatch.");
    const result = Promise.withResolvers<unknown>();
    void result.promise.catch(() => {});
    const sender = new AbortController();
    const signal = AbortSignal.any([input.signal,sender.signal]);
    let timer: ReturnType<typeof setTimeout>;
    const stop = (cause: unknown) => {
      if (peer.pending.get(actionId)!==pending) return;
      const dispatched = pending.dispatched;
      result.reject(cause);
      pending.cleanup();
      peer.inbox.discard(actionId);
      if (dispatched) {
        // Cancelling observation does not establish rollback. Stop only this
        // original byte stream/action; keep the lease's cleanup ownership.
        try {
          void this.#send(peer,{v:1,type:"cancel_action",actionId,
            operationId:input.operationId,leaseId:input.leaseId,reason:"cancelled"}).catch(()=>{});
        } catch { /* The connection may already be gone. */ }
      }
    };
    const error = (code: string,message: string) => failure(code,message,{
      dispatched:pending.dispatched,effect:pending.dispatched?"unknown":"none",operationId:input.operationId,
    });
    const expire = () => {
      if (performance.now()<deadlineAt) return false;
      stop(error("TIMEOUT","The browser action exceeded its remaining deadline."));
      return true;
    };
    const tick = () => {
      if (peer.pending.get(actionId)!==pending || expire()) return;
      timer = setTimeout(tick,Math.max(1,Math.ceil(deadlineAt-performance.now())));
    };
    const aborted = () => stop(error("UNKNOWN_RESULT","The browser action was cancelled before its effect was confirmed."));
    const pending: Pending = {
      ...binding,runId:input.runId,leaseId:input.leaseId,target:{...input.target},
      resolve:result.resolve,reject:result.reject,dispatched:false,expire,
      onScreenshotStage: input.onScreenshotStage,
      cleanup: () => {
        if (peer.pending.get(actionId)!==pending) return;
        clearTimeout(timer);
        input.signal.removeEventListener("abort",aborted);
        peer.pending.delete(actionId);
        sender.abort();
        this.#stopWakeIfIdle();
        peer.completed.set(actionId,{operationId:input.operationId,at:Date.now()});
        for (const [id,item] of peer.completed)
          if (Date.now()-item.at>300000 || peer.completed.size>1024) peer.completed.delete(id);
      },
    };
    peer.pending.set(actionId,pending);
    input.signal.addEventListener("abort",aborted,{once:true});
    if (input.signal.aborted) aborted();
    else {
      tick();
      if (peer.pending.get(actionId)===pending) this.#wakeActiveActions();
    }
    const checkSending = () => {
      signal.throwIfAborted();
      if (peer.credential && !this.options.remote?.current(peer.credential))
        throw error("UNKNOWN_RESULT", "Remote Browser authorization changed before its outcome was confirmed.");
      if (expire()) signal.throwIfAborted();
    };
    const send = (async () => {
      checkSending();
      const remaining = deadlineAt-performance.now();
      if (remaining<=0) {expire();signal.throwIfAborted();}
      const dispatched = this.#send(peer,{
        v:1,type:"action",actionId,runId:input.runId,operationId:input.operationId,
        leaseId:input.leaseId,target:input.target,method:input.method,args:packed.value,
        ...(packed.valueStream ? {argsStream:packed.valueStream} : {}),
        attachments:packed.attachments,budgetMs:remaining,
      });
      pending.dispatched=true;
      input.onDispatched?.();
      await dispatched;
      await this.#binary(peer,packed,signal,checkSending);
    })();
    void this.#track(send).catch((cause)=>stop(cause));
    return result.promise;
  }
  async openLease(
    peer: BrowserPeer,
    input: {
      id: string;
      runId: string;
      operationId: string;
      target: Target;
      signal: AbortSignal;
      onClosed: (evidence?: LeaseEvidence) => void;
    },
  ): Promise<void> {
    const ready = Promise.withResolvers<void>();
    void ready.promise.catch(() => {});
    const lease: LeaseWait = {
      peer,
      generation: peer.generation,
      runId: input.runId,
      operationId: input.operationId,
      resolve: ready.resolve,
      reject: ready.reject,
      opened: false,
      onClosed: input.onClosed,
    };
    check(
      !this.#leases.has(input.id),
      "INVALID_ARGUMENT",
      "The browser lease identity is already used.",
    );
    this.#leases.set(input.id, lease);
    let dispatched: Promise<void>;
    try {
      input.signal.throwIfAborted();
      dispatched = this.#send(peer,{
        v:1,type:"lease_open",leaseId:input.id,runId:input.runId,
        operationId:input.operationId,target:input.target,
      });
    } catch (cause) {
      this.#leases.delete(input.id);
      input.onClosed();
      throw cause;
    }
    // A native send failure can be ambiguous. Only a synchronous
    // pre-dispatch rejection proves that the remote lease never existed.
    const timer = setTimeout(() => ready.reject(
      failure("TIMEOUT","The browser did not confirm control readiness.")),30000);
    const aborted = () => ready.reject(input.signal.reason);
    input.signal.addEventListener("abort",aborted,{once:true});
    void dispatched.catch(ready.reject);
    try {
      if (input.signal.aborted) aborted();
      await ready.promise;
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort",aborted);
    }
  }

  async endLease(id: string): Promise<void> {
    const lease = this.#leases.get(id);
    if (!lease) return;
    const peer = this.#peers.get(lease.peer.id);
    if (!peer || peer.browserSessionId !== lease.peer.browserSessionId) return;
    try {
      await this.#send(peer, {
        v: 1,
        type: "lease_end",
        leaseId: id,
        runId: lease.runId,
        operationId: lease.operationId,
        originalGeneration: lease.generation,
      });
    } catch {
      // A failed send does not establish that the browser released control.
    }
  }
  dispose(): Promise<void> {
    if (this.#disposing) return this.#disposing;
    this.#stopping = true;
    this.#stop.abort(
      failure("EXTENSION_OFFLINE", "The browser service is stopping."),
    );
    if (this.#timer) clearInterval(this.#timer);
    if (this.#wakeTimer) clearInterval(this.#wakeTimer);
    this.#wakeTimer = undefined;
    const task = (async () => {
      await this.#start?.catch(() => {});
      await this.#remoteChanges.catch(() => {});
      for (const id of this.#leases.keys()) await this.endLease(id);
      for (const peer of this.#peers.values()) this.#offline(peer);
      for (const socket of this.#sockets)
        socket.close(1001, "Browser service stopped");
      const grace = setTimeout(() => {
        for (const socket of this.#sockets) socket.terminate();
      }, 5000);
      try {
        this.#remoteListener = undefined;
        const remoteClosures = await Promise.allSettled([...this.#remoteListeners].map((remote) => this.#closeRemote(remote)));
        if (this.#wss)
          await new Promise<void>((resolve) =>
            this.#wss!.close(() => resolve()),
          );
        if (this.#server)
          await new Promise<void>((resolve, reject) =>
            this.#server!.close((cause) =>
              cause &&
              (cause as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
                ? reject(cause)
                : resolve(),
            ),
          );
        await Promise.allSettled([...this.#tasks]);
        await this.#persist.catch(() => {});
        const failures = remoteClosures.filter((result) => result.status === "rejected");
        if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Remote Browser listeners did not all confirm closure.");
        this.#started = false;
        this.#closed.resolve();
      } finally {
        clearTimeout(grace);
      }
    })();
    this.#disposing = task;
    void task.catch(() => {
      if (this.#disposing === task) this.#disposing = undefined;
    });
    return task;
  }
}
