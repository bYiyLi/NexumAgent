import { MobileError, assertActive } from "../core/errors.js";
import path from "node:path";
import type {
  ActionReceipt,
  MobileCallContext,
  MobileSession,
} from "../core/types.js";
import {
  absolutePath,
  canonicalDirectory,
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

export interface CredentialSourceOptions {
  /** Trusted extension configuration; never derive this from model input. */
  credentialsDirectory: string;
}

/** Reads one explicitly approved App-bound field directly into the focused device control. */
export async function inputCredentialField(
  session: CredentialSession,
  input: CredentialFieldInput,
  context?: MobileCallContext,
  source?: CredentialSourceOptions,
) {
  assertActive(context);
  if (
    !plainObject(input) ||
    Object.keys(input).some(
      (key) => !["appId", "credentialsPath", "field"].includes(key),
    )
  )
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "The credential input is invalid.",
    );
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (
    ["appId", "credentialsPath", "field"].some(
      (key) => !descriptors[key] || !("value" in descriptors[key]!),
    )
  )
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "Credential input fields must be stable values.",
    );
  const appId = descriptors.appId!.value;
  const credentialsPath = descriptors.credentialsPath!.value;
  const field = descriptors.field!.value;
  if (
    typeof appId !== "string" ||
    typeof credentialsPath !== "string" ||
    typeof field !== "string"
  )
    throw new MobileError(
      "MOBILE_INVALID_ARGUMENT",
      "The credential input fields are invalid.",
    );
  input = { appId, credentialsPath, field };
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
  if (!source)
    throw new MobileError(
      "MOBILE_CONFIGURATION_REQUIRED",
      "Configure the extension credentials directory before credential input.",
    );
  const directory = absolutePath(source.credentialsDirectory);
  if (file !== path.join(directory, `${input.appId}.json`))
    throw new MobileError(
      "MOBILE_CREDENTIAL_SOURCE_MISMATCH",
      "Select the approved App file from the extension credentials directory.",
    );
  const credentialTarget = {
    type: "connection" as const,
    value: session.device.id,
    access: `credentials.input.${input.appId}.${input.field}`,
  };
  context.authorize(credentialTarget);
  let value: string | undefined;
  let dispatched = false;
  try {
    const observation = await session.observe(context);
    if (observation.foregroundApp?.id !== input.appId)
      throw new MobileError(
        "MOBILE_CREDENTIAL_APP_MISMATCH",
        "The approved App must be foreground before credential input.",
      );
    context.authorize({
      type: "path",
      value: file,
      access: "credentials.read",
    });
    await canonicalDirectory(directory);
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
    assertActive(context);
    context.authorize(credentialTarget);
    const credentialContext: MobileCallContext = {
      ...context,
      authorize(target) {
        assertActive(context);
        context.authorize!(credentialTarget);
        context.authorize!(target);
      },
    };
    dispatched = true;
    const receipt = await session.inputCredential(
      { expectedAppId: input.appId, text: value },
      credentialContext,
    );
    const status = receipt?.status;
    const effect = receipt?.effect;
    if (
      !receipt ||
      !["completed", "failed", "cancelled", "unknown"].includes(status) ||
      !["confirmed", "no_effect", "unknown"].includes(effect)
    )
      throw new MobileError(
        "MOBILE_CREDENTIAL_INPUT_FAILED",
        "The credential input returned an invalid receipt.",
      );
    return {
      appId: input.appId,
      field: input.field,
      status,
      effect,
    };
  } catch (error) {
    const messages: Record<string, string> = {
      MOBILE_INVALID_CREDENTIAL:
        "The approved credential file or field is invalid.",
      MOBILE_CREDENTIAL_APP_MISMATCH:
        "The approved App changed before credential input.",
      MOBILE_INVALID_KNOWLEDGE: "The approved credential file is invalid.",
      MOBILE_CANCELLED:
        "The credential input was cancelled. Verify the device before another attempt.",
      MOBILE_DEADLINE_EXCEEDED:
        "The credential input deadline expired. Verify the device before another attempt.",
    };
    if (error instanceof Error && "code" in error && error.code === "forbidden")
      throw new MobileError(
        "forbidden",
        "Current authorization does not permit this credential input.",
        {
          effect: dispatched ? "unknown" : "no_effect",
        },
      );
    if (error instanceof MobileError && Object.hasOwn(messages, error.code))
      throw new MobileError(error.code, messages[error.code]!, {
        effect: dispatched ? "unknown" : "no_effect",
      });
    throw new MobileError(
      "MOBILE_CREDENTIAL_INPUT_FAILED",
      "The credential input did not complete. Verify the device state before another attempt.",
      { effect: dispatched ? "unknown" : "no_effect" },
    );
  } finally {
    value = undefined;
  }
}
