package com.margelo.nitro.sound

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import kotlin.concurrent.thread

// Reads the microphone next to MediaRecorder, which does not give out its
// samples. One instance reads once, from start() to stop().
internal class RecordDataCapture(
    private val audioSource: Int,
    private val sampleRate: Int,
    // Called on the reading thread.
    private val onSamples: (samples: FloatArray, count: Int) -> Unit
) {
    @Volatile private var record: AudioRecord? = null

    // The recording it runs next to has already needed the permission.
    @SuppressLint("MissingPermission")
    fun start() {
        val channel = AudioFormat.CHANNEL_IN_MONO
        val encoding = AudioFormat.ENCODING_PCM_FLOAT
        val minBytes = AudioRecord.getMinBufferSize(sampleRate, channel, encoding)
        val record = AudioRecord(
            audioSource, sampleRate, channel, encoding,
            maxOf(minBytes, FRAMES_PER_EVENT * Float.SIZE_BYTES * 4)
        )
        try {
            record.startRecording()
            check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                "The microphone did not start"
            }
        } catch (e: IllegalStateException) {
            record.release()
            throw e
        }
        this.record = record

        thread(name = "NitroSoundRecordData") {
            val samples = FloatArray(FRAMES_PER_EVENT)
            while (this.record === record) {
                val count = record.read(samples, 0, samples.size, AudioRecord.READ_BLOCKING)
                if (count <= 0) break
                onSamples(samples, count)
            }
            record.release()
        }
    }

    // Ends a read that is waiting; the thread then releases the microphone.
    fun stop() {
        val record = this.record ?: return
        this.record = null
        runCatching { record.stop() }
    }

    private companion object {
        const val FRAMES_PER_EVENT = 2048
    }
}
