package com.nexum.mobile.webrtcpoc

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.database.Cursor
import android.database.MatrixCursor
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Process
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

class PocApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        PocRuntime.initialize(this)
    }
}

class PocActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 48, 32, 32)
        }
        val status = TextView(this).apply {
            text = "Nexum WebRTC POC\n测试画面通过 VP8 视频轨传输。本次连接最长 30 秒。"
            textSize = 20f
        }
        layout.addView(status)
        layout.addView(Button(this).apply {
            text = "准备 WebRTC POC"
            setOnClickListener {
                try {
                    PocRuntime.allowPairing()
                    status.text = "已开放 120 秒配对窗口。通过已授权的 ADB 读取一次性 Token。"
                } catch (_: Exception) { status.text = "先停止当前测试并确认资源关闭，再准备下一次连接。" }
            }
        })
        layout.addView(Button(this).apply {
            text = "允许麦克风测试"
            setOnClickListener {
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 56)
                } else status.text = "麦克风测试权限已由系统授予。"
            }
        })
        layout.addView(Button(this).apply {
            text = "授权 WebRTC 屏幕共享"
            setOnClickListener {
                startActivityForResult(getSystemService(MediaProjectionManager::class.java).createScreenCaptureIntent(), 57)
            }
        })
        layout.addView(Button(this).apply {
            text = "停止 WebRTC POC"
            setOnClickListener {
                Thread {
                    val result = runCatching { PocRuntime.stop() }
                    runOnUiThread { status.text = if (result.isSuccess) "WebRTC 资源已关闭。" else "资源关闭尚未确认，请重新检查。" }
                }.start()
            }
        })
        setContentView(layout)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 57 && resultCode == RESULT_OK && data != null) {
            startForegroundService(Intent(this, ScreenConsentService::class.java).putExtra("projectionData", data))
        }
    }
}

class ScreenConsentService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val data = if (Build.VERSION.SDK_INT >= 33) intent?.getParcelableExtra("projectionData", Intent::class.java)
            else @Suppress("DEPRECATION") intent?.getParcelableExtra("projectionData")
        if (data == null) { stopSelf(); return START_NOT_STICKY }
        val notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(NotificationChannel("nexum-webrtc-poc", "Nexum WebRTC 测试", NotificationManager.IMPORTANCE_LOW))
        val notification = Notification.Builder(this, "nexum-webrtc-poc")
            .setSmallIcon(android.R.drawable.presence_video_online).setContentTitle("Nexum WebRTC 屏幕测试")
            .setContentText("测试最长 30 秒，可在 Nexum WebRTC POC 中停止。")
            .setOngoing(true).build()
        startForeground(57, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        PocRuntime.storeScreenConsent(data, this)
        return START_NOT_STICKY
    }

    internal fun closeConsent() { stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() }

    override fun onDestroy() {
        PocRuntime.screenServiceDestroyed(this)
        super.onDestroy()
    }
}

class PocPairingProvider : ContentProvider() {
    override fun onCreate() = true
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        if (Binder.getCallingUid() !in setOf(0, 2000, Process.myUid())) throw SecurityException("Only an authorized ADB shell may claim the POC Token")
        if (uri.authority != "com.nexum.mobile.webrtcpoc.pairing" || uri.path != "/token" || uri.query != null ||
            projection != null || selection != null || selectionArgs != null || sortOrder != null) throw IllegalArgumentException("Unsupported query")
        return MatrixCursor(arrayOf("token")).apply { addRow(arrayOf(PocRuntime.claimToken())) }
    }
    override fun getType(uri: Uri) = "vnd.android.cursor.item/vnd.nexum.webrtc-pairing"
    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = throw UnsupportedOperationException()
}
