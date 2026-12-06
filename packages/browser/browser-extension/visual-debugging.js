import { BrowserActionError, requireValue, nativeId, record } from "./errors.js";
import { requireBudget, deadlineTimer } from "./deadline.js";

const baselineByteLimit = 32 * 1024 * 1024;
const recordingByteLimit = 32 * 1024 * 1024;
const readSize = 64 * 1024;

function integer(value, fallback, minimum, maximum) {
  const actual = value ?? fallback;
  requireValue(Number.isInteger(actual) && actual >= minimum && actual <= maximum);
  return actual;
}

function sameTarget(a, b) {
  return ["bootId", "browserId", "browserSessionId", "generation", "tabId", "pageVersion", "controlEpoch"]
    .every(key => a[key] === b[key]);
}

function currentTarget(ctx) {
  return { ...ctx.router.actionResult(ctx).target };
}

function unsupported(cause) {
  return /wasn't found|method not found|not supported|not implemented|unsupported|encoding is not available/i
    .test(String(cause?.message ?? cause));
}

function noRecording(cause) {
  return /no active screen recording|no (?:screen )?recording (?:is )?in progress|screen recording is not (?:in progress|running|started)/i
    .test(String(cause?.message ?? cause));
}

function initializingReadFailure(cause) {
  const message = cause?.message ?? cause;
  if (message === "Read failed") return true;
  if (typeof message !== "string") return false;
  try {
    const native = JSON.parse(message);
    return native !== null && typeof native === "object" && !Array.isArray(native) &&
      native.code === -32000 && native.message === "Read failed";
  } catch { return false; }
}

function decodeBase64(data) {
  requireValue(typeof data === "string", "PROTOCOL_MISMATCH", "The native media stream did not return bytes.");
  const text = atob(data);
  return Uint8Array.from(text, character => character.charCodeAt(0));
}

export function validateMp4Container(bytes) {
  requireValue(bytes instanceof Uint8Array && bytes.byteLength >= 32,
    "PROTOCOL_MISMATCH", "Chrome did not return an actual MP4 container.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0, count = 0, movie = false, media = false;
  while (offset < bytes.length) {
    requireValue(offset + 8 <= bytes.length && ++count <= 100000,
      "PROTOCOL_MISMATCH", "The native MP4 contains an incomplete box.");
    const kind = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    let size = view.getUint32(offset), header = 8;
    if (size === 1) {
      requireValue(offset + 16 <= bytes.length, "PROTOCOL_MISMATCH", "The native MP4 box header is incomplete.");
      size = Number(view.getBigUint64(offset + 8)); header = 16;
    } else if (size === 0) size = bytes.length - offset;
    requireValue(Number.isSafeInteger(size) && size >= header && offset + size <= bytes.length &&
      (offset !== 0 || (kind === "ftyp" && size >= 16)),
    "PROTOCOL_MISMATCH", "The native MP4 has an invalid box boundary.");
    movie ||= kind === "moov";
    media ||= kind === "mdat" && size > header;
    offset += size;
  }
  requireValue(movie && media, "PROTOCOL_MISMATCH", "The native MP4 contains no movie metadata or encoded media.");
}

async function decodePixels(bytes) {
  requireValue(typeof OffscreenCanvas === "function" && typeof createImageBitmap === "function",
    "UNSUPPORTED", "This Chrome build cannot decode image pixels in its extension worker.");
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  try {
    requireValue(bitmap.width * bitmap.height * 4 <= baselineByteLimit,
      "OUTPUT_TOO_LARGE", "The screenshot exceeds the pixel comparison budget; request maxEdgePx explicitly.");
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    requireValue(context, "UNSUPPORTED", "Chrome did not provide an image comparison canvas.");
    context.drawImage(bitmap, 0, 0);
    return { width: bitmap.width, height: bitmap.height,
      data: context.getImageData(0, 0, bitmap.width, bitmap.height).data };
  } finally { bitmap.close(); }
}

async function encodePng(pixels) {
  const canvas = new OffscreenCanvas(pixels.width, pixels.height);
  const context = canvas.getContext("2d");
  requireValue(context, "UNSUPPORTED", "Chrome did not provide a difference-image canvas.");
  context.putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0);
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
}

/** Compares decoded RGBA pixels. No page DOM or screenshot bytes are modified. */
export function comparePixels(before, after, { threshold = 0, image = false } = {}) {
  integer(threshold, 0, 0, 255);
  requireValue(before.width === after.width && before.height === after.height,
    "INVALID_TARGET", "Screenshot dimensions differ from the captured baseline.");
  const totalPixels = before.width * before.height;
  requireValue(Number.isSafeInteger(totalPixels) && totalPixels > 0 &&
    before.data.length === totalPixels * 4 && after.data.length === totalPixels * 4,
  "PROTOCOL_MISMATCH", "The decoded screenshot has invalid pixel dimensions.");
  let changedPixels = 0;
  const pixels = image ? new Uint8ClampedArray(totalPixels * 4) : undefined;
  for (let offset = 0; offset < before.data.length; offset += 4) {
    const changed = [0, 1, 2, 3].some(channel =>
      Math.abs(before.data[offset + channel] - after.data[offset + channel]) > threshold);
    if (!changed) continue;
    changedPixels++;
    if (pixels) { pixels[offset] = 255; pixels[offset + 3] = 255; }
  }
  return { changed: changedPixels > 0, changedPixels, totalPixels,
    pixelChangeRatio: changedPixels / totalPixels,
    ...(pixels ? { pixels: { width: before.width, height: before.height, data: pixels } } : {}) };
}

/** One controller per Chrome connection. All retained data belongs to an existing Run lease. */
export function createVisualDebuggingController({ chrome, persist = async () => {},
  codec = { decode: decodePixels, png: encodePng },
  clock = () => performance.now(),
  schedule = (callback, milliseconds) => setTimeout(callback, milliseconds),
  cancelSchedule = clearTimeout,
} = {}) {
  const baselines = new Map(), recordings = new Map(), captures = new Set(), controls = new WeakMap();
  let retainedBytes = 0;
  const owned = (state, ctx) => state && state.leaseId === ctx.lease.id && sameTarget(state.target, currentTarget(ctx));
  const sendNative = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params);
  function control(lease, tabId) {
    let tabs = controls.get(lease);
    if (!tabs) { tabs = new Map(); controls.set(lease, tabs); }
    const key = String(tabId);
    if (!tabs.has(key)) tabs.set(key, { abandoned: false, stopped: Promise.withResolvers() });
    return tabs.get(key);
  }
  function assertControl(ctx) {
    requireBudget(ctx);
    requireValue(!control(ctx.lease, ctx.target.tabId).abandoned,
      "STALE_REF", "The original native visual control was detached.");
  }

  async function observeImage(ctx, task) {
    assertControl(ctx);
    let abort;
    const stopped = new Promise((_, reject) => {
      abort = () => reject(ctx.signal.reason);
      ctx.signal?.addEventListener("abort", abort, { once: true });
    });
    const expired = Promise.withResolvers();
    const timer = deadlineTimer(ctx.started + ctx.budgetMs,
      () => expired.reject(new BrowserActionError("TIMEOUT", "Image processing exceeded its method deadline.")));
    const detached = control(ctx.lease, ctx.target.tabId).stopped.promise.then(() => {
      throw new BrowserActionError("STALE_REF", "The original native visual control was detached.");
    });
    try { return await Promise.race([task, stopped, expired.promise, detached]); }
    finally { timer.clear(); ctx.signal?.removeEventListener("abort", abort); }
  }

  async function viewport(ctx) {
    assertControl(ctx);
    const metrics = await ctx.router.send(ctx, "Page.getLayoutMetrics", {});
    assertControl(ctx);
    const value = metrics.cssVisualViewport ?? metrics.visualViewport;
    const view = { scrollX: value?.pageX ?? 0, scrollY: value?.pageY ?? 0,
      width: value?.clientWidth ?? value?.width, height: value?.clientHeight ?? value?.height,
      scale: value?.scale ?? 1 };
    requireValue(Object.values(view).every(Number.isFinite) && view.width > 0 && view.height > 0,
      "INVALID_TARGET", "The target has no comparable native viewport.");
    return view;
  }

  async function pixels(ctx, options = {}) {
    requireBudget(ctx);
    const target = currentTarget(ctx), view = await viewport(ctx);
    const ratio = await ctx.router.page(ctx, { command: "devicePixelRatio" });
    assertControl(ctx);
    requireValue(Number.isFinite(ratio) && ratio > 0,
      "INVALID_TARGET", "The native screenshot pixel ratio is unavailable.");
    const scale = options.maxEdgePx === undefined ? 1 :
      Math.min(1, options.maxEdgePx / (Math.max(view.width, view.height) * ratio));
    requireValue(Math.ceil(view.width * ratio * scale) * Math.ceil(view.height * ratio * scale) * 4 <= baselineByteLimit,
      "OUTPUT_TOO_LARGE", "The screenshot exceeds the pixel comparison budget; request maxEdgePx explicitly.");
    const bytes = await ctx.router.screenshot(ctx, { quality: 100,
      ...(options.maxEdgePx === undefined ? {} : { maxEdgePx: options.maxEdgePx }) });
    assertControl(ctx);
    const decoded = await observeImage(ctx, codec.decode(bytes));
    requireBudget(ctx);
    const after = await viewport(ctx);
    requireValue(sameTarget(target, currentTarget(ctx)) && JSON.stringify(view) === JSON.stringify(after),
      "STALE_REF", "The document or viewport changed while its screenshot was captured.");
    requireValue(Number.isInteger(decoded.width) && Number.isInteger(decoded.height) &&
      decoded.width > 0 && decoded.height > 0 && decoded.data?.length === decoded.width * decoded.height * 4 &&
      decoded.data.byteLength <= baselineByteLimit,
    "OUTPUT_TOO_LARGE", "The decoded screenshot exceeds its pixel comparison budget.");
    return { target, view, ...decoded };
  }

  async function capture(ctx, options = {}) {
    record(options, ["maxEdgePx"]);
    if (options.maxEdgePx !== undefined) integer(options.maxEdgePx, undefined, 1, 16384);
    requireValue([...baselines.values(), ...captures].filter(value => value.leaseId === ctx.lease.id).length < 4,
      "QUEUE_FULL", "This Run reached its screenshot baseline count budget.", "screenshot_baseline_limit");
    const reservation = { leaseId: ctx.lease.id, tabId: ctx.target.tabId, discarded: false };
    captures.add(reservation);
    try {
      const value = await pixels(ctx, options);
      requireValue(!reservation.discarded, "STALE_REF", "The capture's original control was released.");
      requireValue(retainedBytes + value.data.byteLength <= baselineByteLimit,
        "OUTPUT_TOO_LARGE", "The retained screenshot baselines exceed their byte budget.");
      const id = `visual_${crypto.randomUUID()}`;
      baselines.set(id, { ...value, options: { ...options }, leaseId: ctx.lease.id });
      retainedBytes += value.data.byteLength;
      return { id, target: value.target, width: value.width, height: value.height,
        scrollX: value.view.scrollX, scrollY: value.view.scrollY };
    } finally { captures.delete(reservation); }
  }

  async function diff(ctx, id, options = {}) {
    record(options, ["threshold", "image"]);
    integer(options.threshold, 0, 0, 255);
    requireValue(options.image === undefined || typeof options.image === "boolean");
    const baseline = baselines.get(id);
    requireValue(owned(baseline, ctx), "STALE_REF", "The screenshot baseline belongs to another Run or document.");
    const value = await pixels(ctx, baseline.options);
    requireValue(JSON.stringify(baseline.view) === JSON.stringify(value.view),
      "INVALID_TARGET", "The viewport or scroll position differs from the captured baseline.");
    const result = comparePixels(baseline, value, options);
    const { pixels: imagePixels, ...summary } = result;
    if (!imagePixels) return summary;
    const image = await observeImage(ctx, codec.png(imagePixels));
    requireBudget(ctx);
    requireValue(baselines.get(id) === baseline && owned(baseline, ctx),
      "STALE_REF", "The document or control changed while the difference image was encoded.");
    requireValue(JSON.stringify(value.view) === JSON.stringify(await viewport(ctx)) && owned(baseline, ctx),
      "STALE_REF", "The viewport changed while the difference image was encoded.");
    return { ...summary, image, mimeType: "image/png" };
  }

  const recordingOptions = options => {
    record(options, ["durationMs", "frameRate", "maxWidth", "maxHeight", "maxBytes"]);
    return { durationMs: integer(options.durationMs, 5000, 100, 30000),
      frameRate: integer(options.frameRate, 10, 1, 30),
      maxWidth: integer(options.maxWidth, 1280, 1, 1920),
      maxHeight: integer(options.maxHeight, 720, 1, 1080),
      maxBytes: integer(options.maxBytes, 8 * 1024 * 1024, 1024, recordingByteLimit) };
  };

  async function closeHandles(state) {
    for (const handle of state.handles) {
      if (state.abandoned) return;
      await sendNative(state.tabId, "IO.close", { handle });
      if (state.abandoned) return;
      state.lease.nativeStreams?.get(state.tabId)?.delete(handle);
      state.handles.delete(handle);
      await persist();
    }
  }

  function discardBytes(state) {
    state.discard = true;
    state.discardGate.resolve();
  }

  async function observeDrain(state, task) {
    let waitTimer;
    const settled = await Promise.race([
      task.then(() => true, () => false),
      state.discardGate.promise.then(() => false),
      new Promise(resolve => { waitTimer = schedule(() => resolve(false), 2000); }),
    ]);
    cancelSchedule(waitTimer);
    if (!settled && !state.discard) {
      state.failure = new BrowserActionError("UNKNOWN_RESULT", "Recording stopped but its native byte read was not confirmed.",
        { dispatched: true, effect: "unknown" });
      discardBytes(state);
    }
  }

  async function finish(state, reason, discard = false) {
    if (discard) discardBytes(state);
    if (state.abandoned) return state;
    if (state.finishing) return state.finishing;
    const task = (async () => {
      cancelSchedule(state.timer); cancelSchedule(state.deadlineTimer);
      state.stopReason = reason;
      // Do not clear intent while an admitted native start can still arrive.
      // Navigation/release fences start delivery, then stops its actual result.
      const started = await state.startReady;
      if (state.abandoned) return state;
      if (started?.stream) await retainHandle(state, started.stream);
      if (state.abandoned) return state;
      let stopped;
      try {
        if (!state.startSkipped) stopped = await sendNative(state.tabId, "Page.stopScreenRecording", {});
        state.nativeStopped = true;
      } catch (cause) {
        if (state.abandoned) return state;
        if (noRecording(cause)) state.nativeStopped = true;
        else throw new BrowserActionError("UNKNOWN_RESULT", "Native Chrome recording stop was not confirmed.",
          { dispatched: true, effect: "unknown" });
      }
      if (state.abandoned) return state;
      if (stopped?.stream) await retainHandle(state, stopped.stream);
      if (state.abandoned) return state;
      state.lease.screenRecordingTabs?.delete(state.tabId);
      await persist();
      // Discarded read results cannot keep actual stop/IO.close waiting. A late
      // read is ignored after the confirmed stream close. A requested video
      // gets a bounded chance to settle its one pending read before final drain.
      if (!state.discard && state.pumping) await observeDrain(state, state.pumping);
      if (state.abandoned) return state;
      if (!state.discard && !state.failure) await observeDrain(state, readAvailable(state, true));
      if (state.abandoned) return state;
      await closeHandles(state);
      if (state.abandoned) return state;
      state.state = "closed";
      state.durationMs = Math.max(0, Math.round(clock() - state.started));
      if (state.discard || state.failure) { state.chunks = []; state.bytes = 0; }
      return state;
    })();
    state.finishing = task;
    void task.catch(() => { if (state.finishing === task) state.finishing = undefined; });
    return task;
  }

  async function retainHandle(state, handle) {
    if (state.abandoned) return;
    requireValue(typeof handle === "string" && handle.length > 0 && handle.length <= 1024,
      "PROTOCOL_MISMATCH", "Chrome did not return a recording stream handle.");
    state.handles.add(handle);
    (state.lease.nativeStreams ??= new Map());
    const streams = state.lease.nativeStreams.get(state.tabId) ?? new Set();
    streams.add(handle); state.lease.nativeStreams.set(state.tabId, streams);
    state.handle ??= handle;
    await persist();
  }

  async function readAvailable(state, final = false) {
    for (;;) {
      if (state.discard) return;
      const result = await sendNative(state.tabId, "IO.read", {
        handle: state.handle, offset: state.offset, size: readSize,
      });
      if (state.discard || state.state === "closed") return;
      requireValue(typeof result?.data === "string", "PROTOCOL_MISMATCH", "Chrome recording bytes are missing.");
      const bytes = result.base64Encoded ? decodeBase64(result.data) : new TextEncoder().encode(result.data);
      state.offset += bytes.byteLength;
      if (state.bytes + bytes.byteLength > state.options.maxBytes) {
        state.failure = new BrowserActionError("OUTPUT_TOO_LARGE", "The recording exceeded its explicit byte budget.");
        discardBytes(state);
        return;
      }
      if (bytes.byteLength) { state.chunks.push(bytes); state.bytes += bytes.byteLength; }
      // Native recording streams report eof at the current write position while still recording.
      if (result.eof || !bytes.byteLength) return;
      if (!final && clock() >= state.expiresAt) return;
    }
  }

  function pump(state) {
    if (state.abandoned || state.state === "closed" || state.finishing) return;
    const task = readAvailable(state).catch(cause => {
      // Chrome can publish the stream handle before its first encoded chunk
      // initializes the file. This read has no input side effect: retain the
      // same offset and retry only this bounded, known native read failure.
      // The final read after acknowledged stop must succeed or fail publicly.
      if (initializingReadFailure(cause)) return;
      state.failure = cause; discardBytes(state);
    });
    state.pumping = task;
    void task.finally(() => {
      state.pumping = undefined;
      if (state.abandoned || state.finishing) return;
      if (state.failure || clock() >= state.expiresAt) {
        void finish(state, state.failure ? "byte_budget" : "duration", !!state.failure).catch(() => {});
      } else state.timer = schedule(() => pump(state), Math.min(50, state.expiresAt - clock()));
    });
  }

  async function start(ctx, options = {}) {
    assertControl(ctx);
    const input = recordingOptions(options);
    requireBudget(ctx);
    const tabId = nativeId(ctx.target.tabId);
    requireValue(!ctx.lease.rawScreenRecording?.has(tabId) && !ctx.lease.screenRecordingTabs?.has(tabId),
      "INVALID_TARGET", "A native recording already owns this target's recording controls.");
    requireValue(![...recordings.values()].some(value => value.tabId === tabId && value.state !== "closed"),
      "INVALID_TARGET", "This Chrome target already has an active recording.");
    requireValue([...recordings.values()].filter(value => value.leaseId === ctx.lease.id).length < 2,
      "QUEUE_FULL", "This Run reached its bounded recording count.", "run_recording_limit");
    requireValue(recordings.size < 4, "QUEUE_FULL", "This Chrome connection reached its bounded recording count.", "connection_recording_limit");
    const state = { id: `recording_${crypto.randomUUID()}`, leaseId: ctx.lease.id, lease: ctx.lease,
      tabId, target: currentTarget(ctx), options: input, handles: new Set(), offset: 0, bytes: 0,
      chunks: [], state: "recording", started: clock(), expiresAt: clock() + input.durationMs,
      discardGate: Promise.withResolvers() };
    const startGate = Promise.withResolvers();
    state.startReady = startGate.promise;
    recordings.set(state.id, state);
    state.deadlineTimer = schedule(() => { void finish(state, "duration").catch(() => {}); }, input.durationMs);
    (ctx.lease.screenRecordingTabs ??= new Set()).add(tabId);
    try { await persist(); }
    catch (cause) {
      state.startSkipped = true; startGate.resolve(); cancelSchedule(state.deadlineTimer);
      ctx.lease.screenRecordingTabs.delete(tabId); recordings.delete(state.id); throw cause;
    }
    if (state.finishing || state.discard || !owned(state, ctx) || ctx.signal?.aborted) {
      state.startSkipped = true; startGate.resolve();
      await finish(state, "requested", true);
      throw new BrowserActionError("STALE_REF", "The original document was released before recording started.");
    }
    let started;
    try {
      started = await ctx.router.send(ctx, "Page.startScreenRecording", {
        audio: false, frameRate: input.frameRate, maxWidth: input.maxWidth, maxHeight: input.maxHeight,
      });
      startGate.resolve(started);
    } catch (cause) {
      if (unsupported(cause) || /Screencast is already active/i.test(String(cause?.message ?? cause))) {
        state.startSkipped = true; startGate.resolve();
        await finish(state, "requested", true); recordings.delete(state.id);
        if (!unsupported(cause)) throw new BrowserActionError("INVALID_TARGET", "A native screencast or recording is already active on this target.");
        throw new BrowserActionError("UNSUPPORTED", "This Chrome build does not support native target video recording.");
      }
      startGate.resolve();
      await finish(state, "requested", true).catch(() => {});
      throw cause;
    }
    try {
      requireValue(!state.finishing && !state.discard && owned(state, ctx),
        "STALE_REF", "The document changed while recording was starting.");
      await retainHandle(state, started?.stream);
      requireBudget(ctx);
      requireValue(!state.finishing && !state.discard && owned(state, ctx),
        "STALE_REF", "The document changed while recording was starting.");
      pump(state);
    } catch (cause) {
      await finish(state, "requested", true).catch(() => {});
      throw cause;
    }
    return { id: state.id, target: state.target, state: "recording", ...input };
  }

  async function stop(ctx, id) {
    const state = recordings.get(id);
    requireValue(owned(state, ctx), "STALE_REF", "The recording belongs to another Run or document.");
    if (state.state !== "closed") ctx.dispatched?.();
    await finish(state, "requested");
    requireBudget(ctx);
    if (state.failure) throw state.failure;
    if (state.discard) throw new BrowserActionError("UNKNOWN_RESULT", "The recording was released before its bytes were delivered.",
      { dispatched: true, effect: "unknown" });
    requireValue(state.nativeStopped && state.state === "closed", "UNKNOWN_RESULT", "Native recording cleanup is unconfirmed.");
    const bytes = new Uint8Array(state.bytes);
    let offset = 0; for (const chunk of state.chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    validateMp4Container(bytes);
    state.chunks = []; state.bytes = 0;
    recordings.delete(id);
    return { artifact: { data: bytes, name: "browser-recording.mp4", mimeType: "video/mp4" },
      mimeType: "video/mp4", bytes: bytes.length, durationMs: state.durationMs,
      // Native Chrome encoding does not report its internal dropped-frame count.
      stopReason: state.stopReason, droppedFrames: null, state: "closed" };
  }

  async function release(lease, tabId) {
    for (const capture of captures) if (capture.leaseId === lease.id &&
      (tabId === undefined || String(tabId) === capture.tabId)) capture.discarded = true;
    for (const [id, baseline] of baselines) if (baseline.leaseId === lease.id &&
      (tabId === undefined || String(tabId) === baseline.target.tabId)) {
      retainedBytes -= baseline.data.byteLength; baselines.delete(id);
    }
    for (const [id, state] of recordings) if (state.leaseId === lease.id &&
      (tabId === undefined || tabId === state.tabId)) {
      await finish(state, "requested", true);
      recordings.delete(id);
    }
    // Recovered leases can have durable native intent without this worker's
    // in-memory recorder state. The same release path must still stop it.
    for (const id of [...(lease.screenRecordingTabs ?? [])])
      if (tabId === undefined || id === tabId) await recover(lease, id);
  }

  async function recover(lease, tabId) {
    const owner = control(lease, tabId);
    if (owner.abandoned) return;
    if (!lease.screenRecordingTabs?.has(tabId)) return;
    let stopped;
    try { stopped = await sendNative(tabId, "Page.stopScreenRecording", {}); }
    catch (cause) { if (!noRecording(cause)) throw cause; }
    if (owner.abandoned) return;
    if (stopped?.stream) {
      const cleanup = { lease, tabId, handles: new Set(), get abandoned() { return owner.abandoned; } };
      await retainHandle(cleanup, stopped.stream);
      if (owner.abandoned) return;
      await closeHandles(cleanup);
    }
    if (owner.abandoned) return;
    lease.screenRecordingTabs.delete(tabId);
    await persist();
  }

  function navigation(tabId) {
    for (const capture of captures) if (capture.tabId === String(tabId)) capture.discarded = true;
    for (const [id, baseline] of baselines) if (baseline.target.tabId === String(tabId)) {
      retainedBytes -= baseline.data.byteLength; baselines.delete(id);
    }
    for (const state of recordings.values()) if (state.tabId === tabId)
      void finish(state, "requested", true).catch(() => {});
  }

  function abandon(lease, tabId) {
    const value = control(lease, tabId);
    value.abandoned = true; value.stopped.resolve();
    for (const capture of captures) if (capture.leaseId === lease.id && capture.tabId === String(tabId))
      capture.discarded = true;
    for (const [id, baseline] of baselines) if (baseline.leaseId === lease.id && baseline.target.tabId === String(tabId)) {
      retainedBytes -= baseline.data.byteLength; baselines.delete(id);
    }
    for (const [id, state] of recordings) if (state.leaseId === lease.id && state.tabId === tabId) {
      state.abandoned = true; discardBytes(state);
      cancelSchedule(state.timer); cancelSchedule(state.deadlineTimer);
      state.chunks = []; state.bytes = 0; state.state = "abandoned";
      recordings.delete(id);
    }
    // Native intent and stream identities deliberately remain on the lease:
    // external detach is loss of control, never evidence of native stop/close.
  }

  return { capture, diff, start, stop, release, recover, navigation, abandon };
}
