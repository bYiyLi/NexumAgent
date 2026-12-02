package com.nexum.mobile.companion

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** Metadata-only event journal. Queue acknowledgement applies to this paired device owner. */
internal class DeviceEventStore(context: Context) : SQLiteOpenHelper(context, "nexum-events.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, type TEXT NOT NULL, occurred_at INTEGER NOT NULL, payload TEXT NOT NULL)")
        db.execSQL("CREATE TABLE metadata (name TEXT PRIMARY KEY, value INTEGER NOT NULL)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        throw IllegalStateException("Unsupported event journal upgrade")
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

    @Synchronized fun poll(since: Long): JSONObject {
        if (since < 0) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Event sequence must be non-negative.")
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
            val droppedBefore = meta(db, "dropped_before_sequence")
            val result = JSONObject().put("events", entries).put("nextSequence", meta(db, "last_sequence"))
                .put("ackedSequence", meta(db, "acked_sequence"))
                .put("truncated", since < droppedBefore).put("droppedCount", meta(db, "dropped_count"))
                .put("droppedBeforeSequence", droppedBefore).put("retentionMs", 86_400_000)
                .put("capacity", 256).put("durable", true)
            db.setTransactionSuccessful()
            return result
        } finally { db.endTransaction() }
    }

    @Synchronized fun acknowledge(sequence: Long): JSONObject {
        val db = writableDatabase
        db.beginTransaction()
        try {
            if (sequence < 0 || sequence > meta(db, "last_sequence")) {
                throw ProtocolFailure("MOBILE_INVALID_INPUT", "Acknowledgement sequence is outside the journal.")
            }
            val acknowledged = maxOf(sequence, meta(db, "acked_sequence"))
            db.delete("events", "sequence <= ?", arrayOf(acknowledged.toString()))
            setMeta(db, "acked_sequence", acknowledged)
            db.setTransactionSuccessful()
            return JSONObject().put("ackedSequence", acknowledged)
        } finally { db.endTransaction() }
    }

    private fun prune(db: SQLiteDatabase) {
        val expiredBefore = (System.currentTimeMillis() - 86_400_000).toString()
        val overflow = db.rawQuery("SELECT sequence FROM events ORDER BY sequence DESC LIMIT 1 OFFSET 256", null).use { cursor ->
            if (cursor.moveToFirst()) cursor.getLong(0) else 0
        }
        val condition = "occurred_at < ? OR sequence <= ?"
        val arguments = arrayOf(expiredBefore, overflow.toString())
        val cutoff = db.rawQuery("SELECT MAX(sequence) FROM events WHERE $condition", arguments).use { cursor ->
            if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else 0
        }
        if (cutoff == 0L) return
        val removed = db.delete("events", condition, arguments)
        if (removed > 0) {
            setMeta(db, "dropped_count", meta(db, "dropped_count") + removed)
            setMeta(db, "dropped_before_sequence", maxOf(cutoff, meta(db, "dropped_before_sequence")))
        }
    }

    private fun meta(db: SQLiteDatabase, name: String): Long =
        db.query("metadata", arrayOf("value"), "name = ?", arrayOf(name), null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.getLong(0) else 0
        }

    private fun setMeta(db: SQLiteDatabase, name: String, value: Long) {
        db.insertWithOnConflict("metadata", null, ContentValues().apply { put("name", name); put("value", value) }, SQLiteDatabase.CONFLICT_REPLACE)
    }
}
