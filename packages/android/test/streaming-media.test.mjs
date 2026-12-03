import assert from "node:assert/strict";
import test from "node:test";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RtpHeader, RtpPacket } from "werift";
import {
  StreamingVp8Sink,
  StreamingPcmuSink,
  createBoundedStreamingMemorySink,
  createBoundedStreamingAudioMemorySink,
  decodeStreamingPcmu,
  streamingPcm16WavHeader,
} from "../dist/streaming/media.js";

// These controlled VP8 bytes exercise RTP/IVF framing, not decoded imagery or a device.
function keyFrame(length = 14) {
  const frame = Buffer.alloc(length, 0x11);
  Buffer.from([0x10, 0, 0, 0x9d, 1, 0x2a, 0x80, 2, 0x68, 1]).copy(frame);
  return frame;
}
function video(sequence, timestamp, frame = keyFrame(), options = {}) {
  return new RtpPacket(
    new RtpHeader({
      payloadType: 96,
      sequenceNumber: sequence,
      timestamp,
      ssrc: options.ssrc ?? 1234,
      marker: options.marker ?? true,
    }),
    Buffer.concat([Buffer.from([options.start === false ? 0 : 0x10]), frame]),
  );
}
function audio(
  sequence,
  timestamp,
  payload = Buffer.from([0xff, 0x00]),
  ssrc = 5678,
) {
  return new RtpPacket(
    new RtpHeader({
      payloadType: 0,
      sequenceNumber: sequence,
      timestamp,
      ssrc,
      marker: false,
    }),
    payload,
  );
}
function slowDestination() {
  const pending = [];
  const destination = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      pending.push(callback);
    },
  });
  return {
    destination,
    flush() {
      while (pending.length) pending.shift()();
    },
  };
}

test("VP8 fragments produce exact IVF dimensions and forward presentation timestamps", async () => {
  const retained = createBoundedStreamingMemorySink(1024);
  const sink = new StreamingVp8Sink(retained.sink);
  const frame = keyFrame();
  sink.accept(video(1, 100, frame.subarray(0, 8), { marker: false }));
  sink.accept(video(2, 100, frame.subarray(8), { start: false }));
  sink.accept(video(3, 6100));
  await sink.close();
  const data = retained.data();
  assert.equal(data.toString("ascii", 0, 4), "DKIF");
  assert.equal(data.toString("ascii", 8, 12), "VP80");
  assert.equal(data.readUInt16LE(12), 640);
  assert.equal(data.readUInt16LE(14), 360);
  assert.equal(data.readBigUInt64LE(36), 0n);
  assert.equal(data.readBigUInt64LE(32 + 12 + frame.length + 4), 6000n);
  assert.deepEqual(data.subarray(44, 44 + frame.length), frame);
  assert.equal(sink.snapshot().frames, 2);
  assert.equal(sink.snapshot().closed, true);
});

test("lost VP8 fragments discard the partial frame and require a fresh keyframe", async () => {
  let pli = 0;
  const retained = createBoundedStreamingMemorySink(1024);
  const sink = new StreamingVp8Sink(retained.sink, {
    requestKeyframe() {
      pli++;
    },
  });
  sink.accept(video(1, 100));
  sink.accept(video(2, 200, keyFrame().subarray(0, 8), { marker: false }));
  sink.accept(video(4, 200, keyFrame().subarray(8), { start: false }));
  sink.accept(video(5, 300, Buffer.from([1, 2, 3])));
  sink.accept(video(6, 400));
  await sink.close();
  assert.equal(sink.snapshot().frames, 2);
  assert.ok(sink.snapshot().droppedFrames >= 2);
  assert.equal(pli, 1);
  assert.equal(sink.snapshot().assemblingBytes, 0);
});

test("VP8 ignores replay and unwraps both RTP sequence and timestamp rollover", async () => {
  const retained = createBoundedStreamingMemorySink(1024);
  const sink = new StreamingVp8Sink(retained.sink);
  sink.accept(video(65535, 0xfffffff0));
  sink.accept(video(0, 0x20));
  sink.accept(video(65535, 0xfffffff0));
  sink.accept(video(0, 0x20));
  await sink.close();
  assert.equal(sink.snapshot().frames, 2);
  assert.equal(sink.snapshot().latePackets, 2);
  assert.equal(
    retained.data().readBigUInt64LE(32 + 12 + keyFrame().length + 4),
    48n,
  );
});

test("another SSRC cannot reset an already bound VP8 frame assembly", async () => {
  const retained = createBoundedStreamingMemorySink(1024);
  const sink = new StreamingVp8Sink(retained.sink);
  sink.accept(video(1, 100));
  sink.accept(video(2, 200, keyFrame().subarray(0, 8), { marker: false }));
  sink.accept(video(9, 200, Buffer.from([9]), { ssrc: 999, start: false }));
  sink.accept(video(3, 200, keyFrame().subarray(8), { start: false }));
  await sink.close();
  assert.equal(sink.snapshot().frames, 2);
  assert.equal(sink.snapshot().malformedPackets, 1);
});

test("late fragments from a previous timestamp cannot discard the currently assembling frame", async () => {
  const retained = createBoundedStreamingMemorySink(1024);
  const sink = new StreamingVp8Sink(retained.sink);
  sink.accept(video(1, 100));
  sink.accept(video(5, 300, keyFrame().subarray(0, 8), { marker: false }));
  sink.accept(video(4, 200, keyFrame().subarray(8), { start: false }));
  sink.accept(video(6, 300, keyFrame().subarray(8), { start: false }));
  await sink.close();
  assert.equal(sink.snapshot().frames, 2);
  assert.equal(sink.snapshot().latePackets, 1);
  assert.equal(sink.snapshot().droppedFrames, 0);
});

test("malformed first RTP headers cannot bind the media SSRC or emit data", async () => {
  const retained = createBoundedStreamingMemorySink(1024);
  const sink = new StreamingVp8Sink(retained.sink);
  const invalid = video(1, 1, keyFrame(), { ssrc: 888 });
  invalid.header.timestamp = -1;
  sink.accept(invalid);
  sink.accept(
    new RtpPacket(
      new RtpHeader({
        sequenceNumber: 2,
        timestamp: 100,
        ssrc: 888,
        marker: true,
      }),
      Buffer.from([0x80]),
    ),
  );
  sink.accept(video(3, 200));
  await sink.close();
  assert.equal(sink.snapshot().frames, 1);
  assert.equal(sink.snapshot().malformedPackets, 2);
});

test("VP8 dimensions beyond the native capture ceiling never become a retained result", async () => {
  const retained = createBoundedStreamingMemorySink(1024);
  const sink = new StreamingVp8Sink(retained.sink);
  const oversized = keyFrame();
  oversized.writeUInt16LE(1282, 6);
  sink.accept(video(1, 100, oversized, { ssrc: 999 }));
  sink.accept(video(2, 200));
  await sink.close();
  assert.equal(sink.snapshot().malformedPackets, 1);
  assert.equal(sink.snapshot().frames, 1);
  assert.equal(sink.snapshot().width, 640);
  assert.equal(sink.snapshot().height, 360);
});

test("one-byte and empty continuations cannot grow frame storage past its byte budget", async () => {
  const sink = new StreamingVp8Sink(
    new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
    {
      maximumFrameBytes: 32,
      maximumBufferedBytes: 76,
    },
  );
  sink.accept(video(1, 100, keyFrame(), { marker: false }));
  for (let sequence = 2; sequence < 1002; sequence++)
    sink.accept(
      video(sequence, 100, Buffer.alloc(0), { start: false, marker: false }),
    );
  sink.accept(video(1002, 200, keyFrame(), { marker: false }));
  for (let sequence = 1003; sequence < 1050; sequence++)
    sink.accept(
      video(sequence, 200, Buffer.from([1]), { start: false, marker: false }),
    );
  sink.accept(video(1050, 300));
  await sink.close();
  assert.equal(sink.snapshot().malformedPackets, 1000);
  assert.ok(sink.snapshot().peakFrameBytes <= 32);
  assert.equal(sink.snapshot().assemblingBytes, 0);
  assert.equal(sink.snapshot().frames, 1);
});

test("slow VP8 destinations drop whole frames, stay bounded and recover after a keyframe", async () => {
  const slow = slowDestination();
  let pli = 0;
  const sink = new StreamingVp8Sink(slow.destination, {
    maximumFrameBytes: 64,
    maximumBufferedBytes: 108,
    requestKeyframe() {
      pli++;
    },
  });
  for (let sequence = 0; sequence < 100; sequence++)
    sink.accept(video(sequence, sequence * 6000, keyFrame(64)));
  assert.equal(sink.snapshot().frames, 1);
  assert.ok(sink.snapshot().bufferBudgetDrops > 0);
  assert.ok(sink.snapshot().peakBufferedBytes <= 108);
  assert.equal(pli, 1);
  slow.flush();
  sink.accept(video(100, 600000, keyFrame(64)));
  slow.flush();
  await sink.close();
  assert.equal(sink.snapshot().frames, 2);
  assert.equal(sink.snapshot().closed, true);
});

test("the total VP8 capture budget includes the IVF and frame headers", async () => {
  const retained = createBoundedStreamingMemorySink(60);
  const sink = new StreamingVp8Sink(retained.sink, {
    maximumFrameBytes: 32,
    maximumBufferedBytes: 76,
    maximumTotalBytes: 60,
  });
  sink.accept(video(1, 100));
  sink.accept(video(2, 200));
  await sink.close();
  assert.equal(sink.snapshot().frames, 1);
  assert.equal(sink.snapshot().totalBudgetDrops, 1);
  assert.equal(retained.byteLength(), 58);
});

test("an unfinished _destroy callback remains cleanup_pending until a later real closure", async () => {
  let confirmDestroy;
  const destination = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
    destroy(error, done) {
      confirmDestroy = () => done(error);
    },
  });
  const sink = new StreamingVp8Sink(destination, { closeTimeoutMs: 15 });
  sink.accept(video(1, 100));
  const started = performance.now();
  await assert.rejects(sink.close(), {
    code: "MOBILE_STREAM_CLEANUP_PENDING",
    effect: "unknown",
  });
  assert.ok(performance.now() - started < 500);
  assert.equal(destination.destroyed, true);
  assert.equal(destination.closed, false);
  assert.equal(sink.snapshot().closed, false);
  confirmDestroy();
  await nextTurn();
  await sink.close();
  assert.equal(sink.snapshot().closed, true);
  assert.equal(sink.snapshot().sinkFailed, false);
});

test("emitClose:false still requires and recognizes the actual destroy callback", async () => {
  const destination = new Writable({
    emitClose: false,
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const sink = new StreamingVp8Sink(destination);
  sink.accept(video(1, 100));
  await sink.close();
  assert.equal(destination.closed, true);
  assert.equal(sink.snapshot().closed, true);
});

test("destination errors are distinct from successful physical cleanup", async () => {
  const destination = new Writable({
    write(_chunk, _encoding, done) {
      done(new Error("private destination failure"));
    },
  });
  const sink = new StreamingVp8Sink(destination);
  assert.throws(() => sink.accept(video(1, 100)), {
    code: "MOBILE_STREAM_SINK_FAILED",
    message: "The streaming destination failed.",
  });
  await sink.close();
  assert.equal(sink.snapshot().sinkFailed, true);
  assert.equal(sink.snapshot().closed, true);
});

test("external premature destruction cannot turn queued unflushed media into a successful sink", async () => {
  const destination = new Writable({ write() {} });
  const sink = new StreamingVp8Sink(destination);
  sink.accept(video(1, 100));
  assert.ok(destination.writableLength > 0);
  destination.destroy();
  await nextTurn();
  await sink.close();
  assert.equal(destination.closed, true);
  assert.equal(destination.writableFinished, false);
  assert.equal(sink.snapshot().closed, true);
  assert.equal(sink.snapshot().sinkFailed, true);
});

test("μ-law decoding yields exact signed PCM16 little-endian bytes", async () => {
  assert.equal(decodeStreamingPcmu(0xff), 0);
  assert.equal(Math.abs(decodeStreamingPcmu(0x7f)), 0);
  assert.equal(decodeStreamingPcmu(0x00), -32124);
  assert.equal(decodeStreamingPcmu(0x80), 32124);
  const retained = createBoundedStreamingAudioMemorySink(16);
  const sink = new StreamingPcmuSink(retained.sink);
  sink.accept(audio(1, 100, Buffer.from([0xff, 0x7f, 0x00, 0x80])));
  await sink.close();
  assert.deepEqual([...retained.data()], [0, 0, 0, 0, 0x84, 0x82, 0x7c, 0x7d]);
  assert.equal(sink.snapshot().encoding, "pcm-s16le");
  assert.equal(sink.snapshot().mimeType, "application/octet-stream");
  assert.equal(sink.snapshot().samples, 4);
});

test("PCMU rollover, missing packets, duplicate packets and foreign SSRC remain distinguishable", async () => {
  const retained = createBoundedStreamingAudioMemorySink(32);
  const sink = new StreamingPcmuSink(retained.sink);
  sink.accept(audio(65535, 0xfffffff0));
  sink.accept(audio(0, 0x20));
  sink.accept(audio(0, 0x20));
  sink.accept(audio(1, 0x30, Buffer.from([0xff]), 999));
  sink.accept(audio(2, 0x40));
  await sink.close();
  assert.equal(sink.snapshot().writtenBytes, 12);
  assert.equal(sink.snapshot().latePackets, 1);
  assert.equal(sink.snapshot().malformedPackets, 1);
  assert.equal(sink.snapshot().missingPackets, 1);
});

test("repeated audio enable does not make previously consumed RTP valid again", async () => {
  const retained = createBoundedStreamingAudioMemorySink(32);
  const sink = new StreamingPcmuSink(retained.sink);
  sink.accept(audio(1, 100));
  sink.setEnabled(true);
  sink.accept(audio(1, 100));
  sink.setEnabled(false);
  sink.accept(audio(2, 200));
  sink.setEnabled(true);
  sink.accept(audio(3, 300));
  sink.setEnabled(true);
  sink.accept(audio(3, 300));
  await sink.close();
  assert.equal(sink.snapshot().writtenBytes, 8);
  assert.equal(sink.snapshot().mutedPackets, 1);
  assert.equal(sink.snapshot().latePackets, 2);
});

test("slow PCMU consumers respect separate queue and total budgets and can resume", async () => {
  const slow = slowDestination();
  const sink = new StreamingPcmuSink(slow.destination, {
    maximumBufferedBytes: 4,
    maximumTotalBytes: 8,
  });
  sink.accept(audio(1, 100));
  sink.accept(audio(2, 200));
  slow.flush();
  sink.accept(audio(3, 300));
  slow.flush();
  sink.accept(audio(4, 400));
  await sink.close();
  assert.equal(sink.snapshot().writtenBytes, 8);
  assert.equal(sink.snapshot().bufferBudgetDrops, 1);
  assert.equal(sink.snapshot().totalBudgetDrops, 1);
  assert.ok(sink.snapshot().peakBufferedBytes <= 4);
});

test("malformed PCMU payloads are rejected before binding or writing", async () => {
  const retained = createBoundedStreamingAudioMemorySink(16);
  const sink = new StreamingPcmuSink(retained.sink);
  sink.accept(audio(1, 100, Buffer.alloc(4097), 999));
  sink.accept(audio(1, 100, Buffer.alloc(0), 999));
  sink.accept(audio(1, 100));
  await sink.close();
  assert.equal(sink.snapshot().malformedPackets, 2);
  assert.equal(sink.snapshot().writtenBytes, 4);
});

test("completed audio produces an exact WAV header over the same PCM backing buffer", async () => {
  const retained = createBoundedStreamingAudioMemorySink(16);
  assert.throws(() => retained.wavData(), { code: "MOBILE_STREAM_NOT_CLOSED" });
  const sink = new StreamingPcmuSink(retained.sink);
  sink.accept(audio(1, 100));
  await sink.close();
  const pcm = retained.data(),
    wav = retained.wavData();
  assert.equal(pcm.buffer, wav.buffer);
  assert.equal(pcm.byteOffset, wav.byteOffset + 44);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 8000);
  assert.equal(wav.readUInt32LE(28), 16000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
  retained.clear();
  assert.equal(
    pcm.every((value) => value === 0),
    true,
  );
  assert.equal(
    wav.every((value) => value === 0),
    true,
  );
  assert.equal(retained.byteLength(), 0);
  assert.throws(() => retained.data(), { code: "MOBILE_STREAM_NOT_CLOSED" });
});

test("WAV data lengths and media budgets reject unsupported or fractional sizes", () => {
  assert.equal(streamingPcm16WavHeader(0).length, 44);
  for (const size of [-2, 1, 1.5, Infinity, 1024 * 1024 + 2])
    assert.throws(() => streamingPcm16WavHeader(size), {
      code: "MOBILE_INVALID_ARGUMENT",
    });
  for (const size of [0, 1, 3, 1024 * 1024 + 2])
    assert.throws(() => createBoundedStreamingAudioMemorySink(size), {
      code: "MOBILE_INVALID_ARGUMENT",
    });
  assert.throws(
    () => new StreamingVp8Sink(new Writable(), { maximumFrameBytes: 1 }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
  assert.throws(
    () => new StreamingPcmuSink(new Writable(), { maximumTotalBytes: 0 }),
    { code: "MOBILE_INVALID_ARGUMENT" },
  );
});

test("a retained byte-budget overflow never exposes a partially completed result", async () => {
  const retained = createBoundedStreamingMemorySink(4);
  const completion = finished(retained.sink, { cleanup: true });
  retained.sink.end(Buffer.alloc(5));
  await assert.rejects(completion, { code: "MOBILE_OUTPUT_LIMIT" });
  await nextTurn();
  assert.equal(retained.byteLength(), 0);
  assert.throws(() => retained.data(), { code: "MOBILE_STREAM_NOT_CLOSED" });
});

test("small retained captures expose only their own zero-initialized backing buffer", async () => {
  const retained = createBoundedStreamingMemorySink(16);
  retained.sink.end(Buffer.from([7, 9]));
  await finished(retained.sink);
  const data = retained.data();
  assert.equal(data.buffer.byteLength, 16);
  const backing = Buffer.from(data.buffer);
  assert.deepEqual([...backing.subarray(0, 2)], [7, 9]);
  assert.equal(
    backing.subarray(2).every((byte) => byte === 0),
    true,
  );
  retained.clear();
  assert.equal(
    backing.every((byte) => byte === 0),
    true,
  );

  const audioRetained = createBoundedStreamingAudioMemorySink(16);
  audioRetained.sink.end(Buffer.from([7, 9]));
  await finished(audioRetained.sink);
  const audioData = audioRetained.data();
  assert.equal(audioData.buffer.byteLength, 60);
  const audioBacking = Buffer.from(audioData.buffer);
  assert.equal(
    audioBacking.subarray(0, 44).every((byte) => byte === 0),
    true,
  );
  assert.deepEqual([...audioBacking.subarray(44, 46)], [7, 9]);
  assert.equal(
    audioBacking.subarray(46).every((byte) => byte === 0),
    true,
  );
  audioRetained.clear();
  assert.equal(
    audioBacking.every((byte) => byte === 0),
    true,
  );
});
