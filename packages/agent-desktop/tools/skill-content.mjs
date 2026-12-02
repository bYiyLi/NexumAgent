const modificationNotice = "<!-- Modified by Nexum from vercel-labs/agent-desktop v1.4.0 for the Nexum desktop extension. -->";

/** Derive the bundled guidance from the pinned upstream skills. */
export function deriveSkillContent(name, file, content) {
  let derived = content;
  if (name === "agent-desktop" && file === "SKILL.md") {
    derived = content.replace(/^## Sandboxes\r?\n[\s\S]*?(?=^## |$(?![\s\S]))/m, "");
  }
  if (name === "agent-desktop-macos" && file === "SKILL.md") {
    derived = content
      .replace(/^The sandbox provider on macOS is [\s\S]*?(?:\r?\n[ \t]*\r?\n|$(?![\s\S]))/m, "")
      .replace(/^\|[^\r\n]*`sandbox status`[^\r\n]*(?:\r?\n|$(?![\s\S]))/gm, "");
    if (/\bsandbox\b|agent-desktop-guest|guest-setup\.sh/i.test(derived)) {
      throw new Error("Derived macOS skill still references excluded VM setup");
    }
  }
  if (name === "agent-desktop-windows" && file === "SKILL.md") {
    derived = content.replace(/^(- Sandboxes are not available on Windows)(?: yet)?;[^\r\n]*/m, "$1.");
  }
  if (name === "agent-desktop-ffi" && file === "references/error-handling.md") {
    derived = content.replace("No sandbox has that name; run `agent-desktop sandbox list`",
      "No sandbox has that name; Sandbox commands are excluded from Nexum desktop");
  }
  if (derived === content || derived.includes(modificationNotice)) return derived;
  const newline = derived.includes("\r\n") ? "\r\n" : "\n";
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(derived)?.[0] ?? "";
  return frontmatter
    ? frontmatter + newline + modificationNotice + newline + derived.slice(frontmatter.length)
    : modificationNotice + newline + newline + derived;
}
