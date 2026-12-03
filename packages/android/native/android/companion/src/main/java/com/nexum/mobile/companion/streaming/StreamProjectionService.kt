package com.nexum.mobile.companion.streaming

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import com.nexum.mobile.companion.MainActivity

/** Foreground lifetime for the real WebRTC MediaProjection, stopped only after Peer cleanup. */
class StreamProjectionService : Service() {
    private var ownedId: String? = null
    private var finishing = false
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (ownedId != null) return START_NOT_STICKY
        val id = intent?.getStringExtra("streamId")
            ?: return START_NOT_STICKY.also { stopSelf() }
        try {
            val data = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra("projectionData", Intent::class.java)
                else @Suppress("DEPRECATION") intent.getParcelableExtra<Intent>("projectionData")
            requireNotNull(data)
            val options = NativeStreaming.serviceOptions(id)
            ownedId = id
            val notifications = getSystemService(NotificationManager::class.java)
            notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Nexum 屏幕流", NotificationManager.IMPORTANCE_LOW))
            val open = PendingIntent.getActivity(this, 57, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
            val notification = Notification.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.presence_video_online)
                .setContentTitle("Nexum 正在共享屏幕").setContentText("本次流最长 " + options.durationMs / 1000 + " 秒")
                .setContentIntent(open).setOngoing(true).build()
            val types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or
                if (options.audio) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
            startForeground(57, notification, types)
            // Publish connecting only after foreground promotion, before any getMediaProjection call.
            NativeStreaming.attach(id, this, data)
        } catch (_: Exception) {
            NativeStreaming.consentFailed(id, "MOBILE_STREAM_START_FAILED")
            finishOwned()
        }
        return START_NOT_STICKY
    }

    internal fun finishOwned() {
        if (finishing) return
        finishing = true
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        val id = ownedId
        ownedId = null
        if (id != null) NativeStreaming.serviceDetached(id, this)
        super.onDestroy()
    }

    companion object { private const val CHANNEL = "nexum-streaming" }
}
