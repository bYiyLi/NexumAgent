import { BrowserActionError, requireValue } from "./errors.js";
import { agentBinding, browserToken, remoteAddresses, remoteEndpoints } from "./connection-settings.js";

export const bootstrapFile = "nexum-agent-bootstrap.json";
const invalid = () => new BrowserActionError("CONFIGURATION_FAILED", "The Agent installation bootstrap is unavailable or invalid.");
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));

function installationDefaults(bundle) {
  const first = new URL(bundle.endpoints[0]);
  if (first.protocol !== "ws:") return bundle.endpoints;
  const local = new URL(first); local.hostname = "127.0.0.1";
  return [...new Set([first.href, local.href, ...bundle.endpoints])].slice(0, 16);
}

/** Private installation input; neither its token nor parse errors reach UI/logs. */
export async function readAgentBootstrap({ chrome, profile, fetch: fetchFile = globalThis.fetch,
  crypto: cryptoApi = globalThis.crypto }) {
  let response;
  try { response = await fetchFile(chrome.runtime.getURL(bootstrapFile), { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(3000) }); }
  catch { throw invalid(); }
  if (!response.ok) throw invalid();
  try {
    const raw = await response.text();
    if (new TextEncoder().encode(raw).byteLength > 65536) throw invalid();
    const input = JSON.parse(raw);
    if (exact(input, ["version", "kind"]) && input.version === 1 && input.kind === "unconfigured") return undefined;
    if (input?.kind === "agent-installation-unavailable") {
      if (!exact(input, ["version", "kind", "agent", "revision", "code"]) || input.version !== 1 ||
        !Number.isSafeInteger(input.revision) || input.revision < 0 || input.code !== "INSTALLATION_ADDRESS_UNAVAILABLE") throw invalid();
      const agent = agentBinding(input.agent);
      requireValue(agent.profile === profile, "PROFILE_MISMATCH", "The Agent installation belongs to another profile.");
      return { version: 1, kind: input.kind, agent, revision: input.revision, code: input.code };
    }
    if (!exact(input, ["version", "kind", "agent", "credential", "endpoints", "portCount", "revision", "revoked"]) ||
      input.version !== 1 || input.kind !== "agent-installation" || !Number.isSafeInteger(input.revision) || input.revision < 0 ||
      (input.revoked !== undefined && typeof input.revoked !== "boolean") ||
      !Number.isInteger(input.portCount) || input.portCount < 1 || input.portCount > 10) throw invalid();
    const agent = agentBinding(input.agent);
    requireValue(agent.profile === profile, "PROFILE_MISMATCH", "The Agent installation belongs to another profile.");
    const revoked = input.revoked === true;
    if (!exact(input.credential, revoked ? ["id"] : ["id", "token"]) || !/^[a-f0-9]{32}$/.test(input.credential.id)) throw invalid();
    const credential = { id: input.credential.id };
    if (!revoked) {
      const parsed = browserToken(input.credential.token);
      if (parsed.id !== credential.id) throw invalid();
      credential.token = parsed.token;
    }
    if (!Array.isArray(input.endpoints) || !input.endpoints.every(value => typeof value === "string" &&
      /^wss?:\/\//.test(value) && new URL(value).pathname === "/nexum-browser/remote/v1")) throw invalid();
    const endpoints = remoteAddresses(input.endpoints);
    remoteEndpoints(endpoints, input.portCount);
    const bundle = { version: 1, kind: "agent-installation", agent, credential, endpoints, portCount: input.portCount, revision: input.revision, revoked };
    const bytes = new Uint8Array(await cryptoApi.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(bundle))));
    return { ...bundle, fingerprint: [...bytes].map(value => value.toString(16).padStart(2, "0")).join("") };
  } catch (cause) {
    if (cause?.code === "PROFILE_MISMATCH") throw cause;
    throw invalid();
  }
}

/** Same immutable bundle does not overwrite deliberate address edits on restart. */
export function bootstrapConnectionSettings(bundle, current, cryptoApi = globalThis.crypto) {
  if (!bundle) return current;
  requireValue(bundle.kind !== "agent-installation-unavailable", "INSTALLATION_ADDRESS_UNAVAILABLE", "The Agent installation has no available LAN address.");
  const sameAgent = current.pinnedAgent?.id === bundle.agent.id && current.pinnedAgent?.profile === bundle.agent.profile;
  const previous = sameAgent ? current.bootstrap : undefined;
  const defaults = installationDefaults(bundle);
  if (previous) {
    requireValue(bundle.revision >= previous.revision && (bundle.revision !== previous.revision || bundle.fingerprint === previous.fingerprint),
      "PROFILE_CONFLICT", "The Agent installation bootstrap revision conflicts with saved state.");
    if (bundle.fingerprint === previous.fingerprint && JSON.stringify(previous.defaultEndpoints) === JSON.stringify(defaults)) return current;
  }
  const edited = previous && (current.addressOverride === true || JSON.stringify(current.remoteUrls) !== JSON.stringify(previous.defaultEndpoints) || current.portCount !== previous.portCount);
  const next = { ...current, mode: "remote", revision: cryptoApi.randomUUID(), pinnedAgent: bundle.agent,
    remoteUrls: edited ? current.remoteUrls : defaults, portCount: edited ? current.portCount : bundle.portCount,
    addressOverride: !!edited,
    bootstrap: { revision: bundle.revision, fingerprint: bundle.fingerprint, defaultEndpoints: defaults,
      portCount: bundle.portCount, credentialId: bundle.credential.id, revoked: bundle.revoked } };
  next.remoteUrl = next.remoteUrls[0];
  if (bundle.revoked) delete next.token;
  else next.token = bundle.credential.token;
  if (!sameAgent ||
      !remoteEndpoints(next.remoteUrls, next.portCount).includes(next.lastEndpoint)) delete next.lastEndpoint;
  return next;
}
