import assert from "node:assert/strict";
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { nativeTestConfig } from "./native-config.mjs";

// Preserve only explicitly referenced diagnostics for this failed Run before
// the fixture's normal cleanup deletes its private root. Never scan other Runs.
export function retainNativeFailureDiagnostics(fixtureRoot, view, record = () => {}) {
  const directory = nativeTestConfig().coverageDir;
  if (!directory || !path.isAbsolute(directory)) return;
  const sources = [{ method: "run", error: view.run?.error }, ...(view.operations?.items ?? []).filter(operation => !operation.originRunId || operation.originRunId === view.run?.runId).map(operation => ({ method: operation.method, error: operation.error }))];
  let logRoot;
  try {
    const fixture = realpathSync(fixtureRoot);
    logRoot = realpathSync(path.join(fixture, "logs", "errors"));
    const relative = path.relative(fixture, logRoot);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
  }
  catch { return; }
  const entries = [], seen = new Set();
  let remaining = 32768;
  for (const { method, error } of sources) {
    if (entries.length >= 4 || remaining <= 0 || typeof error?.details?.logPath !== "string") continue;
    let file, handle;
    try {
      file = realpathSync(error.details.logPath);
      const relative = path.relative(logRoot, file);
      if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || seen.has(file)) continue;
      seen.add(file);
      handle = openSync(file, "r");
      const stat = fstatSync(handle);
      if (!stat.isFile()) continue;
      const bytes = Buffer.alloc(Math.min(stat.size, remaining));
      const count = readSync(handle, bytes, 0, bytes.length, 0);
      remaining -= count;
      entries.push({ method, code: error.code, source: relative.split(path.sep).join("/"), bytes: count, truncated: count < stat.size, content: bytes.subarray(0, count).toString("utf8") });
    } catch { /* Missing or out-of-fixture logs never justify broader reads. */ }
    finally { if (handle !== undefined) closeSync(handle); }
  }
  if (!entries.length) return;
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `native-failure-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ runId: view.run?.runId, entries }, null, 2) + "\n");
  record({ kind: "diagnostic", runId: view.run?.runId, file, entries: entries.length, bytes: 32768 - remaining });
  return file;
}

// This function is copied into the fixture's private package only. Keep it
// self-contained so the production package and its public API stay untouched.
export function traceNativeClient(client, record) {
  const originals = (traceNativeClient.originals ??= new WeakMap());
  const nativeObject = Function.prototype.toString.call(Object);
  const unwrap = value => {
    if (value === null || typeof value !== "object") return value;
    if (originals.has(value)) return originals.get(value);
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== null && prototype !== Object.prototype) {
      // Run-authored options come from the script VM, while this SDK wrapper
      // lives in its module realm. Preserve ordinary foreign records so their
      // has/hasNot values can reach the SDK with the original Locator identity.
      const constructor = Object.getOwnPropertyDescriptor(prototype, "constructor");
      if (Object.getPrototypeOf(prototype) !== null || !constructor ||
          !("value" in constructor) || typeof constructor.value !== "function" ||
          Function.prototype.toString.call(constructor.value) !== nativeObject) return value;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    let changed = false;
    for (const descriptor of Object.values(descriptors)) {
      if (!("value" in descriptor)) continue;
      const original = unwrap(descriptor.value);
      if (original !== descriptor.value) changed = true;
      descriptor.value = original;
    }
    if (!changed) return value;
    const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
    Object.defineProperties(copy, descriptors);
    return copy;
  };
  const wrap = (value, target, detail) => {
    if (value === null || typeof value !== "object") return value;
    // The SDK freezes its facades. A separate Proxy target preserves those
    // invariants while forwarding every operation to the real object.
    const proxy = new Proxy({}, {
      get(_target, property) {
        const member = Reflect.get(value, property, value);
        if (typeof property !== "string" || property === "then") return member;
        const name = `${target}.${property}`;
        if (typeof member !== "function") {
          record({ member: name, outcome: "observed", ...(detail ? { detail } : {}) });
          // Fetched tool descriptors expose cloneable data beside invokeTool.
          // Wrapping their tools array changes its type and makes Run results
          // fail structured cloning even when native discovery succeeded.
          return target === "webMcpTools" ? member : wrap(member, name, detail);
        }
        return (...args) => {
          const succeeded = result => {
            record({ member: name, outcome: "succeeded", ...(detail ? { detail } : {}) });
            return returned(result, target, property, args);
          };
          const failed = error => {
            record({ member: name, outcome: "failed", code: typeof error?.code === "string" ? error.code : "unknown" });
            throw error;
          };
          try {
            const result = Reflect.apply(member, value, args.map(unwrap));
            return result && typeof result.then === "function" ? result.then(succeeded, failed) : succeeded(result);
          } catch (error) {
            return failed(error);
          }
        };
      },
      ownKeys: () => Reflect.ownKeys(value),
      getOwnPropertyDescriptor(_target, key) {
        return key in value ? { configurable: true, enumerable: true } : undefined;
      },
    });
    originals.set(proxy, value);
    return proxy;
  };
  const returned = (value, target, member, args) => {
    if (target === "client.browsers" && ["get", "getDefault", "getForUrl"].includes(member)) return wrap(value, "selectedBrowser");
    if ((target === "selectedBrowser.tabs" && ["get", "new", "selected"].includes(member)) || target === "selectedBrowser.user" && member === "claimTab") return wrap(value, "tab");
    if (target === "selectedBrowser.capabilities" && member === "get") return wrap(value, args[0] === "management" ? "selectedBrowser.management" : `selectedBrowser.${args[0]}`);
    if (target === "tab.capabilities" && member === "get") return wrap(value, args[0] === "pageAssets" ? "tab.assets" : `tab.${args[0]}`);
    if (target === "tab" && member === "frame" || member === "frameLocator" && ["tab.playwright", "frame"].includes(target)) return wrap(value, "frame");
    if ((target === "tab" || target === "tab.playwright" || target === "frame" || target === "locator") && ["locator", "getByRole", "getByLabel", "getByPlaceholder", "getByText", "getByTestId", "filter", "and", "or", "first", "last", "nth"].includes(member)) return wrap(value, "locator");
    if (target === "locator" && member === "all") return value.map(item => wrap(item, "locator"));
    if (target === "tab.playwright" && (member === "waitForDownload" || member === "waitForEvent" && args[0] === "download")) return wrap(value, "download");
    if (target === "tab.playwright" && (member === "waitForFileChooser" || member === "waitForEvent" && args[0] === "filechooser")) return wrap(value, "fileChooser");
    if (target === "tab" && member === "getJsDialog") return wrap(value, "dialog", value?.type);
    if (target === "tab.webmcp" && member === "fetchTools") return wrap(value, "webMcpTools");
    // Data returned by a method is evidence, never an API facade.
    return value;
  };
  return wrap(client, "client");
}

export function prepareNativeCoverage(packageRoot, testName) {
  const directory = nativeTestConfig().coverageDir;
  if (!directory) return () => {};
  assert.ok(path.isAbsolute(directory), "Native coverage output must be an absolute directory.");
  mkdirSync(directory, { recursive: true });
  const fixtureId = randomUUID();
  const output = path.join(directory, `${fixtureId}.jsonl`);
  const write = entry => appendFileSync(output, JSON.stringify({ test: testName, fixtureId, ...entry }) + "\n");
  const entry = path.join(packageRoot, "dist/client/index.js");
  const original = readFileSync(entry, "utf8");
  const declaration = "export function createBrowserClient(";
  assert.equal(original.split(declaration).length, 2, "The fixture must instrument exactly one actual SDK factory.");
  write({ kind: "fixture", platform: process.platform, arch: process.arch, node: process.version, headful: nativeTestConfig().headful, clientSha256: createHash("sha256").update(original).digest("hex") });
  const instrumented = original.replace(declaration, "function createUntracedBrowserClient(") + `
import { appendFileSync as appendNativeCoverage } from "node:fs";
const traceNativeClient = ${traceNativeClient.toString()};
export function createBrowserClient(...args) {
  return traceNativeClient(createUntracedBrowserClient(...args), entry => appendNativeCoverage(${JSON.stringify(output)}, JSON.stringify({test:${JSON.stringify(testName)},fixtureId:${JSON.stringify(fixtureId)},kind:"sdk",...entry})+"\\n"));
}
`;
  writeFileSync(entry, instrumented);
  return write;
}
