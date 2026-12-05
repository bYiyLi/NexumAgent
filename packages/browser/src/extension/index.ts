import { browserResultContract } from "./result-contracts.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Marked } from "marked";
import TurndownService from "turndown";
import type {
  ExtensionFactory,
  ExtensionHost,
  Invocation,
  ManagedResource,
  MethodDefinition,
} from "@nexum-hub/sdk";
import { browserRoutes } from "../client/routes.js";
import { formatSemanticObservation } from "../client/semantic-observation.js";
import type { SemanticPageObservation } from "../client/types.js";
import {
  normalizeBrowserValue,
  validateLocatorDescription,
  validateTarget,
} from "../client/serialize.js";
import {
  BrowserService,
  type BrowserPeer,
  type BrowserConnectionDiagnostic,
  type BrowserVisualDiagnostic,
  type BrowserInteractionDiagnostic,
} from "./service.js";
import { BrowserRuntime } from "./scope.js";
import { RemoteAccess } from "./remote-access.js";
import { InstallationBootstrapStore, type PluginInstallationBootstrap } from "./installation-bootstrap.js";
import { browserRemoteAddresses } from "./network-addresses.js";
import { collectTabContent } from "./batch.js";
import { preparePlugin, type PluginBuild } from "./assets.js";
import { materializeDownload, prepareFiles } from "./files.js";
import {
  materializeArtifact,
  materializeAssetDownloads,
  materializeAssetBundle,
} from "./artifacts.js";
import type { BrowserFileSource, FileChooserFiles } from "../client/types.js";
import {
  check,
  data,
  failure,
  identifier,
  record,
  permissionDenied,
  type Target,
} from "./protocol.js";

interface Route {
  method: string;
  needsTab: boolean;
  mutating: boolean;
}
class BrowserInstallation implements ManagedResource {
  readonly closed: Promise<void>;
  #done = Promise.withResolvers<void>();
  #stop = new AbortController();
  #flow?: Promise<void>;
  #disposal?: Promise<void>;
  #stopping = false;
  service?: BrowserService;
  runtime?: BrowserRuntime;
  build?: PluginBuild;
  routes: readonly Route[] = [];
  constructor() {
    this.closed = this.#done.promise;
    void this.closed.catch(() => {});
  }
  start(host: ExtensionHost, signal: AbortSignal): Promise<void> {
    check(
      !this.#stopping,
      "EXTENSION_OFFLINE",
      "The browser installation is stopping.",
    );
    if (this.#flow) return this.#flow;
    const combined = AbortSignal.any([signal, this.#stop.signal]);
    const task = (async () => {
      const paths = host.context.paths;
      check(
        record(paths) && typeof paths.work === "string",
        "INVALID_ARGUMENT",
        "The Agent work directory is missing.",
      );
      const profile = host.context.profile;
      check(profile === "production" || profile === "development", "PROFILE_MISMATCH",
        "Browser needs an explicit supported Agent profile.");
      check(identifier(host.context.agentId), "INVALID_ARGUMENT", "Browser needs the actual Agent identity from its Host.");
      const installation = new InstallationBootstrapStore(paths.work, host.context.agentId, profile);
      await installation.load((target) => host.authorize(target), combined);
      if (!installation.metadata()) {
        // Preserve an explicitly enabled existing remote/proxy endpoint on the
        // first private-package migration. Never turn old localhost test setup
        // into an advertised address, or write the old per-Profile registry.
        const legacy = new RemoteAccess(paths.work, host.context.agentId, profile);
        await legacy.load((target) => host.authorize(target), combined);
        const previous = legacy.configuration;
        if (!legacy.unavailable && previous.enabled && previous.publicUrl) {
          let endpoints: string[] = [];
          try {
            endpoints = (await browserRemoteAddresses({ port: previous.port,
              configuredPublicUrls: [previous.publicUrl] })).endpoints;
          } catch (cause) {
            if ((cause as { code?: string }).code !== "INVALID_ARGUMENT") throw cause;
          }
          if (endpoints.length) {
            await installation.prepare({ endpoints, portCount: previous.portCount }, (target) => host.authorize(target), combined);
            await installation.configure({ enabled: true, endpoints, port: previous.port, portCount: previous.portCount },
              (target) => host.authorize(target), combined);
          }
        }
      }
      const addresses = await browserRemoteAddresses({ port: installation.configuration.port });
      if (addresses.endpoints.length) {
        await installation.prepare({ endpoints: addresses.endpoints, portCount: installation.configuration.portCount },
          (target) => host.authorize(target), combined);
      }
      const privateBootstrap = (): PluginInstallationBootstrap | undefined => {
        const value = installation.privateBootstrap();
        if (value && !value.revoked && installation.configuration.endpointMode === "automatic" && !addresses.endpoints.length) {
          return { version: 1, kind: "agent-installation-unavailable", agent: { ...value.agent },
            revision: value.revision, code: "INSTALLATION_ADDRESS_UNAVAILABLE" };
        }
        return value;
      };
      this.build = await preparePlugin(host, combined, privateBootstrap());
      combined.throwIfAborted();
      const manifest = JSON.parse(
        await readFile(
          new URL(
            "../../browser-extension/route-manifest.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ) as unknown;
      check(
        Array.isArray(manifest) &&
          manifest.length <= 512 &&
          manifest.every(
            (value) =>
              record(value) &&
              identifier(value.method) &&
              typeof value.needsTab === "boolean" &&
              typeof value.mutating === "boolean",
          ),
        "PROTOCOL_MISMATCH",
        "The plugin method manifest is invalid.",
      );
      this.routes = manifest as unknown as Route[];
      combined.throwIfAborted();
      const remote = new RemoteAccess(paths.work, host.context.agentId, this.build.profile, installation);
      await remote.load((target) => host.authorize(target), combined);
      this.service = new BrowserService({
        ...this.build,
        agentId: host.context.agentId,
        remote,
        installation,
        remoteHosts: addresses.hosts,
        refreshInstallation: async (authorize, refreshSignal) => {
          this.build = await preparePlugin({ ...host, authorize }, refreshSignal, privateBootstrap());
        },
        work: paths.work,
        authorizeRemoteListen: (address, port) => host.authorize({ type: "connection",
          value: `${address.includes(":") ? `[${address}]` : address}:${port}`, access: "listen" }),
        authorizePort: (port) =>
          host.authorize({
            type: "connection",
            value: `127.0.0.1:${port}`,
            access: "listen",
          }),
        ...(typeof host.config.defaultBrowserId === "string"
          ? { defaultBrowserId: host.config.defaultBrowserId }
          : {}),
      });
      this.service.on("diagnostic", (entry: BrowserConnectionDiagnostic) => {
        try {
          host.log({
            level:
              entry.event === "closed" &&
              [1000, 1001].includes(entry.closeCode ?? 0)
                ? "debug"
                : "warn",
            message: "browser.connection",
            data: { ...entry },
          });
        } catch {
          // A diagnostic write cannot prevent actual channel/resource cleanup.
        }
      });
      this.service.on("visual-diagnostic", (entry: BrowserVisualDiagnostic) => {
        try {
          host.log({
            level: "warn",
            message: "browser.visual_degraded",
            data: { ...entry },
          });
        } catch {
          // A diagnostic write cannot prevent actual channel/resource cleanup.
        }
      });
      this.service.on("interaction-diagnostic", (entry: BrowserInteractionDiagnostic) => {
        try {
          host.log({
            level: entry.outcome === "confirmed" ? "info" : "warn",
            message: "browser.interaction",
            data: { ...entry },
          });
        } catch {
          // An unavailable log cannot change input delivery or resource cleanup.
        }
      });
      this.runtime = new BrowserRuntime(this.service);
      await this.service.start(combined);
      combined.throwIfAborted();
    })();
    this.#flow = task;
    void task.catch(() => {});
    return task;
  }
  dispose(): Promise<void> {
    if (this.#disposal) return this.#disposal;
    this.#stopping = true;
    this.#stop.abort(
      failure("EXTENSION_OFFLINE", "The browser extension is stopping."),
    );
    const task = (async () => {
      await this.#flow?.catch(() => {});
      await this.runtime?.dispose();
      await this.service?.dispose();
      if (this.service) await this.service.closed;
      this.#done.resolve();
    })();
    this.#disposal = task;
    void task.catch(() => {
      if (this.#disposal === task) this.#disposal = undefined;
    });
    return task;
  }
}
const methodAliases: Record<string, string> = {
  "tab.devLogs": "dev.logs",
  "tab.dialogAccept": "dialogs.accept",
  "tab.dialogDismiss": "dialogs.dismiss",
};
const markdown = new Marked({ gfm: true });
const artifactMethods = new Set([
  "content.export",
  "content.exportGsuite",
  "content.exportYouTubeTranscript",
  "tab.exportFile",
  "cua.downloadMedia",
  "dom.downloadMedia",
  "locator.downloadMedia",
]);
const diagnosticArtifacts = new Set(["network.har.stop", "diagnostics.trace.stop"]);
const diagnosticArtifactResults = new Set(["visual.recording.stop"]);
const networkArtifacts = new Set([
  "pageAssets.download",
  "pageAssets.bundle",
  ...artifactMethods,
]);
function authorizeUrl(call: Invocation, value: unknown): void {
  check(
    typeof value === "string",
    "PROTOCOL_MISMATCH",
    "The browser did not return an exact source URL.",
  );
  const url = new URL(value);
  check(
    ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password,
    "INVALID_ARGUMENT",
    "Remote browser files require an HTTP(S) source without embedded credentials.",
  );
  call.authorize({ type: "url", value: url.href, access: "read" });
}
const fileInputs = new Set(["tab.setFiles", "fileChoosers.setFiles"]);
const localRoutes = new Set([
  "remote.status",
  "remote.configure",
  "remote.credentials.register",
  "remote.credentials.list",
  "remote.credentials.revoke",
  "remote.installation.reset",
  "browsers.list",
  "browsers.get",
  "browsers.getDefault",
  "browsers.getForUrl",
  "tabs.list",
  "user.openTabs",
  "user.claimTab",
]);
function selected(
  service: BrowserService,
  id: unknown,
  call: Invocation,
): BrowserPeer {
  check(
    identifier(id),
    "INVALID_TARGET",
    "Select a currently connected browser identity.",
  );
  call.authorize({ type: "connection", value: id, access: "read" });
  return service.get(id);
}
function targetOf(input: Record<string, unknown>): Target {
  const value =
    input.target ?? (record(input.locator) ? input.locator.target : undefined);
  validateTarget(value);
  return value as Target;
}
function safeInfo(value: unknown): unknown {
  return value === null ? undefined : value;
}
function noteResult(
  service: BrowserService,
  target: Target,
  value: unknown,
  method: string,
): void {
  let peer: BrowserPeer;
  try {
    peer = service.target({ ...target, tabId: undefined });
  } catch (cause) {
    if ((cause as { code?: string }).code === "EXTENSION_OFFLINE") return;
    throw cause;
  }
  if (method === "tab.close" && target.tabId) {
    peer.tabs.delete(target.tabId);
    return;
  }
  if (
    !["tabs.get", "tabs.new", "tabs.selected", "user.claimTab"].includes(method)
  )
    return;
  if (
    record(value) &&
    record(value.target) &&
    identifier(value.id) &&
    value.target.browserId === peer.id &&
    value.target.bootId === service.bootId &&
    value.target.generation === peer.generation &&
    value.target.browserSessionId === peer.browserSessionId
  ) {
    peer.tabs.set(
      value.id,
      data(
        {
          id: value.id,
          title: value.title ?? "",
          url: value.url ?? "",
          pageVersion: value.target.pageVersion ?? 1,
          active: false,
        },
        16384,
      ) as never,
    );
  }
}
async function local(
  pathName: string,
  input: Record<string, unknown>,
  call: Invocation,
  service: BrowserService,
  runtime: BrowserRuntime,
): Promise<unknown> {
  if (pathName.startsWith("remote.")) {
    const write = !["remote.status", "remote.credentials.list"].includes(pathName);
    call.authorize({ type: "connection", value: "browser.remote", access: write ? "write" : "read" });
    const access = service.options.remote;
    check(access, "REMOTE_CONFIGURATION_UNAVAILABLE", "Remote Browser management is unavailable.");
    const installation = service.options.installation;
    const authorizeRemote: Invocation["authorize"] = (target) => {
      const parent = installation && path.dirname(installation.filename);
      const material = installation && target.type === "path" &&
        (target.value === installation.filename || target.value === parent || target.value === path.join(parent!, "extension") ||
          path.dirname(target.value) === parent && /^\.installation-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(path.basename(target.value)));
      if (material && (target.access === "read" || target.access === "write")) {
        // This is the Browser method's own private material, never a grant to
        // the caller's filesystem. Native checks the exact origin, method,
        // Run authority and material path before accepting this scoped target.
        call.authorize({ ...target, access: `${target.access}-browser-installation` });
      } else call.authorize(target);
    };
    call.authorize({ type: "path", value: access.filename, access: "read" });
    if (installation && pathName !== "remote.credentials.register")
      authorizeRemote({ type: "path", value: installation.filename, access: "read" });
    if (pathName === "remote.status") return service.remoteStatus();
    if (pathName === "remote.credentials.list") return service.listRemoteCredentials();
    if (pathName === "remote.configure") return service.configureRemote(input, authorizeRemote, call.signal);
    if (pathName === "remote.credentials.register") return service.registerRemoteCredential(input, authorizeRemote, call.signal);
    if (pathName === "remote.credentials.revoke") return service.revokeRemoteCredential(input.id, authorizeRemote, call.signal);
    if (pathName === "remote.installation.reset") return service.resetRemoteInstallation(authorizeRemote, call.signal);
  }
  if (pathName === "browsers.list") {
    service.requireCurrentAssets();
    const allowed = [];
    for (const info of service.list()) {
      try {
        call.authorize({ type: "connection", value: info.id, access: "read" });
        allowed.push(info);
      } catch (cause) {
        if (!permissionDenied(cause)) throw cause;
      }
    }
    return allowed;
  }
  if (pathName === "browsers.get")
    return selected(service, input.id, call).info;
  if (pathName === "browsers.getDefault" || pathName === "browsers.getForUrl") {
    const peers = (await local(
      "browsers.list",
      {},
      call,
      service,
      runtime,
    )) as { id: string }[];
    check(
      peers.length,
      "EXTENSION_OFFLINE",
      "No approved browser extension is currently online.",
    );
    let chosen =
      peers.find((peer) => peer.id === service.options.defaultBrowserId)?.id ??
      peers[0]!.id;
    if (pathName === "browsers.getForUrl") {
      check(
        typeof input.url === "string",
        "INVALID_ARGUMENT",
        "A URL is required.",
      );
      const url = new URL(input.url);
      check(
        ["http:", "https:"].includes(url.protocol),
        "INVALID_ARGUMENT",
        "Browser URL selection supports HTTP(S).",
      );
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      const candidates = peers.map((info) => service.get(info.id));
      const exact = candidates.find((peer) =>
          [...peer.tabs.values()].some((tab) => tab.url === url.href),
        ),
        origin = candidates.find((peer) =>
          [...peer.tabs.values()].some((tab) => {
            try {
              return new URL(String(tab.url)).origin === url.origin;
            } catch {
              return false;
            }
          }),
        );
      chosen = (exact ?? origin)?.id ?? chosen;
    }
    return service.get(chosen).info;
  }
  const target = targetOf(input),
    peer = selected(service, target.browserId, call);
  service.target({ ...target, tabId: undefined });
  if (pathName === "tabs.list" || pathName === "user.openTabs") {
    await service.waitSnapshot(
      peer,
      "tabs",
      call.signal,
      call.deadline - Date.now(),
    );
    return [...peer.tabs.values()].map((tab) => ({
      id: tab.id,
      providerTabId: tab.id,
      ...(typeof tab.windowId === "string" ? { windowId: tab.windowId } : {}),
      ...(typeof tab.incognito === "boolean" ? { incognito: tab.incognito } : {}),
      ...(typeof tab.title === "string" ? { title: tab.title } : {}),
      ...(typeof tab.url === "string" ? { url: tab.url } : {}),
    }));
  }
  if (pathName === "user.claimTab") {
    const tab =
      typeof input.tab === "string"
        ? input.tab
        : record(input.tab)
          ? input.tab.id
          : undefined;
    check(
      identifier(tab),
      "INVALID_TARGET",
      "Choose a currently observed tab.",
    );
    await service.waitSnapshot(
      peer,
      "tabs",
      call.signal,
      call.deadline - Date.now(),
    );
    const selectedTarget = { ...target, tabId: tab };
    const value = await runtime.action(
      "tabs.get",
      { target: selectedTarget, id: tab },
      selectedTarget,
      call,
      false,
    );
    noteResult(service, selectedTarget, value, "tabs.get");
    return value;
  }
  throw failure(
    "CAPABILITY_NOT_ALLOWED",
    "This package build has not implemented this local browser route.",
  );
}

const createExtension: ExtensionFactory = async (host) => {
  check(
    Object.keys(host.config).every((key) => key === "defaultBrowserId") &&
      (host.config.defaultBrowserId === undefined ||
        identifier(host.config.defaultBrowserId)),
    "INVALID_ARGUMENT",
    "The browser extension config contains unsupported fields.",
  );
  const installation = new BrowserInstallation(),
    ref = await host.resources.register({
      kind: "browser-service",
      value: installation,
    });
  const abort = () => {
    void installation.dispose().catch(() => {});
  };
  ref.signal.addEventListener("abort", abort, { once: true });
  try {
    ref.signal.throwIfAborted();
    await installation.start(host, ref.signal);
    ref.signal.throwIfAborted();
    const service = installation.service!,
      runtime = installation.runtime!,
      remote = new Map(
        installation.routes.map((route) => [route.method, route]),
      );
    const methods: Record<string, MethodDefinition> = {};
    for (const route of browserRoutes) {
      const implemented = remote.get(
        route.path === "tab.writeObservation"
          ? "tab.semanticSnapshot"
          : route.path === "ax.write"
          ? "ax.get"
          : route.path === "tabs.content" &&
              remote.has("tabs.createTemporary") &&
              remote.has("tabs.closeTemporary")
            ? "tabs.createTemporary"
            : route.path === "tab.saveDownload"
              ? "downloads.path"
              : route.path === "tab.requestUserTakeover" &&
                  remote.has("tab.resumeUserControl")
                ? "tab.markHandoff"
                : (methodAliases[route.path] ?? route.path),
      );
      if (!implemented && !localRoutes.has(route.path)) continue;
      const pathName = route.path;
      methods[pathName] = {
        ...browserResultContract(pathName),
        callStyle: "input-object",
        path: pathName.split("."),
        permissions:
          [
                "connection",
                ...(pathName.startsWith("remote.") || pathName === "downloads.path" ||
                pathName === "tab.saveDownload" ||
                fileInputs.has(pathName) ||
                networkArtifacts.has(pathName) || diagnosticArtifacts.has(pathName) || diagnosticArtifactResults.has(pathName)
                  ? ["path"]
                  : []),
                ...(networkArtifacts.has(pathName) ||
                pathName === "tabs.content"
                  ? ["url"]
                  : []),
              ],
        schemaDialect: "draft7",
        inputSchema: route.inputSchema,
        normalize(args: readonly unknown[]) {
          check(
            args.length === 1 && record(args[0]),
            "INVALID_ARGUMENT",
            "Browser data methods accept one explicit named input object.",
          );
          return normalizeBrowserValue(args[0]);
        },
        async handle(input: Record<string, unknown>, call: Invocation) {
          call.signal.throwIfAborted();
          if (localRoutes.has(pathName))
            return local(pathName, input, call, service, runtime);
          const waiter =
            pathName === "waiters.get" || pathName === "waiters.cancel"
              ? runtime.waiter(input.id, call)
              : undefined;
          const target = waiter?.target ?? targetOf(input);
          if (input.locator) validateLocatorDescription(input.locator);
          if (pathName === "user.getTabContext") {
            const id =
              typeof input.tab === "string"
                ? input.tab
                : record(input.tab)
                  ? input.tab.id
                  : undefined;
            check(
              id === undefined || identifier(id),
              "INVALID_TARGET",
              "Choose an actual browser tab.",
            );
            const lookupTarget =
              id === undefined ? target : { ...target, tabId: id };
            const observed = await runtime.action(
              id === undefined ? "tabs.selected" : "tabs.get",
              { target: lookupTarget, ...(id === undefined ? {} : { id }) },
              lookupTarget,
              call,
              false,
            );
            check(
              record(observed) && record(observed.target),
              "INVALID_TARGET",
              "The browser has no current selected tab.",
            );
            const effective = validateTarget(observed.target, true);
            check(
              effective.browserId === target.browserId &&
                effective.bootId === target.bootId &&
                effective.browserSessionId === target.browserSessionId &&
                effective.generation === target.generation &&
                (id === undefined || effective.tabId === id),
              "PROTOCOL_MISMATCH",
              "The observed context target does not belong to this browser request.",
            );
            noteResult(service, effective, observed, "tabs.get");
            // Reserve the exact tab under the actual run before reading any document data.
            return runtime.action(
              pathName,
              { target: effective, tab: effective.tabId },
              effective,
              call,
              false,
            );
          }
          if (pathName === "tabs.content")
            return collectTabContent(
              input,
              target,
              call,
              runtime,
              (target, value, method) =>
                noteResult(service, target, value, method),
            );
          const paths = host.context.paths;
          check(
            record(paths) && typeof paths.work === "string",
            "INVALID_ARGUMENT",
            "The Agent work directory is missing.",
          );
          if (pathName === "tab.requestUserTakeover") {
            await runtime.action(
              "tab.markHandoff",
              { target },
              target,
              call,
              true,
            );
            const reply = await call.requestInput({
              message:
                input.reason === "authentication"
                  ? "请在浏览器中完成认证，然后明确确认是否继续。"
                  : input.reason === "captcha"
                    ? "请在浏览器中完成验证，然后明确确认是否继续。"
                    : "浏览器目标已交还给你；完成操作后，请明确确认是否继续。",
              inputSchema: {
                type: "object",
                properties: { confirmed: { type: "boolean" } },
                required: ["confirmed"],
                additionalProperties: false,
              },
              timeoutMs: Math.max(1, Math.floor(call.deadline - Date.now())),
            });
            check(
              record(reply.input) && reply.input.confirmed === true,
              "USER_TAKEOVER",
              "The user did not confirm renewed browser control.",
            );
            await runtime.resume(target, call);
            return undefined;
          }
          let prepared = waiter
            ? {
                ...input,
                target,
                ...(pathName === "waiters.get"
                  ? { timeoutMs: Math.max(1, waiter.expiresAt - Date.now()) }
                  : {}),
              }
            : input;
          if (fileInputs.has(pathName)) {
            service.target(target);
            call.authorize({
              type: "connection",
              value: target.browserId,
              access: "control",
            });
            prepared = {
              ...prepared,
              files: await prepareFiles(
                input.files as FileChooserFiles | BrowserFileSource[],
                call,
                paths.work,
              ),
            };
          }
          if (pathName === "tab.saveDownload")
            prepared = { target, downloadId: input.id };
          if (
            pathName === "tab.dialogAccept" ||
            pathName === "tab.dialogDismiss"
          ) {
            const dialog = await runtime.action(
              "tab.getJsDialog",
              { target },
              target,
              call,
              false,
            );
            check(
              record(dialog) &&
                typeof dialog.dialogId === "string" &&
                Number.isSafeInteger(dialog.pageVersion),
              "STALE_REF",
              "There is no current native dialog to control.",
            );
            prepared = {
              target,
              dialogId: dialog.dialogId,
              pageVersion: dialog.pageVersion,
              ...(input.text === undefined ? {} : { text: input.text }),
            };
          }
          if (
            (pathName === "dev.logs" || pathName === "tab.devLogs") &&
            record(input.options) &&
            Array.isArray(input.options.levels)
          )
            prepared = {
              ...prepared,
              options: {
                ...input.options,
                levels: input.options.levels.map((level) =>
                  level === "warning" ? "warn" : level,
                ),
              },
            };

          if (
            pathName === "ax.paste" &&
            record(input.options) &&
            input.options.format === "md"
          ) {
            check(
              typeof input.text === "string",
              "INVALID_ARGUMENT",
              "Markdown paste requires text.",
            );
            const html = markdown.parse(input.text, { async: false });
            check(
              typeof html === "string" &&
                Buffer.byteLength(html) <= 128 * 1024 * 1024,
              "OUTPUT_TOO_LARGE",
              "Rendered Markdown exceeds the local byte budget.",
            );
            call.signal.throwIfAborted();
            check(
              Date.now() < call.deadline,
              "TIMEOUT",
              "Markdown rendering exceeded the method deadline.",
            );
            prepared = { ...prepared, html };
          }
          if (pathName === "pageAssets.download") {
            check(
              Array.isArray(input.urls),
              "INVALID_ARGUMENT",
              "Asset downloads require source URLs.",
            );
            for (const url of input.urls) authorizeUrl(call, url);
          }
          if (pathName === "pageAssets.bundle") {
            const plan = await runtime.action(
              "pageAssets.plan",
              input,
              target,
              call,
              false,
            );
            check(
              record(plan) &&
                record(input.options) &&
                plan.inventoryId === input.options.inventoryId &&
                Array.isArray(plan.assets) &&
                plan.assets.length <= 10000,
              "STALE_REF",
              "The asset plan does not match the original inventory.",
            );
            check(
              record(plan.target) &&
                [
                  "bootId",
                  "browserId",
                  "browserSessionId",
                  "generation",
                  "tabId",
                  "controlEpoch",
                ].every(
                  (key) =>
                    (plan.target as Record<string, unknown>)[key] ===
                    (target as unknown as Record<string, unknown>)[key],
                ),
              "STALE_REF",
              "The asset plan belongs to another target identity.",
            );
            authorizeUrl(call, plan.pageUrl);
            for (const asset of plan.assets) {
              check(
                record(asset) && typeof asset.url === "string",
                "PROTOCOL_MISMATCH",
                "The browser asset plan is invalid.",
              );
              const uri = new URL(asset.url);
              if (uri.protocol === "blob:" || uri.protocol === "data:") {
                check(
                  asset.embedded === true &&
                    (uri.protocol !== "blob:" ||
                      uri.origin === new URL(String(plan.pageUrl)).origin),
                  "PROTOCOL_MISMATCH",
                  "An embedded asset is not owned by this document inventory.",
                );
                call.authorize({
                  type: "url",
                  value: asset.url,
                  access: "read",
                });
              } else authorizeUrl(call, asset.url);
            }
            prepared = {
              ...prepared,
              options: {
                ...input.options,
                assetIds: plan.assets.map(
                  (asset) => (asset as Record<string, unknown>).id,
                ),
              },
            };
          }
          if (artifactMethods.has(pathName)) {
            const page = await runtime.action(
              "tab.url",
              { target },
              target,
              call,
              false,
            );
            authorizeUrl(call, page);
            if (remote.has("content.plan")) {
              const plan = await runtime.action(
                "content.plan",
                { target, method: pathName, ...input },
                target,
                call,
                false,
              );
              check(
                record(plan) &&
                  Array.isArray(plan.urls) &&
                  plan.urls.length <= 128,
                "PROTOCOL_MISMATCH",
                "The browser content plan is invalid.",
              );
              for (const url of plan.urls) authorizeUrl(call, url);
              prepared = { ...prepared, planId: plan.id };
            }
          }

          const remoteMethod =
            pathName === "tab.writeObservation"
              ? "tab.semanticSnapshot"
              : pathName === "ax.write"
              ? "ax.get"
              : pathName === "tab.saveDownload"
                ? "downloads.path"
                : (methodAliases[pathName] ?? pathName);
          const value = await runtime.action(
            remoteMethod,
            prepared,
            target,
            call,
            implemented!.mutating,
          );
          noteResult(service, target, value, pathName);
          if (diagnosticArtifacts.has(pathName)) return materializeArtifact(value, call, paths.work);
          if (diagnosticArtifactResults.has(pathName)) {
            check(record(value) && record(value.artifact), "PROTOCOL_MISMATCH", "The native diagnostic result is missing its actual artifact.");
            return { ...value, artifact: await materializeArtifact(value.artifact, call, paths.work) };
          }
          if (
            (pathName === "dev.logs" || pathName === "tab.devLogs") &&
            record(input.options) &&
            typeof input.options.since === "number"
          ) {
            check(
              Array.isArray(value),
              "PROTOCOL_MISMATCH",
              "Native logs must be a bounded list.",
            );
            const since = input.options.since;
            return value.filter(
              (item) =>
                record(item) &&
                typeof item.timestamp === "string" &&
                Date.parse(item.timestamp) >= since,
            );
          }

          if (artifactMethods.has(pathName)) {
            if (
              pathName === "tab.exportFile" &&
              record(input.options) &&
              input.options.format === "markdown" &&
              record(value) &&
              value.mimeType === "text/html"
            ) {
              check(
                typeof value.text === "string",
                "PROTOCOL_MISMATCH",
                "Markdown conversion requires the actual serialized document HTML.",
              );
              const converter = new TurndownService({
                headingStyle: "atx",
                codeBlockStyle: "fenced",
              });
              converter.remove(["script", "style", "noscript"]);
              const converted = converter.turndown(value.text);
              call.signal.throwIfAborted();
              check(
                Date.now() < call.deadline,
                "TIMEOUT",
                "Markdown conversion exceeded the method deadline.",
              );
              return materializeArtifact(
                {
                  text: converted,
                  name:
                    typeof value.name === "string"
                      ? value.name.replace(/\.html?$/i, "") + ".md"
                      : "page.md",
                  mimeType: "text/markdown",
                  ...(typeof value.sourceUrl === "string"
                    ? { sourceUrl: value.sourceUrl }
                    : {}),
                },
                call,
                paths.work,
              );
            }
            return materializeArtifact(value, call, paths.work);
          }
          if (pathName === "pageAssets.download")
            return materializeAssetDownloads(value, call, paths.work);
          if (pathName === "pageAssets.bundle")
            return materializeAssetBundle(value, call, paths.work);
          if (
            pathName === "downloads.path" ||
            pathName === "tab.saveDownload"
          ) {
            if (value === null && pathName === "downloads.path") return null;
            check(
              record(value) &&
                typeof value.path === "string" &&
                (value.expectedSize === undefined ||
                  (Number.isSafeInteger(value.expectedSize) &&
                    (value.expectedSize as number) >= 0)),
              "PROTOCOL_MISMATCH",
              "A completed download did not return its actual browser-local file and size.",
            );
            const artifact = await materializeDownload(
              {
                path: value.path as string,
                ...(value.expectedSize === undefined
                  ? {}
                  : { expectedSize: value.expectedSize as number }),
                ...(typeof input.path === "string"
                  ? { destination: input.path }
                  : {}),
              },
              call,
              paths.work,
              typeof value.ownedDownloadMarker === "string" ? value.ownedDownloadMarker : undefined,
            );
            return pathName === "downloads.path" ? artifact.path : artifact;
          }
          if (pathName === "tab.writeObservation" || pathName === "tab.semanticSnapshot") {
            check(record(value) && record(value.target) && Array.isArray(value.nodes) &&
              Array.isArray(value.warnings) && typeof value.title === "string" && typeof value.url === "string" &&
              (input.screenshot === true ? value.screenshot instanceof Uint8Array : value.screenshot === undefined),
              "PROTOCOL_MISMATCH", "The semantic observation is missing its actual page data or requested screenshot.");
            check(input.annotate !== true || Array.isArray(value.annotations), "PROTOCOL_MISMATCH", "The annotated observation is missing its Ref legend.");
            if (pathName === "tab.semanticSnapshot") return value;
            const state = formatSemanticObservation(value as unknown as SemanticPageObservation);
            if (value.screenshot instanceof Uint8Array)
              return call.output.result({content:[call.output.text(state),call.output.image({data:value.screenshot,mimeType:"image/jpeg"})]});
            return call.output.text(state);
          }
          if (pathName === "ax.write") {
            const mode = input.mode ?? "state";
            if (mode === "state") {
              check(
                typeof value === "string",
                "PROTOCOL_MISMATCH",
                "The accessibility state is not text.",
              );
              return call.output.text(value);
            }
            if (mode === "screenshot") {
              check(
                value instanceof Uint8Array,
                "PROTOCOL_MISMATCH",
                "The accessibility screenshot is not bytes.",
              );
              return call.output.image({ data: value, mimeType: "image/jpeg" });
            }
            check(
              record(value) &&
                typeof value.state === "string" &&
                value.screenshot instanceof Uint8Array,
              "PROTOCOL_MISMATCH",
              "The accessibility result is missing its real state or screenshot.",
            );
            return call.output.result({
              content: [
                call.output.text(value.state),
                call.output.image({
                  data: value.screenshot,
                  mimeType: "image/jpeg",
                }),
              ],
            });
          }
          return [
            "tabs.selected",
            "tab.getJsDialog",
            "tab.title",
            "tab.url",
          ].includes(pathName)
            ? safeInfo(value)
            : value;
        },
      };
    }
    ref.report({
      state: "listening",
      profile: installation.build!.profile,
      port: service.address!.port,
      pluginDirectory: installation.build!.directory,
      extensionId: installation.build!.extensionId,
      extensionVersion: installation.build!.extensionVersion,
      assetRevision: installation.build!.assetRevision,
      methodCount: Object.keys(methods).length,
    });
    return { methods, dispose: () => installation.dispose() };
  } catch (cause) {
    await installation.dispose();
    throw cause;
  }
};
export default createExtension;
