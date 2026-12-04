import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inputCredentialField } from "../dist/knowledge/index.js";
import { MobileError } from "../dist/core/errors.js";
import { MobileKnowledgeService } from "../dist/client/knowledge-service.js";

const context = { authorize() {} };
async function fixture(task) {
  const directory = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "nexum-android-credential-")),
  );
  const credentialsDirectory = path.join(directory, "credentials");
  await mkdir(credentialsDirectory);
  const file = path.join(credentialsDirectory, "com.nexum.test.json");
  const secret = "NonSensitive-Fixture-Must-Not-Escape";
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      appId: "com.nexum.test",
      fields: { password: secret },
    }),
  );
  const input = {
    appId: "com.nexum.test",
    credentialsPath: file,
    field: "password",
  };
  const calls = [];
  const session = {
    device: { id: "fixture-device" },
    async observe() {
      calls.push("observe");
      return { foregroundApp: { id: "com.nexum.test" } };
    },
    async inputCredential(value) {
      calls.push(value);
      return { status: "completed", effect: "unknown" };
    },
  };
  try {
    await task({
      directory,
      credentialsDirectory,
      file,
      secret,
      input,
      session,
      calls,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("credential input requires a trusted extension directory and exact App file before device I/O", async () =>
  fixture(
    async ({ input, session, calls, directory, credentialsDirectory }) => {
      await assert.rejects(inputCredentialField(session, input, context), {
        code: "MOBILE_CONFIGURATION_REQUIRED",
      });
      await assert.rejects(
        inputCredentialField(
          session,
          { ...input, credentialsPath: path.join(directory, "elsewhere.json") },
          context,
          { credentialsDirectory },
        ),
        { code: "MOBILE_CREDENTIAL_SOURCE_MISMATCH" },
      );
      await assert.rejects(
        inputCredentialField(
          session,
          {
            ...input,
            credentialsPath: path.join(
              credentialsDirectory,
              "com.other.app.json",
            ),
          },
          context,
          { credentialsDirectory },
        ),
        { code: "MOBILE_CREDENTIAL_SOURCE_MISMATCH" },
      );
      assert.deepEqual(calls, []);
    },
  ));

test("trusted knowledge service derives the App credential root from its own data configuration", async () =>
  fixture(async ({ directory, input, session, secret }) => {
    const knowledge = new MobileKnowledgeService(directory);
    const receipt = await knowledge.credential(session, input, context);
    assert.deepEqual(receipt, {
      appId: "com.nexum.test",
      field: "password",
      status: "completed",
      effect: "unknown",
    });
    assert.equal(JSON.stringify(receipt).includes(secret), false);
    await assert.rejects(
      new MobileKnowledgeService().credential(session, input, context),
      { code: "MOBILE_CONFIGURATION_REQUIRED" },
    );
    await assert.rejects(
      knowledge.credential(
        session,
        {
          ...input,
          credentialsPath: path.join(directory, "com.nexum.test.json"),
        },
        context,
      ),
      { code: "MOBILE_CREDENTIAL_SOURCE_MISMATCH" },
    );
  }));

test("redirected credential directories or App files never reach the driver input", async () =>
  fixture(
    async ({
      directory,
      credentialsDirectory,
      file,
      input,
      session,
      calls,
    }) => {
      const alias = path.join(directory, "redirect");
      await symlink(credentialsDirectory, alias);
      await assert.rejects(
        inputCredentialField(
          session,
          {
            ...input,
            credentialsPath: path.join(alias, "com.nexum.test.json"),
          },
          context,
          { credentialsDirectory: alias },
        ),
        { code: "MOBILE_CREDENTIAL_INPUT_FAILED" },
      );
      await rm(file);
      await writeFile(
        path.join(directory, "outside.json"),
        JSON.stringify({
          schemaVersion: 1,
          appId: input.appId,
          fields: { password: "fixture" },
        }),
      );
      await symlink(path.join(directory, "outside.json"), file);
      await assert.rejects(
        inputCredentialField(session, input, context, { credentialsDirectory }),
        { code: "MOBILE_CREDENTIAL_INPUT_FAILED" },
      );
      assert.equal(
        calls.some((call) => typeof call === "object"),
        false,
      );
    },
  ));

test("typed driver errors carrying a secret in message or cause are rebuilt with fixed safe text", async () =>
  fixture(async ({ input, session, secret, credentialsDirectory }) => {
    for (const code of [
      "MOBILE_CANCELLED",
      "MOBILE_DEADLINE_EXCEEDED",
      "MOBILE_CREDENTIAL_APP_MISMATCH",
      "MOBILE_INVALID_CREDENTIAL",
      "MOBILE_INVALID_KNOWLEDGE",
    ]) {
      session.inputCredential = async () => {
        throw new MobileError(code, secret, { cause: secret });
      };
      await assert.rejects(
        inputCredentialField(session, input, context, { credentialsDirectory }),
        (error) => {
          assert.equal(error.code, code);
          assert.equal(error.effect, "unknown");
          assert.equal(error.cause, undefined);
          assert.equal(String(error).includes(secret), false);
          assert.equal(JSON.stringify(error).includes(secret), false);
          return true;
        },
      );
    }
  }));

test("invalid receipt fields cannot echo secrets through the credential result", async () =>
  fixture(async ({ input, session, secret, credentialsDirectory }) => {
    for (const receipt of [
      { status: secret, effect: "unknown" },
      { status: "completed", effect: secret },
    ]) {
      session.inputCredential = async () => receipt;
      await assert.rejects(
        inputCredentialField(session, input, context, { credentialsDirectory }),
        (error) =>
          error.code === "MOBILE_CREDENTIAL_INPUT_FAILED" &&
          error.effect === "unknown" &&
          !JSON.stringify(error).includes(secret),
      );
    }
  }));

test("failure during final observation has no dispatched effect and does not expose its message", async () =>
  fixture(async ({ input, session, secret, credentialsDirectory }) => {
    let observed = false;
    session.observe = async () => {
      if (observed) throw new MobileError("MOBILE_CANCELLED", secret);
      observed = true;
      return { foregroundApp: { id: input.appId } };
    };
    await assert.rejects(
      inputCredentialField(session, input, context, { credentialsDirectory }),
      (error) =>
        error.code === "MOBILE_CANCELLED" &&
        error.effect === "no_effect" &&
        !String(error).includes(secret),
    );
  }));

test("revoking only credential access during observation prevents secret dispatch despite ordinary write access", async () =>
  fixture(async ({ input, session, credentialsDirectory, calls }) => {
    let credentialAllowed = true,
      observations = 0;
    const observe = session.observe;
    session.observe = async () => {
      const value = await observe();
      if (++observations === 2) credentialAllowed = false;
      return value;
    };
    await assert.rejects(
      inputCredentialField(
        session,
        input,
        {
          authorize(target) {
            if (
              target.access.startsWith("credentials.input.") &&
              !credentialAllowed
            )
              throw Object.assign(new Error("Credential grant revoked"), {
                code: "forbidden",
              });
          },
        },
        { credentialsDirectory },
      ),
      (error) => error.code === "forbidden" && error.effect === "no_effect",
    );
    assert.equal(
      calls.some((call) => typeof call === "object"),
      false,
    );
  }));

test("credential-specific authorization remains required at the driver's actual I/O boundary", async () =>
  fixture(async ({ input, session, credentialsDirectory }) => {
    let credentialAllowed = true,
      writes = 0;
    session.inputCredential = async (_value, call) => {
      credentialAllowed = false;
      call.authorize({
        type: "connection",
        value: session.device.id,
        access: "write",
      });
      writes++;
      return { status: "completed", effect: "unknown" };
    };
    await assert.rejects(
      inputCredentialField(
        session,
        input,
        {
          authorize(target) {
            if (
              target.access.startsWith("credentials.input.") &&
              !credentialAllowed
            )
              throw Object.assign(new Error("Credential grant revoked"), {
                code: "forbidden",
              });
          },
        },
        { credentialsDirectory },
      ),
      (error) => error.code === "forbidden" && error.effect === "unknown",
    );
    assert.equal(writes, 0);
  }));

test("credential App, file and selected field cannot be changed while observation is pending", async () =>
  fixture(async ({ input, session, credentialsDirectory, secret, calls }) => {
    const ready = Promise.withResolvers();
    const observe = session.observe;
    let first = true;
    session.observe = async () => {
      if (first) {
        first = false;
        await ready.promise;
      }
      return observe();
    };
    const loaded = inputCredentialField(session, input, context, {
      credentialsDirectory,
    });
    input.appId = "com.other.app";
    input.field = "username";
    input.credentialsPath = "/unapproved/other.json";
    ready.resolve();
    const result = await loaded;
    assert.equal(result.appId, "com.nexum.test");
    assert.equal(result.field, "password");
    assert.deepEqual(
      calls.find((call) => typeof call === "object"),
      { expectedAppId: "com.nexum.test", text: secret },
    );
  }));
