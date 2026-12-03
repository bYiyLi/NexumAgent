package com.nexum.mobile.companion.media

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.nexum.mobile.companion.ProtocolFailure
import com.nexum.mobile.companion.DeviceSession
import com.nexum.mobile.companion.CompanionRuntime
import org.json.JSONObject
import java.io.File
import java.net.Socket
import java.nio.file.Files
import java.nio.file.attribute.BasicFileAttributes
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** One explicitly consented, short-lived capture. Screen data stays in private cache. */
internal object MediaRecordings {
    const val MAX_BYTES = 32L * 1024 * 1024
    private val main = Handler(Looper.getMainLooper())
    private var current: Capture? = null

    fun retireOrphaned(context: Context) {
        File(context.cacheDir, "mobile-recordings").listFiles()?.filter { it.isFile }?.forEach { it.delete() }
    }

    internal class Capture(val id: String, val session: DeviceSession, val durationMs: Int, val audio: Boolean,
        val file: File, val expiresAt: Long) {
        val owner: String get() = session.id
        var state = "awaiting_consent"
        var startedAt: Long? = null
        var completedAt: Long? = null
        var metadata = JSONObject()
        var failure: String? = null
        var service: ProjectionRecordingService? = null
        val readers = mutableMapOf<Socket, CountDownLatch>()
    }

    fun prepare(context: Context, session: DeviceSession, input: JSONObject): JSONObject = synchronized(session) {
        CompanionRuntime.assertActive(session)
        synchronized(this) { prepareLocked(context, session, input) }
    }

    private fun prepareLocked(context: Context, session: DeviceSession, input: JSONObject): JSONObject {
        val rawDuration = input.opt("durationMs")
        if (input.keys().asSequence().any { it != "durationMs" && it != "audio" } ||
            (input.has("audio") && input.opt("audio") !is Boolean) ||
            (rawDuration != null && (rawDuration !is Number || !rawDuration.toDouble().isFinite() ||
                rawDuration.toDouble() != rawDuration.toInt().toDouble()))) {
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "Recording options must use a whole millisecond duration and a boolean audio flag.")
        }
        val duration = input.optInt("durationMs", 10_000)
        if (duration !in 1000..30_000) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Recording duration must be 1000–30000 milliseconds.")
        if (current != null) throw ProtocolFailure("MOBILE_DEVICE_BUSY", "Discard the previous recording before preparing another capture.", 409)
        val directory = File(context.cacheDir, "mobile-recordings").apply { mkdirs() }
        // Process restart cannot restore consent or a session. Retire orphaned private captures.
        directory.listFiles()?.filter { it.isFile }?.forEach { it.delete() }
        val capture = Capture(UUID.randomUUID().toString(), session, duration, input.optBoolean("audio", false),
            File(directory, "${UUID.randomUUID()}.mp4"), SystemClock.elapsedRealtime() + 120_000)
        current = capture
        main.postDelayed({ expire(capture.id) }, 120_000)
        return describe(capture)
    }

    @Synchronized fun pendingId(): String? = current?.takeIf {
        !it.session.closed && it.state == "awaiting_consent" && SystemClock.elapsedRealtime() < it.expiresAt
    }?.id

    fun consent(id: String): Capture {
        val capture = synchronized(this) { current?.takeIf { it.id == id } }
            ?: throw ProtocolFailure("MOBILE_RECORDING_NOT_READY", "Prepare a recording from the paired client before requesting screen consent.", 409)
        return synchronized(capture.session) {
            CompanionRuntime.assertActive(capture.session)
            synchronized(this) {
                if (current !== capture || capture.state != "awaiting_consent" || SystemClock.elapsedRealtime() >= capture.expiresAt) {
                    throw ProtocolFailure("MOBILE_RECORDING_NOT_READY", "The capture consent is no longer pending.", 409)
                }
                capture.state = "consenting"
                capture
            }
        }
    }

    fun attach(id: String, service: ProjectionRecordingService): Capture {
        val capture = synchronized(this) { current?.takeIf { it.id == id } }
            ?: throw ProtocolFailure("MOBILE_RECORDING_NOT_READY", "The capture consent is no longer pending.", 409)
        return synchronized(capture.session) {
            CompanionRuntime.assertActive(capture.session)
            synchronized(this) {
                if (current !== capture || capture.state != "consenting") {
                    throw ProtocolFailure("MOBILE_RECORDING_NOT_READY", "The capture was cancelled before the service started.", 409)
                }
                capture.service = service
                capture
            }
        }
    }

    fun started(capture: Capture) = synchronized(capture.session) {
        CompanionRuntime.assertActive(capture.session)
        synchronized(this) {
            if (current !== capture || capture.state != "consenting") throw ProtocolFailure("MOBILE_RECORDING_NOT_READY", "The capture was cancelled before recording.", 409)
            capture.state = "recording"
            capture.startedAt = System.currentTimeMillis()
        }
    }

    @Synchronized fun finished(capture: Capture, metadata: JSONObject?, failure: String?) {
        if (current !== capture) return
        capture.service = null
        capture.completedAt = System.currentTimeMillis()
        capture.failure = failure
        capture.state = if (metadata != null) "completed" else "failed"
        capture.metadata = metadata ?: JSONObject()
        if (metadata == null) capture.file.delete()
        main.postDelayed({ expire(capture.id) }, 120_000)
    }

    @Synchronized fun cleanupPending(capture: Capture) {
        if (current !== capture) return
        capture.state = "cleanup_pending"
        capture.failure = "MOBILE_RECORDING_CLEANUP_FAILED"
    }

    @Synchronized fun consentFailed(id: String, code: String) {
        val capture = current?.takeIf { it.id == id } ?: return
        if (capture.state == "awaiting_consent" || capture.state == "consenting") finished(capture, null, code)
    }

    @Synchronized fun status(owner: String, id: String): JSONObject = describe(owned(owner, id))

    /** Resource counts only: never disclose capture IDs, names, paths or media. */
    @Synchronized fun diagnostics(context: Context): JSONObject {
        val directory = File(context.cacheDir, "mobile-recordings")
        val entries = directory.listFiles()?.toList() ?: if (Files.notExists(directory.toPath())) emptyList()
            else throw ProtocolFailure("MOBILE_COMPANION_FAILURE", "Recording resource counts are unavailable.", 500)
        val files = entries.map { Files.readAttributes(it.toPath(), BasicFileAttributes::class.java) }.filter { it.isRegularFile }
        return JSONObject().put("fileCount", files.size).put("bytes", files.sumOf { it.size() })
            .put("currentState", current?.state ?: "none").put("activeTransfers", current?.readers?.size ?: 0)
    }

    fun stop(owner: String, id: String): JSONObject {
        val service = synchronized(this) {
            val capture = owned(owner, id)
            if (capture.service == null && (capture.state == "awaiting_consent" || capture.state == "consenting")) {
                consentFailed(id, "MOBILE_OPERATION_CANCELLED")
            }
            capture.service
        }
        if (service != null) onMain { service.finishCapture() }
        return synchronized(this) {
            val capture = owned(owner, id)
            if (capture.state == "cleanup_pending") throw ProtocolFailure("MOBILE_CLEANUP_FAILED", "Recording resources are still closing.", 500)
            describe(capture)
        }
    }

    fun discard(owner: String, id: String): JSONObject {
        stop(owner, id)
        synchronized(this) {
            val capture = owned(owner, id)
            if (capture.readers.isNotEmpty()) throw ProtocolFailure("MOBILE_DEVICE_BUSY", "The recording is still being transferred.", 409)
            if (capture.file.exists() && !capture.file.delete()) throw ProtocolFailure("MOBILE_CLEANUP_FAILED", "The private capture could not be deleted.", 500)
            current = null
        }
        return JSONObject().put("discarded", true).put("recordingId", id)
    }

    fun closeSession(owner: String) {
        val (capture, readers) = synchronized(this) {
            val capture = current?.takeIf { it.owner == owner } ?: return
            capture to capture.readers.toList()
        }
        // Closing a session first marks it closed, so no new reader can acquire a lease.
        // Do not hold either session or recording locks while interrupting/waiting for I/O.
        readers.forEach { (socket, _) -> runCatching { socket.close() } }
        val deadline = SystemClock.elapsedRealtime() + 5000
        for ((_, released) in readers) {
            val remaining = deadline - SystemClock.elapsedRealtime()
            if (remaining <= 0 || !released.await(remaining, TimeUnit.MILLISECONDS)) {
                throw ProtocolFailure("MOBILE_CLEANUP_FAILED", "Recording transfers are still closing.", 500)
            }
        }
        try { discard(owner, capture.id) }
        catch (error: ProtocolFailure) {
            // A concurrent close/expiry may already have removed this capture.
            if (error.code != "MOBILE_RECORDING_NOT_FOUND" || synchronized(this) { current === capture }) throw error
        }
    }

    fun acquire(session: DeviceSession, id: String, socket: Socket): File = synchronized(session) {
        CompanionRuntime.assertActive(session)
        synchronized(this) {
            val capture = owned(session.id, id)
            if (capture.state != "completed" || !capture.file.isFile || capture.file.length() !in 1..MAX_BYTES) {
                throw ProtocolFailure("MOBILE_RECORDING_NOT_READY", "A completed bounded recording is required.", 409)
            }
            capture.readers[socket] = CountDownLatch(1)
            capture.file
        }
    }

    @Synchronized fun release(owner: String, id: String, socket: Socket) {
        current?.takeIf { it.owner == owner && it.id == id }?.readers?.remove(socket)?.countDown()
    }

    private fun owned(owner: String, id: String): Capture = current?.takeIf { it.id == id && it.owner == owner }
        ?: throw ProtocolFailure("MOBILE_RECORDING_NOT_FOUND", "This session does not own the requested recording.", 404)

    private fun describe(capture: Capture) = JSONObject().put("recordingId", capture.id)
        .put("state", capture.state).put("durationLimitMs", capture.durationMs).put("audio", capture.audio)
        .put("serviceAttached", capture.service != null)
        .put("activeTransfers", capture.readers.size)
        .put("maximumBytes", MAX_BYTES).put("startedAt", capture.startedAt).put("completedAt", capture.completedAt)
        .put("metadata", capture.metadata).apply { capture.failure?.let { put("error", it) } }

    private fun expire(id: String) {
        val capture = synchronized(this) { current?.takeIf { it.id == id } } ?: return
        if (synchronized(this) { capture.readers.isNotEmpty() }) { main.postDelayed({ expire(id) }, 5000); return }
        runCatching { discard(capture.owner, id) }
    }

    private fun onMain(block: () -> Unit) {
        if (Looper.myLooper() == main.looper) { block(); return }
        val done = CountDownLatch(1)
        var failure: Throwable? = null
        main.post { try { block() } catch (error: Throwable) { failure = error } finally { done.countDown() } }
        if (!done.await(5000, TimeUnit.MILLISECONDS)) throw ProtocolFailure("MOBILE_OPERATION_TIMEOUT", "Recording cleanup is still pending.", 408)
        failure?.let { throw it }
    }
}
