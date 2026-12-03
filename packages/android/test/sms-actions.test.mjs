import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, symlink, link, realpath } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { inspect } from "node:util";
import { pathToFileURL } from "node:url";
const location = process.env.NEXUM_ANDROID_SMS_TEST_DIST
  ? pathToFileURL(
      path.join(process.env.NEXUM_ANDROID_SMS_TEST_DIST, "sms/actions.js"),
    )
  : new URL("../dist/sms/actions.js", import.meta.url);
const { AndroidSmsService, smsActionDigest } = await import(location.href);
const marker = "fictional-private-sms-body";
const secret = {
  schemaVersion: 1,
  purpose: "sms-send",
  recipient: "+12025550101",
  message: marker,
};
function capability() {
  return {
    schemaVersion: 1,
    observedAt: 1_800_000_000_000,
    source: "android-native",
    gatewayEnabled: true,
    hardware: {
      messaging: true,
      subscriptions: true,
      detection: "android-feature",
    },
    permissions: { send: true, read: true, receive: true, phoneState: true },
    subscriptions: {
      status: "available",
      items: [{ id: 7, simSlot: 0 }],
      defaultSmsSubscriptionId: 7,
    },
    confirmation: {
      mode: "android-device-auth",
      deviceSecure: true,
      authenticatorStatus: "available",
      automationProtectionReady: true,
    },
  };
}
function peer(options = {}) {
  const closure = Promise.withResolvers();
  const calls = [];
  let prepared,
    committed = false,
    cancelled = false,
    probes = 0;
  const raw = capability();
  const record = (name, input, context) =>
    calls.push({
      name,
      input: structuredClone(input),
      operationId: context?.operationId,
    });
  const result = () => ({
    schemaVersion: 1,
    messages: [
      {
        id: "42",
        box: "inbox",
        date: 1_800_000_000_000,
        read: false,
        address: secret.recipient,
        body: marker,
      },
    ],
    nextBeforeId: null,
  });
  const session = {
    device: { id: "unit-sms-device" },
    closed: closure.promise,
    async smsCapabilities() {
      probes++;
      return structuredClone(raw);
    },
    async smsPrepare(input, context) {
      record("prepare", input, context);
      prepared = structuredClone(input);
      if (options.prepare) return options.prepare(input, context);
      return {
        nonce: input.nonce,
        action: input.action,
        state: options.pending ? "prepared" : "approved",
        expiresInMs: 119_000,
      };
    },
    async smsOperationStatus(input, context) {
      record("operation.status", input, context);
      if (options.status) return options.status(input, context, prepared);
      return {
        nonce: input.nonce,
        action: prepared.action,
        state: "approved",
        expiresInMs: 118_000,
      };
    },
    async smsConsume(input, context) {
      record("consume", input, context);
      committed = true;
      if (options.consume) return options.consume(input, context, prepared);
      return {
        nonce: input.nonce,
        action: prepared.action,
        state: prepared.action === "send" ? "dispatch_committed" : "completed",
        dispatchCommitted: true,
        ...(prepared.action === "send"
          ? { messageId: input.nonce, partCount: 1, effect: "unknown" }
          : { result: result() }),
      };
    },
    async smsCancel(input, context) {
      record("cancel", input, context);
      if (options.cancel)
        return options.cancel(input, context, { committed, prepared });
      cancelled = true;
      return {
        nonce: input.nonce,
        state: committed
          ? prepared.action === "send"
            ? "dispatch_committed"
            : "completed"
          : "cancelled",
        dispatchCommitted: committed,
      };
    },
    async smsStatus(input, context) {
      record("status", input, context);
      return {
        messageId: input.messageId,
        action: "send",
        state: "sent",
        dispatchCommitted: true,
        partCount: 1,
        sentPartCount: 1,
        failedPartCount: 0,
        deliveryReportCount: 0,
        createdAt: 1000,
        updatedAt: 2000,
        privateMessage: marker,
        privateRecipient: secret.recipient,
      };
    },
  };
  return {
    session,
    calls,
    raw,
    close: closure.resolve,
    result,
    get probes() {
      return probes;
    },
    get prepared() {
      return prepared;
    },
    get cancelled() {
      return cancelled;
    },
  };
}
async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nexum-sms-node-unit-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "sms", "credentials"), { recursive: true });
  const file = path.join(root, "sms", "credentials", "sample.json");
  await writeFile(file, JSON.stringify(secret));
  const target = peer(options),
    service = new AndroidSmsService(root),
    targets = [];
  t.after(async () => {
    target.close();
    await service.dispose();
  });
  const context = {
    operationId: "unit_sms_operation",
    authorize: (value) => targets.push(value),
  };
  return {
    root,
    file,
    target,
    service,
    context,
    targets,
    send: () =>
      service.send(
        target.session,
        { credentialRef: "sample", subscriptionId: 7 },
        context,
      ),
  };
}
function count(target, name) {
  return target.calls.filter((call) => call.name === name).length;
}
function safeFailure(error, code, effect) {
  assert.equal(error.code, code);
  assert.equal(error.effect, effect);
  assert.doesNotMatch(JSON.stringify(error), new RegExp(marker));
  assert.doesNotMatch(inspect(error), new RegExp(marker));
  assert.equal(error.cause, undefined);
  return true;
}
test("SMS controlled-peer send freezes one exact payload, current operation and unknown receipt", async (t) => {
  const f = await fixture(t);
  let registration;
  const receipt = await f.service.send(
    f.target.session,
    { credentialRef: "sample", subscriptionId: 7 },
    f.context,
    async (resource) => {
      registration = resource;
      assert.equal(count(f.target, "prepare"), 0);
      await writeFile(
        f.file,
        JSON.stringify({ ...secret, message: "changed-after-reference-read" }),
      );
    },
  );
  assert.equal(receipt.effect, "unknown");
  assert.equal(receipt.dispatchCommitted, true);
  assert.equal(receipt.messageId, f.target.prepared.nonce);
  assert.equal(f.target.prepared.message, marker);
  assert.equal(f.target.prepared.digest, smsActionDigest(f.target.prepared));
  assert.equal(count(f.target, "prepare"), 1);
  assert.equal(count(f.target, "consume"), 1);
  assert.equal(count(f.target, "cancel"), 1);
  assert.ok(
    f.target.calls.every((call) => call.operationId === "unit_sms_operation"),
  );
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(marker));
  await registration.closed;
  assert.ok(
    f.targets.some(
      (value) =>
        value.type === "path" &&
        value.value === f.file &&
        value.access === "sms.credentials.read",
    ),
  );
});
test("SMS controlled-peer unavailable gates precede exact secret reads", async (t) => {
  for (const mutate of [
    (value) => {
      value.gatewayEnabled = false;
    },
    (value) => {
      value.hardware.messaging = false;
    },
    (value) => {
      value.permissions.send = false;
    },
    (value) => {
      value.confirmation.deviceSecure = false;
    },
    (value) => {
      value.confirmation.authenticatorStatus = "unavailable";
    },
    (value) => {
      value.confirmation.automationProtectionReady = false;
    },
    (value) => {
      delete value.confirmation;
    },
  ]) {
    const f = await fixture(t);
    mutate(f.target.raw);
    await assert.rejects(f.send(), (error) =>
      ["MOBILE_CAPABILITY_UNAVAILABLE", "MOBILE_PERMISSION_REQUIRED"].includes(
        error.code,
      ),
    );
    assert.equal(count(f.target, "prepare"), 0);
    assert.equal(
      f.targets.some((value) => value.type === "path"),
      false,
    );
  }
});
test("SMS controlled-peer active subscription is explicit and never falls back to default", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.service.send(
      f.target.session,
      { credentialRef: "sample", subscriptionId: 99 },
      f.context,
    ),
    { code: "MOBILE_CAPABILITY_UNAVAILABLE" },
  );
  assert.equal(
    f.targets.some((value) => value.type === "path"),
    false,
  );
  assert.equal(count(f.target, "prepare"), 0);
});
test("SMS controlled-peer plain approval booleans and inline secrets are rejected", async (t) => {
  const f = await fixture(t);
  for (const extra of [
    { approved: true },
    { message: marker },
    { recipient: secret.recipient },
    { credentialsPath: f.file },
  ]) {
    await assert.rejects(
      f.service.send(
        f.target.session,
        { credentialRef: "sample", subscriptionId: 7, ...extra },
        f.context,
      ),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
  }
  assert.equal(f.target.probes, 0);
});
test("SMS controlled-peer explicit authorization and pre-call cancellation are mandatory", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.service.send(f.target.session, {
      credentialRef: "sample",
      subscriptionId: 7,
    }),
    { code: "MOBILE_SMS_AUTHORIZATION_REQUIRED" },
  );
  await assert.rejects(
    f.service.send(
      f.target.session,
      { credentialRef: "sample", subscriptionId: 7 },
      { ...f.context, signal: AbortSignal.abort() },
    ),
    { code: "MOBILE_CANCELLED" },
  );
  await assert.rejects(
    f.service.send(
      f.target.session,
      { credentialRef: "sample", subscriptionId: 7 },
      {
        ...f.context,
        authorize() {
          throw new Error(marker);
        },
      },
    ),
    (error) => safeFailure(error, "MOBILE_PERMISSION_REQUIRED", "no_effect"),
  );
  assert.equal(f.target.probes, 0);
  assert.deepEqual(f.target.calls, []);
});
test("SMS controlled-peer reference denial and malformed files never prepare or leak errors", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.service.send(
      f.target.session,
      { credentialRef: "sample", subscriptionId: 7 },
      {
        ...f.context,
        authorize(value) {
          if (value.type === "path") throw new Error(marker);
        },
      },
    ),
    (error) => safeFailure(error, "MOBILE_PERMISSION_REQUIRED", "no_effect"),
  );
  for (const value of [
    { ...secret, purpose: "other" },
    { ...secret, message: "" },
    { ...secret, message: "\ud800" },
    { ...secret, recipient: "123;fake" },
    { ...secret, extra: marker },
  ]) {
    await writeFile(f.file, JSON.stringify(value));
    await assert.rejects(f.send(), (error) =>
      safeFailure(error, "MOBILE_SMS_CREDENTIAL_UNAVAILABLE", "no_effect"),
    );
  }
  assert.equal(count(f.target, "prepare"), 0);
});
test("SMS controlled-peer references reject traversal, symlink and hardlink files", async (t) => {
  const f = await fixture(t);
  for (const ref of [
    "../sample",
    "..",
    "/sample",
    "bad\0file",
    "a".repeat(129),
  ])
    await assert.rejects(
      f.service.send(
        f.target.session,
        { credentialRef: ref, subscriptionId: 7 },
        f.context,
      ),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
  await symlink(f.file, path.join(f.root, "sms/credentials", "symbolic.json"));
  await link(f.file, path.join(f.root, "sms/credentials", "hard.json"));
  for (const credentialRef of ["symbolic", "hard"])
    await assert.rejects(
      f.service.send(
        f.target.session,
        { credentialRef, subscriptionId: 7 },
        f.context,
      ),
      { code: "MOBILE_SMS_CREDENTIAL_UNAVAILABLE" },
    );
  assert.equal(count(f.target, "prepare"), 0);
});
test("SMS controlled-peer revocation after device approval prevents consume", async (t) => {
  let allowed = true;
  const f = await fixture(t, {
    pending: true,
    status(input, context, prepared) {
      allowed = false;
      return {
        nonce: input.nonce,
        action: prepared.action,
        state: "approved",
        expiresInMs: 119_000,
      };
    },
  });
  f.context.authorize = () => {
    if (!allowed) throw new Error(marker);
  };
  await assert.rejects(f.send(), (error) =>
    safeFailure(error, "MOBILE_PERMISSION_REQUIRED", "no_effect"),
  );
  assert.equal(count(f.target, "consume"), 0);
  assert.equal(count(f.target, "cancel"), 1);
});
test("SMS controlled-peer cancellation fences an in-flight prepare and shares one cleanup", async (t) => {
  const entered = Promise.withResolvers(),
    interrupted = Promise.withResolvers();
  const f = await fixture(t, {
    async prepare(input, context) {
      entered.resolve();
      await new Promise((resolve, reject) => {
        context.signal.addEventListener(
          "abort",
          () => {
            interrupted.resolve();
            reject(new Error(marker));
          },
          { once: true },
        );
      });
    },
  });
  const controller = new AbortController();
  const promise = f.service.send(
    f.target.session,
    { credentialRef: "sample", subscriptionId: 7 },
    { ...f.context, signal: controller.signal },
  );
  await entered.promise;
  controller.abort();
  await interrupted.promise;
  await assert.rejects(promise, (error) =>
    safeFailure(error, "MOBILE_CANCELLED", "no_effect"),
  );
  assert.equal(count(f.target, "consume"), 0);
  assert.equal(count(f.target, "cancel"), 1);
});
test("SMS controlled-peer deadline ends pending consent without dispatch", async (t) => {
  const f = await fixture(t, {
    pending: true,
    status(input, context, prepared) {
      return {
        nonce: input.nonce,
        action: prepared.action,
        state: "authenticating",
        expiresInMs: 1000,
      };
    },
  });
  await assert.rejects(
    f.service.send(
      f.target.session,
      { credentialRef: "sample", subscriptionId: 7 },
      { ...f.context, deadline: Date.now() + 35 },
    ),
    { code: "MOBILE_DEADLINE_EXCEEDED", effect: "no_effect" },
  );
  assert.equal(count(f.target, "consume"), 0);
});
test("SMS controlled-peer lost prepare response cancels known nonce without replay", async (t) => {
  const f = await fixture(t, {
    prepare() {
      throw new Error(marker);
    },
  });
  await assert.rejects(f.send(), (error) =>
    safeFailure(error, "MOBILE_SMS_OPERATION_FAILED", "no_effect"),
  );
  assert.equal(count(f.target, "prepare"), 1);
  assert.equal(count(f.target, "consume"), 0);
  assert.equal(count(f.target, "cancel"), 1);
});
test("SMS controlled-peer unknown consume has one dispatch and sanitized unknown effect", async (t) => {
  const f = await fixture(t, {
    consume() {
      throw new Error(marker);
    },
  });
  await assert.rejects(f.send(), (error) =>
    safeFailure(error, "MOBILE_SMS_OPERATION_FAILED", "unknown"),
  );
  assert.equal(count(f.target, "consume"), 1);
  assert.equal(count(f.target, "cancel"), 1);
});
test("SMS controlled-peer mismatched nonce and malformed consume cannot escape", async (t) => {
  const mismatch = await fixture(t, {
    prepare(input) {
      return {
        nonce: "00000000-0000-0000-0000-000000000000",
        action: input.action,
        state: "approved",
        expiresInMs: 1000,
      };
    },
  });
  await assert.rejects(mismatch.send(), {
    code: "MOBILE_PROTOCOL_ERROR",
    effect: "no_effect",
  });
  assert.equal(count(mismatch.target, "consume"), 0);
  const malformed = await fixture(t, {
    consume(input) {
      return {
        nonce: input.nonce,
        action: "send",
        state: "sent",
        dispatchCommitted: true,
        messageId: input.nonce,
        partCount: 99,
        effect: "confirmed",
        private: marker,
      };
    },
  });
  await assert.rejects(malformed.send(), (error) =>
    safeFailure(error, "MOBILE_PROTOCOL_ERROR", "unknown"),
  );
});
test("SMS controlled-peer cleanup failure retains closure and supports cleanup-only retry", async (t) => {
  let canClose = false,
    registration,
    closed = false;
  const f = await fixture(t, {
    cancel(input, context, value) {
      if (!canClose) throw new Error(marker);
      return {
        nonce: input.nonce,
        state: "dispatch_committed",
        dispatchCommitted: value.committed,
      };
    },
  });
  await assert.rejects(
    f.service.send(
      f.target.session,
      { credentialRef: "sample", subscriptionId: 7 },
      f.context,
      (resource) => {
        registration = resource;
        void resource.closed.then(() => {
          closed = true;
        });
      },
    ),
    { code: "MOBILE_SMS_CLEANUP_PENDING", effect: "unknown" },
  );
  assert.equal(closed, false);
  assert.equal(count(f.target, "consume"), 1);
  canClose = true;
  await f.service.dispose();
  await registration.closed;
  assert.equal(closed, true);
  assert.equal(count(f.target, "consume"), 1);
  assert.equal(count(f.target, "cancel"), 2);
  await assert.rejects(f.send(), { code: "MOBILE_SESSION_CLOSED" });
});
test("SMS controlled-peer failed registration remains cold and closes without Native I/O", async (t) => {
  const f = await fixture(t);
  let registration;
  await assert.rejects(
    f.service.send(
      f.target.session,
      { credentialRef: "sample", subscriptionId: 7 },
      f.context,
      (resource) => {
        registration = resource;
        throw new Error(marker);
      },
    ),
    { code: "MOBILE_SMS_OPERATION_FAILED", effect: "no_effect" },
  );
  await registration.closed;
  assert.equal(f.target.calls.length, 0);
});
test("SMS controlled-peer read output is private file bytes with safe JSON and inspect", async (t) => {
  const f = await fixture(t);
  const file = await f.service.listMessages(
    f.target.session,
    { box: "inbox", limit: 1 },
    f.context,
  );
  assert.equal(file.mimeType, "application/json");
  assert.equal(file.messageCount, 1);
  const result = JSON.parse(new TextDecoder().decode(file.data));
  assert.equal(result.messages[0].body, marker);
  assert.equal(result.messages[0].address, secret.recipient);
  assert.doesNotMatch(JSON.stringify(file), new RegExp(marker));
  assert.doesNotMatch(inspect(file), new RegExp(marker));
  const first = file.data;
  first.fill(0);
  assert.equal(
    JSON.parse(new TextDecoder().decode(file.data)).messages[0].body,
    marker,
  );
  assert.equal(count(f.target, "consume"), 1);
});
test("SMS controlled-peer get and bounded list reject expanded Native read results", async (t) => {
  const f = await fixture(t, {
    consume(input, context, prepared) {
      return {
        nonce: input.nonce,
        action: prepared.action,
        state: "completed",
        dispatchCommitted: true,
        result: {
          schemaVersion: 1,
          messages: [
            {
              id: "41",
              box: "inbox",
              date: 1000,
              read: true,
              address: null,
              body: marker,
            },
          ],
          nextBeforeId: null,
        },
      };
    },
  });
  await assert.rejects(
    f.service.getMessage(f.target.session, { messageId: "42" }, f.context),
    { code: "MOBILE_PROTOCOL_ERROR", effect: "unknown" },
  );
  const expanded = await fixture(t);
  await assert.rejects(
    expanded.service.listMessages(
      expanded.target.session,
      { beforeId: "42" },
      expanded.context,
    ),
    { code: "MOBILE_PROTOCOL_ERROR", effect: "unknown" },
  );
});
test("SMS controlled-peer Native read extras stay absent from the delivered JSON file", async (t) => {
  const f = await fixture(t, {
    consume(input, context, prepared) {
      return {
        nonce: input.nonce,
        action: prepared.action,
        state: "completed",
        dispatchCommitted: true,
        result: {
          schemaVersion: 1,
          nextBeforeId: null,
          nativeToken: "private-token",
          messages: [
            {
              id: "42",
              box: "inbox",
              date: 1000,
              read: true,
              address: null,
              body: marker,
              iccid: "private-iccid",
            },
          ],
        },
      };
    },
  });
  const file = await f.service.getMessage(
    f.target.session,
    { messageId: "42" },
    f.context,
  );
  const text = new TextDecoder().decode(file.data);
  assert.doesNotMatch(text, /private-token|private-iccid/);
});
test("SMS controlled-peer late read revocation never returns sensitive file bytes", async (t) => {
  let allowed = true;
  const f = await fixture(t, {
    consume(input, _context, prepared) {
      allowed = false;
      return {
        nonce: input.nonce,
        action: prepared.action,
        state: "completed",
        dispatchCommitted: true,
        result: { schemaVersion: 1, messages: [], nextBeforeId: null },
      };
    },
  });
  f.context.authorize = () => {
    if (!allowed) throw new Error(marker);
  };
  await assert.rejects(
    f.service.getMessage(f.target.session, { messageId: "42" }, f.context),
    (error) => safeFailure(error, "MOBILE_PERMISSION_REQUIRED", "unknown"),
  );
  assert.equal(count(f.target, "consume"), 1);
  assert.equal(count(f.target, "cancel"), 1);
});
test("SMS controlled-peer cancellation during cleanup cannot return completed content", async (t) => {
  const controller = new AbortController();
  const f = await fixture(t, {
    cancel(input, _context, value) {
      controller.abort();
      return {
        nonce: input.nonce,
        state: "completed",
        dispatchCommitted: value.committed,
      };
    },
  });
  await assert.rejects(
    f.service.getMessage(
      f.target.session,
      { messageId: "42" },
      { ...f.context, signal: controller.signal },
    ),
    (error) => safeFailure(error, "MOBILE_CANCELLED", "unknown"),
  );
  assert.equal(count(f.target, "consume"), 1);
});
test("SMS controlled-peer explicit pending cleanup is retried without another consume", async (t) => {
  let attempts = 0;
  const f = await fixture(t, {
    cancel(input, _context, value) {
      if (++attempts < 3)
        throw Object.assign(new Error(marker), {
          code: "MOBILE_SMS_CLEANUP_PENDING",
        });
      return {
        nonce: input.nonce,
        state: "completed",
        dispatchCommitted: value.committed,
      };
    },
  });
  const file = await f.service.getMessage(
    f.target.session,
    { messageId: "42" },
    f.context,
  );
  assert.equal(file.messageCount, 1);
  assert.equal(attempts, 3);
  assert.equal(count(f.target, "consume"), 1);
});
test("SMS controlled-peer status authorizes its own resource and strips content", async (t) => {
  const f = await fixture(t);
  const messageId = "11111111-2222-3333-4444-555555555555";
  const status = await f.service.status(
    f.target.session,
    { messageId },
    f.context,
  );
  assert.equal(status.state, "sent");
  assert.doesNotMatch(JSON.stringify(status), new RegExp(marker));
  assert.ok(
    f.targets.some(
      (value) =>
        value.type === "resource" && value.value === `android-sms:${messageId}`,
    ),
  );
  assert.equal(count(f.target, "prepare"), 0);
  assert.equal(count(f.target, "consume"), 0);
});
test("SMS controlled-peer canonical input types reject accessors and invalid query IDs", async (t) => {
  const f = await fixture(t);
  let invoked = false;
  await assert.rejects(
    f.service.send(
      f.target.session,
      {
        get credentialRef() {
          invoked = true;
          return "sample";
        },
        subscriptionId: 7,
      },
      f.context,
    ),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  assert.equal(invoked, false);
  for (const messageId of [
    "0",
    "01",
    "-1",
    "9223372036854775808",
    "42;drop",
    42,
  ])
    await assert.rejects(
      f.service.getMessage(f.target.session, { messageId }, f.context),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
  for (const input of [
    { limit: 0 },
    { limit: 51 },
    { box: "arbitrary" },
    { beforeId: "01" },
    { query: marker },
  ])
    await assert.rejects(
      f.service.listMessages(f.target.session, input, f.context),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
  assert.equal(f.target.probes, 0);
});
test("SMS digest fixed vectors preserve UTF8 byte counts and exact action scope", () => {
  assert.equal(
    smsActionDigest({
      action: "send",
      subscriptionId: 7,
      recipient: secret.recipient,
      message: "Hello 🌍\n",
      deliveryReport: true,
    }),
    "e6c132397da6b3aa3e5a2aa6f2ac853ee7eb18b9fe5559124878386a2665f6f7",
  );
  assert.equal(
    smsActionDigest({ action: "get", messageId: "42" }),
    "8b37b0e1e4dda8d4ea0bc0b5c6cb674c021831efda27f416c4ac38e9033a40ec",
  );
});
test("SMS controlled-peer boxed mailbox input is rejected before I/O and cannot exhaust resources", async (t) => {
  const f = await fixture(t);
  for (let attempt = 0; attempt < 20; attempt++)
    await assert.rejects(
      f.service.listMessages(f.target.session, {box: new String("inbox")}, f.context),
      {code: "MOBILE_INVALID_ARGUMENT", effect: "no_effect"},
    );
  assert.equal(f.target.probes, 0);
  assert.equal(f.target.calls.length, 0);
  const file = await f.service.listMessages(f.target.session, {box: "inbox"}, f.context);
  assert.equal(file.messageCount, 1);
  assert.equal(count(f.target, "consume"), 1);
});
