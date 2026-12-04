package com.nexum.mobile.companion

import android.app.AlarmManager
import android.app.Application
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.os.Build
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject

/** Android only schedules opaque metadata ticks. Rules, prompts and execution remain in Node. */
internal object NativeTriggerTimers {
    const val ACTION_FIRE = "com.nexum.mobile.companion.TRIGGER_TIMER"
    private const val TABLE = "nexum_trigger_timers_v1"
    private const val MAX_ACTIVE = 8
    private const val MAX_IDENTITIES = 64
    private const val DAY = 86_400_000L
    private const val MAX_HORIZON = 7 * DAY
    private const val MIN_REPEAT = 60_000L
    private const val RETRY_DELAY = 60_000L
    private const val MAX_SAFE = 9_007_199_254_740_991L
    private val routes = setOf("triggers/timers/capabilities", "triggers/timers/put",
        "triggers/timers/get", "triggers/timers/list", "triggers/timers/cancel")
    private val states = setOf("scheduled", "blocked", "completed", "cancelled", "expired")
    private val reasons = setOf("timer_expired", "registration_cancelled", "exact_alarm_permission_required",
        "alarm_service_unavailable", "alarm_registration_denied", "alarm_registration_unconfirmed",
        "timer_delivery_uncommitted_expired", "alarm_cancellation_unconfirmed")
    private lateinit var context: Context
    private lateinit var journal: DeviceEventStore
    private var ready = false
    private var startupFailure: String? = null

    private data class Config(
        val timerId: String, val sourceId: String, val ruleId: String, val revision: Long,
        val generation: String, val at: Long, val repeatEveryMs: Long?, val expiresAt: Long, val exact: Boolean
    ) {
        fun json() = JSONObject().put("timerId", timerId).put("sourceId", sourceId)
            .put("ruleId", ruleId).put("revision", revision).put("generation", generation).put("at", at)
            .put("repeatEveryMs", repeatEveryMs ?: JSONObject.NULL).put("expiresAt", expiresAt).put("exact", exact)
    }
    private data class Record(
        val timerId: String, val sourceId: String, val generation: String,
        val state: String, val config: Config?, val nextAt: Long, val updatedAt: Long, val reason: String?
    )

    /** Call on Application main thread after the actual journal has been constructed. */
    fun start(application: Application, eventStore: DeviceEventStore) {
        requireMain()
        if (ready) {
            check(journal === eventStore)
            return
        }
        context = application.applicationContext
        journal = eventStore
        try {
            synchronized(journal) {
                val db = journal.writableDatabase
                db.execSQL("CREATE TABLE IF NOT EXISTS $TABLE (timer_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, generation TEXT NOT NULL, state TEXT NOT NULL, config_json TEXT, next_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, reason TEXT)")
                db.execSQL("CREATE INDEX IF NOT EXISTS nexum_trigger_timer_sources_v1 ON $TABLE(source_id)")
                val columns = db.rawQuery("PRAGMA table_info($TABLE)", null).use { cursor ->
                    buildList { while (cursor.moveToNext()) add(cursor.getString(cursor.getColumnIndexOrThrow("name"))) }
                }
                if (columns != listOf("timer_id", "source_id", "generation", "state", "config_json", "next_at", "updated_at", "reason")) invalidState()
                val all = records(db)
                if (all.size > MAX_IDENTITIES || all.count { occupiesSlot(it) } > MAX_ACTIVE) invalidState()
            }
            ready = true
            startupFailure = null
            restore()
        } catch (_: Exception) {
            ready = false
            startupFailure = "timer_store_unavailable"
        }
    }

    fun handle(route: String, session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject? {
        if (route !in routes) return null
        return CompanionRuntime.onMain(guard.remainingMs(), if (route.endsWith("/put") || route.endsWith("/cancel")) "unknown" else "no_effect", guard) {
            CompanionRuntime.withActiveSession(session) {
                guard.assertPending()
                when (route) {
                    "triggers/timers/capabilities" -> { fields(input, emptySet()); capabilities() }
                    "triggers/timers/put" -> put(input, session, guard)
                    "triggers/timers/cancel" -> cancel(input, session, guard)
                    "triggers/timers/get" -> {
                        fields(input, setOf("timerId", "sourceId"))
                        val timerId = uuid(input, "timerId")
                        val sourceId = source(input, "sourceId")
                        val item = read { get(it, timerId) } ?: unavailable()
                        own(item, sourceId)
                        publicRecord(item)
                    }
                    else -> {
                        fields(input, setOf("sourceId"))
                        val sourceId = source(input, "sourceId")
                        val items = read { records(it).filter { item -> item.sourceId == sourceId } }
                        JSONObject().put("items", JSONArray(items.map(::publicRecord)))
                    }
                }
            }
        }
    }

    fun capabilities(): JSONObject {
        requireMain()
        val exact = if (ready) exactAllowed() else null
        return JSONObject().put("schemaVersion", 1).put("available", ready)
            .put("exactAllowed", exact ?: JSONObject.NULL)
            .put("reason", startupFailure ?: if (exact == null) "alarm_service_unavailable" else JSONObject.NULL)
            .put("maxActive", MAX_ACTIVE).put("maxIdentities", MAX_IDENTITIES)
            .put("maxHorizonMs", MAX_HORIZON).put("minRepeatMs", MIN_REPEAT)
            .put("inexactOnlyByDefault", true).put("timingGuarantee", "os-best-effort")
            .put("persistsAcrossProcessRestart", true).put("requiresBootReceiver", true)
            .put("forceStopDeliveryGuaranteed", false).put("disconnectCancelsSchedule", false)
    }

    /** System broadcasts do not execute a rule, a prompt, an Agent Run or another App action. */
    fun receive(intent: Intent) {
        requireMain()
        if (!ready) return
        if (intent.action != ACTION_FIRE) {
            if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED ||
                intent.action == AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED) restore()
            return
        }
        val identity = parseIdentity(intent.data) ?: return
        val before = try { read { get(it, identity.first) } } catch (_: Exception) { return }
        if (before == null || before.state != "scheduled" || before.generation != identity.second || before.nextAt != identity.third) return
        val config = before.config ?: return
        val now = System.currentTimeMillis()
        if (now >= config.expiresAt) {
            updateIfCurrent(before, "expired", "timer_expired")
            read { get(it, before.timerId) }?.let(::finishCancellation)
            return
        }
        if (now < before.nextAt) {
            registerOrBlock(before)
            return
        }
        var next: Record? = null
        try {
            // The timer advance and the existing journal append share one SQLite transaction.
            // append's nested transaction is reentrant under the very same journal monitor.
            transaction { db ->
                val current = get(db, before.timerId) ?: return@transaction
                if (current.state != "scheduled" || current.generation != before.generation || current.nextAt != before.nextAt) return@transaction
                val missed = config.repeatEveryMs?.let { (now - before.nextAt).coerceAtLeast(0) / it } ?: 0L
                val candidate = config.repeatEveryMs?.let { before.nextAt + (missed + 1L) * it }
                val continuing = candidate != null && candidate < config.expiresAt
                val changed = current.copy(state = if (continuing) "scheduled" else "completed",
                    nextAt = if (continuing) candidate!! else 0, updatedAt = now, reason = null)
                write(db, changed)
                journal.append("timer.fired", JSONObject().put("timerId", config.timerId).put("sourceId", config.sourceId)
                    .put("ruleId", config.ruleId).put("revision", config.revision).put("generation", config.generation)
                    .put("scheduledAt", before.nextAt).put("firedAt", now).put("missedCount", missed).put("exact", config.exact))
                next = changed
            }
        } catch (_: Exception) {
            // No successful outer commit means no tick/advance was accepted. Retry this same
            // immutable occurrence with OS scheduling, never an in-process timer or a new ID.
            retryUncommitted(before)
            return
        }
        // The old OS alarm has already delivered once. Failure to retire that old token
        // cannot prevent registration of the next durable repeat occurrence.
        try { cancelAlarm(before) } catch (_: Exception) {}
        next?.takeIf { it.state == "scheduled" }?.let(::registerOrBlock)
    }

    private fun put(input: JSONObject, session: DeviceSession, guard: RequestGuard): JSONObject {
        fields(input, setOf("timerId", "sourceId", "ruleId", "revision", "generation", "expectedGeneration", "at", "repeatEveryMs", "expiresAt", "exact"))
        val config = parseConfig(input)
        if (!input.has("expectedGeneration")) invalid("An explicit timer generation CAS is required.")
        val expected = if (input.isNull("expectedGeneration")) null else uuid(input, "expectedGeneration")
        val previous = read { get(it, config.timerId) }
        if (previous != null) {
            own(previous, config.sourceId)
            if (previous.generation == config.generation) {
                if (previous.config != null && previous.config != config) conflict()
                return publicRecord(previous)
            }
            if (expected != previous.generation || occupiesSlot(previous)) conflict()
        } else if (expected != null) conflict()
        val now = System.currentTimeMillis()
        if (config.at < now + 1000 || config.at > now + MAX_HORIZON || config.expiresAt <= config.at || config.expiresAt > now + MAX_HORIZON)
            invalid("A new timer must have a future schedule and an expiry within seven days.")
        if (config.exact && exactAllowed() != true)
            throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "Existing exact-alarm access is required for exact scheduling.", 403)
        if (alarmManager() == null) unavailable()
        val created = Record(config.timerId, config.sourceId, config.generation, "scheduled", config, config.at, now, null)
        transaction { db ->
            guard.assertPending()
            CompanionRuntime.assertActive(session)
            val all = records(db)
            val current = get(db, config.timerId)
            if (current != previous) conflict()
            if (current == null && all.size >= MAX_IDENTITIES)
                throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "The retained timer identity limit was reached.", 409)
            if (all.count { occupiesSlot(it) } >= MAX_ACTIVE)
                throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "The active timer limit was reached.", 409)
            write(db, created)
            guard.assertPending()
            CompanionRuntime.assertActive(session)
        }
        try {
            guard.assertPending()
            CompanionRuntime.assertActive(session)
            if (!registerOrBlock(created)) registrationUnknown()
            guard.assertPending()
            CompanionRuntime.assertActive(session)
        } catch (error: Exception) {
            if (error is ProtocolFailure && error.code == "MOBILE_TRIGGER_TIMER_REGISTRATION_UNKNOWN") throw error
            // A cancel/close observed after the durable prepare fences the schedule before
            // returning unknown. Cleanup must still re-read or cancel this same generation.
            try {
                updateIfCurrent(created, "cancelled", "registration_cancelled")
                read { get(it, created.timerId) }?.takeIf { !active(it) }?.let(::finishCancellation)
            } catch (_: Exception) {}
            throw ProtocolFailure("MOBILE_ACTION_EFFECT_UNKNOWN", "The timer registration must be read back before another change.", 409, "unknown")
        }
        return publicRecord(read { get(it, config.timerId) } ?: invalidState())
    }

    private fun cancel(input: JSONObject, session: DeviceSession, guard: RequestGuard): JSONObject {
        fields(input, setOf("timerId", "sourceId", "generation"))
        val timerId = uuid(input, "timerId")
        val sourceId = source(input, "sourceId")
        val generation = uuid(input, "generation")
        var before: Record? = null
        transaction { db ->
            guard.assertPending()
            CompanionRuntime.assertActive(session)
            before = get(db, timerId)
            before?.let { own(it, sourceId); if (it.generation != generation) conflict() }
            if (before == null && records(db).size >= MAX_IDENTITIES)
                throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "The retained timer identity limit was reached.", 409)
            write(db, (before ?: Record(timerId, sourceId, generation, "cancelled", null, 0, System.currentTimeMillis(), null))
                .copy(state = "cancelled", updatedAt = System.currentTimeMillis(), reason = null))
            guard.assertPending()
            CompanionRuntime.assertActive(session)
        }
        // The durable state is already the fence. A queued broadcast cannot cross it even
        // when the OS cancel reply is lost. Only its own PendingIntent is touched.
        try { read { get(it, timerId) }?.let(::finishCancellation) }
        catch (_: Exception) { registrationUnknown() }
        return publicRecord(read { get(it, timerId) } ?: invalidState())
    }

    private fun restore() {
        requireMain()
        if (!ready) return
        val now = System.currentTimeMillis()
        val all = try { read { records(it) } } catch (_: Exception) { startupFailure = "timer_store_unavailable"; return }
        for (record in all) {
            if (!active(record)) {
                if (record.nextAt > 0) {
                    try { finishCancellation(record) }
                    catch (_: Exception) { updateIfCurrent(record, record.state, "alarm_cancellation_unconfirmed") }
                }
                continue
            }
            val config = record.config ?: continue
            if (config.expiresAt <= now) {
                updateIfCurrent(record, "expired", "timer_expired")
                read { get(it, record.timerId) }?.let(::finishCancellation)
                continue
            }
            if (record.state == "blocked" && record.reason != "exact_alarm_permission_required") continue
            val scheduled = if (record.state == "scheduled") record else record.copy(state = "scheduled", reason = null, updatedAt = now)
            if (scheduled != record) transaction { db -> if (get(db, record.timerId) == record) write(db, scheduled) }
            registerOrBlock(scheduled)
        }
    }

    private fun registerOrBlock(record: Record): Boolean {
        val config = record.config ?: return false
        if (record.state != "scheduled" || record.nextAt <= 0) return false
        val manager = alarmManager()
        if (manager == null) {
            updateIfCurrent(record, "blocked", "alarm_service_unavailable")
            return false
        }
        if (config.exact && exactAllowed() != true) {
            updateIfCurrent(record, "blocked", "exact_alarm_permission_required")
            cancelAlarm(record)
            return false
        }
        return try {
            val operation = pending(record, true) ?: invalidState()
            val at = maxOf(record.nextAt, System.currentTimeMillis() + 1000)
            if (config.exact) manager.setExact(AlarmManager.RTC_WAKEUP, at, operation)
            else manager.set(AlarmManager.RTC_WAKEUP, at, operation)
            true
        } catch (_: SecurityException) {
            updateIfCurrent(record, "blocked", if (config.exact) "exact_alarm_permission_required" else "alarm_registration_denied")
            false
        } catch (_: Exception) {
            updateIfCurrent(record, "blocked", "alarm_registration_unconfirmed")
            false
        }
    }

    private fun retryUncommitted(record: Record) {
        val current = try { read { get(it, record.timerId) } } catch (_: Exception) { return }
        if (current != record || !active(current)) return
        val config = record.config ?: return
        if (System.currentTimeMillis() + RETRY_DELAY >= config.expiresAt) {
            try {
                updateIfCurrent(record, "expired", "timer_delivery_uncommitted_expired")
                read { get(it, record.timerId) }?.let(::finishCancellation)
            } catch (_: Exception) {}
            return
        }
        if (config.exact && exactAllowed() != true) {
            try { updateIfCurrent(record, "blocked", "exact_alarm_permission_required"); cancelAlarm(record) } catch (_: Exception) {}
            return
        }
        try {
            // This only retries an uncommitted journal occurrence, after a finite OS delay.
            // It neither changes the configured schedule nor synthesizes a new event.
            val manager = alarmManager() ?: return
            val operation = pending(record, true) ?: return
            val at = System.currentTimeMillis() + RETRY_DELAY
            if (config.exact) manager.setExact(AlarmManager.RTC_WAKEUP, at, operation)
            else manager.set(AlarmManager.RTC_WAKEUP, at, operation)
        } catch (_: Exception) {
            try { updateIfCurrent(record, "blocked", "alarm_registration_unconfirmed") } catch (_: Exception) {}
        }
    }

    private fun pending(record: Record, create: Boolean): PendingIntent? {
        if (record.nextAt <= 0) return null
        val uri = Uri.Builder().scheme("nexum-trigger").authority("timer")
            .appendPath(record.timerId).appendPath(record.generation).appendPath(record.nextAt.toString()).build()
        val intent = Intent(context, TriggerTimerReceiver::class.java).setAction(ACTION_FIRE).setData(uri)
        val flag = if (create) PendingIntent.FLAG_UPDATE_CURRENT else PendingIntent.FLAG_NO_CREATE
        return PendingIntent.getBroadcast(context, 0, intent, flag or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun cancelAlarm(record: Record) {
        val operation = pending(record, false) ?: return
        alarmManager()?.cancel(operation)
        operation.cancel()
    }

    /** Preserve the exact OS identity until cancellation really returns. New generations
     * and slot reuse remain blocked while nextAt retains that pending cleanup identity. */
    private fun finishCancellation(record: Record) {
        if (active(record)) conflict()
        if (record.nextAt <= 0) return
        cancelAlarm(record)
        transaction { db ->
            val current = get(db, record.timerId) ?: invalidState()
            if (current != record) conflict()
            write(db, current.copy(nextAt = 0, updatedAt = System.currentTimeMillis(), reason = null))
        }
    }

    private fun updateIfCurrent(record: Record, state: String, reason: String) {
        transaction { db ->
            if (get(db, record.timerId) == record)
                write(db, record.copy(state = state, updatedAt = System.currentTimeMillis(), reason = reason))
        }
    }

    private fun publicRecord(record: Record): JSONObject = JSONObject().put("timerId", record.timerId)
        .put("sourceId", record.sourceId).put("generation", record.generation).put("state", record.state)
        .put("configured", record.config != null).put("nextAt", if (record.nextAt > 0) record.nextAt else JSONObject.NULL)
        .put("cleanupConfirmed", !active(record) && record.nextAt == 0L)
        .put("updatedAt", record.updatedAt).put("reason", record.reason ?: JSONObject.NULL).apply {
            record.config?.let { config ->
                put("ruleId", config.ruleId).put("revision", config.revision).put("at", config.at)
                    .put("repeatEveryMs", config.repeatEveryMs ?: JSONObject.NULL).put("expiresAt", config.expiresAt).put("exact", config.exact)
            }
        }

    private fun parseConfig(input: JSONObject): Config {
        val at = number(input, "at", 1)
        val repeat = if (input.has("repeatEveryMs")) number(input, "repeatEveryMs", MIN_REPEAT).also {
            if (it > MAX_HORIZON) invalid("The repeat interval exceeds the timer limit.")
        } else null
        if (repeat != null && !input.has("expiresAt")) invalid("Repeating timers need an explicit expiry.")
        val expiry = if (input.has("expiresAt")) number(input, "expiresAt", 1) else {
            if (at > MAX_SAFE - DAY) invalid("The timer time exceeds the supported range.")
            at + DAY
        }
        val exact = if (input.has("exact")) input.get("exact").let {
            if (it !is Boolean) invalid("Exact scheduling must be an explicit boolean.")
            it
        } else false
        return Config(uuid(input, "timerId"), source(input, "sourceId"), uuid(input, "ruleId"),
            number(input, "revision", 1), uuid(input, "generation"), at, repeat, expiry, exact)
    }

    private fun readConfig(raw: String): Config {
        val value = JSONObject(raw)
        // Stored config has an explicit nullable interval; request input does not accept null.
        if (value.isNull("repeatEveryMs")) value.remove("repeatEveryMs")
        fields(value, setOf("timerId", "sourceId", "ruleId", "revision", "generation", "at", "repeatEveryMs", "expiresAt", "exact"))
        return parseConfig(value)
    }

    private fun get(db: SQLiteDatabase, timerId: String): Record? =
        db.query(TABLE, null, "timer_id=?", arrayOf(timerId), null, null, null, "1").use { cursor ->
            if (!cursor.moveToFirst()) null else row(cursor)
        }

    private fun records(db: SQLiteDatabase): List<Record> =
        db.query(TABLE, null, null, null, null, null, "timer_id", (MAX_IDENTITIES + 1).toString()).use { cursor ->
            buildList { while (cursor.moveToNext()) add(row(cursor)) }.also { if (it.size > MAX_IDENTITIES) invalidState() }
        }

    private fun row(cursor: android.database.Cursor): Record {
        fun string(name: String) = cursor.getString(cursor.getColumnIndexOrThrow(name))
        fun long(name: String) = cursor.getLong(cursor.getColumnIndexOrThrow(name))
        val timerId = string("timer_id")
        val sourceId = string("source_id")
        val generation = string("generation")
        val state = string("state")
        val raw = cursor.getColumnIndexOrThrow("config_json").let { if (cursor.isNull(it)) null else cursor.getString(it) }
        val config = raw?.let(::readConfig)
        val next = long("next_at")
        val updated = long("updated_at")
        val reason = cursor.getColumnIndexOrThrow("reason").let { if (cursor.isNull(it)) null else cursor.getString(it) }
        if (!canonicalUuid(timerId) || !canonicalUuid(generation) || !sourceId.matches(Regex("esrc_[0-9a-f]{64}")) || state !in states ||
            next !in 0..MAX_SAFE || updated !in 0..MAX_SAFE || (reason != null && reason !in reasons) || config?.let { it.timerId != timerId || it.sourceId != sourceId || it.generation != generation } == true ||
            (active(Record(timerId, sourceId, generation, state, config, next, updated, reason)) && (config == null || next <= 0))) invalidState()
        return Record(timerId, sourceId, generation, state, config, next, updated, reason)
    }

    private fun write(db: SQLiteDatabase, record: Record) {
        db.insertWithOnConflict(TABLE, null, ContentValues().apply {
            put("timer_id", record.timerId); put("source_id", record.sourceId); put("generation", record.generation)
            put("state", record.state); put("next_at", record.nextAt); put("updated_at", record.updatedAt)
            if (record.config == null) putNull("config_json") else put("config_json", record.config.json().toString())
            if (record.reason == null) putNull("reason") else put("reason", record.reason)
        }, SQLiteDatabase.CONFLICT_REPLACE).also { if (it < 0) invalidState() }
    }

    private fun <T> read(block: (SQLiteDatabase) -> T): T {
        requireMain(); requireReady()
        return synchronized(journal) { block(journal.writableDatabase) }
    }

    private fun <T> transaction(block: (SQLiteDatabase) -> T): T {
        requireMain(); requireReady()
        return synchronized(journal) {
            val db = journal.writableDatabase
            db.beginTransaction()
            try { block(db).also { db.setTransactionSuccessful() } }
            finally { db.endTransaction() }
        }
    }

    private fun parseIdentity(uri: Uri?): Triple<String, String, Long>? {
        if (uri == null || uri.scheme != "nexum-trigger" || uri.authority != "timer" || uri.query != null || uri.fragment != null || uri.pathSegments.size != 3) return null
        val values = uri.pathSegments
        if (!canonicalUuid(values[0]) || !canonicalUuid(values[1]) || !values[2].matches(Regex("[1-9][0-9]{0,15}"))) return null
        val at = values[2].toLongOrNull()?.takeIf { it in 1..MAX_SAFE } ?: return null
        return Triple(values[0], values[1], at)
    }

    private fun alarmManager(): AlarmManager? = context.getSystemService(AlarmManager::class.java)
    private fun exactAllowed(): Boolean? = try { alarmManager()?.let { if (Build.VERSION.SDK_INT >= 31) it.canScheduleExactAlarms() else true } } catch (_: Exception) { null }
    private fun active(record: Record) = record.state == "scheduled" || record.state == "blocked"
    private fun occupiesSlot(record: Record) = active(record) || record.nextAt > 0
    private fun own(record: Record, sourceId: String) { if (record.sourceId != sourceId) throw ProtocolFailure("MOBILE_TRIGGER_TIMER_OWNER_MISMATCH", "The timer belongs to another registered source.", 403) }
    private fun fields(input: JSONObject, allowed: Set<String>) { if (input.keys().asSequence().any { it !in allowed }) invalid("The timer request has unsupported fields.") }
    private fun uuid(input: JSONObject, key: String): String = input.opt(key).let { if (it !is String || !canonicalUuid(it)) invalid("Timer identity fields must be canonical UUIDs."); it }
    private fun source(input: JSONObject, key: String): String = input.opt(key).let { if (it !is String || !it.matches(Regex("esrc_[0-9a-f]{64}"))) invalid("A timer needs its actual registered source identity."); it }
    private fun number(input: JSONObject, key: String, minimum: Long): Long = input.opt(key).let {
        if (it !is Number || !it.toDouble().isFinite() || it.toDouble() < minimum.toDouble() || it.toDouble() > MAX_SAFE.toDouble() || it.toDouble() != it.toLong().toDouble()) invalid("Timer numeric fields must be safe integers.")
        it.toLong()
    }
    private fun canonicalUuid(value: String) = value.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))
    private fun requireMain() { check(Looper.myLooper() == CompanionRuntime.main.looper) }
    private fun requireReady() { if (!ready) throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "The native timer store is unavailable.", 409) }
    private fun invalid(message: String): Nothing = throw ProtocolFailure("MOBILE_INVALID_INPUT", message)
    private fun conflict(): Nothing = throw ProtocolFailure("MOBILE_TRIGGER_TIMER_CONFLICT", "The timer generation or immutable configuration changed.", 409)
    private fun unavailable(): Nothing = throw ProtocolFailure("MOBILE_TRIGGER_TIMER_UNAVAILABLE", "The timer is unavailable.", 409)
    private fun invalidState(): Nothing = throw ProtocolFailure("MOBILE_TRIGGER_TIMER_STATE_INVALID", "The native timer state is invalid.", 409)
    private fun registrationUnknown(): Nothing = throw ProtocolFailure("MOBILE_TRIGGER_TIMER_REGISTRATION_UNKNOWN", "The timer registration or cancellation requires readback.", 409, "unknown")
}
