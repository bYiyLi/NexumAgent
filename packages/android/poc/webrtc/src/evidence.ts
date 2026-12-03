interface AudioMeasurements {
  samples: number;
  peak: number;
  rms: number;
  frequencyHz?: number;
  sampleRate?: number;
  channels?: number;
}

/** Evidence gates requested audio directions without treating RTP presence as decoded sound. */
export function audioEvidenceFailures(input: { audio?: boolean; microphone?: boolean; syntheticAudio?: boolean; durationMs?: number }, sentPackets: number,
  native: Record<string, unknown> | undefined, received: AudioMeasurements): string[] {
  const failures: string[] = [];
  if (input.audio) {
    if (sentPackets < 1) failures.push("node_to_android_audio_not_sent");
    const remote = native?.remoteAudio as Record<string, unknown> | undefined;
    if (!positive(remote?.samples)) failures.push("node_to_android_audio_not_decoded");
    else if (!positive(remote?.peak) || !positive(remote?.rms)) failures.push("node_to_android_audio_silent");
    else if (typeof remote?.frequencyHz !== "number" || !Number.isFinite(remote.frequencyHz) ||
        remote.frequencyHz < 420 || remote.frequencyHz > 460) failures.push("node_to_android_audio_frequency_mismatch");
    if (positive(input.durationMs) && !sufficientSamples(remote, input.durationMs)) failures.push("node_to_android_audio_duration_incomplete");
  }
  if (input.microphone) {
    if (!positive(received.samples)) failures.push("android_to_node_microphone_not_received");
    else if (!positive(received.peak) || !positive(received.rms)) failures.push("android_to_node_microphone_silent");
    if (positive(input.durationMs) && !sufficientSamples(received, input.durationMs)) failures.push("android_to_node_microphone_duration_incomplete");
  }
  if (input.syntheticAudio) {
    if (!positive(received.samples)) failures.push("android_to_node_synthetic_audio_not_received");
    else if (!positive(received.peak) || !positive(received.rms)) failures.push("android_to_node_synthetic_audio_silent");
    else if (typeof received.frequencyHz !== "number" || !Number.isFinite(received.frequencyHz) ||
        received.frequencyHz < 420 || received.frequencyHz > 460) failures.push("android_to_node_synthetic_audio_frequency_mismatch");
    if (positive(input.durationMs) && !sufficientSamples(received, input.durationMs)) failures.push("android_to_node_synthetic_audio_duration_incomplete");
  }
  return failures;
}

function sufficientSamples(value: unknown, durationMs: number): boolean {
  const pcm = value as Record<string, unknown> | undefined;
  if (!positive(pcm?.samples) || !positive(pcm?.sampleRate)) return false;
  const channels = pcm.channels;
  return positive(channels) && pcm.samples / (pcm.sampleRate * channels) >= durationMs / 2000;
}

export function audioOutputEvidenceFailures(input: { audio?: boolean; decodedSinkOnly?: boolean },
  native: Record<string, unknown> | undefined): string[] {
  if (!input.audio) return [];
  const failures: string[] = [];
  if (native?.audioOutput !== (input.decodedSinkOnly ? "decoded-sink" : "speaker")) failures.push("android_audio_output_mismatch");
  const diagnostics = native?.audioDiagnostics as Record<string, unknown> | undefined;
  if (diagnostics?.receiverAttached !== true) failures.push("android_audio_receiver_not_attached");
  if (diagnostics?.playoutEnabled !== !input.decodedSinkOnly) failures.push("android_audio_playout_state_mismatch");
  return failures;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function connectionEvidenceFailures(peerState: string, nativeState: unknown, interrupted: boolean): string[] {
  const failures: string[] = [];
  if (peerState !== "connected") failures.push("node_peer_not_connected_at_capture_end");
  if (nativeState !== "connected") failures.push("android_peer_not_connected_at_capture_end");
  if (interrupted) failures.push("connection_interrupted_during_capture");
  return failures;
}
