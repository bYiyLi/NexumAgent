import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'node:net';
import { AndroidAdbDriver, deviceSerial } from '../../dist/drivers/android-adb/index.js';
import { runWebRtcPoc } from './dist/index.js';

const adbPath = process.env.NEXUM_ANDROID_ADB;
const outputDirectory = process.argv[2];
assert.ok(adbPath && path.isAbsolute(adbPath), 'Set NEXUM_ANDROID_ADB to the approved absolute ADB path');
assert.ok(outputDirectory && path.isAbsolute(outputDirectory), 'Supply a new absolute output directory');
if (process.env.NEXUM_WEBRTC_SLOW_CONSUMER === '1') {
  assert.notEqual(process.env.NEXUM_WEBRTC_SCREEN, '1', 'Slow-consumer mode requires the fixed synthetic video source');
}
if (process.env.NEXUM_WEBRTC_SLOW_CONSUMER === '1') {
  assert.notEqual(process.env.NEXUM_WEBRTC_SCREEN, '1', 'Slow-consumer POC requires the fixed synthetic video source');
}
if (process.env.NEXUM_WEBRTC_DECODED_SINK_ONLY === '1') {
  assert.equal(process.env.NEXUM_WEBRTC_AUDIO, '1', 'Decoded-sink output requires the audio mode');
}
if (process.env.NEXUM_WEBRTC_SYNTHETIC_AUDIO === '1') {
  assert.equal(process.env.NEXUM_WEBRTC_AUDIO, '1', 'Synthetic audio requires the audio mode');
  assert.notEqual(process.env.NEXUM_WEBRTC_MICROPHONE, '1', 'Synthetic audio and microphone capture are mutually exclusive');
}
const driver = new AndroidAdbDriver({ adbPath });
const devices = (await driver.discover()).filter(device => device.status === 'online');
const device = process.env.NEXUM_ANDROID_DEVICE_ID
  ? devices.find(item => item.id === process.env.NEXUM_ANDROID_DEVICE_ID)
  : devices.length === 1 ? devices[0] : undefined;
assert.ok(device, 'Select a single approved Android test transport');
const serial = deviceSerial(device.id);
const adb = await driver.connect({ deviceId: device.id });
const context = () => ({ deadline: Date.now() + 30000, operationId: 'android-webrtc-device-poc' });
const forwardSnapshot = async () => (await driver.runner.run(['forward', '--list'], context()))
  .toString().trim().split(/\r?\n/).filter(Boolean).sort();
const forwardBaseline = await forwardSnapshot();
const nodes = tree => tree.flatMap(node => [node, ...nodes(node.children)]);
const launch = activity => driver.runner.shell(serial, ['am', 'start', '-W', '-n', activity], context(), true);
const ownPackage = 'com.nexum.mobile.webrtcpoc';
const systemControls = ['com.android.systemui', 'com.android.permissioncontroller', 'com.google.android.permissioncontroller', 'com.android.packageinstaller'];
async function tapText(texts, packages = [ownPackage]) {
  const view = await adb.observe(context());
  const labels = new Set(texts.map(text => text.toLowerCase()));
  const target = nodes(view.tree).find(node => typeof node.text === 'string' &&
    labels.has(node.text.toLowerCase()) && packages.includes(node.native?.packageName));
  assert.ok(target, `Expected POC control ${texts.join('/')}`);
  const receipt = await adb.tapNode({ nodeId: target.id, observationId: view.observationId }, context());
  assert.equal(receipt.status, 'completed');
}

const portReservation = createServer();
await new Promise((resolve, reject) => {
  portReservation.once('error', reject);
  portReservation.listen(0, '127.0.0.1', resolve);
});
const port = portReservation.address().port;
await new Promise((resolve, reject) => portReservation.close(error => error ? reject(error) : resolve()));
const local = `tcp:${port}`;
let forwardOwned = false;
try {
  await launch('com.nexum.mobile.webrtcpoc/.PocActivity');
  if (process.env.NEXUM_WEBRTC_MICROPHONE === '1') {
    const granted = (await driver.runner.shell(serial, ['dumpsys', 'package', 'com.nexum.mobile.webrtcpoc'], context())).toString();
    if (!/android\.permission\.RECORD_AUDIO: granted=true/.test(granted)) {
      await tapText(['允许麦克风测试']);
      await tapText(['使用应用时允许', '仅在使用该应用时允许', '仅限这一次'], systemControls);
    }
  }
  if (process.env.NEXUM_WEBRTC_SCREEN === '1') {
    await tapText(['授权 WebRTC 屏幕共享']);
    await tapText(['立即开始', 'Start now', '开始录制'], systemControls);
    // Let the result Activity resume before the next explicit POC launch.
    const view = await adb.observe(context());
    assert.ok(nodes(view.tree).some(node => node.native?.packageName === ownPackage &&
      node.text?.toLowerCase() === '准备 webrtc poc'), 'Return from the system screen consent before starting');
  }
  await tapText(['准备 WebRTC POC']);
  const query = (await driver.runner.shell(serial, ['content', 'query', '--uri', 'content://com.nexum.mobile.webrtcpoc.pairing/token'], context())).toString();
  const token = query.match(/\btoken=([A-Za-z0-9_-]{43})(?:\s|$)/)?.[1];
  assert.ok(token, 'The explicit POC pairing window must be open');
  await driver.runner.run(['-s', serial, 'forward', '--no-rebind', local, 'tcp:18766'], context(), true);
  forwardOwned = true;
  const controller = new AbortController();
  const cancelAfter = Number(process.env.NEXUM_WEBRTC_CANCEL_AFTER_MS ?? 0);
  const timer = cancelAfter > 0 ? setTimeout(() => controller.abort(), cancelAfter) : undefined;
  let result;
  try {
    result = await runWebRtcPoc({
      endpoint: `http://127.0.0.1:${port}`, token, outputDirectory,
      durationMs: Number(process.env.NEXUM_WEBRTC_DURATION_MS ?? 8000),
      audio: process.env.NEXUM_WEBRTC_AUDIO === '1', microphone: process.env.NEXUM_WEBRTC_MICROPHONE === '1',
      syntheticAudio: process.env.NEXUM_WEBRTC_SYNTHETIC_AUDIO === '1',
      decodedSinkOnly: process.env.NEXUM_WEBRTC_DECODED_SINK_ONLY === '1',
      slowConsumer: process.env.NEXUM_WEBRTC_SLOW_CONSUMER === '1',
      screen: process.env.NEXUM_WEBRTC_SCREEN === '1', localAddress: process.env.NEXUM_WEBRTC_LOCAL_ADDRESS,
      signal: controller.signal,
    });
  } finally { if (timer) clearTimeout(timer); }
  console.log(JSON.stringify(result));
  if (controller.signal.aborted) {
    assert.equal(result.closure.peerClosed, true, 'Cancelled Node WebRTC peer must actually close');
    assert.equal(result.closure.nativeClosed, true, 'Cancelled Android WebRTC peer must actually close');
    assert.equal(result.video.closed, true, 'Cancelled WebRTC video sink must actually close');
    assert.equal(result.video.closeTimedOut, false, 'Cancelled WebRTC video sink must finish within its close budget');
    assert.deepEqual(result.cleanupErrors, [], 'Cancellation cleanup must be confirmed');
  } else if (!result.completed) process.exitCode = 1;
} finally {
  if (forwardOwned) {
    const forwards = (await driver.runner.run(['forward', '--list'], context())).toString().trim().split(/\r?\n/).filter(Boolean).map(line => line.split(/\s+/));
    if (forwards.some(([target, from, to]) => target === serial && from === local && to === 'tcp:18766')) {
      await driver.runner.run(['-s', serial, 'forward', '--remove', local], context(), true);
    }
    assert.deepEqual(await forwardSnapshot(), forwardBaseline, 'All original ADB Forwards must be preserved and the owned Forward must be removed');
  }
  await adb.close();
}
