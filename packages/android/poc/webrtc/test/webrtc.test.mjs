import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RTCPeerConnection, MediaStreamTrack, RtpHeader, RtpPacket, useVP8, usePCMU } from 'werift';
import { runWebRtcPoc, signalingEndpoint, signalRequest } from '../dist/index.js';
import { Vp8Recorder } from '../dist/video.js';
import { pcmuTone, decodePcmu, AudioMeasurements } from '../dist/pcmu.js';
import { audioEvidenceFailures, audioOutputEvidenceFailures, connectionEvidenceFailures } from '../dist/evidence.js';

const headerSample = Buffer.from([0x10, 0, 0, 0x9d, 1, 0x2a, 0x80, 2, 0x68, 1, 1, 2, 3, 4]);
const packet = (sequence, timestamp, frame = headerSample) => new RtpPacket(new RtpHeader({
  payloadType: 96, sequenceNumber: sequence, timestamp, ssrc: 1234, marker: true,
}), Buffer.concat([Buffer.from([0x10]), frame]));

test('G.711 tone has measurable 440 Hz content with bounded μ-law quantization', () => {
  const measurements = new AudioMeasurements();
  measurements.accept(pcmuTone(0, 8000));
  const result = measurements.snapshot();
  assert.equal(result.samples, 8000);
  assert.ok(result.peak > 11000 && result.peak < 13000);
  assert.ok(result.rms > 8000 && result.rms < 9000);
  assert.ok(Math.abs(result.frequencyHz - 440) < 2);
  assert.equal(decodePcmu(0xff), 0);
});

test('VP8 RTP packetization is recorded with exact IVF dimensions and timestamps', async () => {
  const chunks = [];
  const recorder = new Vp8Recorder(new Writable({ write(chunk, _encoding, next) { chunks.push(Buffer.from(chunk)); next(); } }));
  recorder.accept(packet(1, 100));
  recorder.accept(packet(2, 6100));
  await recorder.close();
  const output = Buffer.concat(chunks);
  assert.equal(output.toString('ascii', 0, 4), 'DKIF');
  assert.equal(output.readUInt16LE(12), 640);
  assert.equal(output.readUInt16LE(14), 360);
  assert.equal(output.readBigUInt64LE(36), 0n);
  assert.equal(recorder.frames, 2);
  assert.equal(recorder.snapshot().closed, true);
});

test('VP8 slow-sink pressure remains bounded and lost fragments request a new keyframe', async () => {
  let needsKeyframe = 0;
  const sink = new Writable({ highWaterMark: 32, write(_chunk, _encoding, done) { setTimeout(done, 3); } });
  const recorder = new Vp8Recorder(sink, { maximumFrameBytes: 256, maximumBufferedBytes: 300,
    maximumTotalBytes: 1024, requestKeyframe() { needsKeyframe++; } });
  for (let i = 0; i < 100; i++) recorder.accept(packet(i, i * 6000));
  await recorder.close();
  assert.ok(recorder.droppedFrames > 0);
  assert.ok(recorder.peakBufferedBytes <= 300);
  assert.ok(needsKeyframe > 0);
});

test('VP8 ignores late or duplicate complete frames and unwraps forward RTP timestamps', async () => {
  const chunks = [];
  const recorder = new Vp8Recorder(new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } }));
  recorder.accept(packet(10, 6100));
  recorder.accept(packet(9, 100));
  recorder.accept(packet(10, 6100));
  recorder.accept(packet(11, 12100));
  await recorder.close();
  const bytes = Buffer.concat(chunks);
  assert.equal(recorder.frames, 2);
  assert.equal(recorder.latePackets, 2);
  assert.equal(bytes.readBigUInt64LE(32 + 12 + headerSample.length + 4), 6000n);

  const wrapChunks = [];
  const wrap = new Vp8Recorder(new Writable({ write(chunk, _encoding, done) { wrapChunks.push(Buffer.from(chunk)); done(); } }));
  wrap.accept(packet(65535, 0xfffffff0));
  wrap.accept(packet(0, 0x20));
  await wrap.close();
  assert.equal(wrap.frames, 2);
  assert.equal(Buffer.concat(wrapChunks).readBigUInt64LE(32 + 12 + headerSample.length + 4), 48n);
});

test('VP8 close bounds a permanently stalled destination and preserves failed closure evidence', async () => {
  const sink = new Writable({ write() {} });
  const recorder = new Vp8Recorder(sink, { closeTimeoutMs: 20 });
  recorder.accept(packet(1, 100));
  const before = Date.now();
  await assert.rejects(recorder.close());
  assert.ok(Date.now() - before < 500);
  assert.equal(recorder.snapshot().closed, false);
  assert.equal(recorder.snapshot().closeTimedOut, true);
  assert.equal(sink.destroyed, true);
  await assert.rejects(recorder.close());
});

test('requested audio directions require decoded non-silent evidence and video-only keeps its own gate', () => {
  const missing = { samples: 0, peak: 0, rms: 0 };
  const silent = { samples: 8000, peak: 0, rms: 0, frequencyHz: 0 };
  const tone = { samples: 8000, peak: 12000, rms: 8500, frequencyHz: 440 };
  assert.deepEqual(audioEvidenceFailures({}, 0, undefined, missing), []);
  assert.deepEqual(audioEvidenceFailures({ audio: true }, 30, { remoteAudio: tone }, missing), []);
  assert.deepEqual(audioEvidenceFailures({ audio: true }, 30, {}, missing), ['node_to_android_audio_not_decoded']);
  assert.deepEqual(audioEvidenceFailures({ audio: true }, 30, { remoteAudio: silent }, missing), ['node_to_android_audio_silent']);
  assert.deepEqual(audioEvidenceFailures({ audio: true }, 30, { remoteAudio: { ...tone, frequencyHz: 100 } }, missing), ['node_to_android_audio_frequency_mismatch']);
  assert.deepEqual(audioEvidenceFailures({ microphone: true }, 0, undefined, missing), ['android_to_node_microphone_not_received']);
  assert.deepEqual(audioEvidenceFailures({ microphone: true }, 0, undefined, silent), ['android_to_node_microphone_silent']);
  assert.deepEqual(audioEvidenceFailures({ microphone: true }, 0, undefined, tone), []);
  assert.deepEqual(audioEvidenceFailures({ audio: true, syntheticAudio: true }, 30, { remoteAudio: tone }, tone), []);
  assert.deepEqual(audioEvidenceFailures({ audio: true, syntheticAudio: true }, 30, { remoteAudio: tone }, missing), ['android_to_node_synthetic_audio_not_received']);
  assert.deepEqual(audioEvidenceFailures({ audio: true, syntheticAudio: true }, 30, { remoteAudio: tone }, silent), ['android_to_node_synthetic_audio_silent']);
  assert.deepEqual(audioEvidenceFailures({ audio: true, syntheticAudio: true }, 30, { remoteAudio: tone }, { ...tone, frequencyHz: 100 }), ['android_to_node_synthetic_audio_frequency_mismatch']);
  assert.deepEqual(connectionEvidenceFailures('connected', 'connected', false), []);
  assert.deepEqual(connectionEvidenceFailures('disconnected', 'connected', false), ['node_peer_not_connected_at_capture_end']);
  assert.deepEqual(connectionEvidenceFailures('connected', 'failed', true), ['android_peer_not_connected_at_capture_end', 'connection_interrupted_during_capture']);
});

test('synthetic audio mode rejects absent audio or simultaneous microphone before any I/O', async () => {
  const input = { endpoint: 'http://127.0.0.1:1', token: 'c'.repeat(43), outputDirectory: path.join(tmpdir(), 'nexum-no-audio-io'), syntheticAudio: true };
  await assert.rejects(runWebRtcPoc(input), /Synthetic audio requires/);
  await assert.rejects(runWebRtcPoc({ ...input, audio: true, microphone: true }), /cannot be combined/);
});

test('decoded-sink output requires audio and verifies the declared native output and receiver state', async () => {
  await assert.rejects(runWebRtcPoc({ endpoint: 'http://127.0.0.1:1', token: 'c'.repeat(43),
    outputDirectory: path.join(tmpdir(), 'nexum-no-output-io'), decodedSinkOnly: true }), /requires audio=true/);
  const speaker = { audioOutput: 'speaker', audioDiagnostics: { receiverAttached: true, playoutEnabled: true } };
  const sink = { audioOutput: 'decoded-sink', audioDiagnostics: { receiverAttached: true, playoutEnabled: false } };
  assert.deepEqual(audioOutputEvidenceFailures({}, undefined), []);
  assert.deepEqual(audioOutputEvidenceFailures({ audio: true }, speaker), []);
  assert.deepEqual(audioOutputEvidenceFailures({ audio: true, decodedSinkOnly: true }, sink), []);
  assert.deepEqual(audioOutputEvidenceFailures({ audio: true }, sink), ['android_audio_output_mismatch', 'android_audio_playout_state_mismatch']);
  assert.deepEqual(audioOutputEvidenceFailures({ audio: true, decodedSinkOnly: true }, speaker), ['android_audio_output_mismatch', 'android_audio_playout_state_mismatch']);
  assert.deepEqual(audioOutputEvidenceFailures({ audio: true, decodedSinkOnly: true }, { ...sink, audioDiagnostics: { receiverAttached: false, playoutEnabled: false } }), ['android_audio_receiver_not_attached']);
  assert.deepEqual(audioOutputEvidenceFailures({ audio: true }, undefined), ['android_audio_output_mismatch', 'android_audio_receiver_not_attached', 'android_audio_playout_state_mismatch']);
});

test('audio duration evidence requires at least half the requested capture with explicit sample format', () => {
  const tone = { samples: 4000, sampleRate: 8000, channels: 1, peak: 12000, rms: 8500, frequencyHz: 440 };
  const input = { audio: true, syntheticAudio: true, durationMs: 1000 };
  assert.deepEqual(audioEvidenceFailures(input, 30, { remoteAudio: tone }, tone), []);
  const short = { ...tone, samples: 3999 };
  assert.deepEqual(audioEvidenceFailures(input, 30, { remoteAudio: short }, short), ['node_to_android_audio_duration_incomplete', 'android_to_node_synthetic_audio_duration_incomplete']);
  assert.deepEqual(audioEvidenceFailures({ microphone: true, durationMs: 1000 }, 0, undefined, short), ['android_to_node_microphone_duration_incomplete']);
  assert.deepEqual(audioEvidenceFailures(input, 30, { remoteAudio: { ...tone, channels: 2, samples: 8000 } }, tone), []);
  assert.deepEqual(audioEvidenceFailures({ audio: true, durationMs: 1000 }, 30, { remoteAudio: { ...tone, channels: undefined } }, tone), ['node_to_android_audio_duration_incomplete']);
});

test('signaling refuses remote targets, embedded credentials and redirects', async t => {
  for (const endpoint of ['https://127.0.0.1:1', 'http://example.com:1', 'http://name:secret@127.0.0.1:1', 'http://127.0.0.1:1/path']) {
    assert.throws(() => signalingEndpoint(endpoint));
  }
  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.writeHead(302, { Location: 'http://example.com/private' }); response.end('{}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await assert.rejects(signalRequest(signalingEndpoint(`http://127.0.0.1:${server.address().port}`), 'private', 'start', {}), /HTTP 302/);
  assert.equal(requests, 1);
});

test('signaling response budget terminates an oversized body', async t => {
  const server = createServer((_request, response) => { response.end(' '.repeat(256 * 1024 + 1)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await assert.rejects(signalRequest(signalingEndpoint(`http://127.0.0.1:${server.address().port}`), 'private', 'stats', {}), /byte limit/);
});

for (const decodedSinkOnly of [false, true]) test(`actual loopback WebRTC delivers RTP over ICE/DTLS/SRTP and closes both peers with ${decodedSinkOnly ? 'decoded-sink' : 'speaker'} fixture signaling`, { timeout: 20000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nexum-webrtc-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = new RTCPeerConnection({ codecs: { video: [useVP8()], audio: [usePCMU()] },
    iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false, iceInterfaceAddresses: { udp4: '127.0.0.1' } });
  const video = new MediaStreamTrack({ kind: 'video' });
  const sender = remote.addTrack(video);
  const generatedAudio = remote.addTrack(new MediaStreamTrack({ kind: 'audio' }));
  const receivedAudio = new AudioMeasurements();
  const audioHeaders = [];
  remote.onTrack.subscribe(track => {
    if (track.kind === 'audio') track.onReceiveRtp.subscribe(packet => {
      receivedAudio.accept(packet.payload);
      audioHeaders.push({ sequence: packet.header.sequenceNumber, timestamp: packet.header.timestamp,
        ssrc: packet.header.ssrc, payloadType: packet.header.payloadType, marker: packet.header.marker,
        bytes: packet.payload.length });
    });
  });
  let timer;
  let audioTimer;
  remote.connectionStateChange.subscribe(state => {
    if (state !== 'connected') return;
    let sequence = 0;
    timer = setInterval(() => { void sender.sendRtp(packet(sequence, sequence++ * 6000)).catch(() => {}); }, 60);
    let audioSample = 0;
    let audioSequence = 0;
    audioTimer = setInterval(() => {
      void generatedAudio.sendRtp(new RtpPacket(new RtpHeader({ payloadType: 0, sequenceNumber: audioSequence++,
        timestamp: audioSample, ssrc: 4321, marker: audioSample === 0 }), pcmuTone(audioSample))).catch(() => {});
      audioSample += 160;
    }, 20);
  });
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    assert.equal(input.token, 'a'.repeat(43));
    let result;
    if (request.url === '/start') {
      assert.equal(input.syntheticAudio, true);
      assert.equal(input.decodedSinkOnly, decodedSinkOnly);
      await remote.setLocalDescription(await remote.createOffer());
      result = remote.localDescription;
    } else if (request.url === '/answer') {
      await remote.setRemoteDescription({ type: 'answer', sdp: input.sdp });
      result = { accepted: true };
    } else if (request.url === '/stats') result = { state: remote.connectionState, remoteAudio: receivedAudio.snapshot(),
      audioOutput: decodedSinkOnly ? 'decoded-sink' : 'speaker',
      audioDiagnostics: { receiverAttached: true, playoutEnabled: !decodedSinkOnly } };
    else if (request.url === '/stop') { clearInterval(timer); clearInterval(audioTimer); await remote.close(); result = { closed: remote.connectionState === 'closed' }; }
    else { response.writeHead(404); response.end('{}'); return; }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { clearInterval(timer); clearInterval(audioTimer); await remote.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const result = await runWebRtcPoc({ endpoint: `http://127.0.0.1:${server.address().port}`, token: 'a'.repeat(43),
    outputDirectory: directory, durationMs: 1200, connectionTimeoutMs: 8000, audio: true, syntheticAudio: true, decodedSinkOnly, localAddress: '127.0.0.1' });
  assert.equal(result.completed, true, JSON.stringify(result));
  assert.ok(result.video.frames > 2);
  assert.ok(result.nodeToAndroidAudio.sentPackets > 20);
  assert.ok(result.native.remoteAudio.peak > 11000);
  assert.ok(Math.abs(result.native.remoteAudio.frequencyHz - 440) < 10);
  assert.ok(result.androidToNodeAudio.samples > 0);
  assert.ok(result.androidToNodeAudio.peak > 11000);
  assert.ok(Math.abs(result.androidToNodeAudio.frequencyHz - 440) < 10);
  assert.deepEqual(result.requestedAudio, { audio: true, syntheticAudio: true, microphone: false });
  assert.deepEqual(result.audioOutput, { requested: decodedSinkOnly ? 'decoded-sink' : 'speaker', native: decodedSinkOnly ? 'decoded-sink' : 'speaker' });
  assert.equal(audioHeaders[0].marker, true);
  assert.ok(audioHeaders.length > 40);
  for (let index = 0; index < audioHeaders.length; index++) {
    const current = audioHeaders[index];
    assert.equal(current.payloadType, 0);
    assert.equal(current.ssrc, audioHeaders[0].ssrc);
    assert.equal(current.bytes, 160);
    if (index > 0) {
      assert.equal((current.sequence - audioHeaders[index - 1].sequence + 65536) & 0xffff, 1);
      const timestampStep = (current.timestamp - audioHeaders[index - 1].timestamp) >>> 0;
      assert.ok(timestampStep >= 160 && timestampStep % 160 === 0);
    }
  }
  assert.deepEqual(result.closure, { peerClosed: true, nativeClosed: true });
  const file = await readFile(path.join(directory, 'received-video.ivf'));
  assert.equal(file.readUInt32LE(24), result.video.frames);
});

test('cancellation of a live WebRTC POC stops the same native peer and closes the IVF sink', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nexum-webrtc-cancel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = new RTCPeerConnection({ codecs: { video: [useVP8()], audio: [usePCMU()] },
    iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false, iceInterfaceAddresses: { udp4: '127.0.0.1' } });
  remote.addTrack(new MediaStreamTrack({ kind: 'video' }));
  const controller = new AbortController();
  const state = remote.connectionStateChange.subscribe(value => {
    if (value === 'connected') setTimeout(() => controller.abort(), 100);
  });
  let starts = 0;
  let stops = 0;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    let result;
    if (request.url === '/start') { starts++; await remote.setLocalDescription(await remote.createOffer()); result = remote.localDescription; }
    else if (request.url === '/answer') { await remote.setRemoteDescription({ type: 'answer', sdp: input.sdp }); result = { accepted: true }; }
    else if (request.url === '/stop') { stops++; await remote.close(); result = { closed: true }; }
    else result = {};
    response.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { state.unSubscribe(); await remote.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const result = await runWebRtcPoc({ endpoint: `http://127.0.0.1:${server.address().port}`, token: 'b'.repeat(43),
    outputDirectory: directory, durationMs: 10000, localAddress: '127.0.0.1', signal: controller.signal });
  assert.equal(result.completed, false);
  assert.deepEqual(result.closure, { peerClosed: true, nativeClosed: true });
  assert.equal(result.video.closed, true);
  assert.equal(starts, 1);
  assert.equal(stops, 1);
});
