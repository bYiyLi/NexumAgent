import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { protectWindowsPath } from "../tools/windows-private-path.mjs";

test("Windows generated assets and state inherit only user, SYSTEM and Administrator access", {
  skip: process.platform !== "win32",
}, async () => {
  const { default: koffi } = await import("koffi");
  const security = koffi.load("advapi32.dll");
  const kernel = koffi.load("kernel32.dll");
  const getSecurity = security.func("__stdcall", "GetNamedSecurityInfoW", "uint32_t",
    ["str16", "uint32_t", "uint32_t", "void *", "void *", koffi.out("void **"), "void *", koffi.out("void **")]);
  const getControl = security.func("int32_t __stdcall GetSecurityDescriptorControl(void *descriptor, _Out_ uint16_t *control, _Out_ uint32_t *revision)");
  const getAce = security.func("int32_t __stdcall GetAce(void *acl, uint32_t index, _Out_ void **ace)");
  const sidText = security.func("int32_t __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **text)");
  const free = kernel.func("void * __stdcall LocalFree(void *allocation)");
  const read = path => {
    const acl = [null], descriptor = [null];
    assert.equal(getSecurity(path, 1, 4, null, null, acl, null, descriptor), 0);
    try {
      const control = [0], revision = [0];
      assert(getControl(descriptor[0], control, revision));
      const header = koffi.decode(acl[0], "uint16_t", 4);
      const principals = [];
      for (let index = 0; index < header[2]; index++) {
        const ace = [null], text = [null];
        assert(getAce(acl[0], index, ace));
        assert.equal(koffi.decode(ace[0], "uint8_t"), 0, "Only ACCESS_ALLOWED_ACE entries are expected");
        assert(sidText(koffi.address(ace[0]) + 8n, text));
        try { principals.push(koffi.decode.string16(text[0])); } finally { free(text[0]); }
      }
      return { protected: Boolean(control[0] & 0x1000), principals };
    } finally { free(descriptor[0]); }
  };
  const root = await mkdtemp(join(await realpath(tmpdir()), "nexum-private-acl-test-"));
  try {
    await protectWindowsPath(root, true);
    const parent = read(root);
    assert.equal(parent.protected, true);
    assert.equal(parent.principals.length, 3);
    assert(parent.principals.includes("S-1-5-18"));
    assert(parent.principals.includes("S-1-5-32-544"));
    assert(!parent.principals.includes("S-1-1-0"));
    const child = join(root, "state");
    await mkdir(child);
    assert.deepEqual(new Set(read(child).principals), new Set(parent.principals));
    const helper = join(root, "helper.exe");
    await writeFile(helper, "private test artifact");
    await protectWindowsPath(helper);
    const file = read(helper);
    assert.equal(file.protected, true);
    assert.deepEqual(new Set(file.principals), new Set(parent.principals));
  } finally {
    await rm(root, { recursive: true, force: true });
    security.unload();
    kernel.unload();
  }
});
