package com.nexum.mobile.companion.media

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Bundle
import android.widget.TextView

class MediaConsentActivity : Activity() {
    private var recordingId = ""
    private var includeAudio = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(TextView(this).apply { text = "正在请求屏幕录制授权。录制会自动结束，并在会话关闭后清理。" })
        recordingId = savedInstanceState?.getString("recordingId") ?: intent.getStringExtra("recordingId") ?: ""
        if (savedInstanceState != null) { includeAudio = savedInstanceState.getBoolean("audio"); return }
        try {
            includeAudio = MediaRecordings.consent(recordingId).audio
            if (includeAudio && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 56)
            } else requestCapture()
        } catch (_: Exception) { MediaRecordings.consentFailed(recordingId, "MOBILE_RECORDING_NOT_READY"); finish() }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("recordingId", recordingId)
        outState.putBoolean("audio", includeAudio)
        super.onSaveInstanceState(outState)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != 56) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) requestCapture()
        else { MediaRecordings.consentFailed(recordingId, "MOBILE_PERMISSION_REQUIRED"); finish() }
    }

    private fun requestCapture() {
        val manager = getSystemService(MediaProjectionManager::class.java)
        startActivityForResult(manager.createScreenCaptureIntent(), 57)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != 57) return
        if (resultCode == RESULT_OK && data != null) {
            try {
                startForegroundService(Intent(this, ProjectionRecordingService::class.java)
                    .putExtra("recordingId", recordingId).putExtra("resultCode", resultCode).putExtra("projectionData", data))
            } catch (_: Exception) { MediaRecordings.consentFailed(recordingId, "MOBILE_RECORDING_START_FAILED") }
        } else MediaRecordings.consentFailed(recordingId, "MOBILE_PERMISSION_REQUIRED")
        finish()
    }
}
