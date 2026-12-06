import {
  BrowserActionError,
  requireValue,
  record,
  text,
  publicError,
  restrictedPublicError,
  nativeDiagnostic,
} from "./errors.js";
import {
  BrowserBinaryInbox,
  parseControl,
  packBrowserValue,
  unpackBrowserValue,
  browserFrames,
  transportLimits,
} from "./transport.js";
import { deadlineTimer, timeoutError } from "./deadline.js";
import { routeDefinitions } from "./router.js";
import { browserToken, remoteEndpoints } from "./connection-settings.js";
import { createRemoteDiscovery } from "./remote-discovery.js";

const encode = new TextEncoder();
const wait = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));
const sameBinding = (value, ready) =>
  value.connectionId === ready.connectionId &&
  value.generation === ready.generation;
const rejectionCodes = new Set(["PROFILE_MISMATCH", "PLUGIN_VERSION_MISMATCH",
  "PROTOCOL_MISMATCH", "PROFILE_CONFLICT", "AUTHENTICATION_FAILED"]);
const connectionFailure = (cause, fallback = "PROTOCOL_MISMATCH") =>
  cause instanceof BrowserActionError && rejectionCodes.has(cause.code) ? cause.code : fallback;
// These are local, fixed recovery messages, not text from a candidate endpoint.
const offlineGuidance = Object.freeze({
  PLUGIN_VERSION_MISMATCH: "Reload the extension for this profile in the browser extensions page after verifying current installation assets",
  PROFILE_MISMATCH: "Use the extension and Agent for the same profile",
  PROTOCOL_MISMATCH: "Check the matching Agent Browser package and plugin build before choosing an update or reload",
  PROFILE_CONFLICT: "Check the conflicting browser connection; do not take over another profile",
  HANDSHAKE_TIMEOUT: "Check that the matching Agent Browser SDK is ready, then retry the connection",
  INITIALIZATION_FAILED: "Check extension initialization and browser permissions before reloading",
  EXTENSION_OFFLINE: "Check that the matching Agent and Browser SDK are running",
  AUTHENTICATION_FAILED: "Register the Browser connection credential with the selected Agent or replace the revoked credential",
});

/** Cold MV3 connection. Import and construction perform no storage, timer or socket I/O. */
export function createExtensionConnection({
  chrome,
  WebSocket: Socket = globalThis.WebSocket,
  router,
  profile,
  extensionVersion,
  assetRevision,
  url,
  connectionMode = "local",
  remoteUrl,
  remoteUrls,
  lastEndpoint,
  portCount = 10,
  authentication,
  pinnedAgent,
  onRemoteAgent = async () => {},
  onReady = async () => {},
  random = Math.random,
  pingMs = 20000,
  offlineMs = 60000,
}) {
  requireValue(
    ["production", "development"].includes(profile),
    "PROFILE_MISMATCH",
    "Use a dedicated production or development extension build.",
  );
  requireValue(
    typeof assetRevision === "string" && /^[0-9a-f]{64}$/.test(assetRevision),
    "PLUGIN_VERSION_MISMATCH",
    "The plugin has no valid build revision. Reload the matching plugin.",
  );
  requireValue(["local", "remote"].includes(connectionMode), "INVALID_ARGUMENT", "Select a valid Browser connection mode.");
  const remote = connectionMode === "remote";
  const credential = remote ? browserToken(authentication?.token) : undefined;
  requireValue(remote || authentication === undefined, "INVALID_ARGUMENT", "Local connections do not accept remote credentials.");
  const firstPort = profile === "production" ? 29040 : 29030;
  const allowedUrls = Array.from(
    { length: 10 },
    (_, index) => `ws://127.0.0.1:${firstPort + index}/nexum-browser/v1`,
  );
  requireValue(
    remote ? url === undefined : url === undefined || allowedUrls.includes(url),
    "PROFILE_MISMATCH",
    "The extension cannot connect outside its profile's port range.",
  );
  const endpoints = remote ? remoteEndpoints(remoteUrls ?? remoteUrl, portCount) : url === undefined ? allowedUrls : [url];
  let started = false,
    stopped = false,
    socket,
    ready,
    identity,
    initialize,
    reconnectTimer,
    keepAlive,
    probeTimer,
    preferredUrl = remote && endpoints.includes(lastEndpoint) ? lastEndpoint : undefined,
    socketUrl,
    scanIndex = 0,
    discoveryTask,
    discoveryProgress,
    phase = "offline",
    scanFailure,
    lastFailure,
    probeFailure,
    reconnectAttempt = 0,
    attemptSequence = 0,
    lastMessage = 0,
    sequence = 0,
    snapshotPending = false,
    snapshotDirty = false,
    acceptingReady,
    acceptingGreeting,
    remoteAgent,
    helloSent = false,
    disposal;
  const expired = new WeakSet();
  const clientInstanceId = crypto.randomUUID(),
    inbox = new BrowserBinaryInbox(),
    actions = new Map(),
    receipts = new Map(),
    leases = new Map(),
    pendingLeaseReceipts = new Map();
  const closingLeases = new Map();
  const receivingMessages = new Set();
  let binaryTail = Promise.resolve(),
    leaseReceiptPersistence = Promise.resolve(),
    binaryProducers = 0;
  const listeners = [];
  const listen = (event, fn) => {
    event?.addListener(fn);
    if (event?.removeListener) listeners.push(() => event.removeListener(fn));
  };
  const state = () => ({
    profile,
    connectionMode,
    phase,
    ...(lastFailure ? { lastFailure } : {}),
    connected: !!ready && !expired.has(socket) && socket?.readyState === Socket.OPEN,
    ...(phase === "connecting" && remote ? discoveryProgress : {}),
    ...(ready && remote ? { endpoint: socketUrl } : {}),
    ...(ready
      ? {
          browserId: ready.browserId,
          generation: ready.generation,
          connectionId: ready.connectionId,
          ...(ready.agent ? { agent: { id: ready.agent.id, profile: ready.agent.profile } } : {}),
          ...(ready.credentialId ? { credentialId: ready.credentialId } : {}),
          ...(ready.externalEnvironmentId ? { externalEnvironmentId: ready.externalEnvironmentId } : {}),
        }
      : {}),
  });
  const status = (next) => {
    phase = next;
    void Promise.resolve(
      chrome.action?.setBadgeText?.({ text: phase === "connected" ? "" : phase === "connecting" ? "…" : "OFF" }),
    ).catch(() => {});
    void Promise.resolve(
      chrome.action?.setTitle?.({
        title: phase === "connected"
          ? `Nexum browser (${profile})`
          : `Nexum browser (${profile}) — ${phase}${phase === "offline" && lastFailure ? ": " + lastFailure + " — " + (offlineGuidance[lastFailure] ?? "Check the matching Agent and extension connection") : ""}`,
      }),
    ).catch(() => {});
  };
  const bound = (extra) => ({
    v: 1,
    connectionId: ready.connectionId,
    generation: ready.generation,
    ...extra,
  });
  const send = (value, expected = socket) => {
    requireValue(
      expected && expected === socket && !expired.has(expected) && expected.readyState === Socket.OPEN,
      "EXTENSION_OFFLINE",
      "The Browser connection is not open.",
    );
    const raw = JSON.stringify(value);
    requireValue(
      encode.encode(raw).byteLength <= transportLimits.controlBytes,
      "OUTPUT_TOO_LARGE",
      "The control frame exceeds its budget.",
    );
    expected.send(raw);
  };
  const sendBytes = async (frame, expected, controller) => {
    while (expected.bufferedAmount > transportLimits.controlBytes) {
      controller?.signal.throwIfAborted();
      requireValue(
        expected === socket && expected.readyState === Socket.OPEN,
        "EXTENSION_OFFLINE",
      );
      await wait(5);
    }
    controller?.signal.throwIfAborted();
    requireValue(
      expected === socket && expected.readyState === Socket.OPEN,
      "EXTENSION_OFFLINE",
    );
    expected.send(frame);
    await wait(0);
  };
  const sendPacked = async (value, action, expected, controller, checkDeadline) => {
    requireValue(
      binaryProducers < transportLimits.maxStreams,
      "QUEUE_FULL",
      "The browser byte producer queue is full.",
      "binary_producer_limit",
    );
    binaryProducers++;
    const task = binaryTail.then(async () => {
      checkDeadline();
      const binding = {
        actionId: action.actionId,
        operationId: action.operationId,
        generation: action.generation,
      };
      const packed = await packBrowserValue(value, binding);
      checkDeadline();
      for (const stream of packed.streams) {
        checkDeadline();
        send(
          {
            v: 1,
            type: "binary_start",
            connectionId: action.connectionId,
            ...stream.meta,
          },
          expected,
        );
        for (const frame of browserFrames(stream.meta, stream.bytes)) {
          checkDeadline();
          await sendBytes(frame, expected, controller);
        }
        checkDeadline();
        send(
          {
            v: 1,
            type: "binary_end",
            connectionId: action.connectionId,
            ...stream.meta,
          },
          expected,
        );
      }
      return {
        value: packed.value,
        ...(packed.valueStream ? { valueStream: packed.valueStream } : {}),
        ...(packed.attachments.length
          ? { attachments: packed.attachments }
          : {}),
      };
    });
    binaryTail = task.then(
      () => {},
      () => {},
    );
    try {
      return await task;
    } finally {
      binaryProducers--;
    }
  };
  const trimReceipts = () => {
    for (const [id, value] of receipts)
      if (value.completedAt < Date.now() - 300000) receipts.delete(id);
    while (receipts.size + actions.size >= 1024 && receipts.size > 0)
      receipts.delete(receipts.keys().next().value);
  };
  const snapshots = async () => {
    if (!ready || stopped) return;
    if (snapshotPending) {
      snapshotDirty = true;
      return;
    }
    snapshotPending = true;
    const expected = socket,
      generation = ready.generation;
    try {
      const currentPermission = await router.incognitoAccess?.();
      if (expected !== socket || !ready || ready.generation !== generation) return;
      if (currentPermission !== incognitoAllowed) { expected.close(4002, "incognito access changed"); return; }
      const tabs = await router.snapshot();
      const afterPermission = await router.incognitoAccess?.();
      if (expected !== socket || !ready || ready.generation !== generation) return;
      if (afterPermission !== incognitoAllowed) { expected.close(4002, "incognito access changed"); return; }
      requireValue(
        tabs.length <= 10000 &&
          encode.encode(JSON.stringify(tabs)).byteLength <= 4 * 1024 * 1024,
        "OUTPUT_TOO_LARGE",
        "The complete tab snapshot exceeds its budget.",
      );
      const sendSnapshot = (type, items) => {
        const parts = [];
        let current = [],
          bytes = 0;
        for (const item of items) {
          const size = encode.encode(JSON.stringify(item)).byteLength;
          requireValue(size < 256 * 1024, "OUTPUT_TOO_LARGE");
          if (bytes + size > 256 * 1024 && current.length) {
            parts.push(current);
            current = [];
            bytes = 0;
          }
          current.push(item);
          bytes += size;
        }
        parts.push(current);
        const snapshotId = crypto.randomUUID();
        for (let index = 0; index < parts.length; index++)
          send(
            bound({
              type,
              snapshotId,
              index,
              total: parts.length,
              items: parts[index],
            }),
            expected,
          );
      };
      if (expected !== socket || !ready || ready.generation !== generation)
        return;
      sendSnapshot(
        "capabilities",
        routeDefinitions.map((item) => ({ method: item.method })),
      );
      sendSnapshot("tabs", tabs);
    } finally {
      snapshotPending = false;
      if (snapshotDirty) {
        snapshotDirty = false;
        queueMicrotask(
          () =>
            void snapshots().catch(() =>
              socket?.close(4002, "snapshot failure"),
            ),
        );
      }
    }
  };
  const rememberLeaseClosed = async (lease, value) => {
    const receipt = {
      v: 1,
      type: "lease_closed",
      ...value,
      leaseId: lease.leaseId,
      runId: lease.runId,
      operationId: lease.operationId,
      originalGeneration: lease.generation,
      connectionId: lease.connectionId,
      generation: lease.generation,
    };
    pendingLeaseReceipts.set(lease.leaseId, receipt);
    while (pendingLeaseReceipts.size > 256)
      pendingLeaseReceipts.delete(pendingLeaseReceipts.keys().next().value);
    const saved = [...pendingLeaseReceipts.values()];
    const write = leaseReceiptPersistence
      .catch(() => {})
      .then(() => chrome.storage.session.set({ nexumClosedLeases: saved }));
    leaseReceiptPersistence = write;
    await write;
    if (ready)
      send(
        bound({
          ...receipt,
          connectionId: ready.connectionId,
          generation: ready.generation,
        }),
      );
  };
  const closeLease = (lease) => {
    if (closingLeases.has(lease.leaseId)) return closingLeases.get(lease.leaseId);
    const task = (async () => {
      const value = await router.endLease(lease.leaseId);
      await rememberLeaseClosed(lease, value);
      leases.delete(lease.leaseId);
    })();
    closingLeases.set(lease.leaseId, task);
    void task.finally(() => { if (closingLeases.get(lease.leaseId) === task) closingLeases.delete(lease.leaseId); }).catch(() => {});
    return task;
  };
  const nextCandidate = (failureCode) => {
    if (stopped) return;
    // A confirmed profile/protocol rejection is more diagnostic than a
    // later connection refusal. Timeout is more specific than no endpoint.
    if (failureCode &&
        (!scanFailure || rejectionCodes.has(failureCode) ||
          (failureCode === "HANDSHAKE_TIMEOUT" && scanFailure === "EXTENSION_OFFLINE")))
      scanFailure = failureCode;
    const complete = ++scanIndex >= endpoints.length;
    if (complete) scanIndex = 0;
    if (!complete) {
      queueMicrotask(() => void connect().catch(schedule));
    } else {
      lastFailure = scanFailure ?? "EXTENSION_OFFLINE";
      scanFailure = undefined;
      status("offline");
      schedule();
    }
  };
  const disconnected = async (expected) => {
    if (expected !== socket) return;
    const wasReady = Boolean(ready);
    socket = undefined;
    ready = undefined;
    remoteAgent = undefined;
    acceptingGreeting = undefined;
    helloSent = false;
    clearTimeout(probeTimer);
    probeTimer = undefined;
    clearInterval(keepAlive);
    keepAlive = undefined;
    for (const action of actions.values())
      action.controller.abort(
        new BrowserActionError(
          "EXTENSION_OFFLINE",
          "The connection closed after browser dispatch.",
          {
            dispatched: action.dispatched,
            effect: action.dispatched ? "unknown" : "none",
          },
        ),
      );
    inbox.discard();
    for (const lease of leases.values()) void closeLease(lease).catch(() => {});
    if (!stopped) {
      if (wasReady) {
        lastFailure = probeFailure ?? "EXTENSION_OFFLINE";
        scanFailure = undefined;
        scanIndex = 0;
        status("offline");
        schedule();
      } else if (remote) {
        lastFailure = probeFailure ?? "EXTENSION_OFFLINE";
        status("offline");
        schedule();
      } else {
        nextCandidate(probeFailure ?? "EXTENSION_OFFLINE");
      }
    }
  };
  const schedule = (options = {}) => {
    if (stopped || reconnectTimer) return;
    const steps = [1000, 2000, 4000, 8000, 16000, 30000],
      delay =
        (options?.continuingScan === true ? 1000 : steps[Math.min(reconnectAttempt++, steps.length - 1)]) *
        (0.8 + random() * 0.4);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect().catch(() => schedule());
    }, delay);
  };
  const completeArgs = (action) => {
    const ids = [
      ...(action.message.attachments ?? []).map((item) => item.streamId),
      ...(action.message.argsStream ? [action.message.argsStream] : []),
    ];
    return ids.every((id) => inbox.complete(id, action.message));
  };
  const ignoredBinary = (binding) => {
    const action = actions.get(binding.actionId),
      receipt = receipts.get(binding.actionId);
    return !!(
      (action?.controller.signal.aborted &&
        action.operationId === binding.operationId &&
        action.generation === binding.generation) ||
      (receipt &&
        receipt.operationId === binding.operationId &&
        receipt.reply.generation === binding.generation)
    );
  };
  const fingerprint = async (raw) =>
    [
      ...new Uint8Array(
        await crypto.subtle.digest("SHA-256", encode.encode(raw)),
      ),
    ]
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("");
  const execute = (action) => {
    if (
      action.executing ||
      (!action.controller.signal.aborted && !completeArgs(action))
    )
      return;
    action.executing = true;
    const message = action.message,
      expected = action.socket;
    void (async () => {
      let reply;
      try {
        await action.fingerprint;
        action.timer.wake();
        action.controller.signal.throwIfAborted();
        const args = unpackBrowserValue(
          message.args,
          message.attachments,
          message.argsStream,
          inbox,
          message,
        );
        action.controller.signal.throwIfAborted();
        requireValue(
          ready && expected === socket && sameBinding(message, ready),
          "EXTENSION_OFFLINE",
        );
        action.timer.wake();
        action.controller.signal.throwIfAborted();
        const permission = await router.incognitoAccess?.();
        action.restrictDiagnostics ||= permission !== false;
        action.timer.wake();
        action.controller.signal.throwIfAborted();
        requireValue(ready && expected === socket && sameBinding(message, ready) &&
          permission === action.incognitoPermission,
          "EXTENSION_OFFLINE", "The browser connection or its incognito permission changed.");
        const remaining = action.deadlineAt - performance.now();
        if (remaining <= 0) throw timeoutError();
        const value = await router.dispatch(
          { ...message, args, budgetMs: remaining },
          action.controller.signal,
          () => {
            action.dispatched = true;
          },
        );
        action.timer.wake();
        action.controller.signal.throwIfAborted();
        const packed = await sendPacked(
          value,
          message,
          expected,
          action.controller,
          () => {
            action.timer.wake();
            action.controller.signal.throwIfAborted();
          },
        );
        action.timer.wake();
        action.controller.signal.throwIfAborted();
        reply = {
          v: 1,
          type: "action_result",
          actionId: message.actionId,
          operationId: message.operationId,
          runId: message.runId,
          connectionId: message.connectionId,
          generation: message.generation,
          ok: true,
          ...packed,
        };
      } catch (cause) {
        // Fail closed even if the permission read itself is unavailable.
        // Do not serialize the original Error, stack or nested cause into a
        // private-enabled or uncertain spanning connection.
        if (!action.restrictDiagnostics) {
          try { action.restrictDiagnostics = (await router.incognitoAccess?.()) !== false; }
          catch { action.restrictDiagnostics = true; }
        }
        reply = {
          v: 1,
          type: "action_result",
          actionId: message.actionId,
          operationId: message.operationId,
          runId: message.runId,
          connectionId: message.connectionId,
          generation: message.generation,
          ok: false,
          ...(action.restrictDiagnostics ? restrictedPublicError(cause, action.dispatched) : publicError(cause, action.dispatched)),
        };
        // Transport the original diagnostic separately from the stable failure
        // code. Use the existing byte stream when it does not fit a frame.
        // Diagnostic transport failure must not replace the action outcome.
        if (action.restrictDiagnostics) {
          reply.diagnosticRestricted = true;
        } else try {
          const diagnostic = nativeDiagnostic(cause);
          reply.message = reply.message.slice(0, 1024);
          const packed = await sendPacked(diagnostic, message, expected,
            action.controller, () => {
              action.timer.wake();
              action.controller.signal.throwIfAborted();
            });
          Object.assign(reply, packed);
        } catch {
          reply.diagnosticUnavailable = true;
        }
      } finally {
        action.timer.clear();
        inbox.discard(message.actionId);
        actions.delete(message.actionId);
      }
      // Receipts contain only control data. Binary results are not retained for replay.
      const receipt = { ...reply };
      if (!receipt.ok && (receipt.value !== undefined || receipt.valueStream)) {
        // Private diagnostics are not retained in the replay cache.
        delete receipt.value;
        delete receipt.valueStream;
        delete receipt.attachments;
        receipt.diagnosticUnavailable = true;
      }
      if (receipt.ok && (receipt.attachments?.length || receipt.valueStream)) {
        receipt.ok = false;
        delete receipt.value;
        delete receipt.valueStream;
        delete receipt.attachments;
        Object.assign(receipt, {
          code: "UNKNOWN_RESULT",
          message: "The original byte result cannot be replayed.",
          dispatched: true,
          effect: "unknown",
          retryable: false,
        });
      }
      receipts.set(message.actionId, {
        reply: receipt,
        completedAt: Date.now(),
        operationId: message.operationId,
        fingerprint: await action.fingerprint,
      });
      trimReceipts();
      if (expected === socket && ready && sameBinding(message, ready))
        send(reply, expected);
    })().catch(() => {
      if (expected === socket) expected.close(4002, "protocol failure");
    });
  };
  const validateGreeting = message => {
    requireValue(message.type === "remote_agent", "PROTOCOL_MISMATCH", "The Agent must identify itself before Browser authentication.");
    requireValue(message.profile === profile && message.agent?.profile === profile,
      "PROFILE_MISMATCH", "The discovered Agent belongs to another profile.");
    record(message.agent); text(message.agent.id, 256);
    requireValue(!/[\u0000-\u001f\u007f]/.test(message.agent.id), "PROTOCOL_MISMATCH", "The discovered Agent identity is invalid.");
    requireValue(message.extensionId === chrome.runtime.id && message.extensionVersion === extensionVersion && message.assetRevision === assetRevision,
      "PLUGIN_VERSION_MISMATCH", "The discovered Agent requires another plugin build.");
    requireValue(message.protocolVersion === 1, "PROTOCOL_MISMATCH", "The discovered Agent uses another protocol.");
    requireValue(!pinnedAgent || pinnedAgent.id === message.agent.id && pinnedAgent.profile === message.agent.profile,
      "PROFILE_CONFLICT", "The discovered endpoint belongs to another Agent installation.");
  };
  const receive = async (event, expected) => {
    if (expected !== socket || stopped || expired.has(expected)) return;
    if (typeof event.data !== "string") {
      requireValue(
        ready,
        "PROTOCOL_MISMATCH",
        "Binary data arrived before ready.",
      );
      inbox.push(event.data, ignoredBinary);
      lastMessage = Date.now();
      return;
    }
    const message = parseControl(event.data);
    lastMessage = Date.now();
    if (remote && message.type === "remote_agent") {
      requireValue(!ready && !helloSent && acceptingGreeting !== expected, "PROTOCOL_MISMATCH", "Only one Agent greeting may be accepted per connection.");
      validateGreeting(message);
      acceptingGreeting = expected;
      const stillCurrent = () => expected === socket && !stopped && !expired.has(expected) && !ready && !helloSent && acceptingGreeting === expected;
      await onRemoteAgent(message, stillCurrent);
      requireValue(stillCurrent(), "EXTENSION_OFFLINE", "The discovered Agent connection is no longer current.");
      remoteAgent = { id: message.agent.id, profile: message.agent.profile };
      sendHello(expected);
      acceptingGreeting = undefined;
      return;
    }
    if (remote && !helloSent) {
      requireValue(message.type === "error", "PROTOCOL_MISMATCH", "The Agent must identify itself before Browser authentication.");
      throw new BrowserActionError(rejectionCodes.has(message.code) ? message.code : "PROTOCOL_MISMATCH",
        "The Agent rejected Browser discovery.");
    }
    if (message.type === "ready") {
      requireValue(!ready && acceptingReady !== expected, "PROTOCOL_MISMATCH", "Only one Ready may be accepted per connection.");
      requireValue(message.connectionMode === connectionMode,
        "PROFILE_MISMATCH", "The ready message belongs to another connection mode.");
      record(message.agent);
      text(message.agent.id, 256);
      requireValue(!/[\u0000-\u001f\u007f]/.test(message.agent.id) && message.agent.profile === profile,
        "PROFILE_MISMATCH", "The ready message belongs to another Agent profile.");
      if (remote) requireValue(message.credentialId === credential.id,
        "AUTHENTICATION_FAILED", "The Agent did not confirm this Browser credential.");
      if (remote) requireValue(remoteAgent && message.agent.id === remoteAgent.id && message.agent.profile === remoteAgent.profile,
        "PROFILE_CONFLICT", "The Ready Agent differs from the discovered Agent.");
      if (message.externalEnvironmentId !== undefined) text(message.externalEnvironmentId, 256);
      requireValue(message.profile === profile, "PROFILE_MISMATCH",
        "The ready message belongs to another profile.");
      requireValue(message.assetRevision === assetRevision, "PLUGIN_VERSION_MISMATCH",
        "The running plugin does not match the Agent package. Reload the matching plugin.");
      requireValue(
        !ready &&
          message.browserSessionId === identity.browserSessionId &&
          message.protocolVersion === 1 &&
          Number.isSafeInteger(message.generation) &&
          message.generation > 0,
        "PROTOCOL_MISMATCH",
        "The ready message belongs to another profile, session or protocol.",
      );
      for (const key of ["bootId", "connectionId", "browserId"])
        text(message[key], 256);
      record(message.limits);
      for (const key of [
        "controlBytes",
        "headerBytes",
        "chunkBytes",
        "maxStreams",
        "valueBytes",
        "inFlight",
      ])
        requireValue(
          message.limits[key] === transportLimits[key],
          "PROTOCOL_MISMATCH",
          "The plugin and package use incompatible wire budgets.",
        );
      acceptingReady = expected;
      const stillCurrent = () => expected === socket && !stopped && !expired.has(expected) && !ready && acceptingReady === expected;
      await onReady(message, stillCurrent, socketUrl);
      requireValue(stillCurrent(), "EXTENSION_OFFLINE", "The original Browser connection is no longer current.");
      router.bind(message);
      ready = Object.freeze(message);
      acceptingReady = undefined;
      preferredUrl = socketUrl;
      discovery?.reset(socketUrl);
      scanIndex = 0;
      clearTimeout(probeTimer);
      probeTimer = undefined;
      reconnectAttempt = 0;
      scanFailure = undefined;
      lastFailure = undefined;
      status("connected");
      await snapshots();
      for (const receipt of pendingLeaseReceipts.values())
        send(
          bound({
            ...receipt,
            connectionId: ready.connectionId,
            generation: ready.generation,
          }),
        );
      return;
    }
    if (message.type === "error" && !ready)
      throw new BrowserActionError(
        rejectionCodes.has(message.code) ? message.code : "PROTOCOL_MISMATCH",
        "The Agent rejected this plugin connection.",
      );
    requireValue(
      ready && sameBinding(message, ready),
      "PROTOCOL_MISMATCH",
      "The message belongs to a stale browser connection.",
    );
    if (message.type === "ping") {
      for (const action of [...actions.values()]) action.timer?.wake();
      router.wake?.();
      send(bound({ type: "pong" }));
      return;
    }
    if (message.type === "pong") return;
    if (message.type === "binary_start") {
      if (ignoredBinary(message)) return;
      inbox.begin(message, (binding) => {
        const action = actions.get(binding.actionId);
        return (
          action &&
          !action.executing &&
          action.operationId === binding.operationId &&
          action.generation === binding.generation &&
          [
            ...(action.message.attachments ?? []).map((a) => a.streamId),
            action.message.argsStream,
          ].includes(binding.streamId)
        );
      });
      return;
    }
    if (message.type === "binary_end") {
      if (ignoredBinary(message)) return;
      try {
        await inbox.end(message);
      } catch (cause) {
        if (ignoredBinary(message)) return;
        throw cause;
      }
      const action = actions.get(message.actionId);
      if (action) execute(action);
      return;
    }
    if (message.type === "action") {
      for (const key of [
        "actionId",
        "operationId",
        "runId",
        "leaseId",
        "method",
      ])
        text(message[key], 256);
      requireValue(
        Number.isFinite(message.budgetMs) &&
          message.budgetMs > 0 &&
          message.budgetMs <= 2147483647 &&
          message.args !== undefined,
        "PROTOCOL_MISMATCH",
        "The action declaration is invalid.",
      );
      trimReceipts();
      if (actions.has(message.actionId)) {
        const prior = actions.get(message.actionId);
        requireValue(
          prior.operationId === message.operationId &&
            (await prior.fingerprint) === (await fingerprint(event.data)),
          "PROTOCOL_MISMATCH",
          "An action ID was rebound.",
        );
        return;
      }
      if (receipts.has(message.actionId)) {
        const prior = receipts.get(message.actionId);
        requireValue(
          prior.operationId === message.operationId &&
            prior.fingerprint === (await fingerprint(event.data)),
          "PROTOCOL_MISMATCH",
          "An action ID was rebound.",
        );
        send(prior.reply);
        return;
      }
      requireValue(
        actions.size < transportLimits.inFlight,
        "QUEUE_FULL",
        "The browser has too many in-flight actions.",
        "action_inflight_limit",
      );
      requireValue(
        actions.size + receipts.size < 1024,
        "QUEUE_FULL",
        "The browser action receipt budget is full.",
        "action_receipt_limit",
      );
      const controller = new AbortController(),
        action = {
          actionId: message.actionId,
          operationId: message.operationId,
          generation: message.generation,
          controller,
          message,
          socket: expected,
          executing: false,
          dispatched: false,
          incognitoPermission: incognitoAllowed,
          restrictDiagnostics: incognitoAllowed !== false,
          deadlineAt: performance.now() + message.budgetMs,
          fingerprint: fingerprint(event.data),
        };
      action.timer = deadlineTimer(action.deadlineAt, () => {
        controller.abort(
          new BrowserActionError(
            "TIMEOUT",
            "The action reached its browser-side deadline.",
            {
              dispatched: action.dispatched,
              effect: action.dispatched ? "unknown" : "none",
            },
          ),
        );
        execute(action);
      });
      actions.set(message.actionId, action);
      execute(action);
      return;
    }
    if (message.type === "cancel_action") {
      const action = actions.get(message.actionId);
      if (action) {
        requireValue(
          action.operationId === message.operationId,
          "PROTOCOL_MISMATCH",
        );
        action.controller.abort(
          new BrowserActionError(
            "UNKNOWN_RESULT",
            "The action was cancelled; dispatched website effects are not rolled back.",
            {
              dispatched: action.dispatched,
              effect: action.dispatched ? "unknown" : "none",
            },
          ),
        );
        if (!action.executing) execute(action);
      }
      inbox.discard(message.actionId);
      return;
    }
    if (message.type === "lease_open") {
      for (const key of ["leaseId", "runId", "operationId"])
        text(message[key], 256);
      let value;
      try {
        value = await router.openLease(message);
      } catch (cause) {
        const rejected = router.rejectedLeaseOpen?.(cause);
        if (
          rejected?.rejected === true &&
          rejected.leaseId === message.leaseId &&
          rejected.runId === message.runId &&
          rejected.operationId === message.operationId
        ) {
          await rememberLeaseClosed(message, rejected);
          return;
        }
        throw cause;
      }
      leases.set(message.leaseId, message);
      if (stopped || expected !== socket || !ready || !sameBinding(message, ready)) {
        await closeLease(message);
        return;
      }
      send(
        bound({
          type: "lease_opened",
          ...value,
          leaseId: message.leaseId,
          runId: message.runId,
          operationId: message.operationId,
        }),
      );
      return;
    }
    if (message.type === "lease_end") {
      const lease = leases.get(message.leaseId);
      if (!lease) {
        const prior = pendingLeaseReceipts.get(message.leaseId);
        requireValue(
          prior && prior.runId === message.runId,
          "INVALID_TARGET",
          "Unknown lease cleanup identity.",
        );
        send(
          bound({
            ...prior,
            generation: ready.generation,
            connectionId: ready.connectionId,
          }),
        );
        return;
      }
      requireValue(
        lease.runId === message.runId,
        "INVALID_TARGET",
        "A run cannot close another run's lease.",
      );
      await closeLease(lease);
      return;
    }
    throw new BrowserActionError(
      "PROTOCOL_MISMATCH",
      "The local endpoint sent an unsupported control message.",
    );
  };
  let incognitoAllowed;
  const sendHello = expected => {
    requireValue(expected === socket && !stopped && !expired.has(expected) && !helloSent, "EXTENSION_OFFLINE", "The Browser handshake is no longer current.");
    helloSent = true;
    send({ v: 1, type: "hello", ...(remote ? { authentication: { token: credential.token } } : {}),
      profile, extensionId: chrome.runtime.id, extensionVersion, assetRevision,
      protocol: { min: 1, max: 1 }, ...identity, clientInstanceId,
      attemptSequence: ++attemptSequence,
      metadata: { name: "Nexum browser", extensionVersion, versionSource: "unknown",
        ...(typeof incognitoAllowed === "boolean" ? { incognitoAllowed } : {}) } }, expected);
  };
  const discovery = remote ? createRemoteDiscovery({
    WebSocket: Socket, endpoints, preferredUrl,
    validate(event) {
      requireValue(typeof event.data === "string" && encode.encode(event.data).byteLength <= 16384,
        "PROTOCOL_MISMATCH", "The Agent greeting exceeds its discovery budget.");
      const message = parseControl(event.data);
      if (message.type === "error") throw new BrowserActionError(
        rejectionCodes.has(message.code) ? message.code : "PROTOCOL_MISMATCH", "The Agent rejected Browser discovery.");
      validateGreeting(message);
      return message;
    },
    progress(value) {
      if (value.failure) { lastFailure = value.failure; status("offline"); }
      else { discoveryProgress = value; status("connecting"); }
    },
  }) : undefined;
  const connect = async () => {
    if (stopped || socket || reconnectTimer || discoveryTask) return;
    await initialize;
    if (stopped || socket || reconnectTimer || discoveryTask) return;
    const currentPermission = await router.incognitoAccess?.();
    if (stopped || socket || reconnectTimer || discoveryTask) return;
    incognitoAllowed = currentPermission;
    probeFailure = undefined;
    status("connecting");
    let expected, greeting;
    if (remote) {
      const task = discovery.discover();
      discoveryTask = task;
      try {
        const found = await task;
        expected = found.socket; socketUrl = found.endpoint; greeting = found.greeting;
      } catch (cause) {
        if (!stopped) {
          const code = ["CLEANUP_UNCONFIRMED", "HANDSHAKE_TIMEOUT", "EXTENSION_OFFLINE"].includes(cause?.code) ? cause.code : "EXTENSION_OFFLINE";
          lastFailure = connectionFailure(cause, code);
          status("offline"); schedule({ continuingScan: discovery.hasPending() });
        }
        return;
      } finally { discoveryTask = undefined; }
      if (stopped) { expected.close(); return; }
    } else {
      const choices = preferredUrl ? [preferredUrl, ...endpoints.filter(candidate => candidate !== preferredUrl)] : endpoints;
      socketUrl = choices[scanIndex];
      try { expected = new Socket(socketUrl); }
      catch { nextCandidate("EXTENSION_OFFLINE"); return; }
    }
    socket = expected;
    acceptingReady = undefined; acceptingGreeting = undefined; remoteAgent = undefined; helloSent = false;
    const close = (code, reason, wireCode = 4002) => {
      if (expected !== socket) return;
      expired.add(expected);
      probeFailure = code;
      if (remote && !ready) { lastFailure = code; status("offline"); }
      expected.close(wireCode, reason);
    };
    probeTimer = setTimeout(() => {
      if (expected === socket && !ready) close("HANDSHAKE_TIMEOUT", "handshake timeout");
    }, 3000);
    expected.binaryType = "arraybuffer";
    const opened = () => {
      if (expected !== socket || stopped || expired.has(expected)) { expected.close(); return; }
      lastMessage = Date.now();
      if (!remote) sendHello(expected);
      keepAlive = setInterval(() => {
        if (expected !== socket || expired.has(expected) || expected.readyState !== Socket.OPEN) return;
        if (Date.now() - lastMessage >= offlineMs) { close("EXTENSION_OFFLINE", "peer offline", 4001); return; }
        if (ready) {
          void Promise.resolve(router.incognitoAccess?.()).then(permission => {
            if (expected !== socket || expired.has(expected) || !ready) return;
            if (permission !== incognitoAllowed) close("EXTENSION_OFFLINE", "incognito access changed");
            else send(bound({ type: "ping" }), expected);
          }).catch(() => close("EXTENSION_OFFLINE", "incognito access unavailable"));
        }
      }, pingMs);
    };
    expected.addEventListener("open", opened);
    const incoming = event => {
      const receiving = receive(event, expected);
      receivingMessages.add(receiving);
      void receiving.catch(cause => close(connectionFailure(cause), "protocol failure"))
        .finally(() => receivingMessages.delete(receiving));
    };
    expected.addEventListener("message", incoming);
    expected.addEventListener("close", () => {
      if (expected === socket) clearTimeout(probeTimer);
      void disconnected(expected).catch(() => schedule());
    });
    expected.addEventListener("error", () => close("EXTENSION_OFFLINE", "connection failed"));
    if (remote) { opened(); incoming({ data: JSON.stringify(greeting) }); }
  };
  const api = {
    start() {
      requireValue(
        !stopped,
        "EXTENSION_OFFLINE",
        "A disposed plugin connection cannot restart.",
      );
      if (started) return initialize;
      started = true;
      initialize = (async () => {
        const local = await chrome.storage.local.get(["nexumBrowserProfileId"]),
          session = await chrome.storage.session.get([
            "nexumBrowserSessionId",
            "nexumClosedLeases",
            "nexumOwnedControls",
            "nexumVisualMarkers",
          ]);
        requireValue(
          session.nexumBrowserSessionId || !session.nexumOwnedControls?.length,
          "PROFILE_CONFLICT",
          "Native attachment journal exists without its browser session identity.",
        );
        identity = {
          browserProfileId: local.nexumBrowserProfileId ?? crypto.randomUUID(),
          browserSessionId:
            session.nexumBrowserSessionId ?? crypto.randomUUID(),
        };
        if (!local.nexumBrowserProfileId)
          await chrome.storage.local.set({
            nexumBrowserProfileId: identity.browserProfileId,
          });
        if (!session.nexumBrowserSessionId)
          await chrome.storage.session.set({
            nexumBrowserSessionId: identity.browserSessionId,
          });
        for (const receipt of session.nexumClosedLeases ?? [])
          if (receipt && typeof receipt.leaseId === "string")
            pendingLeaseReceipts.set(receipt.leaseId, receipt);
        const owned = session.nexumOwnedControls ?? [];
        requireValue(
          owned.every(
            (entry) =>
              entry.target?.browserSessionId === identity.browserSessionId,
          ),
          "PROFILE_CONFLICT",
          "The saved native control belongs to another browser session.",
        );
        router.start();
        if (router.recoverOwnedControls)
          for (const recovered of await router.recoverOwnedControls(owned))
            await rememberLeaseClosed(recovered.lease, recovered.receipt);
        if (router.startVisual)
          await router.startVisual(
            identity.browserSessionId,
            session.nexumVisualMarkers ?? [],
          );
      })();
      void initialize.then(
        () =>
          connect().catch((cause) => {
            lastFailure = connectionFailure(cause, "EXTENSION_OFFLINE");
            status("offline");
            schedule();
          }),
        (cause) => {
          lastFailure = connectionFailure(cause, "INITIALIZATION_FAILED");
          status("offline");
        },
      );
      listen(chrome.runtime.onStartup, () => void connect().catch(schedule));
      listen(chrome.alarms?.onAlarm, (alarm) => {
        if (alarm.name === "nexum-browser-connect")
          void connect().catch(schedule);
      });
      void Promise.resolve(
        chrome.alarms?.create?.("nexum-browser-connect", {
          periodInMinutes: 0.5,
        }),
      ).catch(() => {});
      return initialize;
    },
    publish(event) {
      if (!ready || !socket || stopped) return;
      if (event.type === "tabs_changed") {
        void snapshots().catch(() => socket?.close(4002, "snapshot failure"));
        return;
      }
      send(bound({ ...event, sequence: ++sequence }));
    },
    state,
    async dispose() {
      if (disposal) return disposal;
      stopped = true;
      disposal = (async () => {
        clearTimeout(reconnectTimer);
        clearTimeout(probeTimer);
        clearInterval(keepAlive);
        await discovery?.dispose();
        await discoveryTask?.catch(() => {});
        for (const remove of listeners.splice(0)) remove();
        for (const action of actions.values()) action.controller.abort(new BrowserActionError(
          "EXTENSION_OFFLINE", "The plugin connection stopped.",
          { dispatched: action.dispatched, effect: action.dispatched ? "unknown" : "none" }));
        // Lease admission/closure and Ready persistence may have yielded before
        // stopped became visible. Let those already-admitted handlers settle
        // before taking the final live-Lease snapshot.
        while (receivingMessages.size) await Promise.allSettled([...receivingMessages]);
        const results = await Promise.allSettled([...leases.values()].map(closeLease));
        // Disconnection cleanup may already have left the live lease map while
        // its durable receipt is still being written. Join every such write
        // before a settings controller can archive/reset the old scope.
        while (closingLeases.size) await Promise.allSettled([...closingLeases.values()]);
        const failed = results.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
        await leaseReceiptPersistence;
        await router.dispose();
        if (socket && socket.readyState !== Socket.CLOSED) socket.close(1000, "plugin stopped");
        ready = undefined;
        status("offline");
        inbox.discard();
        await chrome.alarms?.clear?.("nexum-browser-connect");
      })();
      try { return await disposal; } catch (cause) { disposal = undefined; throw cause; }
    },
  };
  return Object.freeze(api);
}
