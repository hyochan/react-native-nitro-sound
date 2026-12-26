package com.margelo.nitro.sound

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.net.Uri
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

// Mixes audio files into one stereo M4A file. It decodes, mixes and encodes a
// block at a time, so the length of the tracks does not matter for memory.
internal class AudioMixer(private val context: Context) {
    class Track(val uri: String, val startMs: Double, val volume: Float)

    fun mix(tracks: List<Track>, output: File) {
        // Written next to the output and moved there at the end, so a failure
        // keeps an existing file, and a track can be replaced by its own mix.
        val temporary = File.createTempFile(".mix-", ".m4a", output.absoluteFile.parentFile)
        val readers = mutableListOf<TrackReader>()
        try {
            tracks.forEach { readers += TrackReader(context, it) }
            val sampleRate = readers.maxOf { it.sampleRate }.coerceIn(8000, 48000)
            StereoEncoder(temporary, sampleRate).use { encoder ->
                writeMix(readers, sampleRate, encoder)
                encoder.finish()
            }
            if (!temporary.renameTo(output)) throw Exception("Could not write ${output.path}")
        } finally {
            readers.forEach { it.close() }
            temporary.delete()
        }
    }

    private fun writeMix(readers: List<TrackReader>, sampleRate: Int, encoder: StereoEncoder) {
        val mix = FloatArray(BLOCK_FRAMES * 2)
        var position = 0L
        while (true) {
            mix.fill(0f)
            var frames = 0
            for (reader in readers) {
                frames = maxOf(frames, reader.addTo(mix, position, BLOCK_FRAMES, sampleRate))
            }
            // Every track has ended.
            if (frames == 0) return
            encoder.write(mix, frames)
            position += frames
        }
    }

    private companion object {
        const val BLOCK_FRAMES = 1024
    }
}

// Decodes one file and gives its samples at the rate of the mix.
private class TrackReader(context: Context, private val track: AudioMixer.Track) : AutoCloseable {
    private val extractor = MediaExtractor()
    private var decoder: MediaCodec? = null
    private val info = MediaCodec.BufferInfo()
    private var inputEnded = false
    private var outputEnded = false

    var sampleRate = 0
        private set
    private var channels = 0
    private var isFloat = false

    // Only used with more than two channels.
    private var leftGains = FloatArray(0)
    private var rightGains = FloatArray(0)

    // The decoded block being read, as stereo frames, and the last frame of the
    // block before it, which the first frames of this one continue from.
    private var block = FloatArray(0)
    private var blockFrames = 0
    private var blockStart = 0L
    private val previous = FloatArray(2)

    init {
        try {
            if (track.uri.startsWith("content://") || track.uri.startsWith("file://")) {
                extractor.setDataSource(context, Uri.parse(track.uri), null)
            } else {
                extractor.setDataSource(track.uri)
            }
            val index = (0 until extractor.trackCount).firstOrNull {
                extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
            } ?: throw Exception("No audio in ${track.uri}")
            extractor.selectTrack(index)
            val format = extractor.getTrackFormat(index)
            val decoder = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME)!!)
            this.decoder = decoder
            decoder.configure(format, null, null, 0)
            decoder.start()
            // The decoder knows the real output rate, which the file's header
            // can report wrong.
            useFormat(format)
            readBlock()
        } catch (e: Exception) {
            close()
            throw Exception("Could not read ${track.uri}: ${e.message}", e)
        }
    }

    // Adds `count` frames of the mix, from `position` on, to `mix`. Returns how
    // many of them the track covers, counting the silence before it starts.
    fun addTo(mix: FloatArray, position: Long, count: Int, mixRate: Int): Int {
        val offset = Math.round(track.startMs * mixRate / 1000)
        for (i in 0 until count) {
            val frame = position + i - offset
            if (frame < 0) continue
            val source = frame.toDouble() * sampleRate / mixRate
            val whole = source.toLong()
            // Interpolates between two frames when the rates differ.
            val part = (source - whole).toFloat()
            if (!seek(whole)) return i
            val left = sample(whole, 0)
            val right = sample(whole, 1)
            if (part == 0f || !seek(whole + 1)) {
                mix[i * 2] += left * track.volume
                mix[i * 2 + 1] += right * track.volume
            } else {
                mix[i * 2] += (left + (sample(whole + 1, 0) - left) * part) * track.volume
                mix[i * 2 + 1] += (right + (sample(whole + 1, 1) - right) * part) * track.volume
            }
        }
        return count
    }

    // Reads on until `frame` is in the current block. Frames are asked for in
    // order, at most one back.
    private fun seek(frame: Long): Boolean {
        while (frame >= blockStart + blockFrames) {
            if (!readBlock()) return false
        }
        return true
    }

    private fun sample(frame: Long, channel: Int): Float {
        val index = (frame - blockStart).toInt()
        return if (index < 0) previous[channel] else block[index * 2 + channel]
    }

    // Replaces the block with the next one. Returns false, keeping it, at the
    // end of the track.
    private fun readBlock(): Boolean {
        val decoder = this.decoder ?: return false
        while (!outputEnded) {
            while (!inputEnded && feed(decoder)) Unit
            val index = decoder.dequeueOutputBuffer(info, TIMEOUT_US)
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                useFormat(decoder.outputFormat)
                continue
            }
            if (index < 0) continue
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outputEnded = true
            val hasSamples = info.size > 0
            if (hasSamples) {
                val buffer = decoder.getOutputBuffer(index)!!
                buffer.position(info.offset).limit(info.offset + info.size)
                useSamples(buffer.slice().order(ByteOrder.nativeOrder()))
            }
            decoder.releaseOutputBuffer(index, false)
            if (hasSamples) return true
        }
        return false
    }

    // Returns false when the decoder takes no more input for now.
    private fun feed(decoder: MediaCodec): Boolean {
        val index = decoder.dequeueInputBuffer(0)
        if (index < 0) return false
        val size = extractor.readSampleData(decoder.getInputBuffer(index)!!, 0)
        if (size < 0) {
            inputEnded = true
            decoder.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
        } else {
            decoder.queueInputBuffer(index, 0, size, extractor.sampleTime, 0)
            extractor.advance()
        }
        return true
    }

    private fun useFormat(format: MediaFormat) {
        sampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        isFloat = format.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
            format.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
        if (channels > 2) useLayout(format)
    }

    // Sets how much of each channel goes to the left and the right.
    private fun useLayout(format: MediaFormat) {
        var layout = if (format.containsKey(MediaFormat.KEY_CHANNEL_MASK)) {
            format.getInteger(MediaFormat.KEY_CHANNEL_MASK)
        } else 0
        // Android's own layouts leave out the two lowest bits.
        if (Integer.bitCount(layout) != channels || layout and 3 != 0) {
            layout = LAYOUTS[channels] ?: throw Exception("$channels channels are not supported")
        }
        // The channels are in the order of their bits.
        val speakers = (0 until Int.SIZE_BITS).map { 1 shl it }.filter { layout and it != 0 }
        leftGains = FloatArray(channels) { gain(speakers[it], AudioFormat.CHANNEL_OUT_FRONT_LEFT, NOT_LEFT) }
        rightGains = FloatArray(channels) { gain(speakers[it], AudioFormat.CHANNEL_OUT_FRONT_RIGHT, NOT_RIGHT) }
    }

    private fun gain(speaker: Int, front: Int, leftOut: Int): Float = when {
        speaker == front -> 1f
        speaker and leftOut != 0 -> 0f
        else -> SHARED_GAIN
    }

    // Mono plays on both sides, and more than two channels are mixed to two.
    private fun useSamples(buffer: ByteBuffer) {
        if (blockFrames > 0) {
            previous[0] = block[(blockFrames - 1) * 2]
            previous[1] = block[(blockFrames - 1) * 2 + 1]
        }
        blockStart += blockFrames
        val sampleBytes = if (isFloat) Float.SIZE_BYTES else Short.SIZE_BYTES
        blockFrames = buffer.remaining() / (sampleBytes * channels)
        if (block.size < blockFrames * 2) block = FloatArray(blockFrames * 2)
        if (channels > 2) {
            for (i in 0 until blockFrames) {
                var left = 0f
                var right = 0f
                for (channel in 0 until channels) {
                    val value = read(buffer, i * channels + channel)
                    left += value * leftGains[channel]
                    right += value * rightGains[channel]
                }
                block[i * 2] = left
                block[i * 2 + 1] = right
            }
            return
        }
        val right = if (channels > 1) 1 else 0
        for (i in 0 until blockFrames) {
            block[i * 2] = read(buffer, i * channels)
            block[i * 2 + 1] = read(buffer, i * channels + right)
        }
    }

    private fun read(buffer: ByteBuffer, index: Int): Float =
        if (isFloat) buffer.getFloat(index * Float.SIZE_BYTES)
        else buffer.getShort(index * Short.SIZE_BYTES) / 32768f

    override fun close() {
        decoder?.let { decoder ->
            runCatching { decoder.stop() }
            decoder.release()
        }
        decoder = null
        extractor.release()
    }

    private companion object {
        const val TIMEOUT_US = 10_000L
        const val SHARED_GAIN = 0.7071f

        // What a side does not play: the channels of the other side, and the
        // bass channel, as is usual. Both play the rest, such as the center.
        const val BASS = AudioFormat.CHANNEL_OUT_LOW_FREQUENCY
        const val NOT_LEFT = BASS or AudioFormat.CHANNEL_OUT_FRONT_RIGHT or
            AudioFormat.CHANNEL_OUT_FRONT_RIGHT_OF_CENTER or
            AudioFormat.CHANNEL_OUT_BACK_RIGHT or AudioFormat.CHANNEL_OUT_SIDE_RIGHT
        const val NOT_RIGHT = BASS or AudioFormat.CHANNEL_OUT_FRONT_LEFT or
            AudioFormat.CHANNEL_OUT_FRONT_LEFT_OF_CENTER or
            AudioFormat.CHANNEL_OUT_BACK_LEFT or AudioFormat.CHANNEL_OUT_SIDE_LEFT

        // For files that do not name their channels.
        val LAYOUTS = mapOf(
            3 to (AudioFormat.CHANNEL_OUT_STEREO or AudioFormat.CHANNEL_OUT_FRONT_CENTER),
            4 to AudioFormat.CHANNEL_OUT_QUAD,
            5 to (AudioFormat.CHANNEL_OUT_QUAD or AudioFormat.CHANNEL_OUT_FRONT_CENTER),
            6 to AudioFormat.CHANNEL_OUT_5POINT1,
            7 to (AudioFormat.CHANNEL_OUT_5POINT1 or AudioFormat.CHANNEL_OUT_BACK_CENTER),
            8 to AudioFormat.CHANNEL_OUT_7POINT1_SURROUND
        )
    }
}

private class StereoEncoder(output: File, private val sampleRate: Int) : AutoCloseable {
    private val encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
    private var muxer: MediaMuxer? = null
    private val info = MediaCodec.BufferInfo()
    private var muxerTrack = -1
    private var framesWritten = 0L

    init {
        try {
            muxer = MediaMuxer(output.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, sampleRate, 2)
            format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
            format.setInteger(MediaFormat.KEY_BIT_RATE, if (sampleRate >= 32000) 192_000 else 96_000)
            encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            encoder.start()
        } catch (e: Exception) {
            close()
            throw e
        }
    }

    fun write(samples: FloatArray, frames: Int) {
        var done = 0
        while (done < frames) {
            val index = nextInput()
            val buffer = encoder.getInputBuffer(index)!!.order(ByteOrder.nativeOrder())
            val count = minOf(frames - done, buffer.remaining() / FRAME_BYTES)
            for (i in done * 2 until (done + count) * 2) {
                buffer.putShort((samples[i].coerceIn(-1f, 1f) * 32767).toInt().toShort())
            }
            encoder.queueInputBuffer(index, 0, count * FRAME_BYTES, timeUs(), 0)
            framesWritten += count
            done += count
        }
    }

    fun finish() {
        encoder.queueInputBuffer(nextInput(), 0, 0, timeUs(), MediaCodec.BUFFER_FLAG_END_OF_STREAM)
        while (!drain(TIMEOUT_US)) Unit
        muxer?.stop()
    }

    private fun timeUs() = framesWritten * 1_000_000 / sampleRate

    private fun nextInput(): Int {
        while (true) {
            drain(0)
            val index = encoder.dequeueInputBuffer(TIMEOUT_US)
            if (index >= 0) return index
        }
    }

    // Writes the encoded blocks that are ready. Returns true after the last one.
    private fun drain(timeoutUs: Long): Boolean {
        val muxer = this.muxer ?: return true
        while (true) {
            val index = encoder.dequeueOutputBuffer(info, timeoutUs)
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                muxerTrack = muxer.addTrack(encoder.outputFormat)
                muxer.start()
                continue
            }
            if (index < 0) return false
            val isConfig = info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
            if (info.size > 0 && !isConfig) {
                muxer.writeSampleData(muxerTrack, encoder.getOutputBuffer(index)!!, info)
            }
            encoder.releaseOutputBuffer(index, false)
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return true
        }
    }

    override fun close() {
        runCatching { encoder.stop() }
        encoder.release()
        runCatching { muxer?.release() }
        muxer = null
    }

    private companion object {
        const val FRAME_BYTES = 4
        const val TIMEOUT_US = 10_000L
    }
}
