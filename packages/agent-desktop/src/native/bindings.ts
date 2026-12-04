import koffi, { type LibraryHandle, type TypeObject } from "koffi";
import data from "./abi.generated.json" with { type: "json" };
import { abiMajor, koffiVersion } from "./artifacts.js";

type TypeSpec = string | TypeObject;

interface Declaration { name: string; type: string; count?: number }
export type SymbolName = keyof typeof data.functions;
export type Functions = { [K in SymbolName]: ReturnType<LibraryHandle["func"]> };
const typeName = (type: string) => type.replace(/\bconst\b/g, "").replace(/\s+/g, " ").trim();
const pointerLevels = (type: string) => type.replace(/[^*]/g, "").length;
const baseType = (type: string) => type.replace(/\*/g, "").trim();
let typeTable: Map<string, TypeObject> | undefined;

function types(): Map<string, TypeObject> {
  if (typeTable) return typeTable;
  const result = new Map<string, TypeObject>();
  for (const name of [...data.opaque, ...Object.keys(data.structs)]) result.set(name, koffi.opaque(name));
  for (const [name, item] of Object.entries(data.enums)) {
    result.set(name, koffi.enumeration(name, item.values, item.storage));
  }
  for (const [name, members] of Object.entries(data.structs)) {
    const fields = Object.fromEntries((members as Declaration[]).map((member) => {
      const type = resolveType(result, member.type, true);
      return [member.name, member.count === undefined ? type : koffi.array(type, member.count)];
    }));
    result.set(name, koffi.struct(result.get(name)!, fields));
  }
  result.set("AdLogCallback", koffi.proto("void AdLogCallback(int32_t level, const char *msg)"));
  typeTable = result;
  return result;
}

function resolveType(table: Map<string, TypeObject>, declaration: string, rawString: boolean): TypeSpec {
  const type = typeName(declaration);
  const pointers = pointerLevels(type);
  const base = baseType(type);
  if (base === "char" && pointers > 0) {
    if (pointers === 1 && !rawString) return "str";
    return koffi.pointer("void", pointers);
  }
  const mapped = table.get(base) ?? base;
  return pointers ? koffi.pointer(mapped, pointers) : mapped;
}

const sizeGetters = {
  AdAction: "ad_action_size", AdActionResult: "ad_action_result_size",
  AdActionStep: "ad_action_step_size", AdDisplayInfo: "ad_display_info_size",
  AdDragParams: "ad_drag_params_size", AdElementState: "ad_element_state_size",
  AdExactRefEntry: "ad_exact_ref_entry_size", AdExactSurfaceInfo: "ad_exact_surface_info_size",
  AdExactWindowInfo: "ad_exact_window_info_size", AdRefEntry: "ad_ref_entry_size",
  AdWaitArgs: "ad_wait_args_size", AdCommandOutput: "ad_command_output_size",
} as const;

export function loadBindings(path: string) {
  if (koffi.version !== koffiVersion) throw new Error("Unexpected Desktop Koffi version");
  const table = types();
  const library = koffi.load(path);
  try {
    const entries = (Object.entries(data.functions) as [SymbolName, { result: string; params: Declaration[] }][]).map(([name, spec]) => {
      const output = resolveType(table, spec.result, false);
      const parameters = spec.params.map((parameter) => {
        const type = resolveType(table, parameter.type, name === "ad_free_string");
        if (["out", "out_handle", "dismissed_out", "failed_out"].includes(parameter.name) && name !== "ad_command_output_free") return koffi.out(type);
        return type;
      });
      return [name, library.func(name, output, parameters)] as const;
    });
    const ffi = Object.fromEntries(entries) as Functions;
    if (ffi.ad_abi_version() !== abiMajor || ffi.ad_init(abiMajor) !== 0) {
      throw new Error("Agent Desktop native ABI mismatch");
    }
    for (const [name, size] of Object.entries(data.sizes)) {
      if (koffi.sizeof(name) !== size) throw new Error("Native structure size differs for " + name);
    }
    for (const { name, field, offset } of data.offsets) {
      if (koffi.offsetof(name, field) !== offset) throw new Error("Native field offset differs for " + name + "." + field);
    }
    for (const [name, getter] of Object.entries(sizeGetters)) {
      if (Number(ffi[getter]()) !== koffi.sizeof(name)) throw new Error("Native library does not match " + name);
    }
    return { ffi, library };
  } catch (error) {
    library.unload();
    throw error;
  }
}

export type DesktopNativeDiagnostic = {
  code: number;
  message: string | null;
  suggestion: string | null;
  platformDetail: string | null;
  details: unknown;
  disposition: unknown;
};

export function lastError(ffi: Functions): DesktopNativeDiagnostic {
  const code = ffi.ad_last_error_code();
  const message = ffi.ad_last_error_message();
  const suggestion = ffi.ad_last_error_suggestion();
  const platformDetail = ffi.ad_last_error_platform_detail();
  const raw = ffi.ad_last_error_details();
  const disposition = {};
  ffi.ad_last_error_delivery_semantics(disposition);
  return { code, message, suggestion, platformDetail, details: raw ? JSON.parse(raw) : null, disposition };
}

export function copyBytes(pointer: unknown, length: number | bigint): Uint8Array {
  const count = Number(length);
  if (!Number.isSafeInteger(count) || count < 0 || count > 64 * 1024 * 1024 || count > 0 && !pointer) {
    throw new Error("Invalid Agent Desktop returned buffer");
  }
  return count ? new Uint8Array(koffi.view(pointer, count)).slice() : new Uint8Array();
}

export { koffi };
