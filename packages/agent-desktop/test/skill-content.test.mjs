import assert from "node:assert/strict";
import test from "node:test";
import { deriveSkillContent } from "../tools/skill-content.mjs";

const notice = "<!-- Modified by Nexum from vercel-labs/agent-desktop v1.4.0 for the Nexum desktop extension. -->";
const macSetup = "The sandbox provider on macOS is `macos`: a macOS VM that needs an Apple Silicon Mac, macOS 13 or later on the host and in the guest, and Xcode Command Line Tools. The first setup needs a person in the guest window; clones need none. See `agent-browser.dev/desktop/sandboxes/macos`.";
const macRecovery = "| `needs_setup` from `sandbox status` for a sandbox that worked before | The guest agent, `agent-desktop-guest`, is not running in the guest. Run `sandbox stop <name>`, then `sandbox start <name> --window`. In the guest, run `sh \"/Volumes/My Shared Files/guest-setup.sh\"`. |";
const retained = [
  "---", "name: agent-desktop-macos", "description: macOS setup and troubleshooting", "---", "",
  "# agent-desktop on macOS", "", "## Setup and permissions", "",
  "`agent-desktop status` reports `permissions` and `supported_surfaces`.",
  "Accessibility must be `granted` for observation and actions; Screen Recording",
  "must be `granted` for screenshots, including session screenshot artifacts.", "",
  "## Platform behavior", "", "- Native AX element tokens identify individual controls, including twins.",
  "- Headless menu-opening and dialog-opening actions can refuse before delivery.", "",
  "## Troubleshooting", "", "| Code and message pattern | Cause and fix |", "| --- | --- |",
  "| `PERM_DENIED`: Accessibility or Screen Recording permission | Ask the user to grant it, then check permissions. |",
  "| `ACTION_NOT_SUPPORTED`: `The packaged macOS clipboard helper is missing or invalid` | Repair the install; the clipboard is not empty. |", "",
].join("\n");

test("derived macOS guidance removes VM setup and recovery while keeping native Mac instructions", () => {
  const upstream = retained
    .replace("## Setup and permissions\n\n", "## Setup and permissions\n\n" + macSetup + "\n\n")
    .replace("| `ACTION_NOT_SUPPORTED`", macRecovery + "\n| `ACTION_NOT_SUPPORTED`");
  for (const newline of ["\n", "\r\n"]) {
    const result = deriveSkillContent("agent-desktop-macos", "SKILL.md", upstream.replaceAll("\n", newline));
    assert.equal(result, retained.replace("\n\n# agent-desktop on macOS", "\n\n" + notice + "\n\n# agent-desktop on macOS").replaceAll("\n", newline));
    assert(result.startsWith("---"));
    assert.equal(deriveSkillContent("agent-desktop-macos", "SKILL.md", result), result);
    assert.doesNotMatch(result, /sandbox|guest-setup|agent-desktop-guest|macOS VM/i);
  }
});

test("macOS derivation refuses residual VM guidance and preserves unrelated resources", () => {
  assert.throws(() => deriveSkillContent("agent-desktop-macos", "SKILL.md", retained + "\nRun sandbox create demo.\n"), /excluded VM setup/);
  assert.equal(deriveSkillContent("agent-desktop-macos", "references/permissions.md", retained), retained);
  assert.equal(deriveSkillContent("agent-desktop-windows", "SKILL.md", retained), retained);
});

test("core skill derivation continues to preserve command guidance around its excluded section", () => {
  const upstream = "# Agent Desktop\n\n## Observe\nRead the current app.\n\n## Sandboxes\nVM setup.\n\n## Sessions\nKeep a current Session.\n";
  assert.equal(deriveSkillContent("agent-desktop", "SKILL.md", upstream), notice + "\n\n# Agent Desktop\n\n## Observe\nRead the current app.\n\n## Sessions\nKeep a current Session.\n");
});

test("Windows guidance keeps its platform limit and drops self-hosted container setup", () => {
  const original = "---\nname: agent-desktop-windows\n---\n\n- Notification reads adopt an already-open Action Center headless.\n- Sandboxes are not available on Windows yet; for your own container see `agent-browser.dev/desktop/guides/docker-container`.\n- A headed action requires the user's request.\n";
  const result = deriveSkillContent("agent-desktop-windows", "SKILL.md", original);
  assert(result.startsWith("---\nname: agent-desktop-windows\n---\n"));
  assert(result.includes(notice));
  assert(result.includes("- Sandboxes are not available on Windows."));
  assert(result.includes("Notification reads adopt an already-open Action Center headless."));
  assert(result.includes("A headed action requires the user's request."));
  assert.doesNotMatch(result, /own container|docker-container/);
});

test("FFI error guidance retains the -17 ABI definition and removes the excluded command suggestion", () => {
  const before = "| `AD_RESULT_ERR_APP_UNRESPONSIVE` | -16 | Read-only liveness probe failed |\n";
  const after = "\n## Ref token validation\nUse a fresh snapshot.\n";
  const original = before + "| `AD_RESULT_ERR_SANDBOX_NOT_FOUND` | -17 | No sandbox has that name; run `agent-desktop sandbox list` |\n" + after;
  const result = deriveSkillContent("agent-desktop-ffi", "references/error-handling.md", original);
  assert(result.startsWith(notice + "\n\n"));
  assert(result.includes("`AD_RESULT_ERR_SANDBOX_NOT_FOUND` | -17 | No sandbox has that name"));
  assert(result.includes(before));
  assert(result.endsWith(after));
  assert.doesNotMatch(result, /agent-desktop sandbox list/);
});
