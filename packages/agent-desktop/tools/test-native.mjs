import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { protectWindowsPath } from "./windows-private-path.mjs";

const home = await mkdtemp(join(await realpath(tmpdir()), "nexum-desktop-test-"));
const state = join(home, "state");
try {
  await protectWindowsPath(home, true);
  await mkdir(state, { mode: 0o700 });
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", fileURLToPath(new URL("../test/native.acceptance.mjs", import.meta.url)), fileURLToPath(new URL("../test/native-api.acceptance.mjs", import.meta.url))], {
    env: { ...process.env, AGENT_DESKTOP_HOME: join(state, "desktop") }, stdio: "inherit", timeout: 120_000,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(home, { recursive: true, force: true });
}
