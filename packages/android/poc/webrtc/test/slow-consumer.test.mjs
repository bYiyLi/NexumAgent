import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RTCPeerConnection, MediaStreamTrack, RtpHeader, RtpPacket, useVP8 } from 'werift';
import { runWebRtcPoc } from '../dist/index.js';
import { SlowConsumerSink, SLOW_CONSUMER_PRESET } from '../dist/slow-consumer.js';
import { Vp8Recorder } from '../dist/video.js';

// Controlled VP8 framing bytes test transport and bounded buffering, not decoded imagery.
const controlledFrame = Buffer.alloc(900, 0x11);
Buffer.from([0x10, 0, 0, 0x9d, 1, 0x2a, 0x80, 2, 0x68, 1]).copy(controlledFrame);
const packet = sequence => new RtpPacket(new RtpHeader({ payloadType: 96, sequenceNumber: sequence,
  timestamp: sequence * 6000, ssrc: 1234, marker: true }), Buffer.concat([Buffer.from([0x10]), controlledFrame]));

test('slow consumer releases an active test delay and confirms the underlying destination finish', async () => {
  const chunks = [];
  const sink = new SlowConsumerSink(new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } }));
  const recorder = new Vp8Recorder(sink, SLOW_CONSUMER_PRESET);
  recorder.accept(packet(0));
  await delay(20);
  assert.equal(chunks.length, 0);
  const before = Date.now();
  sink.releaseDelay();
  await recorder.close();
  assert.ok(Date.now() - before < 500, 'Removing the test delay must not wait for its one-second timer');
  assert.equal(recorder.snapshot().closed, true);
  assert.equal(sink.snapshot().destinationFinished, true);
  assert.equal(sink.snapshot().normalSpeedWrites, 0, 'Cleanup release is not natural speed recovery');
  assert.equal(sink.snapshot().delayFinished, false);
  assert.equal(Buffer.concat(chunks).length, 32 + 12 + controlledFrame.length);
});

test('slow consumer does not turn a stalled underlying destination into successful cleanup', async () => {
  const sink = new SlowConsumerSink(new Writable({ write() {} }));
  const recorder = new Vp8Recorder(sink, { ...SLOW_CONSUMER_PRESET, closeTimeoutMs: 20 });
  recorder.accept(packet(0));
  sink.releaseDelay();
  await assert.rejects(recorder.close(), /close budget/);
  assert.equal(recorder.snapshot().closed, false);
  assert.equal(recorder.snapshot().closeTimedOut, true);
  assert.equal(sink.snapshot().destinationFinished, false);
});

test('slow consumer refuses the unrelated screen source before any I/O', async () => {
  await assert.rejects(runWebRtcPoc({ endpoint: 'http://127.0.0.1:1', token: 's'.repeat(43),
    outputDirectory: path.join(tmpdir(), 'nexum-slow-no-screen-io'), screen: true, slowConsumer: true }), /fixed synthetic/);
});

test('empty VP8 continuation payloads cannot grow metadata outside the frame byte budget', async () => {
  const recorder = new Vp8Recorder(new Writable({ write(_chunk, _encoding, callback) { callback(); } }), SLOW_CONSUMER_PRESET);
  const first = packet(0);
  first.header.marker = false;
  recorder.accept(first);
  for (let sequence = 1; sequence <= 1000; sequence++) {
    recorder.accept(new RtpPacket(new RtpHeader({ payloadType: 96, sequenceNumber: sequence,
      timestamp: 0, ssrc: 1234, marker: false }), Buffer.from([0])));
  }
  recorder.accept(packet(1001));
  await recorder.close();
  assert.equal(recorder.malformedPackets, 1000);
  assert.equal(recorder.frames, 1);
  assert.equal(recorder.snapshot().closed, true);
});

async function fixture(t, cancel) {
  const directory = await mkdtemp(path.join(tmpdir(), 'nexum-webrtc-slow-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = new RTCPeerConnection({ codecs: { video: [useVP8()] },
    iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false, iceInterfaceAddresses: { udp4: '127.0.0.1' } });
  const sender = remote.addTrack(new MediaStreamTrack({ kind: 'video' }));
  let plisReceived = 0;
  const pli = sender.onPictureLossIndication.subscribe(() => { plisReceived++; });
  let timer;
  let cancelTimer;
  let packetsSent = 0;
  const controller = new AbortController();
  const states = remote.connectionStateChange.subscribe(state => {
    if (state !== 'connected') return;
    timer = setInterval(() => { void sender.sendRtp(packet(packetsSent++)).catch(() => {}); }, 66);
    if (cancel) cancelTimer = setTimeout(() => controller.abort(), 300);
  });
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    assert.equal(input.token, 's'.repeat(43));
    let result;
    if (request.url === '/start') { await remote.setLocalDescription(await remote.createOffer()); result = remote.localDescription; }
    else if (request.url === '/answer') { await remote.setRemoteDescription({ type: 'answer', sdp: input.sdp }); result = { accepted: true }; }
    else if (request.url === '/stats') result = { state: remote.connectionState };
    else if (request.url === '/stop') { clearInterval(timer); await remote.close(); result = { closed: remote.connectionState === 'closed' }; }
    else { response.writeHead(404); response.end('{}'); return; }
    response.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    clearInterval(timer); clearTimeout(cancelTimer); pli.unSubscribe(); states.unSubscribe();
    await remote.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  });
  const result = await runWebRtcPoc({ endpoint: `http://127.0.0.1:${server.address().port}`, token: 's'.repeat(43),
    outputDirectory: directory, durationMs: 6500, connectionTimeoutMs: 8000, slowConsumer: true,
    localAddress: '127.0.0.1', signal: controller.signal });
  return { result, plisReceived, packetsSent };
}

test('actual loopback SRTP drives the slow consumer queue budget, sends PLI, then recovers', { timeout: 20000 }, async t => {
  const { result, plisReceived, packetsSent } = await fixture(t, false);
  assert.equal(result.completed, true, JSON.stringify(result));
  assert.ok(packetsSent > 70);
  assert.ok(result.video.packets > 70);
  assert.ok(result.backpressure.bufferBudgetDrops > 0, 'Only actual queue-budget drops prove this backpressure case');
  assert.ok(result.backpressure.pli.sent > 0);
  assert.ok(plisReceived > 0, 'The remote sender must receive the real RTCP PLI');
  assert.ok(result.backpressure.peakBufferedBytes <= SLOW_CONSUMER_PRESET.maximumBufferedBytes);
  assert.ok(result.backpressure.normalSpeedWrites > 0, 'Five-second delay must recover before cleanup');
  assert.equal(result.backpressure.destinationFinished, true);
  assert.equal(result.video.closed, true);
  assert.deepEqual(result.closure, { peerClosed: true, nativeClosed: true });
  assert.deepEqual(result.cleanupErrors, []);
  assert.deepEqual(result.evidenceFailures, []);
});

test('cancelling real SRTP reception removes the injected delay before bounded cleanup', { timeout: 20000 }, async t => {
  const { result } = await fixture(t, true);
  assert.equal(result.completed, false);
  assert.ok(result.video.packets > 0);
  assert.equal(result.backpressure.released, true);
  assert.equal(result.video.closed, true);
  assert.equal(result.video.closeTimedOut, false);
  assert.equal(result.backpressure.destinationFinished, true);
  assert.deepEqual(result.closure, { peerClosed: true, nativeClosed: true });
  assert.deepEqual(result.cleanupErrors, []);
});
