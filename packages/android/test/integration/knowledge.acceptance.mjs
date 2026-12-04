import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createAndroidCompanionClient,
  verifyState,
} from "../../dist/client/index.js";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";

// 业务验收只走公开 Local Client。ADB 仅用于配对 UI、UIAutomator 隐私回读和只读基线。
// 固定假值只留在本进程和自有测试控件中，不截图，不输出 Tree、路径、凭据或原始异常。
const fixtureApp = "com.nexum.mobile.testapp";
const companionApp = "com.nexum.mobile.companion";
const chromeApp = "com.android.chrome";
const settingsApp = "com.android.settings";
const ownService = `${companionApp}/${companionApp}.MobileAccessibilityService`;
const fakePassword = "Nexum_Fake_Only_5601";
const hiddenMarkers = [
  fakePassword,
  "NEXUM_TEST_ONLY_FAKE_PASSWORD_VALUE_56",
  "NEXUM_TEST_ONLY_FAKE_PASSWORD_HINT_56",
  "NEXUM_TEST_ONLY_FAKE_PASSWORD_LABEL_56",
];
const remoteContent = "# 自有测试 Activity\n\n仅供本次非敏感导航验收。\n";
const localContent = (appId) =>
  `# 本次用户覆盖\n\n当前 App 为 ${appId}，仅供本次非敏感导航验收。\n`;
const digest = (content) => createHash("sha256").update(content).digest("hex");
const nodes = (tree) => tree.flatMap((node) => [node, ...nodes(node.children)]);
const ownNode = (view, suffix) =>
  nodes(view.tree).find(
    (node) => node.resourceId === `${fixtureApp}:id/${suffix}`,
  );
const same = (a, b) => a.join("\n") === b.join("\n");
const checks = [];
const cleanupFailures = [];
const evidence = { bundled: [], local: [], credential: {}, memory: {} };
const sockets = new Set();
const allowedCodes = new Set([
  "forbidden",
  "MOBILE_ADB_FAILED",
  "MOBILE_ADB_UNAVAILABLE",
  "MOBILE_CANCELLED",
  "MOBILE_CAPABILITY_UNAVAILABLE",
  "MOBILE_CLOSE_FAILED",
  "MOBILE_COMPANION_PAIRING_REQUIRED",
  "MOBILE_CONNECTION_CLOSED",
  "MOBILE_CREDENTIAL_APP_MISMATCH",
  "MOBILE_CREDENTIAL_INPUT_FAILED",
  "MOBILE_DEADLINE_EXCEEDED",
  "MOBILE_FOCUS_REQUIRED",
  "MOBILE_INVALID_ARGUMENT",
  "MOBILE_PROTOCOL_ERROR",
  "MOBILE_UNSAFE_PATH",
]);
let operation = "initialization";
let failure;
let failureOperation;
let adb;
let adbSession;
let client;
let device;
let selected;
let serial;
let dataDirectory;
let cardsDirectory;
let credentialsDirectory;
let credentialFile;
let parkedCredentialFile;
let memoryDirectory;
let server;
let remoteUrl;
let remoteRequests = 0;
let unexpectedRemoteRequests = 0;
let remoteAllowed = true;
let credentialAllowed = true;
let credentialReadRequests = 0;
let credentialDenials = 0;
let allowedCardPath;
let cardPaths = new Set();
let unexpectedCardReads = 0;
let forwardsBefore;
let accessibilityBefore;
let listenersBefore;
let credentialMayExist = false;
let credentialCleared = false;
let clientDisposed = false;
let helperClosed = false;
let serverClosed = false;
let dataRemoved = false;
let forwardsRestored = false;
let accessibilityPreserved = false;
let listenersPreserved = false;
const safeError = (error, at) => ({
  operation: at,
  code: allowedCodes.has(error?.code) ? error.code : "ACCEPTANCE_FAILED",
  ...(["no_effect", "unknown", "confirmed"].includes(error?.effect)
    ? { effect: error.effect }
    : {}),
});
const context = () => ({
  deadline: Date.now() + 30_000,
  operationId: "phase56-knowledge-setup",
});
const deny = () => {
  throw Object.assign(new Error("Acceptance authorization denied"), {
    code: "forbidden",
  });
};
function authorize(target) {
  if (target.type === "connection") {
    if (
      target.access === `credentials.input.${fixtureApp}.password` &&
      !credentialAllowed
    ) {
      credentialDenials++;
      deny();
    }
    if (
      selected &&
      target.value !== selected.id &&
      !["android-adb", "android-companion"].includes(target.value)
    )
      deny();
    return;
  }
  if (target.type === "url") {
    if (target.value === remoteUrl) {
      if (!remoteAllowed || target.access !== "read") deny();
      return;
    }
    const url = new URL(target.value);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      !url.pathname.startsWith("/nexum-mobile/v1/") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      deny();
    return;
  }
  if (target.type === "path") {
    if (
      target.value === process.env.NEXUM_ANDROID_ADB &&
      target.access === "execute"
    )
      return;
    if (target.value.startsWith(`${cardsDirectory}${path.sep}`)) {
      cardPaths.add(target.value);
      if (target.value !== allowedCardPath || target.access !== "read") {
        unexpectedCardReads++;
        deny();
      }
      return;
    }
    if (target.value.startsWith(`${credentialsDirectory}${path.sep}`)) {
      credentialReadRequests++;
      if (
        target.value !== credentialFile ||
        !["credentials.read", "read"].includes(target.access)
      )
        deny();
      return;
    }
    const ownMemory = path.join(memoryDirectory, fixtureApp);
    if (
      target.value === memoryDirectory ||
      target.value === ownMemory ||
      (path.dirname(target.value) === ownMemory &&
        (/^knowledge-acceptance\.json$/.test(path.basename(target.value)) ||
          /^\.nexum-memory-[a-f0-9-]+\.tmp$/.test(path.basename(target.value))))
    )
      return;
    deny();
  }
  if (
    target.type !== "resource" ||
    ![fixtureApp, companionApp, chromeApp, settingsApp].some(
      (appId) => target.value === `android-app:${selected?.id}:${appId}`,
    )
  )
    deny();
}

async function forwards() {
  return (await adb.runner.run(["forward", "--list"], context()))
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).join(" "))
    .filter(Boolean)
    .sort();
}
async function services(key) {
  assert.ok(
    [
      "enabled_accessibility_services",
      "enabled_notification_listeners",
    ].includes(key),
  );
  const raw = (
    await adb.runner.shell(
      serial,
      ["settings", "get", "secure", key],
      context(),
    )
  )
    .toString()
    .trim();
  if (!raw || raw === "null") return [];
  return [...new Set(raw.split(":"))]
    .map((component) => {
      assert.ok(
        /^[A-Za-z][A-Za-z0-9_.]*\/\.?[A-Za-z][A-Za-z0-9_.$]*$/.test(component),
      );
      const [appId, name] = component.split("/");
      return `${appId}/${name.startsWith(".") ? appId : ""}${name}`;
    })
    .sort();
}
async function foreground(appId) {
  return verifyState(
    () => device.observe(),
    (view) => view.foregroundApp?.id === appId,
    context(),
    { timeoutMs: 10_000, intervalMs: 100 },
  );
}
async function launch(appId) {
  await device.apps.launch({ appId });
  return foreground(appId);
}
async function pair() {
  operation = "allow-only-own-pairing";
  await adb.runner.shell(
    serial,
    ["am", "start", "-W", "-n", `${companionApp}/.MainActivity`],
    context(),
    true,
  );
  await verifyState(
    (call) => adbSession.observe(call),
    (view) =>
      view.foregroundApp?.id === companionApp &&
      nodes(view.tree).some((node) => node.text === "允许配对" && node.visible),
    context(),
  );
  for (let attempt = 0; attempt < 4; attempt++) {
    const view = await adbSession.observe(context());
    assert.ok(view.foregroundApp?.id === companionApp);
    const buttons = nodes(view.tree).filter(
      (node) =>
        node.text === "允许配对" &&
        node.visible &&
        node.enabled &&
        node.clickable,
    );
    assert.ok(buttons.length === 1);
    try {
      const receipt = await adbSession.tapNode(
        { nodeId: buttons[0].id, observationId: view.observationId },
        context(),
      );
      assert.ok(receipt.status === "completed");
      return;
    } catch (error) {
      if (
        error.code !== "MOBILE_STALE_OBSERVATION" ||
        error.effect !== "no_effect" ||
        attempt === 3
      )
        throw error;
    }
  }
}
async function loadCard(appId, source, content) {
  await foreground(appId);
  allowedCardPath = path.join(cardsDirectory, `${appId}.md`);
  cardPaths = new Set();
  const card = await device.appCards.load();
  assert.ok(
    card?.appId === appId && card.source === source && card.untrusted === true,
  );
  assert.ok(typeof card.content === "string" && card.content.length > 0);
  assert.ok(card.revision === `sha256:${digest(card.content)}`);
  if (content !== undefined) assert.ok(card.content === content);
  assert.ok(cardPaths.size === 1 && cardPaths.has(allowedCardPath));
  assert.ok(unexpectedCardReads === 0);
  return card;
}
async function openFixture() {
  await device.apps.openDeepLink({
    appId: fixtureApp,
    uri: "nexum-test://fixture/verify",
  });
  await foreground(fixtureApp);
}
async function focusPassword() {
  await device.ui.scrollUntil({
    resourceId: `${fixtureApp}:id/fixture_password_input`,
    direction: "down",
    maxScrolls: 6,
    timeoutMs: 15_000,
  });
  for (let attempt = 0; attempt < 4; attempt++) {
    const target = await device.ui.find({
      resourceId: `${fixtureApp}:id/fixture_password_input`,
    });
    assert.ok(target.node.editable && target.node.password === true);
    try {
      const receipt = await device.ui.tapNode(target);
      assert.ok(receipt.status === "completed");
      break;
    } catch (error) {
      if (
        error.code !== "MOBILE_STALE_OBSERVATION" ||
        error.effect !== "no_effect" ||
        attempt === 3
      )
        throw error;
    }
  }
  await verifyState(
    () => device.observe(),
    (view) =>
      view.foregroundApp?.id === fixtureApp &&
      ownNode(view, "fixture_password_input")?.focused === true,
    context(),
  );
}
const passwordLength = (view) => {
  const text = ownNode(view, "fixture_password_length")?.text;
  const match = /^Password length: (\d+)$/.exec(text ?? "");
  return match ? Number(match[1]) : undefined;
};
async function lengthIs(expected) {
  const view = await verifyState(
    () => device.observe(),
    (view) =>
      view.foregroundApp?.id === fixtureApp &&
      passwordLength(view) === expected,
    context(),
    { timeoutMs: 8000, intervalMs: 100 },
  );
  return passwordLength(view);
}
function assertPrivate(view, source) {
  assert.ok(
    view.foregroundApp?.id === fixtureApp && view.coverage.source === source,
  );
  const input = ownNode(view, "fixture_password_input");
  assert.ok(input?.editable && input.password === true);
  const serialized = JSON.stringify(view);
  assert.ok(hiddenMarkers.every((marker) => !serialized.includes(marker)));
}
async function expectRejected(call, expectedCode) {
  let rejected;
  try {
    await call();
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected && rejected.code === expectedCode);
  const serialized = JSON.stringify({
    code: rejected.code,
    message: rejected.message,
    effect: rejected.effect,
  });
  assert.ok(hiddenMarkers.every((marker) => !serialized.includes(marker)));
  assert.ok(rejected.effect === undefined || rejected.effect === "no_effect");
  return rejected;
}

try {
  const adbPath = process.env.NEXUM_ANDROID_ADB;
  assert.ok(adbPath && path.isAbsolute(adbPath));
  const timeoutMs = Number(process.env.NEXUM_ANDROID_TIMEOUT_MS ?? 300_000);
  assert.ok(
    Number.isSafeInteger(timeoutMs) &&
      timeoutMs >= 30_000 &&
      timeoutMs <= 600_000,
  );
  adb = new AndroidAdbDriver({ adbPath });
  dataDirectory = await realpath(
    await mkdtemp(path.join(tmpdir(), "nexum-android-knowledge-")),
  );
  await chmod(dataDirectory, 0o700);
  cardsDirectory = path.join(dataDirectory, "app-cards");
  credentialsDirectory = path.join(dataDirectory, "credentials");
  memoryDirectory = path.join(dataDirectory, "memory");
  for (const directory of [cardsDirectory, credentialsDirectory])
    await mkdir(directory, { mode: 0o700 });
  credentialFile = path.join(credentialsDirectory, `${fixtureApp}.json`);
  parkedCredentialFile = path.join(
    credentialsDirectory,
    ".acceptance-parked.json",
  );
  await writeFile(
    credentialFile,
    JSON.stringify({
      schemaVersion: 1,
      appId: fixtureApp,
      fields: { password: fakePassword },
    }),
    { flag: "wx", mode: 0o600 },
  );
  assert.ok(((await stat(credentialFile)).mode & 0o777) === 0o600);
  server = createServer((request, response) => {
    remoteRequests++;
    if (request.method !== "GET" || request.url !== "/fixture-card.md") {
      unexpectedRemoteRequests++;
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Length": Buffer.byteLength(remoteContent),
      Connection: "close",
    });
    response.end(remoteContent);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  remoteUrl = `http://127.0.0.1:${address.port}/fixture-card.md`;
  client = createAndroidCompanionClient({
    adbPath,
    dataDirectory,
    appCards: { remoteCards: { [fixtureApp]: remoteUrl } },
    context: {
      operationId: "phase56-knowledge-acceptance",
      deadline: Date.now() + timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
      authorize,
    },
  });
  operation = "discover-and-capture-read-only-baselines";
  const devices = (await client.devices.discover()).filter(
    (item) => item.status === "online",
  );
  selected = process.env.NEXUM_ANDROID_DEVICE_ID
    ? devices.find((item) => item.id === process.env.NEXUM_ANDROID_DEVICE_ID)
    : devices.length === 1
      ? devices[0]
      : undefined;
  assert.ok(selected);
  serial = deviceSerial(selected.id);
  forwardsBefore = await forwards();
  accessibilityBefore = await services("enabled_accessibility_services");
  listenersBefore = await services("enabled_notification_listeners");
  assert.ok(accessibilityBefore.includes(ownService));
  adbSession = await adb.connect({ deviceId: selected.id }, context());
  await pair();
  operation = "connect-public-local-companion";
  device = await client.devices.connect({
    deviceId: selected.id,
    driverId: "android-companion",
  });
  checks.push("public-local-companion-connected");

  for (const [appId, heading] of [
    [chromeApp, "# Chrome · Android"],
    [settingsApp, "# 系统设置 · Android"],
  ]) {
    operation = "bundled-card-real-foreground";
    await launch(appId);
    const card = await loadCard(appId, "bundled");
    assert.ok(card.content.startsWith(heading) && remoteRequests === 0);
    evidence.bundled.push({
      foregroundMatched: true,
      bundled: true,
      untrusted: true,
      revision: card.revision,
    });
    checks.push(
      appId === chromeApp
        ? "real-chrome-bundled-card"
        : "real-settings-bundled-card",
    );
  }
  for (const appId of [chromeApp, settingsApp])
    await writeFile(
      path.join(cardsDirectory, `${appId}.md`),
      localContent(appId),
      { flag: "wx", mode: 0o600 },
    );
  for (const appId of [chromeApp, settingsApp]) {
    operation = "current-exact-local-card-override";
    await launch(appId);
    const card = await loadCard(appId, "local", localContent(appId));
    assert.ok(remoteRequests === 0);
    evidence.local.push({
      foregroundMatched: true,
      localOverride: true,
      exactCardReadCount: cardPaths.size,
      untrusted: true,
      revision: card.revision,
    });
    checks.push(
      appId === chromeApp
        ? "chrome-exact-current-local-override"
        : "settings-exact-current-local-override",
    );
  }

  operation = "explicit-loopback-card-request";
  await openFixture();
  const remote = await loadCard(fixtureApp, "remote", remoteContent);
  assert.ok(
    remote.sourceUrl === remoteUrl &&
      remoteRequests === 1 &&
      unexpectedRemoteRequests === 0,
  );
  checks.push("explicit-loopback-remote-current-app-card");
  operation = "revoked-remote-url-before-request";
  remoteAllowed = false;
  const requestsBefore = remoteRequests;
  await expectRejected(() => device.appCards.load(), "forbidden");
  assert.ok(remoteRequests === requestsBefore);
  remoteAllowed = true;
  checks.push("remote-url-revocation-no-additional-request");

  operation = "wrong-app-before-credential-file-read";
  await launch(settingsApp);
  await rename(credentialFile, parkedCredentialFile);
  const readsBeforeMismatch = credentialReadRequests;
  try {
    await expectRejected(
      () =>
        device.credentials.inputField({
          appId: fixtureApp,
          credentialsPath: credentialFile,
          field: "password",
        }),
      "MOBILE_CREDENTIAL_APP_MISMATCH",
    );
    assert.ok(credentialReadRequests === readsBeforeMismatch);
  } finally {
    await rename(parkedCredentialFile, credentialFile);
  }
  checks.push("wrong-app-rejected-before-missing-credential-file-read");

  operation = "open-own-password-fixture";
  await device.apps.stop({ appId: fixtureApp });
  await openFixture();
  await focusPassword();
  const initialView = await device.observe();
  const initialLength = passwordLength(initialView);
  assert.ok(
    Number.isSafeInteger(initialLength) &&
      initialLength > 0 &&
      initialLength !== fakePassword.length,
  );
  assertPrivate(initialView, "android-accessibility");
  checks.push("real-password-focus-and-independent-length-baseline");
  operation = "public-path-only-credential-input";
  credentialMayExist = true;
  const receipt = await device.credentials.inputField({
    appId: fixtureApp,
    credentialsPath: credentialFile,
    field: "password",
  });
  assert.ok(receipt.status === "completed");
  assert.ok(
    same(Object.keys(receipt).sort(), ["appId", "effect", "field", "status"]),
  );
  assert.ok(!JSON.stringify(receipt).includes(fakePassword));
  assert.ok(credentialReadRequests > readsBeforeMismatch);
  const actualLength = await lengthIs(fakePassword.length);
  evidence.credential = {
    replaced: true,
    initialLength,
    expectedLength: fakePassword.length,
    actualLength,
    publicReceiptHasOnlyStatus: true,
  };
  checks.push("credential-replacement-verified-through-nonsensitive-length");
  operation = "native-ax-and-uia-password-redaction";
  assertPrivate(await device.observe(), "android-accessibility");
  assertPrivate(await adbSession.observe(context()), "uiautomator");
  checks.push("real-ax-uia-and-public-receipt-never-expose-fake-value");

  operation = "revoked-credential-target-no-input";
  const readsBeforeRevocation = credentialReadRequests;
  credentialAllowed = false;
  await expectRejected(
    () =>
      device.credentials.inputField({
        appId: fixtureApp,
        credentialsPath: credentialFile,
        field: "password",
      }),
    "forbidden",
  );
  assert.ok(
    credentialReadRequests === readsBeforeRevocation && credentialDenials === 1,
  );
  assert.ok((await lengthIs(fakePassword.length)) === actualLength);
  credentialAllowed = true;
  checks.push("revoked-credential-target-no-file-read-and-length-unchanged");

  operation = "verified-nonsensitive-own-memory";
  const memory = {
    appId: fixtureApp,
    key: "knowledge-acceptance",
    summary: "自有测试输入框的长度已由独立只读标签回读核实。",
    verified: true,
    sensitivity: "non-sensitive",
  };
  const saved = await client.memory.save(memory);
  assert.ok(
    saved.verified === true &&
      saved.sensitivity === "non-sensitive" &&
      saved.summary === memory.summary,
  );
  const retained = await client.memory.list({ appId: fixtureApp });
  assert.ok(
    retained.length === 1 &&
      retained[0].key === memory.key &&
      retained[0].summary === memory.summary,
  );
  assert.ok(!JSON.stringify(retained).includes(fakePassword));
  assert.ok(
    (await client.memory.remove({ appId: fixtureApp, key: memory.key }))
      .removed === true,
  );
  assert.ok((await client.memory.list({ appId: fixtureApp })).length === 0);
  evidence.memory = {
    saved: true,
    listed: true,
    removed: true,
    onlyNonSensitiveOwnSummary: true,
  };
  checks.push("own-nonsensitive-memory-save-list-remove");
} catch (error) {
  failure = error;
  failureOperation = operation;
} finally {
  credentialAllowed = true;
  remoteAllowed = true;
  if (credentialMayExist && device) {
    try {
      operation = "cleanup-own-fake-password";
      await openFixture();
      await focusPassword();
      const receipt = await device.actions.clearInput();
      assert.ok(receipt.status === "completed");
      credentialCleared = (await lengthIs(0)) === 0;
      assert.ok(credentialCleared);
      checks.push("own-fake-password-cleared-and-length-zero");
    } catch (error) {
      cleanupFailures.push(safeError(error, "clear-own-fixture-password"));
    }
  }
  if (client) {
    try {
      await client.dispose();
      clientDisposed = true;
    } catch (error) {
      cleanupFailures.push(safeError(error, "dispose-public-local-client"));
    }
  }
  if (adbSession) {
    try {
      await adbSession.close();
      await adbSession.closed;
      helperClosed = true;
    } catch (error) {
      cleanupFailures.push(safeError(error, "close-adb-ui-helper"));
    }
  }
  if (accessibilityBefore && listenersBefore) {
    try {
      accessibilityPreserved = same(
        await services("enabled_accessibility_services"),
        accessibilityBefore,
      );
      listenersPreserved = same(
        await services("enabled_notification_listeners"),
        listenersBefore,
      );
      assert.ok(accessibilityPreserved && listenersPreserved);
      checks.push("complete-accessibility-and-listener-baselines-unchanged");
    } catch (error) {
      cleanupFailures.push(
        safeError(error, "verify-complete-service-baselines"),
      );
    }
  }
  if (forwardsBefore) {
    try {
      forwardsRestored = same(await forwards(), forwardsBefore);
      assert.ok(forwardsRestored);
      checks.push("exact-forward-baseline-restored");
    } catch (error) {
      cleanupFailures.push(safeError(error, "verify-forward-baseline"));
    }
  }
  if (server) {
    try {
      if (server.listening) {
        const closed = new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        server.closeAllConnections();
        await closed;
      }
      for (const socket of sockets) socket.destroy();
      assert.ok(!server.listening);
      serverClosed = true;
      checks.push("own-loopback-server-closed");
    } catch (error) {
      cleanupFailures.push(safeError(error, "close-own-loopback-server"));
    }
  }
  if (dataDirectory) {
    try {
      await rm(dataDirectory, { recursive: true, force: true });
      dataRemoved = await stat(dataDirectory).then(
        () => false,
        (error) => error.code === "ENOENT",
      );
      assert.ok(dataRemoved);
      checks.push("own-temporary-cards-credentials-memory-removed");
    } catch (error) {
      cleanupFailures.push(safeError(error, "remove-own-temporary-data"));
    }
  }
}
const passed =
  !failure &&
  cleanupFailures.length === 0 &&
  credentialCleared &&
  clientDisposed &&
  helperClosed &&
  serverClosed &&
  dataRemoved &&
  forwardsRestored &&
  accessibilityPreserved &&
  listenersPreserved;
console[passed ? "log" : "error"](
  JSON.stringify({
    acceptance: "public-local-real-android-knowledge-and-credential",
    checks,
    evidence,
    remote: {
      requests: remoteRequests,
      unexpectedRequests: unexpectedRemoteRequests,
      serverClosed,
    },
    cleanup: {
      credentialCleared,
      clientDisposed,
      helperClosed,
      dataRemoved,
      forwardsRestored,
      accessibilityPreserved,
      listenersPreserved,
      failures: cleanupFailures,
    },
    ...(failure ? { failure: safeError(failure, failureOperation) } : {}),
    passed,
  }),
);
if (!passed)
  throw new Error(
    "Knowledge acceptance failed; inspect only the sanitized result above",
  );
