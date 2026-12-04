import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { Vp8RtpPayload, type RtpPacket } from "werift";
import { MobileError } from "../core/errors.js";

export interface StreamingVideoLimits {
  maximumFrameBytes?: number;
  maximumBufferedBytes?: number;
  maximumTotalBytes?: number;
  closeTimeoutMs?: number;
  requestKeyframe?: (ssrc: number) => void;
}
export interface StreamingAudioLimits {
  maximumBufferedBytes?: number;
  maximumTotalBytes?: number;
  closeTimeoutMs?: number;
}

const invalid = () =>
  new MobileError(
    "MOBILE_INVALID_ARGUMENT",
    "The streaming media sink or byte budget is invalid.",
  );
const cleanupPending = () =>
  new MobileError(
    "MOBILE_STREAM_CLEANUP_PENDING",
    "The streaming sink has not confirmed physical closure.",
    { effect: "unknown" },
  );
const sinkFailed = () =>
  new MobileError(
    "MOBILE_STREAM_SINK_FAILED",
    "The streaming destination failed.",
    { effect: "unknown" },
  );
const boundedInteger = (
  value: number,
  minimum: number,
  maximum: number,
): boolean =>
  Number.isSafeInteger(value) && value >= minimum && value <= maximum;
const validPacket = (packet: RtpPacket): boolean =>
  Boolean(
    packet &&
    packet.header &&
    Buffer.isBuffer(packet.payload) &&
    packet.payload.length <= 65535 &&
    boundedInteger(packet.header.sequenceNumber, 0, 0xffff) &&
    boundedInteger(packet.header.timestamp, 0, 0xffffffff) &&
    boundedInteger(packet.header.ssrc, 0, 0xffffffff) &&
    typeof packet.header.marker === "boolean",
  );

/** A stream belongs to its capture until finish/destroy and the actual close callback settle. */
class SinkOwner {
  readonly sink: Writable;
  readonly #finished: Promise<void>;
  #failed = false;
  #closing?: Promise<void>;
  readonly #onError = () => {
    this.#failed = true;
  };

  constructor(sink: Writable) {
    if (!(sink instanceof Writable) || sink.destroyed || sink.writableEnded)
      throw invalid();
    this.sink = sink;
    sink.on("error", this.#onError);
    this.#finished = finished(sink, { cleanup: true });
    void this.#finished.catch(() => {
      if (!sink.writableFinished || sink.errored) this.#failed = true;
    });
  }

  get failed(): boolean {
    return this.#failed;
  }
  get closed(): boolean {
    return this.sink.closed;
  }
  write(value: Buffer): void {
    if (
      this.#failed ||
      this.#closing ||
      this.sink.destroyed ||
      this.sink.writableEnded ||
      this.sink.errored
    )
      throw sinkFailed();
    try {
      this.sink.write(value);
    } catch {
      this.#failed = true;
      throw sinkFailed();
    }
  }
  close(timeoutMs: number): Promise<void> {
    if (this.closed) {
      if (!this.sink.writableFinished || this.sink.errored) this.#failed = true;
      return Promise.resolve();
    }
    if (this.#closing) return this.#closing;
    const attempt = this.#close(timeoutMs);
    this.#closing = attempt;
    void attempt.catch(() => {
      if (this.#closing === attempt) this.#closing = undefined;
    });
    return attempt;
  }
  async #close(timeoutMs: number): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!this.sink.destroyed && !this.sink.writableEnded) this.sink.end();
      await Promise.race([
        this.#finished,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(sinkFailed());
          }, timeoutMs);
        }),
      ]);
    } catch {
      if (!this.sink.writableFinished || this.sink.errored) this.#failed = true;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!this.sink.destroyed) this.sink.destroy();
    // .closed is set only after _destroy's callback; it also works for emitClose:false.
    while (!this.sink.closed) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw cleanupPending();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(check);
          this.sink.off("close", done);
          resolve();
        };
        const check = setTimeout(done, Math.min(remaining, 10));
        this.sink.once("close", done);
        if (this.sink.closed) done();
      });
    }
    if (!this.closed) throw cleanupPending();
  }
}

/** Bounded VP8 RTP depacketizer. The emitted bytes are IVF (VP80), not a WebM or MP4 claim. */
export class StreamingVp8Sink {
  readonly #owner: SinkOwner;
  readonly #limits: Required<
    Pick<
      StreamingVideoLimits,
      "maximumFrameBytes" | "maximumBufferedBytes" | "maximumTotalBytes"
    >
  >;
  readonly #closeTimeoutMs: number;
  readonly #requestKeyframe?: (ssrc: number) => void;
  #frame?: Buffer;
  #frameBytes = 0;
  #peakFrameBytes = 0;
  #frameSsrc?: number;
  #timestamp?: number;
  #ssrc?: number;
  #expectedSequence?: number;
  #lastWrittenTimestamp?: number;
  #lastWrittenSequence?: number;
  #presentationTimestamp = 0n;
  #waitingForKeyframe = true;
  #keyframe = false;
  #headerWritten = false;
  #lastPliAt?: number;
  #lastDroppedTimestamp?: number;
  #stopping = false;
  #closed = false;
  #closePromise?: Promise<void>;
  #packets = 0;
  #receivedBytes = 0;
  #frames = 0;
  #keyframes = 0;
  #droppedFrames = 0;
  #bufferBudgetDrops = 0;
  #totalBudgetDrops = 0;
  #malformedPackets = 0;
  #latePackets = 0;
  #writtenBytes = 0;
  #peakBufferedBytes = 0;
  #width = 0;
  #height = 0;

  constructor(sink: Writable, options: StreamingVideoLimits = {}) {
    this.#limits = {
      maximumFrameBytes: options.maximumFrameBytes ?? 1024 * 1024,
      maximumBufferedBytes: options.maximumBufferedBytes ?? 2 * 1024 * 1024,
      maximumTotalBytes: options.maximumTotalBytes ?? 32 * 1024 * 1024,
    };
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 1000;
    if (
      !boundedInteger(this.#limits.maximumFrameBytes, 32, 1024 * 1024) ||
      !boundedInteger(this.#limits.maximumBufferedBytes, 76, 2 * 1024 * 1024) ||
      this.#limits.maximumBufferedBytes < this.#limits.maximumFrameBytes + 44 ||
      !boundedInteger(this.#limits.maximumTotalBytes, 44, 32 * 1024 * 1024) ||
      !boundedInteger(this.#closeTimeoutMs, 1, 30_000) ||
      (options.requestKeyframe !== undefined &&
        typeof options.requestKeyframe !== "function")
    )
      throw invalid();
    this.#requestKeyframe = options.requestKeyframe;
    this.#owner = new SinkOwner(sink);
  }

  accept(packet: RtpPacket): void {
    if (this.#stopping || this.#owner.failed) return;
    if (!validPacket(packet) || packet.payload.length === 0) {
      this.#malformedPackets++;
      return;
    }
    this.#packets++;
    this.#receivedBytes += packet.payload.length;
    if (this.#ssrc !== undefined && packet.header.ssrc !== this.#ssrc) {
      this.#malformedPackets++;
      return;
    }
    if (
      this.#lastWrittenTimestamp !== undefined &&
      ((packet.header.timestamp - this.#lastWrittenTimestamp) | 0) <= 0
    ) {
      this.#latePackets++;
      return;
    }
    if (
      this.#timestamp !== undefined &&
      this.#frameSsrc === packet.header.ssrc &&
      ((packet.header.timestamp - this.#timestamp) | 0) < 0
    ) {
      this.#latePackets++;
      return;
    }
    let fragment: Vp8RtpPayload;
    try {
      fragment = Vp8RtpPayload.deSerialize(packet.payload);
    } catch {
      this.#malformedPackets++;
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    if (fragment.payload.length === 0) {
      this.#malformedPackets++;
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    const startsFrame = fragment.sBit === 1 && fragment.pid === 0;
    if (startsFrame) {
      if (
        (this.#lastWrittenSequence !== undefined &&
          sequenceDelta(
            packet.header.sequenceNumber,
            this.#lastWrittenSequence,
          ) <= 0) ||
        (this.#timestamp !== undefined &&
          ((packet.header.timestamp - this.#timestamp) | 0) <= 0)
      ) {
        this.#latePackets++;
        return;
      }
      if (this.#frame) this.#discard(this.#frameSsrc!, this.#timestamp!);
      if (
        this.#lastWrittenSequence !== undefined &&
        packet.header.sequenceNumber !==
          ((this.#lastWrittenSequence + 1) & 0xffff)
      )
        this.#waitingForKeyframe = true;
      this.#timestamp = packet.header.timestamp;
      this.#frameSsrc = packet.header.ssrc;
      this.#expectedSequence = packet.header.sequenceNumber;
      this.#keyframe = (fragment.payload[0]! & 1) === 0;
      if (this.#waitingForKeyframe && !this.#keyframe) {
        this.#discard(packet.header.ssrc, packet.header.timestamp);
        return;
      }
    }
    if (
      this.#frameSsrc !== undefined &&
      packet.header.ssrc !== this.#frameSsrc
    ) {
      this.#malformedPackets++;
      return;
    }
    if (
      this.#timestamp === packet.header.timestamp &&
      this.#expectedSequence !== undefined &&
      sequenceDelta(packet.header.sequenceNumber, this.#expectedSequence) < 0
    ) {
      this.#latePackets++;
      return;
    }
    if (
      this.#timestamp !== packet.header.timestamp ||
      this.#expectedSequence !== packet.header.sequenceNumber
    ) {
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    this.#expectedSequence = (packet.header.sequenceNumber + 1) & 0xffff;
    if (
      this.#frameBytes + fragment.payload.length >
      this.#limits.maximumFrameBytes
    ) {
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    // One fixed-size assembly buffer also bounds metadata for one-byte fragments.
    this.#frame ??= Buffer.allocUnsafe(this.#limits.maximumFrameBytes);
    fragment.payload.copy(this.#frame, this.#frameBytes);
    this.#frameBytes += fragment.payload.length;
    this.#peakFrameBytes = Math.max(this.#peakFrameBytes, this.#frameBytes);
    if (!packet.header.marker) return;
    const frame = this.#frame.subarray(0, this.#frameBytes);
    if (this.#keyframe) {
      if (
        frame.length < 10 ||
        !frame.subarray(3, 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))
      ) {
        this.#malformedPackets++;
        this.#discard(packet.header.ssrc, packet.header.timestamp);
        return;
      }
      const width = frame.readUInt16LE(6) & 0x3fff,
        height = frame.readUInt16LE(8) & 0x3fff;
      // Product v1's native screen capturer scales its long edge to at most 1280.
      if (
        !width ||
        !height ||
        width > 1280 ||
        height > 1280 ||
        (this.#width && (width !== this.#width || height !== this.#height))
      ) {
        this.#malformedPackets++;
        this.#discard(packet.header.ssrc, packet.header.timestamp);
        return;
      }
      this.#width = width;
      this.#height = height;
    }
    this.#ssrc ??= packet.header.ssrc;
    const extra = frame.length + 12 + (this.#headerWritten ? 0 : 32);
    if (
      this.#owner.sink.writableLength + extra >
      this.#limits.maximumBufferedBytes
    ) {
      this.#bufferBudgetDrops++;
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    if (this.#writtenBytes + extra > this.#limits.maximumTotalBytes) {
      this.#totalBudgetDrops++;
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    if (!this.#headerWritten) {
      const header = Buffer.alloc(32);
      header.write("DKIF", 0, "ascii");
      header.writeUInt16LE(32, 6);
      header.write("VP80", 8, "ascii");
      header.writeUInt16LE(this.#width, 12);
      header.writeUInt16LE(this.#height, 14);
      header.writeUInt32LE(90_000, 16);
      header.writeUInt32LE(1, 20);
      this.#owner.write(header);
      this.#writtenBytes += header.length;
      this.#headerWritten = true;
    }
    if (this.#lastWrittenTimestamp !== undefined)
      this.#presentationTimestamp += BigInt(
        (packet.header.timestamp - this.#lastWrittenTimestamp) >>> 0,
      );
    const frameHeader = Buffer.alloc(12);
    frameHeader.writeUInt32LE(frame.length);
    frameHeader.writeBigUInt64LE(this.#presentationTimestamp, 4);
    this.#owner.write(Buffer.concat([frameHeader, frame]));
    this.#writtenBytes += frameHeader.length + frame.length;
    this.#peakBufferedBytes = Math.max(
      this.#peakBufferedBytes,
      this.#owner.sink.writableLength,
    );
    this.#frames++;
    this.#lastWrittenTimestamp = packet.header.timestamp;
    this.#lastWrittenSequence = packet.header.sequenceNumber;
    if (this.#keyframe) this.#keyframes++;
    this.#waitingForKeyframe = false;
    this.#reset();
  }

  #discard(ssrc: number, timestamp: number): void {
    if (this.#lastDroppedTimestamp !== timestamp) this.#droppedFrames++;
    this.#lastDroppedTimestamp = timestamp;
    this.#waitingForKeyframe = true;
    this.#reset();
    if (
      this.#lastPliAt === undefined ||
      performance.now() - this.#lastPliAt >= 1000
    ) {
      this.#lastPliAt = performance.now();
      try {
        this.#requestKeyframe?.(ssrc);
      } catch {
        /* A callback failure cannot retain an unbounded frame. */
      }
    }
  }
  #reset(): void {
    this.#frame = undefined;
    this.#frameBytes = 0;
    this.#frameSsrc = undefined;
    this.#timestamp = undefined;
    this.#expectedSequence = undefined;
    this.#keyframe = false;
  }
  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#closePromise) return this.#closePromise;
    this.#stopping = true;
    this.#reset();
    const attempt = this.#owner.close(this.#closeTimeoutMs).then(() => {
      this.#closed = true;
    });
    this.#closePromise = attempt;
    void attempt.catch(() => {
      if (this.#closePromise === attempt) this.#closePromise = undefined;
    });
    return attempt;
  }
  snapshot() {
    return {
      mimeType: "video/x-ivf" as const,
      codec: "VP8" as const,
      packets: this.#packets,
      receivedBytes: this.#receivedBytes,
      frames: this.#frames,
      keyframes: this.#keyframes,
      droppedFrames: this.#droppedFrames,
      bufferBudgetDrops: this.#bufferBudgetDrops,
      totalBudgetDrops: this.#totalBudgetDrops,
      malformedPackets: this.#malformedPackets,
      latePackets: this.#latePackets,
      writtenBytes: this.#writtenBytes,
      peakBufferedBytes: this.#peakBufferedBytes,
      width: this.#width,
      height: this.#height,
      sinkFailed: this.#owner.failed,
      assemblingBytes: this.#frameBytes,
      peakFrameBytes: this.#peakFrameBytes,
      closed: this.#closed && this.#owner.closed,
    };
  }
}

/** ITU G.711 μ-law to signed PCM16, matching the negotiated PCMU/8000 mono track. */
export function decodeStreamingPcmu(byte: number): number {
  const value = ~byte & 0xff;
  const magnitude = (((value & 0x0f) << 3) + 0x84) << ((value >> 4) & 7);
  return (value & 0x80 ? -1 : 1) * (magnitude - 0x84);
}

/** Whole audio blocks are dropped when the caller is slow; no samples accumulate outside budgets. */
export class StreamingPcmuSink {
  readonly #owner: SinkOwner;
  readonly #maximumBufferedBytes: number;
  readonly #maximumTotalBytes: number;
  readonly #closeTimeoutMs: number;
  #enabled = true;
  #stopping = false;
  #closed = false;
  #closePromise?: Promise<void>;
  #lastSequence?: number;
  #lastTimestamp?: number;
  #ssrc?: number;
  #packets = 0;
  #receivedBytes = 0;
  #writtenBytes = 0;
  #bufferBudgetDrops = 0;
  #totalBudgetDrops = 0;
  #mutedPackets = 0;
  #latePackets = 0;
  #missingPackets = 0;
  #malformedPackets = 0;
  #peakBufferedBytes = 0;
  constructor(sink: Writable, options: StreamingAudioLimits = {}) {
    this.#maximumBufferedBytes = options.maximumBufferedBytes ?? 64 * 1024;
    this.#maximumTotalBytes = options.maximumTotalBytes ?? 1024 * 1024;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 1000;
    if (
      !boundedInteger(this.#maximumBufferedBytes, 2, 64 * 1024) ||
      !boundedInteger(this.#maximumTotalBytes, 2, 1024 * 1024) ||
      !boundedInteger(this.#closeTimeoutMs, 1, 30_000)
    )
      throw invalid();
    this.#owner = new SinkOwner(sink);
  }
  setEnabled(enabled: boolean): void {
    if (typeof enabled !== "boolean") throw invalid();
    if (this.#enabled === enabled) return;
    this.#enabled = enabled;
    this.#lastSequence = undefined;
    this.#lastTimestamp = undefined;
  }
  accept(packet: RtpPacket): void {
    if (this.#stopping || this.#owner.failed) return;
    if (!validPacket(packet) || packet.payload.length === 0) {
      this.#malformedPackets++;
      return;
    }
    this.#packets++;
    this.#receivedBytes += packet.payload.length;
    if (!this.#enabled) {
      this.#mutedPackets++;
      return;
    }
    if (
      packet.payload.length > 4096 ||
      (this.#ssrc !== undefined && packet.header.ssrc !== this.#ssrc)
    ) {
      this.#malformedPackets++;
      return;
    }
    this.#ssrc ??= packet.header.ssrc;
    if (this.#lastSequence !== undefined) {
      const delta = sequenceDelta(
        packet.header.sequenceNumber,
        this.#lastSequence,
      );
      if (
        delta <= 0 ||
        ((packet.header.timestamp - this.#lastTimestamp!) | 0) <= 0
      ) {
        this.#latePackets++;
        return;
      }
      this.#missingPackets += delta - 1;
    }
    this.#lastSequence = packet.header.sequenceNumber;
    this.#lastTimestamp = packet.header.timestamp;
    const bytes = packet.payload.length * 2;
    if (this.#owner.sink.writableLength + bytes > this.#maximumBufferedBytes) {
      this.#bufferBudgetDrops++;
      return;
    }
    if (this.#writtenBytes + bytes > this.#maximumTotalBytes) {
      this.#totalBudgetDrops++;
      return;
    }
    const pcm = Buffer.allocUnsafe(bytes);
    for (let index = 0; index < packet.payload.length; index++)
      pcm.writeInt16LE(decodeStreamingPcmu(packet.payload[index]!), index * 2);
    this.#owner.write(pcm);
    this.#writtenBytes += bytes;
    this.#peakBufferedBytes = Math.max(
      this.#peakBufferedBytes,
      this.#owner.sink.writableLength,
    );
  }
  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#closePromise) return this.#closePromise;
    this.#stopping = true;
    const attempt = this.#owner.close(this.#closeTimeoutMs).then(() => {
      this.#closed = true;
    });
    this.#closePromise = attempt;
    void attempt.catch(() => {
      if (this.#closePromise === attempt) this.#closePromise = undefined;
    });
    return attempt;
  }
  snapshot() {
    return {
      mimeType: "application/octet-stream" as const,
      encoding: "pcm-s16le" as const,
      codec: "PCMU" as const,
      sampleRate: 8000 as const,
      channels: 1 as const,
      packets: this.#packets,
      receivedBytes: this.#receivedBytes,
      writtenBytes: this.#writtenBytes,
      samples: this.#writtenBytes / 2,
      bufferBudgetDrops: this.#bufferBudgetDrops,
      totalBudgetDrops: this.#totalBudgetDrops,
      mutedPackets: this.#mutedPackets,
      latePackets: this.#latePackets,
      missingPackets: this.#missingPackets,
      malformedPackets: this.#malformedPackets,
      peakBufferedBytes: this.#peakBufferedBytes,
      sinkFailed: this.#owner.failed,
      closed: this.#closed && this.#owner.closed,
    };
  }
}

export interface BoundedStreamingMemorySink {
  readonly sink: Writable;
  readonly maximumBytes: number;
  byteLength(): number;
  /** Zero-copy completed bytes. The caller must keep this owner alive until result materialization. */
  data(): Uint8Array;
  clear(): void;
}

export interface BoundedStreamingAudioMemorySink extends BoundedStreamingMemorySink {
  /** A completed WAV view over the same single buffer as data(), including its 44-byte prefix. */
  wavData(): Uint8Array;
}

/** Standard PCM WAVE, fixed to the negotiated PCMU decoder's 8 kHz mono signed little-endian samples. */
export function streamingPcm16WavHeader(pcmByteLength: number): Buffer {
  if (!boundedInteger(pcmByteLength, 0, 1024 * 1024) || pcmByteLength % 2 !== 0)
    throw invalid();
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmByteLength, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmByteLength, 40);
  return header;
}

/** Allocates one fixed backing buffer; data() never copies the whole completed capture. */
export function createBoundedStreamingMemorySink(
  maximumBytes: number,
): BoundedStreamingMemorySink {
  return memorySink(maximumBytes, 0).value;
}

/** PCM payload and WAV header share one bounded backing buffer; no whole-audio reallocation. */
export function createBoundedStreamingAudioMemorySink(
  maximumBytes = 1024 * 1024,
): BoundedStreamingAudioMemorySink {
  if (!boundedInteger(maximumBytes, 2, 1024 * 1024) || maximumBytes % 2 !== 0)
    throw invalid();
  const owner = memorySink(maximumBytes, 44);
  return Object.freeze({ ...owner.value, wavData: owner.wavData });
}

function memorySink(maximumBytes: number, prefixBytes: number) {
  if (!boundedInteger(maximumBytes, 1, 32 * 1024 * 1024)) throw invalid();
  // Returned views expose their entire ArrayBuffer: never use a pooled or uninitialized allocation.
  const data = Buffer.alloc(maximumBytes + prefixBytes);
  let bytes = 0,
    released = false;
  const sink = new Writable({
    highWaterMark: Math.min(maximumBytes, 64 * 1024),
    write(chunk: Buffer, _encoding, done) {
      if (
        released ||
        !Buffer.isBuffer(chunk) ||
        bytes + chunk.length > maximumBytes
      ) {
        done(
          new MobileError(
            "MOBILE_OUTPUT_LIMIT",
            "The streaming capture exceeded its retained byte budget.",
          ),
        );
        return;
      }
      chunk.copy(data, prefixBytes + bytes);
      bytes += chunk.length;
      done();
    },
  });
  const completed = () => {
    if (released || !sink.closed || !sink.writableFinished)
      throw new MobileError(
        "MOBILE_STREAM_NOT_CLOSED",
        "Completed media is available only after its sink has closed.",
      );
  };
  const value: BoundedStreamingMemorySink = Object.freeze({
    sink,
    maximumBytes,
    byteLength: () => bytes,
    data() {
      completed();
      return data.subarray(prefixBytes, prefixBytes + bytes);
    },
    clear() {
      released = true;
      data.fill(0);
      bytes = 0;
      sink.destroy();
    },
  });
  return {
    value,
    wavData: () => {
      completed();
      if (prefixBytes !== 44) throw invalid();
      streamingPcm16WavHeader(bytes).copy(data);
      return data.subarray(0, 44 + bytes);
    },
  };
}

function sequenceDelta(current: number, previous: number): number {
  return ((current - previous + 0x8000) & 0xffff) - 0x8000;
}
