import { BrowserActionError, requireValue } from "./errors.js";

export const remotePath = "/nexum-browser/remote/v1";
export const connectionSettingsKey = "nexumConnectionSettings";
export const connectionScopeKey = "nexumConnectionScope";
export const staticPointerKey = "nexumStaticPointerPositions";
const tokenPattern = /^nxbt1\.([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;
const fail = (condition, message) => requireValue(condition, "INVALID_ARGUMENT", message);

export function remoteAddress(value) {
  fail(typeof value === "string" && value.length <= 2048 && !/[\u0000-\u001f\u007f]/.test(value), "Enter a valid Agent Browser address.");
  let source = value.trim();
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(source)) {
    fail(/^(?:\d{1,3}\.){3}\d{1,3}:\d+(?:\/|$)/.test(source) || /^\[[\da-f:.]+\]:\d+(?:\/|$)/i.test(source),
      "Use an IP and starting port, or a full WS or WSS address.");
    source = `ws://${source}`;
  }
  fail(!/[\u0000-\u0020\u007f?#\\]/.test(source) && !/^wss?:\/\/[^/]*@/i.test(source),
    "Use a WS or WSS address without credentials, query or fragment.");
  const rawPath = source.match(/^[a-z][a-z\d+.-]*:\/\/[^/]*(\/.*)?$/i)?.[1] ?? "";
  fail(["", "/", remotePath].includes(rawPath), "Use the fixed Agent Browser remote path.");
  let parsed;
  try { parsed = new URL(source); } catch { throw new BrowserActionError("INVALID_ARGUMENT", "Enter a valid Agent Browser address."); }
  fail(["ws:", "wss:"].includes(parsed.protocol) && parsed.hostname.length > 0 && !parsed.username && !parsed.password &&
    !parsed.search && !parsed.hash && ["/", remotePath].includes(parsed.pathname),
  "Use the Agent Browser address with the fixed remote path and no credentials, query or fragment.");
  parsed.pathname = remotePath;
  return parsed.href;
}

export function remoteEndpoints(value, portCount = 10) {
  fail(Number.isInteger(portCount) && portCount >= 1 && portCount <= 10, "Select between one and ten Browser ports.");
  const groups = remoteAddresses(value).map(address => {
    const base = new URL(address);
    const port = Number(base.port || (base.protocol === "wss:" ? 443 : 80));
    fail(port >= 1 && port + portCount - 1 <= 65535, "The Browser port range exceeds the valid port limit.");
    return Array.from({ length: portCount }, (_, index) => {
      const endpoint = new URL(base); endpoint.port = String(port + index); return endpoint.href;
    });
  });
  // Try each address at the same offset before advancing the port. One
  // unreachable interface must not consume every port before another IP runs.
  return [...new Set(Array.from({ length: portCount }, (_, index) => groups.map(group => group[index])).flat())];
}

export function remoteAddresses(value) {
  const values = typeof value === "string" ? value.split(/\r?\n/).map(item => item.trim()).filter(Boolean) : value;
  fail(Array.isArray(values) && values.length > 0 && values.length <= 16, "Enter between one and sixteen Agent Browser addresses.");
  return [...new Set(values.map(remoteAddress))];
}

export function agentBinding(value) {
  fail(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => ["id", "profile"].includes(key)) &&
    typeof value.id === "string" && value.id.length > 0 && value.id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value.id) &&
    ["development", "production"].includes(value.profile), "The Agent installation binding is invalid.");
  return { id: value.id, profile: value.profile };
}

export function browserToken(value) {
  fail(typeof value === "string" && tokenPattern.test(value), "Enter a dedicated Browser Access Token.");
  return { token: value, id: tokenPattern.exec(value)[1] };
}

export async function tokenRegistration(token, browserProfileId, cryptoApi = globalThis.crypto) {
  const { id } = browserToken(token);
  const bytes = new Uint8Array(await cryptoApi.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return { id, verifier: [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join(""), browserProfileId };
}

export function generateBrowserToken(cryptoApi = globalThis.crypto) {
  const id = [...cryptoApi.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const secret = btoa(String.fromCharCode(...cryptoApi.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `nxbt1.${id}.${secret}`;
}

export function storedConnectionSettings(value) {
  if (value === undefined) return { mode: "local", revision: "local-default" };
  fail(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => ["mode", "revision", "remoteUrl", "remoteUrls", "portCount", "token", "pinnedAgent", "bootstrap", "lastEndpoint", "addressOverride"].includes(key)) &&
    ["local", "remote"].includes(value.mode) && typeof value.revision === "string" && value.revision.length > 0 && value.revision.length <= 128,
  "The saved connection settings are invalid.");
  const result = { mode: value.mode, revision: value.revision, portCount: value.portCount ?? 10 };
  if (value.remoteUrls !== undefined || value.remoteUrl !== undefined) {
    result.remoteUrls = remoteAddresses(value.remoteUrls ?? value.remoteUrl);
    result.remoteUrl = result.remoteUrls[0];
  }
  if (result.remoteUrl !== undefined) remoteEndpoints(result.remoteUrls, result.portCount);
  else fail(Number.isInteger(result.portCount) && result.portCount >= 1 && result.portCount <= 10, "The saved Browser port range is invalid.");
  if (value.token !== undefined) result.token = browserToken(value.token).token;
  if (value.pinnedAgent !== undefined) result.pinnedAgent = agentBinding(value.pinnedAgent);
  if (value.bootstrap !== undefined) {
    const bundle = value.bootstrap;
    fail(bundle && typeof bundle === "object" && !Array.isArray(bundle) &&
      Object.keys(bundle).every(key => ["revision", "fingerprint", "defaultEndpoints", "portCount", "credentialId", "revoked"].includes(key)) &&
      Number.isSafeInteger(bundle.revision) && bundle.revision >= 0 && /^[a-f0-9]{64}$/.test(bundle.fingerprint) &&
      /^[a-f0-9]{32}$/.test(bundle.credentialId) && typeof bundle.revoked === "boolean" && result.pinnedAgent &&
      Number.isInteger(bundle.portCount) && bundle.portCount >= 1 && bundle.portCount <= 10,
    "The saved Agent installation state is invalid.");
    const defaults = remoteAddresses(bundle.defaultEndpoints);
    remoteEndpoints(defaults, bundle.portCount);
    fail(bundle.revoked ? result.token === undefined : result.token === undefined || browserToken(result.token).id === bundle.credentialId,
      "The saved Agent installation credential is invalid.");
    result.bootstrap = { ...bundle, defaultEndpoints: defaults };
    result.addressOverride = value.addressOverride ?? (JSON.stringify(result.remoteUrls) !== JSON.stringify(defaults) || result.portCount !== bundle.portCount);
  }
  fail(value.addressOverride === undefined || typeof value.addressOverride === "boolean", "The saved address override is invalid.");
  if (value.lastEndpoint !== undefined && result.remoteUrls) {
    const endpoint = remoteAddress(value.lastEndpoint);
    if (remoteEndpoints(result.remoteUrls, result.portCount).includes(endpoint)) result.lastEndpoint = endpoint;
  }
  return result;
}

export function publicConnectionSettings(value) {
  return { mode: value.mode, remoteUrl: value.remoteUrl ?? "", remoteUrls: value.remoteUrls ? [...value.remoteUrls] : (value.remoteUrl ? [value.remoteUrl] : []),
    portCount: value.portCount ?? 10, hasToken: typeof value.token === "string",
    pinnedAgent: value.pinnedAgent ? { ...value.pinnedAgent } : null, automaticCredential: !!value.bootstrap, addressOverride: value.addressOverride === true };
}

export function proposedConnectionSettings(input, current, cryptoApi = globalThis.crypto) {
  fail(input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).every(key => ["mode", "remoteUrl", "remoteUrls", "portCount", "token"].includes(key)) && ["local", "remote"].includes(input.mode),
  "The connection settings are invalid.");
  fail(input.portCount === undefined || (Number.isInteger(input.portCount) && input.portCount >= 1 && input.portCount <= 10),
    "Select between one and ten Browser ports.");
  fail(input.token === undefined || typeof input.token === "string", "Enter a dedicated Browser Access Token.");
  const next = { ...current, mode: input.mode };
  if (input.mode === "remote") {
    next.remoteUrls = remoteAddresses(input.remoteUrls ?? input.remoteUrl);
    next.remoteUrl = next.remoteUrls[0];
    next.portCount = input.portCount ?? current.portCount ?? 10;
    remoteEndpoints(next.remoteUrls, next.portCount);
    const explicitToken = typeof input.token === "string" && input.token.length > 0;
    fail(!current.bootstrap?.revoked, "The Agent installation credential was revoked.");
    fail(explicitToken || ((current.pinnedAgent || JSON.stringify(next.remoteUrls) === JSON.stringify(current.remoteUrls ?? (current.remoteUrl ? [current.remoteUrl] : []))) && typeof current.token === "string"),
      "Enter or generate a Browser Access Token for this address.");
    next.token = explicitToken ? browserToken(input.token).token : current.token;
    if (current.bootstrap && (JSON.stringify(next.remoteUrls) !== JSON.stringify(current.remoteUrls) || next.portCount !== current.portCount)) next.addressOverride = true;
    if (explicitToken && next.token !== current.token) {
      fail(!current.bootstrap, "Use the Agent installation to replace its managed Browser credential.");
      delete next.pinnedAgent;
    }
    if (next.lastEndpoint && !remoteEndpoints(next.remoteUrls, next.portCount).includes(next.lastEndpoint)) delete next.lastEndpoint;
  }
  const sameScope = next.mode === current.mode && (next.mode === "local" ||
    (JSON.stringify(next.remoteUrls) === JSON.stringify(current.remoteUrls ?? (current.remoteUrl ? [current.remoteUrl] : [])) && next.portCount === (current.portCount ?? 10) && next.token === current.token));
  next.revision = sameScope ? current.revision : cryptoApi.randomUUID();
  return next;
}

export function cleanStaticPointers(markers) {
  if (!Array.isArray(markers)) return [];
  return markers.slice(0, 256).flatMap(marker => Number.isSafeInteger(marker?.tabId) && marker.tabId >= 0 &&
    typeof marker.documentId === "string" && marker.documentId.length > 0 && marker.documentId.length <= 256 &&
    [marker.position?.x, marker.position?.y].every(Number.isFinite)
    ? [{ tabId: marker.tabId, documentId: marker.documentId, position: { x: marker.position.x, y: marker.position.y } }] : []);
}
