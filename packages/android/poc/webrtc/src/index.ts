import { mkdir, open, writeFile } from "node:fs/promises";
import path from "node:path";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, usePCMU, useVP8 } from "werift";
import { Vp8Recorder } from "./video.js";
import { AudioMeasurements, pcmuTone } from "./pcmu.js";
import { audioEvidenceFailures, audioOutputEvidenceFailures, connectionEvidenceFailures } from "./evidence.js";
import { SLOW_CONSUMER_PRESET, SlowConsumerSink } from "./slow-consumer.js";

export interface WebRtcPocInput {
  endpoint: string;
  token: string;
  outputDirectory: string;
  durationMs?: number;
  connectionTimeoutMs?: number;
  audio?: boolean;
  microphone?: boolean;
  syntheticAudio?: boolean;
  decodedSinkOnly?: boolean;
  screen?: boolean;
  slowConsumer?: boolean;
  signal?: AbortSignal;
  /** Bind ICE to a selected actual local IPv4 interface when the host has several NICs. */
  localAddress?: string;
}

export function signalingEndpoint(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !["", "/"].includes(url.pathname) || !url.port) {
    throw new Error("Select an explicit loopback HTTP signaling port provided by the owned ADB Forward.");
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

function candidateSummary(sdp: string) {
  const counts: Record<string, number> = {};
  for (const line of sdp.split(/\r?\n/).filter(line => line.startsWith("a=candidate:"))) {
    const fields = line.split(/\s+/);
    const key = `${String(fields[2]).toLowerCase()}/${fields[7] ?? "unknown"}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export async function signalRequest(endpoint: URL, token: string, route: string,
  input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (signal?.aborted) throw signal.reason;
  const body = JSON.stringify({ ...input, token });
  if (Buffer.byteLength(body) > 256 * 1024) throw new Error("WebRTC signaling exceeds its byte limit.");
  const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
  return await new Promise((resolve, reject) => {
    const req = request(new URL(`/${route}`, endpoint), {
      method: "POST", agent: false, signal: bounded,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, response => {
      let total = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 256 * 1024) { req.destroy(); response.destroy(); reject(new Error("WebRTC signaling response exceeds its byte limit.")); }
        else chunks.push(chunk);
      });
      response.on("error", () => reject(new Error("WebRTC signaling response was interrupted.")));
      response.on("end", () => {
        if (response.statusCode !== 200) { reject(new Error(`WebRTC signaling was rejected with HTTP ${response.statusCode}.`)); return; }
        try {
          const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
          resolve(value as Record<string, unknown>);
        } catch { reject(new Error("WebRTC signaling returned invalid JSON.")); }
      });
    });
    req.once("error", () => reject(new Error(bounded.aborted ? "WebRTC signaling was cancelled or timed out." : "WebRTC signaling connection failed.")));
    req.end(body);
  });
}

async function untilConnected(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.connectionState === "connected") return;
  await new Promise<void>((resolve, reject) => {
    const subscription = peer.connectionStateChange.subscribe(state => {
      if (state === "connected") { cleanup(); resolve(); }
      if (state === "failed" || state === "closed") { cleanup(); reject(new Error(`WebRTC connection became ${state}.`)); }
    });
    const abort = () => { cleanup(); reject(new Error("WebRTC connectivity did not complete before cancellation/deadline.")); };
    const cleanup = () => { subscription.unSubscribe(); signal.removeEventListener("abort", abort); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export async function runWebRtcPoc(input: WebRtcPocInput) {
  const endpoint = signalingEndpoint(input.endpoint);
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(input.token) || !path.isAbsolute(input.outputDirectory)) {
    throw new Error("A private pairing token and an explicit absolute output directory are required.");
  }
  if (input.syntheticAudio && (!input.audio || input.microphone)) {
    throw new Error("Synthetic audio requires audio=true and cannot be combined with microphone capture.");
  }
  if (input.decodedSinkOnly && !input.audio) throw new Error("Decoded-sink output requires audio=true.");
  if (input.slowConsumer && input.screen) throw new Error("Slow-consumer POC requires the fixed synthetic video source.");
  const durationMs = input.durationMs ?? 8000;
  const connectionTimeoutMs = input.connectionTimeoutMs ?? 15_000;
  if (!Number.isSafeInteger(durationMs) || durationMs < 1000 || durationMs > 30_000 ||
      !Number.isSafeInteger(connectionTimeoutMs) || connectionTimeoutMs < 1000 || connectionTimeoutMs > 30_000 ||
      (input.localAddress !== undefined && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(input.localAddress))) {
    throw new Error("Invalid WebRTC duration, connectivity budget or local interface address.");
  }
  input.signal?.throwIfAborted();
  await mkdir(input.outputDirectory, { recursive: true, mode: 0o700 });
  const videoPath = path.join(input.outputDirectory, "received-video.ivf");
  const videoFile = await open(videoPath, "wx", 0o600);
  const peer = new RTCPeerConnection({
    codecs: { video: [useVP8()], audio: [usePCMU()] },
    iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false,
    ...(input.localAddress ? { iceInterfaceAddresses: { udp4: input.localAddress } } : {}),
  });
  const destination = videoFile.createWriteStream({ highWaterMark: 64 * 1024 });
  const slowConsumer = input.slowConsumer ? new SlowConsumerSink(destination) : undefined;
  const pli = { requests: 0, sent: 0, failures: 0 };
  const recorder = new Vp8Recorder(slowConsumer ?? destination, {
    ...(input.slowConsumer ? {
      maximumFrameBytes: SLOW_CONSUMER_PRESET.maximumFrameBytes,
      maximumBufferedBytes: SLOW_CONSUMER_PRESET.maximumBufferedBytes,
      maximumTotalBytes: SLOW_CONSUMER_PRESET.maximumTotalBytes,
    } : {}),
    requestKeyframe: ssrc => {
      pli.requests++;
      for (const receiver of peer.getReceivers().filter(receiver => receiver.kind === "video")) {
        void receiver.sendRtcpPLI(ssrc).then(() => { pli.sent++; }, () => { pli.failures++; });
      }
    },
  });
  const audio = new AudioMeasurements();
  const states: Array<{ state: string; elapsedMs: number }> = [];
  const iceStates: Array<{ state: string; elapsedMs: number }> = [];
  const startedAt = Date.now();
  let captureActive = false;
  let captureInterrupted = false;
  const stateSubscription = peer.connectionStateChange.subscribe(state => {
    if (states.length < 32) states.push({ state, elapsedMs: Date.now() - startedAt });
    if (captureActive && (state === "disconnected" || state === "failed")) captureInterrupted = true;
  });
  const iceSubscription = peer.iceConnectionStateChange.subscribe(state => {
    if (iceStates.length < 32) iceStates.push({ state, elapsedMs: Date.now() - startedAt });
  });
  const tracks: MediaStreamTrack[] = [];
  const subscriptions: Array<{ unSubscribe(): void }> = [];
  subscriptions.push(peer.onTrack.subscribe(track => {
    tracks.push(track);
    subscriptions.push(track.onReceiveRtp.subscribe(packet => {
      if (track.kind === "video") recorder.accept(packet);
      else if (track.kind === "audio") audio.accept(packet.payload);
    }));
  }));
  const lifetime = new AbortController();
  const captureSignal = input.signal ? AbortSignal.any([input.signal, lifetime.signal]) : lifetime.signal;
  let toneTask: Promise<void> | undefined;
  let toneError: string | undefined;
  let sentAudioPackets = 0;
  let remoteStats: Record<string, unknown> | undefined;
  let nativeClosed = false;
  const cleanupErrors: string[] = [];
  let attemptedStart = false;
  let failure: string | undefined;
  let captureEndState = "new";
  let captureNativeState: unknown;
  let remoteCandidates: Record<string, number> = {};
  let localCandidates: Record<string, number> = {};
  try {
    attemptedStart = true;
    const offer = await signalRequest(endpoint, input.token, "start", {
      audio: input.audio === true, microphone: input.microphone === true,
      syntheticAudio: input.syntheticAudio === true,
      decodedSinkOnly: input.decodedSinkOnly === true,
      screen: input.screen === true, durationMs: Math.min(30_000, durationMs + connectionTimeoutMs),
    }, captureSignal);
    if (offer.type !== "offer" || typeof offer.sdp !== "string" || offer.sdp.length > 256 * 1024) throw new Error("Native WebRTC offer is invalid.");
    remoteCandidates = candidateSummary(offer.sdp);
    await peer.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    let audioSender: ReturnType<RTCPeerConnection["getSenders"]>[number] | undefined;
    if (input.audio) {
      const transceiver = peer.getTransceivers().find(transceiver => transceiver.kind === "audio");
      if (!transceiver) throw new Error("Native WebRTC offer omitted the requested audio track.");
      const outgoing = new MediaStreamTrack({ kind: "audio" });
      tracks.push(outgoing);
      transceiver.setDirection("sendrecv");
      await transceiver.sender.replaceTrack(outgoing);
      audioSender = transceiver.sender;
    }
    await peer.setLocalDescription(await peer.createAnswer());
    const answer = peer.localDescription;
    if (!answer) throw new Error("Node WebRTC answer is unavailable.");
    localCandidates = candidateSummary(answer.sdp);
    const accepted = await signalRequest(endpoint, input.token, "answer", { type: "answer", sdp: answer.sdp }, captureSignal);
    if (accepted.accepted !== true) throw new Error("Native WebRTC answer was not accepted.");
    const connectionSignal = AbortSignal.any([captureSignal, AbortSignal.timeout(connectionTimeoutMs)]);
    await untilConnected(peer, connectionSignal);
    captureActive = true;
    if (audioSender) {
      const sender = audioSender;
      const firstSequence = randomBytes(2).readUInt16BE();
      const firstTimestamp = randomBytes(4).readUInt32BE();
      const ssrc = randomBytes(4).readUInt32BE();
      toneTask = (async () => {
        let sample = 0;
        let sequence = firstSequence;
        let nextPacketAt = performance.now();
        while (!captureSignal.aborted) {
          await sender.sendRtp(new RtpPacket(new RtpHeader({ payloadType: 0, sequenceNumber: sequence,
            timestamp: (firstTimestamp + sample) >>> 0, ssrc, marker: sample === 0 }), pcmuTone(sample)));
          sentAudioPackets++;
          sample += 160;
          sequence = (sequence + 1) & 0xffff;
          nextPacketAt += 20;
          const lateMs = performance.now() - nextPacketAt;
          if (lateMs >= 20) {
            const skippedPackets = Math.floor(lateMs / 20);
            sample += skippedPackets * 160;
            nextPacketAt += skippedPackets * 20;
          }
          await delay(Math.max(0, nextPacketAt - performance.now()), undefined, { signal: captureSignal });
        }
      })().catch(error => { if (!captureSignal.aborted) toneError = error instanceof Error ? error.message : "Audio RTP send failed."; });
    }
    await delay(durationMs, undefined, { signal: captureSignal });
    remoteStats = await signalRequest(endpoint, input.token, "stats", {}, captureSignal);
    captureNativeState = remoteStats.state;
  } catch (error) {
    failure = error instanceof Error ? error.message : "WebRTC POC failed.";
  } finally {
    captureEndState = peer.connectionState;
    captureActive = false;
    lifetime.abort();
    await toneTask;
    subscriptions.forEach(subscription => subscription.unSubscribe());
    tracks.forEach(track => track.stop());
    try { await peer.close(); } catch { cleanupErrors.push("peer_close_failed"); }
    slowConsumer?.releaseDelay();
    try { await recorder.close(); } catch { cleanupErrors.push("video_sink_close_failed"); }
    stateSubscription.unSubscribe();
    iceSubscription.unSubscribe();
    if (attemptedStart) {
      try {
        const stopped = await signalRequest(endpoint, input.token, "stop", {});
        nativeClosed = stopped.closed === true;
        remoteStats ??= stopped;
      } catch { nativeClosed = false; }
    }
  }
  if (recorder.frames > 0 && recorder.snapshot().closed) {
    const file = await open(videoPath, "r+");
    try { const count = Buffer.alloc(4); count.writeUInt32LE(recorder.frames); await file.write(count, 0, 4, 24); }
    finally { await file.close(); }
  }
  const receivedAudio = audio.snapshot();
  const video = recorder.snapshot();
  const backpressure = slowConsumer ? { ...slowConsumer.snapshot(),
    peakBufferedBytes: video.peakBufferedBytes, droppedFrames: video.droppedFrames, bufferBudgetDrops: video.bufferBudgetDrops,
    pli: { ...pli }, closed: video.closed, closeTimedOut: video.closeTimedOut } : null;
  const evidenceFailures = [
    ...audioEvidenceFailures({ ...input, durationMs }, sentAudioPackets, remoteStats, receivedAudio),
    ...audioOutputEvidenceFailures(input, remoteStats),
    ...connectionEvidenceFailures(captureEndState, captureNativeState, captureInterrupted),
    ...(backpressure && backpressure.droppedFrames === 0 ? ["slow_consumer_frame_drop_not_observed"] : []),
    ...(backpressure && backpressure.bufferBudgetDrops === 0 ? ["slow_consumer_buffer_pressure_not_observed"] : []),
    ...(backpressure && backpressure.normalSpeedWrites === 0 ? ["slow_consumer_recovery_not_observed"] : []),
    ...(backpressure && backpressure.pli.sent === 0 ? ["slow_consumer_keyframe_request_not_sent"] : []),
    ...(backpressure && backpressure.peakBufferedBytes > SLOW_CONSUMER_PRESET.maximumBufferedBytes ? ["slow_consumer_buffer_budget_exceeded"] : []),
    ...(backpressure && (!backpressure.closed || backpressure.closeTimedOut) ? ["slow_consumer_video_sink_not_closed"] : []),
  ];
  const result = {
    completed: failure === undefined && recorder.frames > 0 && nativeClosed && !toneError &&
      cleanupErrors.length === 0 && evidenceFailures.length === 0,
    ...(failure ? { failure } : {}), ...(toneError ? { toneError } : {}),
    elapsedMs: Date.now() - startedAt,
    connectionStates: states,
    iceStates,
    iceCandidates: { local: localCandidates, remote: remoteCandidates },
    captureEnd: { nodeState: captureEndState, nativeState: captureNativeState ?? null, interrupted: captureInterrupted },
    video,
    backpressure,
    androidToNodeAudio: receivedAudio,
    nodeToAndroidAudio: { codec: "PCMU", frequencyHz: 440, sampleRate: 8000, sentPackets: sentAudioPackets },
    requestedAudio: { audio: input.audio === true, microphone: input.microphone === true, syntheticAudio: input.syntheticAudio === true },
    audioOutput: { requested: input.audio ? (input.decodedSinkOnly ? "decoded-sink" : "speaker") : "disabled",
      native: remoteStats?.audioOutput ?? null },
    native: remoteStats ?? null,
    closure: { peerClosed: peer.connectionState === "closed", nativeClosed },
    cleanupErrors,
    evidenceFailures,
  };
  await writeFile(path.join(input.outputDirectory, "result.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return result;
}
