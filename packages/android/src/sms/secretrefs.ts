import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { assertActive, MobileError } from "../core/errors.js";
import type { MobileCallContext } from "../core/types.js";

export interface SmsSendSecret {
  recipient: string;
  message: string;
}
export function smsCredentialRef(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) ||
    value === "." ||
    value === ".."
  )
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Select a valid SMS credential reference.",
    );
}
export function wellFormedText(
  value: unknown,
  maximum: number,
): value is string {
  return (
    typeof value === "string" && value.length <= maximum && value.isWellFormed()
  );
}

/** Opens exactly one configured feature file, never a model-selected path. No secrets enter errors. */
export async function readSmsSecret(
  dataDirectory: string | undefined,
  reference: string,
  context: MobileCallContext,
): Promise<SmsSendSecret> {
  smsCredentialRef(reference);
  if (
    !dataDirectory ||
    !path.isAbsolute(dataDirectory) ||
    dataDirectory.includes("\0")
  )
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "Configure the Android extension data directory for SMS references.",
    );
  assertActive(context);
  const directory = path.join(
    path.normalize(dataDirectory),
    "sms",
    "credentials",
  );
  const file = path.join(directory, `${reference}.json`);
  const authorize = () => {
    assertActive(context);
    try {
      context.authorize?.({
        type: "path",
        value: file,
        access: "sms.credentials.read",
      });
      context.authorize?.({ type: "path", value: file, access: "read" });
    } catch {
      throw new MobileError(
        "MOBILE_PERMISSION_REQUIRED",
        "The current SMS reference is not authorized.",
      );
    }
  };
  let bytes: Buffer | undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    authorize();
    if (
      (await realpath(directory)) !== directory ||
      (await realpath(file)) !== file
    )
      throw new Error("redirected");
    authorize();
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const opened = await handle.stat({ bigint: true });
    const current = await stat(file, { bigint: true });
    if (
      !opened.isFile() ||
      opened.size > 32_768n ||
      opened.nlink !== 1n ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      (await realpath(file)) !== file
    )
      throw new Error("unsafe");
    bytes = Buffer.alloc(32_769);
    let length = 0;
    while (length < bytes.length) {
      assertActive(context);
      const read = await handle.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length > 32_768) throw new Error("too_large");
    authorize();
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, length),
      ),
    );
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("shape");
    const raw = value as Record<string, unknown>;
    if (
      Object.keys(raw).sort().join(",") !==
        "message,purpose,recipient,schemaVersion" ||
      raw.schemaVersion !== 1 ||
      raw.purpose !== "sms-send" ||
      typeof raw.recipient !== "string" ||
      !/^\+[1-9][0-9]{1,14}$/.test(raw.recipient) ||
      !wellFormedText(raw.message, 4096) ||
      !raw.message ||
      raw.message.includes("\0")
    )
      throw new Error("shape");
    return { recipient: raw.recipient, message: raw.message };
  } catch (cause) {
    assertActive(context);
    if (
      cause instanceof MobileError &&
      ["MOBILE_CONFIGURATION_REQUIRED", "MOBILE_PERMISSION_REQUIRED"].includes(
        cause.code,
      )
    )
      throw cause;
    throw new MobileError(
      "MOBILE_SMS_CREDENTIAL_UNAVAILABLE",
      "The approved SMS reference could not be read safely.",
    );
  } finally {
    bytes?.fill(0);
    try {
      await handle?.close();
    } catch {
      /* The file descriptor never escapes this read. */
    }
  }
}
