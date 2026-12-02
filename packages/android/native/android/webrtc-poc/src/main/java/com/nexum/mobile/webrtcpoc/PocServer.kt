package com.nexum.mobile.webrtcpoc

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal class PocFailure(val code: String, override val message: String) : RuntimeException(message)

/** A finite POC signaling plane. Media uses the negotiated ICE connection. */
internal class PocServer {
    private val workers = ThreadPoolExecutor(3, 3, 0, TimeUnit.SECONDS, ArrayBlockingQueue(3)) { task ->
        Thread(task, "nexum-webrtc-http").apply { isDaemon = true }
    }
    private val deadlines = Executors.newSingleThreadScheduledExecutor { task -> Thread(task, "nexum-webrtc-http-deadline").apply { isDaemon = true } }

    fun start() {
        Thread({
            val listener = ServerSocket(18766, 4, InetAddress.getByName("127.0.0.1"))
            while (!listener.isClosed) {
                val socket = listener.accept()
                try { workers.execute { serve(socket) } }
                catch (_: java.util.concurrent.RejectedExecutionException) { socket.close() }
            }
        }, "nexum-webrtc-signaling").apply { isDaemon = true; start() }
    }

    private fun serve(socket: Socket) {
        val lifetime = deadlines.schedule({ socket.close() }, 30, TimeUnit.SECONDS)
        socket.use {
            try {
                socket.soTimeout = 5_000
                val stream = BufferedInputStream(socket.getInputStream())
                val request = line(stream).split(' ')
                if (request.size != 3 || request[0] != "POST" || request[2] != "HTTP/1.1" ||
                    request[1] !in setOf("/start", "/answer", "/stats", "/stop")) throw PocFailure("POC_INVALID_REQUEST", "Unsupported signaling request")
                val headers = mutableMapOf<String, String>()
                var bytes = 0
                while (true) {
                    val value = line(stream)
                    bytes += value.length
                    if (bytes > 16_384) throw PocFailure("POC_INVALID_REQUEST", "Headers exceed their limit")
                    if (value.isEmpty()) break
                    val separator = value.indexOf(':')
                    if (separator < 1) throw PocFailure("POC_INVALID_REQUEST", "Malformed header")
                    val key = value.substring(0, separator).lowercase(java.util.Locale.ROOT)
                    if (headers.put(key, value.substring(separator + 1).trim()) != null) throw PocFailure("POC_INVALID_REQUEST", "Duplicate header")
                }
                if (headers.containsKey("transfer-encoding") || headers["content-type"]?.substringBefore(';') != "application/json") {
                    throw PocFailure("POC_INVALID_REQUEST", "A fixed-length JSON body is required")
                }
                val length = headers["content-length"]?.toIntOrNull() ?: 0
                if (length !in 2..262_144) throw PocFailure("POC_INVALID_REQUEST", "Invalid body size")
                val body = ByteArray(length)
                var offset = 0
                while (offset < length) {
                    val received = stream.read(body, offset, length - offset)
                    if (received < 0) throw PocFailure("POC_INVALID_REQUEST", "Incomplete request")
                    offset += received
                }
                val input = JSONObject(String(body, StandardCharsets.UTF_8))
                PocRuntime.authenticate(input.getString("token"))
                val result = when (request[1]) {
                    "/start" -> PocRuntime.start(input)
                    "/answer" -> PocRuntime.answer(input)
                    "/stats" -> PocRuntime.stats(input.getString("token"))
                    else -> PocRuntime.stop(input.getString("token"))
                }
                respond(socket, 200, result)
            } catch (error: PocFailure) {
                respond(socket, 400, JSONObject().put("error", JSONObject().put("code", error.code).put("message", error.message)))
            } catch (_: Exception) {
                respond(socket, 500, JSONObject().put("error", JSONObject().put("code", "POC_REQUEST_FAILED").put("message", "The WebRTC POC request failed")))
            } finally { lifetime.cancel(false) }
        }
    }

    private fun line(stream: BufferedInputStream): String {
        val output = ByteArrayOutputStream()
        while (true) {
            val value = stream.read()
            if (value < 0) throw PocFailure("POC_INVALID_REQUEST", "Incomplete headers")
            if (value == 10) break
            if (output.size() >= 8192) throw PocFailure("POC_INVALID_REQUEST", "Header line exceeds its limit")
            output.write(value)
        }
        val value = output.toString(StandardCharsets.US_ASCII.name())
        if (!value.endsWith('\r')) throw PocFailure("POC_INVALID_REQUEST", "CRLF is required")
        return value.dropLast(1)
    }

    private fun respond(socket: Socket, status: Int, body: JSONObject) {
        runCatching {
            val bytes = body.toString().toByteArray(StandardCharsets.UTF_8)
            val header = "HTTP/1.1 $status Response\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n"
            socket.getOutputStream().apply { write(header.toByteArray(StandardCharsets.US_ASCII)); write(bytes); flush() }
        }
    }
}
