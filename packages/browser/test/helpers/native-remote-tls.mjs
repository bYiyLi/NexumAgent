import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

// Linux Chrome M146+ uses ${XDG_DATA_HOME:-$HOME/.local/share}/pki/nssdb,
// unless the legacy $HOME/.pki/nssdb exists. Both HOME and XDG_DATA_HOME of
// the owned Chrome are isolated; this helper never opens the user's trust DB.
// https://chromium.googlesource.com/chromium/src/+/main/docs/linux/cert_management.md
// https://chromium.googlesource.com/chromium/src/+/HEAD/crypto/nss_util.cc
export function preparePrivateNssDatabase(home, { certificate, certutil }) {
  assert.equal(process.platform, "linux", "BLOCKED: private NSS trust preparation requires the real Linux Chrome fixture.");
  assert.ok(path.isAbsolute(home) && realpathSync(home) === home);
  assert.deepEqual(readdirSync(home), [], "Only a new, empty fixture HOME may receive the test CA.");
  assert.ok(path.isAbsolute(certificate) && path.isAbsolute(certutil));
  const ca = new X509Certificate(readFileSync(certificate));
  assert.equal(ca.ca, true, "The fixture must supply its dedicated test CA, not a leaf or user certificate.");
  const dataHome = path.join(home, ".local", "share"), database = path.join(dataHome, "pki", "nssdb");
  assert.equal(existsSync(path.join(home, ".pki", "nssdb")), false);
  mkdirSync(database, { recursive: true, mode: 0o700 });
  const environment = { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: dataHome };
  const run = args => execFileSync(certutil, args, { env: environment, encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
  run(["-N", "--empty-password", "-d", `sql:${database}`]);
  run(["-A", "-d", `sql:${database}`, "-n", "Nexum isolated Remote acceptance CA", "-t", "C,,", "-i", certificate]);
  const imported = new X509Certificate(run(["-L", "-d", `sql:${database}`, "-n", "Nexum isolated Remote acceptance CA", "-a"]));
  assert.equal(imported.fingerprint256, ca.fingerprint256, "The actual private NSS certificate must match the fixture CA.");
  for (const name of readdirSync(database)) chmodSync(path.join(database, name), 0o600);
  return { dataHome, database, fingerprint256: ca.fingerprint256 };
}
