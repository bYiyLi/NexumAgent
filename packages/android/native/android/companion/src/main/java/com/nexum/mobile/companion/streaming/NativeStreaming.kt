package com.nexum.mobile.companion.streaming

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Looper
import android.os.SystemClock
import com.nexum.mobile.companion.CompanionRuntime
import com.nexum.mobile.companion.DeviceSession
import com.nexum.mobile.companion.ProtocolFailure
import com.nexum.mobile.companion.RequestGuard
import org.json.JSONObject
import org.webrtc.PeerConnectionFactory
import java.lang.ref.WeakReference
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean

/** Paired-session signalling. It owns no listener, port, bearer token or independent pairing path. */
internal object NativeStreaming {
    private const val MAX_HISTORY = 64
    private const val MAX_SDP_BYTES = 196_608
    private const val CONSENT_MS = 120_000L
    private val uuid = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
    private val histories = mutableMapOf<String, LinkedHashMap<String, Capture>>()
    private val timers = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "nexum-stream-expiry").apply { isDaemon = true }
    }
    @Volatile private var initialized = false
    @Volatile private var captureAllowed: () -> Boolean = { false }

    internal data class Options(val durationMs: Int, val audio: Boolean, val maxFrameRate: Int)
    internal class Capture(
        val id: String,
        val session: DeviceSession,
        val options: Options,
        val tombstone: Boolean = false,
    ) {
        val stopping = AtomicBoolean(tombstone)
        val closure = CountDownLatch(if (tombstone) 0 else 1)
        val executor = Executors.newSingleThreadExecutor { task ->
            Thread(task, "nexum-stream-owner").apply { isDaemon = true }
        }
        val expiresAt = SystemClock.elapsedRealtime() + CONSENT_MS
        @Volatile var state = if (tombstone) "closed" else "awaiting_consent"
        @Volatile var errorCode: String? = null
        @Volatile var terminalErrorCode: String? = null
        @Volatile var closed = tombstone
        @Volatile var service: StreamProjectionService? = null
        @Volatile var consentActivity: WeakReference<Activity>? = null
        @Volatile var engine: StreamEngine? = null
        @Volatile var consentData: Intent? = null
        @Volatile var offer: String? = null
        @Volatile var answerDigest: ByteArray? = null
        @Volatile var terminalState = "closed"
        @Volatile var consentInProgress = false
        @Volatile var cleanupQueued = false
        @Volatile var deadline: ScheduledFuture<*>? = null
        @Volatile var finalFrames = 0L
        @Volatile var finalPeerState = "new"
        @Volatile var finalIceState = "new"
    }

    /** Root must supply the real takeover predicate before advertising streaming support. */
    @Synchronized fun start(application: Application, allowed: () -> Boolean) {
        captureAllowed = allowed
        if (initialized) return
        try {
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(application.applicationContext).createInitializationOptions())
            initialized = true
        } catch (_: Throwable) {
            // Optional media initialization cannot disable basic ADB/Accessibility control.
            initialized = false
        }
    }

    fun availableCapabilities(): List<String> = if (initialized) listOf("streaming.control") else emptyList()

    fun handle(route: String, session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject? {
        if (route != "stream/control") return null
        guard.assertPending()
        val command = string(input, "command")
        val id = string(input, "streamId")
        if (!uuid.matches(id)) invalid()
        return when (command) {
            "prepare" -> {
                fields(input, setOf("command", "streamId", "durationMs", "audio", "maxFrameRate"))
                val options = Options(integer(input, "durationMs", 1000, 30_000), boolean(input, "audio"), integer(input, "maxFrameRate", 1, 30))
                prepare(session, id, options, guard)
            }
            "status" -> {
                fields(input, setOf("command", "streamId"))
                val capture = owned(session, id, guard)
                if (!capture.stopping.get() && capture.state == "awaiting_consent" && SystemClock.elapsedRealtime() >= capture.expiresAt) {
                    requestStop(capture, "MOBILE_STREAM_CONSENT_EXPIRED", "failed")
                }
                describe(capture)
            }
            "stop" -> {
                fields(input, setOf("command", "streamId"))
                stop(session, id, guard)
            }
            "offer" -> {
                fields(input, setOf("command", "streamId"))
                val capture = owned(session, id, guard)
                ownerCall(capture, guard) {
                    requireLive(capture)
                    val cached = capture.offer
                    if (cached != null) return@ownerCall JSONObject().put("streamId", id).put("type", "offer").put("sdp", cached)
                    val consent = capture.consentData
                        ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "Grant this stream's screen capture permission on the device.", 409)
                    if (capture.service == null) throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The screen capture service is not active.", 409)
                    val engine = StreamEngine(CompanionRuntime.context, consent, capture.options.audio, capture.options.durationMs,
                        capture.options.maxFrameRate, { mayCapture(capture) }, { reason ->
                            requestStop(capture, reason, if (reason == null) "completed" else "failed")
                        })
                    capture.engine = engine
                    try {
                        val sdp = engine.offer()
                        if (sdp.toByteArray(StandardCharsets.UTF_8).size > MAX_SDP_BYTES) {
                            throw ProtocolFailure("MOBILE_STREAM_SIGNALING_FAILED", "The stream offer exceeds its signalling budget.", 409, "unknown")
                        }
                        requireLive(capture)
                        capture.offer = sdp
                        JSONObject().put("streamId", id).put("type", "offer").put("sdp", sdp)
                    } catch (error: Throwable) {
                        requestStop(capture, fixedCode(error), "failed")
                        throw error
                    }
                }
            }
            "answer" -> {
                fields(input, setOf("command", "streamId", "type", "sdp"))
                if (string(input, "type") != "answer") invalid()
                val sdp = string(input, "sdp")
                if (sdp.isEmpty() || sdp.toByteArray(StandardCharsets.UTF_8).size > MAX_SDP_BYTES || sdp.contains('\u0000')) invalid()
                val capture = owned(session, id, guard)
                ownerCall(capture, guard) {
                    requireLive(capture)
                    val digest = MessageDigest.getInstance("SHA-256").digest(sdp.toByteArray(StandardCharsets.UTF_8))
                    val previous = capture.answerDigest
                    if (previous != null) {
                        if (!MessageDigest.isEqual(previous, digest)) throw ProtocolFailure("MOBILE_INVALID_INPUT", "A different answer cannot replace an applied stream answer.", 409)
                    } else {
                        val engine = capture.engine ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "Request the actual stream offer before applying an answer.", 409)
                        try {
                            engine.answer(sdp)
                            requireLive(capture)
                            capture.answerDigest = digest
                        } catch (error: Throwable) {
                            requestStop(capture, fixedCode(error), "failed")
                            throw error
                        }
                    }
                    JSONObject().put("streamId", id).put("accepted", true)
                }
            }
            "audio" -> {
                fields(input, setOf("command", "streamId", "enabled"))
                val enabled = boolean(input, "enabled")
                val capture = owned(session, id, guard)
                ownerCall(capture, guard) {
                    requireLive(capture)
                    val engine = capture.engine ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The stream has not negotiated media yet.", 409)
                    try {
                        engine.setAudio(enabled)
                        requireLive(capture)
                        describe(capture)
                    } catch (error: Throwable) {
                        requestStop(capture, fixedCode(error), "failed")
                        throw error
                    }
                }
            }
            else -> invalid()
        }
    }

    private fun prepare(session: DeviceSession, id: String, options: Options, guard: RequestGuard): JSONObject =
        CompanionRuntime.withActiveSession(session) {
            guard.assertPending()
            if (!initialized) throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "Native WebRTC initialization is unavailable.", 409)
            if (!captureAllowed()) throw ProtocolFailure("MOBILE_USER_TAKEOVER_REQUIRED", "Device confirmation currently blocks screen capture.", 409)
            synchronized(this) {
                guard.assertPending()
                val history = histories.getOrPut(session.id) { linkedMapOf() }
                val previous = history[id]
                if (previous != null) {
                    if (previous.options != options || previous.stopping.get() || previous.closed) {
                        throw ProtocolFailure("MOBILE_STREAM_CANCELLED", "A stopped stream identity cannot start another capture.", 409)
                    }
                    return@withActiveSession describe(previous)
                }
                if (history.size >= MAX_HISTORY) throw ProtocolFailure("MOBILE_OUTPUT_LIMIT", "This session has reached its bounded stream identity history.", 409)
                CaptureArbiter.claim("streaming", session.id, id)
                val capture = Capture(id, session, options)
                history[id] = capture
                capture.deadline = timers.schedule({
                    if (capture.state == "awaiting_consent") requestStop(capture, "MOBILE_STREAM_CONSENT_EXPIRED", "failed")
                }, CONSENT_MS, TimeUnit.MILLISECONDS)
                describe(capture)
            }
        }

    @Synchronized fun pendingId(): String? = histories.values.asSequence().flatMap { it.values.asSequence() }
        .firstOrNull { it.state == "awaiting_consent" && !it.consentInProgress && mayCapture(it) && SystemClock.elapsedRealtime() < it.expiresAt }?.id

    fun consent(id: String, activity: Activity): Options {
        val capture = synchronized(this) {
            histories.values.asSequence().mapNotNull { it[id] }.firstOrNull()
        } ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "Prepare an owned stream before requesting screen permission.", 409)
        return CompanionRuntime.withActiveSession(capture.session) {
            synchronized(capture) {
                requireLive(capture)
                if (capture.state != "awaiting_consent" || capture.consentInProgress || SystemClock.elapsedRealtime() >= capture.expiresAt) {
                    throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "This stream's consent is no longer pending.", 409)
                }
                capture.consentInProgress = true
                capture.consentActivity = WeakReference(activity)
                capture.options
            }
        }
    }

    fun consentFailed(id: String, code: String) {
        val capture = synchronized(this) { histories.values.asSequence().mapNotNull { it[id] }.firstOrNull() } ?: return
        requestStop(capture, if (code.matches(Regex("MOBILE_[A-Z_]{1,96}"))) code else "MOBILE_STREAM_START_FAILED", "failed")
    }

    fun restoreConsent(id: String, activity: Activity) {
        val capture = synchronized(this) { histories.values.asSequence().mapNotNull { it[id] }.firstOrNull() }
            ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The stream consent is unavailable.", 409)
        synchronized(capture) {
            requireLive(capture)
            if (!capture.consentInProgress || capture.state != "awaiting_consent") {
                throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The stream consent is no longer pending.", 409)
            }
            capture.consentActivity = WeakReference(activity)
        }
    }

    fun serviceOptions(id: String): Options {
        val capture = synchronized(this) { histories.values.asSequence().mapNotNull { it[id] }.firstOrNull() }
            ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The stream consent is unavailable.", 409)
        synchronized(capture) {
            requireLive(capture)
            if (!capture.consentInProgress || capture.state != "awaiting_consent" || SystemClock.elapsedRealtime() >= capture.expiresAt) {
                throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The stream consent is no longer pending.", 409)
            }
            return capture.options
        }
    }

    /** Called by the non-exported foreground service, after Android has returned this capture's consent. */
    fun attach(id: String, service: StreamProjectionService, consent: Intent): Options {
        val capture = synchronized(this) { histories.values.asSequence().mapNotNull { it[id] }.firstOrNull() }
            ?: throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The stream is no longer pending.", 409)
        return CompanionRuntime.withActiveSession(capture.session) {
            synchronized(capture) {
                requireLive(capture)
                if (!capture.consentInProgress || capture.state != "awaiting_consent" || capture.service != null || SystemClock.elapsedRealtime() >= capture.expiresAt) {
                    throw ProtocolFailure("MOBILE_STREAM_NOT_READY", "The stream was cancelled before its service attached.", 409)
                }
                capture.service = service
                capture.consentData = Intent(consent)
                capture.consentActivity = null
                capture.state = "connecting"
                capture.deadline?.cancel(false)
                capture.deadline = timers.schedule({
                    if (!capture.stopping.get() && capture.answerDigest == null) requestStop(capture, "MOBILE_STREAM_SIGNALING_TIMEOUT", "failed")
                }, 30, TimeUnit.SECONDS)
                capture.options
            }
        }
    }

    fun serviceDetached(id: String, service: StreamProjectionService) {
        val capture = synchronized(this) { histories.values.asSequence().mapNotNull { it[id] }.firstOrNull() } ?: return
        synchronized(capture) {
            if (capture.service !== service) return
            capture.service = null
        }
        if (!capture.stopping.get()) requestStop(capture, "MOBILE_STREAM_SERVICE_STOPPED", "failed")
        else enqueueCleanup(capture)
    }

    private fun stop(session: DeviceSession, id: String, guard: RequestGuard): JSONObject {
        val capture = CompanionRuntime.withActiveSession(session) {
            guard.assertPending()
            synchronized(this) {
                val history = histories.getOrPut(session.id) { linkedMapOf() }
                history[id] ?: run {
                    if (history.size >= MAX_HISTORY) throw ProtocolFailure("MOBILE_OUTPUT_LIMIT", "This session has reached its bounded stream identity history.", 409)
                    Capture(id, session, Options(1000, false, 1), true).also { history[id] = it; it.executor.shutdown() }
                }
            }
        }
        requestStop(capture, null, "closed")
        awaitClosed(capture, guard.remainingMs().coerceAtMost(5000), guard)
        return describe(capture)
    }

    /** Cleanup-only authority. The parent has already fenced the DeviceSession before this call. */
    fun closeSession(owner: String) {
        val captures = synchronized(this) { histories[owner]?.values?.toList() ?: emptyList() }
        captures.forEach { requestStop(it, null, "closed") }
        if (Looper.myLooper() == CompanionRuntime.main.looper && captures.any { !it.closed }) {
            throw ProtocolFailure("MOBILE_STREAM_CLEANUP_PENDING", "Stream resources are still closing.", 409, "unknown")
        }
        val deadline = SystemClock.elapsedRealtime() + 5000
        captures.forEach { awaitClosed(it, (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(1), null) }
        synchronized(this) { if (captures.all { it.closed }) histories.remove(owner) }
    }

    /** Used by explicit takeover/revocation. It never closes another device session. */
    fun stopAll(reason: String = "MOBILE_USER_TAKEOVER_REQUIRED") {
        val captures = synchronized(this) { histories.values.flatMap { it.values }.toList() }
        captures.forEach { requestStop(it, reason, "failed") }
    }

    private fun owned(session: DeviceSession, id: String, guard: RequestGuard): Capture =
        CompanionRuntime.withActiveSession(session) {
            guard.assertPending()
            synchronized(this) { histories[session.id]?.get(id) }
                ?: throw ProtocolFailure("MOBILE_STREAM_NOT_FOUND", "The stream does not belong to this session.", 404)
        }

    private fun mayCapture(capture: Capture): Boolean =
        !capture.stopping.get() && !capture.closed && !capture.session.closed && captureAllowed() &&
            CaptureArbiter.owns("streaming", capture.session.id, capture.id)

    private fun requireLive(capture: Capture) {
        if (!mayCapture(capture)) throw ProtocolFailure("MOBILE_STREAM_CANCELLED", "The stream can no longer capture.", 409)
    }

    private fun requestStop(capture: Capture, code: String?, terminal: String) {
        if (capture.closed) return
        if (capture.stopping.compareAndSet(false, true)) {
            capture.terminalState = terminal
            capture.terminalErrorCode = code
            capture.errorCode = code
            capture.deadline?.cancel(false)
            capture.consentData = null
            capture.consentActivity?.get()?.let { activity -> CompanionRuntime.main.post { activity.finish() } }
            capture.consentActivity = null
            capture.state = "stopping"
        }
        enqueueCleanup(capture)
    }

    private fun enqueueCleanup(capture: Capture) {
        synchronized(capture) {
            if (capture.closed || capture.cleanupQueued) return
            capture.cleanupQueued = true
        }
        try {
            capture.executor.execute {
                try {
                    val engine = capture.engine
                    if (engine != null) {
                        engine.stop()
                        val statistics = engine.stats()
                        capture.finalFrames = statistics.optLong("capturedFrames")
                        capture.finalPeerState = statistics.optString("peerState", "closed")
                        capture.finalIceState = statistics.optString("iceState", "closed")
                        if (!engine.closed) throw ProtocolFailure("MOBILE_STREAM_CLEANUP_PENDING", "WebRTC resources have not closed.", 409, "unknown")
                    }
                    val service = capture.service
                    if (service != null) {
                        CompanionRuntime.main.post { service.finishOwned() }
                        // onDestroy is the physical service detach proof, never stopSelf's return value.
                        val deadline = SystemClock.elapsedRealtime() + 3000
                        while (capture.service != null && SystemClock.elapsedRealtime() < deadline) Thread.sleep(20)
                        if (capture.service != null) throw ProtocolFailure("MOBILE_STREAM_CLEANUP_PENDING", "The stream service has not closed.", 409, "unknown")
                    }
                    capture.engine = null
                    capture.offer = null
                    capture.answerDigest = null
                    capture.state = capture.terminalState
                    capture.errorCode = capture.terminalErrorCode
                    capture.closed = true
                    CaptureArbiter.release("streaming", capture.session.id, capture.id)
                    capture.closure.countDown()
                    capture.executor.shutdown()
                } catch (_: Throwable) {
                    capture.errorCode = "MOBILE_STREAM_CLEANUP_PENDING"
                    capture.state = "stopping"
                } finally {
                    synchronized(capture) { capture.cleanupQueued = false }
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            synchronized(capture) { capture.cleanupQueued = false }
            if (!capture.closed) throw ProtocolFailure("MOBILE_STREAM_CLEANUP_PENDING", "Stream cleanup has not completed.", 409, "unknown")
        }
    }

    private fun describe(capture: Capture): JSONObject {
        val statistics = capture.engine?.stats()
        val peerState = statistics?.optString("peerState") ?: capture.finalPeerState
        val iceState = statistics?.optString("iceState") ?: capture.finalIceState
        val state = if (!capture.stopping.get() && peerState == "connected") "streaming" else capture.state
        return JSONObject().put("streamId", capture.id).put("state", state)
            .put("durationLimitMs", capture.options.durationMs).put("audioNegotiated", capture.options.audio)
            .put("audioEnabled", statistics?.optBoolean("audioEnabled") ?: false).put("maxFrameRate", capture.options.maxFrameRate)
            .put("source", "media-projection").put("closed", capture.closed)
            .put("capturedFrames", statistics?.optLong("capturedFrames") ?: capture.finalFrames)
            .put("serviceAttached", capture.service != null).put("peerState", peerState).put("iceState", iceState)
            .apply { capture.errorCode?.let { put("errorCode", it) } }
    }

    private fun <T> ownerCall(capture: Capture, guard: RequestGuard, body: () -> T): T {
        guard.assertPending()
        val task: Future<T> = try {
            capture.executor.submit<T> {
                guard.assertPending()
                CompanionRuntime.assertActive(capture.session)
                if (capture.stopping.get()) throw ProtocolFailure("MOBILE_STREAM_CANCELLED", "The stream is stopping.", 409)
                body()
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            throw ProtocolFailure("MOBILE_STREAM_CANCELLED", "The stream owner has closed.", 409)
        }
        return try {
            val result = task.get(guard.remainingMs(), TimeUnit.MILLISECONDS)
            guard.assertPending()
            CompanionRuntime.assertActive(capture.session)
            result
        } catch (_: TimeoutException) {
            guard.cancelled.set(true)
            task.cancel(false)
            requestStop(capture, "MOBILE_OPERATION_TIMEOUT", "failed")
            throw ProtocolFailure("MOBILE_OPERATION_TIMEOUT", "The stream command did not finish before its deadline.", 408, "unknown")
        } catch (error: java.util.concurrent.ExecutionException) {
            throw (error.cause ?: error)
        } catch (error: ProtocolFailure) {
            if (error.code == "MOBILE_OPERATION_CANCELLED" || error.code == "MOBILE_OPERATION_TIMEOUT") {
                requestStop(capture, error.code, "failed")
            }
            throw error
        }
    }

    private fun awaitClosed(capture: Capture, timeoutMs: Long, guard: RequestGuard?) {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (!capture.closed) {
            guard?.assertPending()
            if (SystemClock.elapsedRealtime() >= deadline) {
                throw ProtocolFailure("MOBILE_STREAM_CLEANUP_PENDING", "Stream shutdown has not yet been confirmed.", 409, "unknown")
            }
            capture.closure.await(25, TimeUnit.MILLISECONDS)
        }
    }

    private fun fields(input: JSONObject, allowed: Set<String>) { if (input.keys().asSequence().any { it !in allowed }) invalid() }
    private fun string(input: JSONObject, key: String): String = input.opt(key) as? String ?: invalid()
    private fun boolean(input: JSONObject, key: String): Boolean = input.opt(key) as? Boolean ?: invalid()
    private fun integer(input: JSONObject, key: String, minimum: Int, maximum: Int): Int {
        val value = input.opt(key)
        if (value !is Number || !value.toDouble().isFinite() || value.toDouble() != value.toInt().toDouble() || value.toInt() !in minimum..maximum) invalid()
        return value.toInt()
    }
    private fun invalid(): Nothing = throw ProtocolFailure("MOBILE_INVALID_INPUT", "The stream command has invalid fields.")
    private fun fixedCode(error: Throwable): String =
        (error as? ProtocolFailure)?.code?.takeIf { it.matches(Regex("MOBILE_[A-Z_]{1,96}")) } ?: "MOBILE_STREAM_START_FAILED"
}
