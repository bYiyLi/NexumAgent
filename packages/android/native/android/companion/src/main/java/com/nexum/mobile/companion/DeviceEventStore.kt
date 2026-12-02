package com.nexum.mobile.companion

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** Metadata-only journal. Every operation is called with session -> store lock order. */
internal class DeviceEventStore(context: Context) : SQLiteOpenHelper(context, "nexum-events.db", null, 2) {
    private data class Claim(val streamId: String, val leaseId: String?)
    private data class Lease(val sessionId: String, val streamId: String, val claimId: String,
        val leaseId: String, var expiresAt: Long)
    private val claims = mutableMapOf<String, MutableMap<String, Claim>>()
    private var lease: Lease? = null

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, type TEXT NOT NULL, occurred_at INTEGER NOT NULL, payload TEXT NOT NULL)")
        db.execSQL("CREATE TABLE metadata (name TEXT PRIMARY KEY, value INTEGER NOT NULL)")
        createIdentity(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion != 1 || newVersion != 2) throw IllegalStateException("Unsupported event journal upgrade")
        // SQLiteOpenHelper performs this migration in its existing transaction. Keep all v1 sequences.
        createIdentity(db)
    }

    private fun createIdentity(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE journal_identity (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
        db.insertOrThrow("journal_identity", null, ContentValues().apply {
            put("name", "stream_id"); put("value", UUID.randomUUID().toString())
        })
    }

    @Synchronized fun streamId(): String = streamId(writableDatabase)

    private fun streamId(db: SQLiteDatabase): String =
        db.query("journal_identity", arrayOf("value"), "name = ?", arrayOf("stream_id"), null, null, null).use {
            if (!it.moveToFirst()) throw IllegalStateException("Event stream identity is missing")
            it.getString(0)
        }

    @Synchronized fun append(type: String, payload: JSONObject) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val sequence = db.insertOrThrow("events", null, ContentValues().apply {
                put("event_id", UUID.randomUUID().toString())
                put("type", type)
                put("occurred_at", System.currentTimeMillis())
                put("payload", payload.toString())
            })
            setMeta(db, "last_sequence", sequence)
            prune(db)
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    /** No Runtime/session callbacks under this monitor: close also takes session -> store. */
    @Synchronized fun closeSession(sessionId: String) {
        if (lease?.sessionId == sessionId) lease = null
        claims.remove(sessionId)
    }

    @Synchronized fun claim(sessionId: String, requestedStream: String, claimId: String,
        lookupOnly: Boolean, cancelIfAbsent: Boolean, guard: RequestGuard): JSONObject {
        uuid(requestedStream); uuid(claimId)
        if (cancelIfAbsent && !lookupOnly) invalid("Cancellation requires lookupOnly.")
        guard.assertPending()
        val current = currentLease()
        val history = claims[sessionId]
        val previous = history?.get(claimId)
        if (previous != null && previous.streamId != requestedStream) streamMismatch()
        if (current?.sessionId == sessionId && current.claimId == claimId) {
            if (current.streamId != requestedStream) streamMismatch()
            // Exact retries and lookup never renew. The returned nonce is needed to renew.
            return leaseResult(current)
        }
        if (lookupOnly) {
            if (cancelIfAbsent && previous == null) {
                // An absent observation is not closure proof. This fences a queued/late claim.
                remember(sessionId, claimId, Claim(requestedStream, null))
            }
            return JSONObject().put("active", false).put("streamId", requestedStream)
                .put("cancelled", cancelIfAbsent || previous != null)
        }
        if (requestedStream != streamId()) streamMismatch()
        if (current != null) busy()
        if (previous != null) expired()
        if ((history?.size ?: 0) >= 64) claimLimit()
        // A failed SQLite read must not create an unseen lease.
        val position = readPosition()
        guard.assertPending()
        val created = Lease(sessionId, requestedStream, claimId, UUID.randomUUID().toString(),
            SystemClock.elapsedRealtime() + SESSION_IDLE_MS)
        remember(sessionId, claimId, Claim(requestedStream, created.leaseId))
        lease = created
        return leaseResult(created, position)
    }

    @Synchronized fun renew(sessionId: String, requestedStream: String, leaseId: String,
        guard: RequestGuard): JSONObject {
        uuid(requestedStream); uuid(leaseId)
        guard.assertPending()
        val current = requireLease(sessionId, requestedStream, leaseId)
        if (requestedStream != streamId()) streamMismatch()
        val position = readPosition()
        guard.assertPending()
        current.expiresAt = SystemClock.elapsedRealtime() + SESSION_IDLE_MS
        return leaseResult(current, position)
    }

    @Synchronized fun release(sessionId: String, requestedStream: String, leaseId: String,
        guard: RequestGuard): JSONObject {
        uuid(requestedStream); uuid(leaseId)
        guard.assertPending()
        val current = currentLease()
        if (current != null) {
            if (current.sessionId != sessionId || current.streamId != requestedStream || current.leaseId != leaseId) busy()
            lease = null
        } else if (claims[sessionId]?.values?.none { it.streamId == requestedStream && it.leaseId == leaseId } != false) {
            expired()
        }
        // Terminal history stays until session close; old retries cannot reopen a claim.
        return JSONObject().put("released", true).put("streamId", requestedStream)
    }

    @Synchronized fun poll(sessionId: String, since: Long, requestedStream: String?, leaseId: String?,
        guard: RequestGuard): JSONObject {
        validateSequence(since)
        guard.assertPending()
        val current = suppliedLease(sessionId, requestedStream, leaseId)
        val db = writableDatabase
        db.beginTransaction()
        try {
            prune(db)
            val entries = JSONArray()
            db.query("events", null, "sequence > ?", arrayOf(since.toString()), null, null, "sequence ASC", "256").use { cursor ->
                while (cursor.moveToNext()) entries.put(JSONObject()
                    .put("sequence", cursor.getLong(cursor.getColumnIndexOrThrow("sequence")))
                    .put("eventId", cursor.getString(cursor.getColumnIndexOrThrow("event_id")))
                    .put("type", cursor.getString(cursor.getColumnIndexOrThrow("type")))
                    .put("occurredAt", cursor.getLong(cursor.getColumnIndexOrThrow("occurred_at")))
                    .put("payload", JSONObject(cursor.getString(cursor.getColumnIndexOrThrow("payload")))))
            }
            val result = position(db).put("events", entries)
                .put("truncated", since < meta(db, "dropped_before_sequence"))
            guard.assertPending()
            if (current != null) current.expiresAt = SystemClock.elapsedRealtime() + SESSION_IDLE_MS
            db.setTransactionSuccessful()
            return result
        } finally { db.endTransaction() }
    }

    @Synchronized fun acknowledge(sessionId: String, sequence: Long, requestedStream: String?, leaseId: String?,
        guard: RequestGuard): JSONObject {
        validateSequence(sequence)
        guard.assertPending()
        val current = currentLease()
        if (current != null && (requestedStream == null || leaseId == null)) busy()
        suppliedLease(sessionId, requestedStream, leaseId)
        val db = writableDatabase
        db.beginTransaction()
        try {
            if (sequence > meta(db, "last_sequence")) invalid("Acknowledgement sequence is outside the journal.")
            val acknowledged = maxOf(sequence, meta(db, "acked_sequence"))
            guard.assertPending()
            db.delete("events", "sequence <= ?", arrayOf(acknowledged.toString()))
            setMeta(db, "acked_sequence", acknowledged)
            db.setTransactionSuccessful()
            return JSONObject().put("ackedSequence", acknowledged).put("streamId", streamId(db))
        } finally { db.endTransaction() }
    }

    private fun suppliedLease(sessionId: String, requestedStream: String?, leaseId: String?): Lease? {
        if (requestedStream == null && leaseId == null) return null
        if (requestedStream == null || leaseId == null) invalid("streamId and leaseId are required together.")
        uuid(requestedStream); uuid(leaseId)
        if (requestedStream != streamId()) streamMismatch()
        return requireLease(sessionId, requestedStream, leaseId)
    }

    private fun requireLease(sessionId: String, requestedStream: String, leaseId: String): Lease {
        val current = currentLease() ?: expired()
        if (current.sessionId != sessionId || current.streamId != requestedStream || current.leaseId != leaseId) busy()
        return current
    }

    private fun currentLease(): Lease? {
        if (lease?.let { SystemClock.elapsedRealtime() >= it.expiresAt } == true) lease = null
        return lease
    }

    private fun remember(sessionId: String, claimId: String, claim: Claim) {
        val history = claims.getOrPut(sessionId) { linkedMapOf() }
        if (!history.containsKey(claimId) && history.size >= 64) claimLimit()
        history[claimId] = claim
    }

    private fun leaseResult(value: Lease, position: JSONObject = readPosition()): JSONObject =
        position.put("active", true).put("streamId", value.streamId).put("leaseId", value.leaseId)
            .put("claimId", value.claimId).put("leaseTimeoutMs", SESSION_IDLE_MS)
            .put("remainingMs", (value.expiresAt - SystemClock.elapsedRealtime()).coerceAtLeast(0))

    private fun readPosition(): JSONObject {
        val db = writableDatabase
        db.beginTransaction()
        try {
            prune(db)
            val result = position(db)
            db.setTransactionSuccessful()
            return result
        } finally { db.endTransaction() }
    }

    private fun position(db: SQLiteDatabase): JSONObject = JSONObject()
        .put("streamId", streamId(db)).put("nextSequence", meta(db, "last_sequence"))
        .put("ackedSequence", meta(db, "acked_sequence"))
        .put("droppedCount", meta(db, "dropped_count"))
        .put("droppedBeforeSequence", meta(db, "dropped_before_sequence"))
        .put("droppedReason", when (meta(db, "dropped_reason")) {
            1L -> "upstream_retention"; 2L -> "upstream_overflow"; else -> "upstream_unavailable"
        }).put("retentionMs", 86_400_000).put("capacity", 256).put("durable", true)

    private fun prune(db: SQLiteDatabase) {
        val overflow = db.rawQuery("SELECT sequence FROM events ORDER BY sequence DESC LIMIT 1 OFFSET 256", null).use {
            if (it.moveToFirst()) it.getLong(0) else 0
        }
        val expired = db.rawQuery("SELECT MAX(sequence) FROM events WHERE occurred_at < ?",
            arrayOf((System.currentTimeMillis() - 86_400_000).toString())).use {
            if (it.moveToFirst() && !it.isNull(0)) it.getLong(0) else 0
        }
        val cutoff = maxOf(overflow, expired)
        if (cutoff == 0L) return
        // A loss floor must represent a real prefix, including after a wall-clock change.
        val removed = db.delete("events", "sequence <= ?", arrayOf(cutoff.toString()))
        if (removed > 0) {
            setMeta(db, "dropped_count", meta(db, "dropped_count") + removed)
            setMeta(db, "dropped_before_sequence", maxOf(cutoff, meta(db, "dropped_before_sequence")))
            setMeta(db, "dropped_reason", if (overflow >= expired) 2L else 1L)
        }
    }

    private fun meta(db: SQLiteDatabase, name: String): Long =
        db.query("metadata", arrayOf("value"), "name = ?", arrayOf(name), null, null, null).use {
            if (it.moveToFirst()) it.getLong(0) else 0
        }

    private fun setMeta(db: SQLiteDatabase, name: String, value: Long) {
        db.insertWithOnConflict("metadata", null, ContentValues().apply { put("name", name); put("value", value) }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun uuid(value: String) {
        if (!value.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))) invalid("Event identities must be canonical UUIDs.")
    }
    private fun validateSequence(value: Long) {
        if (value < 0 || value > 9_007_199_254_740_991L) invalid("Event sequence must be a non-negative safe integer.")
    }
    private fun invalid(message: String): Nothing = throw ProtocolFailure("MOBILE_INVALID_INPUT", message)
    private fun streamMismatch(): Nothing = throw ProtocolFailure("MOBILE_EVENT_STREAM_MISMATCH", "The event journal stream changed.", 409)
    private fun busy(): Nothing = throw ProtocolFailure("MOBILE_EVENT_SOURCE_BUSY", "The event acknowledgement lease belongs to another claim.", 409)
    private fun expired(): Nothing = throw ProtocolFailure("MOBILE_EVENT_LEASE_EXPIRED", "The event lease is unavailable or expired.", 409)
    private fun claimLimit(): Nothing = throw ProtocolFailure("MOBILE_EVENT_CLAIM_LIMIT", "Reconnect before creating more event claims.", 409)
}
