import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SourceTextModule, SyntheticModule, createContext } from "node:vm";
import test from "node:test";

const extension = fileURLToPath(new URL("../browser-extension/dist/", import.meta.url));
const sizes = [16, 32, 48, 128];

for (const profile of ["development", "production"]) {
  test(`${profile} extension includes branded connection Popup, Options and the welcome entry`, async () => {
    const folder = path.join(extension, profile);
    const manifest = JSON.parse(readFileSync(path.join(folder, "manifest.json"), "utf8"));
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.incognito, "spanning");
    assert.equal(manifest.action.default_popup, "popup.html");
    assert.deepEqual(manifest.options_ui, { page: "options.html", open_in_tab: true });
    const popup = readFileSync(path.join(folder, "popup.html"), "utf8");
    assert.match(popup, /href="https:\/\/nexum\.y2l\.top\/"/);
    assert.match(popup, /src="popup\.js"/);
    assert.match(readFileSync(path.join(folder, "options.html"), "utf8"), /src="options\.js"/);
    const icons = Object.fromEntries(sizes.map((size) => [size, `icon-${size}.png`]));
    assert.deepEqual(manifest.icons, icons);
    assert.deepEqual(manifest.action.default_icon, icons);
    for (const size of sizes) {
      const png = readFileSync(path.join(folder, icons[size]));
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(png.readUInt32BE(16), size);
      assert.equal(png.readUInt32BE(20), size);
    }

    const chrome = {};
    const context = createContext({ chrome });
    const worker = new SourceTextModule(readFileSync(path.join(folder, "worker.js"), "utf8"), { context });
    const stub = (names, values) => new SyntheticModule(names, function () {
      for (const name of names) this.setExport(name, values[name]);
    }, { context });
    const actualProfile = await import(new URL("../browser-extension/dist/" + profile + "/profile.js", import.meta.url));
    let connectedRevision, initialization, starts = 0, bootstrapReads = 0;
    const dependencies = {
      "./profile.js": stub(["profile", "extensionVersion", "assetRevision"], actualProfile),
      "./connection-controller.js": stub(["createConnectionController"], { createConnectionController: (options) => {
        assert.equal(options.chrome, chrome);
        assert.equal(options.profile, profile);
        assert.equal(typeof options.loadBootstrap, "function");
        assert.equal(bootstrapReads, 0, "Worker construction must keep bootstrap loading cold");
        connectedRevision = options.assetRevision;
        return { start: () => {
          starts++;
          initialization = Promise.resolve(options.loadBootstrap()).then(value => {
            assert.equal(value, undefined, "The public unconfigured bootstrap keeps the existing connection selection");
          });
          return initialization;
        } };
      } }),
      "./bootstrap.js": stub(["readAgentBootstrap"], { readAgentBootstrap: async (options) => {
        bootstrapReads++;
        assert.equal(options.chrome, chrome);
        assert.equal(options.profile, profile);
        return undefined;
      } }),
    };
    await worker.link((specifier) => {
      assert.ok(Object.hasOwn(dependencies, specifier), "Unexpected Worker module: " + specifier);
      return dependencies[specifier];
    });
    assert.equal(bootstrapReads, 0);
    assert.equal(starts, 0);
    await worker.evaluate();
    await initialization;
    assert.match(connectedRevision,/^[0-9a-f]{64}$/);
    assert.equal(connectedRevision,actualProfile.assetRevision);
    assert.equal(starts, 1);
    assert.equal(bootstrapReads, 1);
  });
}
