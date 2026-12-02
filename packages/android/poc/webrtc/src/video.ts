import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { Vp8RtpPayload, type RtpPacket } from "werift";

export interface VideoLimits {
  maximumFrameBytes?: number;
  maximumBufferedBytes?: number;
  maximumTotalBytes?: number;
  closeTimeoutMs?: number;
  requestKeyframe?: (ssrc: number) => void;
}

/** A deliberately bounded single-frame depacketizer. Missing frames wait for a keyframe. */
export class Vp8Recorder {
  readonly #sink: Writable;
  readonly #limits: Required<Pick<VideoLimits, "maximumFrameBytes" | "maximumBufferedBytes" | "maximumTotalBytes">>;
  readonly #closeTimeoutMs: number;
  readonly #requestKeyframe?: (ssrc: number) => void;
  #chunks: Buffer[] = [];
  #frameBytes = 0;
  #timestamp?: number;
  #expectedSequence?: number;
  #lastWrittenTimestamp?: number;
  #lastWrittenSequence?: number;
  #presentationTimestamp = 0n;
  #waitingForKeyframe = true;
  #keyframe = false;
  #headerWritten = false;
  #lastPliAt = 0;
  #lastDroppedTimestamp?: number;
  #closed = false;
  #closePromise?: Promise<void>;
  #closeTimedOut = false;
  #failure?: Error;
  packets = 0;
  receivedBytes = 0;
  frames = 0;
  keyframes = 0;
  droppedFrames = 0;
  bufferBudgetDrops = 0;
  malformedPackets = 0;
  latePackets = 0;
  writtenBytes = 0;
  peakBufferedBytes = 0;
  width = 0;
  height = 0;

  constructor(sink: Writable, options: VideoLimits = {}) {
    this.#sink = sink;
    this.#limits = {
      maximumFrameBytes: options.maximumFrameBytes ?? 1024 * 1024,
      maximumBufferedBytes: options.maximumBufferedBytes ?? 2 * 1024 * 1024,
      maximumTotalBytes: options.maximumTotalBytes ?? 32 * 1024 * 1024,
    };
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 1000;
    if (Object.values(this.#limits).some(value => !Number.isSafeInteger(value) || value < 32) ||
        this.#limits.maximumBufferedBytes < this.#limits.maximumFrameBytes + 12 ||
        !Number.isSafeInteger(this.#closeTimeoutMs) || this.#closeTimeoutMs < 1 || this.#closeTimeoutMs > 30_000) {
      throw new Error("Invalid VP8 recording budgets.");
    }
    this.#requestKeyframe = options.requestKeyframe;
    sink.on("error", error => { this.#failure = error; });
  }

  accept(packet: RtpPacket): void {
    if (this.#closed || this.#failure || packet.payload.length === 0) return;
    this.packets++;
    this.receivedBytes += packet.payload.length;
    if (this.#lastWrittenTimestamp !== undefined && ((packet.header.timestamp - this.#lastWrittenTimestamp) | 0) <= 0) {
      this.latePackets++;
      return;
    }
    let fragment: Vp8RtpPayload;
    try { fragment = Vp8RtpPayload.deSerialize(packet.payload); }
    catch { this.malformedPackets++; this.#discard(packet.header.ssrc, packet.header.timestamp); return; }
    if (fragment.payload.length === 0) {
      this.malformedPackets++;
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    const startsFrame = fragment.sBit === 1 && fragment.pid === 0;
    if (startsFrame) {
      if ((this.#lastWrittenSequence !== undefined && sequenceDelta(packet.header.sequenceNumber, this.#lastWrittenSequence) <= 0) ||
          (this.#timestamp !== undefined && ((packet.header.timestamp - this.#timestamp) | 0) <= 0)) {
        this.latePackets++;
        return;
      }
      if (this.#chunks.length) this.#discard(packet.header.ssrc, this.#timestamp!);
      if (this.#lastWrittenSequence !== undefined && packet.header.sequenceNumber !== ((this.#lastWrittenSequence + 1) & 0xffff)) {
        this.#waitingForKeyframe = true;
      }
      this.#timestamp = packet.header.timestamp;
      this.#expectedSequence = packet.header.sequenceNumber;
      this.#keyframe = fragment.payload.length > 0 && (fragment.payload[0]! & 1) === 0;
      if (this.#waitingForKeyframe && !this.#keyframe) { this.#discard(packet.header.ssrc, packet.header.timestamp); return; }
    }
    if (this.#timestamp === packet.header.timestamp && this.#expectedSequence !== undefined &&
        sequenceDelta(packet.header.sequenceNumber, this.#expectedSequence) < 0) {
      this.latePackets++;
      return;
    }
    if (this.#timestamp !== packet.header.timestamp || this.#expectedSequence !== packet.header.sequenceNumber) {
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    this.#expectedSequence = (packet.header.sequenceNumber + 1) & 0xffff;
    this.#frameBytes += fragment.payload.length;
    if (this.#frameBytes > this.#limits.maximumFrameBytes) { this.#discard(packet.header.ssrc, packet.header.timestamp); return; }
    this.#chunks.push(Buffer.from(fragment.payload));
    if (!packet.header.marker) return;
    const frame = Buffer.concat(this.#chunks, this.#frameBytes);
    if (this.#keyframe) {
      if (frame.length < 10 || !frame.subarray(3, 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
        this.malformedPackets++;
        this.#discard(packet.header.ssrc, packet.header.timestamp);
        return;
      }
      const width = frame.readUInt16LE(6) & 0x3fff;
      const height = frame.readUInt16LE(8) & 0x3fff;
      if (!width || !height || (this.width && (width !== this.width || height !== this.height))) {
        this.#discard(packet.header.ssrc, packet.header.timestamp);
        return;
      }
      this.width = width;
      this.height = height;
    }
    const extra = frame.length + 12 + (this.#headerWritten ? 0 : 32);
    if (this.#sink.writableLength + extra > this.#limits.maximumBufferedBytes) {
      this.bufferBudgetDrops++;
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    if (this.writtenBytes + extra > this.#limits.maximumTotalBytes) {
      this.#discard(packet.header.ssrc, packet.header.timestamp);
      return;
    }
    if (!this.#headerWritten) {
      const header = Buffer.alloc(32);
      header.write("DKIF", 0, "ascii");
      header.writeUInt16LE(32, 6);
      header.write("VP80", 8, "ascii");
      header.writeUInt16LE(this.width, 12);
      header.writeUInt16LE(this.height, 14);
      header.writeUInt32LE(90_000, 16);
      header.writeUInt32LE(1, 20);
      this.#sink.write(header);
      this.writtenBytes += header.length;
      this.#headerWritten = true;
    }
    if (this.#lastWrittenTimestamp !== undefined) {
      this.#presentationTimestamp += BigInt((packet.header.timestamp - this.#lastWrittenTimestamp) >>> 0);
    }
    const frameHeader = Buffer.alloc(12);
    frameHeader.writeUInt32LE(frame.length);
    frameHeader.writeBigUInt64LE(this.#presentationTimestamp, 4);
    this.#sink.write(Buffer.concat([frameHeader, frame]));
    this.writtenBytes += frameHeader.length + frame.length;
    this.peakBufferedBytes = Math.max(this.peakBufferedBytes, this.#sink.writableLength);
    this.frames++;
    this.#lastWrittenTimestamp = packet.header.timestamp;
    this.#lastWrittenSequence = packet.header.sequenceNumber;
    if (this.#keyframe) this.keyframes++;
    this.#waitingForKeyframe = false;
    this.#reset();
  }

  #discard(ssrc: number, timestamp: number): void {
    if (this.#lastDroppedTimestamp !== timestamp) this.droppedFrames++;
    this.#lastDroppedTimestamp = timestamp;
    this.#waitingForKeyframe = true;
    this.#reset();
    if (Date.now() - this.#lastPliAt >= 1000) {
      this.#lastPliAt = Date.now();
      this.#requestKeyframe?.(ssrc);
    }
  }

  #reset(): void {
    this.#chunks = [];
    this.#frameBytes = 0;
    this.#timestamp = undefined;
    this.#expectedSequence = undefined;
    this.#keyframe = false;
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#finishClose();
    return this.#closePromise;
  }

  async #finishClose(): Promise<void> {
    this.#closed = true;
    this.#reset();
    const completion = finished(this.#sink, { cleanup: true });
    this.#sink.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([completion, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          this.#closeTimedOut = true;
          this.#sink.destroy();
          reject(new Error("The video sink did not finish within its close budget."));
        }, this.#closeTimeoutMs);
      })]);
    } finally { if (timer) clearTimeout(timer); }
    if (this.#failure) throw this.#failure;
  }

  snapshot() {
    return {
      packets: this.packets, receivedBytes: this.receivedBytes, frames: this.frames, keyframes: this.keyframes,
      droppedFrames: this.droppedFrames, bufferBudgetDrops: this.bufferBudgetDrops, malformedPackets: this.malformedPackets,
      latePackets: this.latePackets,
      writtenBytes: this.writtenBytes, peakBufferedBytes: this.peakBufferedBytes,
      width: this.width, height: this.height,
      closed: this.#closed && !this.#closeTimedOut && this.#sink.writableFinished,
      closeTimedOut: this.#closeTimedOut, sinkDestroyed: this.#sink.destroyed,
    };
  }
}

function sequenceDelta(current: number, previous: number): number {
  return ((current - previous + 0x8000) & 0xffff) - 0x8000;
}
