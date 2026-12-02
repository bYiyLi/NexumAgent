import { MobileError } from "../../core/errors.js";
import type { UINode } from "../../core/types.js";

function invalid(): never {
  throw new MobileError(
    "MOBILE_INVALID_UI_TREE",
    "The UIAutomator response is not a valid bounded hierarchy.",
  );
}

function decode(value: string): string {
  return value.replace(/&([^;]*);|&/g, (_whole, entity: string | undefined) => {
    const named: Record<string, string> = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
    };
    if (entity && named[entity] !== undefined) return named[entity]!;
    if (!entity || !/^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(entity)) invalid();
    const code = entity.startsWith("#x")
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    if (code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
      invalid();
    return String.fromCodePoint(code);
  });
}

function attributes(text: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  const pattern = /\s+([a-zA-Z_][\w:.-]*)=(?:"([^"]*)"|'([^']*)')/y;
  let cursor = 0;
  while (cursor < text.length) {
    if (!text.slice(cursor).trim()) break;
    pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (!match || Object.hasOwn(result, match[1]!)) invalid();
    const value = match[2] ?? match[3]!;
    if (value.includes("<")) invalid();
    result[match[1]!] = decode(value);
    cursor = pattern.lastIndex;
  }
  return result;
}

function makeNode(attrs: Record<string, string>, id: string): UINode {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(
    attrs.bounds ?? "",
  );
  if (!match) invalid();
  const [x, y, right, bottom] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
  ];
  if (![x, y, right, bottom].every(Number.isSafeInteger)) invalid();
  const hasArea = right > x && bottom > y;
  const width = hasArea ? right - x : 0;
  const height = hasArea ? bottom - y : 0;
  if (![width, height].every(Number.isSafeInteger)) invalid();
  const password =
    attrs.password === "true"
      ? true
      : attrs.password === "false"
        ? false
        : undefined;
  return {
    id,
    text: password === true ? "" : attrs.text,
    label: password === true ? "" : attrs["content-desc"],
    ...(password === undefined ? {} : { password }),
    resourceId: attrs["resource-id"],
    className: attrs.class,
    bounds: {
      x,
      y,
      width,
      height,
      coordinateUnit: "px",
    },
    clickable: hasArea && attrs.clickable === "true",
    editable: attrs.class?.endsWith("EditText") ?? false,
    enabled: attrs.enabled === "true",
    visible: hasArea && (attrs["visible-to-user"] ?? "true") === "true",
    scrollable: attrs.scrollable === "true",
    selected: attrs.selected === "true",
    checked: attrs.checked === "true",
    focused: attrs.focused === "true",
    children: [],
    native: {
      packageName: attrs.package ?? "",
      source: "uiautomator",
      ...(password === undefined ? {} : { password }),
    },
  };
}

/** Parses the restricted UIAutomator XML grammar, with no DTD/entity expansion. */
export function parseUiAutomator(xml: string, generation: number): UINode[] {
  if (xml.length > 16 * 1024 * 1024 || xml.includes("<!")) invalid();
  const roots: UINode[] = [];
  const stack: UINode[] = [];
  let hierarchy = false;
  let complete = false;
  let count = 0;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf("<", cursor);
    if (start < 0) {
      if (xml.slice(cursor).trim()) invalid();
      break;
    }
    if (xml.slice(cursor, start).trim()) invalid();
    let end = start + 1;
    let quote = "";
    for (; end < xml.length; end++) {
      const char = xml[end]!;
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'") quote = char;
      else if (char === ">") break;
    }
    if (end === xml.length) invalid();
    const tag = xml.slice(start + 1, end);
    cursor = end + 1;
    if (
      /^\?xml\s[^?]*\?$/.test(tag) &&
      !hierarchy &&
      !complete &&
      start === xml.indexOf("<")
    )
      continue;
    if (tag === "/hierarchy") {
      if (!hierarchy || stack.length || complete) invalid();
      complete = true;
      continue;
    }
    if (tag === "/node") {
      if (!stack.length || complete) invalid();
      stack.pop();
      continue;
    }
    const opening = /^(hierarchy|node)([\s\S]*?)(\/?)$/.exec(tag);
    if (!opening || complete) invalid();
    const attrs = attributes(opening[2]!);
    if (opening[1] === "hierarchy") {
      if (hierarchy) invalid();
      hierarchy = true;
      if (opening[3]) complete = true;
      continue;
    }
    if (!hierarchy || ++count > 20_000 || stack.length > 128) invalid();
    const children = stack.length ? stack[stack.length - 1]!.children : roots;
    const node = makeNode(attrs, `${generation}:${count}`);
    children.push(node);
    if (!opening[3]) stack.push(node);
  }
  if (!hierarchy || !complete || stack.length) invalid();
  return roots;
}
