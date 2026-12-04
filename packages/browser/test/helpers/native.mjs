import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import WebSocket from "ws";
import { FixtureStore, ExecutionFixture, callerKey } from "../../../../test/helpers/runtime-fixture.mjs";
import { extensionId } from "../../browser-extension/build.mjs";
import { prepareNativeCoverage, retainNativeFailureDiagnostics } from "./native-coverage.mjs";
import { nativeTestConfig } from "./native-config.mjs";
import { nativeRestartProbeCode, nativeStartupTimeoutFacts, runNativeStartupProbe } from "./native-startup.mjs";
import { openNativeDispatchSampler } from "./native-dispatch.mjs";
import { preparePrivateNssDatabase } from "./native-remote-tls.mjs";
import { nativeStorageDiagnosticFacts } from "./native-diagnostics.mjs";

// This is a Core conformance harness. No private Core value is passed to the
// production factory: it receives exactly ExtensionHost and Invocation.
export const nativeConfig = nativeTestConfig();
const coreEntry = nativeConfig.coreDist
  ? pathToFileURL(path.join(nativeConfig.coreDist, "index.js"))
      .href
  : new URL("../../../../dist/index.js", import.meta.url).href;
const core = (relative) => import(new URL(relative, coreEntry).href);
const [
  { ResourceManager },
  { ExtensionRegistry },
  { ExtensionPackageLoader },
  { ExtensionMaterials },
  { ExtensionServices },
  { ModuleLoader },
  { ScriptCatalog },
  { ArtifactStore },
  { ResultEncoder },
  { createOutput },
] = await Promise.all([
  core("extensions/resources.js"),
  core("extensions/registry.js"),
  core("extensions/package-loader.js"),
  core("extensions/materials.js"),
  core("services/extensions.js"),
  core("runtime/modules.js"),
  core("runtime/scripts.js"),
  core("results/artifacts.js"),
  core("results/encoder.js"),
  core("sdk/output.js"),
]);
const source = realpathSync.native(
  fileURLToPath(new URL("../../", import.meta.url)),
);
const version = JSON.parse(
  readFileSync(path.join(source, "package.json"), "utf8"),
).version;
const caller = {
  principalId: "browser-fixture",
  clientId: "native-loopback",
  host: "test",
};
const binary = nativeConfig.binary;
assert.ok(
  binary && path.isAbsolute(binary),
  "Set NEXUM_BROWSER_NATIVE_BINARY to an isolated Chrome for Testing/Chromium executable; no user browser is selected automatically.",
);
const githubMacRunner =
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.RUNNER_OS === "macOS" &&
  /^\d+$/.test(process.env.GITHUB_RUN_ID ?? "");
if (
  process.platform === "darwin" &&
  /^microsoft edge/i.test(path.basename(binary)) &&
  !githubMacRunner
) {
  throw Object.assign(
    new Error(
      "Local macOS Edge fixture startup is disabled after Keychain dialogs appeared during isolated-profile checks. Run native Edge checks on a GitHub macOS runner until the cause is resolved.",
    ),
    { code: "LOCAL_NATIVE_EDGE_FIXTURE_DISABLED" },
  );
}
export async function nativeFixture(t, options = {}) {
  const root = realpathSync.native(
      mkdtempSync(path.join(tmpdir(), "nexum-browser-core-")),
    ),
    work = root,
    packageRoot = path.join(work, "node_modules", "@nexum-hub/browser");
  mkdirSync(packageRoot, { recursive: true });
  for (const name of [
    "dist",
    "browser-extension",
    "instructions",
    "scripts",
    "skills",
    "package.json",
  ]) {
    cpSync(path.join(source, name), path.join(packageRoot, name), {
      recursive: true,
    });
  }
  mkdirSync(path.join(packageRoot, "node_modules"));
  for (const dependency of Object.keys(
    JSON.parse(readFileSync(path.join(source, "package.json"), "utf8"))
      .dependencies,
  ))
    symlinkSync(
      fileURLToPath(
        new URL("../../node_modules/" + dependency, import.meta.url),
      ),
      path.join(packageRoot, "node_modules", dependency),
      "junction",
    );
  const coverage = prepareNativeCoverage(packageRoot, t.name);
  const recordRun = (view) => {
    if (view.run.endedAt !== null) coverage({ kind: "run", runId: view.run.runId, status: view.run.status, operations: (view.operations?.items ?? []).map(item => ({ method: item.method, status: item.status, ...(item.error?.code ? { code: item.error.code } : {}) })) });
    return view;
  };
  writeFileSync(
    path.join(work, "package.json"),
    JSON.stringify({
      type: "module",
      dependencies: { "@nexum-hub/browser": version },
    }),
  );
  const store = new FixtureStore(root, {
    agentId: "browser-agent",
    profile: "development",
    cloudEnvironment: "test",
  });
  const connectionDiagnostics = [],
    visualDiagnostics = [];
  const resources = new ResourceManager(store, { cleanupTimeoutMs: 25 }),
    permissions = new Set(["connection", "path", "resource", "url"]),
    registry = new ExtensionRegistry(resources, {
      cleanupTimeoutMs: 25,
      permissions,
      authorize(...args) {
        options.authorize?.(...args);
      },
      log(_origin, entry) {
        if (entry.message === "browser.visual_degraded") {
          visualDiagnostics.push(entry.data);
          if (visualDiagnostics.length > 20) visualDiagnostics.shift();
        }
        if (entry.message !== "browser.connection") return;
        connectionDiagnostics.push(entry.data);
        if (connectionDiagnostics.length > 20) connectionDiagnostics.shift();
      },
      progress() {},
    });
  const policy = {
    // Native file return uses the production-supported Node buffer/fs families.
    builtins: () => ["buffer", "fs"],
    approvedPackages: () => new Map([["@nexum-hub/browser", version]]),
  };
  const modules = await ModuleLoader.create(work, store.bootId, policy),
    packages = new ExtensionPackageLoader(registry, modules, {
      policy,
      permissions,
      enabled: () => new Set(["@nexum-hub/browser"]),
    }),
    materials = new ExtensionMaterials(work),
    services = new ExtensionServices(registry, packages, materials);
  const scripts = new ScriptCatalog(work, "browser-agent", () =>
    materials.scriptSources(),
  );
  writeFileSync(
    path.join(work, "snapshot.json"),
    JSON.stringify({ project: null }),
  );
  const context = store.openWork({
    callerKey: callerKey(caller),
    pwd: work,
    snapshotRef: "snapshot.json",
  });
  const artifacts = new ArtifactStore(root, "browser-agent"),
    encoder = new ResultEncoder(artifacts),
    resultScope = (services) => ({
      pwd: work,
      ownerKey: callerKey(caller),
      runId: services?.runId ?? "history",
      ...(services ? { signal: services.signal } : {}),
      assertCurrent() {
        services?.assertCurrent();
      },
      authorize() {},
    });
  const engine = new ExecutionFixture(store, modules, scripts, {
    authorize() {},
    loadWork: (item) =>
      JSON.parse(readFileSync(path.join(root, item.snapshotRef), "utf8")),
    encodeResult: (value, services) =>
      encoder.encode(value, resultScope(services)),
    bindings: (scope) => ({
      ...registry.bindings(scope),
      output: createOutput(work, () => scope.assertCurrent()),
    }),
    resources,
    leaseScript: (origin) =>
      origin.type === "local" ? () => {} : registry.lease(origin),
  });

  const downloadDirectory = path.join(root, "native-downloads"),
    userData = path.join(root, "browser-profile"),
    home = path.join(root, "home");
  for (const directory of [
    downloadDirectory,
    path.join(userData, "Default"),
    home,
  ])
    mkdirSync(directory, { recursive: true });
  const privateTrust = options.trustedTestCa
    ? preparePrivateNssDatabase(home, options.trustedTestCa)
    : undefined;
  if (options.sessionIdSeed !== undefined) {
    assert.ok(
      Number.isSafeInteger(options.sessionIdSeed) &&
        options.sessionIdSeed > 0 &&
        options.sessionIdSeed < 2 ** 31 - 1000,
    );
    // Configure the real native generator only in this fixture's fresh profile.
    writeFileSync(
      path.join(userData, "Local State"),
      JSON.stringify({
        session_id_generator_last_value: String(options.sessionIdSeed),
      }),
    );
  }
  writeFileSync(
    path.join(userData, "Default", "Preferences"),
    JSON.stringify({
      download: {
        default_directory: downloadDirectory,
        prompt_for_download: false,
        directory_upgrade: true,
      },
    }),
  );
  const downloadBytes = Buffer.alloc(150000, 83);
  const server = createServer((request, response) => {
    if (options.handleRequest?.(request, response)) return;
    if (request.url === "/download") {
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": "attachment; filename=native.bin",
        "Content-Length": downloadBytes.length,
      });
      response.end(downloadBytes);
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(
      options.html ??
        `<!doctype html><html><head><title>Nexum native acceptance</title></head><body><h1>Nexum native page</h1><label for="name">Name</label><input id="name"><button onclick="document.querySelector('#answer').textContent='Hello '+document.querySelector('#name').value">Submit</button><p id="answer" data-testid="answer">Waiting</p><a href="/download" download="native.bin">Download native</a><input type="file" id="upload" aria-label="Upload files" multiple></body></html>`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/`;
  const runs = new Set();
  let child,
    closed,
    stderr = "";
  t.after(async () => {
    for (const runId of runs) {
      try {
        engine.cancel(caller, runId);
      } catch {}
    }
    const cleanupDeadline = Date.now() + 5000;
    while (Date.now() < cleanupDeadline) {
      let active = false;
      for (const runId of runs) {
        try {
          if (store.getRun(runId).endedAt === null) {
            active = true;
            await engine.observe(caller, runId, 25);
          }
        } catch {}
      }
      if (!active) break;
      await delay(10);
    }
    const entry = services.get("@nexum-hub/browser");
    let extensionDisabled = !entry;
    if (entry) {
      try { extensionDisabled = (await services.disable("@nexum-hub/browser")).cleanup?.status === "disabled"; }
      catch { /* Still attempt every remaining owned cleanup below. */ }
    }
    const report = await resources
      .shutdown(new Error("The isolated native test fixture is closing."))
      .catch((error) => ({ error: String(error) }));
    if (report?.unconfirmed?.length)
      t.diagnostic(
        "Native test cleanup retained unconfirmed resource facts; no successful product shutdown was inferred.",
      );
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([closed, delay(4000)]);
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
        await closed;
      }
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await delay(0);
    store.close();
    if (!nativeConfig.keepNative)
      rmSync(root, { recursive: true, force: true });
    const cleanup = {
      extensionDisabled,
      unconfirmedResources: Array.isArray(report?.unconfirmed) ? report.unconfirmed.length : null,
      resourceShutdownFailed: !!report?.error,
      primaryChromeClosed: !child || child.exitCode !== null || child.signalCode !== null,
      fixtureHttpClosed: !server.listening,
      privateRootRemoved: !existsSync(root),
    };
    await options.onCleanup?.(cleanup);
    if (options.strictCleanup) assert.ok(cleanup.extensionDisabled && cleanup.unconfirmedResources === 0 &&
      !cleanup.resourceShutdownFailed && cleanup.primaryChromeClosed && cleanup.fixtureHttpClosed && cleanup.privateRootRemoved,
    "The isolated installation retained unconfirmed final cleanup.");
  });
  await services.enable("@nexum-hub/browser");
  const preparedExtension = path.join(work, ".nexum-browser", "extension"),
    extension = options.publicBootstrap ? path.join(root, "public-extension") : preparedExtension;
  if (options.publicBootstrap) {
    // The general-purpose public package is an independent distribution copy.
    // Later private installation refreshes must not rewrite this product form.
    cpSync(preparedExtension, extension, { recursive: true });
    writeFileSync(path.join(extension, "nexum-agent-bootstrap.json"), '{"version":1,"kind":"unconfigured"}\n', { mode: 0o600 });
  }
  for (const name of readdirSync(extension)) {
    if (!name.endsWith(".js") || name === "profile.js") continue;
    assert.deepEqual(
      readFileSync(path.join(extension, name)),
      readFileSync(name === "axe-core.js"
        ? path.join(packageRoot, "node_modules", "axe-core", "axe.min.js")
        : path.join(packageRoot, "browser-extension", name)),
      `The native fixture would run stale ${name}; rebuild the browser package before acceptance.`,
    );
  }
  // Test setup may adjust only this fixture's private installation copy before
  // Chrome reads it. Business operations still use the existing Core runner.
  await options.beforeFirstLaunch?.({ root, work, packageRoot, extension, base });
  child = spawn(
    binary,
    [
      `--user-data-dir=${userData}`,
      `--load-extension=${extension}`,
      `--disable-extensions-except=${extension}`,
      ...(nativeConfig.headful
        ? []
        : ["--headless=new"]),
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-sync",
      "--use-mock-keychain",
      "--password-store=basic",
      // Chrome 158's enable-webmcp-testing flag maps to blink::features::kWebMCP.
      // Opt-in only for native experimental conformance; stock baselines omit it.
      ...(nativeConfig.webmcpTesting
        ? ["--enable-features=WebMCP"]
        : []),
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--enable-logging=stderr",
      base,
    ],
    {
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe"],
      // Chrome's --user-data-dir is the browser-profile boundary. On Windows,
      // retain the real native Known Folder environment instead of fabricating
      // USERPROFILE while LOCALAPPDATA and the current user token still differ.
      env:
        process.platform === "win32"
          ? process.env
          : { ...process.env, HOME: home, USERPROFILE: home,
              ...(privateTrust ? { XDG_DATA_HOME: privateTrust.dataHome } : {}) },
    },
  );
  closed = once(child, "close");
  child.stderr.on("data", (data) => {
    stderr = (stderr + data.toString()).slice(-65536);
  });
  child.on("error", () => {});
  // Read-only failure/cleanup inspection of this fixture's own MV3 worker. Never
  // inspect a user profile or print journal keys, clipboard values or page data.
  const cleanupFacts = async ({ visualTabId } = {}) => {
    let socket;
    try {
      let visualQuery = "";
      if (visualTabId !== undefined) {
        const tabId = Number(visualTabId);
        assert.ok(
          /^\d+$/.test(String(visualTabId)) && Number.isSafeInteger(tabId),
          "The fixture visual target must be an actual numeric tab ID.",
        );
        visualQuery = `result.visual=(await chrome.scripting.executeScript({target:{tabId:${tabId}},world:'ISOLATED',func:()=>{const visual=globalThis[Symbol.for('nexum.browser.visual.v1')],position=visual?.current??visual?.pinned;return {closed:visual?.closed?.size??null,hasCurrent:!!visual?.current,position:position?{x:position.x,y:position.y}:null,timeline:position?.timeline??[]};}}))[0]?.result??null;`;
      }
      const port = stderr.match(
        /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/,
      )?.[1];
      assert.ok(port, "The fixture's own DevTools endpoint is missing.");
      const manifest = JSON.parse(
        readFileSync(path.join(extension, "manifest.json"), "utf8"),
      );
      const expectedId = extensionId(manifest.key);
      const targets = await (
        await fetch(`http://127.0.0.1:${port}/json/list`, {
          signal: AbortSignal.timeout(2000),
        })
      ).json();
      const worker = targets.find(
        (item) =>
          item.type === "service_worker" &&
          item.url === `chrome-extension://${expectedId}/worker.js`,
      );
      assert.ok(worker, "The fixture's exact MV3 worker is unavailable.");
      socket = new WebSocket(worker.webSocketDebuggerUrl);
      socket.on("error", () => {});
      await once(socket, "open", { signal: AbortSignal.timeout(2000) });
      // DevTools can publish unsolicited events before the command reply.
      // Subscribe before sending and correlate by request id rather than
      // mistaking the first native message for our failure diagnostic.
      const replies = on(socket, "message", {
        signal: AbortSignal.timeout(2000),
      });
      try {
        socket.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: {
              expression: `(async()=>{const state=await chrome.storage.session.get(['nexumOwnedControls','nexumClosedLeases','nexumVisualMarkers']),targets=await chrome.debugger.getTargets();const result={id:chrome.runtime.id,owned:(state.nexumOwnedControls??[]).map(item=>({tabId:item.tabId,runId:item.runId,attached:targets.some(target=>target.tabId===item.tabId&&target.attached),keys:item.keys?.length??0,buttons:item.buttons?.length??0,streams:item.streams?.length??0,viewport:item.viewport,attachmentIntent:item.attachmentIntent})),closedReceipts:state.nexumClosedLeases?.length??0,visualMarkers:state.nexumVisualMarkers?.length??0};${visualQuery}return result;})()`,
              awaitPromise: true,
              returnByValue: true,
            },
          }),
        );
        for await (const [bytes] of replies) {
          const reply = JSON.parse(bytes);
          if (reply.id !== 1) continue;
          assert.equal(reply.result?.result?.value?.id, expectedId);
          return reply.result.result.value;
        }
      } finally {
        await replies.return();
      }
    } catch (error) {
      return { unavailable: String(error.message) };
    } finally {
      socket?.terminate();
    }
  };
  let fixtureBrowserId;
  const start = async (script, input = {}, options = {}) => {
    const view = await engine.start(caller, {
      contextId: context.contextId,
      script,
      input: {
        ...input,
        ...(fixtureBrowserId && !options.scriptName ? { fixtureBrowserId } : {}),
      },
      waitMs: 0,
      timeoutMs: 60000,
      ...options,
    });
    runs.add(view.run.runId);
    return view;
  };
  const settleRun = async (script, input = {}, options = {}) => {
    let result = await start(
      `try { ${script} } catch(error) { return {nativeFailure:{code:error.code??"native_error",message:String(error.message)}}; }`,
      input,
      { waitMs: 1000, ...options },
    );
    const until = Date.now() + (options.timeoutMs ?? 60000) + 5000;
    while (result.run.endedAt === null) {
      if (Date.now() >= until)
        assert.fail(
          `native run failed to settle: ${JSON.stringify({ run: result.run, operations: result.operations, connectionDiagnostics, nativeCleanup: await cleanupFacts() })}; stderr=${stderr.slice(-4096)}`,
        );
      result = await engine.observe(caller, result.run.runId, 50);
    }
    recordRun(result);
    if (result.run.status !== "succeeded" || result.result?.data?.nativeFailure !== undefined) {
      try { retainNativeFailureDiagnostics(root, result, coverage); }
      catch { t.diagnostic("Native failure diagnostics could not be retained; the original failure and cleanup remain authoritative."); }
    }
    return result;
  };
  const run = async (script, input = {}, options = {}) => {
    const result = await settleRun(script, input, options);
    assert.equal(
      result.run.status,
      "succeeded",
      `${JSON.stringify(result.run.error)}; stderr=${stderr.slice(-4096)}`,
    );
    assert.equal(
      result.result?.data?.nativeFailure,
      undefined,
      JSON.stringify({
        failure: result.result?.data?.nativeFailure,
        operations: result.operations,
        stderr: stderr.slice(-4096),
        connectionDiagnostics,
      }),
    );
    return result;
  };
  const deadline = Date.now() + 30000;
  let lastStartupProbe;
  const retainStartupTimeout = async ({ lastProbe, signal }) => {
    // Record this before any Inspector request: even a hung/unavailable Worker
    // cannot erase the original last probe and bounded protocol diagnostics.
    coverage({ kind: "startupTimeout", code: "NATIVE_STARTUP_TIMEOUT",
      fixtureAgentId: store.binding.agentId, ...nativeStartupTimeoutFacts(lastProbe, connectionDiagnostics),
      publicConnection: { status: "unknown", reason: "public-query-requires-popup-or-options", actualLocalEndpoint: null, connectedAgentId: null },
    });
    let socket;
    const facts = { kind: "startupWorkerDiagnostics", status: "unavailable", inspectorEndpoint: null,
      nativeTargets: [], worker: { status: "unknown" } };
    try {
      const port = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      assert.ok(port && Number(port) <= 65535);
      facts.inspectorEndpoint = `http://127.0.0.1:${port}`;
      const manifest = JSON.parse(readFileSync(path.join(extension, "manifest.json"), "utf8"));
      const expectedId = extensionId(manifest.key), workerUrl = `chrome-extension://${expectedId}/worker.js`;
      const targets = await (await fetch(`${facts.inspectorEndpoint}/json/list`, { signal })).json();
      assert.ok(Array.isArray(targets));
      facts.nativeTargets = targets.slice(0, 32).map(target => ({
        type: ["page", "service_worker", "background_page", "other"].includes(target.type) ? target.type : "other",
        ownExtension: target.url === workerUrl, fixturePage: target.url === base,
      }));
      const worker = targets.find(target => target.type === "service_worker" && target.url === workerUrl);
      assert.ok(worker);
      const endpoint = new URL(worker.webSocketDebuggerUrl);
      assert.ok(endpoint.protocol === "ws:" && endpoint.hostname === "127.0.0.1" && endpoint.port === port &&
        !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash);
      socket = new WebSocket(endpoint);
      socket.on("error", () => {});
      await once(socket, "open", { signal });
      const replies = on(socket, "message", { signal });
      try {
        socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {
          expression: `(async()=>{const local=await chrome.storage.local.get(['nexumBrowserProfileId','nexumConnectionSettings']),session=await chrome.storage.session.get(['nexumBrowserSessionId','nexumConnectionScope','nexumOwnedControls','nexumClosedLeases','nexumVisualMarkers']);return {id:chrome.runtime.id,storage:(${nativeStorageDiagnosticFacts.toString()})(local,session),permission:await navigator.permissions.query({name:'loopback-network'}).then(value=>['granted','denied','prompt'].includes(value.state)?value.state:'unknown').catch(()=>'unavailable')};})()`,
          awaitPromise: true, returnByValue: true,
        } }));
        for await (const [bytes] of replies) {
          const reply = JSON.parse(bytes);
          if (reply.id !== 1) continue;
          const value = reply.result?.result?.value;
          assert.equal(value?.id, expectedId);
          facts.worker = { status: "observed", storage: value.storage,
            loopbackPermission: ["granted", "denied", "prompt", "unknown", "unavailable"].includes(value.permission) ? value.permission : "unknown" };
          facts.status = "observed";
          break;
        }
      } finally { await replies.return(); }
    } catch {
      facts.status = signal.aborted ? "diagnostic-timeout" : "unavailable";
    } finally {
      socket?.terminate();
      coverage(facts);
    }
  };
  while (true) {
    const probe = await runNativeStartupProbe(settleRun, {
      base,
      deadline,
      lastProbe: lastStartupProbe,
      onProbe(view) { lastStartupProbe = view; },
      onTimeout: retainStartupTimeout,
      onMismatch(view) {
        coverage({ kind: "startupProbeFailure", runId: view.run.runId, failure: view.run.error ?? view.result?.data?.nativeFailure, operations: view.operations });
      },
    });
    assert.ok(
      probe.result.data.matches.length <= 1,
      "The owned native fixture page appeared in more than one browser.",
    );
    if (probe.result.data.matches.length === 1) {
      fixtureBrowserId = probe.result.data.matches[0].browserId;
      const metadata = probe.result.data.browsers.find(peer => peer.id === fixtureBrowserId)?.metadata;
      if (nativeConfig.coverageDir) {
        const port = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
        assert.ok(port, "The isolated browser's version endpoint must be available for native evidence.");
        const nativeVersion = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).json();
        const profileSource = readFileSync(path.join(extension, "profile.js"), "utf8");
        const revision = profileSource.match(/assetRevision\s*=\s*"([a-f0-9]{64})"/)?.[1];
        assert.ok(revision, "The staged native extension revision must be recorded.");
        coverage({ kind: "browser", browserVersion: nativeVersion.Browser, extensionVersion: metadata?.extensionVersion ?? "unknown", assetRevision: revision });
      }
      t.diagnostic(
        JSON.stringify({
          nativeFixture: true,
          observedPeers: probe.result.data.browsers.length,
          ownedMatches: probe.result.data.matches.length,
        }),
      );
      break;
    }
    assert.equal(child.exitCode, null, `isolated browser exited: ${stderr}`);
    // Re-enter the probe at the same deadline so every timeout uses the same
    // diagnostic path, including an empty-peer probe that ended just before it.
    await delay(Math.max(0, Math.min(100, deadline - Date.now())));
  }

  const restartWorker = async () => {
    const port = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    assert.ok(port, "The isolated browser's DevTools endpoint is unavailable.");
    const manifest = JSON.parse(readFileSync(path.join(extension, "manifest.json"), "utf8"));
    const workerUrl = `chrome-extension://${extensionId(manifest.key)}/worker.js`;
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
    const page = targets.find(item => item.type === "page" && item.url?.startsWith(base));
    assert.ok(page, "The isolated fixture page is unavailable.");
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    socket.on("error", () => {});
    const versions = new Map(), pending = new Map();
    let serial = 0;
    socket.on("message", bytes => {
      const message = JSON.parse(bytes);
      if (message.method === "ServiceWorker.workerVersionUpdated") {
        for (const version of message.params.versions) versions.set(version.versionId, version);
      }
      if (pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    });
    const command = async (method, params = {}) => {
      const id = ++serial;
      const reply = new Promise(resolve => pending.set(id, resolve));
      socket.send(JSON.stringify({ id, method, params }));
      const value = await Promise.race([reply, delay(3000).then(() => { throw Error(`The isolated Worker command ${method} timed out.`); })]);
      assert.equal(value.error, undefined, JSON.stringify(value.error));
      return value.result;
    };
    try {
      await once(socket, "open", { signal: AbortSignal.timeout(2000) });
      await command("ServiceWorker.enable");
      const until = Date.now() + 3000;
      let version;
      while (Date.now() < until) {
        version = [...versions.values()].find(value => value.scriptURL === workerUrl && value.runningStatus === "running");
        if (version) break;
        await delay(25);
      }
      assert.ok(version, "CDP did not expose the isolated extension's actual Service Worker version.");
      await command("ServiceWorker.stopWorker", { versionId: version.versionId });
      await command("ServiceWorker.startWorker", { scopeURL: workerUrl.slice(0, -"worker.js".length) });
    } finally {
      socket.terminate();
    }
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const probe = await run(nativeRestartProbeCode, { base });
      if (probe.result.data) {
        fixtureBrowserId = probe.result.data;
        return fixtureBrowserId;
      }
      await delay(100);
    }
    assert.fail("The isolated extension did not reconnect after Worker restart.");
  };
  return {
    root,
    work,
    base,
    extension,
    get browserId() { return fixtureBrowserId; },
    get processId() { return child.pid; },
    restartWorker,
    async restartInstallation() {
      for (const runId of runs)
        assert.notEqual(store.getRun(runId).endedAt, null, "Only an idle owned installation may restart.");
      const stopped = await services.disable("@nexum-hub/browser");
      assert.equal(stopped.cleanup?.status, "disabled", "Old fixture channels must confirm closure before replacement.");
      const enabled = await services.enable("@nexum-hub/browser");
      assert.equal(enabled.status, "enabled");
      return { stopped: "disabled", enabled: "enabled" };
    },
    run,
    start,
    cancel: (runId) => engine.cancel(caller, runId),
    observe: async (runId, waitMs = 50) => recordRun(await engine.observe(caller, runId, waitMs)),
    input: (runId, waitId, input) =>
      engine.input(caller, {
        agentId: "browser-agent",
        runId,
        waitId,
        input,
        waitMs: 1000,
      }),
    encoder,
    resultScope,
    downloadBytes,
    cleanupFacts,
    visualDiagnostics: () => [...visualDiagnostics],
    async nativeDispatchSampler(marker) {
      const port = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      assert.ok(port, "BLOCKED: the owned Chrome Inspector endpoint is unavailable.");
      const manifest = JSON.parse(readFileSync(path.join(extension, "manifest.json"), "utf8"));
      return openNativeDispatchSampler({
        port,
        marker,
        workerUrl: `chrome-extension://${extensionId(manifest.key)}/worker.js`,
        async closeOwnedBrowser() {
          coverage({ kind: "nativeDispatchSampler", state: "unknown", ownedChromeCloseRequested: true });
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            await Promise.race([closed, delay(4000)]);
            if (child.exitCode === null && child.signalCode === null) {
              if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
              else child.kill("SIGKILL");
              await closed;
            }
          }
          coverage({ kind: "nativeDispatchSampler", state: "unknown", ownedChromeClosed: child.exitCode !== null || child.signalCode !== null });
          t.diagnostic("The test-only native API sampler could not confirm restoration; counts are unknown and only the owned test Chrome was closed.");
        },
      });
    },
    recordFeature(member, facts) {
      assert.ok(["virtualCursor", "taskTabGroup", "faviconActiveAndResult", "nativeDebuggerCancel", "followSessionTab"].includes(member));
      assert.ok(Object.values(facts).every(value => typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || typeof value === "string" && /^[A-Z_]+$/.test(value)));
      coverage({ kind: "feature", member, outcome: "observed", facts });
    },
    stderr: () => stderr,
  };
}
export const select = `const {createBrowserClient}=await import("@nexum-hub/browser");const client=createBrowserClient(browser);const selected=await client.browsers.get(context.input.fixtureBrowserId);const choices=await selected.tabs.list();const item=choices.find(item=>item.url===context.input.base);if(!item)throw new Error("The owned native test page was not discovered.");const tab=await selected.tabs.get(item.id);`;
