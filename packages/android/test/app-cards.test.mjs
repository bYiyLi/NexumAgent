import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AndroidAppCards } from "../dist/knowledge/index.js";
import { MobileKnowledgeService } from "../dist/client/knowledge-service.js";

const context = { authorize() {} };
function device(appIds = ["com.android.chrome"]) {
  let observations = 0;
  return {
    async observe() {
      return {
        foregroundApp: {
          id: appIds[Math.min(observations++, appIds.length - 1)],
        },
      };
    },
    get observations() {
      return observations;
    },
  };
}
async function temporary(task) {
  const directory = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "nexum-android-cards-")),
  );
  try {
    await task(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
async function server(task, handler) {
  const requests = [];
  const sockets = new Set();
  const socketErrors = [];
  const host = createServer((req, res) => {
    requests.push(req.url);
    handler(req, res);
  });
  host.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", (error) => socketErrors.push(error.code));
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  try {
    await task(`http://127.0.0.1:${host.address().port}`, requests, sockets);
  } finally {
    host.closeAllConnections();
    await new Promise((resolve) => host.close(resolve));
    assert.equal(
      socketErrors.every((code) => code === "ECONNRESET"),
      true,
    );
  }
}

test("bundled guides select only the current App without a configured data directory or remote I/O", async () => {
  const knowledge = new MobileKnowledgeService();
  const read = await knowledge.appCard(device(), context);
  assert.equal(read.appId, "com.android.chrome");
  assert.equal(read.source, "bundled");
  assert.equal(read.untrusted, true);
  assert.match(read.revision, /^sha256:[a-f0-9]{64}$/);
  for (const appId of [
    "com.android.settings",
    "com.ebay.mobile",
    "com.google.android.gm",
  ])
    assert.equal(
      (await knowledge.appCard(device([appId]), context)).appId,
      appId,
    );
  assert.match(
    (await knowledge.appCard(device(["com.ebay.mobile"]), context)).content,
    /验收尚待/,
  );
  assert.equal(
    await knowledge.appCard(device(["com.unrelated.app"]), context),
    null,
  );
});

test("local override wins without remote access and only its exact App file is read", async () =>
  temporary(async (directory) => {
    await writeFile(
      path.join(directory, "com.android.chrome.md"),
      "My verified guide",
    );
    await symlink(
      "/missing/unrelated",
      path.join(directory, "com.unrelated.app.md"),
    );
    const cards = new AndroidAppCards({
      localDirectory: directory,
      remoteCards: { "com.android.chrome": "https://example.test/chrome.md" },
    });
    const grants = [];
    const read = await cards.load(device(), {
      authorize(target) {
        grants.push(target);
      },
    });
    assert.equal(read.source, "local");
    assert.equal(read.content, "My verified guide");
    assert.equal(
      grants.some(
        (target) =>
          target.type === "url" ||
          target.value.endsWith("com.unrelated.app.md"),
      ),
      false,
    );
    await writeFile(
      path.join(directory, "com.android.chrome.md"),
      "Updated guide",
    );
    assert.notEqual(
      (await cards.load(device(), context)).revision,
      read.revision,
    );
  }));

test("missing user directory falls back but an unsafe existing override fails closed", async () =>
  temporary(async (directory) => {
    assert.equal(
      (
        await new AndroidAppCards({
          localDirectory: path.join(directory, "missing"),
        }).load(device(), context)
      ).source,
      "bundled",
    );
    const file = path.join(directory, "com.android.chrome.md");
    await writeFile(path.join(directory, "other"), "redirected");
    await symlink(path.join(directory, "other"), file);
    await assert.rejects(
      new AndroidAppCards({ localDirectory: directory }).load(
        device(),
        context,
      ),
      { code: "MOBILE_UNSAFE_PATH" },
    );
  }));

test("remote mapping is copied, fetches only current App, and records actual content revision and source", async () =>
  server(
    async (base, requests) => {
      const input = {
        "com.android.chrome": `${base}/chrome.md`,
        "com.other.app": `${base}/other.md`,
      };
      const cards = new AndroidAppCards({ remoteCards: input });
      input["com.android.chrome"] = `${base}/mutated.md`;
      const grants = [];
      const read = await cards.load(device(), {
        authorize(target) {
          grants.push(target);
        },
      });
      assert.equal(read.source, "remote");
      assert.equal(read.sourceUrl, `${base}/chrome.md`);
      assert.equal(read.content, "# Remote guide\n中文");
      assert.match(read.revision, /^sha256:[a-f0-9]{64}$/);
      assert.equal(read.untrusted, true);
      assert.deepEqual(requests, ["/chrome.md"]);
      assert.equal(grants.length, 2);
      assert.equal(
        grants.every(
          (target) =>
            target.type === "url" &&
            target.value === `${base}/chrome.md` &&
            target.access === "read",
        ),
        true,
      );
    },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
      res.end("# Remote guide\n中文");
    },
  ));

test("remote absence and temporary failure fall back with an explicit warning", async () => {
  for (const status of [404, 503])
    await server(
      async (base) => {
        const read = await new AndroidAppCards({
          remoteCards: { "com.android.chrome": `${base}/guide` },
        }).load(device(), context);
        assert.equal(read.source, "bundled");
        assert.match(read.warnings[0], /remote App Card is unavailable/);
      },
      (_req, res) => {
        res.writeHead(status);
        res.end();
      },
    );
  await server(
    async (base) => {
      await assert.rejects(
        new AndroidAppCards({
          remoteCards: { "com.other.app": `${base}/guide` },
        }).load(device(["com.other.app"]), context),
        { code: "MOBILE_APP_CARD_REMOTE_UNAVAILABLE" },
      );
    },
    (_req, res) => {
      res.writeHead(404);
      res.end();
    },
  );
});

test("current URL authorization denial prevents the request and is never hidden by bundled fallback", async () =>
  server(
    async (base, requests) => {
      const cards = new AndroidAppCards({
        remoteCards: { "com.android.chrome": `${base}/guide` },
      });
      await assert.rejects(cards.load(device()), {
        code: "MOBILE_APP_CARD_APPROVAL_REQUIRED",
      });
      const denied = Object.assign(new Error("Current source denied"), {
        code: "forbidden",
      });
      await assert.rejects(
        cards.load(device(), {
          authorize() {
            throw denied;
          },
        }),
        (error) => error === denied,
      );
      assert.deepEqual(requests, []);
      let count = 0;
      await assert.rejects(
        cards.load(device(), {
          authorize() {
            if (++count === 2) throw denied;
          },
        }),
        (error) => error === denied,
      );
      assert.deepEqual(requests, ["/guide"]);
    },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("guide");
    },
  ));

test("redirects and remote authorization failures do not follow or silently fall back", async () => {
  for (const status of [302, 401, 403])
    await server(
      async (base, requests) => {
        await assert.rejects(
          new AndroidAppCards({
            remoteCards: { "com.android.chrome": `${base}/guide` },
          }).load(device(), context),
          {
            code:
              status === 302
                ? "MOBILE_APP_CARD_REDIRECT"
                : "MOBILE_APP_CARD_REMOTE_DENIED",
          },
        );
        assert.deepEqual(requests, ["/guide"]);
      },
      (_req, res) => {
        res.writeHead(status, { Location: "/unapproved" });
        res.end();
      },
    );
});

test("early HTTP rejection or fallback closes an unfinished response body", async () => {
  for (const status of [302, 401, 404, 503]) {
    let responseClosed = false;
    await server(
      async (base, requests, sockets) => {
        const loaded = new AndroidAppCards({
          remoteCards: { "com.android.chrome": `${base}/guide` },
        }).load(device(), context);
        if (status === 302 || status === 401)
          await assert.rejects(loaded, {
            code:
              status === 302
                ? "MOBILE_APP_CARD_REDIRECT"
                : "MOBILE_APP_CARD_REMOTE_DENIED",
          });
        else assert.equal((await loaded).source, "bundled");
        const end = Date.now() + 1000;
        while ((!responseClosed || sockets.size) && Date.now() < end)
          await new Promise((resolve) => setImmediate(resolve));
        assert.equal(responseClosed, true);
        assert.equal(sockets.size, 0);
        assert.deepEqual(requests, ["/guide"]);
      },
      (_req, res) => {
        res.on("close", () => {
          responseClosed = true;
        });
        res.writeHead(status, { Location: "/unapproved" });
        res.write("body deliberately left open");
      },
    );
  }
});

test("remote card size is bounded for declared and chunked payloads", async () => {
  for (const declared of [true, false])
    await server(
      async (base) => {
        await assert.rejects(
          new AndroidAppCards({
            remoteCards: { "com.android.chrome": `${base}/guide` },
          }).load(device(), context),
          { code: "MOBILE_OUTPUT_LIMIT" },
        );
      },
      (_req, res) => {
        res.writeHead(200, {
          "Content-Type": "text/plain",
          ...(declared ? { "Content-Length": "65537" } : {}),
        });
        res.write("x".repeat(32768));
        res.end("x".repeat(32769));
      },
    );
});

test("remote binary media and invalid UTF-8 are rejected", async () => {
  for (const binary of [true, false])
    await server(
      async (base) => {
        await assert.rejects(
          new AndroidAppCards({
            remoteCards: { "com.android.chrome": `${base}/guide` },
          }).load(device(), context),
          { code: "MOBILE_INVALID_KNOWLEDGE" },
        );
      },
      (_req, res) => {
        res.writeHead(200, {
          "Content-Type": binary ? "application/octet-stream" : "text/plain",
        });
        res.end(Buffer.from([0xc3, 0x28]));
      },
    );
});

test("pre-cancel does no I/O and in-flight cancel closes the response socket", async () =>
  server(
    async (base, requests, sockets) => {
      const cards = new AndroidAppCards({
        remoteCards: { "com.android.chrome": `${base}/guide` },
      });
      const before = new AbortController();
      before.abort();
      const selected = device();
      await assert.rejects(
        cards.load(selected, { ...context, signal: before.signal }),
        { code: "MOBILE_CANCELLED" },
      );
      assert.equal(selected.observations, 0);
      assert.deepEqual(requests, []);
      const during = new AbortController();
      const loaded = cards.load(device(), {
        ...context,
        signal: during.signal,
      });
      void loaded.catch(() => {});
      const end = Date.now() + 1000;
      while (requests.length === 0 && Date.now() < end)
        await new Promise((resolve) => setImmediate(resolve));
      assert.equal(requests.length, 1);
      const socket = [...sockets][0];
      const closed = socket
        ? new Promise((resolve) => socket.once("close", resolve))
        : Promise.resolve();
      during.abort();
      await assert.rejects(loaded, { code: "MOBILE_CANCELLED" });
      await closed;
      assert.equal(sockets.size, 0);
    },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("partial");
    },
  ));

test("remote read deadline stops an unfinished body without a retry", async () =>
  server(
    async (base, requests) => {
      await assert.rejects(
        new AndroidAppCards({
          remoteCards: { "com.android.chrome": `${base}/guide` },
        }).load(device(), { ...context, deadline: Date.now() + 500 }),
        { code: "MOBILE_DEADLINE_EXCEEDED" },
      );
      assert.deepEqual(requests, ["/guide"]);
    },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("partial");
    },
  ));

test("changing foreground while loading a guide refuses delivery for the old App", async () =>
  server(
    async (base, requests) => {
      await assert.rejects(
        new AndroidAppCards({
          remoteCards: {
            "com.android.chrome": `${base}/guide`,
            "com.other.app": `${base}/other`,
          },
        }).load(device(["com.android.chrome", "com.other.app"]), context),
        { code: "MOBILE_APP_UNAVAILABLE" },
      );
      assert.deepEqual(requests, ["/guide"]);
    },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("guide");
    },
  ));

test("remote URLs reject implicit insecure hosts, access-bearing fields and accessor mappings", () => {
  for (const url of [
    "http://example.test/guide",
    "https://user:password@example.test/guide",
    "https://example.test/guide?token=x",
    "https://example.test/guide#fragment",
    "file:///tmp/guide",
    "not a url",
  ])
    assert.throws(
      () => new AndroidAppCards({ remoteCards: { "com.android.chrome": url } }),
      { code: "MOBILE_INVALID_ARGUMENT" },
    );
  const accessor = {};
  Object.defineProperty(accessor, "com.android.chrome", {
    enumerable: true,
    get() {
      throw Error("accessor executed");
    },
  });
  assert.throws(() => new AndroidAppCards({ remoteCards: accessor }), {
    code: "MOBILE_INVALID_ARGUMENT",
  });
  assert.throws(
    () =>
      new AndroidAppCards({
        remoteCards: Object.fromEntries(
          Array.from({ length: 65 }, (_, i) => [
            `com.app${i}`,
            "https://example.test/guide",
          ]),
        ),
      }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
});
