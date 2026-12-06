import { createVisualController } from "./visual.js";
import { createBrowserRouter } from "./router.js";
import { createExtensionConnection } from "./connection.js";
import { BrowserActionError, requireValue } from "./errors.js";
import { connectionSettingsKey, connectionScopeKey, staticPointerKey, storedConnectionSettings,
  publicConnectionSettings, proposedConnectionSettings, cleanStaticPointers, generateBrowserToken,
  remoteAddresses, remoteEndpoints, tokenRegistration } from "./connection-settings.js";
import { bootstrapConnectionSettings } from "./bootstrap.js";

const archiveKey = "nexumConnectionArchives";
const sessionKeys = [connectionScopeKey, staticPointerKey, archiveKey, "nexumBrowserSessionId", "nexumOwnedControls", "nexumClosedLeases", "nexumVisualMarkers"];
const requireClear = value => requireValue(Array.isArray(value ?? []) && !(value ?? []).length,
  "CDP_DISCONNECTED", "The previous Browser controls have not confirmed cleanup.");
const safeCodes = new Set(["INVALID_ARGUMENT", "PROFILE_CONFLICT", "CDP_DISCONNECTED", "QUEUE_FULL", "AUTHENTICATION_FAILED",
  "EXTENSION_OFFLINE", "PROFILE_MISMATCH", "PLUGIN_VERSION_MISMATCH", "PROTOCOL_MISMATCH", "CONFIGURATION_FAILED", "CREDENTIAL_REVOKED", "INSTALLATION_ADDRESS_UNAVAILABLE"]);
const safeError = cause => ({ code: safeCodes.has(cause?.code) ? cause.code : "CONFIGURATION_FAILED",
  message: "The Browser connection settings could not be applied. Check the connection and try again after cleanup is confirmed." });

/** Owns one configured connection; storage and sockets begin only in start(). */
export function createConnectionController({ chrome, profile, extensionVersion, assetRevision,
  crypto: cryptoApi = globalThis.crypto, createVisual = createVisualController,
  createRouter = createBrowserRouter, createConnection = createExtensionConnection,
  loadBootstrap = async () => undefined }) {
  let settings, scope, unit, starting, tail = Promise.resolve(), stopped = false, blocked, trustedStorage = false,
    epoch = 0, scopeWrites = Promise.resolve();
  let identity, bootstrapFailure, installationUnavailable, bootstrapValidated = false;
  const serialize = task => {
    const next = tail.catch(() => {}).then(task);
    tail = next;
    return next;
  };
  const readSession = async () => {
    const saved = await chrome.storage.session.get(sessionKeys);
    for (const key of [staticPointerKey, archiveKey, "nexumOwnedControls", "nexumClosedLeases", "nexumVisualMarkers"])
      requireValue(saved[key] === undefined || Array.isArray(saved[key]), "PROFILE_CONFLICT", "The saved connection recovery state is invalid.");
    const previous = saved[connectionScopeKey];
    requireValue(previous === undefined || (previous && typeof previous === "object" && !Array.isArray(previous) &&
      typeof previous.revision === "string" && previous.revision.length > 0 && previous.revision.length <= 128 &&
      (previous.agentId === undefined || (typeof previous.agentId === "string" && previous.agentId.length > 0 &&
        previous.agentId.length <= 256 && !/[\u0000-\u001f\u007f]/.test(previous.agentId)))),
    "PROFILE_CONFLICT", "The saved Agent connection scope is invalid.");
    return saved;
  };
  const publicState = () => ({ settings: { ...publicConnectionSettings(settings ?? { mode: "local" }),
    ...(installationUnavailable ? { mode: "remote", automaticCredential: true, pinnedAgent: { ...installationUnavailable.agent } } : {}) },
    connection: blocked ? { phase: "blocked", connected: false, connectionMode: installationUnavailable ? "remote" : settings?.mode ?? "local", lastFailure: blocked.code }
      : unit?.connection.state() ?? { phase: "offline", connected: false, connectionMode: settings?.mode ?? "local" } });
  const ensureProfile = async () => {
    const saved = await chrome.storage.local.get([connectionSettingsKey, "nexumBrowserProfileId"]);
    identity = saved.nexumBrowserProfileId;
    if (identity === undefined) {
      identity = cryptoApi.randomUUID();
      await chrome.storage.local.set({ nexumBrowserProfileId: identity });
    }
    requireValue(typeof identity === "string" && identity.length > 0 && identity.length <= 256,
      "PROFILE_CONFLICT", "The stored Browser Profile identity is invalid.");
    return saved;
  };
  const factories = () => {
    let connection;
    const visual = createVisual(chrome, {
      emit: event => connection?.publish(event),
      persist: markers => chrome.storage.session.set({ nexumVisualMarkers: markers }),
    });
    const router = createRouter(chrome, { visual, emit: event => connection?.publish(event),
      persistOwned: records => chrome.storage.session.set({ nexumOwnedControls: records }) });
    return { visual, router, setConnection: value => { connection = value; } };
  };
  const recoverNativeOnly = async session => {
    if (!(session.nexumOwnedControls?.length)) return;
    const recovering = factories();
    recovering.router.start();
    const recovered = await recovering.router.recoverOwnedControls(session.nexumOwnedControls);
    await recovering.router.dispose();
    requireClear((await readSession()).nexumOwnedControls);
    await chrome.storage.session.set({ nexumClosedLeases: [...(session.nexumClosedLeases ?? []),
      ...recovered.map(({ lease, receipt }) => ({ ...lease, ...receipt }))] });
  };
  const isolateRecoveredVisual = async session => {
    const markers = session.nexumVisualMarkers ?? [], positions = session[staticPointerKey] ?? [];
    if (!markers.length && !positions.length) return [];
    const visual = createVisual(chrome, { persist: values => chrome.storage.session.set({ nexumVisualMarkers: values }) });
    visual.restoreStaticPointers?.(cleanStaticPointers([...markers, ...positions]));
    if (markers.length) {
      requireValue(typeof session.nexumBrowserSessionId === "string" && session.nexumBrowserSessionId.length > 0,
        "PROFILE_CONFLICT", "The previous visual state has no Browser Session identity.");
      await visual.start?.({ browserSessionId: session.nexumBrowserSessionId, markers });
    }
    await visual.dispose();
    requireValue(typeof visual.isolatePointers === "function", "CDP_DISCONNECTED", "The previous visual scope could not be isolated.");
    return visual.isolatePointers();
  };
  const archiveAndReset = async (next, currentSession, pointers) => {
    requireClear(currentSession.nexumOwnedControls);
    const archives = currentSession[archiveKey] ?? [];
    requireValue(Array.isArray(archives), "PROFILE_CONFLICT", "The saved connection recovery archive is invalid.");
    const receipts = currentSession.nexumClosedLeases ?? [], markers = currentSession.nexumVisualMarkers ?? [];
    const archived = receipts.length || markers.length ? [...archives, {
      scope: currentSession[connectionScopeKey] ?? { revision: "legacy-unattributed" },
      receipts, markers,
    }] : archives;
    requireValue(new TextEncoder().encode(JSON.stringify(archived)).byteLength <= 4 * 1024 * 1024,
      "QUEUE_FULL", "The isolated connection recovery archive is full; old unknown evidence was preserved.", "recovery_archive_limit");
    const browserSessionId = cryptoApi.randomUUID();
    const nextScope = { revision: next.revision, mode: next.mode,
      ...(next.pinnedAgent ? { agentId: next.pinnedAgent.id } : {}),
      ...(next.mode === "remote" ? { endpoint: next.remoteUrl, endpoints: next.remoteUrls, portCount: next.portCount ?? 10 } : {}) };
    await chrome.storage.session.set({ [archiveKey]: archived, [connectionScopeKey]: nextScope,
      [staticPointerKey]: cleanStaticPointers(pointers ?? currentSession[staticPointerKey] ?? markers),
      nexumBrowserSessionId: browserSessionId, nexumClosedLeases: [], nexumVisualMarkers: [] });
    scope = nextScope;
  };
  const connect = async () => {
    requireValue(!stopped, "EXTENSION_OFFLINE", "The Browser settings controller is stopped.");
    if (settings.bootstrap?.revoked) { blocked = { code: "CREDENTIAL_REVOKED" }; return; }
    if (settings.mode === "remote" && (!settings.remoteUrl || !settings.token)) return;
    const actual = factories();
    const ownRevision = settings.revision;
    const ownEpoch = epoch;
    const session = await readSession();
    actual.visual.restoreStaticPointers?.(session[staticPointerKey] ?? []);
    const connection = createConnection({ chrome, router: actual.router, profile, extensionVersion, assetRevision,
      connectionMode: settings.mode,
      ...(settings.mode === "remote" ? { remoteUrl: settings.remoteUrl, remoteUrls: settings.remoteUrls,
        lastEndpoint: settings.lastEndpoint, portCount: settings.portCount ?? 10,
        authentication: { token: settings.token }, pinnedAgent: settings.pinnedAgent } : {}),
      async onRemoteAgent(message, isCurrent = () => true) {
        requireValue(!stopped && epoch === ownEpoch && settings.revision === ownRevision &&
          unit?.connection === connection && isCurrent(), "EXTENSION_OFFLINE", "The connection settings changed during discovery.");
        requireValue(!settings.pinnedAgent || (settings.pinnedAgent.id === message.agent.id && settings.pinnedAgent.profile === message.agent.profile),
          "PROFILE_CONFLICT", "The discovered endpoint belongs to another Agent installation.");
        // A prior socket may have started persisting its Agent pin before it
        // disconnected. Observe that write before authorizing this greeting.
        await scopeWrites.catch(() => {});
        const saved = await chrome.storage.session.get([connectionScopeKey]);
        requireValue(!stopped && epoch === ownEpoch && settings.revision === ownRevision &&
          unit?.connection === connection && isCurrent(), "EXTENSION_OFFLINE", "The connection settings changed during discovery.");
        requireValue(saved[connectionScopeKey]?.revision === ownRevision &&
          (!saved[connectionScopeKey].agentId || saved[connectionScopeKey].agentId === message.agent.id),
          "PROFILE_CONFLICT", "The discovered endpoint belongs to another Agent.");
      },
      async onReady(message, isCurrent = () => true, endpoint) {
        const requireCurrent = () => requireValue(!stopped && epoch === ownEpoch && settings.revision === ownRevision &&
          unit?.connection === connection && isCurrent(), "EXTENSION_OFFLINE", "The connection settings changed during authentication.");
        requireCurrent();
        const write = scopeWrites.catch(() => {}).then(async () => {
          requireCurrent();
          const saved = await chrome.storage.session.get([connectionScopeKey]);
          requireCurrent();
          const actualScope = saved[connectionScopeKey];
          requireValue(!settings.pinnedAgent || (settings.pinnedAgent.id === message.agent.id && settings.pinnedAgent.profile === message.agent.profile),
            "PROFILE_CONFLICT", "The ready Agent differs from the pinned installation.");
          requireValue(actualScope?.revision === ownRevision && (!actualScope.agentId || actualScope.agentId === message.agent.id),
            "PROFILE_CONFLICT", "The configured endpoint belongs to another Agent; confirm its settings before reconnecting.");
          const boundScope = { ...actualScope, agentId: message.agent.id };
          if (!actualScope.agentId) await chrome.storage.session.set({ [connectionScopeKey]: boundScope });
          requireCurrent();
          if (settings.mode === "remote") {
            const next = { ...settings, pinnedAgent: { id: message.agent.id, profile: message.agent.profile } };
            if (typeof endpoint === "string" && remoteEndpoints(settings.remoteUrls ?? settings.remoteUrl, settings.portCount ?? 10).includes(endpoint)) next.lastEndpoint = endpoint;
            await chrome.storage.local.set({ [connectionSettingsKey]: next });
            requireCurrent();
            settings = next;
          }
          scope = boundScope;
        });
        scopeWrites = write;
        await write;
      },
    });
    actual.setConnection(connection);
    unit = { ...actual, connection };
    await connection.start();
  };
  const start = () => {
    if (starting) return starting;
    starting = serialize(async () => {
      await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      trustedStorage = true;
      const saved = await ensureProfile();
      let bundle;
      try {
        bundle = await loadBootstrap();
        bootstrapValidated = true;
        if (bundle?.kind === "agent-installation-unavailable") installationUnavailable = bundle;
      } catch (cause) {
        bootstrapFailure = safeError(cause);
        throw cause;
      }
      try { settings = storedConnectionSettings(saved[connectionSettingsKey]); }
      catch (cause) { if (bundle) bootstrapFailure = safeError(cause); throw cause; }
      const previousSettings = settings;
      try {
        if (installationUnavailable) await recoverNativeOnly(await readSession());
        settings = bootstrapConnectionSettings(bundle, settings, cryptoApi);
      } catch (cause) { bootstrapFailure = safeError(cause); throw cause; }
      let session = await readSession();
      scope = session[connectionScopeKey];
      const unattributedRecovery = !scope?.agentId && [session.nexumClosedLeases,
        session.nexumOwnedControls, session.nexumVisualMarkers].some(values => values?.length);
      if (scope?.revision !== settings.revision || unattributedRecovery) {
        await recoverNativeOnly(session);
        session = await readSession();
        const pointers = await isolateRecoveredVisual(session);
        session = await readSession();
        await archiveAndReset(settings, session, pointers);
      }
      if (settings !== previousSettings) await chrome.storage.local.set({ [connectionSettingsKey]: settings });
      await connect();
    }).catch(cause => {
      blocked = safeError(cause);
      // Invalid or unreadable saved state must not silently become Local.
      settings ??= { mode: "remote", revision: "invalid-saved-settings" };
    });
    return starting;
  };
  const apply = async next => {
    await start();
    requireValue(bootstrapValidated && !bootstrapFailure, bootstrapFailure?.code ?? "CONFIGURATION_FAILED", "The Agent installation must be available before changing its connection.");
    requireValue(!stopped, "EXTENSION_OFFLINE", "The Browser settings controller is stopped.");
    // An explicit save may retry blocked cleanup or rebind an Agent identity
    // conflict. Ordinary Worker recovery never changes that owner.
    if (next.revision === settings.revision && (blocked || unit?.connection.state().lastFailure === "PROFILE_CONFLICT"))
      next = { ...next, revision: cryptoApi.randomUUID() };
    const changesScope = next.revision !== settings.revision;
    if (!changesScope) {
      await chrome.storage.local.set({ [connectionSettingsKey]: next });
      settings = next;
      return publicState();
    }
    blocked = { code: "CONFIGURATION_SWITCHING" };
    epoch++;
    const old = unit;
    try {
      await old?.connection.dispose();
      await scopeWrites.catch(() => {});
      let session = await readSession();
      if (!old && session.nexumOwnedControls?.length) {
        await recoverNativeOnly(session);
        session = await readSession();
      }
      requireClear(session.nexumOwnedControls);
      const pointers = old?.visual.isolatePointers ? await old.visual.isolatePointers() :
        await isolateRecoveredVisual(session);
      await archiveAndReset(next, session, pointers);
      // No new socket is opened until both durable configuration and scope
      // writes complete. A crash between areas is fenced by the revision.
      await chrome.storage.local.set({ [connectionSettingsKey]: next });
      settings = next;
      unit = undefined;
      blocked = undefined;
      await connect();
      return publicState();
    } catch (cause) {
      blocked = safeError(cause);
      throw cause;
    }
  };
  const registration = async () => {
    await start();
    requireValue(settings.token, "INVALID_ARGUMENT", "Generate or enter a Browser Access Token first.");
    return tokenRegistration(settings.token, identity, cryptoApi);
  };
  const request = async message => {
    requireValue(message && typeof message === "object" && typeof message.type === "string",
      "INVALID_ARGUMENT", "The connection request is invalid.");
    await start();
    if (message.type === "nexum.connection.get") return publicState();
    requireValue(bootstrapValidated && !bootstrapFailure, bootstrapFailure?.code ?? "CONFIGURATION_FAILED", "The Agent installation must be available before changing its connection.");
    if (message.type === "nexum.connection.registration") return registration();
    return serialize(async () => {
      if (!trustedStorage) {
        await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
        trustedStorage = true;
        await ensureProfile();
      }
      if (message.type === "nexum.connection.save") return apply(proposedConnectionSettings(message.settings, settings, cryptoApi));
      if (message.type === "nexum.connection.defaults") {
        requireValue(settings.bootstrap && !settings.bootstrap.revoked, "INVALID_ARGUMENT", "The Agent installation defaults are unavailable.");
        const next = { ...settings, mode: "remote", remoteUrls: [...settings.bootstrap.defaultEndpoints],
          remoteUrl: settings.bootstrap.defaultEndpoints[0], portCount: settings.bootstrap.portCount, addressOverride: false,
          revision: cryptoApi.randomUUID() };
        if (next.lastEndpoint && !remoteEndpoints(next.remoteUrls, next.portCount).includes(next.lastEndpoint)) delete next.lastEndpoint;
        return apply(next);
      }
      if (message.type === "nexum.connection.generate") {
        requireValue(!settings.bootstrap, "INVALID_ARGUMENT", "The Agent installation manages its Browser credential.");
        const remoteUrls = remoteAddresses(message.remoteUrls ?? message.remoteUrl), token = generateBrowserToken(cryptoApi);
        const value = await apply(proposedConnectionSettings({ mode: "remote", remoteUrls, portCount: message.portCount, token }, settings, cryptoApi));
        return { ...value, registration: await registration() };
      }
      if (message.type === "nexum.connection.clear") {
        requireValue(!settings.bootstrap, "INVALID_ARGUMENT", "The Agent installation manages its Browser credential.");
        const next = { ...settings, revision: settings.mode === "remote" ? cryptoApi.randomUUID() : settings.revision };
        delete next.token;
        return apply(next);
      }
      throw new BrowserActionError("INVALID_ARGUMENT", "The connection request is not supported.");
    });
  };
  const onMessage = (message, sender, respond) => {
    if (typeof message?.type !== "string" || !message.type.startsWith("nexum.connection.")) return undefined;
    const popup = chrome.runtime.getURL("popup.html"), options = chrome.runtime.getURL("options.html");
    const origin = chrome.runtime.getURL("").replace(/\/$/, "");
    const permitted = sender?.id === chrome.runtime.id && [popup, options].includes(sender.url) &&
      (sender.origin === undefined || sender.origin === origin) &&
      (sender.frameId === undefined || sender.frameId === 0) &&
      (!sender.tab || sender.tab.url === sender.url) &&
      (message.type === "nexum.connection.get" || sender.url === options);
    if (!permitted) { respond({ ok: false, error: { code: "FORBIDDEN", message: "Open the Browser extension settings to change its connection." } }); return false; }
    void request(message).then(value => respond({ ok: true, value }), cause => respond({ ok: false, error: safeError(cause) }));
    return true;
  };
  chrome.runtime.onMessage.addListener(onMessage);
  return Object.freeze({ start, state: publicState, request,
    async dispose() { stopped = true; epoch++; chrome.runtime.onMessage.removeListener(onMessage); await unit?.connection.dispose(); await scopeWrites.catch(() => {}); } });
}
