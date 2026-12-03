import { Writable } from "node:stream";
import { finished } from "node:stream/promises";

type WriteCallback = (error?: Error | null) => void;

/** Explicit test preset for the POC's own 640×360 synthetic source. */
export const SLOW_CONSUMER_PRESET = Object.freeze({
  name: "synthetic-640x360-slow-5s",
  maximumFrameBytes: 4096,
  maximumBufferedBytes: 8192,
  maximumTotalBytes: 32 * 1024 * 1024,
  slowDurationMs: 5000,
  writeDelayMs: 1000,
});

/** Delays the existing Writable queue, with no second unbounded media queue. */
export class SlowConsumerSink extends Writable {
  readonly #destination: Writable;
  #startedAt?: number;
  #timer?: ReturnType<typeof setTimeout>;
  #pending?: { chunk: Buffer; encoding: BufferEncoding; callback: WriteCallback };
  #released = false;
  #releasedAt?: number;
  #delayedWrites = 0;
  #normalSpeedWrites = 0;
  #bytesForwarded = 0;

  constructor(destination: Writable) {
    super({ highWaterMark: 1024 });
    this.#destination = destination;
    destination.on("error", error => this.destroy(error));
  }

  override _write(chunk: Buffer, encoding: BufferEncoding, callback: WriteCallback): void {
    this.#startedAt ??= performance.now();
    const remaining = SLOW_CONSUMER_PRESET.slowDurationMs - (performance.now() - this.#startedAt);
    if (!this.#released && remaining > 0) {
      this.#delayedWrites++;
      this.#pending = { chunk, encoding, callback };
      this.#timer = setTimeout(() => this.#flushDelayed(), Math.min(remaining, SLOW_CONSUMER_PRESET.writeDelayMs));
    } else {
      if (!this.#released) this.#normalSpeedWrites++;
      this.#forward(chunk, encoding, callback);
    }
  }

  #flushDelayed(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending) this.#forward(pending.chunk, pending.encoding, pending.callback);
  }

  #forward(chunk: Buffer, encoding: BufferEncoding, callback: WriteCallback): void {
    this.#destination.write(chunk, encoding, error => {
      if (!error) this.#bytesForwarded += chunk.length;
      callback(error);
    });
  }

  /** Cleanup removes only the injected test delay; destination failures remain failures. */
  releaseDelay(): void {
    this.#releasedAt ??= performance.now();
    this.#released = true;
    this.#flushDelayed();
  }

  override _final(callback: WriteCallback): void {
    const completion = finished(this.#destination, { cleanup: true });
    this.#destination.end();
    void completion.then(() => callback(), callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending) pending.callback(error ?? new Error("The slow-consumer test sink was destroyed."));
    this.#destination.destroy();
    callback(error);
  }

  snapshot() {
    const elapsed = this.#startedAt === undefined ? 0 : (this.#releasedAt ?? performance.now()) - this.#startedAt;
    return {
      preset: SLOW_CONSUMER_PRESET.name,
      budgets: {
        maximumFrameBytes: SLOW_CONSUMER_PRESET.maximumFrameBytes,
        maximumBufferedBytes: SLOW_CONSUMER_PRESET.maximumBufferedBytes,
        maximumTotalBytes: SLOW_CONSUMER_PRESET.maximumTotalBytes,
      },
      slowDurationMs: SLOW_CONSUMER_PRESET.slowDurationMs,
      writeDelayMs: SLOW_CONSUMER_PRESET.writeDelayMs,
      delayedWrites: this.#delayedWrites,
      normalSpeedWrites: this.#normalSpeedWrites,
      released: this.#released,
      delayFinished: elapsed >= SLOW_CONSUMER_PRESET.slowDurationMs,
      slowElapsedMs: Math.min(elapsed, SLOW_CONSUMER_PRESET.slowDurationMs),
      bytesForwarded: this.#bytesForwarded,
      destinationFinished: this.#destination.writableFinished,
      destinationDestroyed: this.#destination.destroyed,
    };
  }
}
