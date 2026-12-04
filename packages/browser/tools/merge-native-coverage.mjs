import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { collectNativeCoverage } from "./collect-native-coverage.mjs";

// Callers select final runs explicitly, in earlier-to-later order. There is no
// directory discovery and no aggregate pass count spanning distinct identities.
export function mergeNativeCoverage(directories, packageRoot) {
  assert.ok(Array.isArray(directories) && directories.length, "Select at least one explicit completed run directory.");
  const selected = directories.map(directory => path.resolve(directory));
  assert.equal(new Set(selected).size, selected.length, "Do not select the same run twice.");
  const buckets = new Map();
  for (const directory of selected) {
    const report = collectNativeCoverage(directory, packageRoot);
    const source = JSON.parse(readFileSync(path.join(directory, "source.json"), "utf8"));
    assert.equal(report.environment.length, 1, "A selected run must have one verified platform/client identity.");
    const environment = report.environment[0];
    const browsers = [...new Map(report.browsers.map(browser => [JSON.stringify(browser), browser])).values()];
    assert.ok(browsers.length <= 1, "Mixed browser/asset versions inside one run cannot be merged.");
    const browser = browsers[0] ?? { browserVersion: "unconfirmed", assetRevision: "unconfirmed" };
    const identity = { sourceSha256: source.sourceSha256, node: environment.node,
      coreDist: source.configuration?.coreDist ?? null,
      webmcpTesting: source.configuration?.webmcpTesting ?? false,
      clientSha256: environment.clientSha256, assetRevision: browser.assetRevision, browserVersion: browser.browserVersion, platform: environment.platform, arch: environment.arch, headful: environment.headful };
    for (const key of ["sourceSha256", "node", "clientSha256", "assetRevision", "browserVersion", "platform", "arch"]) assert.ok(typeof identity[key] === "string" && identity[key].length, `Missing actual ${key}.`);
    assert.equal(source.platform, identity.platform, "Source metadata and actual native platform disagree.");
    assert.equal(source.arch, identity.arch, "Source metadata and actual native architecture disagree.");
    const key = JSON.stringify(identity);
    const bucket = buckets.get(key) ?? { identity, directories: [], selectedRuns: [] };
    bucket.directories.push(directory);
    bucket.selectedRuns.push({ directory, identity, source, eventsSha256: report.selectedRuns[0].eventsSha256 });
    buckets.set(key, bucket);
  }
  return { format: 1, recordedAt: new Date().toISOString(), selectionOrder: "explicit-earlier-to-later; latest matching file/test wins", crossIdentityAggregation: "rejected", buckets: [...buckets.values()].map(bucket => ({ ...collectNativeCoverage(bucket.directories, packageRoot), identity: bucket.identity, selectedRuns: bucket.selectedRuns })) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [output, ...directories] = process.argv.slice(2);
  assert.ok(output && path.isAbsolute(output) && directories.length, "Usage: node tools/merge-native-coverage.mjs <absolute-output.json> <explicit-earlier-run-directory> [<explicit-later-run-directory>...]");
  const report = mergeNativeCoverage(directories);
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({
    report: output,
    sha256: createHash("sha256").update(readFileSync(output)).digest("hex"),
    buckets: report.buckets.map(({ identity, statuses, failedCases, memberNotObserved }) => ({
      identity,
      statuses,
      failedCases: failedCases.map(({ file, name, runDirectory }) => ({ file, name, runDirectory })),
      memberNotObserved: memberNotObserved.map(({ id, target }) => ({ id, target })),
    })),
  }));
}
