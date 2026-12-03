import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import registry from "./skills.generated.json" with { type: "json" };
import type { CommandResult } from "../native/protocol.js";

const base = new URL("../../upstream-skills/", import.meta.url);
const platform = { darwin: "macos", win32: "windows" }[process.platform as string];

function ok(data: Record<string, unknown>): CommandResult {
  return { kind: "envelope", envelope: { version: "2.7", command: "skills", ok: true, data } };
}
function invalid(message: string): CommandResult {
  return { kind: "envelope", envelope: { version: "2.7", command: "skills", ok: false,
    error: { code: "INVALID_ARGS", message, disposition: { delivery: "not_delivered", retry: "safe" } } } };
}

export async function readSkill(args?: Record<string, unknown>): Promise<CommandResult> {
  const action = args?.action ?? "list";
  if (action === "list") {
    return ok({ skills: registry.map(skill => skill.platform
      ? { ...skill, current: platform === skill.platform } : skill) });
  }
  if (action === "path") {
    return ok({ location: "package", path: fileURLToPath(base), available: registry.map(skill => skill.name) });
  }
  if (action !== "get" || typeof args?.name !== "string") return invalid("Expected a bundled skill name");
  const name = args.name.trim().toLowerCase();
  const skill = name === "platform"
    ? registry.find(item => item.platform && item.platform === platform)
    : registry.find(item => item.aliases.includes(name));
  if (!skill) return invalid("No bundled skill matches that name");
  const read = (file: string) => readFile(new URL(skill.name + "/" + file, base), "utf8");
  if (typeof args.reference === "string") {
    const needle = args.reference.toLowerCase();
    const reference = skill.references.find(ref => {
      const file = ref.split("/").at(-1)!;
      return [ref, file, file.replace(/\.md$/, "")].includes(needle);
    });
    if (!reference) return invalid("No bundled reference matches that name");
    return ok({ skill: skill.name, reference, content: await read(reference) });
  }
  let content = await read("SKILL.md");
  if (args.full === true) {
    for (const ref of skill.references) {
      if (!content.endsWith("\n")) content += "\n";
      content += "\n--- " + ref + " ---\n\n" + await read(ref);
    }
  }
  return ok({ skill: skill.name, full: args.full === true, content });
}
