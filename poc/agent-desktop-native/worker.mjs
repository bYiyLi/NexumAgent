import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";

const require = createRequire(workerData.packageJson);
const koffi = require("koffi");
const ffi = koffi.load(workerData.libPath);

const abi = ffi.func("uint32_t ad_abi_version(void)");
const init = ffi.func("int32_t ad_init(uint32_t expected_major)");
const version = ffi.func("int32_t ad_version(_Out_ void **out)");
const freeString = ffi.func("void ad_free_string(void *value)");
const lastErrorCode = ffi.func("int32_t ad_last_error_code(void)");
const lastErrorMessage = ffi.func("const char *ad_last_error_message(void)");
const createAdapter = ffi.func("void *ad_adapter_create(void)");
const destroyAdapter = ffi.func("void ad_adapter_destroy(void *adapter)");
const checkPermissions = ffi.func("int32_t ad_check_permissions(const void *adapter)");
const status = ffi.func("int32_t ad_status(const void *adapter, _Out_ void **out)");
const dragParamsSize = ffi.func("size_t ad_drag_params_size(void)");

const point = koffi.struct("AdPoint", { x: "double", y: "double" });
const drag = koffi.struct("AdDragParams", {
  from: point,
  to: point,
  duration_ms: "uint64_t",
  drop_delay_ms: "uint64_t",
});

const system = koffi.load("/usr/lib/libSystem.B.dylib");
const getenv = system.func("const char *getenv(const char *name)");

const result = { role: workerData.role, node: process.version, abi: abi() };

if (workerData.role === "writer") {
  result.initOk = init(7);
  result.initMismatch = init(6);
  result.writerErrorCode = lastErrorCode();
  result.writerErrorMessage = lastErrorMessage();

  const barrier = new Int32Array(workerData.shared);
  Atomics.store(barrier, 0, 1);
  Atomics.notify(barrier, 0);

  result.jsEnvBefore = process.env.AGENT_DESKTOP_HOME ?? null;
  process.env.AGENT_DESKTOP_HOME = workerData.workerEnv;
  result.jsEnvAfter = process.env.AGENT_DESKTOP_HOME ?? null;
  result.cGetenvAfterWorkerMutation = getenv("AGENT_DESKTOP_HOME");

  result.dragSizeReported = String(dragParamsSize());
  result.dragSizeKoffi = koffi.sizeof(drag);

  let versionFreeLoops = 0;
  let versionText = "";
  for (let i = 0; i < 1000; i++) {
    const out = [null];
    const code = version(out);
    if (code !== 0 || !out[0]) throw new Error("ad_version failed at iteration " + i);
    versionText = koffi.decode.string(out[0]);
    freeString(out[0]);
    versionFreeLoops++;
  }
  result.versionFreeLoops = versionFreeLoops;
  result.versionText = versionText;
  result.writerErrorAfterSuccess = lastErrorCode();
  result.writerMessageAfterSuccess = lastErrorMessage();

  const nullOut = [null];
  result.nullAdapterStatus = status(null, nullOut);
  result.nullAdapterOutIsNull = nullOut[0] === null;
  result.nullAdapterErrorCode = lastErrorCode();
  result.nullAdapterErrorMessage = lastErrorMessage();

  const adapter = createAdapter();
  result.adapterCreated = adapter !== null && adapter !== 0n;
  if (result.adapterCreated) {
    result.permissionResult = checkPermissions(adapter);
    const out = [null];
    result.statusResult = status(adapter, out);
    result.statusJson = out[0] ? koffi.decode.string(out[0]) : null;
    if (out[0]) freeString(out[0]);
    destroyAdapter(adapter);
    result.adapterDestroyed = true;
    if (result.statusJson) {
      const envelope = JSON.parse(result.statusJson);
      result.statusOk = envelope.ok === true;
      result.rustStateRoot = envelope.data?.state_root ?? envelope.state_root ?? null;
    }
  }
} else {
  const barrier = new Int32Array(workerData.shared);
  result.barrier = Atomics.wait(barrier, 0, 0, 10000);
  result.readerInitialErrorCode = lastErrorCode();
  result.readerInitialErrorMessage = lastErrorMessage();
  result.initOk = init(7);
  result.readerErrorAfterInit = lastErrorCode();
}

parentPort.postMessage(result);
