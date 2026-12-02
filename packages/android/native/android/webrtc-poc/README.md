# Android → Node WebRTC 技术 POC

该独立测试 APK 验证 Android 原生 WebRTC 与 Node 24.22.1 的 ICE、DTLS、SRTP、VP8 和 PCMU 互通。Node 接收器位于包内 `poc/webrtc/`。设备实测结果由 Phase 计划记录。

## 运行入口

在 Android 工程目录使用 `./gradlew :webrtc-poc:assembleDebug` 构建 APK。安装到已选测试设备后打开 `com.nexum.mobile.webrtcpoc/.PocActivity`，点击“准备 WebRTC POC”。通过已授权 ADB 的 `content://com.nexum.mobile.webrtcpoc.pairing/token` 读取一次性 Token，并把设备 loopback 18766 转发到本机动态端口。Token 仅在进程内保存，配对窗口为 120 秒。

Node 通过本机转发端点调用以下有界 JSON POST 接口。每个请求包含私有 `token` 字段，响应体最大受 Node 接收器约束。信令只监听设备 loopback。

| 接口 | 输入与结果 |
| --- | --- |
| `/start` | `audio`、`microphone`、`syntheticAudio`、`decodedSinkOnly`、`screen` 和 `durationMs`，返回完整 ICE 候选的 SDP offer |
| `/answer` | `type: "answer"` 和 `sdp`，成功返回 `accepted: true` |
| `/stats` | 返回候选计数、连接状态、视频帧、原生 RTP 摘要和解码音频统计 |
| `/stop` | 请求并核对真实资源关闭，返回 `closed: true` |

首次设备测试使用 `screen: false`。Android 产生 640×360、15 fps 的自有 YUV 色块和移动白色标记，通过 VP8 视频轨发送。Node 去包后写入有界 IVF，验收时需要实际解码并核对画面变化。

`audio: true` 为 Android 创建接收音轨。Node 发出标准 PCMU 8 kHz、440 Hz 测试音频，Android 的 `AudioTrackSink` 回读已解码 PCM，统计 samples、peak、rms、frequencyHz 和 sampleRate。`microphone: true` 额外启用 Android 麦克风发送轨，并要求先在 POC Activity 点击“允许麦克风测试”完成系统授权。麦克风输入统计独立返回，设备静音按实际结果记录。

`syntheticAudio: true` 与 `microphone: true` 互斥，并要求 `audio: true`。它调用固定 AAR 的 `setAudioRecordEnabled(false)`，使用该分支的 `AudioBufferCallback` 生成 440 Hz、PCM 16 bit 测试音，然后经 WebRTC AudioTrack 编码为标准 PCMU RTP 发送到 Node。此路径不打开或读取麦克风，不要求麦克风权限。软件源按采样帧数和单调时钟节流；统计以 `syntheticSourceAudio` 返回，设备麦克风统计继续独立保留。这是软件测试音轨验收，不能作为设备麦克风通过证据。

播放使用当前 Peer 的 `USAGE_MEDIA` / `CONTENT_TYPE_MUSIC`，不修改全局 AudioManager 路由。`audioDiagnostics` 只返回有界错误类别、播放和采集开始/停止计数、接收轨绑定状态及数值型系统音频配置。`playbackAudio` 统计真正交给平台 AudioTrack 的 PCM，`remoteAudio` 统计远端轨解码 PCM。没有保存原生错误原文、SDP、Token 或设备标识。RTP 包数不能替代非静音 PCM 和频率验收。

`decodedSinkOnly: true` 要求 `audio: true`，并把输出明确标为 `audioOutput: "decoded-sink"`。此模式在添加接收轨前调用公开的 `PeerConnection.setAudioPlayout(false)`；固定原生实现随后用 `NullAudioPoller` 每 10 ms 从标准音频接收链路拉取 PCM，`AudioTrackSink` 继续回读解码结果，同时不创建平台扬声器 AudioTrack。该测试证明 RTP 接收和解码能力，不证明平台扬声器播放。默认 `decodedSinkOnly: false` 继续使用 `audioOutput: "speaker"`，两种结果分别记录；模式不会在播放失败后自动降级。

接收和平台播放 PCM 的计量窗口从首次 Peer `connected` 开始，排除 ICE / DTLS 协商前的初始零缓冲。只在首次连接时重置一次，断连重连不会重置失败证据。结果明确返回 `audioMeasurementWindow: "first-connected"` 和 `audioMeasurementStarted`；Node 继续独立检查采样时长、非静音、440 Hz 频率及连接不中断。

`screen: true` 使用 `ScreenCapturerAndroid`。测试前在 POC Activity 点击“授权 WebRTC 屏幕共享”并完成 Android 系统确认。前台 Service 保存本次待用的投屏授权，创建原生捕获器时消耗该授权。停止会关闭 Peer、捕获器、前台 Service、音视频 Source 与 Factory。每次屏幕测试都重新取得系统授权。

## 资源与测量边界

单次测试时长为 1–30 秒。设备硬停止包含最多 10 秒协商预算，HTTP 请求受 30 秒套接字上限约束。资源释放失败时保留 `cleanup_pending` 与对象身份供再次停止，`closed` 只在实际释放成功后返回。Node 接收器为帧、输出流和文件设置预算，拥塞丢弃有显式计数。

媒体使用真实 ICE 数据面。默认配置只有局域网 host 候选，设备与 Node 的动态网络需要实际可达。ADB Forward 负责鉴权信令。跨 NAT、TURN、跨平台制品和长时间稳定性继续按后续产品验收记录。

## 依赖来源

Android 固定 `io.github.webrtc-sdk:android:150.7871.09`。2026-12-02 实际读取 Maven Central POM，其声明 BSD-3-Clause。实际 AAR 包含四个 ABI 的 JNI 库与 classes.jar，制品中未提供内嵌许可证文件。本 APK assets 附带发布项目固定修订的 `Licenses/WEBRTC.md`，覆盖 WebRTC 和原生第三方声明。

| 对象 | 固定证据 |
| --- | --- |
| Maven AAR SHA-256 | `a8698a45acc3e796b0a37b1abc89f662527c52093f473320428e55c0ca67c905` |
| 发布项目 | `webrtc-sdk/android@ceabf1aaee9a83bb571fb4e27dc591cc30123832` |
| WebRTC 源码 | `webrtc-sdk/webrtc@bcc1cac333ec91dde4fbc7ae5bc92008ed76c85e` |
| 构建源码 | `webrtc-sdk/webrtc-build@3029d2c10199bdef1bd53d3942766bf6a26bc4f8` |
| 包装源码 | `webrtc-sdk/libwebrtc@030d6cb35cd9a90ed4309cd5da339922adcb6c4c` |
| APK 内声明 SHA-256 | `d1f9382c6878ac024155fd6d44a5977329108bb8b0a01cea40e4a2f1d7de252e` |

版本、构建和源码关系来自该项目对应发布记录。Maven AAR 与 GitHub 发布的原始 AAR 有不同的 SHA-256，发布项目的下载脚本记录了 class 版本处理步骤，验收与依赖校验采用实际 Maven 制品哈希。[固定发布记录](https://github.com/webrtc-sdk/android/releases/tag/v150.7871.09) · [Maven POM](https://repo1.maven.org/maven2/io/github/webrtc-sdk/android/150.7871.09/android-150.7871.09.pom) · [声明来源](https://github.com/webrtc-sdk/android/blob/ceabf1aaee9a83bb571fb4e27dc591cc30123832/Licenses/WEBRTC.md)

Node 固定 `werift` 0.29.2，MIT，发布源码为 `7556adc12bd859cdeed38cad63e53e06a6642b00`。实际传递依赖及其声明由独立 POC 的 lockfile、README 和 `licenses/` 保存。Node 侧的真实 loopback 协议测试与 Android 设备验收分别记录。

## 音频实现依据

Google WebRTC 主源的 Android 播放循环先从 native 拉取 10 ms PCM，再调用平台 `AudioTrack.write(..., WRITE_BLOCKING)`；解码回调因此依赖播放循环持续运行。固定的第三方分支保留此结构，并额外提供 `PlaybackSamplesReadyCallback`、`AudioBufferCallback` 和 recordingless 采集开关。软件源回调及开关属于该分支扩展，不能描述为 Google 上游现有公开 API。[Google Android 播放源码](https://webrtc.googlesource.com/src/+/refs/heads/main/sdk/android/src/java/org/webrtc/audio/WebRtcAudioTrack.java) · [Google 解码与音频 Sink](https://webrtc.googlesource.com/src/+/refs/heads/main/audio/channel_receive.cc) · [固定分支采集源码](https://github.com/webrtc-sdk/webrtc/blob/bcc1cac333ec91dde4fbc7ae5bc92008ed76c85e/sdk/android/src/java/org/webrtc/audio/WebRtcAudioRecord.java) · [固定分支 JavaAudioDeviceModule](https://github.com/webrtc-sdk/webrtc/blob/bcc1cac333ec91dde4fbc7ae5bc92008ed76c85e/sdk/android/api/org/webrtc/audio/JavaAudioDeviceModule.java)

禁用平台播放后的软件拉取机制来自固定原生 `AudioState::UpdateNullAudioPollerState()`，公开 Java PeerConnection 方法沿 JNI 委托到该状态。无需反射、调用私有 JNI 或修改 AAR。[固定分支 AudioState](https://github.com/webrtc-sdk/webrtc/blob/bcc1cac333ec91dde4fbc7ae5bc92008ed76c85e/audio/audio_state.cc#L180) · [固定分支 PeerConnection](https://github.com/webrtc-sdk/webrtc/blob/bcc1cac333ec91dde4fbc7ae5bc92008ed76c85e/pc/peer_connection.cc#L1580)
