package com.nexum.mobile.companion.streaming

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.util.DisplayMetrics
import android.view.Display
import com.nexum.mobile.companion.ProtocolFailure
import org.json.JSONObject
import org.webrtc.*
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** One owner thread mutates Peer/factory state. The independent limit stops physical capture. */
internal class StreamEngine(
    private val context: Context,
    private val consent: Intent,
    private val audioNegotiated: Boolean,
    private val durationMs: Int,
    private val maxFrameRate: Int,
    private val allowed: () -> Boolean,
    private val stopOwner: (String?) -> Unit,
) {
    private var factory: PeerConnectionFactory? = null
    private var peer: PeerConnection? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
    private var audioDevice: JavaAudioDeviceModule? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var surface: SurfaceTextureHelper? = null
    private var egl: EglBase? = null
    private val captureLock = Any()
    private var captureStopped = false
    private var capturerInitialized = false
    private val audioControl = Any()
    private val stopping = AtomicBoolean(false)
    private val frames = AtomicLong()
    private val limit = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "nexum-stream-limit").apply { isDaemon = true }
    }
    private val iceGathered = CountDownLatch(1)
    private val audioStopped = Object()
    @Volatile private var physicallyClosed = false
    @Volatile private var recordingActive = false
    @Volatile private var audioEnabled = false
    @Volatile private var audioStartFailed = false
    private var audioThreadsExpected = 0L
    private var recordStarts = 0L
    private var recordStops = 0L
    @Volatile var state = "new"
        private set
    @Volatile var iceState = "new"
        private set
    val closed: Boolean get() = physicallyClosed

    fun offer(): String {
        assertAllowed()
        val adm = JavaAudioDeviceModule.builder(context)
            .setUseHardwareAcousticEchoCanceler(false)
            .setUseHardwareNoiseSuppressor(false)
            .setUseLowLatency(false)
            .setAudioRecordStateCallback(object : JavaAudioDeviceModule.AudioRecordStateCallback {
                override fun onWebRtcAudioRecordStart() {
                    synchronized(audioStopped) {
                        recordStarts += 1
                        recordingActive = true
                        audioStopped.notifyAll()
                    }
                }
                override fun onWebRtcAudioRecordStop() {
                    synchronized(audioStopped) { recordStops += 1; recordingActive = false; audioStopped.notifyAll() }
                }
            })
            .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
                override fun onWebRtcAudioRecordInitError(message: String) { audioStartFailed = true; stopOwner("MOBILE_STREAM_AUDIO_FAILED") }
                override fun onWebRtcAudioRecordStartError(code: JavaAudioDeviceModule.AudioRecordStartErrorCode, message: String) { audioStartFailed = true; stopOwner("MOBILE_STREAM_AUDIO_FAILED") }
                override fun onWebRtcAudioRecordError(message: String) { stopOwner("MOBILE_STREAM_AUDIO_FAILED") }
            }).createAudioDeviceModule()
        audioDevice = adm
        // No microphone is opened for a screen-only negotiation.
        adm.setAudioRecordEnabled(false)
        val owner = PeerConnectionFactory.builder().setAudioDeviceModule(adm)
            .setVideoEncoderFactory(SoftwareVideoEncoderFactory())
            .setVideoDecoderFactory(SoftwareVideoDecoderFactory()).createPeerConnectionFactory()
        factory = owner
        assertAllowed()
        val config = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
            tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.ENABLED
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        }
        val connection = owner.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onSignalingChange(value: PeerConnection.SignalingState) {}
            override fun onIceConnectionChange(value: PeerConnection.IceConnectionState) { iceState = value.name.lowercase() }
            override fun onConnectionChange(value: PeerConnection.PeerConnectionState) {
                state = value.name.lowercase()
                if (value in setOf(PeerConnection.PeerConnectionState.DISCONNECTED, PeerConnection.PeerConnectionState.FAILED) && !stopping.get()) {
                    stopOwner("MOBILE_STREAM_DISCONNECTED")
                }
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(value: PeerConnection.IceGatheringState) { if (value == PeerConnection.IceGatheringState.COMPLETE) iceGathered.countDown() }
            override fun onIceCandidate(candidate: IceCandidate) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
            override fun onAddStream(stream: MediaStream) {}
            override fun onRemoveStream(stream: MediaStream) {}
            override fun onDataChannel(channel: DataChannel) { channel.close(); channel.dispose() }
            override fun onRenegotiationNeeded() {}
            override fun onTrack(transceiver: RtpTransceiver) {
                // This revision captures microphone audio; it never opens device speaker playout.
                transceiver.receiver.track()?.setEnabled(false)
            }
        }) ?: throw ProtocolFailure("MOBILE_STREAM_START_FAILED", "The native WebRTC peer could not be created.", 500, "unknown")
        peer = connection
        connection.setAudioPlayout(false)
        // Explicit activation after a connected answer lets cleanup distinguish never-started audio.
        connection.setAudioRecording(false)
        val source = owner.createVideoSource(true)
        videoSource = source
        videoTrack = owner.createVideoTrack("nexum-screen", source).also { connection.addTrack(it, listOf("nexum-stream")) }
        if (audioNegotiated) {
            if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "Microphone capture permission is required.", 403)
            }
            audioSource = owner.createAudioSource(MediaConstraints())
            audioTrack = owner.createAudioTrack("nexum-microphone", audioSource).also { connection.addTrack(it, listOf("nexum-stream")) }
        }
        connection.transceivers.forEach { transceiver ->
            val codec = if (transceiver.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO) "VP8" else "PCMU"
            val codecs = owner.getRtpReceiverCapabilities(transceiver.mediaType).codecs.filter { it.name.equals(codec, true) }
            if (codecs.isEmpty()) throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "The negotiated media codec is unavailable.", 409)
            transceiver.setCodecPreferences(codecs)
        }
        assertAllowed()
        startScreen(source)
        val offer = description(connection)
        setDescription(connection, offer, false)
        await(iceGathered, 7_000, "MOBILE_STREAM_ICE_TIMEOUT")
        assertAllowed()
        return connection.localDescription?.description
            ?: throw ProtocolFailure("MOBILE_STREAM_SIGNALING_FAILED", "The native offer is unavailable.", 500, "unknown")
    }

    fun answer(sdp: String) {
        assertAllowed()
        val connection = peer ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "No stream peer is active.", 409)
        setDescription(connection, SessionDescription(SessionDescription.Type.ANSWER, sdp), true)
        assertAllowed()
        val deadline = android.os.SystemClock.elapsedRealtime() + 5000
        while (state != "connected") {
            assertAllowed()
            if (android.os.SystemClock.elapsedRealtime() >= deadline) {
                throw ProtocolFailure("MOBILE_STREAM_CONNECT_TIMEOUT", "The actual WebRTC peer did not connect.", 408, "unknown")
            }
            Thread.sleep(25)
        }
        if (audioNegotiated) setAudio(true)
    }

    fun setAudio(enabled: Boolean) {
        assertAllowed()
        if (!audioNegotiated) throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "Start a new stream with an explicitly negotiated audio track.", 409)
        if (enabled && context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "Microphone permission is no longer granted.", 403)
        }
        val connection = peer ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The stream peer is unavailable.", 409)
        synchronized(audioControl) {
            assertAllowed()
            connection.setAudioPlayout(false)
            if (enabled) {
                if (audioEnabled && recordingActive) return
                val adm = audioDevice ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The audio device is unavailable.", 409)
                audioStartFailed = false
                adm.setAudioRecordEnabled(true)
                if (!adm.requestStartRecording()) {
                    adm.setAudioRecordEnabled(false)
                    throw ProtocolFailure("MOBILE_STREAM_AUDIO_FAILED", "Microphone recording could not start.", 409)
                }
                synchronized(audioStopped) { audioThreadsExpected += 1 }
                connection.setAudioRecording(true)
            } else {
                connection.setAudioRecording(false)
                audioDevice?.requestStopRecording()
                audioDevice?.setAudioRecordEnabled(false)
            }
            audioTrack?.setEnabled(enabled)
        }
        if (enabled) {
            val deadline = android.os.SystemClock.elapsedRealtime() + 1500
            synchronized(audioStopped) {
                while (!recordingActive) {
                    assertAllowed()
                    if (audioStartFailed) throw ProtocolFailure("MOBILE_STREAM_AUDIO_FAILED", "Microphone recording could not start.", 409)
                    val remaining = deadline - android.os.SystemClock.elapsedRealtime()
                    if (remaining <= 0) throw ProtocolFailure("MOBILE_STREAM_AUDIO_START_UNCONFIRMED", "Microphone startup is not yet confirmed.", 409, "unknown")
                    audioStopped.wait(remaining)
                }
            }
        }
        if (!enabled) {
            val deadline = android.os.SystemClock.elapsedRealtime() + 1500
            synchronized(audioStopped) {
                while (!audioStopConfirmed()) {
                    val remaining = deadline - android.os.SystemClock.elapsedRealtime()
                    if (remaining <= 0) throw ProtocolFailure("MOBILE_STREAM_AUDIO_STOP_UNCONFIRMED", "Microphone shutdown is not yet confirmed.", 409, "unknown")
                    audioStopped.wait(remaining)
                }
            }
        }
        audioEnabled = enabled
    }

    private fun startScreen(source: VideoSource) {
        val base = EglBase.create()
        egl = base
        val helper = SurfaceTextureHelper.create("nexum-stream-screen", base.eglBaseContext)
            ?: throw ProtocolFailure("MOBILE_STREAM_START_FAILED", "The screen capture texture helper is unavailable.", 500, "unknown")
        surface = helper
        val screen = ScreenCapturerAndroid(consent, object : MediaProjection.Callback() {
            override fun onStop() { if (!stopping.get()) stopOwner("MOBILE_STREAM_PROJECTION_STOPPED") }
        })
        capturer = screen
        val delegate = source.capturerObserver
        val observer = object : CapturerObserver {
            override fun onCapturerStarted(success: Boolean) { delegate.onCapturerStarted(success) }
            override fun onCapturerStopped() { delegate.onCapturerStopped() }
            override fun onFrameCaptured(frame: VideoFrame) {
                if (!stopping.get() && allowed()) { frames.incrementAndGet(); delegate.onFrameCaptured(frame) }
                else if (!stopping.get()) stopOwner("MOBILE_USER_TAKEOVER_REQUIRED")
            }
        }
        screen.initialize(helper, context, observer)
        capturerInitialized = true
        val display = context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            ?: throw ProtocolFailure("MOBILE_DISPLAY_UNAVAILABLE", "The device display is unavailable.", 409)
        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        display.getRealMetrics(metrics)
        val scale = (1280.0 / maxOf(metrics.widthPixels, metrics.heightPixels)).coerceAtMost(1.0)
        val width = ((metrics.widthPixels * scale).toInt() / 2 * 2).coerceAtLeast(2)
        val height = ((metrics.heightPixels * scale).toInt() / 2 * 2).coerceAtLeast(2)
        // ScreenCapturerAndroid ignores its frame-rate argument. Adapt the actual source.
        source.adaptOutputFormat(width, height, maxFrameRate)
        synchronized(captureLock) {
            assertAllowed()
            screen.startCapture(width, height, maxFrameRate)
        }
        limit.schedule({
            stopping.set(true)
            var failure: String? = null
            try {
                // The independent deadline must stop microphone I/O too, not only enqueue work.
                try { stopMicrophone() } catch (_: Throwable) { failure = "MOBILE_STREAM_AUDIO_STOP_UNCONFIRMED" }
                synchronized(captureLock) {
                    if (!captureStopped) { capturer?.stopCapture(); captureStopped = true }
                }
            } catch (_: Throwable) { failure = failure ?: "MOBILE_STREAM_CLEANUP_PENDING" }
            finally { stopOwner(failure) }
        }, durationMs.toLong(), TimeUnit.MILLISECONDS)
    }

    fun stats(): JSONObject = JSONObject().put("peerState", state).put("iceState", iceState)
        .put("capturedFrames", frames.get()).put("audioEnabled", audioEnabled)
        .put("microphoneActive", recordingActive).put("closed", closed)

    fun stop() {
        if (physicallyClosed) return
        stopping.set(true)
        limit.shutdownNow()
        var failed = false
        fun release(block: () -> Unit) { try { block() } catch (_: Throwable) { failed = true } }
        release { stopMicrophone() }
        release {
            synchronized(captureLock) {
                if (!captureStopped && capturerInitialized) { capturer?.stopCapture(); captureStopped = true }
                capturer?.dispose()
                capturer = null
            }
        }
        if (capturer == null) {
            release { surface?.dispose(); surface = null }
            release { egl?.release(); egl = null }
        }
        release { synchronized(audioControl) { peer?.close(); peer?.dispose(); peer = null } }
        release { videoTrack?.dispose(); videoTrack = null }
        if (capturer == null) release { videoSource?.dispose(); videoSource = null }
        release { audioTrack?.dispose(); audioTrack = null }
        release { audioSource?.dispose(); audioSource = null }
        if (peer == null && videoSource == null && audioSource == null) release { factory?.dispose(); factory = null }
        if (factory == null) release { audioDevice?.release(); audioDevice = null }
        release {
            val deadline = android.os.SystemClock.elapsedRealtime() + 1500
            synchronized(audioStopped) {
                while (!audioStopConfirmed()) {
                    val remaining = deadline - android.os.SystemClock.elapsedRealtime()
                    if (remaining <= 0) throw ProtocolFailure("MOBILE_STREAM_AUDIO_STOP_UNCONFIRMED", "The microphone thread has not confirmed its shutdown.", 409, "unknown")
                    audioStopped.wait(remaining)
                }
            }
        }
        if (failed || capturer != null || peer != null || factory != null || audioDevice != null) {
            state = "cleanup_pending"
            throw ProtocolFailure("MOBILE_STREAM_CLEANUP_PENDING", "Native WebRTC resource release is not yet confirmed.", 409, "unknown")
        }
        physicallyClosed = true
        audioEnabled = false
        state = "closed"
        iceState = "closed"
    }

    private fun stopMicrophone() {
        synchronized(audioControl) {
            peer?.setAudioRecording(false)
            peer?.setAudioPlayout(false)
            audioDevice?.requestStopRecording()
            audioDevice?.setAudioRecordEnabled(false)
            audioTrack?.setEnabled(false)
        }
        audioEnabled = false
    }

    /** The ADM can return from release after its join timeout; only its callback proves thread exit. */
    private fun audioStopConfirmed(): Boolean =
        !recordingActive && recordStops >= audioThreadsExpected && recordStops >= recordStarts

    private fun assertAllowed() {
        if (stopping.get() || !allowed()) throw ProtocolFailure("MOBILE_STREAM_CANCELLED", "The stream is no longer allowed to capture.", 409, "unknown")
    }
    private fun await(latch: CountDownLatch, timeoutMs: Long, code: String) {
        val deadline = android.os.SystemClock.elapsedRealtime() + timeoutMs
        while (!latch.await(100, TimeUnit.MILLISECONDS)) {
            assertAllowed()
            if (android.os.SystemClock.elapsedRealtime() >= deadline) throw ProtocolFailure(code, "WebRTC signaling did not finish within its deadline.", 408, "unknown")
        }
        assertAllowed()
    }
    private fun description(connection: PeerConnection): SessionDescription {
        val done = CountDownLatch(1)
        var result: SessionDescription? = null
        var failure = false
        connection.createOffer(object : SdpObserver {
            override fun onCreateSuccess(value: SessionDescription) { result = value; done.countDown() }
            override fun onCreateFailure(error: String) { failure = true; done.countDown() }
            override fun onSetSuccess() {}
            override fun onSetFailure(error: String) {}
        }, MediaConstraints())
        await(done, 5_000, "MOBILE_STREAM_SIGNALING_FAILED")
        if (failure || result == null) throw ProtocolFailure("MOBILE_STREAM_SIGNALING_FAILED", "The native offer was not created.", 500, "unknown")
        return result!!
    }
    private fun setDescription(connection: PeerConnection, description: SessionDescription, remote: Boolean) {
        val done = CountDownLatch(1)
        var failed = false
        val observer = object : SdpObserver {
            override fun onSetSuccess() { done.countDown() }
            override fun onSetFailure(error: String) { failed = true; done.countDown() }
            override fun onCreateSuccess(value: SessionDescription) {}
            override fun onCreateFailure(error: String) {}
        }
        if (remote) connection.setRemoteDescription(observer, description) else connection.setLocalDescription(observer, description)
        await(done, 5_000, "MOBILE_STREAM_SIGNALING_FAILED")
        if (failed) throw ProtocolFailure("MOBILE_STREAM_SIGNALING_FAILED", "The session description was not accepted.", 500, "unknown")
    }
}
