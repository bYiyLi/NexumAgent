import { MobileError, assertActive } from "../core/errors.js";
import type {
  ActionReceipt,
  MobileCallContext,
  MobileSession,
} from "../core/types.js";
import {
  absolutePath,
  plainObject,
  readBoundedText,
  requireIdentifier,
  safeJson,
} from "./storage.js";

export interface CredentialFieldInput {
  appId: string;
  credentialsPath: string;
  field: "username" | "password" | "otp";
}

export interface CredentialSession extends MobileSession {
  inputCredential?(
    input: { expectedAppId: string; text: string },
    context?: MobileCallContext,
  ): Promise<ActionReceipt>;
}

/** Reads one explicitly approved App-bound field directly into the focused device control. */
export async function inputCredentialField(
  session: CredentialSession,
  input: CredentialFieldInput,
  context?: MobileCallContext,
) {
  assertActive(context);
  if (!context?.authorize)
    throw new MobileError(
      "MOBILE_CREDENTIAL_APPROVAL_REQUIRED",
      "Credential input requires current explicit authorization.",
    );
  if (!session.inputCredential)
    throw new MobileError(
      "MOBILE_CREDENTIAL_INPUT_UNAVAILABLE",
      "The current driver needs an App-bound credential input operation. Use user takeover.",
    );
  requireIdentifier(input.appId, "App ID");
  if (!["username", "password", "otp"].includes(input.field))
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "The credential field is invalid.",
    );
  const file = absolutePath(input.credentialsPath);
  context.authorize({
    type: "connection",
    value: session.device.id,
    access: `credentials.input.${input.appId}.${input.field}`,
  });
  const observation = await session.observe(context);
  if (observation.foregroundApp?.id !== input.appId)
    throw new MobileError(
      "MOBILE_CREDENTIAL_APP_MISMATCH",
      "The approved App must be foreground before credential input.",
    );
  context.authorize({ type: "path", value: file, access: "credentials.read" });
  let value: string | undefined;
  try {
    const credential = safeJson(
      await readBoundedText(file, 32 * 1024, context),
    );
    if (
      !plainObject(credential) ||
      Object.keys(credential).some(
        (key) => !["schemaVersion", "appId", "fields"].includes(key),
      ) ||
      credential.schemaVersion !== 1 ||
      credential.appId !== input.appId ||
      !plainObject(credential.fields) ||
      Object.keys(credential.fields).some(
        (key) => !["username", "password", "otp"].includes(key),
      )
    ) {
      throw new MobileError(
        "MOBILE_INVALID_CREDENTIAL",
        "The credential file must match the approved App and format.",
      );
    }
    const selected = credential.fields[input.field];
    if (
      typeof selected !== "string" ||
      !selected ||
      selected.length > 4096 ||
      selected.includes("\0")
    ) {
      throw new MobileError(
        "MOBILE_INVALID_CREDENTIAL",
        "The selected credential field is unavailable.",
      );
    }
    value = selected;
    assertActive(context);
    // Revalidate the actual App immediately before dispatch, after asynchronous filesystem I/O.
    const current = await session.observe(context);
    if (current.foregroundApp?.id !== input.appId)
      throw new MobileError(
        "MOBILE_CREDENTIAL_APP_MISMATCH",
        "The approved App changed before credential input.",
      );
    const receipt = await session.inputCredential(
      { expectedAppId: input.appId, text: value },
      context,
    );
    return {
      appId: input.appId,
      field: input.field,
      status: receipt.status,
      effect: receipt.effect,
    };
  } catch (error) {
    if (
      error instanceof MobileError &&
      [
        "MOBILE_INVALID_CREDENTIAL",
        "MOBILE_CREDENTIAL_APP_MISMATCH",
        "MOBILE_INVALID_KNOWLEDGE",
        "MOBILE_CANCELLED",
        "MOBILE_DEADLINE_EXCEEDED",
      ].includes(error.code)
    )
      throw error;
    throw new MobileError(
      "MOBILE_CREDENTIAL_INPUT_FAILED",
      "The credential input did not complete. Verify the device state before another attempt.",
      { effect: value === undefined ? "no_effect" : "unknown" },
    );
  } finally {
    value = undefined;
  }
}
