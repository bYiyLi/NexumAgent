package com.nexum.mobile.companion.media

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaMetadataRetriever
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.WindowManager
import com.nexum.mobile.companion.MainActivity
import org.json.JSONObject
import kotlin.math.roundToInt

class ProjectionRecordingService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private var capture: MediaRecordings.Capture? = null
    private var recorder: MediaRecorder? = null
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var recording = false
    private var finishing = false
    private val stopAtLimit = Runnable { finishCapture() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (capture != null) return START_NOT_STICKY
        val id = intent?.getStringExtra("recordingId") ?: return START_NOT_STICKY.also { stopSelf() }
        try {
            val selected = MediaRecordings.attach(id, this)
            capture = selected
            val notifications = getSystemService(NotificationManager::class.java)
            notifications.createNotificationChannel(NotificationChannel("nexum-recording", "Nexum 屏幕录制", NotificationManager.IMPORTANCE_LOW))
            val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
            val notification = Notification.Builder(this, "nexum-recording").setSmallIcon(android.R.drawable.presence_video_online)
                .setContentTitle("Nexum 正在录制屏幕").setContentText("本次录制最长 ${selected.durationMs / 1000} 秒")
                .setContentIntent(open).setOngoing(true).build()
            val types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or
                if (selected.audio) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
            startForeground(56, notification, types)
            val data = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra("projectionData", Intent::class.java)
                else @Suppress("DEPRECATION") intent.getParcelableExtra("projectionData")
            requireNotNull(data)
            val manager = getSystemService(MediaProjectionManager::class.java)
            val mediaProjection = manager.getMediaProjection(intent.getIntExtra("resultCode", 0), data)
            projection = mediaProjection
            mediaProjection.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() { finishCapture() }
            }, main)
            val bounds = getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
            val scale = (1280.0 / maxOf(bounds.width(), bounds.height())).coerceAtMost(1.0)
            val width = ((bounds.width() * scale).roundToInt() / 2 * 2).coerceAtLeast(2)
            val height = ((bounds.height() * scale).roundToInt() / 2 * 2).coerceAtLeast(2)
            @Suppress("DEPRECATION")
            val encoder = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(this) else MediaRecorder()
            recorder = encoder
            if (selected.audio) encoder.setAudioSource(MediaRecorder.AudioSource.MIC)
            encoder.setVideoSource(MediaRecorder.VideoSource.SURFACE)
            encoder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            encoder.setVideoEncoder(MediaRecorder.VideoEncoder.H264)
            encoder.setVideoSize(width, height)
            encoder.setVideoFrameRate(15)
            encoder.setVideoEncodingBitRate(1_500_000)
            if (selected.audio) {
                encoder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                encoder.setAudioSamplingRate(48_000)
                encoder.setAudioChannels(1)
                encoder.setAudioEncodingBitRate(96_000)
            }
            encoder.setMaxDuration(selected.durationMs)
            encoder.setMaxFileSize(MediaRecordings.MAX_BYTES)
            encoder.setOutputFile(selected.file.absolutePath)
            encoder.setOnInfoListener { _, what, _ ->
                if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED || what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) finishCapture()
            }
            encoder.setOnErrorListener { _, _, _ -> finishCapture("MOBILE_RECORDING_ENCODER_FAILED") }
            encoder.prepare()
            display = mediaProjection.createVirtualDisplay("nexum-mobile-recording", width, height,
                resources.configuration.densityDpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, encoder.surface, null, main)
            encoder.start()
            recording = true
            MediaRecordings.started(selected)
            main.postDelayed(stopAtLimit, selected.durationMs.toLong())
        } catch (error: Exception) {
            android.util.Log.w("NexumMedia", "Recording start failed (${error.javaClass.simpleName}).")
            finishCapture(if (error is SecurityException) "MOBILE_PERMISSION_REQUIRED" else "MOBILE_RECORDING_START_FAILED")
        }
        return START_NOT_STICKY
    }

    internal fun finishCapture(error: String? = null) {
        if (finishing) return
        finishing = true
        main.removeCallbacks(stopAtLimit)
        var failure = error
        if (recording) {
            try { recorder?.stop() } catch (_: Exception) { failure = "MOBILE_RECORDING_FINALIZE_FAILED" }
        }
        recording = false
        var cleanupFailed = false
        runCatching { display?.release() }.onSuccess { display = null }.onFailure { cleanupFailed = true }
        runCatching { recorder?.release() }.onSuccess { recorder = null }.onFailure { cleanupFailed = true }
        runCatching { projection?.stop() }.onSuccess { projection = null }.onFailure { cleanupFailed = true }
        if (cleanupFailed) {
            capture?.let { MediaRecordings.cleanupPending(it) }
            finishing = false
            return
        }
        capture?.let { selected ->
            var metadata: JSONObject? = null
            if (failure == null) {
                try {
                    val reader = MediaMetadataRetriever()
                    try {
                        reader.setDataSource(selected.file.absolutePath)
                        val duration = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0
                        val width = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
                        val height = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
                        val audio = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) == "yes"
                        require(duration > 0 && width > 0 && height > 0 && selected.file.length() in 1..MediaRecordings.MAX_BYTES)
                        require(!selected.audio || audio)
                        metadata = JSONObject().put("mimeType", "video/mp4").put("durationMs", duration)
                            .put("width", width).put("height", height).put("hasAudio", audio).put("bytes", selected.file.length())
                    } finally { reader.release() }
                } catch (_: Exception) { failure = "MOBILE_RECORDING_INVALID_MEDIA" }
            }
            MediaRecordings.finished(selected, metadata, failure)
        }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        finishCapture()
        super.onDestroy()
    }
}
