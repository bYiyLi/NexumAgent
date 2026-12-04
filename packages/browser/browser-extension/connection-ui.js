import { remoteAddress as validatedAddress, remoteAddresses as validatedAddresses, remoteEndpoints, browserToken } from "./connection-settings.js";

const messages = Object.freeze({
  AUTHENTICATION_FAILED: "远程凭据未登记、无效或已撤销，请检查目标 Agent 的登记状态。",
  CREDENTIAL_REVOKED: "连接凭据已被目标 Agent 撤销。请使用目标 Agent 提供的新插件或更换已授权凭据；不会自动重新生成。",
  INSTALLATION_ADDRESS_UNAVAILABLE: "当前 Agent 没有可用的局域网地址，请恢复网络后重新启动插件。",
  PROFILE_MISMATCH: "插件与 Agent 的环境不一致，请使用对应环境的插件。",
  PROFILE_CONFLICT: "连接身份存在冲突，请检查当前浏览器与目标 Agent。",
  PLUGIN_VERSION_MISMATCH: "插件版本与 Agent 不一致，请核对已安装的 Browser 候选。",
  PROTOCOL_MISMATCH: "插件与 Agent 的连接协议不一致。",
  HANDSHAKE_TIMEOUT: "候选地址连接超时，将按配置尝试其他地址或端口。请确认 Agent 在线，以及目标网络可以到达。",
  EXTENSION_OFFLINE: "尚未连接，请检查目标 Agent 和连接设置。",
  INITIALIZATION_FAILED: "连接初始化未完成，请检查插件状态。",
  CLEANUP_UNCONFIRMED: "旧连接或控制资源尚未确认释放，暂不能建立新连接。",
  CDP_DISCONNECTED: "旧连接的控制尚未确认释放，请检查后再切换。",
  REMOTE_CONFIGURATION_UNAVAILABLE: "目标 Agent 的远程连接配置当前不可用。",
  INVALID_ARGUMENT: "连接设置无效，请检查地址和凭据。",
  QUEUE_FULL: "连接状态记录已达到上限，请先处理未确认的旧连接。",
  FORBIDDEN: "此页面不能修改连接设置。",
  CONNECTION_SETTINGS_UNAVAILABLE: "暂时无法确认连接设置，请稍后重新查看当前状态。",
  CONFIGURATION_FAILED: "连接设置尚未完成，请检查插件状态后再试。",
  CONFIGURATION_SWITCHING: "正在结束旧连接并应用设置，请稍候。",
});

export function errorMessage(error) {
  return Object.hasOwn(messages, error?.code) ? messages[error.code] : "操作未完成，请检查连接设置后再试。";
}

export async function request(runtime, type, payload = {}) {
  let response;
  try {
    response = await runtime.sendMessage({ ...payload, type });
  } catch {
    throw Object.assign(new Error(messages.CONNECTION_SETTINGS_UNAVAILABLE), {
      code: "CONNECTION_SETTINGS_UNAVAILABLE",
    });
  }
  if (!response || response.ok !== true)
    throw Object.assign(new Error(errorMessage(response?.error)), {
      code: response?.error?.code ?? "CONNECTION_SETTINGS_UNAVAILABLE",
    });
  return response.value;
}

export function remoteAddress(value) {
  try { return validatedAddress(value); } catch { return undefined; }
}

export function remoteAddresses(value) {
  try { return validatedAddresses(value); } catch { return undefined; }
}

export function remoteRange(value, portCount) {
  try { return remoteEndpoints(value, portCount); } catch { return undefined; }
}

export function validToken(value) {
  try { browserToken(value); return true; } catch { return false; }
}

export function registrationText(value) {
  if (!value || !/^[0-9a-f]{32}$/.test(value.id) ||
      !/^[0-9a-f]{64}$/.test(value.verifier) ||
      typeof value.browserProfileId !== "string" ||
      value.browserProfileId.length === 0 || value.browserProfileId.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(value.browserProfileId))
    throw Object.assign(new Error("Invalid registration material."), { code: "PROTOCOL_MISMATCH" });
  return JSON.stringify({
    id: value.id,
    verifier: value.verifier,
    browserProfileId: value.browserProfileId,
  }, null, 2);
}

export function connectionView(value) {
  const settings = value?.settings, connection = value?.connection;
  const addresses = Array.isArray(settings?.remoteUrls) ? settings.remoteUrls
    : typeof settings?.remoteUrl === "string" ? (settings.remoteUrl ? [settings.remoteUrl] : []) : undefined;
  const pinned = settings?.pinnedAgent;
  const validAgent = agent => typeof agent?.id === "string" && agent.id.length > 0 &&
    agent.id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(agent.id) &&
    ["production", "development"].includes(agent.profile);
  if (!["local", "remote"].includes(settings?.mode) ||
      (settings.remoteUrls !== undefined && !Array.isArray(settings.remoteUrls)) ||
      !addresses || addresses.length > 16 || !addresses.every(address => typeof address === "string") ||
      (addresses.length > 0 && !remoteAddresses(addresses)) || typeof settings.hasToken !== "boolean" ||
      (pinned !== undefined && pinned !== null && !validAgent(pinned)) ||
      (settings.automaticCredential !== undefined && typeof settings.automaticCredential !== "boolean") ||
      (settings.addressOverride !== undefined && typeof settings.addressOverride !== "boolean") ||
      (settings.portCount !== undefined && (!Number.isInteger(settings.portCount) || settings.portCount < 1 || settings.portCount > 10)) ||
      typeof connection?.phase !== "string" || typeof connection.connected !== "boolean")
    throw Object.assign(new Error("Invalid connection state."), { code: "PROTOCOL_MISMATCH" });
  if (connection.connected === true && !validAgent(connection.agent))
    throw Object.assign(new Error("The connected Agent identity is unavailable."), { code: "PROTOCOL_MISMATCH" });
  const mode = settings.mode === "remote" ? "Remote Agent" : "Local Agent";
  let state = "offline", label = "未连接";
  if (connection.connected === true) { state = "connected"; label = "已连接"; }
  else if (connection.lastFailure === "CREDENTIAL_REVOKED") { state = "error"; label = "凭据已撤销"; }
  else if (connection.phase === "connecting") { state = "connecting"; label = "正在连接"; }
  else if (connection.phase === "switching") { state = "connecting"; label = "正在切换连接"; }
  else if (connection.phase === "blocked") { state = "error"; label = "切换未完成"; }
  else if (settings.mode === "remote" && (!addresses.length || (!settings.hasToken && !settings.automaticCredential))) {
    label = "尚未配置";
  }
  let agent = "等待连接", profile = "";
  if (connection.connected === true) {
    const id = connection.agent?.id;
    agent = id.length > 22 ? id.slice(0, 12) + "…" + id.slice(-6) : id;
    const actualProfile = connection.agent?.profile;
    profile = actualProfile === "production" ? "Production" : actualProfile === "development" ? "Development" : "";
  }
  return {
    mode, state, label, agent, profile,
    agentId: connection.connected === true && typeof connection.agent?.id === "string" ? connection.agent.id : "",
    environment: connection.connected === true && typeof connection.externalEnvironmentId === "string"
      ? connection.externalEnvironmentId.slice(0, 256) : "",
    detail: connection.phase === "connecting" && publicEndpoint(connection.candidate) &&
      Number.isInteger(connection.candidateIndex) && Number.isInteger(connection.candidateCount) &&
      connection.candidateIndex >= 1 && connection.candidateIndex <= connection.candidateCount
      ? `正在尝试 ${new URL(connection.candidate).host}（${connection.candidateIndex}/${connection.candidateCount}）${Number.isInteger(connection.parallelCount) && connection.parallelCount > 1 && connection.parallelCount <= 4 ? `，${connection.parallelCount} 个 IP 并发探测` : ""}`
      : connection.lastFailure ? errorMessage({ code: connection.lastFailure }) : "",
    endpoint: connection.connected === true ? publicEndpoint(connection.endpoint) : "",
  };
}

function publicEndpoint(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u0020\u007f?#]/.test(value) || /^\w+:\/\/[^/]*@/.test(value)) return "";
  try {
    const address = new URL(value);
    return ["ws:", "wss:"].includes(address.protocol) && !address.username && !address.password ? address.href : "";
  } catch { return ""; }
}

export function renderConnection(document, value) {
  const view = connectionView(value);
  const status = document.getElementById("connection-status");
  if (status.textContent !== view.label) status.textContent = view.label;
  status.dataset.state = view.state;
  document.getElementById("connection-mode").textContent = view.mode;
  const agent = document.getElementById("connection-agent");
  agent.textContent = view.agent;
  agent.title = view.agentId;
  document.getElementById("connection-profile").textContent = view.profile;
  document.getElementById("connection-detail").textContent = view.detail;
  const endpoint = document.getElementById("connection-endpoint");
  if (endpoint) {
    endpoint.textContent = view.endpoint;
    document.getElementById("endpoint-row").hidden = !view.endpoint;
  }
  const full = document.getElementById("connection-agent-full");
  if (full) {
    full.textContent = view.agentId;
    document.getElementById("full-agent-row").hidden = !view.agentId;
  }
  const environment = document.getElementById("connection-environment");
  if (environment) {
    environment.textContent = view.environment;
    document.getElementById("environment-row").hidden = !view.environment;
  }
}

export function renderUnavailable(document) {
  const status = document.getElementById("connection-status");
  status.textContent = "连接状态未确认";
  status.dataset.state = "error";
  const agent = document.getElementById("connection-agent");
  agent.textContent = "等待确认";
  agent.title = "";
  document.getElementById("connection-profile").textContent = "";
  document.getElementById("connection-detail").textContent = "";
  const endpoint = document.getElementById("connection-endpoint");
  if (endpoint) { endpoint.textContent = ""; document.getElementById("endpoint-row").hidden = true; }
  const full = document.getElementById("connection-agent-full");
  if (full) { full.textContent = ""; document.getElementById("full-agent-row").hidden = true; }
  const row = document.getElementById("environment-row");
  if (row) row.hidden = true;
}
