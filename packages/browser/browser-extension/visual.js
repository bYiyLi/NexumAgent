import { requireValue } from "./errors.js";
import { pointerMotion } from "./pointer-path.js";

export const visualStyles = `[data-nexum-visual-layer="v1"]{position:fixed!important;left:0!important;top:0!important;width:24px!important;height:24px!important;z-index:2147483647!important;pointer-events:none!important;user-select:none!important;filter:drop-shadow(0 0 6px #3b82f6)!important;opacity:1;transition:opacity 120ms linear!important}[data-nexum-visual-layer="v1"][data-nexum-visual-state="thinking"]{animation:nexum-browser-thinking 1800ms ease-in-out infinite}@keyframes nexum-browser-thinking{0%,100%{opacity:0.85}50%{opacity:1}} [data-nexum-visual-layer="v1"] *{pointer-events:none!important}[data-nexum-visual-layer="v1"] svg{transition:transform 90ms ease!important;transform-origin:4px 4px!important}[data-nexum-visual-layer="v1"][data-nexum-visual-state="pressing"] svg,[data-nexum-visual-layer="v1"][data-nexum-visual-state="drag"] svg{transform:scale(.88)!important}[data-nexum-visual-layer="v1"][data-nexum-visual-state="typing"]::after{content:"";position:absolute;left:20px;top:3px;height:15px;width:2px;border:1px solid white;background:#2563eb;box-shadow:0 0 5px #3b82f6}[data-nexum-visual-layer="v1"][data-nexum-visual-state="hover"]{filter:drop-shadow(0 0 10px #60a5fa)!important}[data-nexum-visual-layer="v1"][data-nexum-visual-state="click-confirmed"]::before,[data-nexum-visual-layer="v1"][data-nexum-visual-state="effect-confirmed"]::before{content:"";position:absolute;left:-8px;top:-8px;width:20px;height:20px;border:2px solid #3b82f6;border-radius:50%;animation:nexum-browser-click 380ms ease-out forwards}@keyframes nexum-browser-click{from{transform:scale(.3);opacity:.9}to{transform:scale(1.8);opacity:0}}@media print{[data-nexum-visual-layer="v1"]{display:none!important}}@media(prefers-reduced-motion:reduce){[data-nexum-visual-layer="v1"]{transition:none!important;animation:none!important}}`;

/** Self-contained native isolated-world function; no module closure crosses executeScript. */
export async function visualPage(input) {
  const slot = Symbol.for("nexum.browser.visual.v1");
  const now = Date.now();
  // A managed tab remains visually identifiable after its control lease ends.
  // Only the live cursor animation is owned by the lease.
  const state = (globalThis[slot] ??= {
    current: null,
    pinned: null,
    closed: new Map(),
  });
  // An updated worker can encounter tombstones left by the previous build.
  // Preserve them for the maximum native dispatch window, then release them.
  if (state.closed instanceof Set)
    state.closed = new Map(
      [...state.closed].map((token) => [token, now + 250]),
    );
  for (const [closedToken, deadline] of state.closed)
    if (now >= deadline) state.closed.delete(closedToken);
  const operationKey = (token, operationId) => typeof operationId === "string"
    ? `operation:${JSON.stringify([token, operationId])}` : undefined;
  const freezeCurrent = (closeToken = true) => {
    const previous = state.current;
    if (previous) {
      const closed = closeToken ? previous.token : operationKey(previous.token, previous.operationId);
      if (closed !== undefined) state.closed.set(closed, Math.max(Date.now() + 250,
        previous.maxDeadline ?? 0, state.closed.get(closed) ?? 0));
      previous.cancelAnimation?.({ ok: false, reason: "VISUAL_TARGET_RELEASED" });
      previous.stopped = true;
      state.pinned = previous.layer ? { layer: previous.layer, icon: previous.icon,
        x: previous.x, y: previous.y, timeline: [] } : null;
      previous.layer?.setAttribute("data-nexum-visual-state", "idle");
      state.current = null;
    } else if (state.pinned) state.pinned.timeline = [];
  };
  if (!state.pageHide && typeof globalThis.addEventListener === "function") {
    // BFCache preserves this world. Resuming the page never resumes an old action.
    state.pageHide = () => freezeCurrent(false);
    globalThis.addEventListener("pagehide", state.pageHide);
  }
  const token = input.token,
    inputDeadline = Number.isFinite(input.deadline) ? input.deadline : 0;
  if (input.command === "isolate") {
    // A delayed scope cleanup must never clear a newer connection's pointer.
    if (Date.now() >= inputDeadline)
      return { ok: false, reason: "VISUAL_TARGET_RELEASED" };
    const previous = state.current;
    if (previous && (typeof input.expectedToken !== "string" ||
        previous.token !== input.expectedToken))
      return { ok: false, reason: "VISUAL_OWNER_CHANGED" };
    freezeCurrent();
    const position = state.pinned && [state.pinned.x, state.pinned.y].every(Number.isFinite)
      ? { x: state.pinned.x, y: state.pinned.y } : undefined;
    return { ok: true, ...(position ? { position } : {}) };
  }
  if (input.command === "release" || input.command === "clear") {
    if (input.command === "release")
      state.closed.set(
        token,
        Math.max(
          now + 250,
          inputDeadline,
          state.closed.get(token) ?? 0,
          state.current?.token === token ? (state.current.maxDeadline ?? 0) : 0,
        ),
      );
    if (state.current?.token === token) {
      const current = state.current;
      current.cancelAnimation?.({ ok: false, reason: "VISUAL_TARGET_RELEASED" });
      current.stopped = true;
      if (input.command === "release" && input.retain) {
        current.layer?.setAttribute("data-nexum-visual-state", "idle");
        state.pinned = {
          layer: current.layer,
          icon: current.icon,
          x: current.x,
          y: current.y,
          timeline: current.timeline,
        };
      } else {
        current.layer?.remove();
        current.icon?.remove();
      }
      state.current = null;
    }
    if (input.command === "clear") {
      state.pinned?.layer?.remove();
      state.pinned?.icon?.remove();
      state.pinned = null;
    }
    return { ok: true, position: state.pinned ? { x: state.pinned.x, y: state.pinned.y } : undefined };
  }
  if (input.command === "cancel") {
    if (state.current?.operationId === input.operationId)
      state.current.cancelAnimation?.({ ok: false, reason: "VISUAL_CANCELLED" });
    return { ok: true };
  }
  const restoring = input.command === "restore";
  if (Date.now() >= inputDeadline || (!restoring &&
      (state.closed.has(token) || state.closed.has(operationKey(token, input.operationId)))))
    return { ok: false, reason: "VISUAL_TARGET_RELEASED" };
  const session = input.target?.browserSessionId;
  if (typeof session === "string" && session.length > 0 && session.length <= 256 && !/[\0\r\n]/.test(session)) {
    state.retiredSessions ??= new Map();
    for (const [retired, deadline] of state.retiredSessions)
      if (now >= deadline) state.retiredSessions.delete(retired);
    if (state.retiredSessions.has(session))
      return { ok: false, reason: "VISUAL_TARGET_RELEASED" };
    if (state.browserSessionId !== session) {
      if (state.browserSessionId !== undefined) {
        if (state.retiredSessions.size >= 256) return { ok: false, reason: "VISUAL_BUSY" };
        // Native preparation is capped at 500ms. The original deadlines also
        // cover already admitted animations and delayed recovery commands.
        state.retiredSessions.set(state.browserSessionId, Math.max(now + 1000, state.sessionDeadline ?? 0));
      }
      if (state.browserSessionId !== undefined || !(restoring && input.recover === true))
        freezeCurrent();
      state.browserSessionId = session;
      state.sessionDeadline = inputDeadline;
    } else state.sessionDeadline = Math.max(state.sessionDeadline ?? 0, inputDeadline);
  }
  // A navigation restore may not supersede a live AI action on the same tab.
  if (restoring && state.current) {
    if (!input.recover) return { ok: true, active: true };
    state.current.cancelAnimation?.({ ok: false, reason: "VISUAL_TARGET_RELEASED" });
    state.current.layer?.setAttribute("data-nexum-visual-state", "idle");
    state.pinned = { layer: state.current.layer, icon: state.current.icon,
      x: state.current.x, y: state.current.y, timeline: state.current.timeline };
    state.current = null;
  }
  if (state.current?.token !== token) {
    if (state.current) {
      state.current.cancelAnimation?.({ ok: false, reason: "VISUAL_MOVE_SUPERSEDED" });
      state.current.stopped = true;
      state.current.layer?.remove();
      state.current.icon?.remove();
    }
    const pinned = state.pinned;
    state.pinned = null;
    state.current = {
      token,
      sequence: -1,
      x: pinned?.x ?? input.position?.x ?? 32,
      y: pinned?.y ?? input.position?.y ?? 72,
      stopped: false,
      maxDeadline: inputDeadline,
      layer: pinned?.layer,
      icon: pinned?.icon,
      timeline: pinned?.timeline ?? [],
    };
  }
  const current = state.current;
  const track = (phase) => {
    current.timeline ??= [];
    current.timeline.push({ phase, x: current.x, y: current.y, at: Date.now() });
    if (current.timeline.length > 64) current.timeline.shift();
  };
  current.maxDeadline = Math.max(current.maxDeadline ?? 0, inputDeadline, input.animationDeadline ?? 0);
  const valid = () =>
    state.current === current &&
    !current.stopped &&
    (restoring || !state.closed.has(token)) &&
    Date.now() < (input.animationDeadline ?? input.deadline);
  const icon = async (mode) => {
    if (!current.original)
      current.original = (async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        const original = [
          ...document.querySelectorAll('link[rel~="icon"]'),
        ].find((link) => !link.hasAttribute("data-nexum-visual-icon"));
        let image;
        if (original?.href) {
          const stop = new AbortController(),
            timer = setTimeout(() => stop.abort(), 100);
          let reader;
          try {
            const response = await fetch(original.href, {
              credentials: "omit",
              mode: "cors",
              redirect: "error",
              referrerPolicy: "no-referrer",
              signal: stop.signal,
            });
            if (!response.ok || !response.body) throw Error("icon unavailable");
            reader = response.body.getReader();
            const chunks = [];
            let count = 0;
            while (true) {
              const part = await reader.read();
              if (part.done) break;
              count += part.value.byteLength;
              if (count > 65536) throw Error("icon budget");
              chunks.push(part.value);
            }
            image = await createImageBitmap(
              new Blob(chunks, {
                type: response.headers.get("content-type") || "image/png",
              }),
              { resizeWidth: 32, resizeHeight: 32 },
            );
            if (image.width > 4096 || image.height > 4096)
              throw Error("icon dimensions");
            ctx.drawImage(image, 0, 0, 32, 32);
          } catch {
            ctx.fillStyle = "#e2e8f0";
            ctx.beginPath();
            ctx.arc(16, 16, 13, 0, Math.PI * 2);
            ctx.fill();
          } finally {
            clearTimeout(timer);
            image?.close?.();
            if (reader) {
              try {
                await reader.cancel();
              } catch {}
              reader.releaseLock();
            }
          }
        } else {
          ctx.fillStyle = "#e2e8f0";
          ctx.beginPath();
          ctx.arc(16, 16, 13, 0, Math.PI * 2);
          ctx.fill();
        }
        return canvas;
      })();
    const original = await current.original;
    if (!original || !valid()) return false;
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    ctx.globalAlpha = mode === "active" ? 0.45 : 1;
    ctx.drawImage(original, 0, 0, 32, 32);
    ctx.globalAlpha = 1;
    if (mode === "active") {
      ctx.fillStyle = "#2563eb";
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(9, 5);
      ctx.lineTo(25, 18);
      ctx.lineTo(18, 19);
      ctx.lineTo(21, 27);
      ctx.lineTo(16, 29);
      ctx.lineTo(13, 21);
      ctx.lineTo(8, 26);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillStyle = "#2563eb";
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(25, 25, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (!current.icon) {
      current.icon = document.createElement("link");
      current.icon.rel = "icon";
      current.icon.setAttribute("data-nexum-visual-icon", "v1");
      (document.head || document.documentElement).append(current.icon);
    }
    current.icon.type = "image/png";
    current.icon.href = canvas.toDataURL("image/png");
    return true;
  };
  const ensureLayer = () => {
    if (current.layer) return current.layer;
    const layer = document.createElement("div");
    layer.setAttribute("data-nexum-visual-layer", "v1");
    layer.setAttribute("aria-hidden", "true");
    layer.setAttribute("role", "presentation");
    layer.style.pointerEvents = "none";
    layer.style.opacity = "0";
    layer.innerHTML =
      '<svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 2L21 14L13.5 15.5L17 22L12.5 24L9.5 17L3 22Z" fill="#2563eb" stroke="white" stroke-width="1.4"/></svg>';
    document.documentElement.append(layer);
    layer.getBoundingClientRect?.();
    layer.style.opacity = "1";
    layer.style.transform = `translate3d(${current.x}px,${current.y}px,0)`;
    current.layer = layer;
    return layer;
  };
  if (input.command === "active" || input.command === "result" || restoring) {
    if (input.command === "active" && current.operationId !== input.operationId) {
      current.cancelAnimation?.({ ok: false, reason: "VISUAL_MOVE_SUPERSEDED" });
      current.operationId = input.operationId;
    }
    const result = await icon(input.command === "active" ? "active" : "result");
    if (state.current !== current || current.stopped || !valid())
      return { ok: false, reason: "VISUAL_TARGET_RELEASED" };
    const layer = ensureLayer();
    layer.setAttribute(
      "data-nexum-visual-state",
      input.command === "active" ? "thinking" : "idle",
    );
    if (restoring) {
      current.stopped = true;
      state.pinned = { layer, icon: current.icon, x: current.x, y: current.y, timeline: current.timeline };
      state.current = null;
    }
    return { ok: result };
  }
  if (input.command === "settle" && valid()) {
    if (current.operationId !== input.operationId) return { ok: true, stale: true };
    return current.animation ? await current.animation :
      { ok: true, arrived: true, position: { x: current.x, y: current.y } };
  }
  if (input.command === "feedback" && valid()) {
    const phases = ["aiming", "pressing", "released", "click-confirmed", "effect-confirmed", "typing", "hover", "drag"];
    if (!phases.includes(input.phase)) return { ok: false, reason: "VISUAL_UNAVAILABLE" };
    // Feedback is driven by actual input receipts. A moving pointer carries
    // the latest phase on arrival instead of showing success at a wrong point.
    if (current.operationId && current.operationId !== input.operationId)
      return { ok: true, stale: true };
    current.phase = input.phase;
    current.operationId = input.operationId;
    if (!current.cancelAnimation) ensureLayer().setAttribute("data-nexum-visual-state", input.phase);
    track(input.phase);
    return { ok: true, position: { x: current.x, y: current.y } };
  }
  if (input.command !== "move" || !valid())
    return { ok: false, reason: "VISUAL_UNAVAILABLE" };
  if (input.moveSequence <= current.sequence) return { ok: true, stale: true };
  current.cancelAnimation?.({ ok: false, reason: "VISUAL_MOVE_SUPERSEDED" });
  delete current.animation;
  current.sequence = input.moveSequence;
  if (current.trajectoryOperationId !== input.operationId) {
    current.timeline = [];
    current.trajectoryOperationId = input.operationId;
  }
  current.operationId = input.operationId;
  current.phase = input.phase === "moving" ? "aiming" : input.phase ?? "aiming";
  const sequence = current.sequence;
  const layer = ensureLayer();
  layer.setAttribute("data-nexum-visual-state", "moving");
  const startX = current.x;
  const startY = current.y;
  const dx = input.point.x - startX;
  const dy = input.point.y - startY;
  const distance = Math.hypot(dx, dy);
  const motion = input.motion ?? { minDurationMs: 110, maxDurationMs: 420, maxBend: 18 };
  const duration = input.nativeStep === true ||
    globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
    input.background === true || document.visibilityState === "hidden" || distance < 12 ? 0 :
    Math.min(motion.maxDurationMs, Math.max(motion.minDurationMs, 85 + distance * 0.35),
      Math.max(0, (input.animationDeadline ?? input.deadline) - Date.now() - 8));
  const move = (x, y) => {
    current.x = x;
    current.y = y;
    layer.style.transform = `translate3d(${x}px,${y}px,0)`;
  };
  track("moving");
  if (!duration) {
    move(input.point.x, input.point.y);
    layer.setAttribute("data-nexum-visual-state", current.phase);
    track("arrived");
    return { ok: true, arrived: true, position: { x: current.x, y: current.y } };
  }
  const started = performance.now();
  const bend = Math.min(motion.maxBend, distance * 0.08) *
    (Math.sin(startX * 0.013 + input.point.y * 0.017) < 0 ? -1 : 1);
  const completed = new Promise((resolve) => {
    let settled = false;
    let frame;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      document.removeEventListener?.("visibilitychange", onVisibility);
      if (current.cancelAnimation === finish) delete current.cancelAnimation;
      if (value.ok !== true) layer.setAttribute("data-nexum-visual-state", "thinking");
      track(value.arrived ? "arrived" : "cancelled");
      resolve({ ...value, position: { x: current.x, y: current.y } });
    };
    const onVisibility = () => {
      if (document.visibilityState !== "hidden" || settled) return;
      if (valid() && current.sequence === sequence) {
        move(input.point.x, input.point.y);
        layer.setAttribute("data-nexum-visual-state", current.phase);
        finish({ ok: true, arrived: true });
      } else finish({ ok: false, reason: "VISUAL_MOVE_SUPERSEDED" });
    };
    current.cancelAnimation = finish;
    document.addEventListener?.("visibilitychange", onVisibility);
    const step = () => {
      if (settled) return;
      if (!valid() || current.sequence !== sequence) {
        finish({ ok: false, reason: "VISUAL_MOVE_SUPERSEDED" });
        return;
      }
      const progress = Math.min(1, (performance.now() - started) / duration);
      let ease = progress * progress * (3 - 2 * progress);
      let arc = Math.sin(Math.PI * progress);
      if (motion.samples) {
        const index = progress * (motion.samples.length - 1);
        const low = Math.floor(index);
        const left = motion.samples[low];
        const right = motion.samples[Math.min(low + 1, motion.samples.length - 1)];
        ease = left[0] + (right[0] - left[0]) * (index - low);
        arc = left[1] + (right[1] - left[1]) * (index - low);
      }
      move(startX + dx * ease - (dy / distance) * arc * bend,
        startY + dy * ease + (dx / distance) * arc * bend);
      if (progress === 1) {
        move(input.point.x, input.point.y);
        layer.setAttribute("data-nexum-visual-state", current.phase);
        finish({ ok: true, arrived: true });
      } else frame = requestAnimationFrame(step);
    };
    timer = setTimeout(() => finish({ ok: false, reason: "VISUAL_TIMEOUT" }),
      Math.max(1, Math.min(duration + 80, (input.animationDeadline ?? input.deadline) - Date.now())));
    frame = requestAnimationFrame(step);
  });
  current.animation = completed;
  if (input.waitForArrival === false) {
    void completed;
    return { ok: true, started: true, position: { x: current.x, y: current.y } };
  }
  return await completed;
}

const id = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 256 &&
  !/[\0\r\n]/.test(value);
const nativeId = (value) => {
  requireValue(
    typeof value === "string" &&
      /^[0-9]+$/.test(value) &&
      Number.isSafeInteger(Number(value)),
    "INVALID_TARGET",
  );
  return Number(value);
};
const key = (value) =>
  JSON.stringify([
    value.leaseId,
    value.target.browserSessionId,
    value.target.tabId,
    value.target.controlEpoch ?? null,
  ]);
const identity = (value) => ({ ...value.target });
function current(value) {
  value.signal?.throwIfAborted();
  requireValue(
    Number.isFinite(value.deadline) && Date.now() < value.deadline,
    "TIMEOUT",
    "The native visual preparation deadline expired.",
  );
}

/** Cold optional UI controller. Decorative failures never replay a business operation. */
export function createVisualController(
  chrome,
  { emit = () => {}, persist = async () => {} } = {},
) {
  let started = false,
    stopped = false,
    browserSessionId,
    disposal,
    isolation;
  const records = new Map(),
    groups = new Map(),
    names = new Map(),
    markers = new Map(),
    staticPositions = new Map(),
    manualLayout = new Set(),
    groupTasks = new Map(),
    closedKeys = new Map(),
    styles = new Map(),
    listeners = [],
    tasks = new Set(),
    taskTokens = new Map(),
    visualCommands = new Map(),
    wakeups = new Set();
  let persistence = Promise.resolve();
  const timeout = (deadline, callback) => {
    const duration = Math.max(1, deadline - Date.now()),
      due = performance.now() + duration;
    const cancel = () => {
      clearTimeout(timer);
      wakeups.delete(wake);
    };
    const fire = () => {
      cancel();
      callback();
    };
    const wake = () => {
      if (performance.now() >= due) fire();
    };
    const timer = setTimeout(fire, duration);
    wakeups.add(wake);
    return cancel;
  };
  const save = () => {
    const snapshot = [...markers.values()].map((value) => ({
      ...value,
      target: { ...value.target },
    }));
    // Explicitly managed tabs may not yet have a visual marker. Persist only
    // their native identity, not a fabricated marker or control receipt.
    if (browserSessionId !== undefined)
      for (const tabId of manualLayout)
        if (!markers.has(tabId))
          snapshot.push({ browserSessionId, tabId, manualLayout: true, layoutOnly: true });
    const task = persistence.catch(() => {}).then(() => persist(snapshot));
    persistence = task;
    return task;
  };
  const notice = (ctx, reason) => {
    try {
      emit({
        type: "event",
        event: "visual_degraded",
        leaseId: ctx.leaseId,
        runId: ctx.runId,
        operationId: ctx.operationId,
        target: identity(ctx),
        reason,
      });
    } catch {}
  };
  const observe = (task, token) => {
    tasks.add(task);
    if (token !== undefined) taskTokens.set(task, token);
    void task
      .finally(() => {
        tasks.delete(task);
        taskTokens.delete(task);
      })
      .catch(() => {});
    return task;
  };
  const settled = async (token) => {
    while (true) {
      const pending = [...tasks].filter(
        (task) => token === undefined || taskTokens.get(task) === token,
      );
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  };
  const assertCtx = (ctx) => {
    requireValue(
      !stopped &&
        id(ctx.leaseId) &&
        id(ctx.runId) &&
        id(ctx.operationId) &&
        ctx.target &&
        id(ctx.target.browserSessionId) &&
        id(ctx.target.tabId),
      "INVALID_TARGET",
      "Native visual state needs its actual run and target.",
    );
    current(ctx);
    requireValue(
      !(closedKeys.get(key(ctx)) > Date.now()),
      "STALE_REF",
      "This visual control identity was released.",
    );
    if (browserSessionId !== undefined)
      requireValue(
        ctx.target.browserSessionId === browserSessionId,
        "STALE_REF",
      );
  };
  const page = async (record, command, ctx, extra = {}) => {
    const cleanup = command === "release" || command === "clear" || command === "cancel" || command === "isolate";
    const restoring = command === "restore";
    const marker = markers.get(record.tabId),
      passive =
        command === "result" &&
        marker?.documentId === record.documentId &&
        key(markerCtx(marker)) === record.token;
    const admit = () => {
      if (passive || restoring) {
        requireValue(!stopped, "EXTENSION_OFFLINE");
        current(ctx);
      } else assertCtx(ctx);
    };
    if (!cleanup) admit();
    if (tasks.size >= 64 && !cleanup)
      return { ok: false, reason: "VISUAL_BUSY" };
    const deadline = Math.min(ctx.deadline, Date.now() + (command === "settle" ? 500 : 250));
    const target = { tabId: record.tabId, documentIds: [record.documentId] };
    const flow = (async () => {
      // Active/result/feedback can create the cursor before its first move.
      // Install the same document's fixed overlay style before any live UI.
      if (!cleanup) {
        let style = styles.get(record.tabId);
        if (style?.documentId !== record.documentId) {
          const created = {
            documentId: record.documentId,
            promise: chrome.scripting.insertCSS({ target, css: visualStyles }),
          };
          styles.set(record.tabId, created);
          // A later action may retry its own visual preparation after a real
          // native rejection. Never evict a newer document's pending style.
          void created.promise.catch(() => {
            if (styles.get(record.tabId) === created)
              styles.delete(record.tabId);
          });
          style = created;
        }
        await style.promise;
      }
      if (!cleanup) admit();
      const result = await chrome.scripting.executeScript({
        target,
        world: "ISOLATED",
        func: visualPage,
        args: [
          command === "isolate" ? { command, deadline,
            ...(record.token ? { expectedToken: record.token } : {}) } : {
            command,
            token: record.token,
            runId: ctx.runId ?? record.runId,
            operationId: ctx.operationId ?? record.operationId,
            target: ctx.target ? { ...ctx.target } : record.target,
            deadline,
            ...extra,
          },
        ],
      });
      return result.length === 1 && result[0]?.result
        ? result[0].result
        : { ok: false, reason: "VISUAL_UNAVAILABLE" };
    })();
    observe(flow, record.token);
    let cancelTimer, onAbort;
    const bounded = new Promise((resolve) => {
      cancelTimer = timeout(deadline, () =>
        resolve({ ok: false, reason: "VISUAL_TIMEOUT" }),
      );
      onAbort = () => resolve({ ok: false, reason: "VISUAL_CANCELLED" });
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      if (ctx.signal?.aborted) onAbort();
    });
    try {
      return await Promise.race([flow, bounded]);
    } catch {
      return { ok: false, reason: "VISUAL_UNAVAILABLE" };
    } finally {
      cancelTimer();
      ctx.signal?.removeEventListener("abort", onAbort);
    }
  };
  const queueVisual = (ctx, perform) => {
    const token = key(ctx);
    if (tasks.size >= 64) {
      notice(ctx, "VISUAL_BUSY");
      return Promise.resolve({ degraded: true });
    }
    const task = (visualCommands.get(token) ?? Promise.resolve()).catch(() => {}).then(() => {
      assertCtx(ctx);
      const record = records.get(token);
      if (record && record.operationId !== ctx.operationId) return { degraded: true };
      return perform();
    });
    visualCommands.set(token, task);
    observe(task, token);
    void task.finally(() => {
      if (visualCommands.get(token) === task) visualCommands.delete(token);
    }).catch(() => {});
    return task;
  };
  const getRecord = async (ctx) => {
    assertCtx(ctx);
    const token = key(ctx),
      existing = records.get(token);
    for (const [entry, expires] of closedKeys)
      if (Date.now() > expires) closedKeys.delete(entry);
    requireValue(
      !closedKeys.has(token),
      "STALE_REF",
      "This visual control identity was released.",
    );
    const tabId = nativeId(ctx.target.tabId),
      frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    assertCtx(ctx);
    requireValue(
      !closedKeys.has(token),
      "STALE_REF",
      "This visual control identity was released.",
    );
    requireValue(
      id(frame?.documentId),
      "STALE_REF",
      "The actual main document is unavailable for visual feedback.",
    );
    if (existing && existing.documentId === frame.documentId) return existing;
    const record = {
      token,
      tabId,
      documentId: frame.documentId,
      target: identity(ctx),
      leaseId: ctx.leaseId,
      runId: ctx.runId,
      operationId: ctx.operationId,
      result: false,
    };
    records.set(token, record);
    return record;
  };
  const groupRaw = async (record, ctx, tab) => {
    if (ctx.createdByRun !== true) return;
    if (manualLayout.has(record.tabId) || tab.pinned) return;
    const groupKey = JSON.stringify([ctx.runId, tab.windowId]);
    let pending = groups.get(groupKey);
    if (tab.groupId >= 0 && !pending) return; // Existing user/shared groups are never adopted.
    if (!pending) {
      pending = (async () => {
        const latest = await chrome.tabs.get(record.tabId);
        assertCtx(ctx);
        if (manualLayout.has(record.tabId) || latest.pinned ||
            latest.windowId !== tab.windowId || latest.groupId >= 0) return null;
        const groupId = await chrome.tabs.group({
          tabIds: [record.tabId],
          createProperties: { windowId: latest.windowId },
        });
        record.groupId = groupId;
        try {
          assertCtx(ctx);
        } catch (cause) {
          const actual = await chrome.tabs.get(record.tabId);
          if (actual.groupId === groupId)
            await chrome.tabs.ungroup([record.tabId]);
          record.groupId = undefined;
          throw cause;
        }
        await chrome.tabGroups.update(groupId, {
          title: names.get(ctx.runId) || "Nexum browser",
          color: "blue",
        });
        return { id: groupId, runId: ctx.runId, windowId: latest.windowId };
      })();
      groups.set(groupKey, pending);
      void pending.catch(() => {
        if (groups.get(groupKey) === pending) groups.delete(groupKey);
      });
    }
    const owned = await pending;
    if (groups.get(groupKey) !== pending) return;
    if (!owned) { groups.delete(groupKey); return; }
    // Chrome may move a whole group to another window, or remove it when
    // its last tab leaves. Never join a cached ID without live window facts.
    let actualGroup;
    try {
      actualGroup = await chrome.tabGroups.get(owned.id);
    } catch {
      if (groups.get(groupKey) === pending) groups.delete(groupKey);
      return;
    }
    const latest = await chrome.tabs.get(record.tabId);
    assertCtx(ctx);
    if (actualGroup.windowId !== owned.windowId) {
      if (groups.get(groupKey) === pending) groups.delete(groupKey);
      return;
    }
    if (manualLayout.has(record.tabId) || latest.pinned ||
        groups.get(groupKey) !== pending || latest.windowId !== owned.windowId) return;
    if (latest.groupId < 0)
      await chrome.tabs.group({ tabIds: [record.tabId], groupId: owned.id });
    if (latest.groupId < 0 || latest.groupId === owned.id)
      record.groupId = owned.id;
  };
  const group = (record, ctx, tab) => {
    const task = groupRaw(record, ctx, tab);
    groupTasks.set(task, tab.windowId);
    void task.finally(() => groupTasks.delete(task)).catch(() => {});
    return task;
  };
  // Called before an explicit native layout mutation. Fence the affected
  // tabs and discard cached groups in their windows, then join group writes
  // already issued there. Passive page markers remain independent.
  const preserveLayout = async (tabs) => {
    const windows = new Set(tabs.map(tab => Number(tab.windowId)));
    let changed = false;
    for (const tab of tabs) {
      const id = nativeId(tab.tabId);
      if (!manualLayout.has(id)) {
        manualLayout.add(id);
        changed = true;
      }
      const marker = markers.get(id);
      if (marker && !marker.manualLayout) {
        marker.manualLayout = true;
        changed = true;
      }
    }
    for (const key of groups.keys())
      if (windows.has(JSON.parse(key)[1])) groups.delete(key);
    await Promise.allSettled([...groupTasks].filter(([, windowId]) =>
      windows.has(windowId)).map(([task]) => task));
    if (changed) await save().catch(() => {});
  };
  const initialPosition = (record) => {
    const marker = markers.get(record.tabId);
    const saved = staticPositions.get(record.tabId);
    if (saved && saved.documentId !== record.documentId)
      staticPositions.delete(record.tabId);
    // Same-scope restoration owns its timeline and actual document position.
    const value = marker?.documentId === record.documentId ? marker :
      saved?.documentId === record.documentId ? saved : undefined;
    return value?.position && [value.position.x, value.position.y].every(Number.isFinite)
      ? { x: value.position.x, y: value.position.y } : undefined;
  };
  const beforeActionRaw = async (ctx) => {
    assertCtx(ctx);
    let record;
    try {
      record = await getRecord(ctx);
      record.operationId = ctx.operationId;
      const tab = await chrome.tabs.get(record.tabId);
      assertCtx(ctx);
      record.result = false;
      const position = initialPosition(record);
      // The AI-touched identity belongs to the tab, not to this run.
      markers.set(record.tabId, {
        tabId: record.tabId,
        browserSessionId: ctx.target.browserSessionId,
        documentId: record.documentId,
        target: identity(ctx),
        leaseId: ctx.leaseId,
        runId: ctx.runId,
        operationId: ctx.operationId,
        ...(position ? { position } : {}),
        ...(manualLayout.has(record.tabId) ? { manualLayout: true } : {}),
      });
      await save();
      // Grouping and the favicon use the same checked document but do not
      // depend on one another. Both must settle before a business action.
      const [result] = await Promise.all([
        page(record, "active", ctx, position ? { position } : {}),
        (async () => {
          await group(record, ctx, tab);
          assertCtx(ctx);
        })(),
      ]);
      if (!result.ok) {
        notice(ctx, result.reason || "VISUAL_UNAVAILABLE");
        return { degraded: true };
      }
      return { degraded: false };
    } catch (cause) {
      current(ctx);
      notice(ctx, "VISUAL_UNAVAILABLE");
      return { degraded: true };
    }
  };
  const bounded = async (ctx, perform) => {
    assertCtx(ctx);
    if (tasks.size >= 64) {
      notice(ctx, "VISUAL_BUSY");
      return { degraded: true };
    }
    const stop = new AbortController();
    const limited = {
      ...ctx,
      deadline: Math.min(ctx.deadline, Date.now() + 250),
      signal: ctx.signal
        ? AbortSignal.any([ctx.signal, stop.signal])
        : stop.signal,
    };
    const task = observe(
      Promise.resolve().then(() => perform(limited)),
      key(ctx),
    );
    let cancelTimer, onAbort;
    try {
      const status = await Promise.race([
        task,
        new Promise((resolve, reject) => {
          cancelTimer = timeout(limited.deadline, () =>
            resolve({ degraded: true }),
          );
          onAbort = () => reject(ctx.signal.reason);
          ctx.signal?.addEventListener("abort", onAbort, { once: true });
          if (ctx.signal?.aborted) onAbort();
        }),
      ]);
      if (status.degraded)
        stop.abort(new Error("Native visual preparation stopped waiting."));
      current(ctx);
      if (status.degraded) notice(ctx, "VISUAL_UNAVAILABLE");
      return status;
    } catch {
      current(ctx);
      notice(ctx, "VISUAL_UNAVAILABLE");
      return { degraded: true };
    } finally {
      cancelTimer?.();
      ctx.signal?.removeEventListener("abort", onAbort);
    }
  };
  const beforeAction = (ctx) => bounded(ctx, beforeActionRaw);
  // tabs.new and tabs.select are visible AI actions even if no pointer moves.
  // They should not require a CDP input attachment to leave a durable marker.
  const trackTab = (ctx) =>
    bounded(ctx, async (limited) => {
      const tabId = nativeId(ctx.target.tabId);
      const tab = await chrome.tabs.get(tabId);
      assertCtx(limited);
      const frame = await chrome.webNavigation
        .getFrame({ tabId, frameId: 0 })
        .catch(() => null);
      assertCtx(limited);
      const record = {
        tabId,
        token: key(ctx),
        documentId: frame?.documentId ?? "pending",
      };
      const position = id(frame?.documentId) ? initialPosition(record) : undefined;
      markers.set(tabId, {
        tabId,
        browserSessionId: ctx.target.browserSessionId,
        documentId: record.documentId,
        target: identity(ctx),
        leaseId: ctx.leaseId,
        runId: ctx.runId,
        operationId: ctx.operationId,
        ...(position ? { position } : {}),
        ...(manualLayout.has(tabId) ? { manualLayout: true } : {}),
      });
      await save();
      await group(record, limited, tab);
      if (id(frame?.documentId)) {
        const restored = await page(record, "restore", limited, position ? { position } : {});
        if (!restored.ok) notice(ctx, restored.reason || "VISUAL_UNAVAILABLE");
      }
      return { degraded: false };
    });
  const beforePointer = async (ctx) => {
    assertCtx(ctx);
    requireValue(
      ctx.point &&
        Number.isFinite(ctx.point.x) &&
        Number.isFinite(ctx.point.y) &&
        Math.abs(ctx.point.x) <= 1000000 &&
        Math.abs(ctx.point.y) <= 1000000 &&
        Number.isSafeInteger(ctx.moveSequence) &&
        ctx.moveSequence >= 0,
      "INVALID_ARGUMENT",
    );
    const perform = async (limited) => {
      const status =
        (ctx.visualPrepared === true || ctx.wait === false) &&
        records.has(key(ctx))
          ? { degraded: false }
          : await beforeActionRaw(limited);
      const record = records.get(key(ctx));
      if (!record) return { degraded: true };
      record.operationId = ctx.operationId;
      record.cancelOnAbort?.();
      const onAbort = () => {
        void page(record, "cancel", { ...ctx, signal: undefined, deadline: Date.now() + 250 })
          .catch(() => notice(ctx, "VISUAL_UNAVAILABLE"));
      };
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      record.cancelOnAbort = () => ctx.signal?.removeEventListener("abort", onAbort);
      const tab = await chrome.tabs.get(record.tabId);
      const result = await page(record, "move", limited, {
        background: ctx.background === true || tab.active === false,
        point: { x: ctx.point.x, y: ctx.point.y },
        moveSequence: ctx.moveSequence,
        // The page animates from its last rendered location independently
        // of the acknowledgements and position of native pointer input.
        animationDeadline: ctx.deadline,
        waitForArrival: ctx.wait !== false,
        motion: pointerMotion,
        phase: ctx.phase,
      });
      if (!result.ok) notice(ctx, result.reason || "VISUAL_UNAVAILABLE");
      return { degraded: status.degraded || !result.ok };
    };
    const pending = queueVisual(ctx, () => bounded(ctx, perform));
    if (ctx.wait === false) {
      void pending.catch(() => notice(ctx, "VISUAL_UNAVAILABLE"));
      return { degraded: false };
    }
    return await pending;
  };
  const feedback = async (ctx, { phase }) => {
    assertCtx(ctx);
    const record = records.get(key(ctx));
    if (!record) return { degraded: true };
    void queueVisual(ctx, async () => {
      const result = await page(record, "feedback", ctx, { phase });
      if (!result.ok) notice(ctx, result.reason || "VISUAL_UNAVAILABLE");
      return { degraded: !result.ok };
    }).catch(() => notice(ctx, "VISUAL_UNAVAILABLE"));
    return { degraded: false };
  };
  const afterAction = async (ctx) => {
    const limited = { ...ctx, deadline: Math.min(ctx.deadline, Date.now() + 500) };
    let cancelTimer;
    let onAbort;
    try {
      const pending = queueVisual(limited, async () => {
        const record = records.get(key(ctx));
        if (!record) return { degraded: true };
        const result = await page(record, "settle", limited);
        if (!result.ok) notice(ctx, result.reason || "VISUAL_UNAVAILABLE");
        return { degraded: !result.ok };
      });
      const deadline = new Promise((resolve) => {
        const degraded = () => {
          notice(ctx, "VISUAL_UNAVAILABLE");
          resolve({ degraded: true });
        };
        cancelTimer = timeout(limited.deadline, degraded);
        onAbort = degraded;
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
        if (ctx.signal?.aborted) onAbort();
      });
      return await Promise.race([pending, deadline]);
    } catch {
      notice(ctx, "VISUAL_UNAVAILABLE");
      return { degraded: true };
    } finally {
      cancelTimer?.();
      ctx.signal?.removeEventListener("abort", onAbort);
    }
  };
  const markDeliverable = async (ctx) => {
    assertCtx(ctx);
    try {
      requireValue(
        markers.has(nativeId(ctx.target.tabId)) || markers.size < 256,
        "QUEUE_FULL",
        "The visual result marker budget is full.",
        "visual_marker_limit",
      );
      const record = await getRecord(ctx);
      const position = initialPosition(record);
      const result = await page(record, "result", ctx, position ? { position } : {});
      assertCtx(ctx);
      if (!result.ok) {
        notice(ctx, result.reason || "VISUAL_UNAVAILABLE");
        return { degraded: true };
      }
      record.result = true;
      markers.set(record.tabId, {
        tabId: record.tabId,
        browserSessionId: ctx.target.browserSessionId,
        documentId: record.documentId,
        target: identity(ctx),
        leaseId: ctx.leaseId,
        runId: ctx.runId,
        operationId: ctx.operationId,
        ...(position ? { position } : {}),
        ...(manualLayout.has(record.tabId) ? { manualLayout: true } : {}),
      });
      await save();
      return { degraded: false };
    } catch {
      current(ctx);
      notice(ctx, "VISUAL_UNAVAILABLE");
      return { degraded: true };
    }
  };
  const forgetRun = (runId) => {
    if ([...records.values()].some((record) => record.runId === runId)) return;
    names.delete(runId);
    for (const groupKey of groups.keys())
      if (JSON.parse(groupKey)[0] === runId) groups.delete(groupKey);
  };
  const releaseTab = async (ctx) => {
    const token = key(ctx);
    if (ctx.result === true && !(closedKeys.get(token) > Date.now()))
      await markDeliverable(ctx);
    closedKeys.set(token, Number.POSITIVE_INFINITY);
    const running = records.get(token);
    running?.cancelOnAbort?.();
    if (running) await page(running, "cancel", { ...ctx, signal: undefined, deadline: Date.now() + 250 });
    await settled(token);
    const record = records.get(token);
    if (!record) {
      closedKeys.set(token, Date.now() + 1000);
      return { degraded: false };
    }
    // Close the input identity, but leave its passive pointer and favicon
    // on any tab the AI has actually touched.
    const retained = markers.has(record.tabId);
    record.cancelOnAbort?.();
    const status = await page(
      record,
      "release",
      { ...ctx, deadline: Date.now() + 250, signal: undefined },
      { retain: retained },
    );
    if (status.position && markers.get(record.tabId)?.documentId === record.documentId) {
      markers.get(record.tabId).position = status.position;
      await save();
    }
    await settled(token);
    records.delete(token);
    closedKeys.set(token, Date.now() + 1000);
    const styled = styles.get(record.tabId);
    if (!retained && styled?.documentId === record.documentId) {
      styles.delete(record.tabId);
      try {
        await chrome.scripting.removeCSS({
          target: { tabId: record.tabId, documentIds: [record.documentId] },
          css: visualStyles,
        });
      } catch {
        notice(ctx, "VISUAL_UNAVAILABLE");
      }
    }
    if (!retained && record.groupId !== undefined)
      try {
        const tab = await chrome.tabs.get(record.tabId);
        if (tab.groupId === record.groupId)
          await chrome.tabs.ungroup([record.tabId]);
      } catch {
        notice(ctx, "VISUAL_GROUP_UNAVAILABLE");
      }
    forgetRun(record.runId);
    return { degraded: !status.ok };
  };
  const nameSession = async (ctx) => {
    requireValue(
      !stopped &&
        id(ctx.runId) &&
        id(ctx.leaseId) &&
        id(ctx.operationId) &&
        ctx.target &&
        id(ctx.target.browserSessionId),
      "INVALID_TARGET",
    );
    requireValue(
      typeof ctx.name === "string" &&
        ctx.name.trim().length > 0 &&
        ctx.name.length <= 120 &&
        !/[\0\r\n]/.test(ctx.name),
      "INVALID_ARGUMENT",
    );
    current(ctx);
    names.set(ctx.runId, ctx.name.trim());
    let degraded = false;
    for (const [groupKey, pending] of groups)
      try {
        const value = await pending;
        if (value?.runId === ctx.runId && groups.get(groupKey) === pending) {
          const actual = await chrome.tabGroups.get(value.id);
          if (groups.get(groupKey) !== pending || actual.windowId !== value.windowId) continue;
          const task = chrome.tabGroups.update(value.id, {
            title: ctx.name.trim(),
            color: "blue",
          });
          groupTasks.set(task, value.windowId);
          try { await task; } finally { groupTasks.delete(task); }
        }
      } catch {
        degraded = true;
        notice(ctx, "VISUAL_GROUP_UNAVAILABLE");
      }
    for (const target of ctx.targets ?? [])
      await beforeAction({ ...ctx, target });
    return { degraded };
  };
  const markerCtx = (marker) => ({
    leaseId: marker.leaseId,
    runId: marker.runId,
    operationId: marker.operationId,
    target: marker.target,
    deadline: Date.now() + 250,
  });
  const start = async ({
    browserSessionId: session,
    markers: saved = [],
  } = {}) => {
    requireValue(!stopped, "EXTENSION_OFFLINE");
    if (started) return;
    started = true;
    browserSessionId = session;
    const listen = (event, fn) => {
      if (event?.addListener) {
        event.addListener(fn);
        listeners.push(() => event.removeListener(fn));
      }
    };
    // User switching tabs must not erase the AI-touched indicator.
    listen(chrome.tabs.onRemoved, (tabId) => {
      markers.delete(tabId);
      staticPositions.delete(tabId);
      manualLayout.delete(tabId);
      for (const [token, record] of records)
        if (record.tabId === tabId) records.delete(token);
      void save().catch(() => {});
    });
    listen(chrome.tabs.onUpdated, (tabId, change) => {
      if (change.status !== "complete") return;
      const marker = markers.get(tabId);
      if (!marker) return;
      void observe(
        (async () => {
          const frame = await chrome.webNavigation.getFrame({
            tabId,
            frameId: 0,
          });
          if (stopped || markers.get(tabId) !== marker) return;
          if (!id(frame?.documentId)) return;
          if (marker.documentId !== frame.documentId) delete marker.position;
          marker.documentId = frame.documentId;
          marker.target = { ...marker.target };
          delete marker.target.pageVersion;
          await page(
            {
              tabId,
              documentId: marker.documentId,
              token: key(markerCtx(marker)),
            },
            "restore",
            markerCtx(marker),
          );
          await save();
        })(),
        key(markerCtx(marker)),
      ).catch(() => {});
    });
    if (session !== undefined)
      for (const value of saved.slice(0, 256)) {
        if (value?.layoutOnly === true && value.manualLayout === true &&
            value.browserSessionId === session && Number.isSafeInteger(value.tabId) &&
            value.tabId >= 0) {
          try {
            await chrome.tabs.get(value.tabId);
            if (stopped) return;
            manualLayout.add(value.tabId);
          } catch {}
          continue;
        }
        if (
          value &&
          value.browserSessionId === session &&
          value.target?.browserSessionId === session &&
          id(value.documentId) &&
          id(value.target?.tabId) &&
          id(value.leaseId) &&
          id(value.runId) &&
          id(value.operationId)
        ) {
          try {
            const tabId = nativeId(value.target.tabId);
            await chrome.tabs.get(tabId); // A closed tab must never be restored.
            if (stopped) return;
            const marker = {
              ...value,
              tabId,
              target: { ...value.target },
            };
            markers.set(tabId, marker);
            if (marker.manualLayout === true) manualLayout.add(tabId);
            const frame = await observe(
              chrome.webNavigation.getFrame({ tabId, frameId: 0 }),
              key(markerCtx(marker)),
            );
            if (stopped) return;
            if (!id(frame?.documentId)) continue;
            if (marker.documentId !== frame.documentId) delete marker.position;
            marker.documentId = frame.documentId;
            await page(
              {
                tabId,
                documentId: marker.documentId,
                token: key(markerCtx(marker)),
              },
              "restore",
              markerCtx(marker),
              { recover: true, position: marker.position &&
                [marker.position.x, marker.position.y].every(Number.isFinite) ? marker.position : undefined },
            );
          } catch {}
        }
      }
  };
  const dispose = () => {
    if (disposal) return disposal;
    stopped = true;
    for (const remove of listeners.splice(0)) remove();
    for (const token of [...records.keys(), ...taskTokens.values()])
      closedKeys.set(token, Number.POSITIVE_INFINITY);
    disposal = (async () => {
      await Promise.allSettled([...records.values()].map((record) => {
        record.cancelOnAbort?.();
        return page(record, "cancel", { deadline: Date.now() + 250, operationId: record.operationId });
      }));
      await settled();
      for (const record of records.values()) {
          const retained = markers.has(record.tabId);
          record.cancelOnAbort?.();
          await page(
            record,
            "release",
            { deadline: Date.now() + 250 },
            { retain: retained },
          );
          if (!retained && record.groupId !== undefined)
            try {
              const tab = await chrome.tabs.get(record.tabId);
              if (tab.groupId === record.groupId)
                await chrome.tabs.ungroup([record.tabId]);
            } catch {}
      }
      await settled();
      for (const [tabId, style] of styles) {
        if (markers.has(tabId)) continue;
        try {
          await chrome.scripting.removeCSS({
            target: { tabId, documentIds: [style.documentId] },
            css: visualStyles,
          });
        } catch {}
      }
      records.clear();
      closedKeys.clear();
      styles.clear();
      groups.clear();
      manualLayout.clear();
      names.clear();
      await persistence.catch(() => {});
    })();
    void disposal.catch(() => {});
    return disposal;
  };
  const restoreStaticPointers = (saved) => {
    requireValue(!started && !stopped, "INVALID_TARGET",
      "Static pointer positions must be restored before visual startup.");
    staticPositions.clear();
    for (const value of Array.isArray(saved) ? saved.slice(0, 256) : []) {
      if (!Number.isSafeInteger(value?.tabId) || value.tabId < 0 ||
          !id(value.documentId) || !value.position ||
          ![value.position.x, value.position.y].every(value =>
            Number.isFinite(value) && Math.abs(value) <= 1000000)) continue;
      staticPositions.set(value.tabId, { tabId: value.tabId,
        documentId: value.documentId,
        position: { x: value.position.x, y: value.position.y } });
    }
  };
  const isolatePointers = async () => {
    requireValue(stopped && disposal, "INVALID_TARGET",
      "The previous visual controller must be disposed before scope isolation.");
    if (!isolation) {
      const attempt = (async () => {
        await disposal;
        const readDocument = async (tabId) => {
          let frame;
          try { frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }); }
          catch {}
          if (id(frame?.documentId)) return frame.documentId;
          let tabs;
          try { tabs = await chrome.tabs.query({}); } catch {}
          requireValue(Array.isArray(tabs), "EXTENSION_OFFLINE",
            "The previous pointer document could not be checked.", "visual_isolation_unconfirmed");
          if (!tabs.some(tab => tab.id === tabId)) return undefined;
          requireValue(false, "EXTENSION_OFFLINE",
            "The previous pointer document could not be checked.", "visual_isolation_unconfirmed");
        };
        const result = [];
        const candidates = new Set([...markers.keys(), ...staticPositions.keys()]);
        // The output cache is bounded, but every existing marker must be isolated.
        for (const tabId of candidates) {
          const documentId = await readDocument(tabId);
          if (!documentId) continue;
          const savedMarker = markers.get(tabId), cached = staticPositions.get(tabId);
          const marker = savedMarker?.documentId === documentId ? savedMarker :
            cached?.documentId === documentId ? cached : undefined;
          if (!marker) continue;
          const status = await page({ tabId, documentId: marker.documentId,
            ...(savedMarker === marker ? { token: key(markerCtx(marker)) } : {}) },
            "isolate", { deadline: Date.now() + 250 });
          const actual = await readDocument(tabId);
          if (actual !== marker.documentId) continue;
          requireValue(status.ok, "EXTENSION_OFFLINE",
            "The previous document's pointer isolation is not confirmed.", "visual_isolation_unconfirmed");
          const position = status.position ?? initialPosition({ tabId, documentId: marker.documentId });
          if (!position || ![position.x, position.y].every(value =>
            Number.isFinite(value) && Math.abs(value) <= 1000000)) continue;
          if (result.length < 256) result.push({ tabId, documentId: marker.documentId,
            position: { x: position.x, y: position.y } });
        }
        return result;
      })();
      isolation = attempt;
      void attempt.catch(() => { if (isolation === attempt) isolation = undefined; });
    }
    return await isolation;
  };
  return Object.freeze({
    start,
    wake() {
      for (const wake of [...wakeups]) wake();
    },
    beforeAction,
    trackTab,
    preserveLayout,
    beforePointer,
    feedback,
    afterAction,
    markDeliverable,
    releaseTab,
    nameSession,
    dispose,
    isolatePointers,
    restoreStaticPointers,
  });
}
