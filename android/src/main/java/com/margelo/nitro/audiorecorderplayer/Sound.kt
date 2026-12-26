package com.margelo.nitro.sound

import android.media.AudioManager
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.content.Context
import com.facebook.react.bridge.ReactApplicationContext
import com.margelo.nitro.NitroModules
import com.margelo.nitro.audiorecorderplayer.Logger
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Promise
import java.io.File
import java.nio.ByteOrder
import java.util.Locale
import java.util.Timer
import java.util.TimerTask
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlin.math.log10

class HybridSound : HybridSoundSpec() {
    // Recorder state is owned by recorderExecutor: every startRecorder(),
    // stopRecorder(), pauseRecorder() and resumeRecorder() call runs its work
    // there, one at a time, in the order the calls were made. Its one thread
    // exits when idle, so an instance holds no thread between calls.
    @Volatile private var mediaRecorder: MediaRecorder? = null
    private var mediaPlayer: MediaPlayer? = null
    private var currentRecordingPath: String? = null
    private val recorderExecutor = ThreadPoolExecutor(
        0, 1, 30L, TimeUnit.SECONDS, LinkedBlockingQueue()
    )

    // Runs with the recorder while there is a record data listener. Changed only
    // on recorderExecutor.
    @Volatile private var recordDataCapture: RecordDataCapture? = null
    private var recordDataSource = MediaRecorder.AudioSource.MIC
    private var recordDataSampleRate = DEFAULT_SAMPLE_RATE

    // Whether the current recording started with a record data listener. A
    // resume does not begin to send samples for a recording that sent none.
    private var sendsRecordData = false

    // Returned by repeated stopRecorder() calls so every call yields the same
    // file URI instead of a sentinel string a caller could mistake for a path.
    private var lastRecordingUri: String? = null

    @Volatile private var recordTimer: Timer? = null
    private var playTimer: Timer? = null
    private val mediaPlayerLock = Any()
    private var preparingMediaPlayer: MediaPlayer? = null
    private var playerStartCancellation: (() -> Unit)? = null
    private var playerGeneration = 0L
    // A speed set while the player was not playing. Guarded by mediaPlayerLock.
    private var pendingPlaybackSpeed: Double? = null
    // Where the current track pauses on its own (ms). Once it paused there, a
    // resume plays on; a seek or the natural end arms the position again.
    // Guarded by mediaPlayerLock.
    private var endPositionMs: Double? = null
    private var endPositionReached = false
    private var hasPlayedToEnd = false
    private var endPositionTimer: Timer? = null

    private var recordBackListener: ((recordingMeta: RecordBackType) -> Unit)? = null
    @Volatile private var recordDataListener: ((data: RecordDataType) -> Unit)? = null
    private var playBackListener: ((playbackMeta: PlayBackType) -> Unit)? = null
    private var playbackEndListener: ((playbackEndMeta: PlaybackEndType) -> Unit)? = null

    private var subscriptionDuration: Long = 60L
    // Both use the monotonic clock, so a system time change cannot move them.
    private var recordStartTime: Long = 0L
    private var pausedRecordTime: Long = 0L
    // Owned by recorderExecutor.
    private var isRecorderPaused = false
    private var meteringEnabled: Boolean = false
    
    // Metering-related properties
    private var lastMeteringUpdateTime = 0L
    private var lastMeteringValue = SILENCE_THRESHOLD_DB

    private val handler = Handler(Looper.getMainLooper())

    private val context: Context
        get() = NitroModules.applicationContext ?: throw IllegalStateException("Application context not available")

    // Named constants with documentation
    companion object {
      /**
       * Minimum amplitude value to prevent log10(0) which would return negative infinity.
       * This represents the noise floor for audio metering calculations.
       */
      private const val MIN_AMPLITUDE_EPSILON = 1e-10

      /**
       * Silence threshold in decibels. Values below this are considered silence.
       * -160 dB is effectively digital silence.
       */
      private const val SILENCE_THRESHOLD_DB = -160.0

      /**
       * Maximum amplitude value from MediaRecorder.getMaxAmplitude().
       * Used for normalizing amplitude values to 0.0-1.0 range.
       */
      private const val MAX_AMPLITUDE_VALUE = 32767.0

      /**
       * Minimum interval between metering calculations to optimize performance.
       * Limits metering updates to 10Hz maximum (every 100ms).
       */
      private const val METERING_UPDATE_INTERVAL_MS = 100L

      /**
       * Maximum decibel level representing full scale amplitude (0 dB).
       */
      private const val MAX_DECIBEL_LEVEL = 0.0

      /**
       * Default metering value when metering is disabled.
       */
      private const val METERING_DISABLED_VALUE = 0.0

      /**
       * How long startRecorder() waits for the system to report the new
       * recording's configuration before treating it as not silenced.
       */
      private const val SILENCE_CHECK_TIMEOUT_MS = 500L

      private const val SILENCE_CHECK_INTERVAL_MS = 20L

      private const val DEFAULT_SAMPLE_RATE = 48000

      private const val MICROPHONE_SILENCED_MESSAGE =
          "Microphone is in use by another app; the recording would be silent"
    }

    // Recording methods
    override fun startRecorder(
        uri: String?,
        audioSets: AudioSet?,
        meteringEnabled: Boolean?
    ): Promise<String> {
        val promise = Promise<String>()

                // Sanitize audioSets to ignore iOS-specific fields on Android to prevent crashes
        val sanitizedAudioSets = audioSets?.copy(
            AVEncoderAudioQualityKeyIOS = null,
            AVModeIOS = null,
            AVEncodingOptionIOS = null,
            AVFormatIDKeyIOS = null,
            AVNumberOfChannelsKeyIOS = null,
            AVLinearPCMBitDepthKeyIOS = null,
            AVLinearPCMIsBigEndianKeyIOS = null,
            AVLinearPCMIsFloatKeyIOS = null,
            AVLinearPCMIsNonInterleavedIOS = null,
            AVSampleRateKeyIOS = null
        )

        // A listener added while this start waits is for the next recording.
        val hadDataListener = recordDataListener != null

        // Runs after every earlier recorder call on this instance has settled,
        // and before any later one starts.
        recorderExecutor.execute {
            var starting: MediaRecorder? = null
            var replacedRecording = false
            try {
            // For audio metering
            this.meteringEnabled = meteringEnabled ?: false

            // A start has no finished recording for a later stop to repeat.
            lastRecordingUri = null

            // Create file path
            val filePath = uri?.let(::toFilePath) ?: run {
                val dir = context.filesDir
                val fileName = "sound_${System.currentTimeMillis()}.mp4"
                File(dir, fileName).absolutePath
            }
            // A new start replaces the recording this instance was making.
            mediaRecorder?.let { previous ->
                replacedRecording = true
                mediaRecorder = null
                currentRecordingPath = null
                isRecorderPaused = false
                handler.post { stopRecordTimer() }
                stopRecordDataCapture()
                runCatching { previous.stop() }
                previous.release()
            }

            // Initialize MediaRecorder
            val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(context)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }.also { starting = it }.apply {
                // Set audio source
                val audioSource = when (sanitizedAudioSets?.AudioSourceAndroid) {
                    AudioSourceAndroidType.DEFAULT -> MediaRecorder.AudioSource.DEFAULT
                    AudioSourceAndroidType.MIC -> MediaRecorder.AudioSource.MIC
                    AudioSourceAndroidType.VOICE_UPLINK -> MediaRecorder.AudioSource.VOICE_UPLINK
                    AudioSourceAndroidType.VOICE_DOWNLINK -> MediaRecorder.AudioSource.VOICE_DOWNLINK
                    AudioSourceAndroidType.VOICE_CALL -> MediaRecorder.AudioSource.VOICE_CALL
                    AudioSourceAndroidType.CAMCORDER -> MediaRecorder.AudioSource.CAMCORDER
                    AudioSourceAndroidType.VOICE_RECOGNITION -> MediaRecorder.AudioSource.VOICE_RECOGNITION
                    AudioSourceAndroidType.VOICE_COMMUNICATION -> MediaRecorder.AudioSource.VOICE_COMMUNICATION
                    AudioSourceAndroidType.REMOTE_SUBMIX -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                        MediaRecorder.AudioSource.REMOTE_SUBMIX
                    } else {
                        MediaRecorder.AudioSource.MIC
                    }
                    AudioSourceAndroidType.UNPROCESSED -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                        MediaRecorder.AudioSource.UNPROCESSED
                    } else {
                        MediaRecorder.AudioSource.MIC
                    }
                    AudioSourceAndroidType.RADIO_TUNER -> MediaRecorder.AudioSource.MIC // Not available in standard API
                    AudioSourceAndroidType.HOTWORD -> MediaRecorder.AudioSource.MIC // Not available in standard API
                    null -> MediaRecorder.AudioSource.MIC
                }
                setAudioSource(audioSource)
                recordDataSource = audioSource

                // Set output format
                val outputFormat = when (sanitizedAudioSets?.OutputFormatAndroid) {
                    OutputFormatAndroidType.DEFAULT -> MediaRecorder.OutputFormat.DEFAULT
                    OutputFormatAndroidType.THREE_GPP -> MediaRecorder.OutputFormat.THREE_GPP
                    OutputFormatAndroidType.MPEG_4 -> MediaRecorder.OutputFormat.MPEG_4
                    OutputFormatAndroidType.AMR_NB -> MediaRecorder.OutputFormat.AMR_NB
                    OutputFormatAndroidType.AMR_WB -> MediaRecorder.OutputFormat.AMR_WB
                    OutputFormatAndroidType.AAC_ADIF -> MediaRecorder.OutputFormat.MPEG_4 // AAC_ADIF not available
                    OutputFormatAndroidType.AAC_ADTS -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN) {
                        MediaRecorder.OutputFormat.AAC_ADTS
                    } else {
                        MediaRecorder.OutputFormat.MPEG_4
                    }
                    OutputFormatAndroidType.OUTPUT_FORMAT_RTP_AVP -> MediaRecorder.OutputFormat.MPEG_4 // RTP_AVP not available
                    OutputFormatAndroidType.MPEG_2_TS -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.HONEYCOMB) {
                        MediaRecorder.OutputFormat.MPEG_2_TS
                    } else {
                        MediaRecorder.OutputFormat.MPEG_4
                    }
                    OutputFormatAndroidType.WEBM -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        MediaRecorder.OutputFormat.WEBM
                    } else {
                        MediaRecorder.OutputFormat.MPEG_4
                    }
                    null -> MediaRecorder.OutputFormat.MPEG_4
                }
                setOutputFormat(outputFormat)

                // Set audio encoder
                val audioEncoder = when (sanitizedAudioSets?.AudioEncoderAndroid) {
                    AudioEncoderAndroidType.DEFAULT -> MediaRecorder.AudioEncoder.DEFAULT
                    AudioEncoderAndroidType.AMR_NB -> MediaRecorder.AudioEncoder.AMR_NB
                    AudioEncoderAndroidType.AMR_WB -> MediaRecorder.AudioEncoder.AMR_WB
                    AudioEncoderAndroidType.AAC -> MediaRecorder.AudioEncoder.AAC
                    AudioEncoderAndroidType.HE_AAC -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN) {
                        MediaRecorder.AudioEncoder.HE_AAC
                    } else {
                        MediaRecorder.AudioEncoder.AAC
                    }
                    AudioEncoderAndroidType.AAC_ELD -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN) {
                        MediaRecorder.AudioEncoder.AAC_ELD
                    } else {
                        MediaRecorder.AudioEncoder.AAC
                    }
                    AudioEncoderAndroidType.VORBIS -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        MediaRecorder.AudioEncoder.VORBIS
                    } else {
                        MediaRecorder.AudioEncoder.AAC
                    }
                    null -> MediaRecorder.AudioEncoder.AAC
                }
                setAudioEncoder(audioEncoder)

                // Apply sane defaults based on AudioQuality when explicit values are missing
                // Default to HIGH if not provided
                val audioQuality = sanitizedAudioSets?.AudioQuality ?: AudioQualityType.HIGH

                // Define quality presets to avoid repetition
                data class QualitySettings(val samplingRate: Int, val channels: Int, val bitrate: Int)
                val presets = mapOf(
                    AudioQualityType.LOW to QualitySettings(22050, 1, 64000),
                    AudioQualityType.MEDIUM to QualitySettings(44100, 1, 128000),
                    AudioQualityType.HIGH to QualitySettings(48000, 2, 192000)
                )
                val defaults = presets[audioQuality]

                // Apply settings with explicit overrides taking precedence
                val samplingRate = sanitizedAudioSets?.AudioSamplingRate?.toInt() ?: defaults?.samplingRate
                samplingRate?.let { setAudioSamplingRate(it) }
                recordDataSampleRate = samplingRate ?: DEFAULT_SAMPLE_RATE

                val channels = sanitizedAudioSets?.AudioChannels?.toInt() ?: defaults?.channels
                channels?.let { setAudioChannels(it) }

                val bitrate = sanitizedAudioSets?.AudioEncodingBitRate?.toInt() ?: defaults?.bitrate
                bitrate?.let { setAudioEncodingBitRate(it) }

                // Set output file
                setOutputFile(filePath)

                prepare()
            }
                recorder.start()
                val startedAt = SystemClock.elapsedRealtime()

                // Since Android 10, start() succeeds while another app holds the
                // microphone, and this recorder only captures silence (#614).
                // Reject instead, as iOS does when it cannot activate the session.
                if (isSilencedByAnotherApp(recorder)) {
                    runCatching { recorder.stop() }
                    recorder.release()
                    starting = null
                    File(filePath).delete()
                    if (replacedRecording) notifyRecordingEnded()
                    handler.post { promise.reject(Exception(MICROPHONE_SILENCED_MESSAGE)) }
                    return@execute
                }

                mediaRecorder = recorder
                currentRecordingPath = filePath
                starting = null
                recordStartTime = startedAt
                pausedRecordTime = 0L
                isRecorderPaused = false

                val fileUri = Uri.fromFile(File(filePath)).toString()
                handler.post {
                    startRecordTimer()
                    promise.resolve(fileUri)
                }
                sendsRecordData = hadDataListener && recordDataListener != null
                startRecordDataCapture()
            } catch (e: Exception) {
                // A recorder whose setup or start() threw was never adopted;
                // release it so it doesn't keep holding the audio input.
                starting?.release()
                if (replacedRecording) notifyRecordingEnded()
                handler.post { promise.reject(e) }
            }
        }

        return promise
    }

    // Runs on recorderExecutor. The recording itself does not need the samples,
    // so it goes on when they are not available. Before Android 10 a second
    // reader could take the microphone away from the recording.
    private fun startRecordDataCapture() {
        stopRecordDataCapture()
        if (!sendsRecordData) return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            Logger.w("Record data needs Android 10 or later")
            return
        }
        val sampleRate = recordDataSampleRate
        lateinit var capture: RecordDataCapture
        capture = RecordDataCapture(recordDataSource, sampleRate) { samples, count ->
            val buffer = ArrayBuffer.allocate(count * Float.SIZE_BYTES)
            buffer.getBuffer(false).order(ByteOrder.nativeOrder()).asFloatBuffer()
                .put(samples, 0, count)
            handler.post {
                if (recordDataCapture === capture) {
                    recordDataListener?.invoke(RecordDataType(buffer, sampleRate.toDouble()))
                }
            }
        }
        recordDataCapture = capture
        try {
            capture.start()
        } catch (e: Exception) {
            recordDataCapture = null
            Logger.w("Record data is not available", e)
        }
    }

    private fun stopRecordDataCapture() {
        recordDataCapture?.stop()
        recordDataCapture = null
    }

    // A start that replaced a recording and then failed leaves nothing
    // recording; tell the record listener, as stopRecorder() callers expect.
    private fun notifyRecordingEnded() {
        handler.post {
            recordBackListener?.invoke(
                RecordBackType(
                    isRecording = false,
                    currentPosition = 0.0,
                    currentMetering = null,
                    recordSecs = 0.0
                )
            )
        }
    }

    // The system reports the recording's configuration, including whether
    // another app's capture silences it, shortly after start() (API 29+).
    // Runs on recorderExecutor, so it blocks only later recorder calls.
    private fun isSilencedByAnotherApp(recorder: MediaRecorder): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
        val startedAt = SystemClock.elapsedRealtime()
        while (true) {
            val config = runCatching { recorder.activeRecordingConfiguration }.getOrNull()
            if (config != null) return config.isClientSilenced
            if (SystemClock.elapsedRealtime() - startedAt >= SILENCE_CHECK_TIMEOUT_MS) return false
            Thread.sleep(SILENCE_CHECK_INTERVAL_MS)
        }
    }

    // Every recorder call settles on the main thread, together with its timer
    // change. This keeps the results in call order, and a pause made right after
    // startRecorder() cannot be undone by that timer starting late.
    override fun pauseRecorder(): Promise<String> {
        val promise = Promise<String>()
        recorderExecutor.execute {
            try {
                val recorder = mediaRecorder
                if (recorder == null || isRecorderPaused) {
                    throw Exception("Recorder is not recording")
                }
                recorder.pause()
                pausedRecordTime = SystemClock.elapsedRealtime() - recordStartTime
                isRecorderPaused = true
                stopRecordDataCapture()
                endRecordTimer { promise.resolve("Recorder paused") }
            } catch (e: Exception) {
                handler.post { promise.reject(e) }
            }
        }
        return promise
    }

    override fun resumeRecorder(): Promise<String> {
        val promise = Promise<String>()
        recorderExecutor.execute {
            try {
                val recorder = mediaRecorder ?: throw Exception("Recorder is not recording")
                if (!isRecorderPaused) throw Exception("Recorder is already recording")
                recorder.resume()
                recordStartTime = SystemClock.elapsedRealtime() - pausedRecordTime
                isRecorderPaused = false
                handler.post {
                    startRecordTimer()
                    promise.resolve("Recorder resumed")
                }
                startRecordDataCapture()
            } catch (e: Exception) {
                handler.post { promise.reject(e) }
            }
        }
        return promise
    }

    override fun stopRecorder(): Promise<String> {
        val promise = Promise<String>()

        recorderExecutor.execute {
            val recorder = mediaRecorder
            val path = currentRecordingPath
            if (recorder == null) {
                // stopRecorder is idempotent: a second call after the recorder
                // was already stopped resolves with the same URI as the first
                // one, so a double-tapped stop button cannot hand the caller a
                // sentinel string where it expects a file path (#789, #693).
                val uri = lastRecordingUri ?: "recorder already stopped"
                endRecordTimer { promise.resolve(uri) }
                return@execute
            }
            mediaRecorder = null
            currentRecordingPath = null
            isRecorderPaused = false
            stopRecordDataCapture()

            try {
                recorder.apply {
                    stop()
                    release()
                }

                // Reset metering state
                meteringEnabled = false
                lastMeteringUpdateTime = 0L
                lastMeteringValue = SILENCE_THRESHOLD_DB

                val fileUri = path?.let { Uri.fromFile(File(it)).toString() }
                if (fileUri != null) lastRecordingUri = fileUri
                endRecordTimer {
                    if (fileUri != null) {
                        promise.resolve(fileUri)
                    } else {
                        promise.reject(Exception("Recorder not started or path is unavailable."))
                    }
                }
            } catch (e: Exception) {
                recorder.release()

                // Reset metering state even on error
                meteringEnabled = false
                lastMeteringUpdateTime = 0L
                lastMeteringValue = SILENCE_THRESHOLD_DB

                endRecordTimer { promise.reject(e) }
            }
        }

        return promise
    }

    // Playback methods
    override fun startPlayer(
        uri: String?,
        httpHeaders: Map<String, String>?
    ): Promise<String> {
        val promise = Promise<String>()
        val isPromiseSettled = java.util.concurrent.atomic.AtomicBoolean(false)

        if (uri == null) {
            promise.reject(Exception("URI is required"))
            return promise
        }

        val rejectSuperseded = {
            if (isPromiseSettled.compareAndSet(false, true)) {
                promise.reject(Exception("Player start was superseded"))
            }
        }

        // Take this start's generation and supersede the previous start or
        // player here, on the calling thread, so starts and stops take effect
        // in the order they were called. Registering inside the coroutine let
        // a later stopPlayer() or startPlayer() run first and miss this start.
        val generation: Long
        val previousPlayer: MediaPlayer?
        val previousPreparingPlayer: MediaPlayer?
        val cancelPreviousStart: (() -> Unit)?
        synchronized(mediaPlayerLock) {
            generation = ++playerGeneration
            previousPlayer = mediaPlayer
            previousPreparingPlayer = preparingMediaPlayer
            cancelPreviousStart = playerStartCancellation
            mediaPlayer = null
            preparingMediaPlayer = null
            pendingPlaybackSpeed = null
            hasPlayedToEnd = false
            clearEndPosition()
            playerStartCancellation = rejectSuperseded
        }
        cancelPreviousStart?.invoke()
        stopPlayTimer()

        // Return immediately and process in background
        CoroutineScope(Dispatchers.IO).launch {
            previousPlayer?.let(::releaseMediaPlayer)
            if (previousPreparingPlayer !== previousPlayer) {
                previousPreparingPlayer?.let(::releaseMediaPlayer)
            }

            // Created here, off the JS thread, so its callbacks keep using the
            // main looper. Adopted only if no later start or stop came first;
            // that call already rejected this start.
            val player = MediaPlayer()
            val adopted = synchronized(mediaPlayerLock) {
                if (playerGeneration == generation) {
                    preparingMediaPlayer = player
                    true
                } else {
                    false
                }
            }
            if (!adopted) {
                releaseMediaPlayer(player)
                rejectSuperseded()
                return@launch
            }

            try {
                player.apply {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        setAudioAttributes(
                            android.media.AudioAttributes.Builder()
                                .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
                                .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MUSIC)
                                .build()
                        )
                    } else {
                        @Suppress("DEPRECATION")
                        setAudioStreamType(AudioManager.STREAM_MUSIC)
                    }

                    setOnErrorListener { failedPlayer, what, extra ->
                        handler.post {
                            val isCurrent = synchronized(mediaPlayerLock) {
                                if (
                                    playerGeneration == generation &&
                                    (
                                        mediaPlayer === failedPlayer ||
                                            preparingMediaPlayer === failedPlayer
                                    )
                                ) {
                                    if (mediaPlayer === failedPlayer) mediaPlayer = null
                                    if (preparingMediaPlayer === failedPlayer) {
                                        preparingMediaPlayer = null
                                    }
                                    playerStartCancellation = null
                                    playerGeneration++
                                    clearEndPosition()
                                    true
                                } else {
                                    false
                                }
                            }
                            if (isCurrent) {
                                stopPlayTimer()
                                releaseMediaPlayer(failedPlayer)
                                if (isPromiseSettled.compareAndSet(false, true)) {
                                    promise.reject(
                                        Exception("MediaPlayer error: what=$what, extra=$extra")
                                    )
                                }
                            }
                        }
                        true
                    }

                    setOnCompletionListener { completedPlayer ->
                        val safeDuration = synchronized(mediaPlayerLock) {
                            if (
                                playerGeneration != generation ||
                                mediaPlayer !== completedPlayer
                            ) {
                                return@setOnCompletionListener
                            }
                            cancelEndPositionTimer()
                            endPositionReached = false
                            hasPlayedToEnd = true
                            try {
                                completedPlayer.duration.toDouble()
                            } catch (_: IllegalStateException) {
                                0.0
                            }
                        }

                        handler.post {
                            val isActive = synchronized(mediaPlayerLock) {
                                playerGeneration == generation &&
                                    mediaPlayer === completedPlayer
                            }
                            if (!isActive) return@post

                            stopPlayTimer()
                            playBackListener?.invoke(
                                PlayBackType(
                                    isMuted = false,
                                    duration = safeDuration,
                                    currentPosition = safeDuration
                                )
                            )

                            playbackEndListener?.invoke(
                                PlaybackEndType(
                                    duration = safeDuration,
                                    currentPosition = safeDuration
                                )
                            )
                        }
                    }

                    setOnPreparedListener { preparedPlayer ->
                        handler.post {
                            val shouldStart = synchronized(mediaPlayerLock) {
                                if (
                                    playerGeneration == generation &&
                                    preparingMediaPlayer === preparedPlayer
                                ) {
                                    preparingMediaPlayer = null
                                    mediaPlayer = preparedPlayer
                                    true
                                } else {
                                    false
                                }
                            }

                            if (!shouldStart) {
                                releaseMediaPlayer(preparedPlayer)
                                rejectSuperseded()
                                return@post
                            }

                            try {
                                preparedPlayer.start()

                                val shouldResolve = synchronized(mediaPlayerLock) {
                                    if (
                                        playerGeneration == generation &&
                                        mediaPlayer === preparedPlayer &&
                                        isPromiseSettled.compareAndSet(false, true)
                                    ) {
                                        playerStartCancellation = null
                                        startPlayTimer()
                                        // One set just before the start.
                                        scheduleEndPosition()
                                        true
                                    } else {
                                        false
                                    }
                                }

                                if (shouldResolve) {
                                    promise.resolve(uri)
                                } else {
                                    rejectSuperseded()
                                }
                            } catch (e: Exception) {
                                val isCurrent = synchronized(mediaPlayerLock) {
                                    if (
                                        playerGeneration == generation &&
                                        mediaPlayer === preparedPlayer
                                    ) {
                                        mediaPlayer = null
                                        playerStartCancellation = null
                                        playerGeneration++
                                        true
                                    } else {
                                        false
                                    }
                                }
                                if (isCurrent) {
                                    stopPlayTimer()
                                    releaseMediaPlayer(preparedPlayer)
                                }
                                if (isPromiseSettled.compareAndSet(false, true)) {
                                    promise.reject(
                                        Exception("Failed to start MediaPlayer: ${e.message}", e)
                                    )
                                }
                            }
                        }
                    }

                    when {
                        uri.startsWith("http") -> {
                            val headers = httpHeaders ?: emptyMap()
                            setDataSource(context, Uri.parse(uri), headers)
                        }
                        uri.startsWith("content://") || uri.startsWith("android.resource://") -> {
                            setDataSource(context, Uri.parse(uri))
                        }
                        uri.startsWith("file://") -> {
                            setDataSource(context, Uri.parse(uri))
                        }
                        else -> {
                            setDataSource(uri)
                        }
                    }

                    prepareAsync()
                }
            } catch (e: Exception) {
                val isCurrent = synchronized(mediaPlayerLock) {
                    if (
                        playerGeneration == generation &&
                        (
                            mediaPlayer === player ||
                                preparingMediaPlayer === player
                        )
                    ) {
                        if (mediaPlayer === player) mediaPlayer = null
                        if (preparingMediaPlayer === player) preparingMediaPlayer = null
                        playerStartCancellation = null
                        playerGeneration++
                        true
                    } else {
                        false
                    }
                }
                if (isCurrent) stopPlayTimer()
                releaseMediaPlayer(player)
                if (isPromiseSettled.compareAndSet(false, true)) {
                    promise.reject(e)
                }
            }
        }

        return promise
    }

    override fun stopPlayer(): Promise<String> {
        val promise = Promise<String>()

        // Detach the player and cancel a pending start here, on the calling
        // thread, so a stopPlayer() made right after startPlayer() always
        // finds that start and rejects it as superseded.
        val player: MediaPlayer?
        val preparingPlayer: MediaPlayer?
        val cancelPendingStart: (() -> Unit)?
        synchronized(mediaPlayerLock) {
            playerGeneration++
            player = mediaPlayer
            preparingPlayer = preparingMediaPlayer
            cancelPendingStart = playerStartCancellation
            mediaPlayer = null
            preparingMediaPlayer = null
            playerStartCancellation = null
            clearEndPosition()
        }
        cancelPendingStart?.invoke()
        stopPlayTimer()

        // Return immediately and release in background
        CoroutineScope(Dispatchers.IO).launch {
            try {
                player?.let(::releaseMediaPlayer)
                if (preparingPlayer !== player) {
                    preparingPlayer?.let(::releaseMediaPlayer)
                }

                promise.resolve("Player stopped")
            } catch (e: Exception) {
                promise.reject(e)
            }
        }

        return promise
    }

    override fun pausePlayer(): Promise<String> {
        return Promise.parallel {
            synchronized(mediaPlayerLock) {
                val player = mediaPlayer ?: throw Exception("No player instance")
                player.pause()
                stopPlayTimer()
                cancelEndPositionTimer()
            }
            "Player paused"
        }
    }

    override fun resumePlayer(): Promise<String> {
        return Promise.parallel {
            synchronized(mediaPlayerLock) {
                // Rejecting instead of silently succeeding matches iOS; a released
                // player otherwise makes resume look like a no-op with no error (#626).
                val player = mediaPlayer ?: throw Exception("No player instance")
                // start() rewinds a finished track, but the position still reads
                // as the end for a moment. Rewinding first avoids that.
                if (hasPlayedToEnd && endPositionMs != null) player.seekTo(0)
                hasPlayedToEnd = false
                player.start()
                pendingPlaybackSpeed?.let { speed ->
                    pendingPlaybackSpeed = null
                    runCatching { applyPlaybackSpeed(player, speed) }
                        .onFailure { Logger.w("Could not apply playback speed $speed", it) }
                }
                startPlayTimer()
                scheduleEndPosition()
            }
            "Player resumed"
        }
    }

    override fun seekToPlayer(time: Double): Promise<String> {
        return Promise.parallel {
            synchronized(mediaPlayerLock) {
                val player = mediaPlayer ?: throw Exception("No player instance")
                player.seekTo(time.toInt())
                endPositionReached = false
                hasPlayedToEnd = false
                scheduleEndPosition()
            }
            "Seeked to ${time}ms"
        }
    }

    override fun setVolume(volume: Double): Promise<String> {
        return Promise.parallel {
            val volumeFloat = volume.toFloat()
            synchronized(mediaPlayerLock) {
                val player = mediaPlayer ?: throw Exception("No player instance")
                player.setVolume(volumeFloat, volumeFloat)
            }
            "Volume set to $volume"
        }
    }

    override fun setPlaybackSpeed(playbackSpeed: Double): Promise<String> {
        return Promise.parallel {
            synchronized(mediaPlayerLock) {
                val player = mediaPlayer ?: throw Exception("No player instance")
                // Setting a speed starts a MediaPlayer that is not playing, so
                // a paused player gets it from resumePlayer() instead.
                if (player.isPlaying) {
                    applyPlaybackSpeed(player, playbackSpeed)
                    scheduleEndPosition()
                } else {
                    pendingPlaybackSpeed = playbackSpeed
                }
            }
            "Playback speed set to $playbackSpeed"
        }
    }

    override fun setPlaybackEndPosition(positionMs: Double): Promise<String> {
        return Promise.parallel {
            synchronized(mediaPlayerLock) {
                if (mediaPlayer == null) throw Exception("No player instance")
                clearEndPosition()
                if (positionMs > 0 && positionMs.isFinite()) endPositionMs = positionMs
                scheduleEndPosition()
            }
            "Playback end position set to ${positionMs}ms"
        }
    }

    // Called with mediaPlayerLock held, whenever playback starts, moves or
    // changes speed. A track that is already there plays on.
    private fun scheduleEndPosition() {
        cancelEndPositionTimer()
        val player = mediaPlayer ?: return
        val end = endPositionMs ?: return
        if (endPositionReached || !player.isPlaying) return
        if (player.currentPosition >= end) return
        val timer = Timer()
        endPositionTimer = timer
        scheduleEndPositionCheck(timer, player, end)
    }

    // Called with mediaPlayerLock held.
    private fun scheduleEndPositionCheck(timer: Timer, player: MediaPlayer, end: Double) {
        val speed = runCatching { player.playbackParams.speed }.getOrDefault(1f).coerceAtLeast(0.01f)
        val remaining = ((end - player.currentPosition) / speed).toLong().coerceAtLeast(1L)
        timer.schedule(object : TimerTask() {
            override fun run() {
                synchronized(mediaPlayerLock) {
                    if (endPositionTimer !== timer || mediaPlayer !== player) return
                    try {
                        if (!player.isPlaying) {
                            cancelEndPositionTimer()
                        } else if (player.currentPosition < end) {
                            // Playback can start late or stall while loading.
                            scheduleEndPositionCheck(timer, player, end)
                        } else {
                            pauseAtEndPosition(player)
                        }
                    } catch (e: IllegalStateException) {
                        cancelEndPositionTimer()
                        Logger.w("Could not pause at the end position", e)
                    }
                }
            }
        }, remaining)
    }

    // Called with mediaPlayerLock held.
    private fun pauseAtEndPosition(player: MediaPlayer) {
        cancelEndPositionTimer()
        player.pause()
        endPositionReached = true
        stopPlayTimer()
        val generation = playerGeneration
        val duration = player.duration.toDouble()
        val position = player.currentPosition.toDouble()
        handler.post {
            // A resume in the meantime has already ended this pause.
            val isPaused = synchronized(mediaPlayerLock) {
                playerGeneration == generation && mediaPlayer === player && !player.isPlaying
            }
            if (!isPaused) return@post
            playBackListener?.invoke(
                PlayBackType(isMuted = false, duration = duration, currentPosition = position)
            )
            playbackEndListener?.invoke(
                PlaybackEndType(duration = duration, currentPosition = position)
            )
        }
    }

    private fun cancelEndPositionTimer() {
        endPositionTimer?.cancel()
        endPositionTimer = null
    }

    private fun clearEndPosition() {
        cancelEndPositionTimer()
        endPositionMs = null
        endPositionReached = false
    }

    private fun applyPlaybackSpeed(player: MediaPlayer, speed: Double) {
        val params = try {
            player.playbackParams
        } catch (_: Exception) {
            android.media.PlaybackParams()
        }
        params.speed = speed.toFloat()
        player.playbackParams = params
    }

    // Subscription
    override fun setSubscriptionDuration(sec: Double) {
        // Timer rejects a period that is not positive.
        subscriptionDuration = (sec * 1000).toLong().coerceAtLeast(1L)
    }

    // Listeners
    override fun addRecordBackListener(callback: (recordingMeta: RecordBackType) -> Unit) {
        recordBackListener = callback
    }

    override fun removeRecordBackListener() {
        recordBackListener = null
    }

    override fun addRecordDataListener(callback: (data: RecordDataType) -> Unit) {
        recordDataListener = callback
    }

    override fun removeRecordDataListener() {
        recordDataListener = null
        recorderExecutor.execute {
            sendsRecordData = false
            stopRecordDataCapture()
        }
    }

    override fun addPlayBackListener(callback: (playbackMeta: PlayBackType) -> Unit) {
        playBackListener = callback
    }

    override fun removePlayBackListener() {
        playBackListener = null
    }

    override fun addPlaybackEndListener(callback: (playbackEndMeta: PlaybackEndType) -> Unit) {
        handler.post {
            playbackEndListener = callback
        }
    }

    override fun removePlaybackEndListener() {
        handler.post {
            playbackEndListener = null
        }
    }

    override fun mixAudio(tracks: Array<AudioMixTrack>, outputUri: String?): Promise<String> {
        return Promise.parallel {
            if (tracks.isEmpty()) throw Exception("No tracks to mix")
            for (track in tracks) {
                if (!(track.startMs >= 0 && track.startMs.isFinite())) {
                    throw Exception("Invalid startMs: ${track.startMs}")
                }
                if (track.volume !in 0.0..1.0) throw Exception("Invalid volume: ${track.volume}")
            }
            val output = outputUri?.let { File(toFilePath(it)) }
                ?: File(context.filesDir, "sound_mix_${UUID.randomUUID()}.m4a")
            AudioMixer(context).mix(
                tracks.map { AudioMixer.Track(it.uri, it.startMs, it.volume.toFloat()) },
                output
            )
            Uri.fromFile(output).toString()
        }
    }

    // Utility methods
    override fun mmss(secs: Double): String {
        if (!secs.isFinite()) return mmss(0.0)
        val totalSeconds = secs.toInt()
        val minutes = totalSeconds / 60
        val seconds = totalSeconds % 60
        return String.format(Locale.US, "%02d:%02d", minutes, seconds)
    }

    override fun mmssss(milisecs: Double): String {
        if (!milisecs.isFinite()) return mmssss(0.0)
        val totalSeconds = (milisecs / 1000).toInt()
        val minutes = totalSeconds / 60
        val seconds = totalSeconds % 60
        val milliseconds = ((milisecs % 1000) / 10).toInt()
        return String.format(Locale.US, "%02d:%02d:%02d", minutes, seconds, milliseconds)
    }

    // Disposal

    // Called from JS dispose(). Stops everything this instance runs, so a
    // recording or playback does not outlive the object that controls it.
    override fun dispose() {
        // First, so no event of the work ended below follows dispose().
        removeRecordBackListener()
        removeRecordDataListener()
        removePlayBackListener()
        removePlaybackEndListener()

        val player: MediaPlayer?
        val preparingPlayer: MediaPlayer?
        val cancelPendingStart: (() -> Unit)?
        synchronized(mediaPlayerLock) {
            playerGeneration++
            player = mediaPlayer
            preparingPlayer = preparingMediaPlayer
            cancelPendingStart = playerStartCancellation
            mediaPlayer = null
            preparingMediaPlayer = null
            playerStartCancellation = null
            clearEndPosition()
        }
        cancelPendingStart?.invoke()
        stopPlayTimer()
        CoroutineScope(Dispatchers.IO).launch {
            player?.let(::releaseMediaPlayer)
            preparingPlayer?.let(::releaseMediaPlayer)
        }

        // Queued like any recorder call, so it also ends a start made earlier.
        recorderExecutor.execute {
            mediaRecorder?.let { recorder ->
                mediaRecorder = null
                currentRecordingPath = null
                isRecorderPaused = false
                runCatching { recorder.stop() }
                recorder.release()
            }
            endRecordTimer {}
        }

        super.dispose()
    }

    // Private methods

    // Accepts the file:// URIs that startRecorder() and stopRecorder() return,
    // since MediaRecorder takes only a path.
    private fun toFilePath(uri: String): String =
        if (uri.startsWith("file://")) Uri.parse(uri).path ?: uri else uri

    // For audioMetering using mediaRecorder
    private fun getSimpleMetering(): Double {
      return try {
        val maxAmplitude = mediaRecorder?.maxAmplitude ?: 0
        if (maxAmplitude > 0) {
          // Convert amplitude to decibels
          // getMaxAmplitude() returns values from 0 to 32767
          val normalizedAmplitude = maxAmplitude.toDouble() / MAX_AMPLITUDE_VALUE

          // Use epsilon to prevent log10(0) which would return negative infinity
          val safeAmplitude = maxOf(normalizedAmplitude, MIN_AMPLITUDE_EPSILON)
          val decibels = 20 * log10(safeAmplitude)

          // Clamp to reasonable dB range (silence threshold to 0 dB)
          maxOf(SILENCE_THRESHOLD_DB, minOf(MAX_DECIBEL_LEVEL, decibels))
        } else {
          SILENCE_THRESHOLD_DB
        }
      } catch (e: IllegalStateException) {
        // MediaRecorder not in recording state
        SILENCE_THRESHOLD_DB
      } catch (e: Exception) {
        // Handle any other exceptions
        SILENCE_THRESHOLD_DB
      }
    }

    private fun startRecordTimer() {
        recordTimer?.cancel()
        val timer = Timer()
        recordTimer = timer
        timer.scheduleAtFixedRate(object : TimerTask() {
            override fun run() {
                val now = SystemClock.elapsedRealtime()
                val currentTime = now - recordStartTime
                val meteringValue = if (meteringEnabled) {
                  if (now - lastMeteringUpdateTime >= METERING_UPDATE_INTERVAL_MS) {
                    lastMeteringValue = getSimpleMetering()
                    lastMeteringUpdateTime = now
                  }
                  lastMeteringValue
                } else {
                  METERING_DISABLED_VALUE
                }

                handler.post {
                    // cancel() does not stop a tick already running; drop one
                    // that lands after its timer was stopped or replaced, so it
                    // cannot follow a final isRecording = false event.
                    if (recordTimer !== timer) return@post
                    recordBackListener?.invoke(
                        RecordBackType(
                            isRecording = true,
                            currentPosition = currentTime.toDouble(),
                            currentMetering = meteringValue, // Added metering value using mediaRecorder
                            recordSecs = currentTime.toDouble()
                        )
                    )
                }
            }
        }, 0, subscriptionDuration)
    }

    private fun stopRecordTimer() {
        recordTimer?.cancel()
        recordTimer = null
    }

    // Record events are sent from the main thread, so settling a stop there,
    // after the timer is gone, keeps an isRecording = true event from reaching
    // the listener after stopRecorder() has resolved.
    private fun endRecordTimer(settle: () -> Unit) {
        handler.post {
            stopRecordTimer()
            settle()
        }
    }

    private fun releaseMediaPlayer(player: MediaPlayer) {
        try {
            player.setOnCompletionListener(null)
            player.setOnErrorListener(null)
        } catch (_: Exception) {
            // The player may already be released.
        }
        try {
            if (player.isPlaying) player.stop()
        } catch (_: Exception) {
            // Ignore invalid-state cleanup failures.
        }
        try {
            player.reset()
        } catch (_: Exception) {
            // Ignore invalid-state cleanup failures.
        }
        try {
            player.release()
        } catch (_: Exception) {
            // Ignore duplicate-release failures.
        }
    }

    private fun startPlayTimer() {
        playTimer?.cancel()
        val timer = Timer()
        playTimer = timer
        timer.scheduleAtFixedRate(object : TimerTask() {
            override fun run() {
                try {
                    val playbackSnapshot = synchronized(mediaPlayerLock) {
                        val player = mediaPlayer ?: return@synchronized null
                        val safeDuration = try {
                            player.duration.toDouble()
                        } catch (_: IllegalStateException) {
                            -1.0
                        }
                        val safeCurrentPosition = try {
                            player.currentPosition.toDouble()
                        } catch (_: IllegalStateException) {
                            -1.0
                        }

                        if (safeDuration >= 0 && safeCurrentPosition >= 0) {
                            Triple(
                                playerGeneration,
                                player,
                                PlayBackType(
                                    isMuted = false,
                                    duration = safeDuration,
                                    currentPosition = safeCurrentPosition
                                )
                            )
                        } else {
                            null
                        }
                    }

                    playbackSnapshot?.let { (generation, player, update) ->
                        handler.post {
                            // An update queued before a pause must not reach the
                            // listener after it, or the track looks resumed.
                            val isActive = synchronized(mediaPlayerLock) {
                                playerGeneration == generation &&
                                    mediaPlayer === player &&
                                    playTimer === timer
                            }
                            if (isActive) {
                                playBackListener?.invoke(update)
                            }
                        }
                    }
                } catch (_: Exception) {
                    // MediaPlayer might be in an invalid state, stop timer
                    handler.post {
                        stopPlayTimer()
                    }
                }
            }
        }, 0, subscriptionDuration)
    }

    private fun stopPlayTimer() {
        playTimer?.cancel()
        playTimer = null
    }
}
