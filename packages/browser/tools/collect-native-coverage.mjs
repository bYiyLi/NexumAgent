import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

export function collectNativeCoverage(directory, packageRoot = fileURLToPath(new URL("../", import.meta.url))) {
  const directories = (Array.isArray(directory) ? directory : [directory]).map(value => path.resolve(value));
  const ledger = JSON.parse(readFileSync(path.join(packageRoot, "implementation.json"), "utf8"));
  const matrix = JSON.parse(readFileSync(path.join(packageRoot, "../../docs/browser/capability-matrix.json"), "utf8"));
  const definitions = new Map([...matrix.members, ...matrix.extraMembers, ...matrix.semanticObservationMembers, ...(matrix.phase55Members ?? [])].map(member => [member.id, member]));
  const readLines = file => readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const outcomes = directories.flatMap(directory => readLines(path.join(directory, "events.jsonl")).map(entry => ({ ...entry, runDirectory: directory })));
  const traces = directories.flatMap(directory => readdirSync(path.join(directory, "traces")).filter(file => file.endsWith(".jsonl")).flatMap(file => readLines(path.join(directory, "traces", file)).map(entry => ({ ...entry, runDirectory: directory }))));
  const fixtures = traces.filter(entry => entry.kind === "fixture");
  const tests = outcomes.filter(entry => entry.kind === "test");
  if (directories.length > 1) {
    const sources = new Set(directories.map(directory => {
      const source = JSON.parse(readFileSync(path.join(directory, "source.json"), "utf8"));
      return JSON.stringify({ sourceSha256: source.sourceSha256,
        coreDist: source.configuration?.coreDist ?? null,
        webmcpTesting: source.configuration?.webmcpTesting ?? false });
    }));
    const environments = new Set(fixtures.map(({ platform, arch, node, clientSha256, headful }) => JSON.stringify({ platform, arch, node, clientSha256, headful })));
    const browsers = new Set(traces.filter(entry => entry.kind === "browser").map(({ browserVersion, assetRevision }) => JSON.stringify({ browserVersion, assetRevision })));
    if (sources.size > 1 || environments.size > 1 || browsers.size > 1) throw Error("Mixed native identities cannot be aggregated; use separately reported identity buckets.");
  }
  // Explicit input order is authoritative. A newer selected failure supersedes
  // an older pass, and only calls from the selected case's own Run can count.
  const scenarioOutcome = scenario => tests.findLast(entry => entry.name === scenario.test && typeof entry.file === "string" && entry.file.replaceAll("\\", "/").endsWith("/" + scenario.file));
  const matchingCalls = (member, cases) => {
    const definition = definitions.get(member.id);
    const dialogInterface = member.target.match(/^(Alert|BeforeUnload|Confirm|Prompt)Dialog\./)?.[1] ?? definition?.sourceInterface?.match(/^(Alert|BeforeUnload|Confirm|Prompt)Dialog$/)?.[1];
    const expectedDialog = dialogInterface?.toLowerCase();
    let target = member.target;
    if (/^(Alert|BeforeUnload|Confirm|Prompt)Dialog\./.test(target)) target = "dialog." + target.split(".")[1];
    return traces.filter(entry => ["sdk", "feature"].includes(entry.kind) && cases.some(scenario => scenario.test === entry.test && scenarioOutcome(scenario)?.runDirectory === entry.runDirectory) && entry.member === target && (!expectedDialog || entry.detail === expectedDialog));
  };
  const members = ledger.publicMembers.map(member => {
    const scenarios = member.nativeCases.map(id => ({ id, ...ledger.nativeScenarios[id] }));
    const passed = scenarios.filter(scenario => scenarioOutcome(scenario)?.status === "passed");
    const calls = matchingCalls(member, passed);
    const successful = calls.filter(call => ["succeeded", "observed"].includes(call.outcome));
    const operation = member.target.startsWith("browser.waiters.") ? member.target.slice("browser.".length) : null;
    const operations = operation ? traces.filter(entry => entry.kind === "run" && passed.some(scenario => scenario.test === entry.test && scenarioOutcome(scenario)?.runDirectory === entry.runDirectory)).flatMap(entry => entry.operations ?? []).filter(entry => entry.method === operation) : [];
    const status = successful.length || operations.some(item => item.status === "succeeded") ? "passed_in_run" : passed.length ? calls.length || operations.length ? "rejection_observed" : "member_not_observed" : scenarios.some(scenario => scenarioOutcome(scenario)?.status === "failed") ? "scenario_failed" : "not_run";
    return { id: member.id, target: member.target, status, scenarios: scenarios.map(scenario => ({ id: scenario.id, file: scenario.file, test: scenario.test, status: scenarioOutcome(scenario)?.status ?? "not_run", runDirectory: scenarioOutcome(scenario)?.runDirectory })), successfulCalls: successful.length, rejectedCalls: calls.filter(call => call.outcome === "failed").map(call => call.code), operations, featureFacts: successful.filter(call => call.kind === "feature").map(({ facts, runDirectory, test }) => ({ facts, runDirectory, test })), reason: status === "member_not_observed" ? "The scenario passed, but this exact public member was not recorded. Property aliases and branches require their own actual invocation." : status === "not_run" ? "No matching completed native scenario was supplied." : undefined };
  });
  const statuses = members.reduce((result, member) => ({ ...result, [member.status]: (result[member.status] ?? 0) + 1 }), {});
  const finalTests = [...new Map(tests.map(entry => {
    const file = entry.file?.replaceAll("\\", "/");
    const canonicalFile = file?.includes("/test/") ? file.slice(file.lastIndexOf("/test/") + 1) : file;
    return [JSON.stringify([canonicalFile, entry.name]), entry];
  })).values()];
  const selectedRuns = directories.map(directory => ({ directory, ...(existsSync(path.join(directory, "source.json")) ? { source: JSON.parse(readFileSync(path.join(directory, "source.json"), "utf8")) } : {}), eventsSha256: createHash("sha256").update(readFileSync(path.join(directory, "events.jsonl"))).digest("hex") }));
  return { format: 1, recordedAt: new Date().toISOString(), selectedRuns, environment: fixtures.map(({ platform, arch, node, headful, clientSha256 }) => ({ platform, arch, node, headful, clientSha256 })).filter((item, index, all) => all.findIndex(other => JSON.stringify(other) === JSON.stringify(item)) === index), browsers: traces.filter(entry => entry.kind === "browser").map(({ browserVersion, extensionVersion, assetRevision }) => ({ browserVersion, extensionVersion, assetRevision })), testOutcomes: tests, finalTestOutcomes: finalTests, failedCases: finalTests.filter(entry => entry.status === "failed"), memberNotObserved: members.filter(entry => entry.status === "member_not_observed").map(({ id, target, scenarios }) => ({ id, target, scenarios })), diagnostics: traces.filter(entry => entry.kind === "diagnostic"), webmcp: outcomes.filter(entry => entry.kind === "webmcp"), keyboardEvidence: outcomes.filter(entry => entry.kind === "nativeKeyboardEvidence"), pointerLatency: outcomes.filter(entry => entry.kind === "pointerLatency"), nativeDispatch: outcomes.filter(entry => entry.kind === "nativeDispatchSummary"), nativeDispatchSampler: traces.filter(entry => entry.kind === "nativeDispatchSampler"), systemPointer: outcomes.filter(entry => entry.kind === "systemPointer"), screenLock: outcomes.filter(entry => entry.kind === "screenLock"), statuses, members };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, output] = process.argv.slice(2);
  if (!directory || !output) throw Error("Usage: node tools/collect-native-coverage.mjs <evidence-directory> <output.json>");
  const report = collectNativeCoverage(path.resolve(directory));
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  const sha256 = createHash("sha256").update(readFileSync(output)).digest("hex");
  console.log(JSON.stringify({ report: path.resolve(output), sha256, statuses: report.statuses }));
}
