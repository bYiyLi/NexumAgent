package com.nexum.mobile.companion

/** Pure per-operation arbitration. Android callbacks and protocol requests share this exact gate. */
internal class NativeSmsApprovalGate(
    val nonce: String,
    private val sessionId: String,
    private val operationId: String,
    private val digest: String,
    private val deadline: Long,
    private val now: () -> Long,
) {
    private var phase = "prepared"

    @Synchronized fun state(): String {
        if (phase in setOf("prepared", "authenticating", "approved") && now() >= deadline) phase = "expired"
        return phase
    }

    @Synchronized fun remainingMs(): Long = if (state() in setOf("prepared", "authenticating", "approved"))
        (deadline - now()).coerceAtLeast(0) else 0

    @Synchronized fun beginAuthentication(): Boolean {
        if (state() != "prepared") return false
        phase = "authenticating"
        return true
    }

    @Synchronized fun authenticated(): Boolean {
        if (state() != "authenticating") return false
        phase = "approved"
        return true
    }

    @Synchronized fun cancel(): String {
        if (state() in setOf("prepared", "authenticating", "approved")) phase = "cancelled"
        return phase
    }

    @Synchronized fun belongsTo(session: String, operation: String): Boolean =
        session == sessionId && operation == operationId

    /** Persist before dispatch. A failing journal leaves no reusable approved permit. */
    @Synchronized fun commit(session: String, operation: String, expectedDigest: String, persist: () -> Unit): Boolean {
        if (!belongsTo(session, operation) || expectedDigest != digest || state() != "approved") return false
        try { persist() }
        catch (failure: Throwable) { phase = "cancelled"; throw failure }
        phase = "dispatch_committed"
        return true
    }
}
