import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { createWriteStream } from "node:fs";
import {
  AndroidAdbDriver,
  deviceSerial,
} from "../../dist/drivers/android-adb/index.js";
import { AndroidCompanionDriver } from "../../dist/drivers/android-companion/index.js";
const adbPath = process.env.NEXUM_ANDROID_ADB;
assert.ok(adbPath);
assert.ok(
  process.env.NEXUM_ANDROID_RECORDING_PATH,
  "Set explicit local path for the consented test recording",
);
const driver = new AndroidAdbDriver({ adbPath });
const ready = (await driver.discover()).filter((d) => d.status === "online");
assert.equal(ready.length, 1);
const serial = deviceSerial(ready[0].id);
const adb = await driver.connect({ deviceId: ready[0].id });
const context = () => ({
  deadline: Date.now() + 30000,
  operationId: "phase56-media-acceptance",
});
const flatten = (tree) => tree.flatMap((n) => [n, ...flatten(n.children)]);
const launch = (id) =>
  driver.runner.shell(serial, ["am", "start", "-W", "-n", id], context(), true);
async function tapText(texts) {
  const view = await adb.observe(context());
  const target = flatten(view.tree).find((n) => texts.includes(n.text));
  assert.ok(target, `Expected own test control ${texts.join("/")}`);
  return await adb.tapNode(
    { nodeId: target.id, observationId: view.observationId },
    context(),
  );
}
let session;
try {
  await launch("com.nexum.mobile.companion/.MainActivity");
  await tapText(["允许配对"]);
  session = await new AndroidCompanionDriver({ adbPath }).connect(
    { deviceId: ready[0].id },
    context(),
  );
  const prepared = await session.prepareRecording(
    {
      durationMs: 10000,
      audio: process.env.NEXUM_ANDROID_RECORD_AUDIO === "1",
    },
    context(),
  );
  assert.equal(prepared.state, "awaiting_consent");
  const recordingId = prepared.recordingId;
  await tapText(["开始已准备的屏幕录制"]);
  if (process.env.NEXUM_ANDROID_RECORD_AUDIO === "1")
    await tapText(["使用应用时允许", "仅在使用该应用时允许", "仅限这一次"]);
  await tapText(["立即开始", "Start now", "开始录制"]);
  let initial;
  for (let attempt = 0; attempt < 40; attempt++) {
    initial = await session.recordingStatus({ recordingId }, context());
    if (initial.state === "recording" || initial.state === "failed") break;
    await pause(100);
  }
  assert.equal(initial.state, "recording", JSON.stringify(initial));
  await launch("com.nexum.mobile.testapp/.TestActivity");
  let state;
  const end = Date.now() + 25000;
  while (Date.now() < end) {
    state = await session.recordingStatus({ recordingId }, context());
    if (["completed", "failed", "cleanup_pending"].includes(state.state)) break;
    await session.act(
      {
        type: "swipe",
        startX: 540,
        startY: 1750,
        endX: 540,
        endY: 900,
        durationMs: 250,
        coordinateUnit: "px",
      },
      context(),
    );
    await pause(300);
  }
  assert.equal(state.state, "completed", JSON.stringify(state));
  assert.ok(state.metadata.width > 0 && state.metadata.height > 0);
  const downloaded = await session.downloadRecording(
    {
      recordingId,
      sink: createWriteStream(process.env.NEXUM_ANDROID_RECORDING_PATH, {
        flags: "wx",
      }),
    },
    context(),
  );
  assert.ok(downloaded.bytes > 1000);
  assert.equal(
    (await session.discardRecording({ recordingId }, context())).discarded,
    true,
  );
  console.log(
    JSON.stringify({ passed: true, metadata: state.metadata, downloaded }),
  );
} finally {
  await session?.close();
  await adb.close();
}
