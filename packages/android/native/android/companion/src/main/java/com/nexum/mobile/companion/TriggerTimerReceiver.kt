package com.nexum.mobile.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Explicit immutable PendingIntents and trusted system lifecycle signals only; exported=false. */
class TriggerTimerReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try { NativeTriggerTimers.receive(intent) }
        catch (_: Exception) {
            // Never expose persisted metadata or raw exceptions through Android logs.
            // The durable timer/journal transaction and next foreground status retain recovery facts.
        }
    }
}
