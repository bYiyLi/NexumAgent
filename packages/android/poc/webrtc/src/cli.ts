import { runWebRtcPoc } from "./index.js";

const [endpoint, outputDirectory] = process.argv.slice(2);
const token = process.env.NEXUM_WEBRTC_TOKEN;
if (!endpoint || !outputDirectory || !token) {
  throw new Error("Usage: NEXUM_WEBRTC_TOKEN=<private token> node dist/cli.js <owned-loopback-endpoint> <absolute-output-directory>");
}
const controller = new AbortController();
const abort = () => controller.abort();
process.once("SIGINT", abort);
process.once("SIGTERM", abort);
try {
  const result = await runWebRtcPoc({
    endpoint, token, outputDirectory, durationMs: Number(process.env.NEXUM_WEBRTC_DURATION_MS ?? 8000),
    audio: process.env.NEXUM_WEBRTC_AUDIO === "1", screen: process.env.NEXUM_WEBRTC_SCREEN === "1",
    microphone: process.env.NEXUM_WEBRTC_MICROPHONE === "1",
    syntheticAudio: process.env.NEXUM_WEBRTC_SYNTHETIC_AUDIO === "1",
    decodedSinkOnly: process.env.NEXUM_WEBRTC_DECODED_SINK_ONLY === "1",
    slowConsumer: process.env.NEXUM_WEBRTC_SLOW_CONSUMER === "1",
    localAddress: process.env.NEXUM_WEBRTC_LOCAL_ADDRESS, signal: controller.signal,
  });
  console.log(JSON.stringify(result));
  if (!result.completed) process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", abort);
  process.removeListener("SIGTERM", abort);
}
