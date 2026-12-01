import { outputIntent, rebuildOutputIntent, type OutputAPI, type OutputOptions, type OutputResult, type OutputSource } from "../sdk/output.js";
import { canonicalJson, isPlainRecord } from "../contracts/json.js";
import { requireCondition } from "../contracts/errors.js";
import {
  mcpSource, wrapMcpResourceResult, wrapMcpResult,
  type McpMethod, type McpSourceIdentity,
} from "../results/mcp.js";
import {
  TransferOfferDelivery, type TransferOfferScope, type TransferRequest,
} from "../transfer/offers.js";

/** These services belong to the trusted host, never to guest input. */
export interface HostBrandServices {
  readonly output?: OutputAPI;
  readonly authorizeMcp?: (source: McpSourceIdentity, method: McpMethod | "resources/read") => boolean;
  readonly offers?: TransferOfferDelivery;
  readonly transferScope?: TransferOfferScope;
}

/** Every descendant brand is restored before its enclosing output is validated. */
function restoreOutput(output: OutputAPI, kind: unknown, model: unknown): unknown {
  requireCondition(isPlainRecord(model) && model.kind === null && Object.hasOwn(model, "value") &&
    isPlainRecord(model.options) && Object.keys(model).length === 3,
    "invalid_sdk_result", "The extension output envelope is invalid.");
  const { value } = model;
  const options = model.options as OutputOptions;
  switch (kind) {
    case "text": return output.text(value as string, options);
    case "image": return output.image(value as OutputSource, options);
    case "audio": return output.audio(value as OutputSource, options);
    case "resource_link": return output.resourceLink(value as OutputSource, options);
    case "resource": return output.embeddedResource(value as OutputSource, options);
    case "json": case "result": case "collection":
      requireCondition(Object.keys(options).length === 0, "invalid_sdk_result", "The extension output options are invalid.");
      if (kind === "json") return output.json(value);
      if (kind === "result") return output.result(value as OutputResult);
      // images() issues a collection of individually validated image intents.
      requireCondition(Array.isArray(value) && value.every((item: unknown) => outputIntent(item)?.kind === "image"),
        "invalid_sdk_result", "The extension output collection is invalid.");
      return rebuildOutputIntent(output.images([]), Object.freeze(value), Object.freeze({}));
    default:
      requireCondition(false, "invalid_sdk_result", "The extension output kind is invalid.");
  }
}

/** The Go-owned SDK response identifies the exact placeholders to restore. */
export function decodeHostBrands(value: unknown, brands: unknown, services?: HostBrandServices): unknown {
  requireCondition(Array.isArray(brands) && brands.length <= 128,
    "invalid_sdk_result", "The SDK brands are invalid.");
  if (brands.length === 0) return value;
  requireCondition(services, "sdk_brand_unavailable", "Source-aware SDK results are unavailable.");
  const paths = new Set<string>();
  function slot(path: readonly (string | number)[]) {
    let cursor: unknown = value;
    for (const part of path.slice(0, -1)) {
      requireCondition(cursor !== null && typeof cursor === "object" && Object.hasOwn(cursor, part),
        "invalid_sdk_result", "The SDK brand path does not exist.");
      cursor = (cursor as Record<string, unknown>)[String(part)];
    }
    const key = path.at(-1);
    requireCondition(key === undefined || (cursor !== null && typeof cursor === "object" && Object.hasOwn(cursor, key)),
      "invalid_sdk_result", "The SDK brand path does not exist.");
    return { current: key === undefined ? value : (cursor as Record<string, unknown>)[String(key)],
      replace(next: unknown) {
        if (key === undefined) value = next;
        else Object.defineProperty(cursor!, String(key), { value: next, writable: true, enumerable: true, configurable: true });
      } };
  }
  // Validate all placeholders before issuing any private value.
  const items = brands.map((item: unknown) => {
    requireCondition(isPlainRecord(item) && Array.isArray(item.path) && item.path.length <= 32 &&
      Object.hasOwn(item, "data") && (item.kind === "mcp" || item.kind === "transfer" || item.kind === "output"),
      "invalid_sdk_result", "The SDK brand is invalid.");
    const path = item.path;
    requireCondition(path.every((part: unknown) => typeof part === "string" ||
      (typeof part === "number" && Number.isSafeInteger(part) && part >= 0)),
      "invalid_sdk_result", "The SDK brand path is invalid.");
    const key = canonicalJson(path);
    requireCondition(!paths.has(key) && slot(path).current === null,
      "invalid_sdk_result", "The SDK brand placeholder is duplicated or invalid.");
    paths.add(key);
    if (item.kind === "output") requireCondition(path.at(-1) === "kind" &&
      typeof item.source === "string" && item.source.length > 0 && typeof item.method === "string" && item.method.length > 0,
      "invalid_sdk_result", "The extension output has no bound source or method.");
    return { item, path };
  });
  for (const { item, path } of items.sort((a, b) => b.path.length - a.path.length)) {
    if (item.kind === "output") {
      requireCondition(services.output, "sdk_brand_unavailable", "Run output is unavailable.");
      const target = slot(path.slice(0, -1));
      target.replace(restoreOutput(services.output, item.data, target.current));
    } else if (item.kind === "mcp") {
      requireCondition(typeof item.method === "string", "invalid_sdk_result", "The MCP method is missing.");
      const source = mcpSource(item.source);
      const method = item.method as McpMethod | "resources/read";
      requireCondition(services.authorizeMcp?.(source, method) === true,
        "mcp_source_unavailable", "The MCP source is unavailable or not authorized.");
      slot(path).replace(method === "resources/read"
        ? wrapMcpResourceResult(item.data, source) : wrapMcpResult(item.data, source, method));
    } else {
      requireCondition(services.offers && services.transferScope,
        "sdk_brand_unavailable", "Transfer delivery is unavailable.");
      requireCondition(isPlainRecord(item.request), "invalid_sdk_result", "The transfer request is missing.");
      slot(path).replace(services.offers.issue(item.data, item.request as TransferRequest, services.transferScope));
    }
  }
  return value;
}
