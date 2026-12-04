package com.nexum.mobile.companion

import android.Manifest
import android.app.Activity
import android.app.KeyguardManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.net.Uri
import android.os.CancellationSignal
import android.os.SystemClock
import android.provider.Telephony
import android.telephony.SmsManager
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal object NativeSmsActions {
    private class Request(val session: DeviceSession, val operation: String, val action: String,
        val nonce: String, val digest: String, val gate: NativeSmsApprovalGate,
        val fields: Map<String, String>, val parts: ArrayList<String>) {
        var cancellation: CancellationSignal? = null
        override fun toString() = "NexumSmsRequest(redacted)"
    }
    private val pending = mutableMapOf<String, Request>()
    private class ReadTask(val request: Request, val guard: RequestGuard) {
        val signal = CancellationSignal()
        val cancelRequested = AtomicBoolean(false)
        val readerDone = CountDownLatch(1)
        val joined = CountDownLatch(2)
    }
    private class Consumption(val result: JSONObject? = null, val read: ReadTask? = null)
    private val reads = mutableMapOf<String, ReadTask>()
    private var journal: NativeSmsJournal? = null
    private var shown: String? = null
    @Volatile private var protectionReady = false

    /** Root installs this only after every own observation/action/media/ADB guard is wired. */
    fun installAutomationProtection() { protectionReady = true }

    fun confirmationCapabilities(context: Context): JSONObject {
        val secure = context.getSystemService(KeyguardManager::class.java)?.isDeviceSecure == true
        val authenticators = BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL
        val available = try {
            secure && context.checkSelfPermission(Manifest.permission.USE_BIOMETRIC) == PackageManager.PERMISSION_GRANTED &&
                context.getSystemService(BiometricManager::class.java)?.canAuthenticate(authenticators) == BiometricManager.BIOMETRIC_SUCCESS
        } catch (_: RuntimeException) { false }
        return JSONObject().put("mode", "android-device-auth").put("deviceSecure", secure)
            .put("authenticatorStatus", if (available) "available" else "unavailable")
            .put("automationProtectionReady", protectionReady)
    }

    @Synchronized private fun store(): NativeSmsJournal {
        return journal ?: NativeSmsJournal(CompanionRuntime.context).also { it.retireInterrupted(); journal = it }
    }

    @Synchronized fun protectionState(): JSONObject {
        expire()
        val blocked = shown != null || pending.values.any { it.gate.state() in setOf("prepared", "authenticating", "approved") }
        return JSONObject().put("blocked", blocked).put("reason", if (blocked) "sms_device_confirmation" else JSONObject.NULL)
    }

    fun assertAutomationAllowed() {
        if (protectionState().getBoolean("blocked")) throw ProtocolFailure("MOBILE_USER_TAKEOVER_REQUIRED", "Complete or cancel the current device-local SMS confirmation before automation.", 409)
    }

    @Synchronized fun gatewayChanged(change: () -> Unit) {
        change()
        pending.values.toList().forEach { cancelRequest(it) }
        reads.values.forEach { it.cancelRequested.set(true) }
    }

    @Synchronized fun closeSession(sessionId: String) {
        pending.values.filter { it.session.id == sessionId }.toList().forEach { cancelRequest(it) }
        reads.values.filter { it.request.session.id == sessionId }.forEach { it.cancelRequested.set(true) }
        val previewOwned = shown?.let { store().find(it)?.optString("sessionId") == sessionId } == true
        if (previewOwned || reads.values.any { it.request.session.id == sessionId })
            throw ProtocolFailure("MOBILE_SMS_CLEANUP_PENDING", "The owned SMS confirmation or read is still closing.", 409, "unknown")
    }

    private fun fields(input: JSONObject, names: Set<String>) {
        if (input.keys().asSequence().any { it !in names }) throw ProtocolFailure("MOBILE_INVALID_INPUT", "The SMS request has unsupported fields.")
    }
    private fun string(input: JSONObject, name: String): String {
        val value = input.opt(name)
        if (value !is String) throw ProtocolFailure("MOBILE_INVALID_INPUT", "A required SMS request field is invalid.")
        return value
    }
    private fun nonce(input: JSONObject): String = string(input, "nonce").also {
        if (!it.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")))
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "The SMS operation identity is invalid.")
    }
    private fun integer(input: JSONObject, name: String, minimum: Long, maximum: Long): Long {
        val value = input.opt(name)
        if (value !is Number || value.toDouble() != value.toLong().toDouble() || value.toLong() !in minimum..maximum)
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "A numeric SMS request field is invalid.")
        return value.toLong()
    }
    private fun messageId(value: String): String {
        if (!value.matches(Regex("[1-9][0-9]{0,18}")) || value.toLongOrNull() == null)
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "The SMS message identifier is invalid.")
        return value
    }
    private fun validUnicode(value: String): Boolean {
        var index = 0
        while (index < value.length) {
            val unit = value[index]
            if (Character.isHighSurrogate(unit)) {
                if (index + 1 >= value.length || !Character.isLowSurrogate(value[index + 1])) return false
                index += 2
            } else { if (Character.isLowSurrogate(unit)) return false; index++ }
        }
        return true
    }
    private fun digest(values: List<String>): String {
        val hash = MessageDigest.getInstance("SHA-256")
        hash.update("nexum-sms-action/v1\u0000".toByteArray(Charsets.UTF_8))
        values.forEach { value ->
            val bytes = value.toByteArray(Charsets.UTF_8)
            hash.update("${bytes.size}:".toByteArray(Charsets.UTF_8)); hash.update(bytes)
        }
        return hash.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
    }
    private fun requireReady(action: String, subscription: Int? = null): JSONObject {
        val context = CompanionRuntime.context
        val cap = NativeSmsGateway.inspect(context)
        if (cap.getJSONObject("hardware").opt("messaging") != true)
            throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "This Android device has no confirmed SMS messaging capability.", 409)
        if (!cap.getBoolean("gatewayEnabled")) throw ProtocolFailure("MOBILE_SMS_GATEWAY_DISABLED", "Enable the SMS gateway locally in Nexum Link.", 403)
        val permission = cap.getJSONObject("permissions")
        if (!permission.getBoolean(if (action == "send") "send" else "read"))
            throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "The current Android SMS permission is unavailable.", 403)
        val confirmation = cap.getJSONObject("confirmation")
        if (!confirmation.getBoolean("deviceSecure") || confirmation.getString("authenticatorStatus") != "available")
            throw ProtocolFailure("MOBILE_SMS_CONFIRMATION_UNAVAILABLE", "This device needs an existing secure lock and an available strong biometric or device credential.", 409)
        if (!confirmation.getBoolean("automationProtectionReady"))
            throw ProtocolFailure("MOBILE_SMS_CONFIRMATION_UNAVAILABLE", "The SMS confirmation automation guards are not installed.", 409)
        if (action == "send") {
            val subscriptions = cap.getJSONObject("subscriptions")
            if (subscriptions.getString("status") != "available") throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "Active SMS subscriptions cannot currently be inspected.", 403)
            val items = subscriptions.getJSONArray("items")
            if (subscription == null || (0 until items.length()).none { items.getJSONObject(it).getInt("id") == subscription })
                throw ProtocolFailure("MOBILE_SMS_SUBSCRIPTION_UNAVAILABLE", "Select an actual visible active SMS subscription.", 409)
        }
        return cap
    }

    fun handle(route: String, session: DeviceSession, input: JSONObject, guard: RequestGuard, operationId: String?): JSONObject? {
        if (route !in setOf("sms/prepare", "sms/operation/status", "sms/consume", "sms/cancel", "sms/status", "sms/guard")) return null
        if (route == "sms/consume") {
            val plan = CompanionRuntime.withActiveSession(session) {
                guard.assertPending()
                synchronized(this) {
                    expire()
                    requireOperation(operationId)
                    consume(session, operationId!!, input, guard)
                }
            }
            // A provider query is cancellable external I/O. It must not hold the session or SMS
            // arbitration monitor, otherwise cancel/close cannot reach its CancellationSignal.
            return plan.result ?: read(plan.read!!)
        }
        return CompanionRuntime.withActiveSession(session) {
            guard.assertPending()
            synchronized(this) {
                expire()
                if (route == "sms/guard") { fields(input, emptySet()); return@synchronized protectionState() }
                if (route == "sms/status") {
                    fields(input, setOf("messageId"))
                    val id = string(input, "messageId")
                    if (!id.matches(Regex("[0-9a-f-]{36}"))) throw ProtocolFailure("MOBILE_INVALID_INPUT", "The SMS receipt identity is invalid.")
                    return@synchronized store().publicStatus(id) ?: throw ProtocolFailure("MOBILE_SMS_OPERATION_UNAVAILABLE", "The SMS receipt is unavailable.", 404)
                }
                requireOperation(operationId)
                when (route) {
                    "sms/prepare" -> prepare(session, operationId!!, input, guard)
                    "sms/cancel" -> cancel(session, operationId!!, input)
                    else -> operationStatus(session, operationId!!, input)
                }
            }
        }
    }

    private fun requireOperation(operationId: String?) {
        if (operationId == null || !operationId.matches(Regex("[A-Za-z0-9_-]{1,128}")))
            throw ProtocolFailure("MOBILE_INVALID_REQUEST", "A current SMS invocation identity is required.")
    }

    private fun prepare(session: DeviceSession, operation: String, input: JSONObject, guard: RequestGuard): JSONObject {
        val action = string(input, "action")
        if (action !in setOf("send", "list", "get")) throw ProtocolFailure("MOBILE_INVALID_INPUT", "The SMS action is unavailable.")
        val common = setOf("nonce", "action", "ttlMs", "digest")
        fields(input, common + when (action) { "send" -> setOf("recipient", "message", "subscriptionId", "deliveryReport"); "list" -> setOf("box", "limit", "beforeId"); else -> setOf("messageId") })
        val id = nonce(input)
        val expectedDigest = string(input, "digest")
        if (!expectedDigest.matches(Regex("[0-9a-f]{64}"))) throw ProtocolFailure("MOBILE_INVALID_INPUT", "The SMS action digest is invalid.")
        val ttl = integer(input, "ttlMs", 1, 120_000)
        val values = mutableMapOf<String, String>()
        val parts = arrayListOf<String>()
        val hashValues = mutableListOf(action)
        when (action) {
            "send" -> {
                val subscription = integer(input, "subscriptionId", 0, Int.MAX_VALUE.toLong()).toInt()
                requireReady(action, subscription)
                val recipient = string(input, "recipient")
                val body = string(input, "message")
                val delivery = input.opt("deliveryReport")
                if (!recipient.matches(Regex("\\+[1-9][0-9]{1,14}")) || body.isEmpty() || body.length > 4096 || body.contains('\u0000') || !validUnicode(body) || delivery !is Boolean)
                    throw ProtocolFailure("MOBILE_INVALID_INPUT", "The private SMS send fields are invalid.")
                @Suppress("DEPRECATION")
                val manager = SmsManager.getSmsManagerForSubscriptionId(subscription)
                parts.addAll(manager.divideMessage(body))
                if (parts.isEmpty() || parts.size > 10) throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "The approved SMS may contain at most ten actual message parts.", 413)
                values.putAll(mapOf("subscriptionId" to subscription.toString(), "recipient" to recipient, "message" to body, "deliveryReport" to delivery.toString()))
                hashValues.addAll(listOf(subscription.toString(), recipient, body, delivery.toString()))
            }
            "list" -> {
                requireReady(action)
                val box = string(input, "box")
                val limit = integer(input, "limit", 1, 50).toString()
                if (box !in setOf("inbox", "sent", "draft", "all")) throw ProtocolFailure("MOBILE_INVALID_INPUT", "The SMS mailbox is invalid.")
                val before = if (input.has("beforeId")) messageId(string(input, "beforeId")) else ""
                values.putAll(mapOf("box" to box, "limit" to limit, "beforeId" to before)); hashValues.addAll(listOf(box, limit, before))
            }
            else -> {
                requireReady(action)
                val selected = messageId(string(input, "messageId")); values["messageId"] = selected; hashValues.add(selected)
            }
        }
        val fixedDigest = digest(hashValues)
        if (!MessageDigest.isEqual(fixedDigest.toByteArray(), expectedDigest.toByteArray())) throw ProtocolFailure("MOBILE_INVALID_INPUT", "The private SMS action does not match its digest.")
        val prior = store().find(id)
        if (prior != null) {
            if (prior.getString("sessionId") != session.id || prior.getString("operationId") != operation ||
                prior.getString("digest") != expectedDigest || prior.getString("action") != action)
                throw ProtocolFailure("MOBILE_SMS_OPERATION_CONFLICT", "The SMS operation identity is already bound.", 409)
            return statusResult(prior, pending[id])
        }
        if (pending.values.any { it.gate.state() in setOf("prepared", "authenticating", "approved") })
            throw ProtocolFailure("MOBILE_DEVICE_BUSY", "Another SMS operation is waiting for device-local confirmation.", 409)
        guard.assertPending()
        store().create(id, session.id, operation, fixedDigest, action, "prepared", parts.size)
        val request = Request(session, operation, action, id, fixedDigest,
            NativeSmsApprovalGate(id, session.id, operation, fixedDigest, SystemClock.elapsedRealtime() + ttl, SystemClock::elapsedRealtime), values.toMap(), parts)
        pending[id] = request
        CompanionRuntime.main.postDelayed({ synchronized(this) { expire() } }, ttl)
        return statusResult(store().find(id)!!, request)
    }

    private fun statusResult(row: JSONObject, request: Request?): JSONObject = JSONObject()
        .put("nonce", row.getString("nonce")).put("action", row.getString("action"))
        .put("state", request?.gate?.state() ?: row.getString("state"))
        .put("expiresInMs", request?.gate?.remainingMs() ?: 0).apply {
            if (row.getString("action") == "send") put("partCount", row.getInt("partCount"))
        }
    private fun owned(session: DeviceSession, operation: String, id: String): JSONObject {
        val row = store().find(id) ?: throw ProtocolFailure("MOBILE_SMS_OPERATION_UNAVAILABLE", "The SMS operation is unavailable.", 404)
        if (row.getString("sessionId") != session.id || row.getString("operationId") != operation)
            throw ProtocolFailure("MOBILE_SMS_OPERATION_UNAVAILABLE", "The SMS operation does not belong to this invocation.", 403)
        return row
    }
    private fun operationStatus(session: DeviceSession, operation: String, input: JSONObject): JSONObject {
        fields(input, setOf("nonce")); val id = nonce(input)
        return statusResult(owned(session, operation, id), pending[id])
    }
    private fun cancel(session: DeviceSession, operation: String, input: JSONObject): JSONObject {
        fields(input, setOf("nonce")); val id = nonce(input)
        var row = store().find(id)
        if (row == null) {
            store().create(id, session.id, operation, "", "cancel", "cancelled")
            row = store().find(id)!!
        } else {
            owned(session, operation, id)
            pending[id]?.let { cancelRequest(it) }
            row = store().find(id)!!
        }
        val state = row.getString("state")
        reads[id]?.cancelRequested?.set(true)
        if (shown == id || reads.containsKey(id))
            throw ProtocolFailure("MOBILE_SMS_CLEANUP_PENDING", "The owned SMS confirmation or read is still closing.", 409, "unknown")
        return JSONObject().put("nonce", id).put("state", state)
            .put("dispatchCommitted", state in setOf("dispatch_committed", "unknown", "sent", "failed", "delivery_report_received", "completed"))
    }
    private fun cancelRequest(request: Request) {
        val phase = request.gate.cancel()
        if (phase in setOf("cancelled", "expired")) {
            store().transition(request.nonce, phase)
            val cancellation = request.cancellation
            request.cancellation = null
            pending.remove(request.nonce)
            // The durable fence wins under our monitor. Binder cancellation is actual external
            // I/O and may finish later; previewClosed/reads keep closure unconfirmed meanwhile.
            if (cancellation != null) CompanionRuntime.main.post { cancellation.cancel() }
        }
    }
    private fun expire() {
        pending.values.toList().filter { it.session.closed || it.gate.state() == "expired" }.forEach { cancelRequest(it) }
    }

    private fun consume(session: DeviceSession, operation: String, input: JSONObject, guard: RequestGuard): Consumption {
        fields(input, setOf("nonce", "digest")); val id = nonce(input)
        val expectedDigest = string(input, "digest")
        val row = owned(session, operation, id)
        if (row.getString("digest") != expectedDigest) throw ProtocolFailure("MOBILE_SMS_OPERATION_CONFLICT", "The SMS digest does not match this invocation.", 409)
        val request = pending[id]
        if (request == null) {
            val status = store().publicStatus(id)!!
            return Consumption(result = status.put("nonce", id).put("effect", if (status.getBoolean("dispatchCommitted")) "unknown" else "no_effect"))
        }
        requireReady(request.action, request.fields["subscriptionId"]?.toInt())
        if (request.action != "send" && reads.isNotEmpty())
            throw ProtocolFailure("MOBILE_DEVICE_BUSY", "An owned SMS read is still active or closing.", 409)
        guard.assertPending()
        if (!request.gate.commit(session.id, operation, expectedDigest) { store().transition(id, "dispatch_committed") })
            throw ProtocolFailure("MOBILE_SMS_CONFIRMATION_REQUIRED", "This exact SMS operation needs a fresh device-local confirmation.", 403)
        pending.remove(id)
        val cancellation = request.cancellation
        request.cancellation = null
        if (cancellation != null) CompanionRuntime.main.post { cancellation.cancel() }
        return if (request.action == "send") Consumption(result = dispatch(request))
        else ReadTask(request, guard).also { reads[id] = it }.let { Consumption(read = it) }
    }

    private fun dispatch(request: Request): JSONObject {
        val context = CompanionRuntime.context
        val sent = arrayListOf<PendingIntent>()
        val delivered = arrayListOf<PendingIntent>()
        try {
            request.parts.indices.forEach { part ->
                fun callback(kind: String) = PendingIntent.getBroadcast(context, 0,
                    Intent(context, NativeSmsStatusReceiver::class.java).setAction("com.nexum.mobile.companion.SMS_RESULT")
                        .setData(Uri.parse("nexum-sms://$kind/${request.nonce}/$part")), PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE)
                sent.add(callback("sent"))
                if (request.fields["deliveryReport"] == "true") delivered.add(callback("delivery"))
            }
            @Suppress("DEPRECATION")
            val manager = SmsManager.getSmsManagerForSubscriptionId(request.fields.getValue("subscriptionId").toInt())
            if (request.parts.size == 1) manager.sendTextMessage(request.fields.getValue("recipient"), null, request.parts[0], sent[0], delivered.firstOrNull())
            else manager.sendMultipartTextMessage(request.fields.getValue("recipient"), null, request.parts, sent, delivered.takeIf { it.isNotEmpty() })
        } catch (_: Exception) {
            sent.forEach { it.cancel() }; delivered.forEach { it.cancel() }
            store().transition(request.nonce, "unknown")
            throw ProtocolFailure("MOBILE_SMS_DISPATCH_UNKNOWN", "The SMS dispatch result is unknown. Inspect its receipt before another action.", 409, "unknown")
        }
        return store().publicStatus(request.nonce)!!.put("nonce", request.nonce).put("effect", "unknown")
    }

    private fun read(task: ReadTask): JSONObject {
        val request = task.request
        val guard = task.guard
        val context = CompanionRuntime.context
        val messages = JSONArray()
        val box = request.fields["box"] ?: "all"
        val limit = request.fields["limit"]?.toInt() ?: 1
        val base = when (box) { "inbox" -> Telephony.Sms.Inbox.CONTENT_URI; "sent" -> Telephony.Sms.Sent.CONTENT_URI; "draft" -> Telephony.Sms.Draft.CONTENT_URI; else -> Telephony.Sms.CONTENT_URI }
        val id = request.fields["messageId"]
        val uri = if (id == null) base else Uri.withAppendedPath(Telephony.Sms.CONTENT_URI, id)
        val before = request.fields["beforeId"]?.takeIf { it.isNotEmpty() }
        val watcher = Thread({
            try {
                while (!task.readerDone.await(25, TimeUnit.MILLISECONDS)) {
                    val stopped = task.cancelRequested.get() || request.session.closed ||
                        try { guard.assertPending(); false } catch (_: ProtocolFailure) { true }
                    if (stopped) {
                        task.cancelRequested.set(true)
                        task.signal.cancel()
                        break
                    }
                }
            } catch (_: InterruptedException) {
                task.cancelRequested.set(true)
                task.signal.cancel()
                Thread.currentThread().interrupt()
            } catch (_: RuntimeException) {
                // A failed provider cancellation leaves the read registered until its actual
                // worker returns. It never turns an unjoined read into a close proof.
                task.cancelRequested.set(true)
            } finally { finishReadParticipant(task) }
        }, "nexum-sms-read-cancellation").apply { isDaemon = true }
        var watcherStarted = false
        try {
            watcher.start()
            watcherStarted = true
            assertReadPending(task)
            // Strictly generated SQL limit; no model-controlled SQL or fallback unbounded query.
            context.contentResolver.query(uri, arrayOf("_id", "type", "date", "read", "address", "body"),
                if (before == null) null else "_id < ?", if (before == null) null else arrayOf(before), "_id DESC LIMIT $limit", task.signal)?.use { cursor ->
                while (cursor.moveToNext()) {
                    assertReadPending(task)
                    if (messages.length() >= limit) throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "The SMS provider exceeded the approved read limit.", 413)
                    val selected = cursor.getLong(0)
                    val date = cursor.getLong(2)
                    val address = if (cursor.isNull(4)) null else cursor.getString(4)
                    val body = if (cursor.isNull(5)) null else cursor.getString(5)
                    if (selected <= 0 || date < 0 || date > 9_007_199_254_740_991L ||
                        (id != null && id != selected.toString()) || (before != null && selected >= before.toLong()) ||
                        (address != null && (address.length > 256 || !validUnicode(address))) ||
                        (body != null && (body.length > 16_384 || !validUnicode(body))))
                        throw ProtocolFailure("MOBILE_SMS_PROVIDER_UNAVAILABLE", "The SMS provider returned data outside the approved bounded format.", 409)
                    val type = when (cursor.getInt(1)) { 1 -> "inbox"; 2 -> "sent"; 3 -> "draft"; 4 -> "outbox"; 5 -> "failed"; 6 -> "queued"; else -> "unknown" }
                    if (box != "all" && type != box) throw ProtocolFailure("MOBILE_SMS_PROVIDER_UNAVAILABLE", "The SMS provider returned an unexpected mailbox.", 409)
                    messages.put(JSONObject().put("id", selected.toString()).put("box", type).put("date", date).put("read", cursor.getInt(3) != 0)
                        .put("address", address ?: JSONObject.NULL).put("body", body ?: JSONObject.NULL))
                    if (messages.toString().toByteArray(Charsets.UTF_8).size > 256 * 1024)
                        throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "The approved SMS result exceeds its byte limit.", 413)
                }
            } ?: throw ProtocolFailure("MOBILE_SMS_PROVIDER_UNAVAILABLE", "The SMS provider did not return a bounded cursor.", 409)
            assertReadPending(task)
            val next = if (request.action == "list" && messages.length() == limit) messages.getJSONObject(messages.length() - 1).getString("id") else null
            val result = JSONObject().put("schemaVersion", 1).put("messages", messages).put("nextBeforeId", next ?: JSONObject.NULL)
            if (result.toString().toByteArray(Charsets.UTF_8).size > 256 * 1024) throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "The approved SMS result exceeds its byte limit.", 413)
            val response = JSONObject().put("nonce", request.nonce).put("action", request.action).put("state", "completed").put("dispatchCommitted", true).put("result", result)
            return CompanionRuntime.withActiveSession(request.session) {
                synchronized(this) {
                    // The private query and serialization are outside all session/SMS locks.
                    // Commit delivery only while the same session, gateway and read permission
                    // remain current; cancellation that already won cannot return this content.
                    assertReadPending(task)
                    requireReady(request.action)
                    assertReadPending(task)
                    store().transition(request.nonce, "completed")
                    response
                }
            }
        } catch (failure: ProtocolFailure) {
            store().transition(request.nonce, "unknown")
            throw ProtocolFailure(failure.code, failure.message, failure.status, "unknown")
        } catch (_: Exception) {
            store().transition(request.nonce, "unknown")
            throw ProtocolFailure("MOBILE_SMS_PROVIDER_UNAVAILABLE", "The approved SMS read did not complete. No automatic query retry is permitted.", 409, "unknown")
        } finally {
            task.readerDone.countDown()
            finishReadParticipant(task)
            if (!watcherStarted) finishReadParticipant(task)
        }
    }

    private fun assertReadPending(task: ReadTask) {
        if (task.cancelRequested.get() || task.request.session.closed)
            throw ProtocolFailure("MOBILE_OPERATION_CANCELLED", "The approved SMS read was cancelled.", 409, "unknown")
        task.guard.assertPending()
    }

    private fun finishReadParticipant(task: ReadTask) {
        task.joined.countDown()
        if (task.joined.count == 0L) synchronized(this) {
            if (reads[task.request.nonce] === task) reads.remove(task.request.nonce)
        }
    }

    @Synchronized fun pendingNonce(): String? { expire(); return pending.values.firstOrNull { it.gate.state() == "prepared" }?.nonce }
    @Synchronized fun showPreview(id: String): String? {
        expire()
        val request = pending[id] ?: return null
        if (request.gate.state() != "prepared") return null
        shown = id
        return if (request.action == "send") "向 ${request.fields.getValue("recipient")} 发送短信\n订阅 ${request.fields.getValue("subscriptionId")}；共 ${request.parts.size} 个短信分段\n\n${request.fields.getValue("message")}"
        else if (request.action == "get") "读取短信 ${request.fields.getValue("messageId")} 的号码与正文，作为私密文件交付当前调用。"
        else "读取 ${request.fields.getValue("box")} 邮箱中最多 ${request.fields.getValue("limit")} 条短信的号码与正文，作为私密文件交付当前调用。\n游标：${request.fields.getValue("beforeId").ifEmpty { "最新" }}"
    }
    @Synchronized fun beginAuthentication(id: String, cancellation: CancellationSignal): Boolean {
        expire(); val request = pending[id] ?: return false
        if (request.session.closed || !request.gate.beginAuthentication()) return false
        request.cancellation = cancellation
        store().transition(id, "authenticating")
        return true
    }
    @Synchronized fun authenticated(id: String): Boolean {
        expire(); val request = pending[id] ?: return false
        if (request.session.closed || !request.gate.authenticated()) return false
        store().transition(id, "approved"); return true
    }
    @Synchronized fun localCancel(id: String) { pending[id]?.let { cancelRequest(it) } }
    @Synchronized fun previewClosed(id: String) { if (shown == id) shown = null; localCancel(id) }
    @Synchronized fun uiState(id: String): String { expire(); return pending[id]?.gate?.state() ?: "closed" }

    @Synchronized fun result(context: Context, intent: Intent, resultCode: Int) {
        val uri = intent.data ?: return
        if (intent.action != "com.nexum.mobile.companion.SMS_RESULT" || uri.scheme != "nexum-sms" || uri.host !in setOf("sent", "delivery") || uri.pathSegments.size != 2) return
        val id = uri.pathSegments[0]; val part = uri.pathSegments[1].toIntOrNull() ?: return
        if (!id.matches(Regex("[0-9a-f-]{36}")) || part !in 0..9) return
        val state = store().callback(id, part, resultCode, uri.host == "delivery") ?: return
        CompanionRuntime.event("sms.sendStateChanged", JSONObject().put("messageId", id).put("state", state.getString("state"))
            .put("partCount", state.getInt("partCount")).put("sentPartCount", state.getInt("sentPartCount"))
            .put("failedPartCount", state.getInt("failedPartCount")).put("deliveryReportCount", state.getInt("deliveryReportCount")))
    }
}

class NativeSmsStatusReceiver : android.content.BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) { NativeSmsActions.result(context, intent, resultCode) }
}
