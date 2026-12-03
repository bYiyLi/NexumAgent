import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { AgentError } from "../dist/contracts/errors.js";
import {
  compileEventCatalog,
  eventRegistration,
} from "../dist/extensions/events.js";
import { ExtensionRegistry } from "../dist/extensions/registry.js";
import { ResourceManager } from "../dist/extensions/resources.js";
import { isolatedExtensionFactory } from "../dist/extensions/worker-bridge.js";
import { serveSyncRPC } from "../dist/host/sync-rpc.js";
import { ExtensionWorkers } from "../dist/host/extension-workers.js";
import { FixtureStore } from "./helpers/runtime-fixture.mjs";

const sourceId = "event_source_test";
const resourceId = `res_${"a".repeat(32)}`;
const target = {
  type: "connection",
  value: "device:installation:stream",
  access: "read",
};
const declaration = () => ({
  changed: {
    description: "Fixture counter changed",
    schemaDialect: "draft7",
    inputSchema: {
      type: "object",
      properties: { count: { type: "integer" } },
      required: ["count"],
      additionalProperties: false,
    },
  },
});
const registration = () => ({
  key: "installation:stream",
  resourceId,
  eventTypes: ["changed"],
  backgroundTargets: [target],
});
const event = (count = 1) => ({
  eventId: "event-one",
  sequence: 1,
  type: "changed",
  occurredAt: 123,
  data: { count },
});
const receipt = {
  receiptId: "receipt-one",
  status: "accepted",
  acceptedThroughSequence: 1,
};

test("event catalogs freeze the original Schema and bound UTF-8 data without executing accessors", () => {
  const raw = declaration();
  const catalog = compileEventCatalog(raw);
  raw.changed.inputSchema.properties.count.type = "string";
  assert.equal(catalog.validate(event()).data.count, 1);
  assert.throws(() => catalog.validate(event("changed")), {
    code: "invalid_arguments",
  });
  assert.throws(() => catalog.validate({ ...event(), owner: "forged" }), {
    code: "invalid_extension_event",
  });
  const loose = compileEventCatalog({
    text: {
      description: "Text",
      schemaDialect: "draft7",
      inputSchema: { type: "object" },
    },
  });
  assert.throws(
    () =>
      loose.validate({
        ...event(),
        type: "text",
        data: { value: "界".repeat(5500) },
      }),
    { code: "data_too_large" },
  );
  let accessed = false;
  const accessor = {
    get changed() {
      accessed = true;
      return declaration().changed;
    },
  };
  assert.throws(() => compileEventCatalog(accessor), { code: "invalid_json" });
  assert.equal(accessed, false);
  for (const field of ["eventId", "type", "sequence", "occurredAt", "data"]) {
    let reads = 0;
    const input = event();
    Object.defineProperty(input, field, {
      enumerable: true,
      get() {
        reads++;
        return event()[field];
      },
    });
    assert.throws(() => catalog.validate(input), { code: "invalid_json" });
    assert.equal(
      reads,
      0,
      `${field} must be copied without evaluating its accessor`,
    );
  }
  const unicode = compileEventCatalog({
    text: {
      description: "Emoji 😀",
      schemaDialect: "draft7",
      inputSchema: { type: "object" },
    },
  });
  assert.equal(
    unicode.validate({
      ...event(),
      type: "text",
      eventId: "event-😀",
      data: { text: "你好😀" },
    }).data.text,
    "你好😀",
  );
  assert.throws(
    () =>
      unicode.validate({ ...event(), type: "text", data: { text: "\ud800" } }),
    { code: "invalid_extension_event" },
  );
  assert.throws(
    () =>
      unicode.validate({
        ...event(),
        type: "text",
        data: { ["bad\ud800"]: true },
      }),
    { code: "invalid_extension_event" },
  );
  assert.throws(
    () =>
      compileEventCatalog({
        text: { description: "\ud800", inputSchema: { type: "object" } },
      }),
    { code: "invalid_extension_event" },
  );
  assert.throws(
    () =>
      compileEventCatalog({
        text: {
          description: "Schema",
          inputSchema: {
            type: "object",
            properties: { ["bad\ud800"]: { type: "string" } },
          },
        },
      }),
    { code: "invalid_extension_event" },
  );
});

test("source registration permits only declared types, exact targets and bounded stable keys", () => {
  const catalog = compileEventCatalog(declaration());
  assert.equal(
    eventRegistration(registration(), catalog.definitions).key,
    "installation:stream",
  );
  assert.equal(
    eventRegistration({ ...registration(), key: "安装😀" }, catalog.definitions)
      .key,
    "安装😀",
  );
  assert.throws(
    () =>
      eventRegistration(
        { ...registration(), key: "bad\ud800" },
        catalog.definitions,
      ),
    { code: "invalid_extension_event" },
  );
  assert.throws(
    () =>
      eventRegistration(
        { ...registration(), key: "界".repeat(86) },
        catalog.definitions,
      ),
    { code: "invalid_event_source" },
  );
  assert.throws(
    () =>
      eventRegistration(
        { ...registration(), eventTypes: ["unknown"] },
        catalog.definitions,
      ),
    { code: "invalid_event_source" },
  );
  assert.throws(
    () =>
      eventRegistration(
        { ...registration(), backgroundTargets: [target, target] },
        catalog.definitions,
      ),
    { code: "invalid_event_source" },
  );
  assert.throws(
    () =>
      eventRegistration(
        { ...registration(), owner: "forged" },
        catalog.definitions,
      ),
    { code: "invalid_extension_event" },
  );
});

async function registryFixture(t, enabled = true, createFactory) {
  const root = mkdtempSync(path.join(tmpdir(), "nexum-events-contract-"));
  const store = new FixtureStore(root, {
    agentId: "agent",
    profile: "development",
    cloudEnvironment: "test",
  });
  const resources = new ResourceManager(store, { cleanupTimeoutMs: 20 });
  const work = store.openWork({
    callerKey: "event-fixture-caller",
    pwd: root,
    snapshotRef: "snapshot",
  });
  const run = store.acceptRun({
    callerKey: work.callerKey,
    contextId: work.contextId,
    sourceKind: "inline",
    source: {},
  }).run;
  let host,
    retainedCall,
    publisher,
    allowed = true,
    active = true;
  const published = [],
    authorizations = [],
    consumed = [];
  const registry = new ExtensionRegistry(resources, {
    permissions: new Set(["resource"]),
    log() {},
    progress() {},
    authorize() {},
    ...(enabled
      ? {
          events: {
            source(binding) {
              return {
                async register(input) {
                  binding.assertCurrent();
                  assert.equal(input.resourceId, resourceId);
                  return {
                    sourceId,
                    acceptedThroughSequence: 0,
                    authorize(input) {
                      binding.assertCurrent();
                      authorizations.push(input);
                      if (!allowed)
                        throw new AgentError(
                          "permission_denied",
                          "Current creator permission was revoked.",
                        );
                    },
                    async publish(value) {
                      binding.assertCurrent();
                      published.push(value);
                      return receipt;
                    },
                    async reportGap() {
                      binding.assertCurrent();
                      return receipt;
                    },
                    async checkpoint() {
                      binding.assertCurrent();
                    },
                  };
                },
              };
            },
            consumer(binding) {
              return {
                sources: {
                  async list() {
                    binding.assertCurrent();
                    return [];
                  },
                },
                async poll(input) {
                  binding.assertCurrent();
                  consumed.push(input);
                  return {
                    events: [],
                    gaps: [],
                    retainedFloor: 0,
                    lossCount: 0,
                  };
                },
                async ack(input) {
                  binding.assertCurrent();
                  consumed.push(input);
                },
              };
            },
          },
        }
      : {}),
  });
  const definitions = declaration();
  const defaultFactory = (value) => {
    host = value;
    return {
      eventTypes: definitions,
      methods: {
        start: {
          description: "Start fixture",
          permissions: ["resource"],
          schemaDialect: "draft7",
          inputSchema: { type: "object" },
          async handle(_input, call) {
            retainedCall = call;
            if (host.events)
              publisher = await host.events.register(registration());
            return {
              sourceId: publisher?.sourceId ?? null,
              consumer: Boolean(call.events),
            };
          },
        },
        poll: {
          description: "Poll fixture",
          permissions: ["resource"],
          schemaDialect: "draft7",
          inputSchema: { type: "object" },
          async handle(_input, call) {
            return await call.events.poll({ sourceId });
          },
        },
      },
    };
  };
  const handle = await registry.prepare(
    {
      apiVersion: 1,
      permissions: ["resource"],
      origin: {
        type: "extension",
        owner: "events-fixture",
        namespace: "eventFixture",
        version: "1",
        revision: "one",
      },
    },
    createFactory ? createFactory(root) : defaultFactory,
  );
  const invoke = (name) => {
    const signal = new AbortController().signal;
    const services = {
      runId: run.runId,
      signal,
      context: {
        pwd: root,
        caller: { principalId: "owner", clientId: "client", host: "test" },
      },
      deadlineAt: Date.now() + 10000,
      assertActive() {
        if (!active) throw new AgentError("invocation_closed", "Closed.");
      },
      assertCurrent() {
        this.assertActive();
      },
      operation(_origin, _name, action, hooks) {
        return Promise.resolve()
          .then(() => action("operation-fixture"))
          .then((value) => (hooks?.complete ? hooks.complete(value) : value))
          .finally(() => hooks?.settled?.());
      },
      async requestInput() {
        throw new Error("unused");
      },
    };
    return registry.bindings(services).eventFixture[name]({});
  };
  t.after(async () => {
    await registry.disable(handle);
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    registry,
    handle,
    host,
    definitions,
    invoke,
    published,
    authorizations,
    consumed,
    publisher: () => publisher,
    call: () => retainedCall,
    revoke() {
      allowed = false;
    },
    endRun() {
      active = false;
    },
  };
}

test("Registry admits producers only after publication and revalidates immutable payload schemas", async (t) => {
  const f = await registryFixture(t);
  await assert.rejects(f.host.events.register(registration()), {
    code: "event_source_not_published",
  });
  f.registry.publish(f.handle);
  assert.deepEqual(await f.invoke("start"), { sourceId, consumer: true });
  f.definitions.changed.inputSchema.properties.count.type = "string";
  await assert.rejects(f.publisher().publish(event("invalid")), {
    code: "invalid_arguments",
  });
  assert.equal(f.published.length, 0);
  await assert.rejects(
    f.publisher().publish({ ...event(2), eventId: "bad\ud800" }),
    { code: "invalid_extension_event" },
  );
  assert.equal(f.published.length, 0);
  assert.deepEqual(await f.publisher().publish(event(2)), receipt);
  assert.equal(f.published.length, 1);
  assert.ok(Object.isFrozen(f.handle.eventTypes.changed.inputSchema));
});

test("background publisher survives the ended call while call consumers and current permission remain fenced", async (t) => {
  const f = await registryFixture(t);
  f.registry.publish(f.handle);
  await f.invoke("start");
  await assert.rejects(f.call().events.sources.list(), {
    code: "invocation_closed",
  });
  assert.equal(f.publisher().authorize(target), undefined);
  f.endRun();
  assert.deepEqual(await f.publisher().publish(event()), receipt);
  f.revoke();
  assert.throws(() => f.publisher().authorize(target), {
    code: "permission_denied",
  });
  assert.equal(f.authorizations.length, 2);
  await f.registry.disable(f.handle);
  await assert.rejects(f.publisher().publish(event()), {
    code: "extension_unavailable",
  });
});

test("hosts without the actual event service expose no event capability", async (t) => {
  const f = await registryFixture(t, false);
  assert.equal(f.host.events, undefined);
  f.registry.publish(f.handle);
  assert.deepEqual(await f.invoke("start"), {
    sourceId: null,
    consumer: false,
  });
});

test(
  "a guest bypassing its validator still crosses the trusted Registry's frozen event Schema",
  {
    timeout: 15000,
  },
  async (t) => {
    const f = await registryFixture(t, true, (root) => {
      const file = path.join(root, "event-extension.mjs");
      writeFileSync(
        file,
        `
      import {parentPort} from 'node:worker_threads';
      let publisher, token;
      const replies=new Map();
      parentPort.on('message',message=>{
        if(message.type==='reply' && message.value?.token) token=message.value.token;
        if(message.type==='reply' && replies.has(message.id)){
          replies.get(message.id)(message);replies.delete(message.id);
        }
      });
      export default function(host){
        const eventTypes=${JSON.stringify(declaration())};
        const method=handle=>({description:'Event boundary fixture',permissions:['resource'],schemaDialect:'draft7',inputSchema:{type:'object'},handle});
        return {eventTypes,methods:{
          start:method(async()=>{
            publisher=await host.events.register(${JSON.stringify(registration())});
            eventTypes.changed.inputSchema.properties.count.type='string';
            await publisher.publish(${JSON.stringify(event(3))});
            return {ready:!!token};
          }),
          later:method(async()=>{
            await publisher.publish({...${JSON.stringify(event(4))},eventId:'two',sequence:2});
            return {published:true};
          }),
          forged:method(async()=>{
            const id='forged-event-request';
            const response=new Promise(resolve=>replies.set(id,resolve));
            parentPort.postMessage({type:'host-call',id,owner:'host',name:'events.publish',
              args:[token,${JSON.stringify(event("invalid"))}]});
            const reply=await response;return {code:reply.error?.code??'accepted'};
          })
        }};
      }
    `,
      );
      return isolatedExtensionFactory(pathToFileURL(file).href);
    });
    f.registry.publish(f.handle);
    assert.equal((await f.invoke("start")).ready, true);
    assert.equal((await f.invoke("later")).published, true);
    assert.equal(
      f.published.length,
      2,
      "a retained host publisher is independent of the ended original call",
    );
    assert.equal((await f.invoke("forged")).code, "invalid_arguments");
    assert.equal(
      f.published.length,
      2,
      "raw guest RPC must not bypass the trusted payload Schema",
    );
  },
);

async function rpcWorker(t, body, handler) {
  const channel = new MessageChannel();
  const stop = serveSyncRPC(channel.port1, handler);
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { registryEvents } = await import(workerData.url);
      let actual = { instanceId:"host", sourceInstanceId:"instance-fixture", runId:"run-old" };
      const bridge = registryEvents(workerData.port, () => actual);
      const binding = { sourceInstanceId:actual.sourceInstanceId, signal:new AbortController().signal, assertCurrent(){} };
      try { ${body} } catch(error) { parentPort.postMessage({ failure:error.code, message:error.message }); }
    })();`,
    {
      eval: true,
      workerData: {
        port: channel.port2,
        url: new URL("../dist/host/registry-events.js", import.meta.url).href,
      },
      transferList: [channel.port2],
    },
  );
  t.after(async () => {
    stop();
    channel.port1.close();
    await worker.terminate();
  });
  const [result] = await once(worker, "message");
  assert.equal(result.failure, undefined, result.message);
  return result;
}

test("publisher authorization uses the live synchronous Go port and never inherits a previous Run", async (t) => {
  const requests = [];
  let checks = 0;
  const result = await rpcWorker(
    t,
    `
    const publisher=await bridge.services.source(binding).register(${JSON.stringify(registration())});
    const began=performance.now(); publisher.authorize(${JSON.stringify(target)});
    const elapsed=performance.now()-began;
    let denied; try { publisher.authorize(${JSON.stringify(target)}); } catch(error){denied=error.code;}
    await publisher.publish(${JSON.stringify(event())});
    parentPort.postMessage({sourceId:publisher.sourceId,elapsed,denied,keys:Object.keys(publisher)});
  `,
    async (method, params) => {
      requests.push({ method, params });
      if (method === "events.register")
        return {
          sourceId,
          publisherId: "private-publisher",
          acceptedThroughSequence: 0,
        };
      assert.equal(params.publisherId, "private-publisher");
      assert.equal(params.sourceId, sourceId);
      assert.equal(Object.hasOwn(params, "runId"), false);
      if (method === "events.authorize") {
        checks++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (checks === 2)
          throw new AgentError(
            "permission_denied",
            "Current authority rejected this I/O.",
          );
        return null;
      }
      if (method === "events.publish") return receipt;
      throw new Error("unexpected method");
    },
  );
  assert.equal(result.denied, "permission_denied");
  assert.ok(result.elapsed >= 20);
  assert.equal(result.keys.includes("publisherId"), false);
  assert.equal(requests.length, 4);
});

test("caller cursor uses its current Run and stop requires exact publisher/resource identities", async (t) => {
  const requests = [];
  const result = await rpcWorker(
    t,
    `
    const publisher=await bridge.services.source(binding).register(${JSON.stringify(registration())});
    const consumer=bridge.services.consumer({...binding,runId:"run-old"});
    await consumer.poll({sourceId:publisher.sourceId});
    actual={...actual,runId:"run-new"};
    let stale;try{await consumer.sources.list();}catch(error){stale=error.code;}
    const stop={sourceInstanceId:actual.sourceInstanceId,sourceId:publisher.sourceId,
      resourceId:${JSON.stringify(resourceId)},publisherId:"private-publisher",reason:"permission_revoked"};
    bridge.assertStop(stop);
    let wrong;try{bridge.assertStop({...stop,publisherId:"other"});}catch(error){wrong=error.code;}
    parentPort.postMessage({stale,wrong});
  `,
    async (method, params) => {
      requests.push({ method, params });
      if (method === "events.register")
        return {
          sourceId,
          publisherId: "private-publisher",
          acceptedThroughSequence: 0,
        };
      assert.equal(method, "events.poll");
      assert.equal(params.runId, "run-old");
      return {
        events: [],
        gaps: [
          { fromSequence: 1, toSequence: 2, reason: "upstream_retention" },
        ],
        retainedFloor: 2,
        lossCount: 2,
      };
    },
  );
  assert.equal(result.stale, "invalid_event_scope");
  assert.equal(result.wrong, "event_source_unavailable");
  assert.equal(requests.length, 2);
});

test(
  "the actual Host publication and reverse stop join the exact background producer's closure",
  {
    timeout: 15000,
  },
  async (t) => {
    const root = realpathSync.native(
      mkdtempSync(path.join(tmpdir(), "nexum-event-host-")),
    );
    const name = "@fixture/events",
      pkg = path.join(root, "node_modules", "@fixture", "events");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ type: "module", dependencies: { [name]: "1.0.0" } }),
    );
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        type: "module",
        exports: {
          "./nexum": { types: "./extension.d.ts", import: "./extension.js" },
        },
        nexum: {
          apiVersion: 1,
          namespace: "eventsHostFixture",
          permissions: ["resource"],
        },
      }),
    );
    writeFileSync(
      path.join(pkg, "extension.d.ts"),
      "export default function createExtension(host:unknown):unknown;\n",
    );
    writeFileSync(
      path.join(pkg, "extension.js"),
      `export default function(host){return {
    eventTypes:${JSON.stringify(declaration())}, methods:{start:{description:'Start real managed fixture',permissions:['resource'],
    schemaDialect:'draft7',inputSchema:{type:'object'},async handle(_input,call){
      const done=Promise.withResolvers();
      const resource=await call.resources.register({kind:'fixture.event-pump',value:{closed:done.promise,dispose(){done.resolve();}}});
      const publisher=await host.events.register({...${JSON.stringify(registration())},resourceId:resource.id});
      await call.resources.handoff(resource.id); return {sourceId:publisher.sourceId};
    }}}};}`,
    );
    const store = new FixtureStore(root, {
      agentId: "agent",
      profile: "development",
      cloudEnvironment: "test",
    });
    const work = store.openWork({
      callerKey: "fixture-caller",
      pwd: root,
      snapshotRef: "snapshot",
    });
    const run = store.acceptRun({
      callerKey: work.callerKey,
      contextId: work.contextId,
      sourceKind: "inline",
      source: {},
    }).run;
    const sourceInstanceId = `instance_${"c".repeat(32)}`;
    let publication, producerResource;
    const call = async (method, params) => {
      if (method === "resource.registerInstance") return sourceInstanceId;
      if (method.startsWith("resource.lifetime.")) {
        assert.equal(params.runId, undefined);
        method = method.replace("resource.lifetime.", "resource.");
      }
      if (
        method.startsWith("resource.") &&
        method !== "resource.unregisterInstance"
      ) {
        const operation = method.slice("resource.".length);
        assert.equal(
          typeof store[operation],
          "function",
          `Unexpected store operation ${operation}`,
        );
        const result = store[operation](...params.args);
        if (operation === "registerResource")
          producerResource = result.resourceId;
        return result;
      }
      if (method === "events.register") {
        assert.equal(Object.hasOwn(params, "runId"), false);
        assert.equal(params.input.resourceId, producerResource);
        return {
          sourceId,
          publisherId: "private-publisher",
          acceptedThroughSequence: 0,
        };
      }
      if (method === "extension.publish") {
        publication = params;
        return {};
      }
      if (method === "storage.reserve") return "fixture-ticket";
      if (method === "blob.limits")
        return { inputBytes: 16 * 1024 * 1024, outputBytes: 16 * 1024 * 1024 };
      if (
        [
          "extension.authorize",
          "extension.log",
          "extension.withdraw",
          "storage.release",
          "resource.unregisterInstance",
        ].includes(method)
      )
        return {};
      throw new Error(`Unexpected host method ${method}`);
    };
    const previous = process.env.NEXUM_CLOUD_BOOTSTRAP;
    process.env.NEXUM_CLOUD_BOOTSTRAP = "1";
    const extensions = new ExtensionWorkers(
      root,
      store.binding,
      store.bootId,
      "event-host",
      call,
    );
    try {
      await extensions.activate(
        {
          packageName: name,
          preparationId: `preparation_${"d".repeat(32)}`,
          permissions: ["resource"],
          eventService: true,
          approval: {
            objectId: "extension_events_fixture",
            revision: "approval-one",
            config: {},
          },
        },
        new AbortController().signal,
      );
      assert.deepEqual(publication.eventTypes, declaration());
      assert.deepEqual(
        extensions.describe(sourceInstanceId).eventTypes,
        declaration(),
      );
      const result = await extensions.invoke(
        {
          sourceInstanceId,
          runId: run.runId,
          methodId: publication.methods[0].methodId,
          operationId: "operation-fixture",
          deadlineAt: Date.now() + 10000,
          context: { runId: run.runId, pwd: root },
          arguments: [{}],
        },
        new AbortController().signal,
      );
      assert.equal(result.value.sourceId, sourceId);
      assert.equal(store.getResource(producerResource).lifetime, "background");
      const stop = {
        sourceInstanceId,
        sourceId,
        resourceId: producerResource,
        publisherId: "private-publisher",
        reason: "permission_revoked",
      };
      await assert.rejects(
        extensions.stopEventSource({ ...stop, publisherId: "other" }),
        { code: "event_source_cleanup_unconfirmed" },
      );
      assert.equal(store.getResource(producerResource).closedAt, null);
      const stopped = await extensions.stopEventSource(stop);
      assert.equal(stopped.accepted, true);
      assert.equal(stopped.snapshot.status, "closed");
      assert.notEqual(store.getResource(producerResource).closedAt, null);
      assert.equal((await extensions.stopEventSource(stop)).accepted, false);
    } finally {
      await extensions.close();
      if (previous === undefined) delete process.env.NEXUM_CLOUD_BOOTSTRAP;
      else process.env.NEXUM_CLOUD_BOOTSTRAP = previous;
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
