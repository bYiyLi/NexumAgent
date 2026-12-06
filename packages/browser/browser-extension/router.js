import { remainingBudget, requireBudget, narrowerBudget, deadlineTimer, timeoutError } from "./deadline.js";
import {
  BrowserActionError,
  requireValue,
  record,
  text,
  nativeId,
  httpUrl,
  publicUrl,
} from "./errors.js";
import { pageCommand } from "./page.js";
import { observeSemantic } from "./semantic-observation.js";
import { humanPointerPath } from "./pointer-path.js";
import { createNetworkController } from "./network.js";
import { createDiagnosticsController, diagnosticText } from "./diagnostics.js";
import { createVisualDebuggingController } from "./visual-debugging.js";
import { createPerformanceController } from "./performance.js";
import { auditAccessibility } from "./accessibility-audit.js";
import { createStorageController } from "./storage.js";
export { humanPointerPath } from "./pointer-path.js";
import {
  chord,
  heldModifiers,
  keyDown,
  nativePlatformOS,
  keyToken,
  keyUp,
  pressKeys,
  resolveKeys,
} from "./keyboard.js";
import { nativeNodeCommand } from "./native-node.js";
import {
  clipboardCommand,
  readClipboard,
  writeClipboard,
} from "./clipboard.js";
import { framePage } from "./frames.js";
import { evaluateLocated } from "./evaluate.js";
import { pageDataCommand, readPageBytes } from "./page-data.js";
import {
  listAssets,
  planAssets,
  downloadAssets,
  bundleAssets,
  planContent,
  exportContent,
} from "./assets.js";

const encoder = new TextEncoder();
const maxEventBytes = 1024 * 1024;
const now = () => Date.now();
const targetFields = ["bootId", "browserId", "browserSessionId", "generation"];
const options = (args) => args.options ?? args;
const verifiedInputMethods = new Set([
  "locator.click", "locator.dblclick", "tab.click", "frame.click", "dom.click", "dom.doubleClick",
  "locator.fill", "tab.fill", "frame.fill", "dom.fill", "locator.selectOption", "tab.selectOption",
  "locator.check", "locator.uncheck", "locator.setChecked",
]);

// Preserve the original download request. Only an explicitly awaited,
// attachment response on the controlled tab receives this unique filename.
// A random marker is needed because Page's download GUID and the downloads
// API's numeric ID are different browser identities.
function markedAttachment(headers, url) {
  if (!Array.isArray(headers)) return null;
  const dispositions = headers.filter(
    (header) => header?.name?.toLowerCase() === "content-disposition",
  );
  if (dispositions.length !== 1 || typeof dispositions[0].value !== "string")
    return null;
  const value = dispositions[0].value;
  if (value.length > 16384 || /[\r\n\0]/.test(value)) return null;
  const parts = [];
  let part = "",
    quoted = false,
    escaped = false;
  for (const char of value) {
    if (escaped) escaped = false;
    else if (quoted && char === "\\") escaped = true;
    else if (char === '"') quoted = !quoted;
    if (char === ";" && !quoted) {
      parts.push(part.trim());
      part = "";
    } else part += char;
  }
  if (quoted || escaped) return null;
  parts.push(part.trim());
  if (parts.shift()?.toLowerCase() !== "attachment") return null;

  let original, extended;
  const retained = [];
  for (const parameter of parts) {
    const match = /^([^=\s]+)\s*=\s*(.*)$/.exec(parameter);
    if (!match) {
      if (parameter) retained.push(parameter);
      continue;
    }
    const key = match[1].toLowerCase();
    if (key === "filename*") {
      const encoded = /^utf-8'[^']*'(.*)$/i.exec(match[2]);
      if (encoded)
        try {
          extended = decodeURIComponent(encoded[1]);
        } catch {
          // An invalid extended filename does not replace the ordinary one.
        }
    } else if (key === "filename") {
      const raw = match[2].trim();
      original =
        raw.startsWith('"') && raw.endsWith('"')
          ? raw.slice(1, -1).replace(/\\(.)/g, "$1")
          : raw;
    } else retained.push(parameter);
  }
  if (!extended && !original)
    try {
      original = decodeURIComponent(new URL(url).pathname.split("/").pop());
    } catch {
      original = "download";
    }
  const safe =
    String(extended || original || "download")
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
      .replace(/[. ]+$/g, "") || "download";
  const extension = /\.[a-z0-9]{1,16}$/i.exec(safe)?.[0] ?? "";
  const requestedStem = extension ? safe.slice(0, -extension.length) : safe;
  let stem = "";
  for (const character of requestedStem) {
    if (encoder.encode(stem + character).byteLength > 150) break;
    stem += character;
  }
  const marker = crypto.randomUUID().replaceAll("-", "");
  const filename = `${stem || "download"}-nexum-${marker}${extension}`;
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const disposition = [
    "attachment",
    ...retained,
    `filename="${ascii}"`,
    `filename*=UTF-8''${encoded}`,
  ].join("; ");
  return {
    marker,
    filename,
    headers: headers.map((header) =>
      header === dispositions[0] ? { ...header, value: disposition } : header,
    ),
  };
}

function downloadMarker(filename) {
  if (typeof filename !== "string") return null;
  const name = filename.split(/[\\/]/).pop();
  return /-nexum-([0-9a-f]{32})(?:\.[a-z0-9]{1,16})?$/i.exec(name)?.[1] ?? null;
}

// Serialized into the controlled tab's isolated world immediately around an
// AI click. Restore the link after the browser has received its filename.
function manageLocalDownloadClick(input) {
  const slot = Symbol.for("nexum.browser.download-click.v1"),
    previous = globalThis[slot];
  if (
    previous &&
    (input.action === "arm" || previous.marker === input.marker)
  ) {
    document.removeEventListener("click", previous.listener, true);
    clearTimeout(previous.timer);
    delete globalThis[slot];
  }
  if (input.action !== "arm") return true;
  if (!Number.isFinite(input.expiresAt) || Date.now() >= input.expiresAt)
    return false;
  const state = { marker: input.marker, expires: input.expiresAt };
  state.listener = (event) => {
    if (Date.now() > state.expires) {
      document.removeEventListener("click", state.listener, true);
      clearTimeout(state.timer);
      if (globalThis[slot] === state) delete globalThis[slot];
      return;
    }
    if (event.isTrusted) {
      // A page may synchronously click a generated link from the actual AI
      // click handler; do not attribute unrelated later synthetic clicks.
      state.trustedClick = true;
      setTimeout(() => {
        state.trustedClick = false;
      }, 0);
    } else if (!state.trustedClick) return;
    const anchor = event
      .composedPath()
      .find(
        (node) =>
          node instanceof HTMLAnchorElement && node.hasAttribute("download"),
      );
    if (!anchor || !/^(?:https?:|blob:|data:)/i.test(anchor.href)) return;
    document.removeEventListener("click", state.listener, true);
    clearTimeout(state.timer);
    if (globalThis[slot] === state) delete globalThis[slot];
    const original = anchor.getAttribute("download"),
      safe =
        (original || "download")
          .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
          .replace(/[. ]+$/g, "") || "download",
      extension = /\.[a-z0-9]{1,16}$/i.exec(safe)?.[0] ?? "";
    let stem = "";
    for (const character of extension
      ? safe.slice(0, -extension.length)
      : safe) {
      if (new TextEncoder().encode(stem + character).byteLength > 150) break;
      stem += character;
    }
    const filename = `${stem || "download"}-nexum-${input.marker}${extension}`;
    anchor.setAttribute("download", filename);
    setTimeout(() => {
      if (anchor.getAttribute("download") === filename)
        anchor.setAttribute("download", original);
    }, 0);
  };
  state.timer = setTimeout(
    () => {
      document.removeEventListener("click", state.listener, true);
      if (globalThis[slot] === state) delete globalThis[slot];
    },
    Math.max(0, state.expires - Date.now()),
  );
  globalThis[slot] = state;
  document.addEventListener("click", state.listener, true);
  return true;
}

const stringData = (value, maximum = 1024 * 1024) => {
  requireValue(
    typeof value === "string" && encoder.encode(value).byteLength <= maximum,
  );
  return value;
};
const sameData = (left, right, depth = 0) => {
  if (left === right) return true;
  if (
    depth > 64 ||
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object" ||
    Array.isArray(left) !== Array.isArray(right)
  )
    return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) && sameData(left[key], right[key], depth + 1),
    )
  );
};
const axFacts = (node) => ({
  role: node.role?.value,
  value: node.value?.value,
  ...Object.fromEntries(
    (node.properties ?? []).map((property) => [
      property.name,
      property.value?.value,
    ]),
  ),
});
const secondaryActions = (node) => {
  const facts = axFacts(node);
  if (facts.disabled === true || facts.readonly === true) return [];
  const actions = [];
  if (typeof facts.expanded === "boolean")
    actions.push(facts.expanded ? "Collapse" : "Expand");
  if ([true, false, "true", "false", "mixed"].includes(facts.checked))
    actions.push("Toggle");
  const value = Number(facts.value);
  if (["slider", "spinbutton"].includes(facts.role) && Number.isFinite(value)) {
    if (facts.valuemax === undefined || value < Number(facts.valuemax))
      actions.push("Increment");
    if (facts.valuemin === undefined || value > Number(facts.valuemin))
      actions.push("Decrement");
  }
  return actions;
};
const fields = (value, keys) =>
  Object.fromEntries(
    keys
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, value[key]]),
  );
const tabIdOf = (ctx, args) =>
  nativeId(args.id ?? args.tabId ?? ctx.target.tabId);
const decimal = (value) => (value === undefined ? undefined : nativeId(value));
const arrayIds = (value) => {
  requireValue(
    Array.isArray(value) && value.length > 0 && value.length <= 1000,
  );
  return value.map(nativeId);
};
const mappedOptions = (args, keys, ids = []) => {
  const result = fields(options(args), keys);
  for (const key of ids)
    if (result[key] !== undefined) result[key] = nativeId(result[key]);
  return result;
};
const sleep = (milliseconds, signal, wakeups) => {
  signal?.throwIfAborted();
  requireValue(Number.isFinite(milliseconds) && milliseconds >= 0);
  if (milliseconds === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + milliseconds;
    const cleanup = () => {
      timer.clear();
      wakeups.delete(timer.wake);
      signal?.removeEventListener("abort", cancel);
    };
    const finish = () => { cleanup(); resolve(); };
    const cancel = () => { cleanup(); reject(signal.reason); };
    const timer = deadlineTimer(deadline,finish,milliseconds);
    wakeups.add(timer.wake);
    signal?.addEventListener("abort",cancel,{once:true});
    if (signal?.aborted) cancel();
  });
};
const routes = {};
function route(method, handle, { needsTab = false, mutating = false } = {}) {
  routes[method] = Object.freeze({ method, handle, needsTab, mutating });
}
const aliases = (names, handle, meta) => {
  for (const method of names) route(method, handle, meta);
};
// The browser, not the caller or a cached tab descriptor, grants private access.
const incognitoAccess = async (chrome) => {
  try {
    const allowed = await chrome.extension?.isAllowedIncognitoAccess?.();
    return typeof allowed === "boolean" ? allowed : undefined;
  } catch { return undefined; }
};
const requireIncognitoAccess = async (chrome, target) => {
  if (target?.incognito === true)
    requireValue(await incognitoAccess(chrome) === true, "CAPABILITY_NOT_ALLOWED",
      "Allow the Nexum extension in incognito mode in the browser's extension settings.",
      "incognito_access_not_allowed");
  return target;
};
const visibleTargets = async (chrome, targets) => {
  if (!targets.some(target => target.incognito === true)) return targets;
  return await incognitoAccess(chrome) === true ? targets : targets.filter(target => target.incognito !== true);
};
// Browser-scoped work must not silently use the private session just because
// a private window was last focused. Explicit window selection is authoritative.
const defaultNormalWindow = async chrome => {
  const normalWindow = window => window?.incognito === false &&
    Number.isInteger(window.id) && window.id >= 0 && window.type === "normal";
  // A background worker may have no current window, or a popup may be current.
  // Fall back only to an actual ordinary standard window, never an implicit
  // tabs.create destination that might be private.
  let current;
  try { current = await chrome.windows?.getCurrent?.({ populate: false }); }
  catch { /* The authoritative normal-window enumeration is still available. */ }
  if (normalWindow(current)) return current;
  requireValue(typeof chrome.windows?.getAll === "function", "CAPABILITY_NOT_ALLOWED",
    "The browser cannot enumerate ordinary windows.");
  const windows = await chrome.windows.getAll({ populate: false, windowTypes: ["normal"] });
  const normal = windows.find(normalWindow);
  requireValue(normal, "INVALID_TARGET", "No ordinary browser window is available. Choose an explicit window.");
  return normal;
};
const tabInfo = (ctx, tab) => {
  const epochs = (ctx.lease.epochs ??= new Map());
  if (!epochs.has(tab.id)) epochs.set(tab.id, crypto.randomUUID());
  return {
    id: String(tab.id),
    providerTabId: String(tab.id),
    ...(typeof tab.windowId === "number" ? { windowId: String(tab.windowId) } : {}),
    ...fields(tab, ["incognito"]),
    ...(tab.title === undefined ? {} : { title: tab.title.slice(0, 4096) }),
    ...(tab.url === undefined ? {} : { url: tab.url }),
    target: ctx.router.target(String(tab.id), ctx.lease),
  };
};
const nativeTab = (ctx, tab) => ({
  browserId: ctx.target.browserId,
  tabId: String(tab.id),
  bootId: ctx.target.bootId,
  browserSessionId: ctx.target.browserSessionId,
  generation: ctx.target.generation,
  title: tab.title ?? "",
  url: tab.url ?? "",
  active: !!tab.active,
  windowId: String(tab.windowId),
  ...fields(tab, ["index", "pinned", "incognito"]),
  ...(typeof tab.mutedInfo?.muted === "boolean"
    ? { muted: tab.mutedInfo.muted }
    : {}),
  ...(tab.groupId >= 0 ? { groupId: String(tab.groupId) } : {}),
});
const nativeWindow = (ctx, window) => ({
  ...fields(window, ["focused", "state", "left", "top", "width", "height", "incognito"]),
  id: String(window.id),
  ...(window.tabs ? { tabs: window.tabs.map((t) => nativeTab(ctx, t)) } : {}),
});
const nativeGroup = (value) => ({
  id: String(value.id),
  windowId: String(value.windowId),
  title: value.title ?? "",
  color: value.color,
  collapsed: !!value.collapsed,
});
const bookmark = (value) => ({
  ...fields(value, ["id", "parentId", "index", "title", "url"]),
  ...(value.children ? { children: value.children.map(bookmark) } : {}),
});

route("tabs.list", async (ctx) =>
  (await visibleTargets(ctx.chrome, await ctx.chrome.tabs.query({}))).map((tab) => tabInfo(ctx, tab)),
);
route("tabs.get", async (ctx, args) =>
  tabInfo(ctx, await requireIncognitoAccess(ctx.chrome, await ctx.chrome.tabs.get(tabIdOf(ctx, args)))),
);
route(
  "tabs.new",
  async (ctx, args) => {
    ctx.router.assertControlUrl(args.url);
    const input = options(args);
    const requestedWindow = input.windowId === undefined
      ? await defaultNormalWindow(ctx.preflightChrome)
      : await requireIncognitoAccess(ctx.preflightChrome, await ctx.preflightChrome.windows.get(nativeId(input.windowId), { populate: false }));
    const windowId = requestedWindow.id;
    const tab = await ctx.chrome.tabs.create({
      ...(args.url === undefined ? {} : { url: args.url === "about:blank" ? "about:blank" : httpUrl(args.url) }),
      active: input.active ?? false,
      windowId,
    });
    await requireIncognitoAccess(ctx.preflightChrome, tab);
    requireValue(tab.windowId === windowId && tab.incognito === requestedWindow.incognito,
      "INVALID_TARGET", "The created tab did not belong to the requested window.");
    const info = tabInfo(ctx, tab);
    // Bind the actual newly created native identity before returning it.
    await ctx.router.claim(ctx.lease, nativeId(info.id));
    (ctx.lease.createdTabs ??= new Set()).add(tab.id);
    await ctx.router.trackVisualTab({ ...ctx, target: info.target });
    return info;
  },
  { mutating: true },
);
route("tabs.selected", async (ctx) => {
  const tabs = await ctx.chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  const visible = await visibleTargets(ctx.chrome, tabs);
  return visible[0] ? tabInfo(ctx, visible[0]) : null;
});
route(
  "tabs.select",
  async (ctx, args) => {
    const id = tabIdOf(ctx, args);
    await ctx.router.claim(ctx.lease, id);
    await ctx.chrome.tabs.update(id, { active: true });
    await ctx.router.trackVisualTab({
      ...ctx,
      target: ctx.router.target(String(id), ctx.lease),
    });
    return ctx.router.actionResult(ctx, id);
  },
  { mutating: true },
);
route(
  "tab.title",
  async (ctx) =>
    (await requireIncognitoAccess(ctx.chrome, await ctx.chrome.tabs.get(nativeId(ctx.target.tabId)))).title ?? null,
  { needsTab: true },
);
route(
  "tab.url",
  async (ctx) =>
    (await requireIncognitoAccess(ctx.chrome, await ctx.chrome.tabs.get(nativeId(ctx.target.tabId)))).url ?? null,
  { needsTab: true },
);
route(
  "tab.close",
  async (ctx) => {
    await ctx.router.closeNativeTab(ctx, nativeId(ctx.target.tabId));
    return null;
  },
  { needsTab: true, mutating: true },
);
for (const [method, api] of [
  ["goBack", "goBack"],
  ["forward", "goForward"],
  ["reload", "reload"],
]) {
  route(
    `tab.${method}`,
    (ctx, args) => ctx.router.navigate(ctx, api, undefined, options(args)),
    { needsTab: true, mutating: true },
  );
}
route(
  "tab.navigate",
  (ctx, args) => {
    ctx.router.assertControlUrl(args.url);
    return ctx.router.navigate(ctx, "navigate", httpUrl(args.url), options(args));
  },
  { needsTab: true, mutating: true },
);
route("user.openTabs", async (ctx) =>
  (await visibleTargets(ctx.chrome, await ctx.chrome.tabs.query({}))).map((tab) => ({
    ...tabInfo(ctx, tab),
    ...(tab.lastAccessed
      ? { lastOpened: new Date(tab.lastAccessed).toISOString() }
      : {}),
    ...(tab.groupId >= 0 ? { tabGroup: String(tab.groupId) } : {}),
  })),
);
route(
  "user.claimTab",
  async (ctx, args) => {
    const id = nativeId(
      typeof args.tab === "string" ? args.tab : (args.tab?.id ?? args.id),
    );
    await ctx.router.claim(ctx.lease, id);
    return tabInfo(ctx, await ctx.chrome.tabs.get(id));
  },
  { mutating: true },
);
route("browsers.history", async (ctx, args) => {
  const input = options(args),
    limit = input.limit ?? 20;
  requireValue(
    Number.isInteger(limit) &&
      limit >= 1 &&
      limit <= 20 &&
      (!input.queries ||
        (Array.isArray(input.queries) && input.queries.length <= 4)),
  );
  const startTime = input.from === undefined ? 0 : Date.parse(input.from),
    endTime = input.to === undefined ? Date.now() : Date.parse(input.to);
  requireValue(
    Number.isFinite(startTime) &&
      Number.isFinite(endTime) &&
      startTime <= endTime,
  );
  const all = (
    await Promise.all(
      (input.queries?.length ? input.queries : [""]).map((query) =>
        ctx.chrome.history.search({
          text: query,
          startTime,
          endTime,
          maxResults: limit,
        }),
      ),
    )
  ).flat();
  const unique = new Map();
  for (const item of all)
    if (
      !unique.has(item.url) ||
      unique.get(item.url).lastVisitTime < item.lastVisitTime
    )
      unique.set(item.url, item);
  return [...unique.values()]
    .sort((a, b) => b.lastVisitTime - a.lastVisitTime)
    .slice(0, limit)
    .map((item) => ({
      url: item.url,
      title: item.title,
      dateVisited: new Date(item.lastVisitTime).toISOString(),
    }));
});
route("browsers.downloads", async (ctx, args) => {
  const { limit, id } = options(args);
  requireValue(
    limit === undefined ||
      (Number.isInteger(limit) && limit >= 0 && limit <= 2147483647),
  );
  requireValue(id === undefined ||
    (Number.isSafeInteger(id) && id >= 0 && id <= 2147483647));
  const items = await ctx.chrome.downloads.search({
    orderBy: ["-startTime"],
    ...(limit === undefined ? {} : { limit }),
    ...(id === undefined ? {} : { id }),
  });
  requireValue(Array.isArray(items) &&
    (id === undefined || (items.length <= 1 && items.every(item => item.id === id))),
    "PROTOCOL_MISMATCH", "The browser returned an unexpected download record identity.");
  return items.map((item) =>
    fields(item, [
      "id",
      "filename",
      "state",
      "startTime",
      "endTime",
      "fileSize",
      "totalBytes",
      "bytesReceived",
      "mime",
      "exists",
    ]),
  );
});
route("browsers.nameSession", async (ctx, args) => {
  ctx.lease.name = text(args.name, 120);
  await ctx.router.nameVisualSession(ctx, args.name);
  return null;
});
route("visibility.get", async (ctx) => ctx.router.followSessionTab);
route("visibility.set", async (ctx, args) => {
  requireValue(typeof (args.visible ?? args.value) === "boolean");
  ctx.router.followSessionTab = args.visible ?? args.value;
  return null;
});

route("management.windows.list", async (ctx) =>
  (await visibleTargets(ctx.chrome, await ctx.chrome.windows.getAll({ populate: false }))).map((w) =>
    nativeWindow(ctx, w),
  ),
);
route("management.windows.getAll", async (ctx, args) =>
  (
    await visibleTargets(ctx.chrome, await ctx.chrome.windows.getAll({
      populate: options(args).populate ?? false,
    }))
  ).map((w) => nativeWindow(ctx, w)),
);
route(
  "management.windows.create",
  async (ctx, args) => {
    const input = options(args);
    let source;
    if (input.tabId !== undefined) {
      source = await requireIncognitoAccess(ctx.preflightChrome, await ctx.preflightChrome.tabs.get(nativeId(input.tabId)));
      requireValue(input.incognito === undefined || source.incognito === input.incognito,
        "INVALID_ARGUMENT", "A tab cannot be moved across normal and incognito contexts.");
      await ctx.router.claim(ctx.lease, nativeId(input.tabId));
    }
    const desiredIncognito = input.incognito ?? source?.incognito;
    await requireIncognitoAccess(ctx.preflightChrome, { incognito: desiredIncognito });
    if (input.url !== undefined) ctx.router.assertControlUrl(input.url);
    const created = await ctx.chrome.windows.create({
      ...mappedOptions(args, ["tabId", "focused", "left", "top", "width", "height", "incognito"], ["tabId"]),
      ...(desiredIncognito === undefined ? {} : { incognito: desiredIncognito }),
      ...(input.url === undefined ? {} : { url: input.url === "about:blank" ? "about:blank" : httpUrl(input.url) }),
    });
    requireValue(created && (desiredIncognito === undefined || created.incognito === desiredIncognito),
      "INVALID_TARGET", "The browser did not create the requested window context.");
    await requireIncognitoAccess(ctx.preflightChrome, created);
    return nativeWindow(ctx, created);
  },
  { mutating: true },
);
route(
  "management.windows.update",
  async (ctx, args) =>
    nativeWindow(
      ctx,
      await ctx.chrome.windows.update(
        nativeId(args.id),
        mappedOptions(args, [
          "focused",
          "state",
          "left",
          "top",
          "width",
          "height",
        ]),
      ),
    ),
  { mutating: true },
);
route("management.tabs.query", async (ctx, args) =>
  (
    await visibleTargets(ctx.chrome, await ctx.chrome.tabs.query(
      mappedOptions(
        args,
        ["windowId", "url", "active", "pinned", "groupId"],
        ["windowId", "groupId"],
      ),
    ))
  ).filter(tab => options(args).incognito === undefined || tab.incognito === options(args).incognito)
    .map((tab) => nativeTab(ctx, tab)),
);
route("management.tabs.get", async (ctx, args) =>
  nativeTab(ctx, await requireIncognitoAccess(ctx.chrome, await ctx.chrome.tabs.get(tabIdOf(ctx, args)))),
);
route(
  "management.tabs.move",
  async (ctx, args) => {
    const id = tabIdOf(ctx, args);
    const source = await requireIncognitoAccess(ctx.preflightChrome, await ctx.preflightChrome.tabs.get(id));
    if (options(args).windowId !== undefined) {
      const destination = await requireIncognitoAccess(ctx.preflightChrome, await ctx.preflightChrome.windows.get(nativeId(options(args).windowId), { populate: false }));
      requireValue(source.incognito === undefined || destination.incognito === undefined || source.incognito === destination.incognito,
        "INVALID_ARGUMENT", "A tab cannot be moved across normal and incognito contexts.");
    }
    await ctx.router.claim(ctx.lease, id);
    const value = await ctx.chrome.tabs.move(
      id,
      mappedOptions(args, ["index", "windowId"], ["windowId"]),
    );
    return nativeTab(ctx, Array.isArray(value) ? value[0] : value);
  },
  { mutating: true },
);
route(
  "management.tabs.update",
  async (ctx, args) => {
    const id = tabIdOf(ctx, args);
    await ctx.router.claim(ctx.lease, id);
    const input = options(args);
    return nativeTab(
      ctx,
      await ctx.chrome.tabs.update(id, {
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.muted === undefined ? {} : { muted: input.muted }),
      }),
    );
  },
  { mutating: true },
);
route(
  "management.tabs.group",
  async (ctx, args) => {
    const input = options(args),
      ids = arrayIds(input.tabIds);
    for (const id of ids) ctx.router.canClaim(ctx.lease, id);
    const tabs = await Promise.all(ids.map((id) => ctx.chrome.tabs.get(id)));
    const windows = new Set(tabs.map((tab) => tab.windowId));
    requireValue(
      windows.size === 1,
      "INVALID_TARGET",
      "A task group must stay in one actual browser window.",
    );
    const windowId = tabs[0].windowId;
    if (input.groupId !== undefined) {
      const group = await ctx.chrome.tabGroups.get(nativeId(input.groupId));
      requireValue(group.windowId === windowId, "INVALID_TARGET",
        "The requested tab group belongs to another window.");
    }
    if (input.createProperties?.windowId !== undefined)
      requireValue(decimal(input.createProperties.windowId) === windowId,
        "INVALID_TARGET", "The new group must belong to the tabs' current window.");
    for (const id of ids) ctx.router.canClaim(ctx.lease, id);
    for (const id of ids) await ctx.router.claim(ctx.lease, id);
    const id = await ctx.chrome.tabs.group({
      tabIds: ids,
      ...(input.groupId === undefined
        ? {}
        : { groupId: nativeId(input.groupId) }),
      ...(input.createProperties === undefined
        ? {}
        : {
            createProperties: {
              windowId: decimal(input.createProperties.windowId),
            },
          }),
    });
    return { groupId: String(id) };
  },
  { mutating: true },
);
route(
  "management.tabs.ungroup",
  async (ctx, args) => {
    const ids = arrayIds(args.ids ?? args.tabIds);
    for (const id of ids) ctx.router.canClaim(ctx.lease, id);
    for (const id of ids) await ctx.router.claim(ctx.lease, id);
    await ctx.chrome.tabs.ungroup(ids);
    return null;
  },
  { mutating: true },
);
route(
  "management.tabs.close",
  async (ctx, args) => {
    const id = tabIdOf(ctx, args);
    await ctx.router.claim(ctx.lease, id);
    await ctx.router.closeNativeTab(ctx, id);
    return null;
  },
  { mutating: true },
);
route("management.tabGroups.query", async (ctx, args) =>
  (
    await ctx.chrome.tabGroups.query(
      mappedOptions(
        args,
        ["windowId", "title", "color", "collapsed"],
        ["windowId"],
      ),
    )
  ).map(nativeGroup),
);
route("management.tabGroups.get", async (ctx, args) =>
  nativeGroup(await ctx.chrome.tabGroups.get(nativeId(args.id))),
);
route(
  "management.tabGroups.update",
  async (ctx, args) =>
    nativeGroup(
      await ctx.chrome.tabGroups.update(
        nativeId(args.id),
        mappedOptions(args, ["title", "color", "collapsed"]),
      ),
    ),
  { mutating: true },
);
route(
  "management.tabGroups.move",
  async (ctx, args) =>
    nativeGroup(
      await ctx.chrome.tabGroups.move(
        nativeId(args.id),
        mappedOptions(args, ["index", "windowId"], ["windowId"]),
      ),
    ),
  { mutating: true },
);
route("management.bookmarks.search", async (ctx, args) =>
  (await ctx.chrome.bookmarks.search(args.query)).map(bookmark),
);
route("management.bookmarks.getTree", async (ctx) =>
  (await ctx.chrome.bookmarks.getTree()).map(bookmark),
);
route(
  "management.bookmarks.create",
  async (ctx, args) => {
    const input = mappedOptions(args, ["parentId", "index", "title", "url"]);
    if (input.url !== undefined) input.url = httpUrl(input.url);
    return bookmark(await ctx.chrome.bookmarks.create(input));
  },
  { mutating: true },
);
route(
  "management.bookmarks.update",
  async (ctx, args) => {
    const input = mappedOptions(args, ["title", "url"]);
    if (input.url !== undefined) input.url = httpUrl(input.url);
    return bookmark(
      await ctx.chrome.bookmarks.update(text(args.id, 256), input),
    );
  },
  { mutating: true },
);
route(
  "management.bookmarks.move",
  async (ctx, args) =>
    bookmark(
      await ctx.chrome.bookmarks.move(
        text(args.id, 256),
        mappedOptions(args, ["parentId", "index"]),
      ),
    ),
  { mutating: true },
);
route(
  "management.bookmarks.remove",
  async (ctx, args) => {
    await ctx.chrome.bookmarks.remove(text(args.id, 256));
    return null;
  },
  { mutating: true },
);
route("management.getAuditTrail", async (ctx, args) =>
  ctx.router.audit(options(args)),
);

const pageRoute = (command) => async (ctx, args) =>
  ctx.router.page(ctx, { ...args, ...options(args), command });
const elementConditions = new Set(["value", "checked", "selected"]);
async function verifyWrite(ctx, args, exact, localCondition, mutate, changed = true) {
  const expect = options(args).expect;
  const framePath = exact.framePath;
  requireValue(!(expect?.kind === "navigation" && framePath.length), "INVALID_ARGUMENT",
    "For a nested frame, wait for its URL or a frame-local page condition.");
  let navigation;
  if (expect?.kind === "navigation")
    navigation = await ctx.router.armWaiter(ctx, {
      event: "navigation", url: expect.url, waitUntil: expect.waitUntil ?? "load",
      timeoutMs: expect.timeoutMs ?? Math.min(15000, requireBudget(ctx)),
    });
  const read = condition => ctx.router.page(ctx, { ...exact, command: "postcondition", condition });
  const unconfirmed = (code, message) => new BrowserActionError(code, message, {
    dispatched: changed, effect: changed ? "unknown" : "none",
  });
  try {
    const originalVersion = ctx.router.version(ctx.target.tabId);
    const receipt = await mutate();
    ctx.signal?.throwIfAborted();
    try {
      requireValue(await read(localCondition), "INPUT_UNCONFIRMED", "The original control did not retain the requested state.");
    } catch (cause) {
      ctx.signal?.throwIfAborted();
      if (!(navigation && receipt?.verified === true && ctx.router.version(ctx.target.tabId) !== originalVersion)) {
        if (!changed) throw cause;
        throw unconfirmed("INPUT_UNCONFIRMED", "The original control did not confirm the requested state; observe before taking further action.");
      }
    }
    if (!expect) return receipt?.values ?? null;
    try {
      if (elementConditions.has(expect.kind)) {
        await ctx.router.poll(ctx, () => read(expect));
      } else if (navigation) {
        await ctx.router.getWaiter(ctx, navigation.id);
      } else {
        const result = await ctx.router.waitForCondition(ctx, { condition: expect, framePath });
        ctx.router.feedback(ctx, "effect-confirmed");
        return result;
      }
      const snapshot = await ctx.router.page(ctx, { command: "snapshot", framePath });
      ctx.router.feedback(ctx, "effect-confirmed");
      return { matched: true, snapshot: { ...ctx.router.target(ctx.target.tabId, ctx.lease), ...snapshot } };
    } catch (cause) {
      ctx.signal?.throwIfAborted();
      if (cause instanceof BrowserActionError && ["TIMEOUT", "STALE_REF", "INVALID_TARGET", "WAITER_GONE"].includes(cause.code))
        throw unconfirmed("EXPECTATION_UNCONFIRMED", "The page did not confirm the expected result; observe before taking further action.");
      throw cause;
    }
  } finally {
    if (navigation) await ctx.router.cancelWaiter(ctx, navigation.id).catch(() => {});
  }
}
async function writeControl(ctx, args, command) {
  const prepared = await ctx.router.page(ctx, { ...args, command: "writeTarget", writeKind: command });
  const exact = { ref: prepared.ref, expectedDocumentToken: prepared.documentToken,
    framePath: args.locator?.framePath ?? args.framePath ?? [], expectedFrameId: prepared.frameId };
  if (command === "fill") await ctx.router.prepareKeyboardPointer(ctx, exact);
  return verifyWrite(ctx, args, exact, prepared.condition, () =>
    ctx.router.page(ctx, { ...args, ...exact, locator: undefined, query: undefined, command, captureReceipt: true }));
}
for (const method of [
  "count",
  "allTextContents",
  "textContent",
  "innerText",
  "isVisible",
  "isEnabled",
  "getAttribute",
])
  route(`locator.${method}`, pageRoute(method), { needsTab: true });
route(
  "locator.all",
  async (ctx, args) =>
    (await ctx.router.page(ctx, { ...args, command: "all" })).map((query) => ({
      target: ctx.router.target(ctx.target.tabId, ctx.lease),
      framePath: args.locator.framePath,
      query,
    })),
  { needsTab: true },
);
route("locator.fill", (ctx, args) => writeControl(ctx, args, "fill"), { needsTab: true, mutating: true });
route("locator.selectOption", (ctx, args) => writeControl(ctx, args, "selectOption"), {
  needsTab: true,
  mutating: true,
});
route("playwright.domSnapshot", pageRoute("domSnapshot"), { needsTab: true });
route("tab.semanticSnapshot", (ctx, args) => observeSemantic(ctx, args), { needsTab: true });
route(
  "dom.getVisibleTree",
  async (ctx, args) => ({
    target: ctx.router.target(ctx.target.tabId, ctx.lease),
    ...(await ctx.router.page(ctx, { ...args, command: "visibleTree" })),
  }),
  { needsTab: true },
);
route(
  "tab.frame",
  async (ctx, args) => {
    text(args.selector, 8192);
    await ctx.router.page(ctx, {
      command: "readyState",
      framePath: [args.selector],
    });
    return {
      target: ctx.router.target(ctx.target.tabId, ctx.lease),
      framePath: [args.selector],
    };
  },
  { needsTab: true },
);
aliases(
  ["tab.snapshot", "frame.snapshot"],
  async (ctx, args) => ({
    ...ctx.router.target(ctx.target.tabId, ctx.lease),
    ...(await ctx.router.page(ctx, {
      ...args,
      ...options(args),
      command: "snapshot",
      framePath: args.framePath ?? (options(args).frame ? [options(args).frame] : []),
    })),
  }),
  { needsTab: true },
);
route("playwright.elementInfo", pageRoute("elementInfo"), { needsTab: true });
route(
  "dom.fill",
  async (ctx, args) => {
    await writeControl(ctx, { ...args, nodeId: args.nodeId ?? args.node_id, value: args.text }, "fill");
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
aliases(
  ["tab.fill", "frame.fill"],
  async (ctx, args) => {
    await writeControl(ctx, { ...args, value: args.text }, "fill");
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "tab.focus",
  async (ctx, args) => {
    await ctx.router.prepareKeyboardPointer(ctx, args, "aiming");
    await ctx.router.page(ctx, { ...args, command: "focus" });
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "tab.selectOption",
  async (ctx, args) => {
    await writeControl(ctx, args, "selectOption");
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "tab.scroll",
  async (ctx, args) => {
    await ctx.router.page(ctx, { ...options(args), command: "scroll" });
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "dom.scroll",
  async (ctx, args) => {
    const input = options(args);
    await ctx.router.page(ctx, {
      ...input,
      nodeId: input.node_id,
      command: "scroll",
    });
    return null;
  },
  { needsTab: true, mutating: true },
);
aliases(
  ["tab.waitFor", "frame.waitFor"],
  (ctx, args) => ctx.router.waitForCondition(ctx, args),
  { needsTab: true },
);
route("clipboard.readText", pageRoute("readText"), { needsTab: true });
route("clipboard.read", (ctx) => readClipboard(ctx), { needsTab: true });
route(
  "clipboard.write",
  async (ctx, args) => {
    await writeClipboard(ctx, args.items);
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "clipboard.writeText",
  async (ctx, args) => {
    await ctx.router.page(ctx, { ...args, command: "writeText" });
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "tab.contentExport",
  async (ctx, args) => ({
    data: await ctx.router.page(ctx, {
      ...args,
      format: options(args).format ?? "text",
      command: "content",
    }),
    truncated: false,
  }),
  { needsTab: true },
);
route("user.getTabContext", async (ctx, args) => {
  const id =
    args.tab === undefined
      ? ctx.target.tabId
      : typeof args.tab === "string"
        ? args.tab
        : args.tab.id;
  requireValue(
    id && ctx.target.tabId === id,
    "INVALID_TARGET",
    "The user-context request must identify its exact reserved tab.",
  );
  await ctx.router.resolveTab(ctx, id);
  const tab = await ctx.chrome.tabs.get(nativeId(id));
  return {
    kind: "text",
    text: await ctx.router.page(ctx, { command: "content", format: "text" }),
    title: tab.title ?? "",
    url: tab.url ?? "",
    truncated: false,
  };
});
route(
  "playwright.waitForTimeout",
  async (ctx, args) => {
    requireValue(
      Number.isFinite(args.timeoutMs) &&
        args.timeoutMs >= 0,
    );
    await ctx.router.delay(ctx, args.timeoutMs);
    return null;
  },
  { needsTab: true },
);
route(
  "locator.waitFor",
  async (ctx, args) => {
    await ctx.router.poll(ctx, () =>
      ctx.router.page(ctx, {
        ...args,
        command: "waitState",
        state: options(args).state,
      }),
    );
    return null;
  },
  { needsTab: true },
);
route(
  "playwright.waitForURL",
  async (ctx, args) => {
    await ctx.router.poll(
      ctx,
      async () =>
        (await ctx.chrome.tabs.get(nativeId(ctx.target.tabId))).url ===
        args.url,
    );
    return null;
  },
  { needsTab: true },
);
route(
  "playwright.waitForLoadState",
  (ctx, args) => ctx.router.waitForLoadState(ctx, options(args)),
  { needsTab: true },
);
aliases(
  ["tab.evaluate", "playwright.evaluate"],
  async (ctx, args) =>
    ctx.router.evaluate(
      ctx,
      args.expression ?? args.pageFunction,
      args.args ?? args.arg,
    ),
  { needsTab: true, mutating: true },
);
for (const multiple of [false, true])
  route(
    multiple ? "locator.evaluateAll" : "locator.evaluate",
    (ctx, args) => ctx.router.evaluateLocator(ctx, args, multiple),
    { needsTab: true, mutating: true },
  );

route(
  "cdp.send",
  async (ctx, args) => {
    text(args.method, 256);
    record(args.params ?? {});
    requireValue(
      /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(args.method),
    );
    const requested = args.options?.target;
    return ctx.router.send(ctx, args.method, args.params ?? {}, requested);
  },
  { needsTab: true, mutating: true },
);
route("cdp.cursor", async (ctx) => ctx.router.eventCursor(ctx), {
  needsTab: true,
});
route(
  "cdp.events",
  async (ctx, args) => ctx.router.events(ctx, { cursor: args.cursor }),
  { needsTab: true },
);
route(
  "cdp.readEvents",
  async (ctx, args) => ctx.router.events(ctx, args.options ?? {}),
  { needsTab: true },
);
for (const method of ["tab.screenshot"])
  route(
    method,
    async (ctx, args) => ctx.router.screenshot(ctx, options(args)),
    { needsTab: true },
  );
route(
  "playwright.elementScreenshot",
  async (ctx, args) => {
    const clip = await ctx.router.page(ctx, {
      ...args,
      ...options(args),
      command: "elementScreenshot",
    });
    return ctx.router.screenshot(ctx, { clip });
  },
  { needsTab: true },
);
route(
  "viewport.set",
  async (ctx, args) => {
    const input = options(args);
    requireValue(
      Number.isInteger(input.width) &&
        input.width > 0 &&
        Number.isInteger(input.height) &&
        input.height > 0 &&
        input.width <= 16384 &&
        input.height <= 16384,
    );
    await ctx.router.resolveTab(ctx, input.tabId);
    await ctx.router.send(ctx, "Emulation.setDeviceMetricsOverride", {
      width: input.width,
      height: input.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    ctx.lease.viewports.add(nativeId(ctx.target.tabId));
    return ctx.router.actionResult(ctx);
  },
  { mutating: true },
);
route(
  "viewport.reset",
  async (ctx, args) => {
    await ctx.router.resolveTab(ctx, args.tabId);
    await ctx.router.send(ctx, "Emulation.clearDeviceMetricsOverride", {});
    ctx.lease.viewports.delete(nativeId(ctx.target.tabId));
    return ctx.router.actionResult(ctx);
  },
  { mutating: true },
);
route(
  "tab.setViewport",
  (ctx, args) => routes["viewport.set"].handle(ctx, { options: args.size }),
  { needsTab: true, mutating: true },
);
route("tab.resetViewport", (ctx) => routes["viewport.reset"].handle(ctx, {}), {
  needsTab: true,
  mutating: true,
});

const buttons = {
  left: "left",
  right: "right",
  middle: "middle",
  1: "left",
  2: "middle",
  3: "right",
  4: "back",
  5: "forward",
};
const modifierMask = async (ctx, keys = []) =>
  (await resolveKeys(ctx, keys.filter(key => ["Alt", "Control", "Meta", "Shift", "ControlOrMeta"].includes(key))))
    .reduce((mask, key) => mask | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 }[key.key] ?? 0), 0);
async function point(ctx, args) {
  requireValue(Number.isFinite(args.x) && Number.isFinite(args.y));
  return { x: args.x, y: args.y };
}

async function readyForInput(ctx, framePath = []) {
  const ready = await ctx.router.page(ctx, {
    command: "readyState",
    framePath,
  });
  if (ready === "loading" || ready === "interactive") {
    const remaining = remainingBudget(ctx);
    requireValue(remaining > 0, "TIMEOUT", "The page did not become ready.");
    if (framePath.length)
      await ctx.router.poll(ctx, async () =>
        (await ctx.router.page(ctx, { command: "readyState", framePath })) ===
        "complete",
      );
    else
      await ctx.router.waitForLoadState(ctx, {
        state: "load",
        timeoutMs: remaining,
      });
  }
}

async function click(ctx, args, double = false) {
  const modifiers = await modifierMask(ctx, args.modifiers ?? args.keypress);
  if (!args.resolvedTarget) await readyForInput(ctx);
  let p = await point(ctx, args);
  const button = buttons[args.button ?? "left"];
  requireValue(button);
  const count = double ? 2 : (args.clickCount ?? 1);
  requireValue(Number.isInteger(count) && count >= 1 && count <= 3);
  await ctx.router.prepareMousePress(ctx);
  const framePath = args.framePath ?? [];
  const originalVersion = ctx.router.version(ctx.target.tabId);
  const originalDialog = ctx.router.dialog(ctx)?.dialogId;
  const openedDialog = () => {
    const dialog = ctx.router.dialog(ctx);
    return dialog && dialog.dialogId !== originalDialog && dialog.pageVersion === originalVersion;
  };
  let receipt;
  try {
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...p,
      button: "none",
      ...(modifiers ? { modifiers } : {}),
    });
    let framePoint = args.framePoint;
    if (args.expectedRef) {
      // The first native pointer movement can cause Chromium's visible
      // viewport to change. Re-observe the same element after that movement,
      // before the first mouse press; no click is ever replayed.
      let stable = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await ctx.router.page(ctx, {
          command: "resolve",
          ref: args.expectedRef,
          framePath,
          noScroll: true,
          ...(args.position ? { position: args.position } : {}),
        });
        requireValue(
          current && (!args.frameId || current.frameId === args.frameId),
          "INVALID_TARGET",
          "The original click element is no longer at a controllable point.",
        );
        if (
          Math.abs(current.point.x - p.x) <= 1 &&
          Math.abs(current.point.y - p.y) <= 1
        ) {
          framePoint = current.framePoint ?? framePoint;
          stable = true;
          break;
        }
        p = current.point;
        framePoint = current.framePoint ?? framePoint;
        await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          ...p,
          button: "none",
        });
      }
      requireValue(
        stable,
        "INVALID_TARGET",
        "The click target continued moving after native pointer preparation.",
      );
    }
    const receiptInput = {
      command: "inputReceipt",
      token: ctx.actionId,
      x: framePoint?.x ?? p.x,
      y: framePoint?.y ?? p.y,
      button: { left: 0, middle: 1, right: 2 }[args.button ?? "left"],
      expiresAt: Date.now() + Math.min(3000, requireBudget(ctx)),
      framePath,
      ...(args.frameId ? { expectedFrameId: args.frameId } : {}),
      ...(args.expectedRef ? { expectedRef: args.expectedRef } : {}),
    };
    const armed = await ctx.router.page(ctx, {
      ...receiptInput,
      action: "arm",
    });
    requireValue(
      armed?.armed === true && typeof armed.documentToken === "string",
      "INVALID_TARGET",
      "The browser could not arm a receipt for the exact input document.",
    );
    receipt = {
      ...receiptInput,
      expectedDocumentToken: armed.documentToken,
    };
    requireValue(!ctx.router.dialog(ctx), "INVALID_TARGET", "Handle the current native dialog before clicking.", "dialog_already_open");
    for (let i = 1; i <= count; i++) {
      await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...p,
        button,
        clickCount: i,
        modifiers,
      });
      if (args.duration > 0) await ctx.router.delay(ctx, args.duration * 1000);
      await ctx.router.send({ ...ctx, observeClickDialog: true }, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...p,
        button,
        clickCount: i,
        modifiers,
      });
      if (openedDialog()) {
        if (i < count)
          throw new BrowserActionError("INPUT_UNCONFIRMED", "A native dialog interrupted the remaining click sequence; do not replay it.", { dispatched: true, effect: "unknown", reason: "dialog_opened_after_input" });
        return { dialogOpened: true };
      }
    }
    let observed = false;
    const expires = Math.min(
      performance.now() + 450,
      ctx.started + ctx.budgetMs,
    );
    while (performance.now() < expires) {
      if (openedDialog()) return { dialogOpened: true };
      if (
        !framePath.length &&
        ctx.router.version(ctx.target.tabId) !== originalVersion
      ) {
        observed = true; // The main document navigated after input.
        break;
      }
      try {
        const result = await ctx.router.raceClickDialog(ctx, originalVersion, () =>
          ctx.router.page(ctx, { ...receipt, action: "peek" }),
        );
        if (result.kind === "dialog") return { dialogOpened: true };
        if (result.value.observed >= count) {
          observed = true;
          break;
        }
      } catch {
        ctx.signal?.throwIfAborted();
        if (openedDialog()) return { dialogOpened: true };
        if (
          !framePath.length &&
          ctx.router.version(ctx.target.tabId) !== originalVersion
        ) {
          observed = true;
          break;
        }
        // A detached or replaced frame does not prove the target received
        // input. The action may still have happened, so never replay it.
        break;
      }
      if (performance.now() >= expires) break;
      await ctx.router.delay(ctx, Math.min(40, expires - performance.now()));
    }
    if (!observed)
      throw new BrowserActionError(
        "INPUT_UNCONFIRMED",
        "Native pointer delivery returned, but the target document did not confirm the expected trusted click event.",
        { dispatched: true, effect: "unknown" },
      );
    ctx.router.feedback(ctx, "click-confirmed");
    // Let the browser process the resulting task/render turn before the next
    // input, without misrepresenting arbitrary asynchronous business work.
    const remaining = remainingBudget(ctx);
    if (remaining > 120) await ctx.router.delay(ctx, 120);
  } finally {
    // A modal blocks page evaluation. The page receipt has its own bounded
    // expiry; never wait on script execution behind the modal to finish click.
    if (receipt && !openedDialog())
      await ctx.router.raceClickDialog(ctx, originalVersion, () =>
        ctx.router.page(ctx, { ...receipt, action: "drop" }),
      ).catch(() => {});
  }
  return openedDialog() ? { dialogOpened: true } : null;
}
route("cua.click", (ctx, args) => click(ctx, options(args)), {
  needsTab: true,
  mutating: true,
});
route("cua.doubleClick", (ctx, args) => click(ctx, options(args), true), {
  needsTab: true,
  mutating: true,
});
route(
  "cua.move",
  async (ctx, args) => {
    const input = options(args);
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...(await point(ctx, input)),
      modifiers: await modifierMask(ctx, input.keys),
    });
    return null;
  },
  { needsTab: true, mutating: true },
);
route(
  "cua.scroll",
  async (ctx, args) => {
    const input = options(args);
    const modifiers = await modifierMask(ctx, input.keypress);
    requireValue(
      Number.isFinite(input.scrollX) && Number.isFinite(input.scrollY),
    );
    // Position the real pointer along the same human trajectory before
    // applying the wheel at that point; never teleport the visual cursor.
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...(await point(ctx, input)),
      modifiers,
    });
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      ...(await point(ctx, input)),
      deltaX: input.scrollX,
      deltaY: input.scrollY,
      modifiers,
    });
    return null;
  },
  { needsTab: true, mutating: true },
);
aliases(
  ["cua.type", "dom.type"],
  async (ctx, args) => {
    stringData(options(args).text);
    await ctx.router.prepareInputFocus(ctx);
    await ctx.router.prepareKeyboardPointer(ctx);
    await ctx.router.send(ctx, "Input.insertText", {
      text: options(args).text,
    });
    return null;
  },
  { needsTab: true, mutating: true },
);
aliases(
  ["cua.keypress", "dom.keypress"],
  async (ctx, args) => {
    const keys = options(args).keys;
    await resolveKeys(ctx, keys);
    await ctx.router.prepareInputFocus(ctx);
    if (!(heldModifiers(ctx) & 7) && keys.length === 1 && !/^(?:Control|ControlOrMeta|Meta|Alt|Shift|Tab|Escape|F\d+)$/.test(keys[0]))
      await ctx.router.prepareKeyboardPointer(ctx);
    await pressKeys(ctx, keys, options(args).duration ?? 0);
    return null;
  },
  { needsTab: true, mutating: true },
);
route(
  "tab.keyboardDown",
  async (ctx, args) => {
    await keyDown(ctx, args.key);
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "tab.keyboardUp",
  async (ctx, args) => {
    await keyUp(ctx, args.key);
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "tab.press",
  async (ctx, args) => {
    const keys = chord(args.key, options(args).modifiers);
    await resolveKeys(ctx, keys);
    await ctx.router.prepareInputFocus(ctx);
    if (!(heldModifiers(ctx) & 7) && keys.length === 1 && !/^(?:Control|ControlOrMeta|Meta|Alt|Shift|Tab|Escape|F\d+)$/.test(keys[0]))
      await ctx.router.prepareKeyboardPointer(ctx);
    await pressKeys(ctx, keys);
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
// Keep keyboard input bound to the exact focused node, not a re-query of
// the original selector that might now match a replacement input.
async function focusLocator(ctx,args) {
  await ctx.router.prepareInputFocus(ctx);
  const receipt = await ctx.router.page(ctx,{...args,command:"focus"});
  await ctx.router.prepareKeyboardPointer(ctx, { ref: receipt.ref, expectedDocumentToken: receipt.documentToken,
    framePath: args.locator?.framePath ?? args.framePath ?? [], expectedFrameId: receipt.frameId });
  return async () => {
    ctx.signal?.throwIfAborted();
    await ctx.router.page(ctx,{command:"assertFocus",ref:receipt.ref,expectedDocumentToken:receipt.documentToken,
      framePath:args.locator?.framePath ?? args.framePath ?? [],expectedFrameId:receipt.frameId});
  };
}
route(
  "locator.press",
  async (ctx, args) => {
    const keys = chord(args.value, options(args).modifiers);
    await resolveKeys(ctx, keys);
    const verifyFocus = await focusLocator(ctx,args);
    await verifyFocus();
    await pressKeys(ctx, keys);
    return null;
  },
  { needsTab: true, mutating: true },
);
for (const method of ["locator.type", "locator.pressSequentially"])
  route(
    method,
    async (ctx, args) => {
      stringData(args.value);
      const delayMs = options(args).delayMs ?? 0;
      requireValue(Number.isFinite(delayMs) && delayMs >= 0);
      const verifyFocus = await focusLocator(ctx,args);
      for (const character of args.value) {
        await verifyFocus();
        await pressKeys(ctx, [character]);
        if (delayMs > 0) await ctx.router.delay(ctx, delayMs);
      }
      return null;
    },
    { needsTab: true, mutating: true },
  );
route(
  "cua.drag",
  async (ctx, args) => {
    const input = options(args);
    const modifiers = await modifierMask(ctx, input.keys);
    requireValue(
      Array.isArray(input.path) &&
        input.path.length >= 2 &&
        input.path.length <= 1000,
    );
    const first = await point(ctx, input.path[0]);
    await ctx.router.prepareMousePress(ctx);
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...first,
      ...(modifiers ? { modifiers } : {}),
    });
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...first,
      button: "left",
      clickCount: 1,
      ...(modifiers ? { modifiers } : {}),
    });
    for (const p of input.path.slice(1))
      await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        ...(await point(ctx, p)),
        button: "left",
        buttons: 1,
        modifiers,
      });
    const last = input.path.at(-1);
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      ...last,
      button: "left",
      clickCount: 1,
      ...(modifiers ? { modifiers } : {}),
    });
    return null;
  },
  { needsTab: true, mutating: true },
);
async function resolveActionTarget(ctx, args) {
  let found, previous, pendingReason;
  let scrollRequested = false;
  // Chromium can change the page viewport when its native debugger attaches
  // (notably by adding a debugging infobar). Attach before measuring or
  // scrolling the target; attaching only on the first mouse event can shift
  // the page after preflight and send a trusted click to the wrong element.
  await ctx.router.attach(ctx);
  await readyForInput(ctx, args.locator?.framePath ?? args.framePath ?? []);
  const sameLayout = (left, right) =>
    left && right &&
    ["x", "y"].every((key) =>
      Math.abs(left.point[key] - right.point[key]) <= 1,
    ) &&
    ["x", "y", "width", "height"].every((key) =>
      Math.abs(left.rect[key] - right.rect[key]) <= 1,
    ) &&
    left.ref === right.ref &&
    left.documentToken === right.documentToken &&
    left.frameId === right.frameId;
  // Two matching native observations give the layout a chance to settle
  // after scrolling. Only pre-input observations may repeat, never the click.
  try {
    await ctx.router.poll(ctx, async () => {
      const next = await ctx.router.page(ctx, {
        ...args,
        ...options(args),
        command: "resolve",
        reportPendingReason: true,
        ...(scrollRequested ? { noScroll: true } : {}),
      });
      if (!next || next.pendingReason) {
        pendingReason = next?.pendingReason;
        previous = undefined;
        return false;
      }
      pendingReason = undefined;
      // A missing target did not establish a usable scroll position. If it
      // appears later below the viewport, its first observation must still be
      // allowed to scroll it into view.
      scrollRequested = true;
      const stable = sameLayout(previous, next);
      previous = next;
      if (!stable) return false;
      // Native mouse movement later re-resolves this exact ref before pressing,
      // so another pre-move snapshot cannot prove that the final point is safe.
      found = next;
      return true;
    });
  } catch (cause) {
    if (cause instanceof BrowserActionError && cause.code === "TIMEOUT" &&
      ["element_not_found", "element_not_actionable", "element_blocked"].includes(pendingReason)) {
      throw new BrowserActionError("INVALID_TARGET", "The locator did not become actionable before its deadline.", { reason: pendingReason });
    }
    throw cause;
  }
  ctx.router.recordInteraction(ctx, "target-resolved");
  return found;
}
async function locatorClick(ctx, args, double = false) {
  const found = await resolveActionTarget(ctx, args);
  const input = options(args),
    expect = input.expect,
    framePath = args.locator?.framePath ?? args.framePath ?? [];
  // The native navigation event must be armed before input; top-level only.
  requireValue(
    !(expect?.kind === "navigation" && framePath.length),
    "INVALID_ARGUMENT",
    "For a nested frame, wait for its URL or a frame-local page condition.",
  );
  let navigation;
  if (expect?.kind === "navigation")
    navigation = await ctx.router.armWaiter(ctx, {
      event: "navigation",
      url: expect.url,
      waitUntil: expect.waitUntil ?? "load",
      timeoutMs:
        expect.timeoutMs ??
        Math.min(15000, requireBudget(ctx)),
    });
  try {
    const clicked = await click(
      ctx,
      {
        ...input,
        ...found.point,
        resolvedTarget: true,
        framePath,
        framePoint: found.framePoint,
        frameId: found.frameId,
        expectedRef: found.ref,
      },
      double,
    );
    if (!expect) return null;
    if (clicked?.dialogOpened)
      throw new BrowserActionError("EXPECTATION_UNCONFIRMED", "A native dialog is awaiting handling; the requested page condition is not confirmed.", { dispatched: true, effect: "unknown", reason: "dialog_opened_after_input" });
    try {
      if (navigation) {
        await ctx.router.getWaiter(ctx, navigation.id);
        return {
          matched: true,
          snapshot: {
            ...ctx.router.target(ctx.target.tabId, ctx.lease),
            ...(await ctx.router.page(ctx, { command: "snapshot" })),
          },
        };
      }
      const result = await ctx.router.waitForCondition(ctx, {
        condition: expect,
        framePath,
      });
      ctx.router.feedback(ctx, "effect-confirmed");
      return result;
    } catch (cause) {
      ctx.signal?.throwIfAborted();
      if (
        cause instanceof BrowserActionError &&
        ["TIMEOUT", "STALE_REF", "INVALID_TARGET", "WAITER_GONE"].includes(
          cause.code,
        )
      )
        throw new BrowserActionError(
          "EXPECTATION_UNCONFIRMED",
          "The page did not confirm the expected result. Input was already sent; observe before taking further action.",
          { dispatched: true, effect: "unknown" },
        );
      throw cause;
    }
  } finally {
    if (navigation)
      await ctx.router.cancelWaiter(ctx, navigation.id).catch(() => {});
  }
}
route("locator.click", (ctx, args) => locatorClick(ctx, args), {
  needsTab: true,
  mutating: true,
});
route("locator.dblclick", (ctx, args) => locatorClick(ctx, args, true), {
  needsTab: true,
  mutating: true,
});
aliases(
  ["tab.click", "frame.click", "dom.click", "dom.doubleClick"],
  async (ctx, args) => {
    await locatorClick(
      ctx,
      { ...args, ref: args.ref ?? options(args).node_id },
      ctx.method === "dom.doubleClick",
    );
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
route(
  "tab.hover",
  async (ctx, args) => {
    const node = await resolveActionTarget(ctx, args);
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...node.point,
    });
    ctx.router.feedback(ctx, "hover");
    return ctx.router.actionResult(ctx);
  },
  { needsTab: true, mutating: true },
);
for (const [method, desired] of [
  ["check", true],
  ["uncheck", false],
  ["setChecked", null],
])
  route(
    `locator.${method}`,
    async (ctx, args) => {
      const wanted = desired ?? args.checked;
      requireValue(typeof wanted === "boolean");
      const observed = await ctx.router.page(ctx,{...args,command:"checked",captureRef:true});
      const changed = observed.checked !== wanted;
      const exact = {ref:observed.ref,expectedDocumentToken:observed.documentToken,
        framePath:args.locator?.framePath ?? args.framePath ?? [],expectedFrameId:observed.frameId};
      return verifyWrite(ctx, args, exact, {kind:"checked",checked:wanted}, async () => {
        if (!changed) return;
        // Resolve, actuate and confirm the same original checkable element.
        // A matching replacement must not be mistaken for its result.
        await locatorClick(ctx,{...exact,options:{...args.options,expect:undefined}});
      }, changed);
    },
    { needsTab: true, mutating: true },
  );
route("tab.markHandoff", (ctx) => ctx.router.releaseTab(ctx), {
  needsTab: true,
  mutating: true,
});
route("tab.markDeliverable", (ctx) => ctx.router.markDeliverable(ctx), {
  needsTab: true,
});
route("tab.getJsDialog", async (ctx) => ctx.router.dialog(ctx), {
  needsTab: true,
});
route(
  "dialogs.accept",
  async (ctx, args) => ctx.router.handleDialog(ctx, true, args),
  { needsTab: true, mutating: true },
);
route(
  "dialogs.dismiss",
  async (ctx, args) => ctx.router.handleDialog(ctx, false, args),
  { needsTab: true, mutating: true },
);
route(
  "dev.logs",
  async (ctx, args) => {
    await ctx.router.send(ctx, "Runtime.enable", {});
    return ctx.router.logs(ctx, options(args));
  },
  {
    needsTab: true,
  },
);

route("waiters.arm", (ctx, args) => ctx.router.armWaiter(ctx, args), {
  needsTab: true,
});
route("waiters.get", (ctx, args) => ctx.router.getWaiter(ctx, args.id), {
  needsTab: true,
});
route("waiters.cancel", (ctx, args) => ctx.router.cancelWaiter(ctx, args.id), {
  needsTab: true,
});
route("tab.downloads", (ctx) => ctx.router.downloads(ctx), { needsTab: true });
route(
  "downloads.path",
  (ctx, args) => ctx.router.downloadPath(ctx, args.downloadId),
  { needsTab: true },
);
route("ax.snapshot", (ctx) => ctx.router.axSnapshot(ctx), { needsTab: true });
route("ax.get", (ctx, args) => ctx.router.axState(ctx, args), {
  needsTab: true,
});
route(
  "ax.click",
  async (ctx, args) => {
    const input = options(args);
    const duration = input.duration ?? 0;
    requireValue(Number.isFinite(duration) && duration >= 0 && duration <= 30);
    const keys = input.key ? chord(input.key) : [];
    const descriptions = await resolveKeys(ctx, keys);
    const p = await ctx.router.axPoint(ctx, args.element);
    await ctx.router.prepareMousePress(ctx);
    const acquired = [];
    let failure;
    try {
      for (const description of descriptions) {
        if (!ctx.router.heldKey(ctx, description)) acquired.push(description);
        await keyDown(ctx, description.key);
      }
      await click(ctx, {
        ...p,
        button:
          { l: "left", r: "right", m: "middle" }[input.mouseButton] ??
          input.mouseButton,
        clickCount: input.clickCount,
        duration,
        modifiers: keys,
      });
    } catch (cause) {
      failure = cause;
    }
    for (const key of acquired.reverse())
      try {
        await ctx.router.releaseKey(ctx, key);
      } catch {
        failure ??= new BrowserActionError(
          "CDP_DISCONNECTED",
          "The native key cleanup is not confirmed.",
          { dispatched: true, effect: "unknown" },
        );
      }
    if (failure) throw failure;
    return null;
  },
  { needsTab: true, mutating: true },
);
route(
  "ax.drag",
  (ctx, args) =>
    routes["cua.drag"].handle(ctx, { options: { path: [args.from, args.to] } }),
  { needsTab: true, mutating: true },
);
route(
  "ax.scroll",
  async (ctx, args) => {
    const p = await ctx.router.axPoint(ctx, args.element),
      direction = {
        up: [0, -1],
        u: [0, -1],
        down: [0, 1],
        d: [0, 1],
        left: [-1, 0],
        l: [-1, 0],
        right: [1, 0],
        r: [1, 0],
      }[args.direction],
      pages = args.pages ?? 1;
    requireValue(
      direction && Number.isFinite(pages) && pages > 0 && pages <= 1000,
    );
    const layout = await ctx.router.send(ctx, "Page.getLayoutMetrics", {}),
      viewport = layout.cssVisualViewport ?? layout.visualViewport;
    const width = viewport?.clientWidth ?? viewport?.width,
      height = viewport?.clientHeight ?? viewport?.height;
    requireValue(Number.isFinite(width) && Number.isFinite(height));
    await ctx.router.send(ctx, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      ...p,
      deltaX: direction[0] * pages * width,
      deltaY: direction[1] * pages * height,
    });
    return null;
  },
  { needsTab: true, mutating: true },
);
route(
  "ax.pressKey",
  async (ctx, args) => {
    const keys = chord(args.key);
    await resolveKeys(ctx, keys);
    if (args.elementIndex !== null)
      await ctx.router.axFocus(ctx, args.elementIndex);
    await pressKeys(ctx, keys, options(args).duration ?? 0);
    return null;
  },
  { needsTab: true, mutating: true },
);
route(
  "ax.typeText",
  async (ctx, args) => {
    stringData(args.text);
    if (args.elementIndex !== null)
      await ctx.router.axFocus(ctx, args.elementIndex);
    else await ctx.router.prepareKeyboardPointer(ctx);
    await ctx.router.send(ctx, "Input.insertText", { text: args.text });
    return null;
  },
  { needsTab: true, mutating: true },
);
route(
  "ax.setValue",
  async (ctx, args) => {
    stringData(args.value);
    await ctx.router.prepareAxKeyboardPointer(ctx, args.elementIndex);
    return ctx.router.axNodeCommand(ctx, args.elementIndex, {
      command: "setValue",
      value: args.value,
    });
  },
  { needsTab: true, mutating: true },
);
route(
  "ax.selectText",
  async (ctx, args) => {
    text(args.text, 65536);
    const input = options(args);
    requireValue(
      ["text", "cursor_before", "cursor_after"].includes(
        input.selectionType ?? "text",
      ),
    );
    await ctx.router.axNodeCommand(ctx, args.elementIndex, {
      command: "selectText",
      text: args.text,
      ...fields(input, ["prefix", "suffix", "selectionType"]),
    });
    return null;
  },
  { needsTab: true, mutating: true },
);
route(
  "ax.performSecondaryAction",
  (ctx, args) => ctx.router.axSecondary(ctx, args.elementIndex, args.action),
  { needsTab: true, mutating: true },
);
route(
  "ax.paste",
  async (ctx, args) => {
    stringData(args.text);
    const format = options(args).format ?? "text";
    requireValue(["text", "html", "md"].includes(format));
    requireValue(
      format !== "md" || typeof args.html === "string",
      "CAPABILITY_NOT_ALLOWED",
      "Markdown paste requires the approved Markdown rendering adapter.",
    );
    await resolveKeys(ctx, ["ControlOrMeta", "v"]);
    if (args.elementIndex !== null)
      await ctx.router.axFocus(ctx, args.elementIndex);
    else await ctx.router.prepareKeyboardPointer(ctx);
    const entries =
      format === "text"
        ? [{ mimeType: "text/plain", text: args.text }]
        : [
            {
              mimeType: "text/html",
              text: format === "md" ? args.html : args.text,
            },
            ...(format === "md"
              ? [{ mimeType: "text/plain", text: args.text }]
              : []),
          ];
    await writeClipboard(ctx, [{ entries }]);
    await pressKeys(ctx, ["ControlOrMeta", "v"], 0, ["Paste"]);
    return null;
  },
  { needsTab: true, mutating: true },
);
route(
  "webmcp.listTools",
  async (ctx) => (await ctx.router.webMcpSnapshot(ctx)).tools,
  { needsTab: true },
);
route("webmcp.fetchTools", (ctx) => ctx.router.webMcpSnapshot(ctx), {
  needsTab: true,
});
route("webmcp.invokeTool", (ctx, args) => ctx.router.webMcpInvoke(ctx, args), {
  needsTab: true,
  mutating: true,
});
route("tab.setFiles", (ctx, args) => ctx.router.setFiles(ctx, args), {
  needsTab: true,
  mutating: true,
});
route("fileChoosers.setFiles", (ctx, args) => ctx.router.setFiles(ctx, args), {
  needsTab: true,
  mutating: true,
});
route("tab.resumeUserControl", (ctx) => ctx.router.resumeUserControl(ctx), {
  needsTab: true,
});
route("pageAssets.list", (ctx) => listAssets(ctx), { needsTab: true });
route(
  "tabs.createTemporary",
  (ctx, args) => ctx.router.createTemporary(ctx, args),
  { mutating: true },
);
route(
  "tabs.closeTemporary",
  (ctx, args) => ctx.router.closeTemporary(ctx.lease, nativeId(args.id)),
  {},
);
route("pageAssets.plan", (ctx, args) => planAssets(ctx, args), {
  needsTab: true,
});
route("pageAssets.download", (ctx, args) => downloadAssets(ctx, args.urls), {
  needsTab: true,
});
route("pageAssets.bundle", (ctx, args) => bundleAssets(ctx, args), {
  needsTab: true,
});
route("content.plan", (ctx, args) => planContent(ctx, args), {
  needsTab: true,
});
route("content.export", (ctx, args) => exportContent(ctx, args), {
  needsTab: true,
});
route("tab.exportFile", (ctx, args) => exportContent(ctx, args), {
  needsTab: true,
});
for (const method of [
  "content.exportGsuite",
  "content.exportYouTubeTranscript",
  "cua.downloadMedia",
  "dom.downloadMedia",
  "locator.downloadMedia",
])
  route(method, (ctx, args) => exportContent(ctx, args), { needsTab: true });
for (const level of ["browser", "tab"]) {
  route(
    `capabilities.${level}List`,
    (ctx) => ctx.router.capabilities(ctx, level),
    { needsTab: level === "tab" },
  );
  route(
    `capabilities.${level}Get`,
    async (ctx, args) => {
      const infos = await ctx.router.capabilities(ctx, level, args.id);
      requireValue(
        infos.length === 1,
        "CAPABILITY_NOT_ALLOWED",
        "This browser capability is not defined.",
      );
      return infos[0];
    },
    { needsTab: level === "tab" },
  );
}
const diagnosticContext = (ctx) => ({ ...ctx, target: ctx.router.target(ctx.target.tabId, ctx.lease) });
for (const [name, handler, mutating] of [
  ["network.requests", (ctx, args) => ctx.router.network.requests(diagnosticContext(ctx), args.options ?? {}), true],
  ["network.request", (ctx, args) => ctx.router.network.request(diagnosticContext(ctx), args.id, args.options ?? {}), false],
  ["network.route", (ctx, args) => ctx.router.network.route(diagnosticContext(ctx), args.matcher, args.action), true],
  ["network.unroute", (ctx, args) => ctx.router.network.unroute(diagnosticContext(ctx), args.id), true],
  ["network.har.start", (ctx, args) => ctx.router.network.harStart(diagnosticContext(ctx), args.options ?? {}), true],
  ["network.har.stop", (ctx) => ctx.router.network.harStop(diagnosticContext(ctx)), true],
  ["storage.keys", (ctx, args) => ctx.router.storage.read(diagnosticContext(ctx), args.area, "keys", args.options ?? {}), false],
  ["storage.entries", (ctx, args) => ctx.router.storage.read(diagnosticContext(ctx), args.area, "entries", args.options ?? {}), false],
  ["storage.get", (ctx, args) => ctx.router.storage.read(diagnosticContext(ctx), args.area, "get", { ...args.options, key: args.key }), false],
  ["cookies.list", (ctx, args) => ctx.router.storage.cookies(diagnosticContext(ctx), args.options ?? {}), false],
  ["diagnostics.console", (ctx, args) => ctx.router.diagnostics.console(diagnosticContext(ctx), args.options ?? {}), true],
  ["diagnostics.errors", (ctx, args) => ctx.router.diagnostics.errors(diagnosticContext(ctx), args.options ?? {}), true],
  ["diagnostics.trace.start", (ctx, args) => ctx.router.diagnostics.traceStart(diagnosticContext(ctx), args.options ?? {}), true],
  ["diagnostics.trace.stop", (ctx) => ctx.router.diagnostics.traceStop(diagnosticContext(ctx)), true],
  ["visual.capture", (ctx, args) => ctx.router.visualDebugging.capture(diagnosticContext(ctx), args.options ?? {}), false],
  ["visual.diff", (ctx, args) => ctx.router.visualDebugging.diff(diagnosticContext(ctx), args.id, args.options ?? {}), false],
  ["visual.recording.start", (ctx, args) => ctx.router.visualDebugging.start(diagnosticContext(ctx), args.options ?? {}), true],
  ["visual.recording.stop", (ctx, args) => ctx.router.visualDebugging.stop(diagnosticContext(ctx), args.id), true],
  ["performance.timing", (ctx, args) => ctx.router.performance.timing(diagnosticContext(ctx), args.options ?? {}), false],
  ["performance.metrics", (ctx) => ctx.router.performance.metrics(diagnosticContext(ctx)), true],
  ["audit.accessibility", (ctx, args) => ctx.router.auditAccessibility(diagnosticContext(ctx), args.options ?? {}), true],
]) route(name, handler, { needsTab: true, mutating });
export const routeDefinitions = Object.freeze(Object.values(routes));

export function createBrowserRouter(
  chrome,
  { emit = () => {}, clock = now, persistOwned = async () => {}, visual } = {},
) {
  let binding,
    started = false,
    stopped = false,
    disposing,
    journalTail = Promise.resolve();
  const versions = new Map(),
    documents = new Map(),
    pointerPositions = new Map(),
    leases = new Map(),
    closedLeases = new Map(),
    owners = new Map(),
    removedTabIds = new Set(),
    queues = new Map(),
    listeners = [],
    wakeups = new Set();
  const leaseOpenFailures = new WeakMap();
  const referenceOwnerClock = crypto.randomUUID();
  let referenceOwnerSequence = 0, referenceActionSequence = 0;
  const eventBuffer = [],
    logs = [],
    dialogs = new Map(),
    clickDialogWaiters = new Map(),
    children = new Map(),
    executionContexts = new Map(),
    auditEntries = [],
    waiters = new Map(),
    downloadRecords = new Map(),
    downloadMarks = new Map(),
    webMcpPending = new Map(),
    webMcpEarly = new Map();
  let eventSequence = 0,
    eventBytes = 0,
    eventDiscardedThrough = 0,
    dialogSequence = 0,
    auditSequence = 0,
    auditTruncated = false;
  const target = (tabId, lease) => ({
    ...fields(binding ?? {}, targetFields),
    ...(tabId === undefined
      ? {}
      : {
          tabId: String(tabId),
          pageVersion: version(tabId),
          ...(lease?.epochs?.has(Number(tabId))
            ? { controlEpoch: lease.epochs.get(Number(tabId)) }
            : {}),
        }),
  });
  const version = (id) => versions.get(String(id)) ?? 1;
  const webMcpIdentityError = () => new BrowserActionError(
    "UNKNOWN_RESULT",
    "The original WebMCP document or control identity changed before completion.",
    { dispatched: true, effect: "unknown" },
  );
  const invalidateWebMcpPending = (lease, tabId) => {
    const current = target(String(tabId), lease);
    for (const pending of webMcpPending.values())
      if (pending.leaseId === lease.id && pending.tabId === tabId &&
          (pending.pageVersion !== current.pageVersion || pending.controlEpoch !== current.controlEpoch))
        pending.reject(webMcpIdentityError());
    for (const [id, early] of webMcpEarly)
      if (early.leaseId === lease.id && early.tabId === tabId &&
          (early.pageVersion !== current.pageVersion || early.controlEpoch !== current.controlEpoch))
        webMcpEarly.delete(id);
  };
  const on = (event, fn) => {
    if (!event?.addListener) return;
    event.addListener(fn);
    listeners.push(() => event.removeListener(fn));
  };
  // Correlate only an exact, live, unpredictable mark generated by this Run.
  // Chrome can report the numeric DownloadItem before or after its filename
  // decision and CDP's GUID. A URL, timestamp or original basename is not proof.
  const associateNativeDownload = (item) => {
    const marker = downloadMarker(item?.filename);
    const mark = marker && downloadMarks.get(marker);
    if (!mark || !Number.isSafeInteger(item.id)) return undefined;
    if (mark.nativeId !== undefined && mark.nativeId !== item.id) mark.ambiguous = true;
    else mark.nativeId = item.id;
    return mark.ambiguous ? undefined : mark;
  };
  on(chrome.downloads?.onCreated, associateNativeDownload);
  on(chrome.downloads?.onChanged, (delta) => {
    if (typeof delta?.filename?.current === "string")
      associateNativeDownload({ id: delta.id, filename: delta.filename.current });
  });
  // Register synchronously so a restarted MV3 worker always releases the
  // browser's filename decision. Lost in-memory marks never authorize a file.
  on(chrome.downloads?.onDeterminingFilename, (item, suggest) => {
    let destination;
    try {
      const mark = associateNativeDownload(item);
      if (mark) {
        // Chrome permits a per-download relative path only below its own
        // Downloads directory. Only our filename decision enables the
        // single-file grant; correlation by itself does not.
        const filename = item.filename.split(/[\\/]/).pop();
        destination = {
          filename: `Nexum/${filename}`,
          conflictAction: "uniquify",
        };
        mark.destinationConfirmed = true;
      }
    } finally {
      suggest(destination);
    }
  });
  const ownedDownloadMark = (ctx, value) => {
    const mark = value?.marker && downloadMarks.get(value.marker);
    return mark && !mark.ambiguous && mark.guid === value.id &&
      mark.leaseId === ctx.lease.id && mark.runId === ctx.runId &&
      mark.tabId === nativeId(ctx.target.tabId) &&
      mark.controlEpoch === ctx.target.controlEpoch ? mark : undefined;
  };
  const verifyTarget = (value) => {
    record(value);
    requireValue(
      binding && targetFields.every((key) => value[key] === binding[key]),
      "STALE_REF",
      "The target belongs to another browser connection.",
    );
    if (value.tabId !== undefined) nativeId(value.tabId);
    if (value.controlEpoch !== undefined) {
      text(value.controlEpoch, 256);
      requireValue(
        !/[\r\n]/.test(value.controlEpoch),
        "INVALID_TARGET",
        "A control epoch must be opaque single-line identity text.",
      );
    }
  };
  const active = (lease) => {
    requireValue(
      lease && !lease.ended && !stopped,
      "INVALID_TARGET",
      "The control lease is no longer active.",
    );
    requireValue(
      !lease.revoked,
      "USER_TAKEOVER",
      "The user ended this run's browser control.",
    );
  };
  const assertControlUrl = (value) => {
    if (typeof value !== "string") return;
    let url;
    try { url = new URL(value); } catch { return; }
    // Blob documents created by an extension retain that extension's origin.
    if (url.protocol === "blob:") {
      try { url = new URL(url.pathname); } catch { return; }
    }
    requireValue(url.protocol !== "chrome-extension:" || url.hostname.toLowerCase() !== chrome.runtime.id,
      "CAPABILITY_NOT_ALLOWED", "This Browser extension's own pages cannot be controlled.");
  };
  const assertControlTab = async (id) => {
    const tab = await requireIncognitoAccess(chrome, await chrome.tabs.get(id));
    // pendingUrl fences a navigation before its new document commits. Never
    // trust a caller's cached target or the URL observed when it was claimed.
    assertControlUrl(tab.url);
    assertControlUrl(tab.pendingUrl);
    return tab;
  };
  const canClaim = (lease, id) => {
    active(lease);
    requireValue(!lease.observedClosedTabs?.has(id), "TARGET_GONE", "The original native browser tab is closed.", "tab_closed");
    requireValue(
      !lease.closedTabs?.has(id),
      "INVALID_TARGET",
      "This native tab was already closed by this run.",
    );
    requireValue(
      !lease.handedOff.has(id),
      "INVALID_TARGET",
      "This run already handed this target back to the user.",
    );
    requireValue(
      !owners.has(id) || owners.get(id) === lease.id,
      "TAB_ALREADY_CLAIMED",
      "Another run controls this tab.",
    );
  };
  const claim = (lease, id) => {
    canClaim(lease, id);
    if (owners.get(id) !== lease.id || !lease.referenceOrders?.has(id))
      (lease.referenceOrders ??= new Map()).set(id, ++referenceOwnerSequence);
    owners.set(id, lease.id);
    lease.tabs.add(id);
  };
  const releaseReferenceWorlds = async (lease, worlds, actionId) => {
    if (!worlds?.size) return;
    const entries = [...worlds.values()];
    worlds.clear();
    let timer;
    // Ref caches are not native input/attachment receipts. A gone, paused or
    // inaccessible document is reclaimed on the next valid owner instead.
    // Late cleanup is fenced by exact document version, owner and action.
    const work = Promise.allSettled(entries.map(async (entry) => {
      if (owners.get(entry.tabId) !== lease.id) return;
      await assertControlTab(entry.tabId);
      if (owners.get(entry.tabId) !== lease.id) return;
      const input = { ...entry.identity, command: actionId ? "releaseActionReferences" : "releaseReferences", ...(actionId ? { referenceAction: actionId } : {}) };
      if (entry.executionContextId === undefined)
        await chrome.scripting.executeScript({ target: { tabId: entry.tabId }, world: "ISOLATED", func: pageCommand, args: [input] });
      else if (lease.attached.has(entry.tabId))
        await chrome.debugger.sendCommand({ tabId: entry.tabId, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}) }, "Runtime.callFunctionOn", { executionContextId: entry.executionContextId, functionDeclaration: pageCommand.toString(), arguments: [{ value: input }], awaitPromise: true, returnByValue: true });
    }));
    try { await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, 250); })]); }
    finally { clearTimeout(timer); }
  };
  const releaseTabReferences = async (lease, id) => {
    const worlds = lease.referenceWorlds?.get(id);
    lease.referenceWorlds?.delete(id);
    await releaseReferenceWorlds(lease, worlds);
  };
  const appendEvent = (source, method, params) => {
    if (!binding) return;
    if (
      method === "Page.downloadWillBegin" &&
      typeof params.url === "string" &&
      /^data:/i.test(params.url) &&
      params.url.length > maxEventBytes
    ) {
      eventSequence++;
      eventDiscardedThrough = eventSequence;
      return;
    }
    const event = {
      method,
      params,
      sequence: ++eventSequence,
      source: {
        ...target(source.tabId, leases.get(owners.get(source.tabId))),
        ...(source.sessionId
          ? {
              sessionId: source.sessionId,
              targetId: children.get(source.sessionId)?.targetId,
            }
          : {}),
      },
    };
    const size = encoder.encode(JSON.stringify(event)).byteLength;
    if (size > maxEventBytes) {
      eventDiscardedThrough = event.sequence;
      return;
    }
    eventBuffer.push({ event, size });
    eventBytes += size;
    while (eventBuffer.length > 1000 || eventBytes > maxEventBytes) {
      const removed = eventBuffer.shift();
      eventBytes -= removed.size;
      eventDiscardedThrough = Math.max(
        eventDiscardedThrough,
        removed.event.sequence,
      );
    }
    emit({ type: "event", event: "cdp", value: event });
  };
  const settleWaiter = (waiter, value, cause) => {
    if (waiter.settled) return;
    // The timer can be suspended in an inactive Worker. A late event
    // cannot win merely because its timer callback has not run yet.
    if (!cause && performance.now() >= waiter.deadlineAt)
      cause = timeoutError("The browser event was not observed before its deadline.");
    waiter.settled = true;
    waiter.timer?.clear();

    if (cause) {
      waiter.error = cause;
      waiter.reject(cause);
    } else {
      waiter.value = value;
      waiter.resolve(value);
    }
    if (waiter.event === "filechooser") {
      const lease = leases.get(waiter.leaseId);
      if (lease) void syncChooserIntercept(lease, waiter.tabId).catch(() => {});
    }
    if (waiter.event === "download") {
      const lease = leases.get(waiter.leaseId);
      if (lease) {
        void syncDownloadIntercept(lease, waiter.tabId).catch(() => {});
        void stopLocalDownloadClick(lease, waiter.tabId).catch(() => {});
      }
    }
  };
  const syncDownloadIntercept = (lease, tabId) => {
    const queues = (lease.downloadSync ??= new Map()),
      before = queues.get(tabId) ?? Promise.resolve();
    const task = before
      .catch(() => {})
      .then(async () => {
        if (owners.get(tabId) !== lease.id || !lease.attached.has(tabId))
          return;
        const managed = (lease.downloadIntercept ??= new Set()),
          uncertain = (lease.downloadUncertain ??= new Set());
        if (uncertain.has(tabId)) {
          await chrome.debugger.sendCommand({ tabId }, "Fetch.disable", {});
          managed.delete(tabId);
          uncertain.delete(tabId);
          lease.downloadRequests?.delete(tabId);
        }
        const downloadsWanted =
          !lease.ended &&
          !lease.revoked &&
          !lease.rawFetch?.has(tabId) &&
          [...waiters.values()].some(
            (waiter) =>
              waiter.leaseId === lease.id &&
              waiter.tabId === tabId &&
              waiter.event === "download" &&
              !waiter.settled,
          );
        const networkWanted = !lease.ended && !lease.revoked && !lease.rawFetch?.has(tabId) && router.network?.hasRoutes(lease, tabId);
        const wanted = downloadsWanted || networkWanted;
        const signature = downloadsWanted ? "downloads" : networkWanted ? "network" : "none";
        const signatures = (lease.fetchPatternSignatures ??= new Map());
        if (wanted === managed.has(tabId) && (!wanted || signatures.get(tabId) === signature)) return;
        if (wanted) {
          managed.add(tabId);
          try {
            await chrome.debugger.sendCommand({ tabId }, "Fetch.enable", {
              patterns: downloadsWanted ? [
                { urlPattern: "*", requestStage: "Request" },
                { urlPattern: "*", requestStage: "Response" },
              ] : router.network.patterns(lease, tabId),
            });
            signatures.set(tabId, signature);
          } catch (cause) {
            uncertain.add(tabId);
            throw cause;
          }
        } else {
          await Promise.allSettled([
            ...(lease.downloadResponses?.get(tabId) ?? []),
          ]);
          try {
            await chrome.debugger.sendCommand({ tabId }, "Fetch.disable", {});
          } catch (cause) {
            uncertain.add(tabId);
            throw cause;
          }
          managed.delete(tabId);
          signatures.delete(tabId);
          lease.downloadRequests?.delete(tabId);
        }
      });
    queues.set(tabId, task);
    lease.pending.set(task, {
      tabId: String(tabId),
      actionId: `download_cleanup_${crypto.randomUUID()}`,
    });
    void task
      .finally(() => {
        lease.pending.delete(task);
        if (queues.get(tabId) === task) queues.delete(tabId);
      })
      .catch(() => {});
    return task;
  };
  const continueDownloadResponse = async (lease, tabId, params) => {
    let mark;
    try {
      const waiting = [...waiters.values()].some(
        (waiter) =>
          waiter.leaseId === lease.id &&
          waiter.tabId === tabId &&
          waiter.event === "download" &&
          waiter.ready &&
          !waiter.settled,
      );
      const requests = (lease.downloadRequests ??= new Map());
      if (!requests.has(tabId)) requests.set(tabId, new Set());
      const eligible = requests.get(tabId);
      if (
        params.responseStatusCode === undefined &&
        !params.responseErrorReason
      ) {
        // A response already in flight before arm-ready cannot be attributed
        // to the new wait. Observe both stages without changing the request.
        if (
          waiting &&
          typeof params.requestId === "string" &&
          eligible.size < 2048
        )
          eligible.add(params.requestId);
        await chrome.debugger.sendCommand({ tabId }, "Fetch.continueRequest", {
          requestId: params.requestId,
        });
        return;
      }
      const observedRequest = eligible.delete(params.requestId);
      if (
        waiting &&
        observedRequest &&
        !lease.ended &&
        !lease.revoked &&
        Number.isInteger(params.responseStatusCode) &&
        params.responseStatusCode >= 200 &&
        params.responseStatusCode < 300 &&
        !params.responseErrorReason &&
        downloadMarks.size < 1024
      ) {
        const marked = markedAttachment(
          params.responseHeaders,
          params.request?.url,
        );
        if (marked) {
          mark = {
            leaseId: lease.id,
            runId: lease.runId,
            tabId,
            controlEpoch: lease.epochs?.get(tabId),
          };
          downloadMarks.set(marked.marker, mark);
          await chrome.debugger.sendCommand(
            { tabId },
            "Fetch.continueResponse",
            {
              requestId: params.requestId,
              responseCode: params.responseStatusCode,
              ...(params.responseStatusText
                ? { responsePhrase: params.responseStatusText }
                : {}),
              responseHeaders: marked.headers,
            },
          );
          return;
        }
      }
    } catch {
      if (mark) mark.ambiguous = true;
    }
    // Unrelated responses and failed marking always continue unchanged.
    try {
      await chrome.debugger.sendCommand({ tabId }, "Fetch.continueRequest", {
        requestId: params.requestId,
      });
    } catch {
      // Detachment/Fetch.disable may already have resumed the request.
    }
  };
  const beforeDownloadClickExpiry = async (promise, expiresAt) => {
    const remaining = Math.max(0, expiresAt - Date.now());
    if (!remaining) return null;
    let timer;
    try {
      return await Promise.race([
        Promise.resolve(promise).catch(() => null),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const stopLocalDownloadClick = async (lease, tabId) => {
    const entry = lease.localDownloadClicks?.get(tabId),
      stops = (lease.localDownloadStops ??= new Map());
    if (!entry) return stops.get(tabId);
    entry.cancelled = true;
    lease.localDownloadClicks.delete(tabId);
    const task = (async () => {
      // A late arm cannot outlive this cleanup: after expiry the page-side
      // function refuses to install or act on its old marker.
      await beforeDownloadClickExpiry(entry.pending, entry.expiresAt);
      if (Date.now() >= entry.expiresAt) return;
      const result = await beforeDownloadClickExpiry(
        Promise.resolve().then(() =>
          chrome.scripting.executeScript({
            target: { tabId },
            world: "ISOLATED",
            func: manageLocalDownloadClick,
            args: [{ action: "disarm", marker: entry.marker }],
          }),
        ),
        entry.expiresAt,
      );
      if (result?.length === 1 && result[0].result === true) return;
      const remaining = Math.max(0, entry.expiresAt - Date.now());
      if (remaining) await sleep(remaining, undefined, wakeups);
    })();
    stops.set(tabId, task);
    lease.pending.set(task, {
      tabId: String(tabId),
      actionId: `download_click_cleanup_${crypto.randomUUID()}`,
    });
    try {
      await task;
    } finally {
      lease.pending.delete(task);
      if (stops.get(tabId) === task) stops.delete(tabId);
    }
  };
  const armLocalDownloadClick = async (ctx, tabId) => {
    if (
      downloadMarks.size >= 1024 ||
      ![...waiters.values()].some(
        (waiter) =>
          waiter.leaseId === ctx.lease.id &&
          waiter.tabId === tabId &&
          waiter.event === "download" &&
          waiter.ready &&
          !waiter.settled,
      )
    )
      return false;
    await stopLocalDownloadClick(ctx.lease, tabId);
    if (ctx.signal?.aborted || ctx.lease.ended || ctx.lease.revoked)
      return false;
    requireBudget(ctx);
    const marker = crypto.randomUUID().replaceAll("-", ""),
      expiresAt = Date.now() + 2000;
    downloadMarks.set(marker, {
      leaseId: ctx.lease.id,
      runId: ctx.runId,
      tabId,
      controlEpoch: ctx.lease.epochs?.get(tabId),
    });
    const entry = { marker, expiresAt, cancelled: false },
      clicks = (ctx.lease.localDownloadClicks ??= new Map());
    entry.pending = Promise.resolve().then(() => {
      requireBudget(ctx);
      return chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        func: manageLocalDownloadClick,
        args: [{ action: "arm", marker, expiresAt }],
      });
    });
    clicks.set(tabId, entry);
    const result = await beforeDownloadClickExpiry(entry.pending, expiresAt);
    if (
      result?.length !== 1 ||
      result[0].result !== true ||
      Date.now() >= expiresAt ||
      entry.cancelled ||
      ctx.signal?.aborted ||
      ctx.lease.ended ||
      ctx.lease.revoked ||
      ![...waiters.values()].some(
        (waiter) =>
          waiter.leaseId === ctx.lease.id &&
          waiter.tabId === tabId &&
          waiter.event === "download" &&
          waiter.ready &&
          !waiter.settled,
      )
    ) {
      await stopLocalDownloadClick(ctx.lease, tabId);
      downloadMarks.delete(marker);
      return false;
    }
    return true;
  };
  const syncChooserIntercept = (lease, tabId) => {
    const queues = (lease.chooserSync ??= new Map()),
      before = queues.get(tabId) ?? Promise.resolve();
    const task = before
      .catch(() => {})
      .then(async () => {
        if (owners.get(tabId) !== lease.id || !lease.attached.has(tabId))
          return;
        const wanted =
          !lease.ended &&
          !lease.revoked &&
          [...waiters.values()].some(
            (waiter) =>
              waiter.leaseId === lease.id &&
              waiter.tabId === tabId &&
              waiter.event === "filechooser" &&
              !waiter.settled,
          );
        if (wanted === lease.fileChoosers.has(tabId)) return;
        await chrome.debugger.sendCommand(
          { tabId },
          "Page.setInterceptFileChooserDialog",
          { enabled: wanted },
        );
        if (wanted) lease.fileChoosers.add(tabId);
        else lease.fileChoosers.delete(tabId);
      });
    queues.set(tabId, task);
    lease.pending.set(task, {
      tabId: String(tabId),
      actionId: `chooser_cleanup_${crypto.randomUUID()}`,
    });
    void task
      .finally(() => {
        lease.pending.delete(task);
        if (queues.get(tabId) === task) queues.delete(tabId);
      })
      .catch(() => {});
    return task;
  };
  const cancelWaiter = (waiter) => {
    if (!waiter.settled)
      settleWaiter(
        waiter,
        undefined,
        new BrowserActionError(
          "WAITER_GONE",
          "The browser event waiter was cancelled.",
        ),
      );
    waiter.cancelled = true;
  };
  // Lifecycle cleanup settles owned waiters synchronously before stopping
  // other actions. An admitted waiters.get only observes that fixed receipt;
  // do not let the generic action abort replace its known terminal outcome.
  // This does not exempt arm, nested navigation waits, or native mutations.
  const stopLeaseAction = (controller, cause) => {
    if (!controller.waiterReceipt?.settled) controller.stop.abort(cause);
  };
  const activeNavigation = (details) =>
    details.frameId === 0 &&
    (!details.documentLifecycle || details.documentLifecycle === "active");
  const currentNavigationDocument = (details) => {
    const current = documents.get(String(details.tabId));
    return !current || !details.documentId || current === details.documentId;
  };
  const finishNavigation = (details, stage, candidates = waiters.values()) => {
    if (!activeNavigation(details) || !currentNavigationDocument(details)) return;
    for (const waiter of candidates)
      if (
        !waiter.settled &&
        waiter.event === "navigation" &&
        waiter.tabId === details.tabId &&
        (waiter.waitUntil === stage ||
          (stage === "load" && waiter.waitUntil === "domcontentloaded")) &&
        (!waiter.url || waiter.url === details.url)
      )
        settleWaiter(waiter, {
          type: "navigation",
          target: target(String(details.tabId), leases.get(waiter.leaseId)),
          url: details.url,
          pageVersion: version(details.tabId),
        });
  };
  const finishSameDocumentNavigation = (details) => {
    if (!activeNavigation(details) || !currentNavigationDocument(details)) return;
    // History/fragment changes have no new document load event. Confirm the
    // same active URL is already complete, and only settle waiters present
    // when the native event arrived (not waiters armed during the lookup).
    const candidates = [...waiters.values()].filter((waiter) =>
      !waiter.settled && waiter.event === "navigation" && waiter.tabId === details.tabId &&
      (!waiter.url || waiter.url === details.url));
    finishNavigation(details, "commit", candidates);
    if (!candidates.some(waiter => !waiter.settled && ["load", "domcontentloaded"].includes(waiter.waitUntil))) return;
    const pageVersion = version(details.tabId);
    void chrome.tabs.get(details.tabId).then((tab) => {
      if (version(details.tabId) === pageVersion && !tab.pendingUrl &&
          tab.url === details.url && tab.status === "complete")
        finishNavigation(details, "load", candidates);
    }).catch(() => {});
  };
  const ownedSnapshot = () =>
    [...leases.values()].flatMap((lease) =>
      [
        ...new Set([
          ...lease.intents,
          ...(lease.focusEmulations ?? []),
          ...(lease.temporaryTabs ?? []),
          ...[...(lease.clipboardStages?.values() ?? [])].map((stage) =>
            nativeId(stage.tabId),
          ),
        ]),
      ].map((tabId) => ({
        ...lease.metadata,
        tabId,
        keys: [...(lease.keys.get(tabId)?.values() ?? [])],
        buttons: [...(lease.buttons.get(tabId)?.values() ?? [])],
        viewport: lease.viewports.has(tabId),
        ...(lease.focusEmulations?.has(tabId) ? { focusEmulation: true } : {}),
        ...(lease.screenRecordingTabs?.has(tabId) ? { screenRecording: true } : {}),
        ...(lease.diagnosticIntents?.has(tabId) ? { diagnostics: lease.diagnosticIntents.get(tabId) } : {}),
        externallyDetached: lease.externallyDetached.has(tabId),
        streams: [...(lease.nativeStreams?.get(tabId) ?? [])],
        temporary: lease.temporaryTabs?.has(tabId) ?? false,
        attachmentIntent: lease.intents.has(tabId),
        clipboardStages: [...(lease.clipboardStages?.entries() ?? [])]
          .filter(([, stage]) => nativeId(stage.tabId) === tabId)
          .map(([token, stage]) => ({
            token,
            pageVersion: stage.pageVersion,
            kind: stage.kind ?? "clipboard",
          })),
      })),
    );
  const persist = () => {
    const task = journalTail.then(async () => {
      const records = ownedSnapshot();
      requireValue(
        records.length <= 10000 &&
          encoder.encode(JSON.stringify(records)).byteLength <= 4 * 1024 * 1024,
        "QUEUE_FULL",
        "The native attachment journal reached its bounded capacity.",
        "attachment_journal_limit",
      );
      await persistOwned(records);
    });
    journalTail = task.then(
      () => {},
      () => {},
    );
    return task;
  };
  const closeStream = async (tabId, handle) => {
    try {
      await chrome.debugger.sendCommand({ tabId }, "IO.close", { handle });
    } catch (cause) {
      if (!/Invalid stream handle/i.test(String(cause?.message ?? "")))
        throw cause;
    }
  };
  // Chrome may hold a native command indefinitely while a JavaScript dialog
  // pauses its renderer. A cancelled action must not hold the run's pending
  // queue forever; the native command may still have an unknown page effect,
  // so actual debugger detach remains a separate required cleanup step.
  const nativeWithStop = async (signal, invoke) => {
    signal?.throwIfAborted();
    const native = Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return invoke();
    });
    if (!signal) return native;
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      if (signal.aborted) onAbort();
      return await Promise.race([native, cancelled]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
  const optionalKeyboardProbe = async (ctx, read) => {
    // Optional coordinates and platform edit hints leave most of the action's
    // remaining budget to its original focus/fill/key behavior.
    const probe = narrowerBudget(ctx, Math.min(200, requireBudget(ctx) / 4));
    const stop = new AbortController();
    probe.signal = ctx.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal;
    const timer = deadlineTimer(probe.started + probe.budgetMs,
      () => stop.abort(timeoutError("The keyboard pointer observation did not finish in time.")));
    wakeups.add(timer.wake);
    try { return await nativeWithStop(probe.signal, () => read(probe)); }
    finally {
      timer.clear();
      wakeups.delete(timer.wake);
      stop.abort();
    }
  };
  const clearFocusEmulation = async (lease, tabId) => {
    if (!lease.focusEmulations?.has(tabId)) return;
    requireValue(!lease.externallyDetached.has(tabId), "CDP_DISCONNECTED",
      "The background input focus override could not confirm restoration.");
    try {
      await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: false });
    } catch {
      throw new BrowserActionError("CDP_DISCONNECTED",
        "The background input focus override could not confirm restoration.",
        { dispatched: true, effect: "unknown" });
    }
    lease.focusEmulations.delete(tabId);
    await persist();
  };
  const releaseControl = async (
    lease,
    tabId,
    { detach = true, dismissDialog = false } = {},
  ) => {
    if (!lease.attached.has(tabId) && !lease.intents.has(tabId)) return;
    for (const waiter of waiters.values())
      if (waiter.leaseId === lease.id && waiter.tabId === tabId)
        cancelWaiter(waiter);
    // An observed JavaScript dialog pauses its renderer. Dismiss the dialog
    // for a terminating run before other native cleanup commands; explicit
    // handoff keeps the dialog available for the user instead.
    const dialog = dialogs.get(String(tabId));
    if (dismissDialog && dialog && lease.attached.has(tabId)) {
      await chrome.debugger.sendCommand(
        { tabId },
        "Page.handleJavaScriptDialog",
        { accept: false },
      );
      if (dialogs.get(String(tabId)) === dialog)
        dialogs.delete(String(tabId));
    }
    if (!lease.attached.has(tabId) && !lease.externallyDetached.has(tabId)) {
      const targets = await chrome.debugger.getTargets();
      if (!targets.some((item) => item.tabId === tabId && item.attached))
        lease.externallyDetached.add(tabId);
    }
    await router.releaseDiagnostics(lease, tabId);
    if (lease.observedClosedTabs?.has(tabId)) {
      const entry = lease.localDownloadClicks?.get(tabId);
      if (entry) entry.cancelled = true;
      lease.localDownloadClicks?.delete(tabId);
    } else await stopLocalDownloadClick(lease, tabId);
    if (lease.attached.has(tabId)) await syncDownloadIntercept(lease, tabId);
    if (lease.externallyDetached.has(tabId)) {
      if (
        lease.keys.get(tabId)?.size ||
        lease.buttons.get(tabId)?.size ||
        lease.viewports.has(tabId) ||
        lease.focusEmulations?.has(tabId) ||
        lease.nativeStreams?.get(tabId)?.size ||
        lease.screenRecordingTabs?.has(tabId)
      )
        lease.unconfirmedControls = true;
    } else {
      for (const handle of lease.nativeStreams?.get(tabId) ?? [])
        await closeStream(tabId, handle);
      if (lease.fileChoosers.has(tabId)) {
        await chrome.debugger.sendCommand(
          { tabId },
          "Page.setInterceptFileChooserDialog",
          { enabled: false },
        );
        lease.fileChoosers.delete(tabId);
      }
      for (const entry of lease.buttons.get(tabId)?.values() ?? [])
        await chrome.debugger.sendCommand(
          entry.source,
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", ...entry.params, clickCount: 1 },
        );
      for (const entry of lease.keys.get(tabId)?.values() ?? [])
        await chrome.debugger.sendCommand(
          entry.source,
          "Input.dispatchKeyEvent",
          { type: "keyUp", ...entry.params, modifiers: 0 },
        );
      // Hidden documents still need the scoped focus override while their
      // held native buttons and keys are being physically released.
      await clearFocusEmulation(lease, tabId);
      if (lease.viewports.has(tabId))
        await chrome.debugger.sendCommand(
          { tabId },
          "Emulation.clearDeviceMetricsOverride",
          {},
        );
      if (!detach) {
        // Confirm effects while the actual page channel still exists. Do not claim target
        // destruction released a key, viewport or stream that never received native cleanup.
        lease.buttons.delete(tabId);
        lease.keys.delete(tabId);
        lease.viewports.delete(tabId);
        lease.nativeStreams?.delete(tabId);
        await persist();
        return;
      }
      lease.detaching.add(tabId);
      try {
        await chrome.debugger.detach({ tabId });
      } catch (cause) {
        const targets = await chrome.debugger.getTargets();
        requireValue(
          !targets.some((target) => target.tabId === tabId && target.attached),
          "CDP_DISCONNECTED",
          "The native attachment cleanup is not confirmed.",
        );
      } finally {
        lease.detaching.delete(tabId);
      }
    }
    lease.attached.delete(tabId);
    lease.intents.delete(tabId);
    lease.buttons.delete(tabId);
    lease.keys.delete(tabId);
    lease.viewports.delete(tabId);
    lease.focusEmulations?.delete(tabId);
    lease.rawFocusEmulations?.delete(tabId);
    lease.fileChoosers.delete(tabId);
    lease.downloadIntercept?.delete(tabId);
    lease.downloadUncertain?.delete(tabId);
    lease.downloadRequests?.delete(tabId);
    lease.rawFetch?.delete(tabId);
    lease.rawNetwork?.delete(tabId);
    lease.rawScreenRecording?.delete(tabId);
    lease.fetchPatternSignatures?.delete(tabId);
    for (const [marker, mark] of downloadMarks)
      if (mark.leaseId === lease.id && mark.tabId === tabId)
        downloadMarks.delete(marker);
    for (const [index, ref] of lease.axReferences ?? [])
      if (Number(ref.tabId) === tabId) lease.axReferences.delete(index);
    lease.axTextStates?.delete(String(tabId));
    lease.webMcpStates?.delete(tabId);
    lease.frameTargets?.delete(tabId);
    lease.frameParents?.delete(tabId);
    lease.nativeStreams?.delete(tabId);
    for (const [key, context] of executionContexts)
      if (context.tabId === tabId) executionContexts.delete(key);
    for (const child of children.values())
      if (child.tabId === tabId) child.active = false;
    await persist();
  };
  // Chrome can notify debugger detach before or after tabs.onRemoved.
  // Only a confirmed native removal is a target-local terminal event.
  const confirmedTabRemoved = (id) => {
    if (removedTabIds.has(id)) return;
    removedTabIds.add(id);
    if (removedTabIds.size > 10000) removedTabIds.delete(removedTabIds.values().next().value);
    const lease = leases.get(owners.get(id));
    if (lease) {
      lease.attached.delete(id);
      lease.externallyDetached.add(id);
      router.abandonDiagnostics(lease, id);
      if (!lease.closingTabs?.has(id) && !lease.closingTemporaryTabs?.has(id)) {
        (lease.observedClosedTabs ??= new Set()).add(id);
        const gone = new BrowserActionError("TARGET_GONE", "The original native browser tab is closed.", { reason: "tab_closed" });
        for (const waiter of waiters.values()) {
          if (waiter.leaseId !== lease.id || waiter.tabId !== id) continue;
          if (!waiter.settled) settleWaiter(waiter, undefined, gone);
          waiter.cancelled = true;
        }
        for (const controller of lease.controllers.values())
          if (controller.tabId === String(id)) stopLeaseAction(controller, gone);
        invalidateWebMcpPending(lease, id);
        lease.visualContexts?.delete(id);
        for (const [token, stage] of lease.clipboardStages ?? [])
          if (nativeId(stage.tabId) === id) lease.clipboardStages.delete(token);
        for (const [key, chooser] of lease.choosers ?? [])
          if (String(chooser.tabId) === String(id)) lease.choosers.delete(key);
        if (lease.temporaryTabs?.delete(id)) (lease.closedTemporaryTabs ??= new Set()).add(id);
        lease.createdTabs?.delete(id);
        // The native target is gone; never send more business actions to it.
        // Keep uncertain physical cleanup truthful and let endLease retry
        // any failed journal/resource cleanup instead of dropping evidence.
        const cleanup = Promise.resolve().then(async () => {
          if (lease.intents.has(id)) await releaseControl(lease, id);
          else await router.releaseDiagnostics(lease, id);
          lease.tabs.delete(id);
          if (owners.get(id) === lease.id) owners.delete(id);
          await persist();
        });
        lease.pending.set(cleanup, { tabId: String(id) });
        void cleanup.catch(() => { lease.unconfirmedControls = true; })
          .finally(() => lease.pending.delete(cleanup));
      }
    }
    pointerPositions.delete(id);
    versions.set(String(id), version(id) + 1);
    dialogs.delete(String(id));
    for (let i = eventBuffer.length - 1; i >= 0; i--) {
      const entry = eventBuffer[i];
      if (entry.event.source.tabId !== String(id)) continue;
      eventBuffer.splice(i, 1);
      eventBytes -= entry.size;
      eventDiscardedThrough = Math.max(eventDiscardedThrough, entry.event.sequence);
    }
    for (let i = logs.length - 1; i >= 0; i--)
      if (String(logs[i].tabId) === String(id)) logs.splice(i, 1);
    emit({ type: "event", event: "tab_closed", target: target(String(id)) });
    emit({ type: "tabs_changed" });
  };
  const revokeDetachedLease = (lease, id, reason) => {
    if (lease.ended || lease.revoked) return;
    lease.revoked = true;
    for (const controller of lease.controllers.values())
      controller.stop.abort(new BrowserActionError("USER_TAKEOVER",
        "The user ended this run's browser control.", { dispatched: true, effect: "unknown" }));
    for (const waiter of waiters.values())
      if (waiter.leaseId === lease.id) cancelWaiter(waiter);
    emit({ type: "event", event: "user_takeover", target: target(String(id), lease),
      leaseId: lease.id, value: { reason: reason === "canceled_by_user" ? "USER_TAKEOVER" : "CDP_DISCONNECTED" } });
  };
  const auditBudget = 10 * 1024 * 1024;
  const auditEpoch = crypto.randomUUID();
  const auditSizes = new WeakMap();
  let auditBytes = 2;
  const auditUrl = (value) => {
    try {
      const url = new URL(value);
      return ["http:", "https:", "chrome:", "edge:", "about:"].includes(
        url.protocol,
      )
        ? publicUrl(value)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const managementBefore = async (ctx, args) => {
    const [, namespace, method] = ctx.method.split("."),
      before = {};
    let tabs = [];
    if (namespace === "windows") {
      if (method === "update") {
        const window = await requireIncognitoAccess(chrome, await chrome.windows.get(nativeId(args.id), {
          populate: true,
        }));
        before.windows = [nativeWindow(ctx, { ...window, tabs: undefined })];
        tabs =
          window.tabs ?? (await chrome.tabs.query({ windowId: window.id }));
      } else if (options(args).tabId !== undefined)
        tabs = [await chrome.tabs.get(nativeId(options(args).tabId))];
    } else if (namespace === "tabs") {
      const ids =
        method === "group"
          ? arrayIds(options(args).tabIds)
          : method === "ungroup"
            ? arrayIds(args.ids ?? args.tabIds)
            : [tabIdOf(ctx, args)];
      tabs = await Promise.all(ids.map((id) => chrome.tabs.get(id)));
      const groupIds = new Set(
        tabs.filter((tab) => tab.groupId >= 0).map((tab) => tab.groupId),
      );
      if (method === "group" && options(args).groupId !== undefined)
        groupIds.add(nativeId(options(args).groupId));
      if (groupIds.size)
        before.groups = await Promise.all(
          [...groupIds].map(async (id) =>
            nativeGroup(await chrome.tabGroups.get(id)),
          ),
        );
    } else if (namespace === "tabGroups") {
      const group = await chrome.tabGroups.get(nativeId(args.id));
      before.groups = [nativeGroup(group)];
      tabs = await chrome.tabs.query({ groupId: group.id });
    } else if (namespace === "bookmarks" && method !== "create") {
      const nodes = await chrome.bookmarks.get(text(args.id, 256));
      before.bookmarks = nodes.map((node) => {
        const value = fields(node, ["id", "parentId", "index", "title"]),
          url = auditUrl(node.url);
        if (url !== undefined) value.url = url;
        return value;
      });
    }
    if (tabs.length) {
      for (const tab of tabs) await requireIncognitoAccess(chrome, tab);
      before.tabs = tabs.map((tab) => {
        const value = nativeTab(ctx, tab),
          url = tab.incognito === true ? undefined : auditUrl(tab.url);
        if (tab.incognito === true) value.title = "";
        if (url === undefined) delete value.url;
        else value.url = url;
        return value;
      });
    }
    requireValue(
      encoder.encode(JSON.stringify(before)).byteLength <= auditBudget,
      "OUTPUT_TOO_LARGE",
      "The management snapshot exceeds its audit budget.",
    );
    ctx.signal?.throwIfAborted();
    return before;
  };
  const trimAudit = () => {
    while (
      auditEntries.length &&
      (auditEntries.length > 1000 ||
        auditEntries[0].createdAt < clock() - 7 * 86400000 ||
        auditBytes > auditBudget)
    ) {
      const removed = auditEntries.shift();
      auditBytes -= auditSizes.get(removed) + (auditEntries.length ? 1 : 0);
      auditSizes.delete(removed);
      auditTruncated = true;
    }
  };
  const appendAudit = (ctx, before, value, outcome, previous) => {
    const [, namespace, method] = ctx.method.split(".");
    const changedIds =
      outcome !== "confirmed"
        ? []
        : namespace === "tabs"
          ? (before.tabs ?? []).map((tab) => tab.tabId)
          : value?.id !== undefined
            ? [String(value.id)]
            : namespace === "bookmarks"
              ? (before.bookmarks ?? []).map((node) => node.id)
              : [];
    const entry = previous ?? {
      id: `change_${++auditSequence}`,
      createdAt: clock(),
      runId: ctx.runId,
      operationId: ctx.operationId,
      namespace,
      method,
      before,
    };
    entry.changedIds = [...new Set(changedIds)];
    entry.outcome = outcome;
    if (!previous) {
      auditEntries.push(entry);
      const size = encoder.encode(JSON.stringify(entry)).byteLength;
      auditBytes += size + (auditEntries.length > 1 ? 1 : 0);
      auditSizes.set(entry, size);
    } else if (auditSizes.has(entry)) {
      const size = encoder.encode(JSON.stringify(entry)).byteLength;
      auditBytes += size - auditSizes.get(entry);
      auditSizes.set(entry, size);
    }
    trimAudit();
    return entry;
  };
  const router = {
    followSessionTab: false,
    async nativePlatform(ctx, optional = false) {
      if (optional) {
        try { return await optionalKeyboardProbe(ctx, probe => router.nativePlatform(probe)); }
        catch { ctx.signal?.throwIfAborted(); return undefined; }
      }
      requireBudget(ctx);
      const expired = Promise.withResolvers();
      const timer = deadlineTimer(ctx.started + ctx.budgetMs, () => expired.reject(timeoutError()));
      wakeups.add(timer.wake);
      try {
        const os = await nativeWithStop(ctx.signal, () => Promise.race([nativePlatformOS(chrome.runtime), expired.promise]));
        requireBudget(ctx);
        return os;
      } finally { timer.clear(); wakeups.delete(timer.wake); }
    },
    target,
    version,
    async claim(lease, id) {
      await assertControlTab(id);
      claim(lease, id);
    },
    assertControlUrl,
    incognitoAccess: () => incognitoAccess(chrome),
    canClaim,
    async releaseDocumentDiagnostics(lease, tabId) {
      router.storage.release(lease, tabId);
      await router.network.navigation(lease, tabId);
      await router.visualDebugging.release(lease, tabId);
    },
    async releaseDiagnostics(lease, tabId) {
      router.storage.release(lease, tabId);
      if (lease.externallyDetached.has(tabId)) {
        router.abandonDiagnostics(lease, tabId);
        await router.network.release(lease, tabId);
        await router.diagnostics.release(lease, tabId);
        return;
      }
      await router.network.release(lease, tabId);
      await router.diagnostics.release(lease, tabId);
      if (lease.recoveredDiagnosticControls) {
        await router.visualDebugging.recover(lease, tabId);
      }
      await router.visualDebugging.release(lease, tabId);
    },
    abandonDiagnostics(lease, tabId) {
      if (lease.screenRecordingTabs?.has(tabId) || lease.nativeStreams?.get(tabId)?.size)
        lease.unconfirmedControls = true;
      router.visualDebugging.abandon(lease, tabId);
      router.storage.release(lease, tabId);
    },
    auditAccessibility(ctx, args) { return auditAccessibility(ctx, args, ctx.chrome); },
    wake() {
      for (const wake of [...wakeups]) wake();
      for (const waiter of [...waiters.values()]) if (!waiter.settled) waiter.timer?.wake();
      visual?.wake?.();
    },
    start() {
      requireValue(
        !stopped,
        "INVALID_TARGET",
        "A stopped router cannot start.",
      );
      if (started) return;
      started = true;
      on(chrome.webNavigation?.onCommitted, (details) => {
        if (!activeNavigation(details)) return;
        const id = String(details.tabId);
        if (documents.get(id) !== details.documentId || !details.documentId) {
          documents.set(id, details.documentId);
          pointerPositions.delete(details.tabId);
          versions.set(id, version(id) + 1);
          dialogs.delete(id);
          const lease = leases.get(owners.get(details.tabId));
          if (lease) {
            // Chrome need not send toolResponded after destroying its document.
            // Settle that original await without claiming its page effect is known.
            invalidateWebMcpPending(lease, details.tabId);
            router.visualDebugging?.navigation(details.tabId);
            const task = router.releaseDocumentDiagnostics(lease, details.tabId);
            lease.pending.set(task, { tabId: id, actionId: `navigation_diagnostics_${crypto.randomUUID()}` });
            void task.finally(() => lease.pending.delete(task)).catch(() => { lease.unconfirmedControls = true; });
          }
        }
        finishNavigation(details, "commit");
        emit({
          type: "event",
          event: "navigation",
          target: target(id),
          value: { url: details.url, pageVersion: version(id) },
        });
      });
      on(chrome.webNavigation?.onDOMContentLoaded, (details) =>
        finishNavigation(details, "domcontentloaded"),
      );
      on(chrome.webNavigation?.onCompleted, (details) =>
        finishNavigation(details, "load"),
      );
      on(chrome.webNavigation?.onHistoryStateUpdated, finishSameDocumentNavigation);
      on(chrome.webNavigation?.onReferenceFragmentUpdated, finishSameDocumentNavigation);
      on(chrome.tabs.onRemoved, confirmedTabRemoved);
      on(chrome.tabs.onUpdated, (id, change) => {
        if (!chrome.webNavigation?.onCommitted && change.status === "loading") {
          versions.set(String(id), version(id) + 1);
          const lease = leases.get(owners.get(id));
          if (lease) invalidateWebMcpPending(lease, id);
        }
        emit({ type: "tabs_changed" });
      });
      on(chrome.tabs.onCreated, (tab) => { if (tab?.id !== undefined) removedTabIds.delete(tab.id); emit({ type: "tabs_changed" }); });
      on(chrome.tabs.onActivated, () => emit({ type: "tabs_changed" }));
      on(chrome.debugger?.onEvent, (source, method, params) => {
        const owner = owners.get(source.tabId),
          lease = owner && leases.get(owner);
        if (!lease?.attached.has(source.tabId)) return;
        router.network.event(lease, source, method, params);
        router.diagnostics.event(lease, source, method, params, target(String(source.tabId), lease));
        if (!source.sessionId && method === "Fetch.requestPaused" && router.network.hasRoutes(lease, source.tabId)) {
          // A failed terminal command is unknown. Never fall through and send a second terminal action.
          void router.network.paused(lease, source, params).then(async handled => {
            if (handled || lease.ended || lease.revoked || !lease.attached.has(source.tabId)) return;
            if (lease.downloadIntercept?.has(source.tabId)) await continueDownloadResponse(lease, source.tabId, params);
            else await chrome.debugger.sendCommand(source, "Fetch.continueRequest", { requestId: params.requestId });
          }).catch(() => { lease.unconfirmedControls = true; });
          return;
        }
        if (
          !source.sessionId &&
          method === "Fetch.requestPaused" &&
          lease.downloadIntercept?.has(source.tabId)
        ) {
          const responses = (lease.downloadResponses ??= new Map());
          if (!responses.has(source.tabId))
            responses.set(source.tabId, new Set());
          const pending = responses.get(source.tabId),
            task = Promise.resolve().then(() =>
              continueDownloadResponse(lease, source.tabId, params),
            );
          pending.add(task);
          lease.pending.set(task, {
            tabId: String(source.tabId),
            actionId: `download_response_${crypto.randomUUID()}`,
          });
          void task
            .finally(() => {
              pending.delete(task);
              lease.pending.delete(task);
              if (!pending.size) responses.delete(source.tabId);
            })
            .catch(() => {});
          return;
        }
        if (method === "Runtime.executionContextCreated") {
          const context = params.context;
          executionContexts.set(
            `${source.tabId}:${source.sessionId ?? ""}:${context.id}`,
            {
              tabId: source.tabId,
              sessionId: source.sessionId,
              ...fields(context, [
                "id",
                "uniqueId",
                "origin",
                "name",
                "auxData",
              ]),
            },
          );
          if (executionContexts.size > 1024)
            executionContexts.delete(executionContexts.keys().next().value);
        }
        if (method === "Runtime.executionContextDestroyed")
          executionContexts.delete(
            `${source.tabId}:${source.sessionId ?? ""}:${params.executionContextId}`,
          );
        if (method === "Runtime.executionContextsCleared")
          for (const [key, context] of executionContexts)
            if (
              context.tabId === source.tabId &&
              context.sessionId === source.sessionId
            )
              executionContexts.delete(key);
        if (
          !source.sessionId &&
          ["WebMCP.toolsAdded", "WebMCP.toolsRemoved"].includes(method)
        ) {
          const state = lease.webMcpStates?.get(source.tabId);
          if (state && state.pageVersion === version(source.tabId))
            try {
              requireValue(
                Array.isArray(params.tools) && params.tools.length <= 256,
                "OUTPUT_TOO_LARGE",
                "The WebMCP registration event exceeds its tool budget.",
              );
              let changed = false;
              for (const tool of params.tools) {
                // Older native domains identify tools by frame and name.
                // This key is only for discovery; it is not an opaque native ID.
                const byName = tool.toolId === undefined;
                if (byName) {
                  text(tool.name, 256);
                  text(tool.frameId, 512);
                } else text(tool.toolId, 512);
                const key = byName
                  ? JSON.stringify(["name", tool.frameId, tool.name])
                  : JSON.stringify(["id", tool.toolId]);
                if (method === "WebMCP.toolsRemoved")
                  changed = state.tools.delete(key) || changed;
                else {
                  text(tool.name, 256);
                  stringData(tool.description, 8192);
                  text(tool.frameId, 512);
                  record(tool.inputSchema ?? {});
                  requireValue(
                    state.tools.has(key) || state.tools.size < 256,
                    "OUTPUT_TOO_LARGE",
                    "The WebMCP registry exceeds its tool budget.",
                  );
                  const descriptor = {
                    ...fields(tool, [
                      "toolId",
                      "name",
                      "description",
                      "frameId",
                      "inputSchema",
                      "annotations",
                    ]),
                  };
                  changed ||= byName || !sameData(
                    state.tools.get(key),
                    descriptor,
                  );
                  state.tools.set(key, descriptor);
                }
              }
              requireValue(
                encoder.encode(JSON.stringify([...state.tools.values()]))
                  .byteLength <=
                  1024 * 1024,
                "OUTPUT_TOO_LARGE",
                "The WebMCP registry exceeds its metadata budget.",
              );
              if (changed) {
                state.registrationRevision = crypto.randomUUID();
                state.snapshot = undefined;
              }
            } catch (cause) {
              state.error = cause;
            }
        }
        if (!source.sessionId && method === "WebMCP.toolResponded") {
          const pending = webMcpPending.get(params.invocationId);
          if (
            pending &&
            pending.leaseId === lease.id &&
            pending.tabId === source.tabId
          ) {
            const current = target(String(source.tabId), lease);
            if (pending.pageVersion !== current.pageVersion || pending.controlEpoch !== current.controlEpoch)
              pending.reject(webMcpIdentityError());
            else pending.resolve(params);
          }
          else if (
            typeof params.invocationId === "string" &&
            params.invocationId.length <= 512 &&
            encoder.encode(JSON.stringify(params)).byteLength <= 1024 * 1024
          ) {
            webMcpEarly.set(params.invocationId, {
              leaseId: lease.id,
              tabId: source.tabId,
              pageVersion: version(source.tabId),
              controlEpoch: target(String(source.tabId), lease).controlEpoch,
              params,
              expiresAt: clock() + 5000,
            });
            while (webMcpEarly.size > 32)
              webMcpEarly.delete(webMcpEarly.keys().next().value);
          }
        }
        if (method === "Target.attachedToTarget") {
          const child = {
            tabId: source.tabId,
            targetId: params.targetInfo?.targetId,
            url: params.targetInfo?.url,
            leaseId: lease.id,
            active: true,
          };
          children.set(params.sessionId, child);
          if (
            params.targetInfo?.type === "iframe" &&
            !lease.ended &&
            !lease.revoked
          ) {
            child.ready = chrome.debugger.sendCommand(
              { tabId: source.tabId, sessionId: params.sessionId },
              "Target.setAutoAttach",
              {
                autoAttach: true,
                waitForDebuggerOnStart: false,
                flatten: true,
                filter: [{ type: "iframe", exclude: false }, { exclude: true }],
              },
            );
            void child.ready.catch(() => {});
          }
        }
        if (
          method === "Target.detachedFromTarget" &&
          children.has(params.sessionId)
        )
          children.get(params.sessionId).active = false;
        if (method === "Page.javascriptDialogOpening") {
          const dialog = {
            id: `dialog_${++dialogSequence}`,
            type: params.type,
            message: params.message,
            pageVersion: version(source.tabId),
            controlEpoch: lease.epochs?.get(source.tabId),
          };
          dialogs.set(String(source.tabId), dialog);
          const pending = clickDialogWaiters.get(source.tabId);
          if (pending && pending.lease === lease &&
              pending.controlEpoch === dialog.controlEpoch &&
              pending.pageVersion === dialog.pageVersion)
            pending.resolve(dialog);
        }
        if (method === "Page.javascriptDialogClosed")
          dialogs.delete(String(source.tabId));
        if (method === "Page.downloadWillBegin") {
          const value = {
            id: params.guid,
            leaseId: lease.id,
            runId: lease.runId,
            target: target(String(source.tabId), lease),
            ...(typeof params.url === "string" &&
            !/^data:/i.test(params.url) &&
            encoder.encode(params.url).byteLength <= 32768
              ? { url: params.url }
              : {}),
            suggestedFilename: params.suggestedFilename,
            startedAt: clock(),
            state: "in_progress",
            bytesReceived: 0,
          };
          const marker = downloadMarker(params.suggestedFilename),
            mark = marker && downloadMarks.get(marker);
          if (
            mark &&
            mark.leaseId === lease.id &&
            mark.runId === lease.runId &&
            mark.tabId === source.tabId &&
            mark.controlEpoch === lease.epochs?.get(source.tabId)
          ) {
            if (mark.guid !== undefined && mark.guid !== value.id)
              mark.ambiguous = true;
            else mark.guid = value.id;
            value.marker = marker;
          }
          downloadRecords.set(value.id, value);
          while (downloadRecords.size > 1024) {
            const oldest = downloadRecords.keys().next().value;
            const removed = downloadRecords.get(oldest);
            if (removed?.marker) downloadMarks.delete(removed.marker);
            downloadRecords.delete(oldest);
          }
          for (const waiter of waiters.values())
            if (
              !waiter.settled &&
              waiter.event === "download" &&
              waiter.leaseId === lease.id &&
              waiter.tabId === source.tabId
            )
              settleWaiter(waiter, {
                type: "download",
                target: value.target,
                downloadId: value.id,
                suggestedFilename: value.suggestedFilename,
              });
        }
        if (method === "Page.downloadProgress") {
          const value = downloadRecords.get(params.guid);
          if (value && value.leaseId === lease.id) {
            value.state =
              params.state === "completed"
                ? "complete"
                : params.state === "canceled"
                  ? "cancelled"
                  : "in_progress";
            value.bytesReceived = params.receivedBytes;
            value.totalBytes = params.totalBytes;
          }
        }
        if (method === "Page.fileChooserOpened") {
          const chooserId = `chooser_${crypto.randomUUID()}`,
            pageVersion = version(source.tabId);
          lease.choosers.set(chooserId, {
            id: chooserId,
            tabId: source.tabId,
            pageVersion,
            backendNodeId: params.backendNodeId,
            controlEpoch: lease.epochs?.get(source.tabId),
            multiple: params.mode === "selectMultiple",
          });
          while (lease.choosers.size > 32)
            lease.choosers.delete(lease.choosers.keys().next().value);
          for (const waiter of waiters.values())
            if (
              !waiter.settled &&
              waiter.event === "filechooser" &&
              waiter.leaseId === lease.id &&
              waiter.tabId === source.tabId
            )
              settleWaiter(waiter, {
                type: "filechooser",
                target: target(String(source.tabId), lease),
                chooserId,
                pageVersion,
                multiple: params.mode === "selectMultiple",
              });
        }
        if (method === "Page.lifecycleEvent" && params.name === "networkIdle")
          for (const waiter of waiters.values())
            if (
              !waiter.settled &&
              waiter.event === "navigation" &&
              waiter.waitUntil === "networkidle" &&
              waiter.leaseId === lease.id &&
              waiter.frameId === params.frameId
            ) {
              void chrome.tabs
                .get(source.tabId)
                .then((tab) => {
                  if (!waiter.url || waiter.url === tab.url)
                    settleWaiter(waiter, {
                      type: "navigation",
                      target: target(String(source.tabId), lease),
                      url: tab.url,
                      pageVersion: version(source.tabId),
                    });
                })
                .catch((cause) => settleWaiter(waiter, undefined, cause));
            }
        if (method === "Runtime.consoleAPICalled") {
          const message = diagnosticText((params.args ?? [])
            .map((arg) =>
              typeof arg.value === "string"
                ? arg.value
                : `[${typeof arg.type === "string" ? arg.type : "unknown"}]`,
            )
            .join(" "));
          logs.push({
            tabId: source.tabId,
            leaseId: lease.id,
            controlEpoch: lease.epochs?.get(source.tabId),
            level:
              params.type === "warning"
                ? "warn"
                : ["debug", "info", "warn", "error"].includes(params.type)
                  ? params.type
                  : "log",
            message,
            timestamp: new Date(
              Number.isFinite(params.timestamp) ? params.timestamp : clock(),
            ).toISOString(),
          });
          while (
            logs.length > 1000 ||
            encoder.encode(JSON.stringify(logs)).byteLength > maxEventBytes
          )
            logs.shift();
        }
        appendEvent(source, method, params);
      });
      on(chrome.debugger?.onDetach, (source, reason) => {
        const lease = leases.get(owners.get(source.tabId));
        if (!lease) return;
        lease.attached.delete(source.tabId);
        if (!lease.detaching.has(source.tabId)) {
          lease.externallyDetached.add(source.tabId);
          router.abandonDiagnostics(lease, source.tabId);
          if (
            lease.keys.get(source.tabId)?.size ||
            lease.buttons.get(source.tabId)?.size ||
            lease.viewports.has(source.tabId) ||
            lease.focusEmulations?.has(source.tabId) ||
            lease.screenRecordingTabs?.has(source.tabId) ||
            lease.nativeStreams?.get(source.tabId)?.size
          )
            lease.unconfirmedControls = true;
          void persist().catch(() => {});
        }
        if (lease.ended || lease.detaching.has(source.tabId) ||
          lease.closingTemporaryTabs?.has(source.tabId) ||
          (reason === "target_closed" && lease.closingTabs?.has(source.tabId))) return;
        if (reason !== "target_closed") {
          revokeDetachedLease(lease, source.tabId, reason);
          return;
        }
        const id = source.tabId;
        if (removedTabIds.has(id) || lease.observedClosedTabs?.has(id)) return;
        const checks = (lease.detachChecks ??= new Map());
        if (checks.has(id)) return;
        const check = (async () => {
          let gone = false;
          try { await chrome.tabs.get(id); }
          catch (cause) {
            gone = /^(?:No tab with id: \d+\.?|Invalid tab ID: \d+\.?|No such tab)$/i.test(String(cause?.message ?? ""));
          }
          if (owners.get(id) !== lease.id || lease.observedClosedTabs?.has(id)) return;
          if (gone) confirmedTabRemoved(id);
          else revokeDetachedLease(lease, id, reason);
        })();
        checks.set(id, check);
        void check.catch(() => revokeDetachedLease(lease, id, reason))
          .finally(() => { if (checks.get(id) === check) checks.delete(id); });
      });
    },
    bind(value) {
      record(value);
      requireValue(started && !stopped);
      binding = Object.freeze({ ...value });
      eventBuffer.length = 0;
      eventBytes = 0;
      eventSequence = 0;
      eventDiscardedThrough = 0;
    },
    async snapshot() {
      requireValue(
        binding && !stopped,
        "EXTENSION_OFFLINE",
        "The plugin has not completed its connection handshake.",
      );
      return (await visibleTargets(chrome, await chrome.tabs.query({})))
        .filter((t) => Number.isInteger(t.id))
        .map((t) => ({
          id: String(t.id),
          providerTabId: String(t.id),
          title: (t.title ?? "").slice(0, 4096),
          url: publicUrl(t.url),
          pageVersion: version(t.id),
          active: !!t.active,
          windowId: String(t.windowId),
          ...fields(t, ["incognito"]),
          ...(t.groupId >= 0 ? { groupId: String(t.groupId) } : {}),
        }));
    },
    openLease(input) {
      try {
        verifyTarget(input.target);
        text(input.leaseId, 256);
        text(input.runId, 256);
        requireValue(
          !closedLeases.has(input.leaseId),
          "INVALID_TARGET",
          "A closed control lease cannot be reopened.",
        );
        const previous = leases.get(input.leaseId);
        if (previous) {
          requireValue(
            previous.runId === input.runId &&
              !previous.ended &&
              !previous.revoked,
            "INVALID_TARGET",
            "A lease identity cannot be rebound.",
          );
          if (input.target.tabId !== undefined)
            claim(previous, nativeId(input.target.tabId));
          return { leaseId: previous.id };
        }
        requireValue(
          leases.size < 1024,
          "QUEUE_FULL",
          "The plugin reached its control lease capacity.",
          "control_lease_limit",
        );
        const lease = {
          id: input.leaseId,
          runId: input.runId,
          originalGeneration: binding.generation,
          tabs: new Set(),
          handedOff: new Set(),
          attached: new Set(),
          detaching: new Set(),
          intents: new Set(),
          attaching: new Map(),
          pending: new Map(),
          controllers: new Map(),
          fileChoosers: new Set(),
          choosers: new Map(),
          metadata: fields(input, [
            "leaseId",
            "runId",
            "operationId",
            "connectionId",
            "generation",
            "target",
          ]),
          buttons: new Map(),
          keys: new Map(),
          viewports: new Set(),
          externallyDetached: new Set(),
          unconfirmedControls: false,
          ended: false,
          revoked: false,
          closing: null,
          closed: false,
        };
        if (input.target.tabId !== undefined)
          claim(lease, nativeId(input.target.tabId));
        leases.set(lease.id, lease);
        return { leaseId: lease.id };
      } catch (cause) {
        // Only this synchronous, pre-admission path can prove that no lease or native control was acquired.
        // An existing lease (including a failed target expansion) must never receive a fake closed receipt.
        if (
          cause instanceof BrowserActionError &&
          !leases.has(input.leaseId) &&
          !closedLeases.has(input.leaseId)
        )
          leaseOpenFailures.set(cause, {
            leaseId: input.leaseId,
            runId: input.runId,
            operationId: input.operationId,
            closed: true,
            rejected: true,
            originalGeneration: binding?.generation,
            code: cause.code,
            message: cause.message,
          });
        throw cause;
      }
    },
    rejectedLeaseOpen(cause) {
      return cause !== null && typeof cause === "object"
        ? (leaseOpenFailures.get(cause) ?? null)
        : null;
    },
    async endLease(id) {
      const lease = leases.get(id);
      if (!lease) {
        const receipt = closedLeases.get(id);
        requireValue(
          receipt,
          "INVALID_TARGET",
          "No such control lease was established by this plugin.",
        );
        return receipt;
      }
      if (lease.closed)
        return {
          leaseId: id,
          closed: true,
          originalGeneration: lease.originalGeneration,
          ...(lease.unconfirmedControls ? { unconfirmedControls: true } : {}),
        };
      if (lease.closing) return lease.closing;
      lease.ended = true;
      for (const waiter of waiters.values())
        if (waiter.leaseId === lease.id) cancelWaiter(waiter);
      const closing = (async () => {
        for (const controller of lease.controllers.values())
          stopLeaseAction(
            controller,
            new BrowserActionError(
              "UNKNOWN_RESULT",
              "The run control lease is ending.",
              { dispatched: true, effect: "unknown" },
            ),
          );
        const tempErrors = [];
        for (const tabId of new Set([...lease.attached, ...lease.intents])) {
          // A renderer modal can pause pending page work and native diagnostic
          // cleanup. Dismiss this lease's observed dialog before awaiting either.
          const dialog = dialogs.get(String(tabId));
          if (dialog) {
            try {
              await chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept: false });
              if (dialogs.get(String(tabId)) === dialog) dialogs.delete(String(tabId));
            } catch (cause) { tempErrors.push(cause); }
          }
          try { if (lease.attached.has(tabId) || lease.externallyDetached.has(tabId)) await router.releaseDiagnostics(lease, tabId); }
          catch (cause) { tempErrors.push(cause); }
        }
        for (const tabId of lease.temporaryTabs ?? [])
          try {
            await router.closeTemporary(lease, tabId);
          } catch (cause) {
            tempErrors.push(cause);
          }
        // A native resource load can outlive its action signal. Release its own
        // input state and detach before waiting for the native promise to reject.
        // Ownership remains reserved until all pending work and cleanup finish.
        for (const tabId of new Set(
          [...lease.pending.values()]
            .map((info) => info.nativeNetworkTabId)
            .filter((id) => id !== undefined),
        ))
          try {
            await releaseControl(lease, tabId, { dismissDialog: true });
          } catch (cause) {
            tempErrors.push(cause);
          }
        await Promise.allSettled([...lease.pending.keys()]);
        await Promise.all([...lease.tabs].map(id => releaseTabReferences(lease, id)));
        const errors = [...tempErrors];
        for (const [token, stage] of lease.clipboardStages ?? []) {
          try {
            await router.clipboardPage(
              { lease, target: target(stage.tabId), dispatched: () => {} },
              { command: "drop", token },
              true,
            );
          } catch (cause) {
            errors.push(cause);
          }
        }
        for (const tabId of new Set([...lease.attached, ...lease.intents])) {
          try {
            await releaseControl(lease, tabId, { dismissDialog: true });
          } catch (cause) {
            errors.push(cause);
          }
        }
        for (const ctx of lease.visualContexts?.values() ?? [])
          try {
            await visual?.releaseTab({
              ...ctx,
              signal: undefined,
              deadline: Date.now() + 250,
              result: false,
            });
          } catch (cause) {
            errors.push(cause);
          }
        if (errors.length)
          throw new BrowserActionError(
            "CDP_DISCONNECTED",
            "Some native controls have not confirmed cleanup.",
            { dispatched: true, effect: "unknown" },
          );
        for (const tabId of lease.tabs)
          if (owners.get(tabId) === lease.id) owners.delete(tabId);
        lease.closed = true;
        for (const [key, waiter] of waiters)
          if (waiter.leaseId === lease.id) waiters.delete(key);
        lease.choosers.clear();
        const receipt = {
          leaseId: id,
          closed: true,
          originalGeneration: lease.originalGeneration,
          ...(lease.unconfirmedControls ? { unconfirmedControls: true } : {}),
        };
        closedLeases.set(id, receipt);
        leases.delete(id);
        while (closedLeases.size > 256)
          closedLeases.delete(closedLeases.keys().next().value);
        return receipt;
      })();
      lease.closing = closing;
      void closing
        .finally(() => {
          if (lease.closing === closing) lease.closing = null;
        })
        .catch(() => {});
      return closing;
    },
    async dispatch(input, signal, onDispatch = () => {}) {
      const startedAt = performance.now();
      requireValue(started && !stopped && binding, "EXTENSION_OFFLINE");
      verifyTarget(input.target);
      const definition = routes[input.method];
      requireValue(
        definition,
        "CAPABILITY_NOT_ALLOWED",
        "This build has no registered implementation for that browser method.",
      );
      const lease = leases.get(input.leaseId);
      active(lease);
      if (lease.detachChecks?.size) {
        await nativeWithStop(signal, () => Promise.all([...lease.detachChecks.values()]));
        verifyTarget(input.target);
        active(lease);
      }
      requireValue(
        lease.runId === input.runId && !lease.revoked,
        lease?.revoked ? "USER_TAKEOVER" : "INVALID_TARGET",
        "The action does not own this current control lease.",
      );
      record(input.args ?? {});
      const freshDiscovery = [
        "tabs.get",
        "tabs.list",
        "tabs.selected",
        "tabs.new",
        "user.openTabs",
      ].includes(input.method);
      const currentEpoch =
        input.target.tabId === undefined
          ? undefined
          : lease.epochs?.get(nativeId(input.target.tabId));
      if (!freshDiscovery && input.method !== "tab.resumeUserControl")
        requireValue(
          input.target.controlEpoch === currentEpoch,
          "STALE_REF",
          "This tab facade belongs to an earlier control epoch.",
        );
      requireValue(
        Number.isFinite(input.budgetMs) &&
          input.budgetMs > 0 &&
          input.budgetMs <= 2147483647,
      );
      if (definition.needsTab)
        requireValue(
          input.target.tabId !== undefined,
          "INVALID_TARGET",
          "This method needs a specific current tab.",
        );
      if (input.args?.locator?.target) {
        verifyTarget(input.args.locator.target);
        requireValue(
          input.args.locator.target.tabId === input.target.tabId &&
            input.args.locator.target.controlEpoch ===
              input.target.controlEpoch,
          "INVALID_TARGET",
          "A locator cannot cross its tab target.",
        );
      }
      if (
        input.target.tabId !== undefined &&
        !(
          (["tab.markHandoff", "tab.resumeUserControl"].includes(
            input.method,
          ) ||
            freshDiscovery) &&
          lease.handedOff.has(nativeId(input.target.tabId))
        )
      )
        claim(lease, nativeId(input.target.tabId));
      signal?.throwIfAborted();
      const stop = new AbortController();
      const actionSignal = signal
        ? AbortSignal.any([signal, stop.signal])
        : stop.signal;
      lease.controllers.set(input.actionId, {
        stop,
        tabId: input.target.tabId,
      });
      const namespaceCache = new Map();
      const audited =
        definition.mutating && input.method.startsWith("management.");
      const [, managementNamespace, managementMethod] = input.method.split(".");
      let managementHandling = false,
        managementDispatched = false,
        managementSnapshot = {},
        managementEntry;
      const notifyDispatch = (inputEffect = false) => {
        requireBudget(ctx);
        if (!verifiedInputMethods.has(input.method) || inputEffect) onDispatch();
      };
      const observedChrome = new Proxy(chrome, {
        get(source, key) {
          const value = Reflect.get(source, key);
          if (!value || typeof value !== "object") return value;
          if (!namespaceCache.has(key))
            namespaceCache.set(
              key,
              new Proxy(value, {
                get(namespace, method) {
                  const member = Reflect.get(namespace, method);
                  return typeof member === "function"
                    ? (...args) => {
                        // Some typed readers (for example storage observation)
                        // inject directly instead of going through router.page.
                        if (key === "scripting" && method === "executeScript")
                          return (async () => {
                            await assertControlTab(args[0]?.target?.tabId);
                            requireBudget(ctx);
                            notifyDispatch();
                            return Reflect.apply(member, namespace, args);
                          })();
                        if (key === "extension" && method === "isAllowedIncognitoAccess") {
                          requireBudget(ctx);
                          return Reflect.apply(member, namespace, args);
                        }
                        if (key === "tabs" && method === "create")
                          assertControlUrl(args[0]?.url);
                        if (key === "tabs" && method === "update")
                          assertControlUrl(args[1]?.url);
                        const nativeMutation =
                          audited &&
                          managementHandling &&
                          key === managementNamespace &&
                          method ===
                            (managementMethod === "close"
                              ? "remove"
                              : managementMethod);
                        requireBudget(ctx);
                        notifyDispatch();
                        if (nativeMutation) {
                          actionSignal.throwIfAborted();
                          managementEntry ??= appendAudit(
                            ctx,
                            managementSnapshot,
                            undefined,
                            "unknown",
                          );
                          actionSignal.throwIfAborted();
                          requireValue(
                            performance.now() - ctx.started < ctx.budgetMs,
                            "TIMEOUT",
                            "The management action budget expired before native dispatch.",
                          );
                          managementDispatched = true;
                        }
                        return Reflect.apply(member, namespace, args);
                      }
                    : member;
                },
              }),
            );
          return namespaceCache.get(key);
        },
      });
      const ctx = {
        chrome: observedChrome,
        preflightChrome: chrome,
        dispatched: (inputEffect = false) => notifyDispatch(inputEffect),
        router,
        lease,
        target: input.target,
        method: input.method,
        operationId: input.operationId,
        actionId: input.actionId,
        runId: input.runId,
        signal: actionSignal,
        budgetMs: input.budgetMs,
        started: startedAt,
        pendingInfo: { tabId: input.target.tabId, actionId: input.actionId },
        referenceActionWorlds: new Map(),
        interaction: { timeline: [], nativeEvents: 0, outcome: "failed" },
      };
      const nativeNavigation = input.method === "tab.navigate";
      const perform = async () => {
        active(lease);
        if (definition.mutating && !nonBlocking) ctx.referenceAction = ++referenceActionSequence;
        requireBudget(ctx);
        if (lease.detachChecks?.size) {
          await nativeWithStop(actionSignal, () => Promise.all([...lease.detachChecks.values()]));
          active(lease);
          requireBudget(ctx);
        }
        const metadataOnly = ["tabs.get", "tabs.list", "tabs.selected", "user.openTabs",
          "tab.title", "tab.url", "management.tabs.get", "management.tabs.query",
          "management.windows.list", "management.windows.getAll", "waiters.get"].includes(input.method);
        const cleanupOnly = ["tab.markHandoff", "tabs.closeTemporary"].includes(input.method);
        if (input.target.tabId !== undefined && !cleanupOnly)
          requireValue(!lease.observedClosedTabs?.has(nativeId(input.target.tabId)), "TARGET_GONE", "The original native browser tab is closed.", "tab_closed");
        if (input.target.tabId !== undefined && !metadataOnly && !cleanupOnly)
          await assertControlTab(nativeId(input.target.tabId));
        let before = {},
          value;
        try {
          if (audited) {
            before = managementSnapshot = await managementBefore(
              ctx,
              input.args ?? {},
            );
            const layoutMutation =
              input.method === "management.windows.create" ||
              ["management.tabs.move", "management.tabs.group", "management.tabs.ungroup",
               "management.tabs.close", "management.tabGroups.move", "management.tabGroups.update"].includes(input.method) ||
              (input.method === "management.tabs.update" && options(input.args).pinned !== undefined);
            if (layoutMutation && visual?.preserveLayout && before.tabs?.length) {
              await nativeWithStop(actionSignal, () => visual.preserveLayout(before.tabs));
              requireBudget(ctx);
              before = managementSnapshot = await managementBefore(ctx, input.args ?? {});
            }
          }
          if (definition.mutating && input.target.tabId !== undefined &&
              !input.method.startsWith("management.") && !nativeNavigation &&
              !["tab.markHandoff", "tab.resumeUserControl", "tabs.closeTemporary"].includes(input.method)) {
            const id = nativeId(input.target.tabId);
            const tab = await chrome.tabs.get(id);
            if (!tab.active && (tab.frozen || tab.discarded)) {
              requireValue(router.followSessionTab && lease.createdTabs?.has(id) && owners.get(id) === lease.id,
                "CAPABILITY_NOT_ALLOWED", "The background document is suspended; explicitly select the target before input.", "background_document_suspended");
              await observedChrome.tabs.update(id, { active: true });
              actionSignal.throwIfAborted();
            }
          }
          if (
            visual &&
            !nativeNavigation &&
            definition.mutating &&
            input.target.tabId !== undefined &&
            !router.dialog(ctx) &&
            !lease.temporaryTabs?.has(nativeId(input.target.tabId)) &&
            ![
              "tab.markHandoff",
              "tab.resumeUserControl",
              "tabs.closeTemporary",
            ].includes(input.method)
          )
            await router.prepareVisual(ctx);
          if (
            visual &&
            definition.needsTab &&
            !definition.mutating &&
            !metadataOnly &&
            input.method !== "waiters.get" &&
            input.target.tabId !== undefined &&
            !router.dialog(ctx) &&
            !lease.temporaryTabs?.has(nativeId(input.target.tabId))
          )
            await router.trackVisualTab(ctx);
          actionSignal.throwIfAborted();
          requireBudget(ctx);
          if (input.target.tabId !== undefined && !metadataOnly && !cleanupOnly)
            await assertControlTab(nativeId(input.target.tabId));
          managementHandling = true;
          value = await definition.handle(ctx, input.args ?? {});
          if (ctx.lastVisualPoint && visual?.afterAction && !router.dialog(ctx)) {
            try { await visual.afterAction(router.visualContext(ctx)); }
            catch { actionSignal.throwIfAborted(); }
            actionSignal.throwIfAborted();
          }
          ctx.interaction.outcome = "confirmed";
          // Native navigation is allowed from protected new-tab documents.
          // Decorate only the resulting document, never gate it on injection
          // into the previous one.
          if (visual && nativeNavigation) await router.trackVisualTab(ctx);
        } catch (cause) {
          if (ctx.interaction.nativeEvents > 0 || ctx.interaction.mutationDispatched)
            ctx.interaction.outcome = "unknown";
          if (audited)
            appendAudit(
              ctx,
              before,
              undefined,
              managementDispatched ? "unknown" : "failed",
              managementEntry,
            );
          throw cause;
        } finally {
          managementHandling = false;
          await releaseReferenceWorlds(lease, ctx.referenceActionWorlds, ctx.referenceAction);
          let focusCleanupError;
          // A synchronous modal can suspend focus-emulation acknowledgement.
          // Leave its durable intent for handleDialog or terminating cleanup,
          // so this click can return the actual dialog to its caller first.
          if (ctx.focusEmulationApplied && !router.dialog(ctx)) {
            try { await clearFocusEmulation(lease, nativeId(ctx.target.tabId)); }
            catch (cause) { focusCleanupError = cause; ctx.interaction.outcome = "unknown"; }
          }
          if (ctx.interaction.timeline.length) emit({
            type: "event", event: "interaction_receipt", leaseId: lease.id,
            runId: ctx.runId, operationId: ctx.operationId, target: ctx.target,
            timeline: ctx.interaction.timeline, nativeEvents: ctx.interaction.nativeEvents,
            outcome: ctx.interaction.outcome,
          });
          if (focusCleanupError) throw focusCleanupError;
        }
        if (audited)
          appendAudit(ctx, before, value, "confirmed", managementEntry);
        requireBudget(ctx);
        return value;
      };
      const nonBlocking =
        input.method.startsWith("waiters.") ||
        input.method.includes("waitFor") ||
        [
          "tab.markHandoff",
          "tab.navigate",
          "tab.goBack",
          "tab.forward",
          "tab.reload",
          "dialogs.accept",
          "dialogs.dismiss",
          "downloads.path",
          "tabs.closeTemporary",
          "tab.getJsDialog",
        ].includes(input.method);
      // Native mutations can activate a tab and send shared browser input.
      // A per-tab queue cannot protect two simultaneous actions that switch
      // the active tab underneath one another. Reads and event waiters remain
      // independently schedulable.
      const queueKey =
        definition.mutating && !nonBlocking
          ? `native-mutation:${input.target.browserId}:${input.target.browserSessionId}`
          : input.target.tabId;
      let task;
      let entered = false;
      if (queueKey && !nonBlocking) {
        task = (queues.get(queueKey) ?? Promise.resolve()).then(() => {
          entered = true;
          return perform();
        });
        const tail = task.then(
          () => {},
          () => {},
        );
        queues.set(queueKey, tail);
        void tail.then(() => {
          if (queues.get(queueKey) === tail) queues.delete(queueKey);
        });
      } else task = perform();
      lease.pending.set(task, ctx.pendingInfo);
      void task
        .finally(() => {
          lease.pending.delete(task);
          lease.controllers.delete(input.actionId);
        })
        .catch(() => {});
      if (queueKey && !nonBlocking && !entered) {
        const queued = Promise.withResolvers();
        const timeout = deadlineTimer(ctx.started+ctx.budgetMs,() => {
          if (!entered) {
            const error = timeoutError("The browser action expired in its native queue.");
            stop.abort(error);
            queued.reject(error);
          }
        });
        const cancel = () => { if (!entered) queued.reject(actionSignal.reason); };
        wakeups.add(timeout.wake);
        actionSignal.addEventListener("abort",cancel,{once:true});
        if (actionSignal.aborted) cancel();
        try {
          return await Promise.race([task,queued.promise]);
        } finally {
          timeout.clear();
          wakeups.delete(timeout.wake);
          actionSignal.removeEventListener("abort",cancel);
        }
      }
      return task;
    },
    async resolveTab(ctx, requested) {
      let id = requested ?? ctx.target.tabId;
      if (id === undefined) {
        const selected = await ctx.preflightChrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        requireValue(
          selected.length === 1,
          "INVALID_TARGET",
          "Select one actual browser tab before changing its viewport.",
        );
        id = String(selected[0].id);
      }
      await assertControlTab(nativeId(id));
      claim(ctx.lease, nativeId(id));
      ctx.target = target(id, ctx.lease);
      ctx.pendingInfo.tabId = String(id);
      const controller = ctx.lease.controllers.get(ctx.actionId);
      if (controller) controller.tabId = String(id);
      return ctx.target;
    },
    async createTemporary(ctx, args) {
      assertControlUrl(args.url);
      const url = httpUrl(args.url);
      ctx.signal?.throwIfAborted();
      const normal = await defaultNormalWindow(ctx.preflightChrome);
      const tab = await ctx.chrome.tabs.create({ url, active: false, windowId: normal.id });
      requireValue(
        Number.isSafeInteger(tab.id) && tab.id >= 0,
        "PROTOCOL_MISMATCH",
        "The browser did not identify its created temporary tab.",
      );
      (ctx.lease.temporaryTabs ??= new Set()).add(tab.id);
      ctx.lease.tabs.add(tab.id);
      owners.set(tab.id, ctx.lease.id);
      await persist();
      if (tab.incognito !== false || tab.windowId !== normal.id) {
        await router.closeTemporary(ctx.lease, tab.id);
        throw new BrowserActionError("INVALID_TARGET", "Temporary content was not created in the requested ordinary window.");
      }
      if (ctx.lease.ended || ctx.signal?.aborted) {
        await router.closeTemporary(ctx.lease, tab.id);
        ctx.signal?.throwIfAborted();
        throw new BrowserActionError(
          "INVALID_TARGET",
          "The run ended while its temporary tab was being created.",
        );
      }
      return tabInfo(ctx, tab);
    },
    async closeTemporary(lease, id) {
      if (lease.closedTemporaryTabs?.has(id))
        return { id: String(id), closed: true };
      requireValue(
        lease.temporaryTabs?.has(id),
        "INVALID_TARGET",
        "This run did not create the requested temporary tab.",
      );
      (lease.closingTemporaryTabs ??= new Set()).add(id);
      try {
        await chrome.tabs.remove(id);
      } catch (cause) {
        if (
          !/No tab with id|Invalid tab ID/i.test(String(cause?.message ?? ""))
        )
          throw cause;
      }
      lease.temporaryTabs.delete(id);
      (lease.closedTemporaryTabs ??= new Set()).add(id);
      lease.externallyDetached.add(id);
      lease.attached.delete(id);
      if (owners.get(id) === lease.id) owners.delete(id);
      if (lease.closedTemporaryTabs.size > 1024)
        lease.closedTemporaryTabs.delete(
          lease.closedTemporaryTabs.values().next().value,
        );
      await persist();
      return { id: String(id), closed: true };
    },
    async closeNativeTab(ctx, id) {
      const lease = ctx.lease;
      canClaim(lease, id);
      const closing = { ...ctx, target: { ...target(String(id), lease) } };
      // Closing a different management target must never send cleanup to the caller's tab.
      await releaseControl(lease, id, { detach: false });
      for (const [token, stage] of lease.clipboardStages ?? [])
        if (nativeId(stage.tabId) === id)
          await router.clipboardPage(closing, { command: "drop", token }, true);
      active(lease);
      ctx.signal?.throwIfAborted();
      (lease.closingTabs ??= new Set()).add(id);
      let removed = false;
      try {
        try {
          await assertControlTab(id);
          await ctx.chrome.tabs.remove(id);
          removed = true;
        } catch (cause) {
          // Inspect an ambiguous native result; never replay the removal request.
          try {
            await chrome.tabs.get(id);
          } catch (probe) {
            if (
              /No tab with id|Invalid tab ID/i.test(
                String(probe?.message ?? ""),
              )
            )
              removed = true;
          }
          if (!removed) throw cause;
        }
        (lease.closedTabs ??= new Set()).add(id);
        lease.externallyDetached.add(id);
        await releaseControl(lease, id);
        for (const waiter of waiters.values())
          if (waiter.leaseId === lease.id && waiter.tabId === id)
            cancelWaiter(waiter);
        for (const [actionId, controller] of lease.controllers)
          if (actionId !== ctx.actionId && controller.tabId === String(id))
            stopLeaseAction(
              controller,
              new BrowserActionError(
                "INVALID_TARGET",
                "The native tab was closed by this run.",
              ),
            );
        const visualCtx = lease.visualContexts?.get(id);
        if (visualCtx)
          await visual?.releaseTab({
            ...visualCtx,
            signal: undefined,
            deadline: Date.now() + 250,
            result: false,
          });
        lease.visualContexts?.delete(id);
        if (owners.get(id) === lease.id) owners.delete(id);
        lease.tabs.delete(id);
        lease.attached.delete(id);
        lease.intents.delete(id);
        await persist();
      } finally {
        // Success has removed the owner before a delayed detach can be delivered. Failure
        // leaves the original owner intact and removes only this request's admission marker.
        if (!removed || owners.get(id) !== lease.id)
          lease.closingTabs.delete(id);
      }
    },
    async clipboardPage(ctx, payload, cleanup = false) {
      return router.scriptPage(
        ctx,
        payload,
        cleanup,
        cleanup
          ? (ctx.lease.clipboardStages?.get(payload.token)?.kind ?? "clipboard")
          : "clipboard",
      );
    },
    async dataPage(ctx, payload, cleanup = false) {
      let abort;
      if (!cleanup && payload.command === "fetch" && ctx.signal) {
        abort = () => {
          void router
            .scriptPage(
              ctx,
              { command: "cancel", token: payload.token },
              true,
              "page-data",
            )
            .catch(() => {});
        };
        ctx.signal.addEventListener("abort", abort, { once: true });
      }
      try {
        return await router.scriptPage(ctx, payload, cleanup, "page-data");
      } finally {
        if (abort) ctx.signal.removeEventListener("abort", abort);
      }
    },
    async trackNativeStream(ctx, handle) {
      text(handle, 1024);
      const id = nativeId(ctx.target.tabId),
        streams = (ctx.lease.nativeStreams ??= new Map());
      const handles = streams.get(id) ?? new Set();
      requireValue(
        handles.size < 64,
        "QUEUE_FULL",
        "The native stream-handle budget is full.",
        "native_stream_limit",
      );
      streams.set(id, handles);
      handles.add(handle);
      await persist();
    },
    async closeNativeStream(ctx, handle) {
      const id = nativeId(ctx.target.tabId),
        handles = ctx.lease.nativeStreams?.get(id);
      if (ctx.lease.attached.has(id)) await closeStream(id, handle);
      else ctx.lease.unconfirmedControls = true;
      handles?.delete(handle);
      await persist();
    },
    async scriptPage(ctx, payload, cleanup = false, kind = "clipboard") {
      const stages = (ctx.lease.clipboardStages ??= new Map());
      const previous = stages.get(payload.token);
      if (payload.command === "drop" && !previous) return null;
      if (!cleanup) requireBudget(ctx);
      if (
        previous &&
        !previous.recovered &&
        previous.pageVersion !== version(previous.tabId)
      ) {
        stages.delete(payload.token);
        await persist();
        if (cleanup) return null;
        throw new BrowserActionError(
          "STALE_REF",
          "The original clipboard document changed.",
        );
      }
      const tabId = previous?.tabId ?? ctx.target.tabId,
        pageVersion = previous?.pageVersion ?? version(tabId);
      if (
        ["read", "prepare", "inventory", "fetch", "export"].includes(
          payload.command,
        ) &&
        !previous
      ) {
        requireValue(
          stages.size < 64,
          "QUEUE_FULL",
          "This run reached its clipboard staging budget.",
          "clipboard_stage_limit",
        );
        stages.set(payload.token, { tabId, pageVersion, kind });
        await persist();
        active(ctx.lease);
        ctx.signal?.throwIfAborted();
      }
      if (!cleanup) {
        await assertControlTab(nativeId(tabId));
        requireBudget(ctx);
        ctx.dispatched();
      }
      const responses = await chrome.scripting.executeScript({
        target: { tabId: nativeId(tabId) },
        world: "ISOLATED",
        func: kind === "clipboard" ? clipboardCommand : pageDataCommand,
        args: [{ ...payload, leaseId: ctx.lease.id, pageVersion }],
      });
      const response = responses[0]?.result;
      requireValue(
        responses.length === 1 && response,
        "INVALID_TARGET",
        "The browser clipboard did not return one native page result.",
      );
      if (!response.ok)
        throw new BrowserActionError(
          response.error.code,
          response.error.message,
          { reason: response.error.reason },
        );
      if (payload.command === "drop") {
        stages.delete(payload.token);
        await persist();
      }
      if (!cleanup) requireBudget(ctx);
      return response.value;
    },
    async page(ctx, payload) {
      requireBudget(ctx);
      await assertControlTab(nativeId(ctx.target.tabId));
      const input = {
        ...payload,
        pageVersion: version(ctx.target.tabId),
        leaseId: router.referenceLease(ctx),
        referenceAction: ctx.referenceAction,
      };
      if (
        payload.ref ||
        payload.nodeId ||
        payload.locator?.query?.kind === "ref"
      )
        requireValue(
          ctx.target.pageVersion === undefined ||
            ctx.target.pageVersion === version(ctx.target.tabId),
          "STALE_REF",
          "The fixed reference belongs to another document.",
        );
      const framePath = payload.locator?.framePath ?? payload.framePath ?? [];
      if (ctx.interaction && ["fill", "focus", "selectOption"].includes(payload.command))
        ctx.interaction.mutationDispatched = true;
      if (framePath.length > 0) return framePage(ctx, payload, framePath);
      const result = await nativeWithStop(ctx.signal, async () => {
        await assertControlTab(nativeId(ctx.target.tabId));
        requireBudget(ctx);
        ctx.dispatched(["fill", "selectOption", "focus"].includes(payload.command));
        router.rememberReferenceWorld(ctx, input);
        return chrome.scripting.executeScript({
          target: { tabId: nativeId(ctx.target.tabId) },
          world: "ISOLATED",
          func: pageCommand,
          args: [input],
        });
      });
      // A main-frame replacement can finish an injection with no result. Only
      // a readiness observation may wait for a browser-confirmed transition;
      // actions and empty results from settled pages must still fail.
      if (payload.command === "readyState" && result.length === 0) {
        const tab = await chrome.tabs.get(nativeId(ctx.target.tabId));
        if (tab.status === "loading" || tab.pendingUrl) return "loading";
      }
      requireValue(
        result.length === 1 && result[0].result,
        "INVALID_TARGET",
        "The page execution did not produce one main-frame result.",
      );
      if (!result[0].result.ok)
        throw router.pageError(ctx, result[0].result.error, payload.command);
      return result[0].result.value;
    },
    pageError(ctx, error, command) {
      const precise = verifiedInputMethods.has(ctx.method);
      if (precise && error.dispatched === false && ["fill", "selectOption"].includes(command) &&
          ctx.interaction && !ctx.interaction.nativeEvents)
        ctx.interaction.mutationDispatched = false;
      const failure = new BrowserActionError(error.code, error.message, {
        reason: error.reason, dispatched: error.dispatched, effect: error.effect,
      });
      // Only an actual response from our isolated resolver can prove that
      // validation finished before this operation sent any business input.
      if (precise && error.dispatched === false && !ctx.interaction?.nativeEvents &&
          !ctx.interaction?.mutationDispatched)
        failure.confirmedUndispatched = true;
      return failure;
    },
    referenceLease(ctx) {
      const id = nativeId(ctx.target.tabId);
      const epoch = ctx.lease.epochs?.get(id);
      const order = ctx.lease.referenceOrders?.get(id);
      requireValue(owners.get(id) === ctx.lease.id && order !== undefined && epoch === ctx.target.controlEpoch, "STALE_REF", "The original reference owner has changed.");
      return `${ctx.lease.id}${epoch ? ":" + epoch : ""}:owner:${referenceOwnerClock}:${order}`;
    },
    rememberReferenceWorld(ctx, input, frame) {
      const tabId = nativeId(ctx.target.tabId);
      const sessionId = frame ? router.frameSource(ctx, frame.frameId)?.[0] : undefined;
      const key = frame ? `${sessionId ?? ""}:${frame.executionContextId}` : "main";
      const entry = { tabId, identity: { leaseId: input.leaseId, pageVersion: input.pageVersion }, ...(frame ? { executionContextId: frame.executionContextId, sessionId } : {}) };
      const tabs = (ctx.lease.referenceWorlds ??= new Map());
      const worlds = tabs.get(tabId) ?? new Map();
      tabs.set(tabId, worlds);
      worlds.set(key, entry);
      while (worlds.size > 128) worlds.delete(worlds.keys().next().value);
      if (input.referenceAction && ["resolve", "writeTarget", "focus", "checked", "keyboardTarget"].includes(input.command))
        ctx.referenceActionWorlds?.set(key, entry);
    },
    async enableFrameTargets(ctx) {
      const id = nativeId(ctx.target.tabId);
      const pending = (ctx.lease.frameTargets ??= new Map());
      requireBudget(ctx);
      if (!pending.has(id)) {
        const task = router.send(ctx,"Target.setAutoAttach",{
          autoAttach:true, waitForDebuggerOnStart:false, flatten:true,
          filter:[{type:"iframe",exclude:false},{exclude:true}],
        });
        pending.set(id,task);
        void task.catch(() => {if (pending.get(id)===task) pending.delete(id);});
      }
      await nativeWithStop(ctx.signal,() => pending.get(id));
      requireBudget(ctx);
    },
    async frameSend(ctx, frameId, method, params) {
      requireBudget(ctx);
      const childForFrame = () =>
        [...children.entries()].find(
          ([, child]) =>
            child.active &&
            child.leaseId === ctx.lease.id &&
            child.tabId === nativeId(ctx.target.tabId) &&
            child.targetId === frameId,
        );
      let child = router.frameSource(ctx, frameId);
      try {
        if (child) await nativeWithStop(ctx.signal, () => child[1].ready);
        requireBudget(ctx);
        return await router.send(
          ctx,
          method,
          params,
          child ? { sessionId: child[0] } : undefined,
        );
      } catch (cause) {
        if (
          method !== "Page.createIsolatedWorld" ||
          !/no frame|frame.*not found/i.test(String(cause?.message ?? ""))
        )
          throw cause;
        // A frame can enter its own renderer between native owner observation and auto-attach delivery.
        for (
          let attempt = 0;
          attempt < 50 && !(child = childForFrame());
          attempt++
        )
          await router.delay(ctx, 10);
        requireValue(
          child,
          "STALE_REF",
          "The actual child-frame target is no longer attached.",
        );
      }
      await nativeWithStop(ctx.signal, () => child[1].ready);
      requireBudget(ctx);
      return router.send(ctx, method, params, { sessionId: child[0] });
    },
    noteFrameParent(ctx, child, parent) {
      text(child, 512);
      text(parent, 512);
      requireValue(
        child !== parent,
        "STALE_REF",
        "A native frame cannot own itself.",
      );
      const tabs = (ctx.lease.frameParents ??= new Map()),
        id = nativeId(ctx.target.tabId);
      const parents = tabs.get(id) ?? new Map();
      tabs.set(id, parents);
      parents.set(child, parent);
      if (parents.size > 10000) parents.delete(parents.keys().next().value);
    },
    frameSource(ctx, frameId) {
      const parents = ctx.lease.frameParents?.get(nativeId(ctx.target.tabId)),
        seen = new Set();
      while (frameId && !seen.has(frameId) && seen.size <= 16) {
        seen.add(frameId);
        const child = [...children.entries()].find(
          ([, value]) =>
            value.active &&
            value.leaseId === ctx.lease.id &&
            value.tabId === nativeId(ctx.target.tabId) &&
            value.targetId === frameId,
        );
        if (child) return child;
        frameId = parents?.get(frameId);
      }
      return undefined;
    },
    async frameContext(ctx, frameId, world) {
      await router.frameSend(ctx, frameId, "Runtime.enable", {});
      const sessionId = router.frameSource(ctx, frameId)?.[0];
      const contexts = [...executionContexts.values()].filter(
        (context) =>
          context.tabId === nativeId(ctx.target.tabId) &&
          context.sessionId === sessionId &&
          context.auxData?.frameId === frameId &&
          (world === "main"
            ? context.auxData?.isDefault === true
            : context.auxData?.isDefault === false &&
              context.origin?.replace(/\/$/, "") ===
                `chrome-extension://${chrome.runtime.id}`),
      );
      requireValue(
        contexts.length === 1,
        "STALE_REF",
        "The exact native frame execution context is no longer available.",
      );
      if (world === "extension") router.rememberReferenceWorld(ctx, { leaseId: router.referenceLease(ctx), pageVersion: version(ctx.target.tabId) }, { frameId, executionContextId: contexts[0].id });
      return contexts[0].id;
    },
    async evaluateLocator(ctx, args, multiple) {
      const selectors = args.locator?.framePath ?? [];
      if (selectors.length)
        return framePage(ctx, args, selectors, (scope) =>
          evaluateLocated(ctx, args, multiple, scope),
        );
      // Establish/validate the same extension world that owns existing main-document references.
      await router.page(ctx, { ...args, command: "initializeReferences" });
      const tree = await router.send(ctx, "Page.getFrameTree", {}),
        frameId = tree.frameTree?.frame?.id;
      text(frameId, 512);
      return evaluateLocated(ctx, args, multiple, {
        frameId,
        executionContextId: await router.frameContext(
          ctx,
          frameId,
          "extension",
        ),
        native: (method, params) =>
          router.frameSend(ctx, frameId, method, params),
        input: {
          ...args,
          framePath: [],
          pageVersion: version(ctx.target.tabId),
          leaseId: router.referenceLease(ctx),
        },
      });
    },
    async releaseFrameObject(ctx, frameId, objectId) {
      const tabId = nativeId(ctx.target.tabId);
      if (!ctx.lease.attached.has(tabId)) return;
      const child = router.frameSource(ctx, frameId);
      await chrome.debugger.sendCommand(
        { tabId, ...(child ? { sessionId: child[0] } : {}) },
        "Runtime.releaseObject",
        { objectId },
      );
    },
    async attach(ctx) {
      requireBudget(ctx);
      const id = nativeId(ctx.target.tabId);
      active(ctx.lease);
      await assertControlTab(id);
      if (ctx.lease.attached.has(id)) return;
      if (ctx.lease.attaching.has(id)) {
        await nativeWithStop(ctx.signal,() => ctx.lease.attaching.get(id));
        await assertControlTab(id);
        requireBudget(ctx);
        return;
      }
      const task = (async () => {
        ctx.lease.intents.add(id);
        try {
          await persist();
          active(ctx.lease);
          await assertControlTab(id);
          ctx.dispatched();
        } catch (cause) {
          ctx.lease.intents.delete(id);
          await persist();
          throw cause;
        }
        await chrome.debugger.attach({ tabId: id }, "1.3");
        ctx.lease.attached.add(id);
        // Observe Page.javascriptDialogOpening before *any* page action can
        // synchronously open a prompt/confirm. Waiting until getJsDialog is
        // called loses the event while Runtime.evaluate may remain blocked.
        try {
          requireBudget(ctx);
          active(ctx.lease);
          await nativeWithStop(ctx.signal, async () => {
            await assertControlTab(id);
            requireBudget(ctx);
            return chrome.debugger.sendCommand({ tabId: id }, "Page.enable", {});
          });
          requireBudget(ctx);
        } catch (cause) {
          await releaseControl(ctx.lease, id).catch(() => {});
          throw cause;
        }
        if (ctx.lease.ended) {
          await releaseControl(ctx.lease, id);
          throw new BrowserActionError(
            "INVALID_TARGET",
            "The lease stopped during native attachment.",
          );
        }
      })();
      ctx.lease.attaching.set(id, task);
      try {
        await task;
      } finally {
        ctx.lease.attaching.delete(id);
      }
    },
    // The native input acknowledgement may arrive before the opening event.
    // Receipt observation/cleanup must not wait for a paused renderer either.
    // Each race belongs to the exact current tab, lease epoch and document.
    async raceClickDialog(ctx, pageVersion, work) {
      const tabId = nativeId(ctx.target.tabId);
      const controlEpoch = ctx.lease.epochs?.get(tabId);
      const opened = () => {
        const dialog = router.dialog(ctx);
        return dialog?.pageVersion === pageVersion;
      };
      ctx.signal?.throwIfAborted();
      if (opened()) return { kind: "dialog" };
      const pending = Promise.withResolvers();
      const observer = { lease: ctx.lease, controlEpoch, pageVersion, resolve: pending.resolve };
      clickDialogWaiters.set(tabId, observer);
      try {
        if (opened()) return { kind: "dialog" };
        const native = Promise.resolve().then(() => {
          ctx.signal?.throwIfAborted();
          return work();
        });
        return await nativeWithStop(ctx.signal, () => Promise.race([
          native.then(value => ({ kind: "reply", value })),
          pending.promise.then(() => ({ kind: "dialog" })),
        ]));
      } finally {
        if (clickDialogWaiters.get(tabId) === observer)
          clickDialogWaiters.delete(tabId);
      }
    },
    async prepareInputFocus(ctx) {
      if (ctx.background !== undefined) return;
      await router.attach(ctx);
      const tabId = nativeId(ctx.target.tabId);
      const tab = await chrome.tabs.get(tabId);
      const environment = await router.page(ctx, { command: "pointerEnvironment" });
      ctx.background = !tab.active || environment?.visibility !== "visible";
      if ((!ctx.background && environment?.focused === true) || ctx.lease.rawFocusEmulations?.has(tabId)) return;
      requireValue(!ctx.lease.focusEmulations?.has(tabId), "CDP_DISCONNECTED",
        "A previous background input override has not confirmed restoration.");
      (ctx.lease.focusEmulations ??= new Set()).add(tabId);
      try { await persist(); }
      catch (cause) { ctx.lease.focusEmulations.delete(tabId); throw cause; }
      ctx.focusEmulationApplied = true;
      active(ctx.lease);
      requireBudget(ctx);
      // This is a document-scoped Chromium input override. It does not select
      // a browser tab or move an operating-system window or pointer.
      await assertControlTab(tabId);
      requireBudget(ctx);
      await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true });
      active(ctx.lease);
      requireBudget(ctx);
    },
    async prepareMousePress(ctx) {
      active(ctx.lease);
      requireBudget(ctx);
      let focused;
      try {
        focused = await optionalKeyboardProbe(ctx, async probe => {
          const tab = await chrome.tabs.get(nativeId(ctx.target.tabId));
          requireBudget(probe);
          if (!Number.isInteger(tab.windowId)) return undefined;
          const window = typeof chrome.windows?.get === "function"
            ? await chrome.windows.get(tab.windowId, { populate: false })
            : (await chrome.windows?.getAll({ populate: false }))?.find(value => value.id === tab.windowId);
          requireBudget(probe);
          return window?.id === tab.windowId ? window.focused : undefined;
        });
      } catch { ctx.signal?.throwIfAborted(); }
      active(ctx.lease);
      requireBudget(ctx);
      // Native window focus is independent of document focus emulation and
      // tab activation. A focused window is safe without an OS guess.
      if (focused === true) return;
      let os;
      try { os = await router.nativePlatform(ctx); }
      catch (cause) {
        ctx.signal?.throwIfAborted();
        requireBudget(ctx);
        if (cause?.code === "TIMEOUT") throw cause;
      }
      active(ctx.lease);
      requireBudget(ctx);
      if (os && os !== "linux") return;
      throw new BrowserActionError("CAPABILITY_NOT_ALLOWED",
        os === "linux"
          ? "Native background mouse presses are unavailable for an unfocused or unconfirmed Linux browser window."
          : "Native background mouse input availability cannot be confirmed.",
        { reason: "background_input_unavailable" });
    },
    async send(ctx, method, params, child, nativePointerStep = false) {
      active(ctx.lease);
      requireBudget(ctx);
      // Persistent/new-document execution would survive the URL check and run
      // before a later navigation event can protect this extension's Options.
      requireValue(!["Page.addScriptToEvaluateOnNewDocument", "Page.addScriptToEvaluateOnLoad"].includes(method) &&
        !(method === "Page.reload" && params.scriptToEvaluateOnLoad !== undefined),
      "CAPABILITY_NOT_ALLOWED", "Deferred document scripts are outside this Browser control scope.");
      if (["Page.navigate", "Target.createTarget"].includes(method)) assertControlUrl(params.url);
      await assertControlTab(nativeId(ctx.target.tabId));
      if (ctx.method !== "cdp.send" && method.startsWith("Input."))
        await router.prepareInputFocus(ctx);
      // Every high-level mouse move, click, hover and drag shares the same
      // physical trajectory. Raw cdp.send remains exact and unmodified.
      if (
        !nativePointerStep &&
        !child &&
        ctx.method !== "cdp.send" &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseMoved" &&
        Number.isFinite(params.x) &&
        Number.isFinite(params.y)
      ) {
        const tabId = nativeId(ctx.target.tabId),
          previous = pointerPositions.get(tabId) ?? { x: 32, y: 72 };
        const dragging = params.buttons === 1 || params.button === "left";
        const foreground = ctx.background === false;
        const maxSteps = foreground || dragging ? 28 : 1;
        const path = humanPointerPath(previous, { x: params.x, y: params.y }, maxSteps);
        await router.preparePointer(ctx, { x: params.x, y: params.y }, dragging ? "drag" : "moving");
        let result;
        for (const step of path) {
          result = await router.send(
            ctx,
            method,
            { ...params, x: step.x, y: step.y },
            child,
            true,
          );
          if (foreground && step.delayMs > 0) await router.delay(ctx, step.delayMs);
        }
        return result;
      }
      await router.attach(ctx);
      requireBudget(ctx);
      let source = { tabId: nativeId(ctx.target.tabId) };
      if (child) {
        requireValue(!(child.sessionId && child.targetId), "INVALID_ARGUMENT");
        const entry = child.sessionId
          ? children.get(child.sessionId)
          : [...children.entries()].find(
              ([, value]) => value.targetId === child.targetId && value.active,
            );
        const sessionId = child.sessionId ?? entry?.[0],
          value = child.sessionId ? entry : entry?.[1];
        requireValue(
          value?.active && value.tabId === source.tabId && sessionId,
          "STALE_REF",
          "The child target is not attached to this tab.",
        );
        assertControlUrl(value.url);
        source = { ...source, sessionId };
      }
      const tabId = nativeId(ctx.target.tabId);
      // Recheck each press after attachment, including raw CDP. Never gate a
      // release, and reject before creating a durable pressed-button intent.
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed")
        await router.prepareMousePress(ctx);
      const rawFetch =
        ctx.method === "cdp.send" && !child && method.startsWith("Fetch.");
      if (rawFetch) {
        requireValue(
          !ctx.lease.downloadIntercept?.has(tabId) && !router.network.hasRoutes(ctx.lease, tabId),
          "CAPABILITY_NOT_ALLOWED",
          "Fetch commands cannot replace managed download or Network interception.",
        );
        // An uncertain raw enable must not be silently replaced by our own
        // interception. A confirmed disable or detachment releases ownership.
        if (method === "Fetch.enable")
          (ctx.lease.rawFetch ??= new Set()).add(tabId);
      }
      const rawNetwork = ctx.method === "cdp.send" && !child && ["Network.enable", "Network.disable"].includes(method);
      if (ctx.method === "cdp.send" && !child && method === "Runtime.disable")
        requireValue(!ctx.lease.diagnosticIntents?.get(tabId)?.runtimeEnabled, "CAPABILITY_NOT_ALLOWED",
          "Runtime events are required by this Run's managed diagnostics subscription.");
      if (rawNetwork) {
        requireValue(!router.network.hasCapture(ctx.lease, tabId), "CAPABILITY_NOT_ALLOWED", "Raw Network ownership cannot replace a managed capture.");
        if (method === "Network.enable") (ctx.lease.rawNetwork ??= new Set()).add(tabId);
      }
      const rawRecording = ctx.method === "cdp.send" && !child && ["Page.startScreenRecording", "Page.stopScreenRecording"].includes(method);
      if (rawRecording) {
        requireValue(!ctx.lease.screenRecordingTabs?.has(tabId), "CAPABILITY_NOT_ALLOWED", "Raw recording commands cannot replace a managed recording.");
        if (method === "Page.startScreenRecording") (ctx.lease.rawScreenRecording ??= new Set()).add(tabId);
      }
      const rawFocus = ctx.method === "cdp.send" && !child &&
        method === "Emulation.setFocusEmulationEnabled";
      if (rawFocus && params.enabled === true)
        (ctx.lease.rawFocusEmulations ??= new Set()).add(tabId);
      let inputMap,
        token,
        inputIntent = false;
      if (
        method === "Input.dispatchKeyEvent" &&
        ["keyDown", "rawKeyDown", "keyUp"].includes(params.type) &&
        ((typeof params.key === "string" && params.key.length <= 128) ||
          (typeof params.code === "string" && params.code.length <= 128) ||
          Number.isInteger(params.windowsVirtualKeyCode))
      ) {
        if (!ctx.lease.keys.has(tabId)) ctx.lease.keys.set(tabId, new Map());
        inputMap = ctx.lease.keys.get(tabId);
        token = keyToken(params, source);
        if (params.type !== "keyUp") {
          requireValue(
            inputMap.has(token) || inputMap.size < 128,
            "QUEUE_FULL",
            "The native pressed-key ledger is full.",
            "pressed_key_limit",
          );
          inputMap.set(token, {
            source: { ...source },
            params: fields(params, [
              "key",
              "code",
              "windowsVirtualKeyCode",
              "nativeVirtualKeyCode",
              "location",
            ]),
          });
          inputIntent = true;
        }
      }
      if (
        method === "Input.dispatchMouseEvent" &&
        ["mousePressed", "mouseReleased", "mouseMoved"].includes(params.type)
      ) {
        if (!ctx.lease.buttons.has(tabId))
          ctx.lease.buttons.set(tabId, new Map());
        const entries = ctx.lease.buttons.get(tabId);
        if (params.type === "mouseMoved") {
          if (Number.isFinite(params.x) && Number.isFinite(params.y)) {
            for (const entry of entries.values())
              if (entry.source.sessionId === source.sessionId) {
                entry.params.x = params.x;
                entry.params.y = params.y;
              }
            inputIntent = entries.size > 0;
          }
        } else if (
          ["left", "right", "middle", "back", "forward"].includes(
            params.button,
          ) &&
          Number.isFinite(params.x) &&
          Number.isFinite(params.y)
        ) {
          inputMap = entries;
          token = `${source.sessionId ?? ""}\0${params.button}`;
          if (params.type === "mousePressed") {
            requireValue(
              entries.has(token) || entries.size < 20,
              "QUEUE_FULL",
              "The native mouse-button ledger is full.",
              "pressed_button_limit",
            );
            entries.set(token, {
              source: { ...source },
              params: fields(params, ["x", "y", "button"]),
            });
            inputIntent = true;
          }
        }
      }
      if (!child && method === "Emulation.setDeviceMetricsOverride") {
        ctx.lease.viewports.add(tabId);
        inputIntent = true;
      }
      if (inputIntent) {
        await persist();
        active(ctx.lease);
        ctx.signal?.throwIfAborted();
      }
      const watchStart =
        !child &&
        ((method === "Input.dispatchMouseEvent" &&
          params.type === "mousePressed" &&
          params.button === "left") ||
          (method === "Input.dispatchKeyEvent" &&
            ["keyDown", "rawKeyDown"].includes(params.type) &&
            params.key === "Enter"));
      const watchEnd =
        !child &&
        ((method === "Input.dispatchMouseEvent" &&
          params.type === "mouseReleased" &&
          params.button === "left") ||
          (method === "Input.dispatchKeyEvent" &&
            params.type === "keyUp" &&
            params.key === "Enter"));
      const armedLocalDownload = watchStart
        ? await armLocalDownloadClick(ctx, tabId)
        : false;
      let result, deferredRelease = false;
      try {
        active(ctx.lease);
        await assertControlTab(tabId);
        requireBudget(ctx);
        ctx.dispatched(method.startsWith("Input."));
        if (method.startsWith("Input.")) {
          if (ctx.interaction) ctx.interaction.nativeEvents++;
          router.recordInteraction(ctx, "native-dispatched");
        }
        if (method === "Network.loadNetworkResource")
          ctx.pendingInfo.nativeNetworkTabId = tabId;
        if (ctx.observeClickDialog && !child &&
            method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          // Chromium may deliver the event, open a modal, and hold the CDP
          // acknowledgement until the modal closes. Wait on the exact live
          // lease/document's new dialog as well as the native reply. A raw
          // CDP command keeps its original semantics.
          const pending = Promise.withResolvers();
          const observer = { lease: ctx.lease, controlEpoch: ctx.lease.epochs?.get(tabId),
            pageVersion: version(tabId), resolve: pending.resolve };
          clickDialogWaiters.set(tabId, observer);
          const held = inputMap?.get(token);
          const downloadClick = ctx.lease.localDownloadClicks?.get(tabId);
          const native = Promise.resolve().then(async () => {
            await assertControlTab(tabId);
            ctx.signal?.throwIfAborted();
            return chrome.debugger.sendCommand(source, method, params);
          });
          void native.catch(() => {});
          try {
            const observed = await nativeWithStop(ctx.signal, () => Promise.race([
              native.then(value => ({ kind: "reply", value })),
              pending.promise.then(() => ({ kind: "dialog" })),
            ]));
            if (observed.kind === "dialog") {
              deferredRelease = true;
              // Keep the original press in the durable ledger until its
              // release really acknowledges. A late reply cannot clear a
              // newer press, and rejection leaves cleanup responsible.
              void native.then(async () => {
                if (held && inputMap?.get(token) === held) {
                  inputMap.delete(token);
                  await persist();
                }
                if (watchEnd && downloadClick &&
                    ctx.lease.localDownloadClicks?.get(tabId) === downloadClick)
                  await stopLocalDownloadClick(ctx.lease, tabId);
              }).catch(() => {});
            } else result = observed.value;
          } finally {
            if (clickDialogWaiters.get(tabId) === observer)
              clickDialogWaiters.delete(tabId);
          }
        } else {
          // A native Runtime.evaluate can stay suspended behind a modal dialog.
          // A raw cdp.send Network.loadNetworkResource can also remain pending
          // after debugger detach (notably on Windows). The lease still confirms
          // native input release and debugger detach before reporting closure.
          // Layout metrics and screenshot bytes are read-only native results:
          // a late reply must not block cancellation or be published by a
          // stopped lease. The existing releaseControl path still confirms
          // actual debugger detach before closing the lease.
          // Internal document exports must await the native response so any
          // returned stream can be closed; IO.read and IO.close likewise retain
          // their actual settlement.
          result =
            method === "Runtime.evaluate" ||
            method === "Page.getLayoutMetrics" ||
            method === "Page.captureScreenshot" ||
            (ctx.method !== "cdp.send" && method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") ||
            (method === "Network.loadNetworkResource" && ctx.method === "cdp.send")
              ? await nativeWithStop(ctx.signal, async () => {
                  await assertControlTab(tabId);
                  requireBudget(ctx);
                  return chrome.debugger.sendCommand(source, method, params);
                })
              : await chrome.debugger.sendCommand(source, method, params);
        }
      } catch (cause) {
        if (armedLocalDownload) await stopLocalDownloadClick(ctx.lease, tabId);
        throw cause;
      } finally {
        if (method === "Network.loadNetworkResource")
          delete ctx.pendingInfo.nativeNetworkTabId;
        if (watchEnd && !deferredRelease) await stopLocalDownloadClick(ctx.lease, tabId);
      }
      if (deferredRelease) return { dialogOpened: true };
      if (rawFocus && params.enabled === false) ctx.lease.rawFocusEmulations?.delete(tabId);
      if (method.startsWith("Input.")) router.recordInteraction(ctx, "native-acknowledged");
      if (method === "Input.dispatchMouseEvent" && ctx.method !== "cdp.send") {
        if (params.type === "mousePressed") router.feedback(ctx, "pressing");
        if (params.type === "mouseReleased") router.feedback(ctx, "released");
      }
      if (
        !child &&
        method === "Input.dispatchMouseEvent" &&
        params.type === "mouseMoved" &&
        Number.isFinite(params.x) &&
        Number.isFinite(params.y)
      )
        pointerPositions.set(tabId, { x: params.x, y: params.y });
      if (rawFetch && method === "Fetch.disable") {
        ctx.lease.rawFetch?.delete(tabId);
        await syncDownloadIntercept(ctx.lease, tabId);
      }
      if (rawNetwork && method === "Network.disable") ctx.lease.rawNetwork?.delete(tabId);
      if (rawRecording && method === "Page.stopScreenRecording") ctx.lease.rawScreenRecording?.delete(tabId);
      if (
        (params.type === "keyUp" || params.type === "mouseReleased") &&
        inputMap
      )
        inputMap.delete(token);
      if (!child && method === "Emulation.clearDeviceMetricsOverride")
        ctx.lease.viewports.delete(tabId);
      if (
        ((params.type === "keyUp" || params.type === "mouseReleased") &&
          inputMap) ||
        (!child && method === "Emulation.clearDeviceMetricsOverride")
      )
        await persist();
      return result;
    },
    heldKey(ctx, key) {
      return ctx.lease.keys.get(nativeId(ctx.target.tabId))?.get(keyToken(key));
    },
    async releaseKey(ctx, key) {
      const entries = ctx.lease.keys.get(nativeId(ctx.target.tabId)),
        token = keyToken(key),
        entry = entries?.get(token);
      if (!entry) return;
      // Cleanup remains reachable after the action signal is cancelled. Never reattach here.
      requireValue(
        ctx.lease.attached.has(nativeId(ctx.target.tabId)),
        "CDP_DISCONNECTED",
        "The native key release needs its original attachment.",
      );
      await chrome.debugger.sendCommand(
        entry.source,
        "Input.dispatchKeyEvent",
        { type: "keyUp", ...entry.params, modifiers: 0 },
      );
      entries.delete(token);
      await persist();
    },
    async delay(ctx, milliseconds) {
      requireValue(Number.isFinite(milliseconds) && milliseconds >= 0);
      const remaining = requireBudget(ctx);
      await sleep(Math.min(milliseconds,remaining),ctx.signal,wakeups);
      requireBudget(ctx);
      requireValue(milliseconds <= remaining,"TIMEOUT","The browser action exceeded its deadline.");
    },
    async axSnapshot(ctx) {
      const pageVersion = version(ctx.target.tabId);
      await router.send(ctx, "Accessibility.enable", {});
      const result = await router.send(ctx, "Accessibility.getFullAXTree", {
        depth: 32,
      });
      requireValue(
        pageVersion === version(ctx.target.tabId),
        "STALE_REF",
        "The document changed during accessibility observation.",
      );
      requireValue(
        Array.isArray(result.nodes) && result.nodes.length <= 10000,
        "OUTPUT_TOO_LARGE",
        "The native accessibility tree exceeds its node budget.",
      );
      const refs = (ctx.lease.axReferences ??= new Map());
      for (const [index, ref] of refs)
        if (ref.tabId === ctx.target.tabId && ref.pageVersion !== pageVersion)
          refs.delete(index);
      const reverse = new Map(
        [...refs]
          .filter(
            ([, ref]) =>
              ref.tabId === ctx.target.tabId && ref.pageVersion === pageVersion,
          )
          .map(([index, ref]) => [ref.backendNodeId, index]),
      );
      const nativeIds = new Set(result.nodes.map((node) => node.nodeId)),
        nodes = [];
      let bytes = 0,
        truncated = result.nodes.some((node) =>
          node.childIds?.some((id) => !nativeIds.has(id)),
        );
      for (const node of result.nodes) {
        if (
          node.ignored ||
          !Number.isInteger(node.backendDOMNodeId) ||
          node.backendDOMNodeId <= 0
        )
          continue;
        const item = {
          index:
            reverse.get(node.backendDOMNodeId) ?? (ctx.lease.axNext ?? 0) + 1,
          role: String(node.role?.value ?? "unknown").slice(0, 256),
          ...(typeof node.name?.value === "string"
            ? { name: node.name.value.slice(0, 4096) }
            : {}),
        };
        const size = encoder.encode(JSON.stringify(item)).byteLength;
        if (bytes + size > 60000) {
          truncated = true;
          break;
        }
        bytes += size;
        if (!reverse.has(node.backendDOMNodeId)) {
          requireValue(
            refs.size < 10000 && item.index < Number.MAX_SAFE_INTEGER,
            "QUEUE_FULL",
            "This run reached its native accessibility-reference budget.",
            "accessibility_ref_limit",
          );
          ctx.lease.axNext = item.index;
          reverse.set(node.backendDOMNodeId, item.index);
          refs.set(item.index, {
            tabId: ctx.target.tabId,
            pageVersion,
            backendNodeId: node.backendDOMNodeId,
            controlEpoch: ctx.lease.epochs?.get(nativeId(ctx.target.tabId)),
          });
        }
        refs.get(item.index).actions = secondaryActions(node);
        refs.get(item.index).facts = axFacts(node);
        nodes.push(item);
      }
      return { target: target(ctx.target.tabId, ctx.lease), nodes, truncated };
    },
    async axState(ctx, args) {
      const mode = args.mode ?? "state";
      requireValue(["state", "screenshot", "both"].includes(mode));
      if (mode === "screenshot") return router.screenshot(ctx, {});
      const snapshot = await router.axSnapshot(ctx);
      requireValue(
        !snapshot.truncated,
        "OUTPUT_TOO_LARGE",
        "The accessibility text exceeds its observation budget; use a bounded structured snapshot.",
      );
      const lines = new Map();
      let lineBytes = 0;
      for (const node of snapshot.nodes) {
        const ref = ctx.lease.axReferences.get(node.index),
          facts = Object.fromEntries(
            Object.entries(
              fields(ref.facts, [
                "value",
                "checked",
                "selected",
                "expanded",
                "disabled",
                "readonly",
                "focused",
                "required",
                "multiselectable",
                "pressed",
                "level",
                "valuemin",
                "valuemax",
                "valuetext",
              ]),
            ).filter(([, value]) =>
              ["string", "number", "boolean"].includes(typeof value),
            ),
          );
        for (const value of Object.values(facts))
          requireValue(
            typeof value !== "string" || value.length <= 60000,
            "OUTPUT_TOO_LARGE",
            "An accessibility value exceeds its text observation budget.",
          );
        const line = `[${node.index}] ${node.role}${node.name ? ` ${JSON.stringify(node.name)}` : ""}${Object.keys(facts).length ? ` ${JSON.stringify(facts)}` : ""}${ref.actions.length ? ` (actions: ${ref.actions.join(", ")})` : ""}`;
        lineBytes += encoder.encode(line).byteLength + 1;
        requireValue(
          lineBytes <= 60000,
          "OUTPUT_TOO_LARGE",
          "The accessibility text exceeds its observation budget; use a bounded structured snapshot.",
        );
        lines.set(node.index, line);
      }
      const tab = await ctx.chrome.tabs.get(nativeId(ctx.target.tabId));
      for (const value of [tab.title ?? "", tab.url ?? ""])
        requireValue(
          typeof value === "string" && value.length <= 60000,
          "OUTPUT_TOO_LARGE",
          "The accessibility page metadata exceeds its text budget.",
        );
      const header = `Title: ${JSON.stringify(tab.title ?? "")}\nURL: ${JSON.stringify(tab.url ?? "")}`,
        full = `AX full\n${header}\n${[...lines.values()].join("\n")}`,
        fullBytes = encoder.encode(full).byteLength;
      requireValue(
        fullBytes <= 60000,
        "OUTPUT_TOO_LARGE",
        "The accessibility text exceeds its observation budget; use a bounded structured snapshot.",
      );
      const states = (ctx.lease.axTextStates ??= new Map()),
        previous = states.get(ctx.target.tabId),
        current = {
          pageVersion: snapshot.target.pageVersion,
          controlEpoch: snapshot.target.controlEpoch,
          header,
          lines,
        };
      let state = full;
      const commonBefore = previous
          ? [...previous.lines.keys()].filter((index) => lines.has(index))
          : [],
        commonNow = previous
          ? [...lines.keys()].filter((index) => previous.lines.has(index))
          : [];
      if (
        options(args).disableDiffing !== true &&
        previous?.pageVersion === current.pageVersion &&
        previous?.controlEpoch === current.controlEpoch &&
        commonBefore.every((index, position) => index === commonNow[position])
      ) {
        const removed = [],
          added = [],
          changed = [];
        for (const [index, line] of previous.lines)
          if (!lines.has(index)) removed.push(`- ${line}`);
        for (const [index, line] of lines)
          if (!previous.lines.has(index)) added.push(`+ ${line}`);
          else if (previous.lines.get(index) !== line)
            changed.push(`~ ${line}`);
        const sections = [
          ...(removed.length ? [`Removed:\n${removed.join("\n")}`] : []),
          ...(added.length ? [`Added:\n${added.join("\n")}`] : []),
          ...(changed.length ? [`Changed:\n${changed.join("\n")}`] : []),
        ];
        const diff = `AX diff\n${header}\n${sections.length ? sections.join("\n") : previous.header === header ? "No accessibility changes." : "Page metadata changed."}`;
        if (
          (!sections.length && previous.header === header) ||
          encoder.encode(diff).byteLength < fullBytes
        )
          state = diff;
      }
      // Neither a screenshot-only read nor a failed/cancelled combined read
      // consumes the last text observation delivered to this control lease.
      const screenshot =
        mode === "both" ? await router.screenshot(ctx, {}) : undefined;
      active(ctx.lease);
      ctx.signal?.throwIfAborted();
      requireValue(
        performance.now() - ctx.started < ctx.budgetMs,
        "TIMEOUT",
        "The accessibility observation exceeded its action deadline.",
      );
      requireValue(
        version(ctx.target.tabId) === current.pageVersion &&
          ctx.lease.epochs?.get(nativeId(ctx.target.tabId)) ===
            current.controlEpoch,
        "STALE_REF",
        "The document or control changed during accessibility observation.",
      );
      states.delete(ctx.target.tabId);
      states.set(ctx.target.tabId, current);
      // Each complete baseline is <=60KB; keep at most 16 per active lease.
      // Eviction merely makes the next text observation a fresh full state.
      while (states.size > 16) states.delete(states.keys().next().value);
      return mode === "both" ? { state, screenshot } : state;
    },
    axReference(ctx, index) {
      requireValue(Number.isSafeInteger(index) && index > 0);
      const value = ctx.lease.axReferences?.get(index);
      requireValue(
        value &&
          value.tabId === ctx.target.tabId &&
          value.pageVersion === version(ctx.target.tabId) &&
          value.controlEpoch ===
            ctx.lease.epochs?.get(nativeId(ctx.target.tabId)),
        "STALE_REF",
        "The accessibility index belongs to another observation or document.",
      );
      return value;
    },
    async axSecondary(ctx, index, action) {
      text(action, 128);
      const ref = router.axReference(ctx, index);
      requireValue(
        ref.actions.includes(action),
        "INVALID_ARGUMENT",
        "Use a secondary action exposed by this exact accessibility observation.",
      );
      const current = async () => {
        router.axReference(ctx, index);
        const tree = await router.send(ctx, "Accessibility.getPartialAXTree", {
          backendNodeId: ref.backendNodeId,
          fetchRelatives: false,
        });
        const node = tree.nodes?.find(
          (node) => node.backendDOMNodeId === ref.backendNodeId,
        );
        requireValue(
          node && !node.ignored,
          "STALE_REF",
          "The original accessibility node is no longer available.",
        );
        return node;
      };
      const before = await current(),
        facts = axFacts(before);
      requireValue(
        secondaryActions(before).includes(action),
        "STALE_REF",
        "The observed accessibility action is no longer available.",
      );
      if (["Expand", "Collapse", "Toggle"].includes(action))
        await click(ctx, await router.axPoint(ctx, index));
      else {
        await router.axFocus(ctx, index);
        await pressKeys(ctx, [
          action === "Increment" ? "ArrowUp" : "ArrowDown",
        ]);
      }
      await router.poll(ctx, async () => {
        const after = axFacts(await current());
        return action === "Expand"
          ? after.expanded === true
          : action === "Collapse"
            ? after.expanded === false
            : action === "Toggle"
              ? after.checked !== facts.checked
              : action === "Increment"
                ? Number(after.value) > Number(facts.value)
                : Number(after.value) < Number(facts.value);
      });
      return null;
    },
    async axFocus(ctx, index) {
      const ref = router.axReference(ctx, index);
      await router.prepareInputFocus(ctx);
      await router.send(ctx, "DOM.focus", { backendNodeId: ref.backendNodeId });
      router.axReference(ctx, index);
      await router.prepareAxKeyboardPointer(ctx, index);
    },
    async axPoint(ctx, element) {
      if (typeof element !== "number") return point(ctx, element);
      const ref = router.axReference(ctx, element);
      await router.send(ctx, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: ref.backendNodeId,
      });
      const result = await router.send(ctx, "DOM.getBoxModel", {
        backendNodeId: ref.backendNodeId,
      });
      router.axReference(ctx, element);
      const quad = result.model?.border;
      requireValue(
        Array.isArray(quad) && quad.length === 8 && quad.every(Number.isFinite),
        "INVALID_TARGET",
        "The observed accessibility node has no visible native box.",
      );
      return {
        x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
        y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
      };
    },
    async axNodeCommand(ctx, index, input) {
      const ref = router.axReference(ctx, index);
      const resolved = await router.send(ctx, "DOM.resolveNode", {
        backendNodeId: ref.backendNodeId,
      });
      const objectId = resolved.object?.objectId;
      requireValue(
        typeof objectId === "string" && objectId.length > 0,
        "STALE_REF",
        "The observed accessibility node no longer resolves.",
      );
      try {
        router.axReference(ctx, index);
        const response = await router.send(ctx, "Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: nativeNodeCommand.toString(),
          arguments: [{ value: input }],
          returnByValue: true,
          userGesture: true,
        });
        requireValue(
          !response.exceptionDetails && response.result?.value === true,
          "INVALID_TARGET",
          "The requested operation could not be applied to the observed native node.",
        );
        router.axReference(ctx, index);
      } finally {
        // Release exactly the temporary native object, even if the action was cancelled.
        if (ctx.lease.attached.has(nativeId(ctx.target.tabId)))
          await chrome.debugger.sendCommand(
            { tabId: nativeId(ctx.target.tabId) },
            "Runtime.releaseObject",
            { objectId },
          );
      }
      return null;
    },
    async setFiles(ctx, args) {
      requireValue(Array.isArray(args.files) && args.files.length <= 1024);
      // The Node boundary materializes and authorizes the complete batch before this request is sent.
      // Validate every prepared entry before looking up or mutating a browser file input.
      const paths = args.files.map((file) => {
        record(file, ["path", "name", "mimeType"]);
        text(file.path, 8192);
        text(file.name, 255);
        requireValue(
          /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(file.path) &&
            !/[\x00-\x1f\x7f]/.test(file.path),
        );
        requireValue(
          file.name !== "." &&
            file.name !== ".." &&
            !/[\\/\x00-\x1f\x7f]/.test(file.name),
        );
        if (file.mimeType !== undefined) {
          text(file.mimeType, 256);
          requireValue(/^[\x20-\x7e]+$/.test(file.mimeType));
        }
        return file.path;
      });
      const tabId = nativeId(ctx.target.tabId),
        pageVersion = version(tabId);
      let backendNodeId, expectedMultiple, objectId;
      const chooser =
        ctx.method === "fileChoosers.setFiles"
          ? ctx.lease.choosers.get(args.chooserId)
          : undefined;
      try {
        if (ctx.method === "fileChoosers.setFiles") {
          requireValue(
            chooser &&
              chooser.tabId === tabId &&
              chooser.pageVersion === args.pageVersion &&
              chooser.pageVersion === pageVersion &&
              chooser.controlEpoch === ctx.lease.epochs?.get(tabId),
            "STALE_REF",
            "The original file chooser is no longer current.",
          );
          backendNodeId = chooser.backendNodeId;
          expectedMultiple = chooser.multiple;
        } else {
          text(args.ref, 512);
          const info = await router.page(ctx, {
            command: "fileInfo",
            ref: args.ref,
          });
          expectedMultiple = info.multiple;
          await router.send(ctx, "Runtime.enable", {});
          const frame = await router.send(ctx, "Page.getFrameTree", {});
          const extensionOrigin = `chrome-extension://${chrome.runtime.id}`;
          const contexts = [...executionContexts.values()].filter(
            (context) =>
              context.tabId === tabId &&
              !context.sessionId &&
              typeof context.origin === "string" &&
              context.origin.replace(/\/$/, "") === extensionOrigin &&
              context.auxData?.frameId === frame.frameTree.frame.id &&
              context.auxData?.isDefault === false,
          );
          requireValue(
            contexts.length === 1,
            "CAPABILITY_NOT_ALLOWED",
            "The browser has not exposed this extension's exact isolated-world context.",
          );
          // Re-resolve through the same fixed-node guard after obtaining the
          // isolated execution context. No second weaker copy of ref checks.
          const expression = `(${pageCommand.toString()})(${JSON.stringify({
            command:"nativeNodes",ref:args.ref,pageVersion,leaseId:router.referenceLease(ctx),
          })})`;
          const resolved = await router.send(ctx, "Runtime.evaluate", {
            expression,
            contextId: contexts[0].id,
            awaitPromise: true,
            returnByValue: false,
          });
          objectId = resolved.result?.objectId;
          requireValue(
            !resolved.exceptionDetails &&
              resolved.result?.subtype === "node" &&
              typeof objectId === "string",
            "STALE_REF",
            "The exact observed file-input node no longer resolves.",
          );
        }
        const described = await router.send(
          ctx,
          "DOM.describeNode",
          objectId ? { objectId } : { backendNodeId },
        );
        const node = described.node,
          attributes = new Map();
        requireValue(
          node && Array.isArray(node.attributes),
          "INVALID_TARGET",
          "The native file-input node has no attributes.",
        );
        for (let i = 0; i < node.attributes.length; i += 2)
          attributes.set(
            node.attributes[i].toLowerCase(),
            node.attributes[i + 1],
          );
        requireValue(
          node.nodeName === "INPUT" &&
            attributes.get("type")?.toLowerCase() === "file" &&
            Number.isInteger(node.backendNodeId),
          "INVALID_TARGET",
          "The observed native node is not a file input.",
        );
        if (backendNodeId !== undefined)
          requireValue(
            node.backendNodeId === backendNodeId,
            "STALE_REF",
            "The original file chooser node was replaced.",
          );
        requireValue(
          attributes.has("multiple") === expectedMultiple,
          "STALE_REF",
          "The observed file input's multiple state changed.",
        );
        requireValue(
          paths.length <= 1 || expectedMultiple,
          "INVALID_ARGUMENT",
          "This original file input does not accept multiple files.",
        );
        requireValue(
          pageVersion === version(tabId),
          "STALE_REF",
          "The file-input document changed during preparation.",
        );
        await router.send(ctx, "DOM.setFileInputFiles", {
          backendNodeId: node.backendNodeId,
          files: paths,
        });
        if (chooser) ctx.lease.choosers.delete(args.chooserId);
        return router.actionResult(ctx);
      } finally {
        if (objectId && ctx.lease.attached.has(tabId))
          await chrome.debugger.sendCommand(
            { tabId },
            "Runtime.releaseObject",
            { objectId },
          );
      }
    },
    async webMcpSnapshot(ctx) {
      const id = nativeId(ctx.target.tabId),
        pageVersion = version(id);
      const states = (ctx.lease.webMcpStates ??= new Map());
      let state = states.get(id);
      if (!state || state.pageVersion !== pageVersion) {
        state = {
          pageVersion,
          tools: new Map(),
          registrationRevision: crypto.randomUUID(),
          snapshot: undefined,
          ready: undefined,
        };
        states.set(id, state);
        state.ready = router.send(ctx, "WebMCP.enable", {}).catch((cause) => {
          if (states.get(id) === state) states.delete(id);
          if (
            /method.*(?:not found|wasn't found)|not allowed|unsupported|not supported|unknown.*domain/i.test(
              String(cause?.message ?? ""),
            )
          )
            throw new BrowserActionError(
              "CAPABILITY_NOT_ALLOWED",
              "This browser does not expose the native WebMCP domain to this extension.",
            );
          throw cause;
        });
      }
      await state.ready;
      ctx.signal?.throwIfAborted();
      requireValue(
        state.pageVersion === version(id),
        "STALE_REGISTRATION",
        "The WebMCP document changed during discovery.",
      );
      if (state.error) throw state.error;
      if (!state.snapshot) {
        const names = new Set(),
          documentRevision = `${binding.browserSessionId}:${id}:${pageVersion}:${ctx.lease.epochs?.get(id) ?? "initial"}`;
        const native = new Map();
        const tools = [...state.tools.values()]
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
          .map((tool) => {
            requireValue(
              !names.has(tool.name),
              "AMBIGUOUS_TARGET",
              "Multiple native frames registered the same WebMCP tool name.",
            );
            names.add(tool.name);
            const descriptor = {
              documentRevision,
              registrationRevision: state.registrationRevision,
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema ?? { type: "object" },
              ...(tool.annotations ? { annotations: tool.annotations } : {}),
              ...(tool.toolId === undefined ? { invocationBinding: "name" } : {}),
            };
            native.set(tool.name, {
              toolId: tool.toolId,
              frameId: tool.frameId,
              descriptor,
            });
            return descriptor;
          });
        state.snapshot = {
          descriptor: {
            documentRevision,
            registrationRevision: state.registrationRevision,
            tools,
          },
          native,
        };
      }
      // Return detached protocol data, not the mutable native registration cache.
      return JSON.parse(JSON.stringify(state.snapshot.descriptor));
    },
    async capabilities(ctx, level, requested) {
      const definitions =
        level === "browser"
          ? [
              [
                "management",
                "Browser management",
                "Native windows, tabs, groups and bookmarks.",
              ],
              [
                "visibility",
                "Tab following",
                "Follow the actual operation target inside the existing browser window.",
              ],
              [
                "viewport",
                "Viewport emulation",
                "Native viewport emulation for the current selected or explicit page.",
              ],
            ]
          : [
              [
                "pageAssets",
                "Page assets",
                "Observe actual document assets and materialize selected browser content.",
              ],
              [
                "cdp",
                "Chrome DevTools Protocol",
                "The browser's currently reachable native protocol domains.",
              ],
              [
                "webmcp",
                "WebMCP",
                "Current native WebMCP registration discovery and exact tool invocation.",
              ],
            ];
      const values = [];
      for (const [id, title, description] of definitions.filter(
        ([id]) => requested === undefined || requested === id,
      )) {
        let supported = false,
          reason;
        try {
          ctx.signal?.throwIfAborted();
          if (id === "management") {
            const granted = await chrome.permissions?.contains?.({
              permissions: ["tabs", "tabGroups", "bookmarks"],
            });
            if (!granted)
              reason =
                "Required native browser management permissions were not granted.";
            else {
              await ctx.chrome.windows.getAll({ populate: false });
              await ctx.chrome.tabs.query({});
              await ctx.chrome.tabGroups.query({});
              await ctx.chrome.bookmarks.search({
                query: `nexum-capability-probe-${crypto.randomUUID()}`,
              });
              supported = true;
            }
          } else if (id === "visibility") {
            await ctx.chrome.tabs.query({ active: true, currentWindow: true });
            supported = true;
          } else if (id === "viewport") {
            await router.resolveTab(ctx);
            const available = await router.send(
              ctx,
              "Emulation.canEmulate",
              {},
            );
            supported = available.result === true;
            if (!supported)
              reason =
                "The actual selected target does not permit native viewport emulation.";
          } else if (id === "cdp") {
            await router.send(ctx, "Runtime.enable", {});
            supported = true;
          } else if (id === "webmcp") {
            await router.webMcpSnapshot(ctx);
            supported = true;
          } else {
            const inventory = await listAssets(ctx);
            supported = !!inventory.id;
          }
        } catch (cause) {
          ctx.signal?.throwIfAborted();
          if (
            cause instanceof BrowserActionError &&
            [
              "STALE_REF",
              "USER_TAKEOVER",
              "TAB_ALREADY_CLAIMED",
              "INVALID_TARGET",
            ].includes(cause.code)
          )
            throw cause;
          reason =
            cause instanceof BrowserActionError
              ? cause.message
              : "The browser rejected the required native capability probe.";
        }
        values.push({
          id,
          name: id,
          title,
          description,
          supported,
          ...(reason ? { reason } : {}),
          revision: `${binding.browserSessionId}:${binding.generation}:${ctx.target.tabId ?? "browser"}:${ctx.target.tabId ? version(ctx.target.tabId) : 0}:${id}:${supported ? "available" : "unavailable"}`,
        });
      }
      return values;
    },
    async webMcpInvoke(ctx, args) {
      text(args.name, 256);
      record(args.tool);
      record(args.args);
      const id = nativeId(ctx.target.tabId),
        state = ctx.lease.webMcpStates?.get(id),
        observed = state?.snapshot?.native.get(args.name);
      requireValue(
        observed &&
          state.pageVersion === version(id) &&
          state.snapshot.descriptor.registrationRevision ===
            state.registrationRevision &&
          sameData(observed.descriptor, args.tool),
        "STALE_REGISTRATION",
        "The exact observed WebMCP registration is no longer current.",
      );
      // Exact registration remains the default. A name-only browser can be
      // used only through the explicitly selected native name semantics.
      const byName = observed.toolId === undefined;
      requireValue(
        !byName || args.binding === "name",
        "CAPABILITY_NOT_ALLOWED",
        "This native WebMCP domain supports name binding only; exact registration invocation is unavailable.",
        "native_name_binding_only",
      );
      requireValue(
        webMcpPending.size < 64,
        "QUEUE_FULL",
        "The native WebMCP invocation budget is full.",
        "webmcp_invocation_limit",
      );
      const original = target(String(id), ctx.lease);
      const sameIdentity = () => {
        const current = target(String(id), ctx.lease);
        return current.pageVersion === original.pageVersion && current.controlEpoch === original.controlEpoch;
      };
      const response = await router.send(ctx, "WebMCP.invokeTool", {
        frameId: observed.frameId,
        ...(byName ? { toolName: args.name } : { toolId: observed.toolId }),
        input: args.args,
      });
      text(response.invocationId, 512);
      // The native acknowledgement can cross a committed navigation. There is
      // no valid original document left to await, even if its event arrives late.
      if (!sameIdentity()) throw webMcpIdentityError();
      const pending = {
        ...Promise.withResolvers(),
        leaseId: ctx.lease.id,
        tabId: id,
        pageVersion: original.pageVersion,
        controlEpoch: original.controlEpoch,
      };
      webMcpPending.set(response.invocationId, pending);
      const early = webMcpEarly.get(response.invocationId);
      webMcpEarly.delete(response.invocationId);
      if (
        early?.leaseId === ctx.lease.id &&
        early.tabId === id &&
        early.pageVersion === original.pageVersion &&
        early.controlEpoch === original.controlEpoch &&
        early.expiresAt >= clock()
      )
        pending.resolve(early.params);
      let abort;
      const aborted = new Promise((_, reject) => {
        abort = () => {
          // Cancellation is sent to the original invocation, independently of the aborted action signal.
          void chrome.debugger
            .sendCommand({ tabId: id }, "WebMCP.cancelInvocation", {
              invocationId: response.invocationId,
            })
            .then(
              () => reject(ctx.signal.reason),
              () =>
                reject(
                  new BrowserActionError(
                    "UNKNOWN_RESULT",
                    "The native WebMCP cancellation is not confirmed.",
                    { dispatched: true, effect: "unknown" },
                  ),
                ),
            );
        };
        ctx.signal?.addEventListener("abort", abort, { once: true });
        if (ctx.signal?.aborted) abort();
      });
      try {
        const result = await Promise.race([pending.promise, aborted]);
        ctx.signal?.throwIfAborted();
        if (!sameIdentity()) throw webMcpIdentityError();
        requireValue(
          result.status === "Completed",
          result.status === "Canceled" ? "UNKNOWN_RESULT" : "INVALID_ARGUMENT",
          "The native WebMCP invocation did not complete successfully.",
        );
        requireValue(
          encoder.encode(JSON.stringify(result.output ?? null)).byteLength <=
            1024 * 1024,
          "OUTPUT_TOO_LARGE",
          "The WebMCP result exceeds its inline data budget.",
        );
        return result.output ?? null;
      } finally {
        ctx.signal?.removeEventListener("abort", abort);
        webMcpPending.delete(response.invocationId);
      }
    },
    async evaluate(ctx, expression, arg) {
      text(expression, 65536);
      const serialized = JSON.stringify(arg ?? null);
      requireValue(encoder.encode(serialized).byteLength <= 1024 * 1024);
      const result = await router.send(ctx, "Runtime.evaluate", {
        expression: `(async()=>{const value=(${expression});return typeof value==="function"?await value(${serialized}):value})()`,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      requireValue(
        !result.exceptionDetails,
        "INVALID_ARGUMENT",
        "The page expression rejected.",
      );
      return result.result?.value ?? null;
    },
    async screenshot(ctx, input) {
      requireValue(!(input.fullPage && input.clip));
      // Fixed phase names only: diagnostics carry neither URLs nor image data.
      // Send progress before native waits so a lost/late action reply still
      // leaves the last observed phase in the original Run's logs.
      const stage = (name) => {
        try {
          emit({
            type: "event",
            event: "screenshot_stage",
            actionId: ctx.actionId,
            leaseId: ctx.lease.id,
            runId: ctx.runId,
            operationId: ctx.operationId,
            target: ctx.target,
            stage: name,
            elapsedMs: Math.max(0, Math.round(performance.now() - ctx.started)),
          });
        } catch {
          // Diagnostic delivery cannot change screenshot or cleanup results.
        }
      };
      stage("ready");
      await readyForInput(ctx);
      const readyBudget = remainingBudget(ctx);
      if (readyBudget > 130) await router.delay(ctx, 120);
      const quality = input.quality ?? 75,
        maxEdgePx = input.maxEdgePx;
      requireValue(
        Number.isInteger(quality) &&
          quality >= 0 &&
          quality <= 100 &&
          (maxEdgePx === undefined ||
            (Number.isInteger(maxEdgePx) && maxEdgePx > 0)),
      );
      stage("layout");
      const metrics = await router.send(ctx, "Page.getLayoutMetrics", {});
      const size = input.fullPage
        ? (metrics.cssContentSize ?? metrics.contentSize)
        : (metrics.cssVisualViewport ?? metrics.visualViewport);
      const clip = input.clip ?? {
        x: size.pageX ?? 0,
        y: size.pageY ?? 0,
        width: size.width ?? size.clientWidth,
        height: size.height ?? size.clientHeight,
      };
      requireValue(
        [clip.x, clip.y, clip.width, clip.height].every(Number.isFinite) &&
          clip.x >= 0 &&
          clip.y >= 0 &&
          clip.width > 0 &&
          clip.height > 0,
      );
      // Capture at the native scale unless the caller explicitly requests
      // downscaling. Shared transport and result delivery own their budgets.
      let scale = 1;
      if (maxEdgePx !== undefined) {
        stage("scale");
        const pixelRatio = await router.page(ctx, {
          command: "devicePixelRatio",
        });
        requireValue(
          Number.isFinite(pixelRatio) && pixelRatio > 0,
          "INVALID_TARGET",
          "The native screenshot pixel scale is unavailable.",
        );
        scale = Math.min(
          1,
          maxEdgePx / (Math.max(clip.width, clip.height) * pixelRatio),
        );
      }
      stage("capture");
      const result = await router.send(ctx, "Page.captureScreenshot", {
        format: "jpeg",
        quality,
        captureBeyondViewport: !!input.fullPage,
        clip: { ...clip, scale },
      });
      requireValue(
        typeof result?.data === "string",
        "PROTOCOL_MISMATCH",
        "The browser did not return screenshot bytes.",
      );
      stage("decode");
      const decoded = atob(result.data);
      const data = new Uint8Array(decoded.length);
      for (let i = 0; i < data.length; i++) data[i] = decoded.charCodeAt(i);
      requireBudget(ctx);
      stage("complete");
      return data;
    },
    actionResult(ctx, id = ctx.target.tabId, before = version(id)) {
      return {
        ok: true,
        operationId: ctx.operationId,
        target: target(String(id), ctx.lease),
        changed: before !== version(id),
      };
    },
    async poll(ctx, predicate) {
      for (;;) {
        requireBudget(ctx,"The browser condition was not observed before its deadline.");
        const matched = await predicate();
        // A native observation may finish after its budget. Do not start
        // another timer, return late success, or permit another input.
        const remaining = requireBudget(ctx,"The browser condition was not observed before its deadline.");
        if (matched) return;
        await sleep(Math.min(ctx.pollingMs ?? 50,remaining),ctx.signal,wakeups);
      }
    },
    async waitForCondition(ctx, args) {
      const condition = record(args.condition),
        pollingMs = condition.pollingMs ?? 50;
      requireValue(Number.isFinite(pollingMs) && pollingMs >= 1);
      const scoped = {...narrowerBudget(ctx, condition.timeoutMs),pollingMs};
      const payload = {
        framePath: args.framePath ?? [],
        condition,
        command: "waitProbe",
      };
      const first = await router.page(scoped, payload);
      const state =
        condition.kind === "state"
          ? condition.state
          : condition.kind === "navigation"
            ? (condition.waitUntil ?? "load")
            : null;
      if (state)
        requireValue(
          ["commit", "load", "domcontentloaded", "networkidle"].includes(state),
        );
      let idle = () => false;
      if (state === "networkidle") {
        const after = eventSequence;
        const setup = async ({ frameId, native }) => {
          await native("Page.enable", {});
          await native("Page.setLifecycleEventsEnabled", { enabled: true });
          const sessionId = router.frameSource(ctx, frameId)?.[0];
          idle = () =>
            eventBuffer.some(
              ({ event }) =>
                event.sequence > after &&
                event.method === "Page.lifecycleEvent" &&
                event.params?.name === "networkIdle" &&
                event.params?.frameId === frameId &&
                event.source.tabId === ctx.target.tabId &&
                event.source.sessionId === sessionId &&
                event.source.controlEpoch === ctx.target.controlEpoch,
            );
        };
        if (payload.framePath.length)
          await framePage(scoped, payload, payload.framePath, setup);
        else {
          const tree = await router.send(scoped, "Page.getFrameTree", {});
          await setup({
            frameId: tree.frameTree?.frame?.id,
            native: (method, params) => router.send(scoped, method, params),
          });
        }
      }
      const matches = (value) => {
        if (!value.matched) return false;
        if (
          condition.kind === "navigation" &&
          value.documentToken === first.documentToken
        )
          return false;
        return (
          !state ||
          state === "commit" ||
          (state === "networkidle" && idle()) ||
          (state === "load" && value.readyState === "complete") ||
          (state === "domcontentloaded" &&
            ["interactive", "complete"].includes(value.readyState))
        );
      };
      requireBudget(scoped);
      if (state === "networkidle" || !matches(first))
        await router.poll(scoped,async () => matches(await router.page(scoped,payload)));
      const snapshot = await router.page(scoped, {
        framePath: payload.framePath,
        command: "snapshot",
      });
      requireBudget(scoped);
      return { matched: true, snapshot: {
        ...router.target(ctx.target.tabId,ctx.lease), ...snapshot,
      }};
    },
    eventCursor(ctx) {
      return JSON.stringify({
        generation: binding.generation,
        tabId: ctx.target.tabId,
        controlEpoch: ctx.target.controlEpoch,
        sequence: eventSequence,
      });
    },
    events(ctx, input) {
      let after = input.afterSequence ?? eventSequence;
      if (input.cursor !== undefined) {
        let cursor;
        try {
          cursor = JSON.parse(input.cursor);
        } catch {
          throw new BrowserActionError(
            "INVALID_ARGUMENT",
            "The event cursor is invalid.",
          );
        }
        requireValue(
          cursor.generation === binding.generation &&
            cursor.tabId === ctx.target.tabId &&
            cursor.controlEpoch === ctx.target.controlEpoch,
          "STALE_REF",
          "The event cursor belongs to another target.",
        );
        after = cursor.sequence;
      }
      requireValue(
        Number.isInteger(after) &&
          after >= 0 &&
          (!input.methods ||
            (Array.isArray(input.methods) &&
              input.methods.length > 0 &&
              input.methods.every((v) => typeof v === "string"))),
      );
      const limit = input.limit ?? 100;
      requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 1000);
      const matches = eventBuffer
        .map((v) => v.event)
        .filter(
          (e) =>
            e.source.tabId === ctx.target.tabId &&
            e.source.controlEpoch === ctx.target.controlEpoch &&
            e.sequence > after &&
            (!input.methods || input.methods.includes(e.method)) &&
            (!input.target ||
              (input.target.sessionId
                ? e.source.sessionId === input.target.sessionId
                : e.source.targetId === input.target.targetId)),
        );
      const events = matches.slice(0, limit),
        sequence = events.at(-1)?.sequence ?? eventSequence;
      return {
        cursor: sequence,
        events,
        nextCursor: JSON.stringify({
          generation: binding.generation,
          tabId: ctx.target.tabId,
          controlEpoch: ctx.target.controlEpoch,
          sequence,
        }),
        hasMore: matches.length > events.length,
        truncated: after < eventDiscardedThrough,
      };
    },
    dialog(ctx) {
      const value = dialogs.get(String(ctx.target.tabId));
      return value &&
        value.controlEpoch === ctx.lease.epochs?.get(nativeId(ctx.target.tabId))
        ? {
            dialogId: value.id,
            pageVersion: value.pageVersion,
            type: value.type,
            message: value.message,
            target: target(ctx.target.tabId, ctx.lease),
          }
        : null;
    },
    async handleDialog(ctx, accept, args) {
      const current = dialogs.get(String(ctx.target.tabId));
      requireValue(
        current &&
          current.id === (args.id ?? args.dialogId) &&
          args.pageVersion === current.pageVersion &&
          current.pageVersion === version(ctx.target.tabId) &&
          current.controlEpoch ===
            ctx.lease.epochs?.get(nativeId(ctx.target.tabId)),
        "STALE_REF",
        "The observed dialog is no longer current.",
      );
      requireValue(args.text === undefined || current.type === "prompt");
      await router.send(ctx, "Page.handleJavaScriptDialog", {
        accept,
        ...(args.text === undefined ? {} : { promptText: args.text }),
      });
      await clearFocusEmulation(ctx.lease, nativeId(ctx.target.tabId));
      return router.actionResult(ctx);
    },
    logs(ctx, input) {
      const limit = input.limit ?? 100;
      requireValue(Number.isInteger(limit) && limit > 0 && limit <= 1000);
      requireValue(
        input.since === undefined ||
          (Number.isFinite(input.since) && input.since >= 0),
      );
      const levels = input.levels?.map((value) =>
        value === "warning" ? "warn" : value,
      );
      return logs
        .filter(
          (entry) =>
            entry.tabId === nativeId(ctx.target.tabId) &&
            entry.leaseId === ctx.lease.id && entry.controlEpoch === ctx.target.controlEpoch &&
            (!levels || levels.includes(entry.level)) &&
            (input.since === undefined ||
              Date.parse(entry.timestamp) >= input.since) &&
            (!input.filter || entry.message.includes(input.filter)),
        )
        .slice(-limit)
        .map(({ tabId: _, leaseId: _lease, controlEpoch: _epoch, ...entry }) => entry);
    },
    audit(input) {
      trimAudit();
      const limit = input.limit ?? 100;
      let cursor = auditSequence + 1;
      if (input.cursor !== undefined) {
        const parts =
          typeof input.cursor === "string"
            ? /^([0-9a-f-]{36}):(0|[1-9][0-9]*)$/.exec(input.cursor)
            : null;
        requireValue(
          parts,
          "INVALID_ARGUMENT",
          "Use the returned audit cursor to continue this history.",
        );
        requireValue(
          parts[1] === auditEpoch,
          "STALE_REF",
          "The audit cursor belongs to another browser history instance.",
        );
        cursor = Number(parts[2]);
      }
      requireValue(
        Number.isInteger(limit) &&
          limit >= 1 &&
          limit <= 100 &&
          Number.isSafeInteger(cursor) &&
          cursor >= 0,
      );
      const entries = auditEntries
        .filter((entry) => Number(entry.id.slice(7)) < cursor)
        .reverse();
      const changes = entries.slice(0, limit);
      return {
        changes,
        truncated: auditTruncated,
        ...(entries.length > limit
          ? { nextCursor: `${auditEpoch}:${changes.at(-1).id.slice(7)}` }
          : {}),
      };
    },
    async releaseTab(ctx) {
      const id = nativeId(ctx.target.tabId),
        lease = ctx.lease;
      lease.handedOff.add(id);
      for (const waiter of waiters.values())
        if (waiter.leaseId === lease.id && waiter.tabId === id)
          cancelWaiter(waiter);
      for (const [actionId, controller] of lease.controllers)
        if (actionId !== ctx.actionId && controller.tabId === ctx.target.tabId)
          stopLeaseAction(
            controller,
            new BrowserActionError(
              "UNKNOWN_RESULT",
              "The tab is being handed back to the user.",
              { dispatched: true, effect: "unknown" },
            ),
          );
      await Promise.resolve();
      if (
        [...lease.pending.values()].some(
          (info) => info.nativeNetworkTabId === id,
        )
      )
        await releaseControl(lease, id);
      await Promise.allSettled(
        [...lease.pending]
          .filter(
            ([, info]) =>
              info.tabId === ctx.target.tabId && info.actionId !== ctx.actionId,
          )
          .map(([task]) => task),
      );
      for (const [token, stage] of lease.clipboardStages ?? [])
        if (nativeId(stage.tabId) === id)
          await router.clipboardPage(ctx, { command: "drop", token }, true);
      await releaseTabReferences(lease, id);
      if (lease.attached.has(id) || lease.intents.has(id)) ctx.dispatched();
      await releaseControl(lease, id);
      if (visual)
        await visual.releaseTab({
          ...router.visualContext(ctx),
          signal: undefined,
          deadline: Date.now() + 250,
          result: true,
        });
      if (owners.get(id) === lease.id) owners.delete(id);
      lease.tabs.delete(id);
      return { released: true, target: target(ctx.target.tabId, ctx.lease) };
    },
    visualContext(ctx) {
      const remaining = remainingBudget(ctx);
      const result = {
        leaseId: ctx.lease.id,
        runId: ctx.runId,
        operationId: ctx.operationId,
        target: { ...ctx.target, pageVersion: version(ctx.target.tabId) },
        signal: ctx.signal,
        deadline: Date.now() + remaining,
        // The router now owns native activation. Late optional visual work
        // must not switch the user back to a previous target.
        followSessionTab: false,
        createdByRun: ctx.lease.createdTabs?.has(nativeId(ctx.target.tabId)) === true,
        background: ctx.background === true,
      };
      (ctx.lease.visualContexts ??= new Map()).set(nativeId(ctx.target.tabId), {
        ...result,
        signal: undefined,
      });
      return result;
    },
    async prepareVisual(ctx) {
      try {
        const visualContext = router.visualContext(ctx);
        await visual?.beforeAction(visualContext);
        ctx.visualPreparedTarget = { ...visualContext.target };
      } catch {
        ctx.signal?.throwIfAborted();
        emit({
          type: "event",
          event: "visual_degraded",
          leaseId: ctx.lease.id,
          runId: ctx.runId,
          operationId: ctx.operationId,
          target: ctx.target,
          reason: "VISUAL_UNAVAILABLE",
        });
      }
    },
    async trackVisualTab(ctx) {
      try {
        await visual?.trackTab(router.visualContext(ctx));
      } catch {
        ctx.signal?.throwIfAborted();
        emit({
          type: "event",
          event: "visual_degraded",
          leaseId: ctx.lease.id,
          runId: ctx.runId,
          operationId: ctx.operationId,
          target: ctx.target,
          reason: "VISUAL_UNAVAILABLE",
        });
      }
    },
    recordInteraction(ctx, stage) {
      const timeline = ctx.interaction?.timeline;
      if (!timeline) return;
      if (timeline.length === 64) timeline.shift();
      timeline.push({ stage, elapsedMs: Math.max(0, Math.floor(performance.now() - ctx.started)) });
    },
    feedback(ctx, phase) {
      if (["click-confirmed", "effect-confirmed", "typing", "hover", "drag"].includes(phase))
        router.recordInteraction(ctx, phase);
      if (!visual?.feedback) return;
      void visual.feedback(router.visualContext(ctx), { phase }).catch(() => {});
    },
    async prepareKeyboardPointer(ctx, args = {}, phase = "typing") {
      if (!visual) return;
      try {
        const current = await optionalKeyboardProbe(ctx, async probe => {
          let framePath = args.locator?.framePath ?? args.framePath ?? [], current;
          const explicit = args.ref || args.nodeId || args.locator || args.query;
          for (let depth = framePath.length; depth <= 8; depth++) {
            current = await router.page(probe, { ...args, command: "keyboardTarget", framePath,
              ...(args.locator ? { locator: { ...args.locator, framePath } } : {}) });
            if (explicit || !current?.frameSelector) break;
            framePath = [...framePath, current.frameSelector];
          }
          return current;
        });
        if (current?.point) {
          await router.preparePointer(ctx, current.point, phase);
          router.feedback(ctx, phase);
        }
        return current;
      } catch {
        ctx.signal?.throwIfAborted();
        // A missing visual point cannot change the keyboard action's target.
      }
    },
    async prepareAxKeyboardPointer(ctx, index) {
      if (!visual) return;
      try {
        const point = await optionalKeyboardProbe(ctx, async probe => {
          const ref = router.axReference(probe, index);
          const result = await router.send(probe, "DOM.getBoxModel", { backendNodeId: ref.backendNodeId });
          router.axReference(probe, index);
          const quad = result.model?.border;
          if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(Number.isFinite)) return;
          return { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
            y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 };
        });
        if (point) {
          await router.preparePointer(ctx, point, "typing");
          router.feedback(ctx, "typing");
        }
      } catch { ctx.signal?.throwIfAborted(); }
    },
    async preparePointer(ctx, point, phase = "moving") {
      if (
        ctx.lastVisualPoint?.x === point.x &&
        ctx.lastVisualPoint?.y === point.y
      )
        return;
      ctx.lastVisualPoint = point;
      router.recordInteraction(ctx, "visual-start");
      ctx.lease.visualSequence = (ctx.lease.visualSequence ?? 0) + 1;
      try {
        await visual?.beforePointer({
          ...router.visualContext(ctx),
          visualPrepared:
            ctx.visualPreparedTarget?.browserId === ctx.target.browserId &&
            ctx.visualPreparedTarget?.bootId === ctx.target.bootId &&
            ctx.visualPreparedTarget?.browserSessionId ===
              ctx.target.browserSessionId &&
            ctx.visualPreparedTarget?.generation === ctx.target.generation &&
            ctx.visualPreparedTarget?.tabId === ctx.target.tabId &&
            ctx.visualPreparedTarget?.controlEpoch === ctx.target.controlEpoch,
          point,
          moveSequence: ctx.lease.visualSequence,
          wait: false,
          phase,
        });
      } catch {
        ctx.signal?.throwIfAborted();
        emit({
          type: "event",
          event: "visual_degraded",
          leaseId: ctx.lease.id,
          runId: ctx.runId,
          operationId: ctx.operationId,
          target: ctx.target,
          reason: "VISUAL_UNAVAILABLE",
        });
      }
    },
    async markDeliverable(ctx) {
      requireValue(
        visual,
        "CAPABILITY_NOT_ALLOWED",
        "This browser build has no native result-marker controller.",
      );
      const result = await visual.markDeliverable(router.visualContext(ctx));
      requireValue(
        !result.degraded,
        "CAPABILITY_NOT_ALLOWED",
        "The native result marker was not applied to this actual page.",
      );
      return null;
    },
    async nameVisualSession(ctx, name) {
      if (visual)
        await visual.nameSession({
          leaseId: ctx.lease.id,
          runId: ctx.runId,
          operationId: ctx.operationId,
          target: ctx.target,
          signal: ctx.signal,
          deadline:
            Date.now() +
            remainingBudget(ctx),
          name,
        });
    },
    async startVisual(browserSessionId, markers) {
      await visual?.start({ browserSessionId, markers });
    },
    async resumeUserControl(ctx) {
      const id = nativeId(ctx.target.tabId),
        lease = ctx.lease;
      requireValue(
        lease.handedOff.has(id) && !lease.revoked,
        "INVALID_TARGET",
        "Only this run's explicitly handed-off target can be resumed.",
      );
      requireValue(
        ctx.target.controlEpoch === lease.epochs?.get(id),
        "STALE_REF",
        "The resume request does not identify the original control epoch.",
      );
      requireValue(
        !owners.has(id) || owners.get(id) === lease.id,
        "TAB_ALREADY_CLAIMED",
        "Another run now controls the handed-off target.",
      );
      const tab = await requireIncognitoAccess(ctx.chrome, await ctx.chrome.tabs.get(id));
      requireValue(
        /^https?:/.test(tab.url ?? ""),
        "CAPABILITY_NOT_ALLOWED",
        "The actual current page is not available for resumed browser control.",
      );
      const native = await ctx.chrome.debugger.getTargets();
      requireValue(
        !native.some((target) => target.tabId === id && target.attached),
        "CDP_DISCONNECTED",
        "A native debugger already controls the handed-off target.",
      );
      const frames = await ctx.chrome.webNavigation.getAllFrames({ tabId: id });
      const main = frames?.find((frame) => frame.frameId === 0);
      requireValue(
        main && typeof main.documentId === "string" && main.url === tab.url,
        "STALE_REF",
        "The native current document could not be observed consistently.",
      );
      active(lease);
      ctx.signal?.throwIfAborted();
      requireValue(
        lease.handedOff.has(id) &&
          (!owners.has(id) || owners.get(id) === lease.id),
        "TAB_ALREADY_CLAIMED",
        "The target ownership changed during native resume observation.",
      );
      (lease.epochs ??= new Map()).set(id, crypto.randomUUID());
      invalidateWebMcpPending(lease, id);
      lease.handedOff.delete(id);
      lease.externallyDetached.delete(id);
      claim(lease, id);
      dialogs.delete(String(id));
      for (const [key, value] of lease.choosers)
        if (value.tabId === id) lease.choosers.delete(key);
      for (const [key, value] of lease.axReferences ?? [])
        if (value.tabId === String(id)) lease.axReferences.delete(key);
      lease.axTextStates?.delete(String(id));
      return {
        resumed: true,
        target: target(String(id), lease),
        document: {
          url: tab.url,
          documentId: main.documentId,
          frameCount: frames.length,
        },
      };
    },
    async navigate(ctx, method, url, input) {
      assertControlUrl(url);
      const id = nativeId(ctx.target.tabId),
        before = version(id);
      const stage = input.waitUntil ?? "load";
      const old = await chrome.tabs.get(id);
      const needsNewDocument = stage === "networkidle" && method === "navigate" &&
        !/^https?:/i.test(old.url ?? "");
      const info = await router.armWaiter(ctx, {
        event: "navigation",
        waitUntil: needsNewDocument ? "commit" : stage,
        timeoutMs: Math.min(input.timeoutMs ?? ctx.budgetMs, requireBudget(ctx)),
        // A native navigation may commit at a different URL after a legitimate
        // redirect. Explicit URL waiters still retain their exact URL filter.
      });
      try {
        await assertControlTab(id);
        ctx.signal?.throwIfAborted();
        ctx.dispatched();
        if (method === "navigate")
          await chrome.tabs.update(id, {
            url,

          });
        else await chrome.tabs[method](id);
        await router.getWaiter(ctx, info.id);
        if (needsNewDocument) {
          const remaining = remainingBudget({...ctx,budgetMs:Math.min(input.timeoutMs ?? ctx.budgetMs,ctx.budgetMs)});
          requireValue(remaining > 0, "TIMEOUT", "Navigation exceeded its deadline.");
          await router.waitForLoadState(ctx, { state: "networkidle", timeoutMs: remaining });
        }
        return router.actionResult(ctx, id, before);
      } finally {
        await router.cancelWaiter(ctx, info.id);
      }
    },
    async waitForLoadState(ctx, input) {
      const state = input.state ?? "load";
      requireValue(["load", "domcontentloaded", "networkidle"].includes(state));
      const scoped = narrowerBudget(ctx,input.timeoutMs);
      if (state !== "networkidle") {
        await router.poll(scoped, async () => {
          const tab = await chrome.tabs.get(nativeId(ctx.target.tabId));
          if (tab.pendingUrl) return false;
          const ready = await router.page(scoped, { command: "readyState" });
          return state === "load"
            ? ready === "complete"
            : ready === "interactive" || ready === "complete";
        });
      } else {
        // Only the browser's actual main-frame networkIdle lifecycle event can establish this state.
        const waiter = await router.armWaiter(scoped, {
          event: "navigation",
          waitUntil: "networkidle",
          timeoutMs: scoped.budgetMs,
        });
        try {
          await router.getWaiter(scoped, waiter.id);
        } finally {
          await router.cancelWaiter(scoped, waiter.id);
        }
      }
      return null;
    },
    async armWaiter(ctx, input) {
      requireValue(
        ["navigation", "download", "filechooser"].includes(input.event),
      );
      if (input.event === "navigation")
        requireValue(
          ["commit", "domcontentloaded", "load", "networkidle"].includes(
            input.waitUntil ?? "load",
          ),
        );
      const requested = input.timeoutMs ?? Math.min(30000, ctx.budgetMs);
      requireValue(
        Number.isFinite(requested) && requested > 0 && requested <= 2147483647,
      );
      const remaining = requireBudget(ctx);
      const timeoutMs = ctx.method === "waiters.arm" ? requested : Math.min(requested,remaining);
      const deadlineAt = performance.now() + timeoutMs;
      const tabId = nativeId(ctx.target.tabId);
      for (const [id, previous] of waiters) {
        previous.timer?.wake();
        if (previous.settled && previous.deadlineAt <= performance.now()) waiters.delete(id);
      }
      requireValue(
        [...waiters.values()].filter(
          (v) => v.leaseId === ctx.lease.id && v.tabId === tabId && !v.settled,
        ).length < 32,
        "QUEUE_FULL",
        "This run target already has 32 active event waiters.",
        "event_waiter_limit",
      );
      requireValue(
        waiters.size < 1024,
        "QUEUE_FULL",
        "The browser event receipt budget is full.",
        "event_receipt_limit",
      );
      const pending = Promise.withResolvers();
      void pending.promise.catch(() => {});
      const waiter = {
        ...pending,
        id: `waiter_${crypto.randomUUID()}`,
        leaseId: ctx.lease.id,
        runId: ctx.runId,
        tabId,
        controlEpoch: ctx.target.controlEpoch,
        event: input.event,
        url: input.url,
        waitUntil: input.waitUntil ?? "load",
        expiresAt: clock() + timeoutMs,
        deadlineAt,
        settled: false,
        cancelled: false,
        ready: false,
        internal: ctx.method !== "waiters.arm",
      };
      waiters.set(waiter.id, waiter);
      waiter.timer = deadlineTimer(deadlineAt, () =>
        settleWaiter(waiter,undefined,timeoutError("The browser event was not observed before its deadline.")));
      try {
        // webNavigation owns commit/DOMContentLoaded/load receipts. Attaching
        // the debugger to an old protected new-tab document before a native
        // tabs.update prevents otherwise permitted HTTP(S) navigation.
        if (input.event !== "navigation" || waiter.waitUntil === "networkidle")
          await router.send(ctx, "Page.enable", {});
        if (input.event === "filechooser") {
          await syncChooserIntercept(ctx.lease, tabId);
        }
        if (input.event === "download")
          await syncDownloadIntercept(ctx.lease, tabId);
        if (
          input.event === "navigation" &&
          waiter.waitUntil === "networkidle"
        ) {
          const frame = await router.send(ctx, "Page.getFrameTree", {});
          waiter.frameId = frame.frameTree.frame.id;
          await router.send(ctx, "Page.setLifecycleEventsEnabled", {
            enabled: true,
          });
        }
        requireBudget(ctx);
        waiter.timer.wake();
        if (waiter.error) throw waiter.error;
        waiter.ready = true;
        return {
          id: waiter.id,
          target: target(String(tabId), ctx.lease),
          expiresAt: waiter.expiresAt,
        };
      } catch (cause) {
        cancelWaiter(waiter);
        if (input.event === "filechooser")
          await syncChooserIntercept(ctx.lease, tabId);
        if (input.event === "download")
          await syncDownloadIntercept(ctx.lease, tabId);
        waiters.delete(waiter.id);
        throw cause;
      }
    },
    async getWaiter(ctx, id) {
      const waiter = waiters.get(id);
      requireValue(
        waiter &&
          waiter.leaseId === ctx.lease.id &&
          waiter.runId === ctx.runId &&
          String(waiter.tabId) === ctx.target.tabId &&
          waiter.controlEpoch === ctx.target.controlEpoch,
        "WAITER_GONE",
        "The event waiter does not belong to this run and target.",
      );
      requireBudget(ctx);
      if (ctx.method === "waiters.get") {
        const controller = ctx.lease.controllers.get(ctx.actionId);
        if (controller) controller.waiterReceipt = waiter;
      }
      waiter.timer?.wake();
      if (waiter.value) return waiter.value;
      if (waiter.error) throw waiter.error;
      const expired = Promise.withResolvers();
      void expired.promise.catch(() => {});
      const timer = deadlineTimer(ctx.started+ctx.budgetMs,() => expired.reject(timeoutError()));
      wakeups.add(timer.wake);
      try {
        const value = await nativeWithStop(ctx.signal,() => Promise.race([waiter.promise,expired.promise]));
        requireBudget(ctx);
        return value;
      } finally {
        timer.clear();
        wakeups.delete(timer.wake);
      }
    },
    async cancelWaiter(ctx, id) {
      const waiter = waiters.get(id);
      requireValue(
        waiter &&
          waiter.leaseId === ctx.lease.id &&
          waiter.runId === ctx.runId &&
          String(waiter.tabId) === ctx.target.tabId &&
          waiter.controlEpoch === ctx.target.controlEpoch,
        "WAITER_GONE",
        "The event waiter does not belong to this run and target.",
      );
      cancelWaiter(waiter);
      if (waiter.event === "filechooser")
        await syncChooserIntercept(ctx.lease, waiter.tabId);
      if (waiter.event === "download")
        await syncDownloadIntercept(ctx.lease, waiter.tabId);
      if (waiter.event === "download")
        await stopLocalDownloadClick(ctx.lease, waiter.tabId);
      if (waiter.internal) waiters.delete(id);
      return { cancelled: true };
    },
    downloads(ctx) {
      return [...downloadRecords.values()]
        .filter(
          (v) =>
            v.leaseId === ctx.lease.id &&
            v.target.tabId === ctx.target.tabId &&
            v.target.controlEpoch === ctx.target.controlEpoch,
        )
        .map((value) => {
          const { id, target: source, suggestedFilename, url, state,
            bytesReceived, totalBytes } = value;
          const mark = ownedDownloadMark(ctx, value);
          return {
            id, target: source, suggestedFilename,
            ...(Number.isSafeInteger(mark?.nativeId) ? { nativeRecordId: mark.nativeId } : {}),
            ...(url === undefined ? {} : { url }),
            state, bytesReceived,
            ...(totalBytes === undefined ? {} : { totalBytes }),
          };
        });
    },
    async downloadPath(ctx, id) {
      const value = downloadRecords.get(id);
      requireValue(
        value &&
          value.leaseId === ctx.lease.id &&
          value.target.tabId === ctx.target.tabId &&
          value.target.controlEpoch === ctx.target.controlEpoch,
        "FILE_UNAVAILABLE",
        "The original download is not owned by this run target.",
        "download_not_owned",
      );
      const mark = ownedDownloadMark(ctx, value);
      requireValue(
        mark,
        "CAPABILITY_NOT_ALLOWED",
        "The original download does not have a proven browser file identity.",
        "download_identity_unconfirmed",
      );
      let completed;
      await router.poll(ctx, async () => {
        requireValue(
          !mark.ambiguous,
          "FILE_UNAVAILABLE",
          "The browser reported an ambiguous download identity.",
          "download_identity_ambiguous",
        );
        requireValue(
          value.state !== "cancelled",
          "FILE_UNAVAILABLE",
          "The browser download was cancelled.",
          "download_cancelled",
        );
        if (value.state !== "complete" || !Number.isSafeInteger(mark.nativeId))
          return false;
        const items = await chrome.downloads.search({ id: mark.nativeId });
        requireValue(
          Array.isArray(items) &&
            items.length === 1 &&
            items[0].id === mark.nativeId,
          "FILE_UNAVAILABLE",
          "The original browser download record is unavailable.",
          "download_record_missing",
        );
        requireValue(ownedDownloadMark(ctx, value) === mark,
          "FILE_UNAVAILABLE", "The original browser download identity changed during observation.");
        const item = items[0];
        requireValue(
          item.state !== "interrupted",
          "FILE_UNAVAILABLE",
          "The browser download was interrupted.",
          "download_interrupted",
        );
        if (item.state !== "complete") return false;
        requireValue(
          typeof item.filename === "string" &&
            /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(
              item.filename,
            ) &&
            !/[\x00-\x1f\x7f]/.test(item.filename),
          "FILE_UNAVAILABLE",
          "The completed browser download has no valid local filename.",
          "download_path_invalid",
        );
        requireValue(
          item.fileSize === undefined ||
            (Number.isSafeInteger(item.fileSize) && item.fileSize >= -1),
          "PROTOCOL_MISMATCH",
          "The completed browser download has an invalid file size.",
        );
        // Only the exact completed, correlated native file inside the
        // Browser-owned Nexum folder may request scoped source authorization.
        // Other paths still use the ordinary caller path policy.
        const components = item.filename.split(/[\\/]/);
        const ownedDownloadMarker = mark.destinationConfirmed === true && components.at(-2) === "Nexum" &&
          downloadMarker(item.filename) === value.marker ? value.marker : undefined;
        completed = {
          path: item.filename,
          ...(ownedDownloadMarker ? { ownedDownloadMarker } : {}),
          ...(item.fileSize >= 0 ? { expectedSize: item.fileSize } : {}),
        };
        return true;
      });
      return completed;
    },
    async recoverOwnedControls(records) {
      requireValue(
        Array.isArray(records) && records.length <= 10000,
        "PROTOCOL_MISMATCH",
        "The saved native attachment journal is invalid.",
      );
      for (const saved of records) {
        record(saved);
        const id = nativeId(String(saved.tabId));
        text(saved.leaseId, 256);
        text(saved.runId, 256);
        let lease = leases.get(saved.leaseId);
        if (!lease) {
          lease = {
            id: saved.leaseId,
            runId: saved.runId,
            originalGeneration: saved.generation,
            metadata: fields(saved, [
              "leaseId",
              "runId",
              "operationId",
              "connectionId",
              "generation",
              "target",
            ]),
            tabs: new Set(),
            handedOff: new Set(),
            attached: new Set(),
            detaching: new Set(),
            intents: new Set(),
            attaching: new Map(),
            pending: new Map(),
            controllers: new Map(),
            fileChoosers: new Set(),
            choosers: new Map(),
            buttons: new Map(),
            keys: new Map(),
            viewports: new Set(),
            externallyDetached: new Set(),
            unconfirmedControls: false,
            ended: true,
            revoked: false,
            closed: false,
            closing: null,
          };
          leases.set(lease.id, lease);
        }
        requireValue(
          lease.runId === saved.runId,
          "PROTOCOL_MISMATCH",
          "A saved lease identity was rebound.",
        );
        lease.tabs.add(id);
        requireValue(
          saved.attachmentIntent === undefined ||
            typeof saved.attachmentIntent === "boolean",
          "PROTOCOL_MISMATCH",
          "The saved attachment intent is invalid.",
        );
        if (saved.attachmentIntent !== false) lease.intents.add(id);
        owners.set(id, lease.id);
        requireValue(
          saved.temporary === undefined || typeof saved.temporary === "boolean",
          "PROTOCOL_MISMATCH",
          "The saved temporary-tab ownership is invalid.",
        );
        if (saved.temporary) (lease.temporaryTabs ??= new Set()).add(id);
        const clipboardStages = saved.clipboardStages ?? [];
        requireValue(
          Array.isArray(clipboardStages) && clipboardStages.length <= 32,
          "PROTOCOL_MISMATCH",
          "The saved clipboard stages are invalid.",
        );
        for (const stage of clipboardStages) {
          record(stage, ["token", "pageVersion", "kind"]);
          text(stage.token, 512);
          requireValue(
            Number.isSafeInteger(stage.pageVersion) && stage.pageVersion > 0,
            "PROTOCOL_MISMATCH",
            "The saved clipboard document is invalid.",
          );
          requireValue(
            stage.kind === undefined ||
              ["clipboard", "page-data"].includes(stage.kind),
            "PROTOCOL_MISMATCH",
            "The saved native staging kind is invalid.",
          );
          (lease.clipboardStages ??= new Map()).set(stage.token, {
            tabId: String(id),
            pageVersion: stage.pageVersion,
            recovered: true,
            kind: stage.kind ?? "clipboard",
          });
        }
        const streams = saved.streams ?? [];
        requireValue(
          Array.isArray(streams) &&
            streams.length <= 64 &&
            (!streams.length || saved.attachmentIntent !== false),
          "PROTOCOL_MISMATCH",
          "The saved native stream handles are invalid.",
        );
        for (const handle of streams) text(handle, 1024);
        if (streams.length)
          (lease.nativeStreams ??= new Map()).set(id, new Set(streams));
        for (const [field, maximum, allowed] of [
          [
            "keys",
            128,
            [
              "key",
              "code",
              "windowsVirtualKeyCode",
              "nativeVirtualKeyCode",
              "location",
            ],
          ],
          ["buttons", 20, ["x", "y", "button"]],
        ]) {
          const entries = saved[field] ?? [];
          requireValue(
            Array.isArray(entries) && entries.length <= maximum,
            "PROTOCOL_MISMATCH",
            "The saved input-control ledger is invalid.",
          );
          const restored = new Map();
          for (const entry of entries) {
            record(entry, ["source", "params"]);
            record(entry.source, ["tabId", "sessionId"]);
            record(entry.params, allowed);
            requireValue(
              entry.source.tabId === id &&
                (entry.source.sessionId === undefined ||
                  (typeof entry.source.sessionId === "string" &&
                    entry.source.sessionId.length <= 512)),
              "PROTOCOL_MISMATCH",
              "A saved input control changed its native target.",
            );
            if (field === "keys") {
              requireValue(
                (typeof entry.params.key === "string" &&
                  entry.params.key.length <= 128) ||
                  (typeof entry.params.code === "string" &&
                    entry.params.code.length <= 128) ||
                  Number.isInteger(entry.params.windowsVirtualKeyCode),
                "PROTOCOL_MISMATCH",
                "A saved key is not identifiable.",
              );
              restored.set(keyToken(entry.params, entry.source), {
                source: { ...entry.source },
                params: { ...entry.params },
              });
            } else {
              requireValue(
                ["left", "right", "middle", "back", "forward"].includes(
                  entry.params.button,
                ) &&
                  Number.isFinite(entry.params.x) &&
                  Number.isFinite(entry.params.y),
                "PROTOCOL_MISMATCH",
                "A saved mouse button is invalid.",
              );
              restored.set(
                `${entry.source.sessionId ?? ""}\0${entry.params.button}`,
                { source: { ...entry.source }, params: { ...entry.params } },
              );
            }
          }
          lease[field].set(id, restored);
        }
        requireValue(
          saved.viewport === undefined || typeof saved.viewport === "boolean",
          "PROTOCOL_MISMATCH",
          "The saved viewport control is invalid.",
        );
        if (saved.viewport) lease.viewports.add(id);
        requireValue(saved.focusEmulation === undefined || typeof saved.focusEmulation === "boolean",
          "PROTOCOL_MISMATCH", "The saved background focus override is invalid.");
        if (saved.focusEmulation) (lease.focusEmulations ??= new Set()).add(id);
        requireValue(saved.screenRecording === undefined || typeof saved.screenRecording === "boolean",
          "PROTOCOL_MISMATCH", "The saved screen recording intent is invalid.");
        if (saved.screenRecording) (lease.screenRecordingTabs ??= new Set()).add(id);
        if (saved.diagnostics !== undefined) {
          record(saved.diagnostics, ["runtimeEnabled", "traceActive"]);
          requireValue(typeof saved.diagnostics.runtimeEnabled === "boolean" && typeof saved.diagnostics.traceActive === "boolean",
            "PROTOCOL_MISMATCH", "The saved diagnostics intent is invalid.");
          (lease.diagnosticIntents ??= new Map()).set(id, { ...saved.diagnostics });
        }
        lease.recoveredDiagnosticControls = true;
        requireValue(
          saved.externallyDetached === undefined ||
            typeof saved.externallyDetached === "boolean",
          "PROTOCOL_MISMATCH",
          "The saved native-detach fact is invalid.",
        );
        if (saved.externallyDetached) lease.externallyDetached.add(id);
      }
      const result = [];
      for (const lease of [...leases.values()])
        result.push({
          lease: lease.metadata,
          receipt: await router.endLease(lease.id),
        });
      return result;
    },
    async dispose() {
      if (disposing) return disposing;
      stopped = true;
      disposing = (async () => {
        const results = await Promise.allSettled(
          [...leases.keys()].map((id) => router.endLease(id)),
        );
        const rejected = results.find((v) => v.status === "rejected");
        if (rejected) {
          disposing = undefined;
          throw rejected.reason;
        }
        for (const remove of listeners.splice(0)) remove();
        await visual?.dispose();
      })();
      return disposing;
    },
  };
  router.network = createNetworkController({ chrome, persist, syncFetch: syncDownloadIntercept, clock });
  router.diagnostics = createDiagnosticsController({ persist });
  router.storage = createStorageController();
  router.visualDebugging = createVisualDebuggingController({ chrome, persist });
  router.performance = createPerformanceController({
    async send(ctx, method, params, control = {}) {
      if (!control.cleanup) return router.send(ctx, method, params);
      requireValue(method === "Performance.disable", "CAPABILITY_NOT_ALLOWED",
        "Only the metrics subscription can use performance cleanup.");
      const tabId = nativeId(ctx.target.tabId);
      requireValue((ctx.lease.attached.has(tabId) || ctx.lease.intents.has(tabId)) && !ctx.lease.externallyDetached.has(tabId),
        "CDP_DISCONNECTED", "The original performance attachment is unavailable for cleanup.");
      return chrome.debugger.sendCommand({ tabId }, method, params);
    },
    async execute(ctx, func, args) {
      requireBudget(ctx);
      await router.attach(ctx);
      const pageVersion = version(ctx.target.tabId);
      const result = await nativeWithStop(ctx.signal, async () => {
        await assertControlTab(nativeId(ctx.target.tabId));
        requireBudget(ctx);
        return chrome.scripting.executeScript({
          target: { tabId: nativeId(ctx.target.tabId), frameIds: [0] }, world: "ISOLATED", func, args: [args],
        });
      });
      requireBudget(ctx);
      requireValue(version(ctx.target.tabId) === pageVersion && result?.length === 1 && result[0].frameId === 0 && !result[0].error,
        "STALE_REF", "The performance document changed during observation.");
      return result[0].result;
    },
  });
  return router;
}
