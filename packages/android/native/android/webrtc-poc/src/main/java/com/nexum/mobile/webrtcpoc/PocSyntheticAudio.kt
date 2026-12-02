package com.nexum.mobile.webrtcpoc

import android.media.AudioFormat
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.LockSupport
import kotlin.math.PI
import kotlin.math.sin

/** The pinned AAR's recordingless callback supplies PCM to its standard WebRTC audio sender. */
internal class PocSyntheticAudio(private val stopping: AtomicBoolean) : JavaAudioDeviceModule.AudioBufferCallback {
    private var phase = 0.0
    private var nextBufferNs = 0L

    override fun onBuffer(buffer: ByteBuffer, format: Int, channels: Int, rate: Int, bytesRead: Int, captureTimeNs: Long): Long {
        val target = buffer.duplicate().order(ByteOrder.LITTLE_ENDIAN).apply { clear() }
        if (format != AudioFormat.ENCODING_PCM_16BIT || channels !in 1..2 || rate !in 8000..192000) {
            while (target.hasRemaining()) target.put(0)
            return System.nanoTime()
        }
        val frames = target.remaining() / (2 * channels)
        val now = System.nanoTime()
        if (nextBufferNs == 0L || now - nextBufferNs > 100_000_000L) nextBufferNs = now
        // The AAR's recordingless path has no AudioRecord.read() to provide a hardware clock.
        // Pace each PCM block here; waking in <=1ms slices also makes stop bounded.
        while (!stopping.get()) {
            val remaining = nextBufferNs - System.nanoTime()
            if (remaining <= 0) break
            LockSupport.parkNanos(minOf(remaining, 1_000_000L))
        }
        val timestamp = System.nanoTime()
        repeat(frames) {
            val sample = if (stopping.get()) 0 else (sin(phase) * 0.25 * Short.MAX_VALUE).toInt()
            repeat(channels) { target.putShort(sample.toShort()) }
            phase = (phase + 2.0 * PI * 440.0 / rate) % (2.0 * PI)
        }
        while (target.hasRemaining()) target.put(0)
        nextBufferNs += frames * 1_000_000_000L / rate
        return timestamp
    }
}
