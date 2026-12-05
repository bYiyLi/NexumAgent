import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createHash, createPublicKey } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assetRevision, profileSource, revisionSource } from "./asset-revision.mjs";

export function extensionId(key) {
  const der = createPublicKey({
    key: Buffer.from(key, "base64"),
    format: "der",
    type: "spki",
  }).export({ type: "spki", format: "der" });
  return [...createHash("sha256").update(der).digest().subarray(0, 16)]
    .flatMap((b) => [
      String.fromCharCode(97 + (b >> 4)),
      String.fromCharCode(97 + (b & 15)),
    ])
    .join("");
}
export async function buildExtensions(
  destination = path.join(path.dirname(fileURLToPath(import.meta.url)), "dist"),
) {
  const source = path.dirname(fileURLToPath(import.meta.url));
  const release = JSON.parse(
    await readFile(path.join(source, "release-info.json"), "utf8"),
  );
  const { routeDefinitions } = await import("./router.js");
  await writeFile(
    path.join(source, "route-manifest.json"),
    JSON.stringify(
      routeDefinitions.map(({ method, needsTab, mutating }) => ({
        method,
        needsTab,
        mutating,
      })),
      null,
      2,
    ) + "\n",
  );
  const files = [
    "worker.js",
    "router.js",
    "page.js",
    "semantic-observation.js",
    "annotation.js",
    "network.js",
    "diagnostics.js",
    "storage.js",
    "visual-debugging.js",
    "performance.js",
    "accessibility-audit.js",
    "connection.js",
    "remote-discovery.js",
    "connection-settings.js",
    "connection-controller.js",
    "bootstrap.js",
    "connection-ui.js",
    "connection-ui.css",
    "popup.html",
    "popup.js",
    "options.html",
    "options.js",
    "transport.js",
    "errors.js",
    "deadline.js",
    "keyboard.js",
    "native-node.js",
    "clipboard.js",
    "frames.js",
    "evaluate.js",
    "visual.js",
    "pointer-path.js",
    "page-data.js",
    "assets.js",
    "site-source.js",
    "icon-16.png",
    "icon-32.png",
    "icon-48.png",
    "icon-128.png",
  ];
  const sharedAssets = new Map(await Promise.all(files.map(async (name) =>
    [name, await readFile(path.join(source, name))],
  )));
  const axeRoot = new URL("../node_modules/axe-core/", import.meta.url);
  const axePackage = JSON.parse(await readFile(new URL("package.json", axeRoot), "utf8"));
  if (axePackage.version !== "4.14.1" || axePackage.license !== "MPL-2.0")
    throw new Error("The accessibility audit asset does not match the fixed dependency.");
  sharedAssets.set("axe-core.js", await readFile(new URL("axe.min.js", axeRoot)));
  sharedAssets.set("axe-core.LICENSE.txt", await readFile(new URL("LICENSE", axeRoot)));
  for (const [profile, info] of Object.entries(release.profiles)) {
    if (extensionId(info.key) !== info.extensionId || info.profile !== profile)
      throw new Error("Invalid fixed plugin identity.");
    const start = profile === "development" ? 29030 : 29040;
    if (info.port !== start || info.portEnd !== start + 9)
      throw new Error("Invalid fixed plugin port range.");
    const target = path.join(destination, profile);
    await mkdir(target, { recursive: true });
    const assets = new Map(sharedAssets);
    const profileCode = profileSource(profile, release.extensionVersion);
    assets.set("profile.js", profileCode);
    assets.set("manifest.json", JSON.stringify(
        {
          manifest_version: 3,
          incognito: "spanning",
          name:
            profile === "development"
              ? "Nexum browser (development)"
              : "Nexum browser",
          version: release.extensionVersion,
          key: info.key,
          minimum_chrome_version: "125",
          background: { service_worker: "worker.js", type: "module" },
          icons: { "16": "icon-16.png", "32": "icon-32.png", "48": "icon-48.png", "128": "icon-128.png" },
          action: {
            default_title: "Nexum Browser 连接状态",
            default_popup: "popup.html",
            default_icon: { "16": "icon-16.png", "32": "icon-32.png", "48": "icon-48.png", "128": "icon-128.png" },
          },
          options_ui: { page: "options.html", open_in_tab: true },
          permissions: [
            "debugger",
            "tabs",
            "scripting",
            "storage",
            "alarms",
            "downloads",
            "history",
            "tabGroups",
            "bookmarks",
            "clipboardRead",
            "clipboardWrite",
            "webNavigation",
          ],
          host_permissions: ["http://*/*", "https://*/*"],
          content_security_policy: {
            extension_pages: `script-src 'self'; object-src 'self'; connect-src 'self' ${Array.from({ length: info.portEnd - info.port + 1 }, (_, i) => `ws://127.0.0.1:${info.port + i}`).join(" ")} ws: wss:;`,
          },
        },
        null,
        2,
      ) + "\n");
    const revision = assetRevision(assets);
    assets.set("profile.js", profileCode + revisionSource(revision));
    for (const [name, bytes] of assets)
      await writeFile(path.join(target, name), bytes);
    // Empty public template only; Agent-specific credentials are materialized
    // in a separate private installation and never contribute to assetRevision.
    await writeFile(path.join(target, "nexum-agent-bootstrap.json"), '{"version":1,"kind":"unconfigured"}\n');
  }
  return release;
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await buildExtensions(process.argv[2]);
