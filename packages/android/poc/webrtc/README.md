# Android WebRTC 技术 POC

此独立工程验证 Nexum 自有 Android 发送端与 Node.js 24.22.1 的实际 WebRTC 收发。它使用已固定版本的第三方 WebRTC 协议实现，保持主 Android 包的依赖独立。

控制面通过本任务拥有的 ADB Forward 访问设备 loopback HTTP 服务。媒体数据面使用 ICE host candidate，经 DTLS / SRTP 传输。Node 默认关闭公共 STUN，设备与 Node 的候选地址需要实际可达。设备地址、serial 和转发端口均由运行时发现或明确配置。

## 使用

运行 `pnpm install --ignore-workspace --frozen-lockfile` 和 `pnpm check`。使用 Android 设备上 `webrtc-poc` Activity 的配对按钮，然后由获授权的 ADB 通道读取一次性 Token。调用方把 Token 保留在私有内存或 `NEXUM_WEBRTC_TOKEN` 环境变量中，传给本模块时避免输出其值。

CLI 接受两个位置参数，依次为本次 ADB Forward 的 loopback URL 和新的绝对输出目录。执行 `node dist/cli.js <loopback-url> <absolute-output-directory>`。

| 配置 | 默认值 | 用途 |
| --- | --- | --- |
| `NEXUM_WEBRTC_DURATION_MS` | `8000` | 已连接后的接收时长，允许 1000–30000 毫秒 |
| `NEXUM_WEBRTC_AUDIO` | 关闭 | 发送标准 PCMU 440 Hz 测试音轨并读取设备解码统计 |
| `NEXUM_WEBRTC_MICROPHONE` | 关闭 | 请求 Android 麦克风轨，需要手机已授予相应权限 |
| `NEXUM_WEBRTC_SYNTHETIC_AUDIO` | 关闭 | Android 标准 AudioTrack 发送 440 Hz 合成音源，要求 audio 开启并与麦克风互斥 |
| `NEXUM_WEBRTC_DECODED_SINK_ONLY` | 关闭 | 禁用 Android 扬声器播放并通过 AudioTrackSink 统计标准音轨解码，要求 audio 开启 |
| `NEXUM_WEBRTC_SCREEN` | 关闭 | 使用已在手机上授权的屏幕采集源 |
| `NEXUM_WEBRTC_SLOW_CONSUMER` | 关闭 | 对固定 640×360 合成视频施加 5 秒慢写，记录有界背压和关键帧恢复；与屏幕模式互斥 |
| `NEXUM_WEBRTC_LOCAL_ADDRESS` | 系统发现 | 指定 Node 本机实际 IPv4 网卡地址 |

JavaScript 入口为 `runWebRtcPoc({endpoint, token, outputDirectory, durationMs, audio, microphone, syntheticAudio, decodedSinkOnly, screen, slowConsumer, localAddress, signal})`。它接收设备 offer、发送 answer、等待实际连接、接收 RTP，并在结束或取消后关闭本地 Peer 和同一原生会话。输出目录使用新的文件名创建，已有结果文件会阻止覆盖。

## 结果和边界

- `received-video.ivf` 保存 VP8 RTP 去包后的帧。缓冲分别限制单帧 1 MiB、待写 2 MiB、总输出 32 MiB。丢包或慢写触及预算时丢弃相关帧并请求关键帧，计数进入 `result.json`。
- 独立 `slowConsumer` POC 使用 `synthetic-640x360-slow-5s` 预设：单帧最多 4096 字节、待写最多 8192 字节、总输出 32 MiB；从首次写入开始的 5 秒，每次异步写入延迟 1000 毫秒，随后恢复正常速度。它仅适用于固定合成画面，未进入主 Android Client API。`backpressure` 记录预设、预算、慢写次数、正常速度写入次数、清理释放状态、流队列峰值、各类丢帧及 PLI 请求/发送/失败计数；单帧组包空间另受单帧预算限制，流队列峰值不是进程总内存。
- 慢消费者完成判定要求实际触及队列预算的 `bufferBudgetDrops > 0`、至少发送一次 PLI、缓冲峰值未超过预算、慢写窗口自然结束后出现正常写入，以及视频流实际完成关闭，同时满足原有音频、连接和双方资源关闭门。结束或取消会立即解除人工写入延迟，再按原有关闭时限排空流；清理时提前解除延迟不能算正常速度恢复。真实设备验收还需解码输出，确认恢复后的画面。
- 音频通过标准 PCMU AudioTrack 发送，PT 为 0、时钟为 8000 Hz。启用音频时，完成判定要求已发送音包、Android 解码样本数与峰值/RMS 大于零，频率在 420–460 Hz 内。请求麦克风时另要求 Node 实际收到非静音 PCM，静音结果通过 `evidenceFailures` 保留为缺失证据。
- 合成音源由 Android 的软件采样入口送入标准 AudioTrack 和 RTP，完成判定要求 Node 收到非静音采样且频率在 420–460 Hz 内。`requestedAudio.syntheticAudio` 单独记录此模式，麦克风验证保留自己的条件。
- 启用音频时，输出路径必须与请求一致：默认 `speaker`，显式解码采样模式为 `decoded-sink`。完成判定同时核对原生 `audioOutput`、`audioDiagnostics.receiverAttached` 和 `playoutEnabled`，结果单独保留请求与实际路径。解码采样模式仅验证标准音轨解码；扬声器可听结果需要独立的实际声学证据。
- 每个请求的音频方向都要求至少覆盖采集时长的 50%，按 `samples / (sampleRate * channels)` 计算。短暂的初始回调会保留为独立的 `duration_incomplete` 失败项，原有非静音和频率条件继续生效。
- `result.json` 记录连接状态、候选类型计数、视频帧、音频统计和本地/原生关闭回执。原始 SDP、ICE 密码、Token 和设备地址不进入结果。
- 成功的 RTP 收发仍需要实际视频解码来确认画面。Node 本机的协议测试使用受控 VP8 头样本，仅验证 RTP 传输和封装。真实 Android 场景由父项目设备验收执行。
- 取消会停止测试音源并关闭同一个 Peer，清理请求独立于已取消的观察信号。原生关闭未确认时，结果保留 `nativeClosed=false`；设备入口同时断言视频流已关闭且未触发关闭超时。
- 视频目标流默认最多等待 1 秒完成排空，超时后销毁流并保留 `closeTimedOut=true`、`closed=false` 和关闭错误。完成判定同时核对采集结束时双方仍处于 connected，采集中断会进入证据失败项。

## 依赖与许可证

固定 `werift` 0.29.2，npm 声明 Node >=22。其对应源码 commit 为 `7556adc12bd859cdeed38cad63e53e06a6642b00`。该 npm 制品没有附带顶层 MIT 文件，本工程保留从固定 commit 读取的 MIT 许可。包内已有的 libwebrtc BSD/PATENTS Notice 也保存在 `licenses/`。

实际 lockfile 解析到 `mediabunny` 1.66.5，采用 MPL-2.0，其实际制品许可证已保留。其余运行依赖的包元数据及随包许可为 MIT 或 BSD-3-Clause。完整依赖版本与 integrity 由 `pnpm-lock.yaml` 固定。

本 POC 使用 npm 制品与普通 Node 网络能力。未引入 Python Runtime、Python Sidecar 或原生 Node Addon。正式发行仍需按最终产物重新核对依赖及 NOTICE。
