package com.nexum.mobile.companion

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject

/** Durable metadata only. Recipient, body, private permit and credentials are never persisted. */
internal class NativeSmsJournal(context: Context) : SQLiteOpenHelper(context, "nexum-sms-actions.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE actions (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, operation_id TEXT NOT NULL, digest TEXT NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL, part_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)")
        db.execSQL("CREATE TABLE parts (action_id TEXT NOT NULL REFERENCES actions(id) ON DELETE CASCADE, part INTEGER NOT NULL, sent_result INTEGER, delivery_report INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(action_id, part))")
    }
    override fun onConfigure(db: SQLiteDatabase) { db.setForeignKeyConstraintsEnabled(true) }
    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        throw IllegalStateException("Unsupported SMS journal migration")
    }

    @Synchronized fun retireInterrupted() {
        writableDatabase.execSQL("UPDATE actions SET state = CASE WHEN state = 'dispatch_committed' THEN 'unknown' ELSE 'cancelled' END, updated_at = ? WHERE state IN ('prepared','authenticating','approved','dispatch_committed')", arrayOf(System.currentTimeMillis()))
    }

    @Synchronized fun find(id: String): JSONObject? {
        readableDatabase.rawQuery("SELECT id,session_id,operation_id,digest,action,state,part_count,created_at,updated_at FROM actions WHERE id=?", arrayOf(id)).use { cursor ->
            if (!cursor.moveToFirst()) return null
            return JSONObject().put("nonce", cursor.getString(0)).put("sessionId", cursor.getString(1))
                .put("operationId", cursor.getString(2)).put("digest", cursor.getString(3))
                .put("action", cursor.getString(4)).put("state", cursor.getString(5))
                .put("partCount", cursor.getInt(6)).put("createdAt", cursor.getLong(7)).put("updatedAt", cursor.getLong(8))
        }
    }

    @Synchronized fun create(id: String, session: String, operation: String, digest: String, action: String, state: String, partCount: Int = 0) {
        val db = writableDatabase
        val now = System.currentTimeMillis()
        db.beginTransaction()
        try {
            db.delete("actions", "updated_at < ? AND state NOT IN ('prepared','authenticating','approved','dispatch_committed')", arrayOf((now - 7 * 24 * 60 * 60_000L).toString()))
            db.rawQuery("SELECT count(*) FROM actions", null).use { cursor ->
                cursor.moveToFirst()
                if (cursor.getInt(0) >= 256) throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "The bounded SMS receipt journal is full.", 429)
            }
            db.insertOrThrow("actions", null, ContentValues().apply {
                put("id", id); put("session_id", session); put("operation_id", operation); put("digest", digest)
                put("action", action); put("state", state); put("part_count", partCount); put("created_at", now); put("updated_at", now)
            })
            for (part in 0 until partCount) db.insertOrThrow("parts", null, ContentValues().apply { put("action_id", id); put("part", part) })
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    @Synchronized fun transition(id: String, state: String) {
        if (writableDatabase.update("actions", ContentValues().apply { put("state", state); put("updated_at", System.currentTimeMillis()) }, "id=?", arrayOf(id)) != 1)
            throw ProtocolFailure("MOBILE_SMS_OPERATION_UNAVAILABLE", "The SMS operation receipt is unavailable.", 409)
    }

    @Synchronized fun callback(id: String, part: Int, result: Int, delivery: Boolean): JSONObject? {
        val row = find(id) ?: return null
        if (row.optString("action") != "send" || row.optString("state") in setOf("prepared", "authenticating", "approved", "cancelled", "expired")) return null
        val db = writableDatabase
        db.beginTransaction()
        try {
            val values = ContentValues().apply {
                if (delivery) put("delivery_report", 1) else put("sent_result", result)
            }
            val where = if (delivery) "action_id=? AND part=? AND delivery_report=0" else "action_id=? AND part=? AND sent_result IS NULL"
            if (db.update("parts", values, where, arrayOf(id, part.toString())) != 1) return null
            val counts = counts(id)
            val status = when {
                counts[1] > 0 -> "failed"
                counts[0] == row.getInt("partCount") && counts[2] == row.getInt("partCount") -> "delivery_report_received"
                counts[0] == row.getInt("partCount") -> "sent"
                else -> "dispatch_committed"
            }
            transition(id, status)
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
        return publicStatus(id)
    }

    private fun counts(id: String): IntArray {
        readableDatabase.rawQuery("SELECT COALESCE(SUM(CASE WHEN sent_result=-1 THEN 1 ELSE 0 END),0),COALESCE(SUM(CASE WHEN sent_result IS NOT NULL AND sent_result<>-1 THEN 1 ELSE 0 END),0),COALESCE(SUM(delivery_report),0) FROM parts WHERE action_id=?", arrayOf(id)).use { c ->
            c.moveToFirst(); return intArrayOf(c.getInt(0), c.getInt(1), c.getInt(2))
        }
    }

    @Synchronized fun publicStatus(id: String): JSONObject? {
        val row = find(id) ?: return null
        val counts = counts(id)
        val state = row.getString("state")
        return JSONObject().put("messageId", id).put("action", row.getString("action")).put("state", state)
            .put("dispatchCommitted", state in setOf("dispatch_committed", "unknown", "sent", "failed", "delivery_report_received", "completed"))
            .put("partCount", row.getInt("partCount")).put("sentPartCount", counts[0]).put("failedPartCount", counts[1])
            .put("deliveryReportCount", counts[2]).put("createdAt", row.getLong("createdAt")).put("updatedAt", row.getLong("updatedAt"))
    }
}
