/** Serialized into one managed Run. No clipboard value leaves this function. */
export async function probeClipboardDocumentFocus(tab, base) {
  const result = { enableAttempted: false, enableAcknowledged: false, disableAttempted: false, disableAcknowledged: false };
  const code = error => typeof error?.code === "string" ? error.code : "native_error";
  const snapshot = async () => {
    const response = await tab.cdp.send("Runtime.evaluate", {
      expression: "(async()=>{const query=async name=>{try{return (await navigator.permissions.query({name})).state;}catch{return 'unavailable';}};return {realm:'main',hasFocus:document.hasFocus(),visibility:document.visibilityState,secureContext:isSecureContext,clipboardRead:await query('clipboard-read'),clipboardWrite:await query('clipboard-write')};})()",
      awaitPromise: true, returnByValue: true, userGesture: false,
    });
    if (response.exceptionDetails || !response.result?.value) throw Error("The read-only document state is unavailable.");
    const frame = (await tab.cdp.send("Page.getFrameTree", {})).frameTree?.frame;
    if (typeof frame?.id !== "string" || typeof frame.loaderId !== "string") throw Error("The native document identity is unavailable.");
    return { ...response.result.value, document: { frameId: frame.id, loaderId: frame.loaderId } };
  };
  const phase = async name => {
    const url = new URL("clipboard-focus-phase", base);
    url.searchParams.set("phase", name);
    const response = await tab.cdp.send("Runtime.evaluate", {
      expression: `fetch(${JSON.stringify(url.href)}).then(response=>response.ok)`,
      awaitPromise: true, returnByValue: true, userGesture: false,
    });
    if (response.exceptionDetails || response.result?.value !== true) throw Error("The independent system-state sample was not confirmed.");
  };
  const readOutcome = async () => {
    try { await tab.clipboard.read(); return { ok: true }; }
    catch (error) { return { ok: false, code: code(error) }; }
  };
  try {
    result.before = await snapshot();
    result.baseline = await readOutcome();
    await phase("baseline");
    if (result.baseline.code === "PERMISSION_DENIED") {
      result.enableAttempted = true;
      await tab.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      result.enableAcknowledged = true;
      result.underEmulation = await snapshot();
      if (JSON.stringify(result.underEmulation.document) !== JSON.stringify(result.before.document))
        throw Object.assign(new Error("The original native document changed."), { code: "STALE_REF" });
      await phase("enabled-before-read");
      result.emulated = await readOutcome();
      await phase("enabled-after-read");
    }
  } catch (error) { result.failure = { code: code(error) }; }
  finally {
    if (result.enableAttempted) {
      result.disableAttempted = true;
      try {
        await tab.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
        result.disableAcknowledged = true;
      } catch (error) { result.disableFailure = { code: code(error) }; }
    }
    try { result.after = await snapshot(); await phase("disabled"); }
    catch (error) { result.afterFailure = { code: code(error) }; }
  }
  return result;
}
