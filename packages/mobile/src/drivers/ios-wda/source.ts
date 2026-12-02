import { MobileError } from "../../core/errors.js";
import type { UINode } from "../../core/types.js";

function invalid(): never {
  throw new MobileError(
    "MOBILE_PROTOCOL_ERROR",
    "WDA returned an invalid XML source.",
  );
}

function decode(value: string): string {
  return value.replace(/&([^;]+);/g, (_match, entity: string) => {
    const literals: Record<string, string> = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
    };
    if (literals[entity] !== undefined) return literals[entity];
    if (!/^#(?:[0-9]+|x[0-9a-f]+)$/i.test(entity)) return invalid();
    const code = entity.startsWith("#x")
      ? Number.parseInt(entity.slice(2), 16)
      : Number(entity.slice(1));
    if (
      !Number.isInteger(code) ||
      (code < 0x20 && ![9, 10, 13].includes(code)) ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff)
    )
      return invalid();
    return String.fromCodePoint(code);
  });
}

/** Parses WDA's attribute-only XML without external entities or executable XML features. */
export function parseWdaSource(xml: string, observationId: string): UINode[] {
  if (
    Buffer.byteLength(xml) > 8 * 1024 * 1024 ||
    /<!|&(?!amp;|lt;|gt;|quot;|apos;|#(?:[0-9]+|x[0-9a-f]+);)/i.test(xml)
  )
    invalid();
  const tree: UINode[] = [];
  const stack: { name: string; node: UINode }[] = [];
  let count = 0;
  let offset = 0;
  const token = /<[^>]*>/g;
  for (const match of xml.matchAll(token)) {
    if (xml.slice(offset, match.index).trim()) invalid();
    offset = match.index + match[0].length;
    const tag = match[0];
    if (/^<\?xml\s[^?]*\?>$/.test(tag) && count === 0 && stack.length === 0)
      continue;
    const closing = tag.match(/^<\/([A-Za-z_][\w.:-]*)\s*>$/);
    if (closing) {
      if (stack.pop()?.name !== closing[1]) invalid();
      continue;
    }
    const opening = tag.match(/^<([A-Za-z_][\w.:-]*)([\s\S]*?)(\/?)>$/);
    if (!opening) invalid();
    const name = opening[1]!;
    const attributes: Record<string, string> = {};
    let rest = opening[2]!;
    while (rest.trim()) {
      const attribute = rest.match(
        /^\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/,
      );
      if (!attribute || Object.hasOwn(attributes, attribute[1]!)) invalid();
      attributes[attribute[1]!] = decode(attribute[2] ?? attribute[3]!);
      rest = rest.slice(attribute[0].length);
    }
    if (++count > 20_000 || stack.length > 128) invalid();
    const number = (field: string) => {
      const value = attributes[field];
      return value !== undefined &&
        value.trim() !== "" &&
        Number.isFinite(Number(value))
        ? Number(value)
        : undefined;
    };
    const x = number("x");
    const y = number("y");
    const width = number("width");
    const height = number("height");
    const hasBounds =
      x !== undefined &&
      y !== undefined &&
      width !== undefined &&
      height !== undefined &&
      width >= 0 &&
      height >= 0;
    const role = attributes.type ?? name;
    const node: UINode = {
      id: `${observationId}:${count}`,
      role,
      className: role,
      text: attributes.value,
      label: attributes.label ?? attributes.name,
      resourceId: attributes.name,
      enabled: attributes.enabled === "true",
      visible: attributes.visible === "true",
      editable: /TextField|TextView|SearchField/.test(role),
      ...(attributes.focused !== undefined
        ? { focused: attributes.focused === "true" }
        : {}),
      native: {
        password:
          role === "XCUIElementTypeSecureTextField" ||
          name === "XCUIElementTypeSecureTextField",
      },
      clickable:
        attributes.visible === "true" &&
        attributes.enabled === "true" &&
        /Button|Cell|Link|Switch|TextField|TextView|SearchField/.test(role),
      ...(hasBounds
        ? { bounds: { x, y, width, height, coordinateUnit: "pt" as const } }
        : {}),
      children: [],
    };
    const parent = stack.at(-1)?.node;
    (parent?.children ?? tree).push(node);
    if (!opening[3]) stack.push({ name, node });
  }
  if (stack.length || xml.slice(offset).trim() || tree.length !== 1) invalid();
  return tree;
}
