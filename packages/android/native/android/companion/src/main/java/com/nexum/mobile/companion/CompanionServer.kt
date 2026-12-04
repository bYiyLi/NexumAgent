package com.nexum.mobile.companion

import android.os.Build
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import com.nexum.mobile.companion.media.MediaRecordings
import java.io.FileInputStream
import java.security.MessageDigest

internal class CompanionServer {
    private val workers = ThreadPoolExecutor(4, 4, 0, TimeUnit.SECONDS, ArrayBlockingQueue(8)) { runnable ->
        Thread(runnable, "nexum-mobile-request").apply { isDaemon = true }
    }
    private val disconnectMonitors = ThreadPoolExecutor(4, 4, 0, TimeUnit.SECONDS, ArrayBlockingQueue(4)) { runnable ->
        Thread(runnable, "nexum-mobile-disconnect").apply { isDaemon = true }
    }
    private val ioDeadlines = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "nexum-mobile-io-deadline").apply { isDaemon = true }
    }

    fun start() {
        Thread({
            val listener = ServerSocket(COMPANION_PORT, 8, InetAddress.getByName("127.0.0.1"))
            while (!listener.isClosed) {
                val socket = listener.accept()
                try { workers.execute { serve(socket) } }
                catch (_: java.util.concurrent.RejectedExecutionException) { socket.close() }
            }
        }, "nexum-mobile-listener").apply { isDaemon = true; start() }
    }

    private fun serve(socket: Socket) {
        var requestId = ""
        val finished = AtomicBoolean(false)
        val hardDeadline = ioDeadlines.schedule({ socket.close() }, 35, TimeUnit.SECONDS)
        socket.use {
            try {
                socket.soTimeout = 5_000
                val stream = BufferedInputStream(socket.getInputStream())
                val request = readLine(stream).split(' ')
                if (request.size != 3 || request[0] != "POST" || request[2] != "HTTP/1.1") {
                    throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Only HTTP/1.1 POST requests are accepted.")
                }
                val headers = mutableMapOf<String, String>()
                var headerBytes = 0
                while (true) {
                    val line = readLine(stream)
                    headerBytes += line.length
                    if (headerBytes > 16_384) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Headers exceed their limit.")
                    if (line.isEmpty()) break
                    val separator = line.indexOf(':')
                    if (separator < 1) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "A header is invalid.")
                    val key = line.substring(0, separator).lowercase(java.util.Locale.ROOT)
                    if (headers.containsKey(key)) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Duplicate headers are not accepted.")
                    headers[key] = line.substring(separator + 1).trim()
                }
                if (headers.containsKey("transfer-encoding")) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Chunked requests are unavailable.")
                if (headers["content-type"]?.substringBefore(';')?.trim() != "application/json") {
                    throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Request content must be JSON.")
                }
                val length = headers["content-length"]?.toIntOrNull()
                    ?: throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Content length is required.")
                if (length !in 2..262_144) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Request body exceeds its limit.")
                val bytes = ByteArray(length)
                var offset = 0
                while (offset < length) {
                    val read = stream.read(bytes, offset, length - offset)
                    if (read < 0) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Request body is incomplete.")
                    offset += read
                }
                val body = JSONObject(String(bytes, StandardCharsets.UTF_8))
                requestId = body.optString("requestId")
                if (!requestId.matches(Regex("[A-Za-z0-9_-]{1,128}")) ||
                    body.optString("protocolVersion") != PROTOCOL_VERSION ||
                    body.optJSONObject("authorization")?.optString("operationId").isNullOrBlank()) {
                    throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Version, request ID and authorization context are required.")
                }
                val timeoutMs = body.optLong("timeoutMs", 0)
                if (timeoutMs !in 1..30_000) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Request timeout is invalid.")
                val path = request[1]
                if (!path.startsWith("/$PROTOCOL_VERSION/")) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "Protocol route is unavailable.", 404)
                val route = path.removePrefix("/$PROTOCOL_VERSION/")
                val guard = RequestGuard(timeoutMs)
                socket.soTimeout = 250
                disconnectMonitors.execute {
                    while (!finished.get()) {
                        try {
                            stream.read()
                            if (!finished.get()) guard.cancelled.set(true)
                            break
                        } catch (_: java.net.SocketTimeoutException) { /* Check the completion flag again. */ }
                        catch (_: Exception) { if (!finished.get()) guard.cancelled.set(true); break }
                    }
                }
                guard.assertPending()
                val result = if (route == "pair") {
                    val session = CompanionRuntime.pair(body.optString("pairingToken"))
                    JSONObject().put("sessionToken", session.token).put("sessionId", session.id)
                        .put("generation", CompanionRuntime.generation).put("idleTimeoutMs", SESSION_IDLE_MS)
                } else {
                    val auth = headers["authorization"] ?: ""
                    if (!auth.startsWith("Bearer ")) throw ProtocolFailure("MOBILE_COMPANION_PAIRING_REQUIRED", "Session authorization is required.", 401)
                    val token = auth.removePrefix("Bearer ")
                    if (route == "close") CompanionRuntime.closeToken(token)
                    else {
                        val session = CompanionRuntime.authenticate(token)
                        if (route == "media/download") {
                            val recordingId = (body.optJSONObject("input") ?: JSONObject()).getString("recordingId")
                            guard.assertPending()
                            val file = MediaRecordings.acquire(session, recordingId, socket)
                            try { respondRecording(socket, requestId, file, session, guard) }
                            finally { MediaRecordings.release(session.id, recordingId, socket) }
                            return@use
                        }
                        dispatch(route, session, body.optJSONObject("input") ?: JSONObject(), guard)
                    }
                }
                respond(socket, 200, JSONObject().put("protocolVersion", PROTOCOL_VERSION)
                    .put("requestId", requestId).put("result", result))
            } catch (error: ProtocolFailure) {
                respondError(socket, requestId, error)
            } catch (_: org.json.JSONException) {
                respondError(socket, requestId, ProtocolFailure("MOBILE_INVALID_REQUEST", "A request field is invalid."))
            } catch (_: java.net.SocketTimeoutException) {
                respondError(socket, requestId, ProtocolFailure("MOBILE_OPERATION_TIMEOUT", "Reading the request timed out.", 408))
            } catch (_: Exception) {
                respondError(socket, requestId, ProtocolFailure("MOBILE_COMPANION_FAILURE", "The device request failed.", 500, "unknown"))
            } finally {
                finished.set(true)
                hardDeadline.cancel(false)
            }
        }
    }

    private fun dispatch(route: String, session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject {
        guard.assertPending()
        if (route == "media/prepare") return MediaRecordings.prepare(CompanionRuntime.context, session, input)
        if (route == "media/status") return MediaRecordings.status(session.id, input.getString("recordingId"))
        if (route == "media/stop") return MediaRecordings.stop(session.id, input.getString("recordingId"))
        if (route == "media/discard") return MediaRecordings.discard(session.id, input.getString("recordingId"))
        if (route == "state/phone") {
            if (input.length() != 0) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Phone state accepts an empty input object.")
            return CompanionRuntime.onMain(guard.remainingMs(), guard = guard) { NativePhoneState.read(session, guard) }
        }
        if (route == "device") {
            val notificationComponent = android.content.ComponentName(CompanionRuntime.context, MobileNotificationListener::class.java).flattenToString()
            val notificationGranted = android.provider.Settings.Secure.getString(CompanionRuntime.context.contentResolver,
                "enabled_notification_listeners")?.split(':')?.contains(notificationComponent) == true
            val capabilities = mutableListOf("events.poll", "events.ack", "events.lease", "events.system", "media.prepare", "media.status", "media.download", "screen.phoneState", "sms.capabilities")
            capabilities.addAll(NativeDeviceControls.capabilities())
            if (CompanionRuntime.notificationListenerConnected) capabilities.add("events.notifications")
            if (CompanionRuntime.accessibility != null) capabilities.addAll(listOf("ui.tree", "actions.tapNode", "actions.type",
                "actions.clearInput", "actions.tap", "actions.swipe", "actions.longPress", "actions.doubleTap", "actions.scroll",
                "actions.global", "actions.inputCredential", "screen.screenshot"))
            return JSONObject().put("name", Build.MODEL).put("model", Build.MODEL)
                .put("osVersion", Build.VERSION.RELEASE).put("apiLevel", Build.VERSION.SDK_INT)
                .put("accessibilityEnabled", CompanionRuntime.accessibility != null)
                .put("permissions", JSONObject().put("accessibility", CompanionRuntime.accessibility != null)
                    .put("notificationAccess", notificationGranted)
                    .put("notificationListenerConnected", CompanionRuntime.notificationListenerConnected))
                .put("protocolVersion", PROTOCOL_VERSION).put("sessionCount", CompanionRuntime.sessionCount())
                .put("installationId", CompanionRuntime.installationId).put("eventStreamId", CompanionRuntime.eventStreamId())
                .put("controls", NativeDeviceControls.diagnostics())
                .put("media", MediaRecordings.diagnostics(CompanionRuntime.context))
                .put("capabilities", org.json.JSONArray(capabilities))
        }
        if (route == "events") {
            eventFields(input, setOf("sinceSequence", "streamId", "leaseId"))
            return CompanionRuntime.pollEvents(session, eventSequence(input, "sinceSequence", 0),
                eventString(input, "streamId"), eventString(input, "leaseId"), guard)
        }
        if (route == "events/ack") {
            eventFields(input, setOf("sequence", "streamId", "leaseId"))
            return CompanionRuntime.acknowledgeEvents(session, eventSequence(input, "sequence"),
                eventString(input, "streamId"), eventString(input, "leaseId"), guard)
        }
        if (route == "events/lease/claim") {
            eventFields(input, setOf("streamId", "claimId", "lookupOnly", "cancelIfAbsent"))
            return CompanionRuntime.claimEventLease(session, eventString(input, "streamId", true)!!,
                eventString(input, "claimId", true)!!, eventBoolean(input, "lookupOnly"),
                eventBoolean(input, "cancelIfAbsent"), guard)
        }
        if (route == "events/lease/renew" || route == "events/lease/release") {
            eventFields(input, setOf("streamId", "leaseId"))
            val streamId = eventString(input, "streamId", true)!!
            val leaseId = eventString(input, "leaseId", true)!!
            return if (route == "events/lease/renew") CompanionRuntime.renewEventLease(session, streamId, leaseId, guard)
                else CompanionRuntime.releaseEventLease(session, streamId, leaseId, guard)
        }
        NativeSmsGateway.handle(route, session, input, guard)?.let { return it }
        NativeSystemControls.handle(route, session, input, guard)?.let { return it }
        NativeDeviceControls.handle(route, session, input, guard)?.let { return it }
        val service = CompanionRuntime.accessibility
            ?: throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "Enable the Nexum Accessibility Service in Android Settings.", 403)
        return when (route) {
            "state", "ui" -> CompanionRuntime.onMain(guard.remainingMs(), guard = guard) { service.observe(session) }
            "actions" -> when (input.optString("type")) {
                "tap", "swipe", "longPress", "doubleTap", "scroll" -> service.gesture(session, input, guard.remainingMs(), guard)
                else -> CompanionRuntime.onMain(guard.remainingMs(), "unknown", guard) { service.action(session, input) }
            }
            "screenshot" -> service.screenshot(session, guard.remainingMs(), guard)
            else -> throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "The protocol route is unavailable.", 404)
        }
    }

    private fun eventFields(input: JSONObject, allowed: Set<String>) {
        if (input.keys().asSequence().any { it !in allowed }) {
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "The event request has unsupported fields.")
        }
    }

    private fun eventString(input: JSONObject, key: String, required: Boolean = false): String? {
        if (!input.has(key) && !required) return null
        val value = input.opt(key)
        if (value !is String || value.length != 36) {
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "Event identity fields must be canonical UUIDs.")
        }
        return value
    }

    private fun eventBoolean(input: JSONObject, key: String): Boolean {
        if (!input.has(key)) return false
        val value = input.opt(key)
        if (value !is Boolean) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Event flags must be booleans.")
        return value
    }

    private fun eventSequence(input: JSONObject, key: String, default: Long? = null): Long {
        if (!input.has(key) && default != null) return default
        val value = input.opt(key)
        if (value !is Number || !value.toDouble().isFinite() || value.toDouble() < 0 ||
            value.toDouble() > 9_007_199_254_740_991.0 || value.toDouble() != value.toLong().toDouble()) {
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "Event sequence must be a non-negative safe integer.")
        }
        return value.toLong()
    }

    private fun readLine(stream: BufferedInputStream): String {
        val bytes = ByteArrayOutputStream()
        while (true) {
            val value = stream.read()
            if (value < 0) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "HTTP headers are incomplete.")
            if (value == 10) break
            bytes.write(value)
            if (bytes.size() > 8192) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "HTTP line exceeds its limit.")
        }
        val line = bytes.toString(StandardCharsets.US_ASCII.name())
        if (!line.endsWith('\r')) throw ProtocolFailure("MOBILE_INVALID_REQUEST", "HTTP lines require CRLF.")
        return line.dropLast(1)
    }

    private fun respondError(socket: Socket, requestId: String, error: ProtocolFailure) {
        respond(socket, error.status, JSONObject().put("protocolVersion", PROTOCOL_VERSION)
            .put("requestId", requestId).put("error", JSONObject().put("code", error.code)
                .put("message", error.message).put("effect", error.effect).put("retryable", false)))
    }

    private fun respondRecording(socket: Socket, requestId: String, file: java.io.File,
        session: DeviceSession, guard: RequestGuard) {
        fun assertTransferActive() {
            guard.assertPending()
            CompanionRuntime.assertActive(session)
        }
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { stream ->
            val buffer = ByteArray(32 * 1024)
            while (true) {
                assertTransferActive()
                val count = stream.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        val hash = digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
        val header = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: ${file.length()}\r\n" +
            "X-Nexum-Request-Id: $requestId\r\nX-Nexum-Protocol: $PROTOCOL_VERSION\r\nX-Content-Sha256: $hash\r\n" +
            "Connection: close\r\nCache-Control: no-store\r\n\r\n"
        val output = socket.getOutputStream()
        assertTransferActive()
        output.write(header.toByteArray(StandardCharsets.US_ASCII))
        FileInputStream(file).use { stream ->
            val buffer = ByteArray(32 * 1024)
            while (true) {
                assertTransferActive()
                val count = stream.read(buffer)
                if (count < 0) break
                assertTransferActive()
                output.write(buffer, 0, count)
            }
        }
        assertTransferActive()
        output.flush()
    }

    private fun respond(socket: Socket, status: Int, body: JSONObject) {
        try {
            val bytes = body.toString().toByteArray(StandardCharsets.UTF_8)
            val header = "HTTP/1.1 $status Response\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n"
            socket.getOutputStream().apply {
                write(header.toByteArray(StandardCharsets.US_ASCII))
                write(bytes)
                flush()
            }
        } catch (_: Exception) { /* A disconnected peer cannot receive a response. */ }
    }
}
