import assert from "node:assert/strict";
import test from "node:test";
import { resolveDistributionSigningPolicy } from "./signing-policy.mjs";

test("production release explicitly supports unsigned distribution", () => {
  assert.equal(
    resolveDistributionSigningPolicy({
      profile: "production",
      releaseBuild: true,
      requested: "unsigned",
    }),
    "unsigned",
  );
});

test("production release rejects an implicit candidate signing policy", () => {
  assert.throws(
    () =>
      resolveDistributionSigningPolicy({
        profile: "production",
        releaseBuild: true,
        requested: "candidate",
      }),
    /explicitly choose unsigned or required/,
  );
});

test("trusted platform signing remains opt-in for a production release", () => {
  assert.equal(
    resolveDistributionSigningPolicy({
      profile: "production",
      releaseBuild: true,
      requested: "required",
    }),
    "required",
  );
});

test("development and local production builds keep their candidate policy", () => {
  assert.equal(
    resolveDistributionSigningPolicy({
      profile: "development",
      releaseBuild: true,
      requested: "candidate",
    }),
    "candidate",
  );
  assert.equal(
    resolveDistributionSigningPolicy({
      profile: "production",
      releaseBuild: false,
      requested: "candidate",
    }),
    "candidate",
  );
});

test("unknown profile and policy are rejected", () => {
  assert.throws(
    () =>
      resolveDistributionSigningPolicy({
        profile: "test",
        releaseBuild: true,
        requested: "unsigned",
      }),
    /Unknown Desktop profile/,
  );
  assert.throws(
    () =>
      resolveDistributionSigningPolicy({
        profile: "production",
        releaseBuild: true,
        requested: "skip",
      }),
    /Unknown signing policy/,
  );
});
