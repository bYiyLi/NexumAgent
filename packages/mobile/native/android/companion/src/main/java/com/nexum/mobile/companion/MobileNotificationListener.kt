package com.nexum.mobile.companion

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONObject
import java.security.MessageDigest

class MobileNotificationListener : NotificationListenerService() {
    override fun onListenerConnected() {
        CompanionRuntime.notificationListenerConnected = true
        CompanionRuntime.event("notification.listenerConnected", JSONObject())
    }

    override fun onListenerDisconnected() {
        CompanionRuntime.notificationListenerConnected = false
        CompanionRuntime.event("notification.listenerDisconnected", JSONObject())
    }

    override fun onDestroy() {
        CompanionRuntime.notificationListenerConnected = false
        super.onDestroy()
    }

    override fun onNotificationPosted(notification: StatusBarNotification?) {
        notification?.let { CompanionRuntime.event("notification.posted", metadata(it)) }
    }

    override fun onNotificationRemoved(notification: StatusBarNotification?) {
        notification?.let { CompanionRuntime.event("notification.removed", metadata(it)) }
    }

    private fun metadata(notification: StatusBarNotification): JSONObject {
        val hash = MessageDigest.getInstance("SHA-256").digest(notification.key.toByteArray())
            .joinToString("") { "%02x".format(it) }
        return JSONObject().put("packageName", notification.packageName).put("notificationId", notification.id)
            .put("notificationKeyHash", hash).put("ongoing", notification.isOngoing)
    }
}
