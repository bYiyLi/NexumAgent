import { errorMessage, renderConnection, renderUnavailable, request } from "./connection-ui.js";

export async function mountPopup(document, runtime = globalThis.chrome?.runtime) {
  let disposed = false, refreshing = false;
  const feedback = document.getElementById("popup-feedback");
  const refresh = async () => {
    if (disposed || refreshing) return;
    refreshing = true;
    try {
      const value = await request(runtime, "nexum.connection.get");
      if (!disposed) { renderConnection(document, value); feedback.textContent = ""; }
    } catch (cause) {
      if (!disposed) {
        renderUnavailable(document);
        feedback.textContent = errorMessage(cause);
      }
    } finally { refreshing = false; }
  };
  document.getElementById("open-settings").addEventListener("click", async () => {
    try { await runtime.openOptionsPage(); }
    catch { feedback.textContent = "暂时无法打开设置，请从插件详情页进入。"; }
  });
  await refresh();
  const window = document.defaultView;
  const timer = window?.setInterval(refresh, 1500);
  const dispose = () => { disposed = true; if (timer !== undefined) window.clearInterval(timer); };
  window?.addEventListener("pagehide", dispose, { once: true });
  return { refresh, dispose };
}

if (globalThis.document) void mountPopup(globalThis.document);
