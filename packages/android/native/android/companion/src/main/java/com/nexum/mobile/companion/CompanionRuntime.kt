package com.nexum.mobile.companion

import android.app.Application
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean

internal const val PROTOCOL_VERSION = "nexum-mobile/v1"
internal const val COMPANION_PORT = 18765
internal const val SESSION_IDLE_MS = 60_000L

class CompanionApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        CompanionRuntime.start(this)
    }
}

internal class ProtocolFailure(
    val code: String,
    override val message: String,
    val status: Int = 400,
    val effect: String = "no_effect"
) : RuntimeException(message)

internal class RequestGuard(timeoutMs: Long) {
    val cancelled = AtomicBoolean(false)
    private val deadline = SystemClock.elapsedRealtime() + timeoutMs

    fun assertPending() {
        if (cancelled.get()) throw ProtocolFailure("MOBILE_OPERATION_CANCELLED", "The request connection was cancelled.", 409)
        if (SystemClock.elapsedRealtime() >= deadline) {
            throw ProtocolFailure("MOBILE_OPERATION_TIMEOUT", "The request deadline elapsed before dispatch.", 408)
        }
    }

    fun remainingMs() = (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(1)
}

internal class DeviceSession(val id: String, val token: String) {
    @Volatile var touchedAt = SystemClock.elapsedRealtime()
    @Volatile var closed = false
    var observationId = ""
    var observationGeneration = 0L
    var observationFingerprint: String? = null
    val nodes = mutableMapOf<String, AccessibilityNodeInfo>()
    val nodeFingerprints = mutableMapOf<String, String>()

    fun releaseNodes() {
        nodes.values.forEach { it.recycle() }
        nodes.clear()
        nodeFingerprints.clear()
        observationId = ""
        observationFingerprint = null
    }
}

internal object CompanionRuntime {
    val main = Handler(Looper.getMainLooper())
    @Volatile var accessibility: MobileAccessibilityService? = null
    @Volatile var notificationListenerConnected = false
    @Volatile var generation = 1L
    lateinit var context: Context
        private set
    lateinit var installationId: String
        private set
    private val sessions = ConcurrentHashMap<String, DeviceSession>()
    private val random = SecureRandom()
    private var pairingToken: String? = null
    private var issuedToken: String? = null
    private var pairingExpiresAt = 0L
    private var server: CompanionServer? = null
    private lateinit var eventStore: DeviceEventStore

    @Synchronized fun start(application: Application) {
        if (server != null) return
        context = application.applicationContext
        val identities = context.getSharedPreferences("nexum-installation", Context.MODE_PRIVATE)
        val savedIdentity = identities.getString("installation_id", null)
        if (savedIdentity != null && !savedIdentity.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))) {
            throw IllegalStateException("Installation identity is invalid")
        }
        installationId = savedIdentity ?: UUID.randomUUID().toString().also {
            if (!identities.edit().putString("installation_id", it).commit()) {
                throw IllegalStateException("Installation identity could not be persisted")
            }
        }
        com.nexum.mobile.companion.media.MediaRecordings.retireOrphaned(context)
        NativeDeviceControls.start(application)
        NativeSystemControls.start(application)
        eventStore = DeviceEventStore(context)
        server = CompanionServer().also { it.start() }
        DeviceSystemEvents(context).start()
        Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "nexum-session-expiry").apply { isDaemon = true }
        }.scheduleAtFixedRate({
            val now = SystemClock.elapsedRealtime()
            sessions.values.filter { it.closed || now - it.touchedAt > SESSION_IDLE_MS }
                .forEach { runCatching { close(it) } }
        }, 5, 5, TimeUnit.SECONDS)
    }

    private fun token(): String {
        val bytes = ByteArray(32)
        random.nextBytes(bytes)
        return android.util.Base64.encodeToString(bytes,
            android.util.Base64.NO_WRAP or android.util.Base64.URL_SAFE or android.util.Base64.NO_PADDING)
    }

    @Synchronized fun allowPairing() {
        pairingToken = token()
        issuedToken = null
        pairingExpiresAt = SystemClock.elapsedRealtime() + 120_000
    }

    @Synchronized fun claimPairingToken(): String {
        if (SystemClock.elapsedRealtime() >= pairingExpiresAt) {
            pairingToken = null
            issuedToken = null
            throw SecurityException("Pairing window is closed")
        }
        val value = pairingToken ?: throw SecurityException("Pairing token was already claimed")
        pairingToken = null
        issuedToken = value
        return value
    }

    @Synchronized fun pair(value: String): DeviceSession {
        if (value.isEmpty() || SystemClock.elapsedRealtime() >= pairingExpiresAt ||
            !java.security.MessageDigest.isEqual(value.toByteArray(), issuedToken?.toByteArray() ?: byteArrayOf())) {
            throw ProtocolFailure("MOBILE_COMPANION_PAIRING_REQUIRED", "Pairing token is invalid or expired.", 401)
        }
        issuedToken = null
        pairingExpiresAt = 0
        if (sessions.size >= 4) throw ProtocolFailure("MOBILE_DEVICE_BUSY", "The session limit was reached.", 409)
        val session = DeviceSession(UUID.randomUUID().toString(), token())
        sessions[session.token] = session
        return session
    }

    fun authenticate(token: String): DeviceSession {
        val session = sessions[token]
            ?: throw ProtocolFailure("MOBILE_COMPANION_PAIRING_REQUIRED", "The session is unavailable.", 401)
        if (session.closed || SystemClock.elapsedRealtime() - session.touchedAt > SESSION_IDLE_MS) {
            close(session)
            throw ProtocolFailure("MOBILE_COMPANION_PAIRING_REQUIRED", "The session expired.", 401)
        }
        session.touchedAt = SystemClock.elapsedRealtime()
        return session
    }

    fun assertActive(session: DeviceSession) {
        if (session.closed) throw ProtocolFailure("MOBILE_COMPANION_NOT_READY", "The session is closed.", 409)
    }

    fun <T> withActiveSession(session: DeviceSession, block: () -> T): T = synchronized(session) {
        assertActive(session)
        block()
    }

    fun sessionCount() = sessions.size

    fun closeToken(token: String): JSONObject {
        if (!token.matches(Regex("[A-Za-z0-9_-]{43}"))) {
            throw ProtocolFailure("MOBILE_COMPANION_PAIRING_REQUIRED", "Session authorization is invalid.", 401)
        }
        val session = sessions[token]
        if (session != null) close(session)
        return JSONObject().put("closed", true).apply {
            if (session != null) put("sessionId", session.id)
        }
    }

    fun close(session: DeviceSession) {
        synchronized(session) {
            session.closed = true
            // Same session -> journal order as event requests. A close that wins cannot be crossed by ACK.
            eventStore.closeSession(session.id)
        }
        var failure: Throwable? = null
        try { com.nexum.mobile.companion.media.MediaRecordings.closeSession(session.id) }
        catch (error: Throwable) { failure = error }
        try { NativeDeviceControls.closeSession(session.id) }
        catch (error: Throwable) { if (failure == null) failure = error }
        try { NativeSystemControls.closeSession(session.id) }
        catch (error: Throwable) { if (failure == null) failure = error }
        val release = {
            session.releaseNodes()
            if (failure == null) sessions.remove(session.token, session)
        }
        if (Looper.myLooper() == main.looper) {
            release()
            failure?.let { throw it }
            return
        }
        val finished = CountDownLatch(1)
        main.post { try { release() } finally { finished.countDown() } }
        if (!finished.await(5, TimeUnit.SECONDS)) {
            throw ProtocolFailure("MOBILE_OPERATION_TIMEOUT", "Session cleanup is still pending.", 408)
        }
        failure?.let { throw it }
    }

    fun closeAll() {
        val closing = synchronized(this) {
            // Pair uses this same monitor. Fence its old window before taking the session snapshot.
            pairingToken = null
            issuedToken = null
            pairingExpiresAt = 0
            sessions.values.toList()
        }
        var failure: Throwable? = null
        closing.forEach { session ->
            try { close(session) } catch (error: Throwable) { if (failure == null) failure = error }
        }
        failure?.let { throw it }
    }

    @Synchronized fun event(type: String, payload: JSONObject, invalidateUi: Boolean = false) {
        if (invalidateUi) generation += 1
        eventStore.append(type, payload)
    }

    fun eventStreamId() = eventStore.streamId()

    fun pollEvents(session: DeviceSession, since: Long, streamId: String?, leaseId: String?, guard: RequestGuard) =
        withActiveSession(session) { eventStore.poll(session.id, since, streamId, leaseId, guard) }

    fun acknowledgeEvents(session: DeviceSession, sequence: Long, streamId: String?, leaseId: String?, guard: RequestGuard) =
        withActiveSession(session) { eventStore.acknowledge(session.id, sequence, streamId, leaseId, guard) }

    fun claimEventLease(session: DeviceSession, streamId: String, claimId: String,
        lookupOnly: Boolean, cancelIfAbsent: Boolean, guard: RequestGuard) =
        withActiveSession(session) { eventStore.claim(session.id, streamId, claimId, lookupOnly, cancelIfAbsent, guard) }

    fun renewEventLease(session: DeviceSession, streamId: String, leaseId: String, guard: RequestGuard) =
        withActiveSession(session) { eventStore.renew(session.id, streamId, leaseId, guard) }

    fun releaseEventLease(session: DeviceSession, streamId: String, leaseId: String, guard: RequestGuard) =
        withActiveSession(session) { eventStore.release(session.id, streamId, leaseId, guard) }

    fun invalidateAccessibilityNodes() {
        check(Looper.myLooper() == main.looper)
        sessions.values.forEach { it.releaseNodes() }
    }

    fun <T> onMain(timeoutMs: Long, effect: String = "no_effect", guard: RequestGuard? = null, block: () -> T): T {
        val started = AtomicBoolean(false)
        val task = FutureTask {
            guard?.assertPending()
            started.set(true)
            block()
        }
        main.post(task)
        try {
            return task.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (error: TimeoutException) {
            main.removeCallbacks(task)
            task.cancel(false)
            throw ProtocolFailure("MOBILE_OPERATION_TIMEOUT", "The device operation timed out.", 408,
                if (started.get()) effect else "no_effect")
        } catch (error: java.util.concurrent.ExecutionException) {
            throw (error.cause ?: error)
        }
    }
}
