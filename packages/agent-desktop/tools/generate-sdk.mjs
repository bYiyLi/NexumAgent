import { readFile, writeFile } from "node:fs/promises";

const source = new URL("../src/client/commands.generated.json", import.meta.url);
const output = new URL("../src/client/types.generated.ts", import.meta.url);
const commands = JSON.parse(await readFile(source, "utf8"));

function typeOf(schema) {
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map(item => JSON.stringify(item)).join(" | ");
  if (schema.oneOf) return schema.oneOf.map(typeOf).join(" | ");
  if (schema.type === "number" || schema.type === "integer") return "number";
  if (schema.type === "string" || schema.type === "boolean") return schema.type;
  if (schema.type === "array") return "readonly (" + typeOf(schema.items) + ")[]";
  if (schema.type === "object") {
    if (!schema.properties) return "Record<string, unknown>";
    const fields = Object.entries(schema.properties).map(([name, value]) => {
      const optional = schema.required?.includes(name) ? "" : "?";
      return JSON.stringify(name) + optional + ": " + typeOf(value);
    });
    return fields.length ? "{ " + fields.join("; ") + " }" : "Record<string, never>";
  }
  return "unknown";
}

const body = commands.map(item => "  " + JSON.stringify(item.command) + ": " + typeOf(item.args) + ";");
const result = "// Generated from the pinned upstream command schema.\n"
  + "export interface DesktopArgsByCommand {\n" + body.join("\n") + "\n}\n"
  + "export type DesktopCommand = keyof DesktopArgsByCommand;\n";
if (process.argv.includes("--check")) {
  if ((await readFile(output, "utf8")).replace(/\r\n/g, "\n") !== result) throw new Error("Desktop SDK types differ from the command schema");
} else {
  await writeFile(output, result);
}
