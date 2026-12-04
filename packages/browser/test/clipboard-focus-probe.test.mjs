import assert from "node:assert/strict";
import test from "node:test";
import { probeClipboardDocumentFocus } from "./helpers/clipboard-focus-probe.mjs";

for (const scenario of ["success", "baseline-readable", "still-denied", "enable-unconfirmed", "disable-unconfirmed", "document-changed"]) {
  test(`clipboard focus experiment never writes or exports clipboard values and always attempts owned restoration: ${scenario}`, async () => {
    const commands = [];
    let enabled = false, reads = 0;
    const tab = {
      cdp: { async send(method, params) {
        commands.push({ method, params });
        if (method === "Emulation.setFocusEmulationEnabled") {
          enabled = params.enabled;
          if (params.enabled && scenario === "enable-unconfirmed" || !params.enabled && scenario === "disable-unconfirmed")
            throw Object.assign(new Error("native acknowledgement unavailable"), { code: "CDP_DISCONNECTED" });
          return {};
        }
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "owned-frame", loaderId: scenario === "document-changed" && enabled ? "replacement-loader" : "original-loader" } } };
        assert.equal(method, "Runtime.evaluate");
        assert.equal(params.userGesture, false);
        assert.doesNotMatch(params.expression, /requestPermission|clipboard\.(?:read|write)|\.focus\(/);
        return { result: { value: params.expression.startsWith("fetch(") ? true : {
          realm: "main", hasFocus: enabled, visibility: "visible", secureContext: true, clipboardRead: "prompt", clipboardWrite: "granted",
        } } };
      } },
      clipboard: {
        async read() {
          reads++;
          if (scenario !== "baseline-readable" && (!enabled || scenario === "still-denied"))
            throw Object.assign(new Error("native rejection"), { code: "PERMISSION_DENIED" });
          return [{ entries: [{ mimeType: "text/plain", text: "private-system-clipboard" }] }];
        },
        write() { assert.fail("The experiment must never write the clipboard."); },
        writeText() { assert.fail("The experiment must never clear the clipboard."); },
      },
    };
    const result = await probeClipboardDocumentFocus(tab, "http://127.0.0.1:1234/");
    const overrides = commands.filter(command => command.method === "Emulation.setFocusEmulationEnabled").map(command => command.params.enabled);
    assert.deepEqual(overrides, scenario === "baseline-readable" ? [] : [true, false]);
    assert.doesNotMatch(JSON.stringify(result), /private-system-clipboard/);
    if (scenario === "baseline-readable") { assert.equal(reads, 1); assert.equal(result.baseline.ok, true); }
    else if (scenario === "enable-unconfirmed" || scenario === "document-changed") {
      assert.equal(reads, 1); assert.equal(result.failure.code, scenario === "document-changed" ? "STALE_REF" : "CDP_DISCONNECTED"); assert.equal(result.disableAcknowledged, true);
    } else {
      assert.equal(reads, 2); assert.equal(result.baseline.code, "PERMISSION_DENIED");
      assert.equal(result.emulated.ok, scenario !== "still-denied");
    }
    if (scenario === "disable-unconfirmed") {
      assert.equal(result.disableAcknowledged, false); assert.equal(result.disableFailure.code, "CDP_DISCONNECTED");
    } else if (scenario !== "baseline-readable") assert.equal(result.disableAcknowledged, true);
  });
}
