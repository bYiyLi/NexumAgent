import { errorMessage, registrationText, remoteAddresses, remoteRange, renderConnection, renderUnavailable, request, validToken } from "./connection-ui.js";

export async function mountOptions(document, runtime = globalThis.chrome?.runtime) {
  const byId = id => document.getElementById(id);
  const local = byId("mode-local"), remote = byId("mode-remote"), fields = byId("remote-fields");
  const address = byId("remote-url"), token = byId("remote-token"), feedback = byId("options-feedback");
  const ports = byId("remote-port-count");
  let settings = { mode: "local", remoteUrls: [], hasToken: false, portCount: 10, pinnedAgent: null, automaticCredential: false, addressOverride: false };
  let credentialRevoked = false;
  let ready = false, busy = false, disposed = false, refreshing = false, revision = 0;
  const setFeedback = (text, failure = false) => {
    feedback.textContent = text;
    feedback.dataset.state = failure ? "error" : "normal";
  };
  const clearRegistration = () => {
    byId("registration-material").value = "";
    byId("registration-panel").hidden = true;
  };
  const displayRegistration = value => {
    const text = registrationText(value);
    byId("registration-material").value = text;
    byId("registration-panel").hidden = false;
    return text;
  };
  const sameAddresses = addresses => Array.isArray(addresses) &&
    JSON.stringify(addresses) === JSON.stringify(settings.remoteUrls);
  const controls = () => {
    const credentialDraft = token.value.trim() !== "" || !sameAddresses(remoteAddresses(address.value)) || Number(ports.value) !== settings.portCount;
    fields.hidden = !remote.checked;
    fields.disabled = busy || !ready || !remote.checked;
    local.disabled = remote.disabled = busy || !ready;
    byId("save-settings").disabled = busy || !ready;
    token.disabled = busy || !ready || !remote.checked || settings.automaticCredential;
    byId("generate-credential").disabled = busy || !ready || !remote.checked || settings.automaticCredential;
    byId("copy-registration").disabled = busy || !ready || !remote.checked || !settings.hasToken || credentialDraft;
    byId("clear-credential").disabled = busy || !ready || !settings.hasToken || settings.automaticCredential;
    const defaults = byId("restore-agent-defaults");
    defaults.hidden = !settings.automaticCredential;
    defaults.disabled = busy || !ready || !remote.checked || !settings.automaticCredential || !settings.addressOverride;
    byId("saved-token-status").textContent = credentialRevoked
      ? "当前连接凭据已被撤销，保存地址不会恢复凭据。请按连接状态提示更换。"
      : settings.automaticCredential
      ? "此插件已绑定目标 Agent，连接凭据由插件自动管理，不会在此回填。保存地址后即可连接；更换凭据请使用 Agent 提供的新插件。"
      : settings.hasToken && settings.pinnedAgent
        ? "已保存绑定 Agent 的专用凭据，不会在此回填。修改地址时留空可保留，仍只连接同一 Agent。"
        : settings.hasToken
          ? "已保存专用凭据，不会在此回填。相同地址列表留空可保留；修改地址需输入新凭据或重新生成。"
          : "此浏览器尚未保存远程凭据，可在高级设置中配置。";
    updateRangeSummary();
  };
  const fieldError = (input, id, text) => {
    byId(id).textContent = text;
    input.setAttribute("aria-invalid", text ? "true" : "false");
  };
  const validateAddress = () => {
    const normalized = remoteAddresses(address.value);
    fieldError(address, "remote-url-error", normalized ? "" : "每行输入一个 IP:端口或 WS／WSS 地址，最多 16 个；不能包含用户信息、查询参数、片段或其他路径。");
    return normalized;
  };
  const validatePortCount = () => {
    const count = Number(ports.value);
    const valid = Number.isInteger(count) && count >= 1 && count <= 10;
    fieldError(ports, "remote-port-count-error", valid ? "" : "端口数量必须是 1–10 的整数。");
    return valid ? count : undefined;
  };
  const validateRange = (normalized, count) => {
    const endpoints = remoteRange(normalized, count);
    fieldError(ports, "remote-port-count-error", endpoints ? "" : "每个地址的端口范围末端均不能超过 65535。");
    return endpoints;
  };
  function updateRangeSummary() {
    const addresses = remoteAddresses(address.value);
    let text = "";
    if (addresses?.length) {
      const ranges = addresses.map(value => remoteRange(value, Number(ports.value)));
      if (ranges.every(endpoints => endpoints?.length)) text = "依填写顺序尝试：" + ranges.map(endpoints => {
        const first = new URL(endpoints[0]), last = new URL(endpoints.at(-1));
        const start = first.port || (first.protocol === "wss:" ? "443" : "80");
        const end = last.port || (last.protocol === "wss:" ? "443" : "80");
        return `${first.hostname} 端口 ${start === end ? start : `${start}–${end}`}`;
      }).join("；") + "。";
    }
    byId("remote-range-summary").textContent = text;
  }
  const validateToken = normalized => {
    if (settings.automaticCredential) {
      fieldError(token, "remote-token-error", "");
      return true;
    }
    const value = token.value.trim();
    const mayKeep = settings.automaticCredential || (settings.hasToken &&
      (settings.pinnedAgent !== null || sameAddresses(normalized)));
    const message = value && !validToken(value) ? "请粘贴有效的专用 Browser Access Token，不能使用 Agent Token。"
      : !value && !mayKeep ? "请为这个地址输入专用凭据，或生成新的连接凭据。" : "";
    fieldError(token, "remote-token-error", message);
    return !message;
  };
  const apply = (value, form = false) => {
    renderConnection(document, value);
    settings = {
      mode: value?.settings?.mode === "remote" ? "remote" : "local",
      remoteUrls: Array.isArray(value?.settings?.remoteUrls) ? value.settings.remoteUrls.slice()
        : value?.settings?.remoteUrl ? [value.settings.remoteUrl] : [],
      hasToken: value?.settings?.hasToken === true,
      portCount: value?.settings?.portCount ?? 10,
      pinnedAgent: value?.settings?.pinnedAgent ?? null,
      automaticCredential: value?.settings?.automaticCredential === true,
      addressOverride: value?.settings?.addressOverride === true,
    };
    credentialRevoked = value?.connection?.lastFailure === "CREDENTIAL_REVOKED";
    ready = true;
    if (form) {
      local.checked = settings.mode === "local";
      remote.checked = settings.mode === "remote";
      address.value = settings.remoteUrls.join("\n");
      ports.value = String(settings.portCount);
      token.value = "";
      fieldError(address, "remote-url-error", "");
      fieldError(token, "remote-token-error", "");
      fieldError(ports, "remote-port-count-error", "");
    }
    controls();
  };
  const refresh = async (form = false) => {
    if (disposed || busy || refreshing) return;
    const expected = revision;
    refreshing = true;
    try {
      const value = await request(runtime, "nexum.connection.get");
      if (!disposed && expected === revision) apply(value, form);
    } catch (cause) {
      if (!disposed && expected === revision) {
        renderUnavailable(document);
        setFeedback(errorMessage(cause), true);
      }
    } finally { refreshing = false; }
  };
  const mutate = async (type, payload, success) => {
    if (busy || !ready) return;
    busy = true;
    revision++;
    controls();
    setFeedback("正在保存设置并处理连接，请稍候…");
    try {
      const value = await request(runtime, type, payload);
      if (disposed) return;
      apply(value, true);
      clearRegistration();
      if (value?.registration) displayRegistration(value.registration);
      setFeedback(success(value));
    } catch (cause) {
      if (!disposed) setFeedback(errorMessage(cause), true);
    } finally {
      // A reply can be lost after persistence. Never retain the entered secret
      // or automatically replay the settings mutation in that case.
      token.value = "";
      busy = false;
      if (!disposed) controls();
    }
  };
  for (const radio of [local, remote]) radio.addEventListener("change", () => {
    if (local.checked) token.value = "";
    clearRegistration();
    controls();
    fieldError(address, "remote-url-error", "");
    fieldError(token, "remote-token-error", "");
    fieldError(ports, "remote-port-count-error", "");
  });
  for (const input of [address, token, ports]) input.addEventListener("input", () => {
    clearRegistration();
    controls();
  });
  address.addEventListener("blur", () => { if (remote.checked) validateAddress(); });
  ports.addEventListener("blur", () => {
    if (!remote.checked) return;
    const count = validatePortCount(), normalized = remoteAddresses(address.value);
    if (normalized && count !== undefined) validateRange(normalized, count);
  });
  token.addEventListener("blur", () => {
    if (remote.checked && token.value.trim()) validateToken(remoteAddresses(address.value));
  });
  byId("connection-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !ready) return;
    let payload = { mode: "local", portCount: settings.portCount };
    if (remote.checked) {
      const normalized = validateAddress();
      if (!normalized) { address.focus(); return; }
      const count = validatePortCount();
      if (count === undefined || !validateRange(normalized, count)) { ports.focus(); return; }
      if (!validateToken(normalized)) {
        byId("advanced-credentials").open = true;
        setFeedback(byId("remote-token-error").textContent, true);
        token.focus();
        return;
      }
      payload = { mode: "remote", remoteUrls: normalized, portCount: count };
      if (!settings.automaticCredential && token.value.trim()) payload.token = token.value.trim();
    }
    await mutate("nexum.connection.save", { settings: payload }, value =>
      value?.connection?.connected === true ? "配置已保存，当前已连接。"
        : value?.settings?.mode !== "remote" ? "配置已保存，正在发现本机 Agent。"
          : value?.connection?.lastFailure === "CREDENTIAL_REVOKED" ? "地址已保存。" + errorMessage({ code: "CREDENTIAL_REVOKED" })
            : value?.settings?.automaticCredential || value?.settings?.pinnedAgent ? "地址已保存，将按顺序连接绑定的 Agent。"
              : "远程配置已保存。手动凭据在目标 Agent 登记后才能连接。");
  });
  byId("generate-credential").addEventListener("click", async () => {
    if (busy || !ready || !remote.checked || settings.automaticCredential) return;
    const normalized = validateAddress();
    if (!normalized) { address.focus(); return; }
    const count = validatePortCount();
    if (count === undefined || !validateRange(normalized, count)) { ports.focus(); return; }
    await mutate("nexum.connection.generate", { remoteUrls: normalized, portCount: count }, () =>
      "连接凭据已生成并保存。请把注册信息登记到目标 Agent。");
  });
  byId("restore-agent-defaults").addEventListener("click", async () => {
    if (busy || !ready || !remote.checked || !settings.automaticCredential || !settings.addressOverride) return;
    await mutate("nexum.connection.defaults", {}, () => "已恢复 Agent 默认地址和端口数量，正在重新连接。");
  });
  byId("clear-credential").addEventListener("click", async () => {
    if (busy || !ready || !settings.hasToken || settings.automaticCredential) return;
    await mutate("nexum.connection.clear", {}, value => value?.settings?.mode === "remote"
      ? "保存的远程凭据已清除。Remote 模式不会连接本机 Agent。" : "保存的远程凭据已清除。");
  });
  byId("copy-registration").addEventListener("click", async () => {
    if (busy || !ready || !settings.hasToken) return;
    if (token.value.trim() || !sameAddresses(remoteAddresses(address.value)) || Number(ports.value) !== settings.portCount) {
      setFeedback("请先保存当前地址、端口数量和凭据，再复制注册信息。", true);
      return;
    }
    busy = true;
    controls();
    let text;
    try {
      const value = await request(runtime, "nexum.connection.registration");
      if (disposed) return;
      text = displayRegistration(value);
    } catch (cause) { if (!disposed) setFeedback(errorMessage(cause), true); }
    if (text !== undefined && !disposed) {
      try {
        const clipboard = document.defaultView?.navigator?.clipboard;
        if (!clipboard?.writeText) throw new Error("Clipboard unavailable.");
        await clipboard.writeText(text);
        if (!disposed) setFeedback("注册信息已复制。它不包含 Browser Access Token。");
      } catch {
        if (!disposed) {
          setFeedback("未能复制，请在下方选择并复制注册信息。", true);
          byId("registration-material").focus();
          byId("registration-material").select();
        }
      }
    }
    busy = false;
    if (!disposed) controls();
  });
  controls();
  await refresh(true);
  const window = document.defaultView;
  const timer = window?.setInterval(() => refresh(false), 1500);
  const dispose = () => { disposed = true; token.value = ""; if (timer !== undefined) window.clearInterval(timer); };
  window?.addEventListener("pagehide", dispose, { once: true });
  return { refresh, dispose };
}

if (globalThis.document) void mountOptions(globalThis.document);
