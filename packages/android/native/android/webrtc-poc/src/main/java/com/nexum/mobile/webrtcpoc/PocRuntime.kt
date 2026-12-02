package com.nexum.mobile.webrtcpoc

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.projection.MediaProjection
import android.os.SystemClock
import android.util.Base64
import android.util.DisplayMetrics
import android.view.Display
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.*
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.sqrt

internal object PocRuntime {
    private lateinit var context: Context
    private val commands = Executors.newSingleThreadExecutor { task -> Thread(task, "nexum-webrtc-owner").apply { isDaemon = true } }
    private val consentDeadlines = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "nexum-webrtc-consent-expiry").apply { isDaemon = true }
    }
    private var token: String? = null
    private var unclaimed: String? = null
    private var expiresAt = 0L
    @Volatile private var current: PocEngine? = null
    private var projectionData: Intent? = null
    private var screenService: ScreenConsentService? = null

    fun initialize(application: Context) {
        context = application.applicationContext
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions())
        PocServer().start()
    }

    @Synchronized fun allowPairing() {
        if (current?.closed == false) throw PocFailure("POC_BUSY", "Stop the current peer before allowing another test")
        val bytes = ByteArray(32).apply { SecureRandom().nextBytes(this) }
        val generated = Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)
        token = null
        unclaimed = generated
        expiresAt = SystemClock.elapsedRealtime() + 120_000
    }

    @Synchronized fun claimToken(): String {
        val value = unclaimed?.takeIf { SystemClock.elapsedRealtime() < expiresAt }
            ?: throw SecurityException("The POC pairing window is closed")
        unclaimed = null
        token = value
        return value
    }

    @Synchronized fun authenticate(value: String) {
        if (SystemClock.elapsedRealtime() >= expiresAt || value.length != 43 ||
            !MessageDigest.isEqual(value.toByteArray(), token?.toByteArray() ?: byteArrayOf())) {
            throw PocFailure("POC_PAIRING_REQUIRED", "The POC Token is unavailable or expired")
        }
    }

    @Synchronized fun storeScreenConsent(data: Intent, service: ScreenConsentService) {
        if (current?.closed == false) { service.closeConsent(); return }
        screenService?.takeIf { it !== service }?.closeConsent()
        screenService = service
        projectionData = data
        consentDeadlines.schedule({
            synchronized(this) {
                if (screenService === service && projectionData != null) closeScreenService()
            }
        }, 120, TimeUnit.SECONDS)
    }

    @Synchronized fun screenServiceDestroyed(service: ScreenConsentService) {
        if (screenService !== service) return
        screenService = null
        projectionData = null
        current?.takeIf { !it.closed }?.let { engine -> commands.execute { engine.stop() } }
    }

    fun start(input: JSONObject): JSONObject = command {
        authenticate(input.getString("token"))
        if (current?.closed == false) throw PocFailure("POC_BUSY", "A WebRTC POC peer is already active")
        val duration = input.optInt("durationMs", 20_000)
        if (duration !in 1000..30_000) throw PocFailure("POC_INVALID_REQUEST", "POC duration must be 1000–30000 milliseconds")
        val microphone = input.optBoolean("microphone", false)
        val audio = input.optBoolean("audio", false)
        val syntheticAudio = input.optBoolean("syntheticAudio", false)
        val decodedSinkOnly = input.optBoolean("decodedSinkOnly", false)
        if (decodedSinkOnly && !audio) {
            throw PocFailure("POC_INVALID_REQUEST", "Decoded-sink output requires audio=true")
        }
        if (syntheticAudio && (!audio || microphone)) {
            throw PocFailure("POC_INVALID_REQUEST", "Synthetic audio requires audio=true and microphone=false")
        }
        if (microphone && (!audio || context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)) {
            throw PocFailure("POC_PERMISSION_REQUIRED", "Explicit microphone permission and audio=true are required")
        }
        val screen = input.optBoolean("screen", false)
        val consent = synchronized(this) {
            if (screen) projectionData?.also { projectionData = null }
                ?: throw PocFailure("POC_PERMISSION_REQUIRED", "Authorize WebRTC screen sharing in the POC Activity first")
            else null
        }
        lateinit var engine: PocEngine
        engine = PocEngine(context, audio, microphone, syntheticAudio, decodedSinkOnly, consent, duration) {
            commands.execute {
                if (current === engine) {
                    engine.stop()
                    closeScreenService()
                }
            }
        }
        current = engine
        try { engine.offer() }
        catch (error: Throwable) {
            runCatching { engine.stop() }
            closeScreenService()
            if (error is PocFailure) throw error
            throw PocFailure("POC_START_FAILED", "WebRTC POC start failed (${error.javaClass.simpleName})")
        }
    }

    fun answer(input: JSONObject): JSONObject = command {
        authenticate(input.getString("token"))
        val type = input.getString("type")
        val sdp = input.getString("sdp")
        if (type != "answer" || sdp.length !in 1..196_608) throw PocFailure("POC_INVALID_REQUEST", "A bounded SDP answer is required")
        val engine = current?.takeIf { !it.closed } ?: throw PocFailure("POC_NOT_READY", "The WebRTC peer is closed")
        engine.answer(sdp)
        JSONObject().put("accepted", true)
    }

    fun stats(token: String): JSONObject = command {
        authenticate(token)
        current?.stats() ?: JSONObject().put("closed", true).put("state", "idle")
    }

    fun stop(token: String? = null): JSONObject = command {
        if (token != null) authenticate(token)
        current?.stop()
        closeScreenService()
        (current?.stats() ?: JSONObject()).put("closed", true)
    }

    @Synchronized private fun closeScreenService() {
        projectionData = null
        val service = screenService
        screenService = null
        service?.closeConsent()
    }

    private fun <T> command(block: () -> T): T {
        val pending = commands.submit<T> { block() }
        try { return pending.get(20, TimeUnit.SECONDS) }
        catch (error: java.util.concurrent.ExecutionException) { throw (error.cause ?: error) }
        catch (_: java.util.concurrent.TimeoutException) { throw PocFailure("POC_OPERATION_PENDING", "The WebRTC owner operation has not completed") }
    }
}

private class PcmStatistics {
    private var samples = 0L
    private var frames = 0L
    private var peak = 0
    private var sumSquares = 0.0
    private var crossings = 0L
    private var previous = 0
    private var rate = 0
    private var channels = 0

    @Synchronized fun reset() {
        samples = 0
        frames = 0
        peak = 0
        sumSquares = 0.0
        crossings = 0
        previous = 0
        rate = 0
        channels = 0
    }

    @Synchronized fun add(data: ByteBuffer, bits: Int, sampleRate: Int, channelCount: Int, frameCount: Int) {
        if (bits != 16 || channelCount !in 1..2 || sampleRate !in 8000..192000 || frameCount < 1) return
        val source = data.duplicate().order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        val count = minOf(source.remaining(), frameCount * channelCount)
        for (index in 0 until count) {
            val value = source.get().toInt()
            peak = maxOf(peak, abs(value))
            sumSquares += value.toDouble() * value
            if (index % channelCount == 0) {
                if ((value >= 0) != (previous >= 0)) crossings++
                previous = value
            }
        }
        samples += count
        frames += count / channelCount
        rate = sampleRate
        channels = channelCount
    }

    @Synchronized fun json() = JSONObject().put("samples", samples).put("sampleRate", rate).put("channels", channels)
        .put("peak", peak / 32768.0).put("rms", if (samples == 0L) 0.0 else sqrt(sumSquares / samples) / 32768.0)
        .put("frequencyHz", if (frames == 0L) 0.0 else crossings * rate.toDouble() / (2 * frames))
}

/** A single owner thread controls peer lifetime. Frame callbacks have a separate short lock. */
private class PocEngine(
    private val context: Context,
    private val includeAudio: Boolean,
    private val microphone: Boolean,
    private val syntheticAudio: Boolean,
    private val decodedSinkOnly: Boolean,
    private val screenConsent: Intent?,
    private val durationMs: Int,
    private val stopOwner: () -> Unit,
) {
    private var factory: PeerConnectionFactory? = null
    private var peer: PeerConnection? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioSource: AudioSource? = null
    private var localAudioTrack: AudioTrack? = null
    private var remoteAudioTrack: AudioTrack? = null
    private var audioDevice: JavaAudioDeviceModule? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var surface: SurfaceTextureHelper? = null
    private var egl: EglBase? = null
    private val media = Executors.newSingleThreadScheduledExecutor { task -> Thread(task, "nexum-webrtc-test-frame").apply { isDaemon = true } }
    private val hardDeadline = Executors.newSingleThreadScheduledExecutor { task -> Thread(task, "nexum-webrtc-test-deadline").apply { isDaemon = true } }
    private val frameLock = Any()
    private val audioTrackLock = Any()
    private val stopping = AtomicBoolean(false)
    private val audioMeasurementStarted = AtomicBoolean(false)
    @Volatile private var physicallyClosed = false
    private val iceGathered = CountDownLatch(1)
    private val remotePcm = PcmStatistics()
    private val microphonePcm = PcmStatistics()
    private val syntheticPcm = PcmStatistics()
    private val playbackPcm = PcmStatistics()
    private val audioDiagnostics = PocAudioDiagnostics(context, decodedSinkOnly)
    @Volatile private var state = "new"
    @Volatile private var iceState = "new"
    @Volatile private var framesSent = 0L
    @Volatile private var candidateCount = 0
    private val audioSink = AudioTrackSink { data, bits, rate, channels, frames, _ -> remotePcm.add(data, bits, rate, channels, frames) }
    val closed: Boolean get() = physicallyClosed

    fun offer(): JSONObject {
        hardDeadline.schedule({ stopOwner() }, (durationMs + 10_000).toLong(), TimeUnit.MILLISECONDS)
        val audioBuilder = JavaAudioDeviceModule.builder(context)
            .setUseHardwareAcousticEchoCanceler(false).setUseHardwareNoiseSuppressor(false)
            .setUseLowLatency(false)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setAudioTrackErrorCallback(audioDiagnostics.trackErrors).setAudioRecordErrorCallback(audioDiagnostics.recordErrors)
            .setAudioTrackStateCallback(audioDiagnostics.trackStates).setAudioRecordStateCallback(audioDiagnostics.recordStates)
            .setPlaybackSamplesReadyCallback { samples ->
                if (samples.audioFormat == AudioFormat.ENCODING_PCM_16BIT && samples.channelCount in 1..2) {
                    playbackPcm.add(ByteBuffer.wrap(samples.data), 16, samples.sampleRate, samples.channelCount,
                        samples.data.size / (2 * samples.channelCount))
                }
            }
            .setSamplesReadyCallback { samples ->
                if (samples.audioFormat == AudioFormat.ENCODING_PCM_16BIT && samples.channelCount in 1..2) {
                    val evidence = if (syntheticAudio) syntheticPcm else microphonePcm
                    evidence.add(ByteBuffer.wrap(samples.data), 16, samples.sampleRate, samples.channelCount,
                        samples.data.size / (2 * samples.channelCount))
                }
            }
        if (syntheticAudio) audioBuilder.setAudioBufferCallback(PocSyntheticAudio(stopping))
        val adm = audioBuilder.createAudioDeviceModule()
        // This fork's explicit recordingless path never opens or reads the microphone.
        if (syntheticAudio) adm.setAudioRecordEnabled(false)
        audioDevice = adm
        val owner = PeerConnectionFactory.builder().setAudioDeviceModule(adm)
            .setVideoEncoderFactory(SoftwareVideoEncoderFactory()).setVideoDecoderFactory(SoftwareVideoDecoderFactory())
            .createPeerConnectionFactory()
        factory = owner
        val configuration = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
            tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.ENABLED
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        }
        val connection = owner.createPeerConnection(configuration, object : PeerConnection.Observer {
            override fun onSignalingChange(value: PeerConnection.SignalingState) {}
            override fun onIceConnectionChange(value: PeerConnection.IceConnectionState) { iceState = value.name.lowercase() }
            override fun onConnectionChange(value: PeerConnection.PeerConnectionState) {
                if (value == PeerConnection.PeerConnectionState.CONNECTED && audioMeasurementStarted.compareAndSet(false, true)) {
                    // NullAudioPoller can emit silence before ICE/DTLS completes. Measure the
                    // connected capture interval once; a reconnection never resets evidence.
                    remotePcm.reset()
                    playbackPcm.reset()
                }
                state = value.name.lowercase()
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(value: PeerConnection.IceGatheringState) { if (value == PeerConnection.IceGatheringState.COMPLETE) iceGathered.countDown() }
            override fun onIceCandidate(candidate: IceCandidate) { candidateCount++ }
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
            override fun onAddStream(stream: MediaStream) {}
            override fun onRemoveStream(stream: MediaStream) {}
            override fun onDataChannel(channel: DataChannel) { channel.close(); channel.dispose() }
            override fun onRenegotiationNeeded() {}
            override fun onTrack(transceiver: RtpTransceiver) {
                val track = transceiver.receiver.track()
                synchronized(audioTrackLock) {
                    if (!stopping.get() && track is AudioTrack && remoteAudioTrack == null) {
                        remoteAudioTrack = track
                        track.setEnabled(true)
                        track.addSink(audioSink)
                        audioDiagnostics.attached()
                    }
                }
            }
        }) ?: throw PocFailure("POC_PEER_FAILED", "The native WebRTC peer could not be created")
        peer = connection
        // Set before adding receiving streams. The pinned native AudioState uses its 10ms
        // NullAudioPoller when playout is disabled, preserving standard decoding and track
        // sinks without creating the platform AudioTrack or entering its blocking write.
        connection.setAudioPlayout(!decodedSinkOnly)
        val source = owner.createVideoSource(screenConsent != null)
        videoSource = source
        val track = owner.createVideoTrack("nexum-poc-video", source)
        videoTrack = track
        connection.addTrack(track, listOf("nexum-poc"))
        if (includeAudio) {
            if (microphone || syntheticAudio) {
                val constraints = MediaConstraints().apply {
                    if (syntheticAudio) for (key in listOf("googEchoCancellation", "googAutoGainControl", "googNoiseSuppression", "googHighpassFilter")) {
                        optional.add(MediaConstraints.KeyValuePair(key, "false"))
                    }
                }
                audioSource = owner.createAudioSource(constraints)
                localAudioTrack = owner.createAudioTrack(if (syntheticAudio) "nexum-poc-synthetic-audio" else "nexum-poc-microphone", audioSource)
                connection.addTrack(localAudioTrack, listOf("nexum-poc"))
            } else connection.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY))
        }
        connection.transceivers.forEach { transceiver ->
            val desired = if (transceiver.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO) "VP8" else "PCMU"
            val codecs = owner.getRtpReceiverCapabilities(transceiver.mediaType).codecs.filter { it.name.equals(desired, true) }
            if (codecs.isEmpty()) throw PocFailure("POC_CODEC_UNAVAILABLE", "The native POC codec is unavailable")
            transceiver.setCodecPreferences(codecs)
        }
        if (screenConsent != null) startScreen(source) else startSynthetic(source)
        val offer = createDescription(connection)
        setDescription(connection, offer, false)
        if (!iceGathered.await(7, TimeUnit.SECONDS)) throw PocFailure("POC_ICE_GATHERING_TIMEOUT", "Native ICE gathering did not finish within its budget")
        val complete = connection.localDescription ?: throw PocFailure("POC_SDP_FAILED", "No local SDP was produced")
        return JSONObject().put("type", "offer").put("sdp", complete.description)
            .put("source", if (screenConsent == null) "synthetic" else "media-projection")
            .put("audio", includeAudio).put("microphone", microphone).put("syntheticAudio", syntheticAudio)
            .put("audioOutput", if (decodedSinkOnly) "decoded-sink" else "speaker")
    }

    fun answer(sdp: String) {
        val connection = peer ?: throw PocFailure("POC_NOT_READY", "No peer is active")
        setDescription(connection, SessionDescription(SessionDescription.Type.ANSWER, sdp), true)
    }

    private fun startScreen(source: VideoSource) {
        val base = EglBase.create()
        egl = base
        val helper = SurfaceTextureHelper.create("nexum-webrtc-screen", base.eglBaseContext)
        surface = helper
        val screen = ScreenCapturerAndroid(screenConsent, object : MediaProjection.Callback() {
            override fun onStop() { stopOwner() }
        })
        capturer = screen
        screen.initialize(helper, context, source.capturerObserver)
        val display = context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            ?: throw PocFailure("POC_DISPLAY_UNAVAILABLE", "The physical display is unavailable")
        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        display.getRealMetrics(metrics)
        val scale = (1280.0 / maxOf(metrics.widthPixels, metrics.heightPixels)).coerceAtMost(1.0)
        screen.startCapture((metrics.widthPixels * scale).toInt() / 2 * 2, (metrics.heightPixels * scale).toInt() / 2 * 2, 15)
    }

    private fun startSynthetic(source: VideoSource) {
        source.capturerObserver.onCapturerStarted(true)
        media.scheduleAtFixedRate({
            synchronized(frameLock) {
                if (stopping.get()) return@synchronized
                val buffer = JavaI420Buffer.allocate(640, 360)
                val frameIndex = framesSent++
                val y = buffer.dataY
                val u = buffer.dataU
                val v = buffer.dataV
                for (row in 0 until 360) for (column in 0 until 640) {
                    val position = row * buffer.strideY + column
                    val marker = row in 140..219 && column in ((frameIndex * 12) % 560).toInt()..((frameIndex * 12) % 560 + 79).toInt()
                    y.put(position, (if (marker) 235 else 32 + column / 128 * 40).toByte())
                }
                for (row in 0 until 180) for (column in 0 until 320) {
                    u.put(row * buffer.strideU + column, (64 + column / 64 * 32).toByte())
                    v.put(row * buffer.strideV + column, (192 - column / 64 * 28).toByte())
                }
                val frame = VideoFrame(buffer, 0, System.nanoTime())
                try { source.capturerObserver.onFrameCaptured(frame) }
                finally { frame.release() }
            }
        }, 0, 1000 / 15, TimeUnit.MILLISECONDS)
    }

    fun stats(): JSONObject {
        val result = JSONObject().put("closed", closed).put("state", state).put("iceState", iceState)
            .put("localCandidateCount", candidateCount).put("videoSource", if (screenConsent == null) "synthetic" else "media-projection")
            .put("generatedFrames", framesSent).put("capturedFrames", capturer?.numCapturedFrames ?: 0)
            .put("remoteAudio", remotePcm.json()).put("microphoneAudio", microphonePcm.json())
            .put("syntheticAudio", syntheticAudio).put("syntheticSourceAudio", syntheticPcm.json())
            .put("playbackAudio", playbackPcm.json()).put("audioDiagnostics", audioDiagnostics.json())
            .put("audioOutput", if (decodedSinkOnly) "decoded-sink" else "speaker")
            .put("audioMeasurementWindow", "first-connected").put("audioMeasurementStarted", audioMeasurementStarted.get())
        val connection = peer
        if (connection != null && !closed) {
            val ready = CountDownLatch(1)
            val reports = JSONArray()
            connection.getStats { report ->
                report.statsMap.values.filter { it.type in setOf("inbound-rtp", "outbound-rtp", "candidate-pair", "transport", "codec") }.take(20).forEach { entry ->
                    val selected = JSONObject().put("type", entry.type)
                    for (key in listOf("kind", "state", "nominated", "bytesSent", "bytesReceived", "packetsSent", "packetsReceived", "framesEncoded", "framesDecoded", "currentRoundTripTime", "mimeType", "payloadType", "clockRate", "channels", "jitter", "totalSamplesReceived", "totalSamplesDuration", "concealedSamples", "silentConcealedSamples", "totalAudioEnergy", "audioLevel", "jitterBufferDelay", "jitterBufferEmittedCount")) {
                        entry.members[key]?.let { selected.put(key, it) }
                    }
                    reports.put(selected)
                }
                ready.countDown()
            }
            if (ready.await(1000, TimeUnit.MILLISECONDS)) result.put("rtc", reports)
        }
        return result
    }

    fun stop() {
        if (physicallyClosed) return
        stopping.set(true)
        hardDeadline.shutdownNow()
        media.shutdownNow()
        var failure: Throwable? = null
        fun release(block: () -> Unit) {
            try { block() } catch (error: Throwable) { if (failure == null) failure = error }
        }
        release {
            synchronized(audioTrackLock) {
                remoteAudioTrack?.removeSink(audioSink)
                remoteAudioTrack = null
            }
        }
        release {
            capturer?.stopCapture()
            capturer?.dispose()
            capturer = null
        }
        if (capturer == null) {
            release { surface?.dispose(); surface = null }
            release { egl?.release(); egl = null }
        }
        release {
            peer?.close()
            peer?.dispose()
            peer = null
            remoteAudioTrack = null
        }
        synchronized(frameLock) {
            release { videoTrack?.dispose(); videoTrack = null }
            if (capturer == null) release {
                if (screenConsent == null) videoSource?.capturerObserver?.onCapturerStopped()
                videoSource?.dispose()
                videoSource = null
            }
        }
        release { localAudioTrack?.dispose(); localAudioTrack = null }
        release { audioSource?.dispose(); audioSource = null }
        if (peer == null && videoSource == null && audioSource == null) release { factory?.dispose(); factory = null }
        if (factory == null) release { audioDevice?.release(); audioDevice = null }
        if (failure != null) {
            state = "cleanup_pending"
            throw PocFailure("POC_CLEANUP_PENDING", "WebRTC resources have not all confirmed release")
        }
        physicallyClosed = true
        state = "closed"
        iceState = "closed"
    }

    private fun createDescription(connection: PeerConnection): SessionDescription {
        val ready = CountDownLatch(1)
        var result: SessionDescription? = null
        var failed = false
        connection.createOffer(object : SdpObserver {
            override fun onCreateSuccess(description: SessionDescription) { result = description; ready.countDown() }
            override fun onCreateFailure(error: String) { failed = true; ready.countDown() }
            override fun onSetSuccess() {}
            override fun onSetFailure(error: String) {}
        }, MediaConstraints())
        if (!ready.await(5000, TimeUnit.MILLISECONDS) || failed) throw PocFailure("POC_SDP_FAILED", "Creating SDP did not complete")
        return result ?: throw PocFailure("POC_SDP_FAILED", "Creating SDP returned no description")
    }

    private fun setDescription(connection: PeerConnection, description: SessionDescription, remote: Boolean) {
        val ready = CountDownLatch(1)
        var failed = false
        val observer = object : SdpObserver {
            override fun onSetSuccess() { ready.countDown() }
            override fun onSetFailure(error: String) { failed = true; ready.countDown() }
            override fun onCreateSuccess(description: SessionDescription) {}
            override fun onCreateFailure(error: String) {}
        }
        if (remote) connection.setRemoteDescription(observer, description) else connection.setLocalDescription(observer, description)
        if (!ready.await(5000, TimeUnit.MILLISECONDS) || failed) throw PocFailure("POC_SDP_FAILED", "Setting SDP did not complete")
    }
}
