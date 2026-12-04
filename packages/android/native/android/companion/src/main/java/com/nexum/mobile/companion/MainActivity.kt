package com.nexum.mobile.companion

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 48, 32, 32)
        }
        val status = TextView(this).apply {
            text = "Nexum Link\n通过已授权 ADB 连接手机。配对窗口仅开放 120 秒，每次允许一个配对。"
            textSize = 20f
        }
        layout.addView(status)
        layout.addView(Button(this).apply {
            text = "允许配对"
            setOnClickListener {
                CompanionRuntime.allowPairing()
                status.text = "配对窗口已开放 120 秒。\n只有已授权的 ADB 通道可以读取一次性配对凭据。"
            }
        })
        layout.addView(Button(this).apply {
            text = "打开无障碍设置"
            setOnClickListener { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        })
        layout.addView(Button(this).apply {
            text = "打开通知访问设置"
            setOnClickListener { startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
        })
        layout.addView(Button(this).apply {
            text = "打开悬浮窗设置"
            setOnClickListener {
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    android.net.Uri.parse("package:$packageName")))
            }
        })
        layout.addView(Button(this).apply {
            text = "开始已准备的屏幕录制"
            setOnClickListener {
                val id = com.nexum.mobile.companion.media.MediaRecordings.pendingId()
                if (id == null) status.text = "先由已配对客户端准备本次录制，再在手机上授予屏幕权限。"
                else startActivity(Intent(this@MainActivity, com.nexum.mobile.companion.media.MediaConsentActivity::class.java)
                    .putExtra("recordingId", id))
            }
        })
        layout.addView(Button(this).apply {
            text = "短信网关状态"
            setOnClickListener { startActivity(Intent(this@MainActivity, SmsGatewayActivity::class.java)) }
        })
        layout.addView(Button(this).apply {
            text = "断开全部连接"
            setOnClickListener {
                try {
                    CompanionRuntime.closeAll()
                    status.text = "连接已断开，配对窗口已关闭。"
                } catch (_: Exception) {
                    status.text = "清理仍在进行，请重试断开连接。"
                }
            }
        })
        setContentView(layout)
    }
}
