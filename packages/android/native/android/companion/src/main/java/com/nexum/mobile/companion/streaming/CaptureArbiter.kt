package com.nexum.mobile.companion.streaming

import com.nexum.mobile.companion.ProtocolFailure

/** Admission only. A ticket is released after the actual projection/capturer has closed. */
internal object CaptureArbiter {
    private var owner: String? = null

    @Synchronized fun claim(kind: String, sessionId: String, id: String) {
        val key = key(kind, sessionId, id)
        if (owner != null && owner != key) {
            throw ProtocolFailure("MOBILE_DEVICE_BUSY", "Another owned screen capture must finish before starting this capture.", 409)
        }
        owner = key
    }

    @Synchronized fun owns(kind: String, sessionId: String, id: String): Boolean = owner == key(kind, sessionId, id)

    @Synchronized fun release(kind: String, sessionId: String, id: String) {
        if (owner == key(kind, sessionId, id)) owner = null
    }

    private fun key(kind: String, sessionId: String, id: String): String {
        require(kind == "recording" || kind == "streaming")
        require(id.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")))
        require(sessionId.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")))
        return "$kind:$sessionId:$id"
    }
}
