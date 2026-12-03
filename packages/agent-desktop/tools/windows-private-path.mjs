import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

let loading;

async function securityAPI() {
  if (!loading) loading = import("koffi").then(({ default: koffi }) => {
    const kernel = koffi.load("kernel32.dll");
    const security = koffi.load("advapi32.dll");
    return {
      koffi,
      currentProcess: kernel.func("void * __stdcall GetCurrentProcess()"),
      close: kernel.func("int32_t __stdcall CloseHandle(void *handle)"),
      free: kernel.func("void * __stdcall LocalFree(void *allocation)"),
      lastError: kernel.func("uint32_t __stdcall GetLastError()"),
      openToken: security.func("int32_t __stdcall OpenProcessToken(void *process, uint32_t access, _Out_ void **token)"),
      tokenInfo: security.func("int32_t __stdcall GetTokenInformation(void *token, uint32_t kind, void *buffer, uint32_t size, _Out_ uint32_t *required)"),
      sidText: security.func("int32_t __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **text)"),
      descriptor: security.func("__stdcall", "ConvertStringSecurityDescriptorToSecurityDescriptorW", "int32_t",
        ["str16", "uint32_t", koffi.out("void **"), "void *"]),
      setSecurity: security.func("__stdcall", "SetFileSecurityW", "int32_t", ["str16", "uint32_t", "void *"]),
    };
  });
  return loading;
}

/** Give generated Windows artifacts the same private DACL as an Agent Profile. */
export async function protectWindowsPath(path, directory = false) {
  if (process.platform !== "win32") return;
  const info = await lstat(path);
  if (!isAbsolute(path) || info.isSymbolicLink() || directory !== info.isDirectory()
      || !directory && !info.isFile() || await realpath(path) !== path) {
    throw new Error("Generated Windows private path must be an unredirected absolute file or directory");
  }
  const api = await securityAPI();
  const token = [null], sidText = [null], descriptor = [null];
  const check = result => {
    if (!result) throw new Error("Could not protect generated Windows path, Win32 error " + api.lastError());
  };
  try {
    check(api.openToken(api.currentProcess(), 0x0008, token));
    const size = [0];
    api.tokenInfo(token[0], 1, null, 0, size);
    if (size[0] < api.koffi.sizeof("void *") || size[0] > 65536) throw new Error("Invalid Windows token user buffer size");
    const user = Buffer.alloc(size[0]);
    check(api.tokenInfo(token[0], 1, user, user.length, size));
    check(api.sidText(api.koffi.decode(user, "void *"), sidText));
    const sid = api.koffi.decode.string16(sidText[0]);
    if (!/^S-1-[0-9]+(?:-[0-9]+)+$/.test(sid)) throw new Error("Invalid Windows token user SID");
    const inherit = directory ? "OICI" : "";
    const acl = "D:P" + [sid, "SY", "BA"].map(principal => `(A;${inherit};FA;;;${principal})`).join("");
    check(api.descriptor(acl, 1, descriptor, null));
    check(api.setSecurity(path, 0x80000004, descriptor[0]));
  } finally {
    if (descriptor[0]) api.free(descriptor[0]);
    if (sidText[0]) api.free(sidText[0]);
    if (token[0]) api.close(token[0]);
  }
}
