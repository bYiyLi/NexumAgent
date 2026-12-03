import path from "node:path";
import { MobileError, assertActive } from "../core/errors.js";
import type {
  MobileAction,
  MobileCallContext,
  MobileSession,
} from "../core/types.js";
import {
  AndroidAppCards,
  type AppCardProviderOptions,
} from "../knowledge/app-cards.js";
import { MobileMemory, type MemoryInput } from "../knowledge/memory.js";
import {
  inputCredentialField,
  type CredentialFieldInput,
} from "../knowledge/credentials.js";
import {
  MobileRecorder,
  replayMacro,
  type MobileRecording,
  type RecordedStep,
} from "../recording/index.js";

function publicStep(step: RecordedStep) {
  const { screenshot, ...value } = step;
  return {
    ...value,
    ...(screenshot
      ? {
          screenshot: {
            mimeType: screenshot.mimeType,
            width: screenshot.width,
            height: screenshot.height,
            byteLength: screenshot.data.byteLength,
          },
        }
      : {}),
  };
}
function publicRecording(recording: MobileRecording) {
  return { ...recording, steps: recording.steps.map(publicStep) };
}

/** Shared business operations for ordinary clients and the Nexum adapter. */
export class MobileKnowledgeService {
  readonly #dataDirectory?: string;
  readonly #appCards: AndroidAppCards;
  readonly #recordings = new Map<
    string,
    { session: MobileSession; recorder: MobileRecorder }
  >();
  #disposed = false;
  constructor(dataDirectory?: string, appCards?: AppCardProviderOptions) {
    if (
      dataDirectory !== undefined &&
      (!path.isAbsolute(dataDirectory) || dataDirectory.includes("\0"))
    )
      throw new MobileError(
        "MOBILE_CONFIGURATION_REQUIRED",
        "Configure an explicit absolute Android dataDirectory.",
      );
    this.#dataDirectory = dataDirectory;
    this.#appCards = new AndroidAppCards({
      ...appCards,
      ...(dataDirectory === undefined
        ? {}
        : { localDirectory: path.join(dataDirectory, "app-cards") }),
    });
  }
  #directory(name: string): string {
    if (!this.#dataDirectory)
      throw new MobileError(
        "MOBILE_CONFIGURATION_REQUIRED",
        "Configure an approved Android dataDirectory for App Cards and Memory.",
      );
    return path.join(this.#dataDirectory, name);
  }
  #active(context?: MobileCallContext) {
    assertActive(context);
    if (this.#disposed)
      throw new MobileError(
        "MOBILE_EXTENSION_CLOSED",
        "The Android knowledge service is closed.",
      );
  }
  async appCard(session: MobileSession, context?: MobileCallContext) {
    this.#active(context);
    return this.#appCards.load(session, context);
  }
  async memoryList(input: { appId: string }, context?: MobileCallContext) {
    this.#active(context);
    return new MobileMemory({ directory: this.#directory("memory") }).list(
      input,
      context,
    );
  }
  async memorySave(input: MemoryInput, context?: MobileCallContext) {
    this.#active(context);
    return new MobileMemory({ directory: this.#directory("memory") }).save(
      input,
      context,
    );
  }
  async memoryRemove(
    input: { appId: string; key: string },
    context?: MobileCallContext,
  ) {
    this.#active(context);
    return new MobileMemory({ directory: this.#directory("memory") }).remove(
      input,
      context,
    );
  }
  async credential(
    session: MobileSession,
    input: CredentialFieldInput,
    context?: MobileCallContext,
  ) {
    this.#active(context);
    return inputCredentialField(session, input, context, {
      credentialsDirectory: this.#directory("credentials"),
    });
  }
  start(
    session: MobileSession,
    input: { includeScreenshots?: boolean; maxSteps?: number },
    context?: MobileCallContext,
  ) {
    this.#active(context);
    context?.authorize?.({
      type: "connection",
      value: session.device.id,
      access: "recording.write",
    });
    if (this.#recordings.size >= 4)
      throw new MobileError(
        "MOBILE_OUTPUT_LIMIT",
        "The Android client retains at most four recordings. Delete a retained recording first.",
      );
    const recorder = new MobileRecorder({
      session,
      ...input,
      maxScreenshotBytes: 8 * 1024 * 1024,
    });
    const recording = recorder.snapshot();
    this.#recordings.set(recording.id, { session, recorder });
    void session.closed.then(() => {
      for (const [id, entry] of this.#recordings)
        if (entry.session === session) this.#recordings.delete(id);
    });
    return publicRecording(recording);
  }
  #recorder(
    session: MobileSession,
    recordingId: string,
    access: string,
    context?: MobileCallContext,
  ) {
    this.#active(context);
    context?.authorize?.({
      type: "connection",
      value: session.device.id,
      access,
    });
    context?.authorize?.({
      type: "resource",
      value: `android-recording:${recordingId}`,
      access,
    });
    const entry = this.#recordings.get(recordingId);
    if (!entry || entry.session !== session)
      throw new MobileError(
        "MOBILE_RECORDING_NOT_FOUND",
        "The recording is unavailable for this session.",
      );
    return entry.recorder;
  }
  async step(
    session: MobileSession,
    input: {
      recordingId: string;
      action: MobileAction;
      retainNonSensitiveText?: boolean;
    },
    context?: MobileCallContext,
  ) {
    const recorder = this.#recorder(
      session,
      input.recordingId,
      "recording.write",
      context,
    );
    return publicStep(
      await recorder.step(
        input.action,
        { retainNonSensitiveText: input.retainNonSensitiveText },
        context,
      ),
    );
  }
  get(
    session: MobileSession,
    recordingId: string,
    context?: MobileCallContext,
  ) {
    return publicRecording(
      this.#recorder(
        session,
        recordingId,
        "recording.read",
        context,
      ).snapshot(),
    );
  }
  stop(
    session: MobileSession,
    recordingId: string,
    context?: MobileCallContext,
  ) {
    return publicRecording(
      this.#recorder(session, recordingId, "recording.write", context).stop(),
    );
  }
  list(session: MobileSession, context?: MobileCallContext) {
    this.#active(context);
    context?.authorize?.({
      type: "connection",
      value: session.device.id,
      access: "recording.read",
    });
    return [...this.#recordings.values()]
      .filter((entry) => entry.session === session)
      .map((entry) => publicRecording(entry.recorder.snapshot()));
  }
  remove(
    session: MobileSession,
    recordingId: string,
    context?: MobileCallContext,
  ) {
    this.#recorder(session, recordingId, "recording.delete", context).stop();
    this.#recordings.delete(recordingId);
    return { recordingId, deleted: true };
  }
  screenshot(
    session: MobileSession,
    input: { recordingId: string; stepIndex: number },
    context?: MobileCallContext,
  ) {
    const snapshot = this.#recorder(
      session,
      input.recordingId,
      "recording.screenshot",
      context,
    ).snapshot();
    if (!Number.isSafeInteger(input.stepIndex) || input.stepIndex < 0)
      throw new MobileError(
        "MOBILE_INVALID_ARGUMENT",
        "Select a valid recording step.",
      );
    const screenshot = snapshot.steps[input.stepIndex]?.screenshot;
    if (!screenshot)
      throw new MobileError(
        "MOBILE_RECORDING_NOT_FOUND",
        "The recording step has no retained screenshot.",
      );
    return screenshot;
  }
  async replay(
    session: MobileSession,
    recordingId: string,
    context?: MobileCallContext,
  ) {
    const snapshot = this.#recorder(
      session,
      recordingId,
      "macro.replay",
      context,
    ).snapshot();
    return replayMacro(session, snapshot, context);
  }
  dispose() {
    this.#disposed = true;
    this.#recordings.clear();
  }
}
