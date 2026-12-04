package com.nexum.mobile.companion.streaming

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Bundle
import android.widget.TextView

/** Only entered from Nexum Link's local UI; the actual capture permission is Android's UI. */
class StreamConsentActivity : Activity() {
    private var streamId = ""
    private var audio = false
    private var serviceRequested = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(TextView(this).apply { text = "正在请求本次屏幕流授权。流会在最长 30 秒后自动结束。" })
        streamId = savedInstanceState?.getString("streamId") ?: intent.getStringExtra("streamId") ?: ""
        if (savedInstanceState != null) {
            audio = savedInstanceState.getBoolean("audio")
            try { NativeStreaming.restoreConsent(streamId, this) }
            catch (_: Exception) { finish() }
            return
        }
        try {
            audio = NativeStreaming.consent(streamId, this).audio
            if (audio && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), AUDIO_PERMISSION)
            } else requestScreen()
        } catch (_: Exception) {
            NativeStreaming.consentFailed(streamId, "MOBILE_STREAM_NOT_READY")
            finish()
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("streamId", streamId)
        outState.putBoolean("audio", audio)
        super.onSaveInstanceState(outState)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != AUDIO_PERMISSION) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) requestScreen()
        else {
            NativeStreaming.consentFailed(streamId, "MOBILE_PERMISSION_REQUIRED")
            finish()
        }
    }

    private fun requestScreen() {
        try {
            startActivityForResult(getSystemService(MediaProjectionManager::class.java).createScreenCaptureIntent(), SCREEN_PERMISSION)
        } catch (_: Exception) {
            NativeStreaming.consentFailed(streamId, "MOBILE_STREAM_START_FAILED")
            finish()
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != SCREEN_PERMISSION) return
        if (resultCode == RESULT_OK && data != null) {
            try {
                startForegroundService(Intent(this, StreamProjectionService::class.java)
                    .putExtra("streamId", streamId).putExtra("projectionData", data))
                serviceRequested = true
            } catch (_: Exception) { NativeStreaming.consentFailed(streamId, "MOBILE_STREAM_START_FAILED") }
        } else NativeStreaming.consentFailed(streamId, "MOBILE_PERMISSION_REQUIRED")
        finish()
    }

    override fun onDestroy() {
        if (isFinishing && !serviceRequested) NativeStreaming.consentFailed(streamId, "MOBILE_OPERATION_CANCELLED")
        super.onDestroy()
    }

    companion object {
        private const val AUDIO_PERMISSION = 561
        private const val SCREEN_PERMISSION = 562
    }
}
