package com.nexum.mobile.webrtcpoc

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.audio.JavaAudioDeviceModule

/** Fixed labels and counters only: native error text can contain device-specific data. */
internal class PocAudioDiagnostics(private val context: Context, private val decodedSinkOnly: Boolean) {
    private val errors = ArrayDeque<String>()
    private var omittedErrors = 0L
    private var trackStarts = 0L
    private var trackStops = 0L
    private var recordStarts = 0L
    private var recordStops = 0L
    private var receiverAttached = false

    @Synchronized private fun error(value: String) {
        if (errors.size < 8) errors.addLast(value) else omittedErrors++
    }

    @Synchronized fun attached() { receiverAttached = true }

    val trackErrors = object : JavaAudioDeviceModule.AudioTrackErrorCallback {
        override fun onWebRtcAudioTrackInitError(message: String) { error("playout_init_failed") }
        override fun onWebRtcAudioTrackStartError(code: JavaAudioDeviceModule.AudioTrackStartErrorCode, message: String) {
            error("playout_start_${code.name.lowercase()}")
        }
        override fun onWebRtcAudioTrackError(message: String) { error("playout_runtime_failed") }
    }
    val recordErrors = object : JavaAudioDeviceModule.AudioRecordErrorCallback {
        override fun onWebRtcAudioRecordInitError(message: String) { error("capture_init_failed") }
        override fun onWebRtcAudioRecordStartError(code: JavaAudioDeviceModule.AudioRecordStartErrorCode, message: String) {
            error("capture_start_${code.name.lowercase()}")
        }
        override fun onWebRtcAudioRecordError(message: String) { error("capture_runtime_failed") }
    }
    val trackStates = object : JavaAudioDeviceModule.AudioTrackStateCallback {
        override fun onWebRtcAudioTrackStart() { synchronized(this@PocAudioDiagnostics) { trackStarts++ } }
        override fun onWebRtcAudioTrackStop() { synchronized(this@PocAudioDiagnostics) { trackStops++ } }
    }
    val recordStates = object : JavaAudioDeviceModule.AudioRecordStateCallback {
        override fun onWebRtcAudioRecordStart() { synchronized(this@PocAudioDiagnostics) { recordStarts++ } }
        override fun onWebRtcAudioRecordStop() { synchronized(this@PocAudioDiagnostics) { recordStops++ } }
    }

    @Synchronized fun json(): JSONObject {
        val result = JSONObject().put("errors", JSONArray(errors.toList())).put("omittedErrors", omittedErrors)
            .put("playoutStarts", trackStarts).put("playoutStops", trackStops)
            .put("captureStarts", recordStarts).put("captureStops", recordStops)
            .put("receiverAttached", receiverAttached).put("playoutEnabled", !decodedSinkOnly)
            .put("playoutUsage", AudioAttributes.USAGE_MEDIA).put("lowLatency", false)
        runCatching {
            val manager = context.getSystemService(AudioManager::class.java)
            result.put("managerMode", manager.mode)
                .put("outputSampleRate", manager.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE)?.toIntOrNull())
                .put("outputFramesPerBuffer", manager.getProperty(AudioManager.PROPERTY_OUTPUT_FRAMES_PER_BUFFER)?.toIntOrNull())
                .put("outputDeviceTypes", JSONArray(manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }.distinct().take(16)))
        }.onFailure { result.put("configurationUnavailable", true) }
        return result
    }
}
