import Foundation
import AVFoundation
import NitroModules

final class HybridSound: HybridSoundSpec_base, HybridSoundSpec_protocol {
    // MARK: - Audio Quality Presets (matching Android implementation)
    private struct QualitySettings {
        let samplingRate: Int
        let channels: Int
        let bitrate: Int
        let encoderQuality: AVAudioQuality
    }

    private static let qualityPresets: [AudioQualityType: QualitySettings] = [
        .low: QualitySettings(samplingRate: 22050, channels: 1, bitrate: 64000, encoderQuality: .low),
        .medium: QualitySettings(samplingRate: 44100, channels: 1, bitrate: 128000, encoderQuality: .medium),
        .high: QualitySettings(samplingRate: 48000, channels: 2, bitrate: 192000, encoderQuality: .high)
    ]

    // Small delay to ensure the audio session is fully active before recording starts
    private let audioSessionActivationDelay: TimeInterval = 0.1

    // MARK: - State owned by sessionQueue
    //
    // Every player and recorder transition runs as one block on sessionQueue,
    // the serial queue that also activates and releases the shared
    // AVAudioSession. Nothing below is read or written anywhere else, so a
    // transition never interleaves with another one or with a release. Main
    // thread callbacks (timers, AVAudioPlayer delegate) only enqueue onto it,
    // and work on it never waits for main, so the two cannot deadlock.

    private var audioRecorder: AVAudioRecorder?
    private var audioPlayer: AVAudioPlayer?

    // Identifies one playback run. startPlayer(), stopPlayer() and a resume
    // each begin a new run, so a timer tick, finish callback or end event from
    // an earlier run cannot act on the current one.
    private var playbackRun = 0
    // Finish callbacks still to arrive for finishes an operation on the queue
    // already settled (see settleObservedFinish). Each is ignored when it
    // arrives. Reset whenever the player changes.
    private var settledFinishCallbacks = 0
    // The run whose playback-end events were already emitted. The play timer
    // and the finish callback both report the end; only the first one counts.
    private var endEmittedRun: Int?
    // AVAudioPlayer.isPlaying is false for both "paused" and "finished", so the
    // play timer needs this to tell a pause apart from the end of playback —
    // otherwise pausing emits a spurious playback-end event. Set by
    // pausePlayer(), and when the system paused the player (see
    // markSystemPause).
    private var isPaused = false
    // True from the moment this instance's player starts playing until its
    // natural end or stopPlayer() gives the session back. Pausing keeps it;
    // a finished player whose end was handled does not hold it.
    private var playerOwnsSession = false
    // Where the current track pauses on its own, in seconds.
    private var endPosition: TimeInterval?
    // Set once playback paused there, so a resume plays on. A seek or the
    // natural end arms the position again.
    private var endPositionReached = false
    private var endPositionTimer: DispatchSourceTimer?
    // The startPlayer() between activating the session and play(). A newer
    // startPlayer() or stopPlayer() supersedes it.
    private var pendingPlayerStart: PlayerStart?

    // The recorder start that owns the session, from before activation until
    // stopRecorder(), a failed start, or disposal consumes it.
    private var recorderClaim: RecorderClaim?
    // Runs with the recorder while there is a record data listener.
    private var recordDataCapture: RecordDataCapture?
    // Returned by repeated stopRecorder() calls so every call yields the same
    // file URI instead of a sentinel string a caller could mistake for a path.
    private var lastRecordingURI: String?

    private var recordBackListener: ((RecordBackType) -> Void)?
    private var recordDataListener: ((RecordDataType) -> Void)?
    // Whether the current recording started with one. A resume does not begin
    // to send samples for a recording that sent none before.
    private var sendsRecordData = false
    private var playBackListener: ((PlayBackType) -> Void)?
    private var playbackEndListener: ((PlaybackEndType) -> Void)?

    private var subscriptionDuration: TimeInterval = 0.06
    private var playbackRate: Double = 1.0 // default 1x

    // MARK: - Timers (main thread only)

    private var recordTimer: Timer?
    private weak var recordTimerRecorder: AVAudioRecorder?
    private var playTimer: Timer?
    private var playTimerRun = 0

    // One recorder start. Consumed exactly once: by stopRecorder(), by the
    // start's own failure, or by disposal, whichever comes first. Consumed on
    // sessionQueue; the start's other steps read it and stop once it is.
    // Also settles the start's promise, exactly once.
    private final class RecorderClaim {
        private let promise: Promise<String>
        // Recursive, so a step run by runIfLive can record its recorder.
        private let lock = NSRecursiveLock()
        private var consumed = false
        private var settled = false
        // The recorder this start has begun recording with, before it is
        // installed. Set only inside runIfLive, so cancel() stops it.
        private var startedRecorder: AVAudioRecorder?
        // A listener added while this start waits is for the next recording.
        // Used only on sessionQueue.
        var hadDataListener = false

        init(promise: Promise<String>) {
            self.promise = promise
        }

        var isConsumed: Bool {
            lock.lock()
            defer { lock.unlock() }
            return consumed
        }

        func consume() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if consumed { return false }
            consumed = true
            return true
        }

        // Runs a step that touches the caller's file only while the claim is
        // live, holding the lock throughout. cancel() takes the same lock, so
        // it waits for a step already running, and no step starts after it.
        // Returns false when the claim was already consumed.
        func runIfLive(_ step: () -> Void) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if consumed { return false }
            step()
            return true
        }

        // Called from a runIfLive step once record() succeeds.
        func recordStarted(_ recorder: AVAudioRecorder) {
            lock.lock()
            defer { lock.unlock() }
            startedRecorder = recorder
        }

        // Cancels the start for stopRecorder(), dispose() or deinit: consumes
        // the claim, stops a recorder the start has already begun, and rejects
        // the start now, instead of when its permission prompt or setup ends.
        // Returns whether this call consumed it.
        func cancel() -> Bool {
            lock.lock()
            guard !consumed else {
                lock.unlock()
                return false
            }
            consumed = true
            let recorder = startedRecorder
            startedRecorder = nil
            lock.unlock()
            recorder?.stop()
            reject("Recording was stopped before it started")
            return true
        }

        func resolve(_ uri: String) {
            if markSettled() { promise.resolve(withResult: uri) }
        }

        func reject(_ message: String) {
            if markSettled() { promise.reject(withError: RuntimeError.error(withMessage: message)) }
        }

        private func markSettled() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if settled { return false }
            settled = true
            return true
        }
    }

    // One startPlayer() call between activating the session and play().
    // Accessed on sessionQueue.
    private final class PlayerStart {
        let run: Int
        let promise: Promise<String>
        private(set) var isFinished = false

        init(run: Int, promise: Promise<String>) {
            self.run = run
            self.promise = promise
        }

        // Ends the start's hold on the session. Returns false if it already
        // ended, so the pending count and the promise settle once.
        func finish() -> Bool {
            if isFinished { return false }
            isFinished = true
            HybridSound.pendingPlayerStarts -= 1
            return true
        }
    }

    // MARK: - Recording Methods

    public func startRecorder(uri: String?, audioSets: AudioSet?, meteringEnabled: Bool?) throws -> Promise<String> {
        let promise = Promise<String>()
        let claim = RecorderClaim(promise: promise)

        // Return immediately to prevent UI blocking
        HybridSound.sessionQueue.async { [weak self] in
            guard let self = self else {
                claim.reject("Self is nil")
                return
            }

            // Marks this start as a session owner before activation, in the
            // same step, so no release can run in between.
            self.recorderClaim = claim
            claim.hadDataListener = self.recordDataListener != nil
            // A stop from here on returns this attempt's file, or nothing if
            // it is cancelled, never an earlier recording's.
            self.lastRecordingURI = nil
            let session = AVAudioSession.sharedInstance()

            do {
                // Apply AVModeIOS if provided
                let sessionMode = audioSets?.AVModeIOS.map(self.getAudioSessionMode) ?? .default
                try HybridSound.setRecorderCategory(mode: sessionMode, options: [.defaultToSpeaker, .allowBluetoothHFP])
                try session.setActive(true)
            } catch {
                print("🎙️ Audio session setup failed: \(error)")
                self.failRecorderStartOnQueue(claim, "Audio session setup failed: \(error.localizedDescription)")
                return
            }

            print("🎙️ Audio session set up successfully")

            // Request permission if needed
            session.requestRecordPermission { [weak self] allowed in
                guard let self = self else {
                    // The instance went away during the prompt. Its deinit
                    // may already have consumed the claim and released.
                    HybridSound.sessionQueue.async {
                        if claim.consume() {
                            HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
                        }
                        claim.reject("Self is nil")
                    }
                    return
                }

                if allowed {
                    // Continue in background
                    DispatchQueue.global(qos: .userInitiated).async {
                        self.setupAndStartRecording(uri: uri, audioSets: audioSets, meteringEnabled: meteringEnabled, claim: claim)
                    }
                } else {
                    // Nothing was activated after the prompt, so a stop that
                    // already released the session must not be followed by a
                    // second release that could stop the host app's audio.
                    self.failRecorderStart(claim, "Recording permission denied. Please enable microphone access in Settings.")
                }
            }
        }

        return promise
    }

    // Each step below first checks the claim. Once stopRecorder() or dispose()
    // has consumed it, the start already rejected, and the remaining steps
    // neither touch the caller's file nor activate the session again.
    private func setupAndStartRecording(uri: String?, audioSets: AudioSet?, meteringEnabled: Bool?, claim: RecorderClaim) {
        if claim.isConsumed { return }
        do {
            print("🎙️ Setting up recording...")

            // Setup recording URL
            let fileURL: URL
            if let uri = uri {
                fileURL = self.localFileURL(from: uri)
                print("🎙️ Using provided URI: \(uri)")
            } else {
                let documentsPath = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
                let fileName = "sound_\(Date().timeIntervalSince1970).m4a"
                fileURL = documentsPath.appendingPathComponent(fileName)
                print("🎙️ Generated file path: \(fileURL.path)")
            }

            // Check if directory exists and is writable
            let directory = fileURL.deletingLastPathComponent()
            if !FileManager.default.fileExists(atPath: directory.path) {
                print("🎙️ Directory doesn't exist: \(directory.path)")
                throw NSError(domain: "AudioRecorder", code: -1, userInfo: [NSLocalizedDescriptionKey: "Directory doesn't exist"])
            }

            if !FileManager.default.isWritableFile(atPath: directory.path) {
                print("🎙️ Directory is not writable: \(directory.path)")
                throw NSError(domain: "AudioRecorder", code: -2, userInfo: [NSLocalizedDescriptionKey: "Directory is not writable"])
            }

            print("🎙️ Recording to: \(fileURL.path)")
            print("🎙️ Directory exists and is writable: \(directory.path)")

            // Setup audio settings
            let settings = self.getAudioSettings(audioSets: audioSets)
            print("🎙️ Audio settings: \(settings)")

            // Create recorder. It stays local to this start until it records;
            // installing it is the start's last step, on sessionQueue.
            print("🎙️ Creating AVAudioRecorder...")
            var recorder = try AVAudioRecorder(url: fileURL, settings: settings)
            print("🎙️ AVAudioRecorder created successfully")

            recorder.isMeteringEnabled = meteringEnabled ?? false
            print("🎙️ Metering enabled: \(meteringEnabled ?? false)")

            // prepareToRecord() creates or overwrites the file, so it runs
            // under the claim: a stop either waits for it or prevents it.
            print("🎙️ Preparing to record...")
            var prepared = false
            guard claim.runIfLive({ prepared = recorder.prepareToRecord() }) else { return }
            print("🎙️ Recorder prepared: \(prepared)")

            if !prepared {
                throw NSError(domain: "AudioRecorder", code: -3, userInfo: [NSLocalizedDescriptionKey: "Failed to prepare recorder"])
            }

            // Every failure after this point gives back the start's claim
            // before rejecting.
            let fail = { (message: String) in
                self.failRecorderStart(claim, message)
            }

            // Start recording on main queue
            DispatchQueue.main.async {
                _ = claim.runIfLive {
                    print("🎙️ Starting recording...")

                    // Ensure audio session is active before recording
                    do {
                        try AVAudioSession.sharedInstance().setActive(true)
                        print("🎙️ Audio session activated")
                    } catch let error {
                        print("🎙️ Error: Audio session activation failed: \(error)")
                        fail("Failed to activate audio session: \(error.localizedDescription)")
                        return
                    }

                    // Small delay to ensure session is fully active
                    DispatchQueue.main.asyncAfter(deadline: .now() + self.audioSessionActivationDelay) {
                        // Check if audio session is still active
                        let audioSession = AVAudioSession.sharedInstance()
                        if !audioSession.isOtherAudioPlaying {
                            print("🎙️ No other audio playing, proceeding with recording")
                        } else {
                            print("🎙️ Warning: Other audio is playing")
                        }

                        // Try to record with retry mechanism
                        var recordAttempts = 0
                        let maxAttempts = 3

                        func attemptRecording() {
                            _ = claim.runIfLive {
                                recordAttempts += 1
                                print("🎙️ Recording attempt \(recordAttempts)/\(maxAttempts)")

                                func configureAndStartRecording() {
                                    _ = claim.runIfLive {
                                        // Check if session is still valid and not hijacked right before recording
                                        let currentCategory = audioSession.category
                                        let currentMode = audioSession.mode

                                        // Check if session is corrupted (empty category/mode)
                                        if currentCategory.rawValue.isEmpty || currentMode.rawValue.isEmpty {
                                            print("🎙️ ⚠️ Audio session is corrupted, attempting to recover...")
                                            // Try to recover the session
                                            do {
                                                // Reuse existing session instance (singleton)
                                                let sessionMode = audioSets?.AVModeIOS.map(self.getAudioSessionMode) ?? .default
                                                try HybridSound.setRecorderCategory(mode: sessionMode, options: [.defaultToSpeaker, .allowBluetoothHFP, .mixWithOthers])
                                                try audioSession.setActive(true, options: [])
                                                print("🎙️ ✅ Audio session recovered successfully")
                                            } catch {
                                                print("🎙️ ❌ Failed to recover audio session: \(error)")
                                                fail("Failed to recover corrupted audio session: \(error.localizedDescription)")
                                                return
                                            }
                                        } else if currentCategory != .playAndRecord {
                                            print("🎙️ ⚠️ Session still hijacked before recording attempt: \(currentCategory)")
                                            // Force immediate session takeover
                                            do {
                                                let sessionMode = audioSets?.AVModeIOS.map(self.getAudioSessionMode) ?? .default
                                                try audioSession.setActive(false, options: .notifyOthersOnDeactivation)
                                                try HybridSound.setRecorderCategory(mode: sessionMode, options: [.defaultToSpeaker, .allowBluetoothHFP])
                                                try audioSession.setActive(true)
                                                print("🎙️ ✅ Forced immediate session takeover")
                                            } catch {
                                                print("🎙️ ❌ Failed immediate session takeover: \(error)")
                                                fail("Failed to recover hijacked audio session: \(error.localizedDescription)")
                                                return
                                            }
                                        }

                                        // If session was changed, recreate the recorder to ensure compatibility
                                        if currentCategory != .playAndRecord || recordAttempts > 1 {
                                            print("🎙️ ⚠️ Session was changed, recreating recorder for compatibility...")
                                            do {
                                                // Recreate the recorder with current session state
                                                let settings = self.getAudioSettings(audioSets: audioSets)
                                                recorder = try AVAudioRecorder(url: fileURL, settings: settings)
                                                recorder.isMeteringEnabled = meteringEnabled ?? false
                                                var prepared = false
                                                let current = recorder
                                                guard claim.runIfLive({ prepared = current.prepareToRecord() }) else { return }
                                                print("🎙️ ✅ Recorder recreated and prepared: \(prepared)")
                                                if !prepared {
                                                    throw NSError(domain: "AudioRecorder", code: -3, userInfo: [NSLocalizedDescriptionKey: "Failed to prepare recreated recorder"])
                                                }
                                            } catch {
                                                print("🎙️ ❌ Failed to recreate recorder: \(error)")
                                                fail("Failed to recreate recorder: \(error.localizedDescription)")
                                                return
                                            }
                                        }

                                        // Under the claim too: a stop that comes after
                                        // record() stops this recorder before it resolves.
                                        var started = false
                                        let current = recorder
                                        guard claim.runIfLive({
                                            started = current.record()
                                            if started { claim.recordStarted(current) }
                                        }) else { return }
                                        print("🎙️ Recording started: \(started)")

                                        if started {
                                            self.installStartedRecorder(recorder, claim: claim, fileURL: fileURL)
                                        } else if recordAttempts < maxAttempts {
                                            print("🎙️ Recording attempt \(recordAttempts) failed, retrying in 0.3s...")

                                            // Try to fully reset audio session before retry
                                            do {
                                                try audioSession.setActive(false)

                                                // Re-set the category to ensure it's correct
                                                let sessionMode = audioSets?.AVModeIOS.map(self.getAudioSessionMode) ?? .default
                                                try HybridSound.setRecorderCategory(mode: sessionMode, options: [.defaultToSpeaker, .allowBluetoothHFP])
                                                try audioSession.setActive(true)
                                                print("🎙️ Audio session fully reset for retry")
                                            } catch {
                                                print("🎙️ Warning: Could not reset session: \(error)")
                                            }

                                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                                                attemptRecording()
                                            }
                                        } else {
                                            // All attempts failed, provide detailed error info
                                            let isRecording = recorder.isRecording
                                            let sessionCategory = audioSession.category
                                            let sessionMode = audioSession.mode
                                            let otherAudioPlaying = audioSession.isOtherAudioPlaying

                                            print("🎙️ All recording attempts failed")
                                            print("🎙️ Recorder state - isRecording: \(isRecording)")
                                            print("🎙️ Audio session - category: \(sessionCategory), mode: \(sessionMode)")
                                            print("🎙️ Audio session - other audio playing: \(otherAudioPlaying)")

                                            var errorMessage = "Failed to start recording after \(maxAttempts) attempts."
                                            if sessionCategory != .playAndRecord {
                                                errorMessage += " Audio session was hijacked by another app (category: \(sessionCategory.rawValue)). Try closing other media apps."
                                            } else if otherAudioPlaying {
                                                errorMessage += " Other audio is currently playing. Please stop other audio apps and try again."
                                            } else {
                                                errorMessage += " Please check microphone permissions and ensure no other apps are using the microphone."
                                            }

                                            fail(errorMessage)
                                        }
                                    }
                                }

                                // Non-blocking audio session configuration
                                func configureAudioSession(completion: @escaping () -> Void) {
                                    let currentCategory = audioSession.category
                                    let currentMode = audioSession.mode

                                    // Check if we need to reconfigure
                                    if currentCategory != .playAndRecord || recordAttempts > 1 {
                                        if currentCategory != .playAndRecord {
                                            print("🎙️ ⚠️ Audio session category was changed to: \(currentCategory)")
                                            print("🎙️ ⚠️ Audio session mode was changed to: \(currentMode)")
                                        }
                                        print("🎙️ Forcing correct category and mode for recording (attempt \(recordAttempts))...")

                                        // Step 1: Deactivate current session
                                        do {
                                            try audioSession.setActive(false, options: .notifyOthersOnDeactivation)
                                        } catch {
                                            print("🎙️ Warning: Could not deactivate session: \(error)")
                                        }

                                        // Step 2: Configure with mixing after delay
                                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                                            _ = claim.runIfLive {
                                                do {
                                                    let sessionMode = audioSets?.AVModeIOS.map(self.getAudioSessionMode) ?? .default
                                                    try HybridSound.setRecorderCategory(mode: sessionMode, options: [.defaultToSpeaker, .allowBluetoothHFP, .mixWithOthers])
                                                    try audioSession.setActive(true, options: [])
                                                } catch {
                                                    print("🎙️ Warning: Could not set mixing category: \(error)")
                                                }

                                                // Step 3: Configure exclusive access after another delay
                                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                                                    _ = claim.runIfLive {
                                                        do {
                                                            let sessionMode = audioSets?.AVModeIOS.map(self.getAudioSessionMode) ?? .default
                                                            try HybridSound.setRecorderCategory(mode: sessionMode, options: [.defaultToSpeaker, .allowBluetoothHFP])
                                                            try audioSession.setActive(true)
                                                            print("🎙️ Audio session corrected and exclusively activated")
                                                        } catch let error as NSError {
                                                            print("🎙️ Error setting exclusive category: \(error)")

                                                            // Handle OSStatus -50 error
                                                            if error.code == -50 {
                                                                print("🎙️ Attempting simple activation due to param error...")
                                                                do {
                                                                    try HybridSound.setRecorderCategory(mode: audioSession.mode, options: [])
                                                                    try audioSession.setActive(true)
                                                                } catch {
                                                                    print("🎙️ Simple activation also failed: \(error)")
                                                                }
                                                            }
                                                        }

                                                        // Step 4: Allow system to settle then start recording
                                                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                                                            completion()
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    } else {
                                        // No reconfiguration needed, proceed immediately
                                        completion()
                                    }
                                }

                                // Start the configuration and recording sequence
                                configureAudioSession {
                                    configureAndStartRecording()
                                }
                            }
                        }

                        attemptRecording()
                    }
                }
            }

        } catch {
            print("🎙️ Recording setup failed: \(error)")
            print("🎙️ Error details: \(error)")
            if let nsError = error as NSError? {
                print("🎙️ Error domain: \(nsError.domain)")
                print("🎙️ Error code: \(nsError.code)")
                print("🎙️ Error userInfo: \(nsError.userInfo)")
            }
            // Setup failed before recording started; give back this start's
            // session claim.
            self.failRecorderStart(claim, "Recording setup failed: \(error.localizedDescription)")
        }
    }

    // The start's last step. If stopRecorder() or disposal consumed the claim
    // while the start was in flight, the start was cancelled: record() has
    // just activated the session again, so the recorder stops and the session
    // is released unless another owner remains.
    private func installStartedRecorder(_ recorder: AVAudioRecorder, claim: RecorderClaim, fileURL: URL) {
        HybridSound.sessionQueue.async {
            guard self.recorderClaim === claim, !claim.isConsumed else {
                print("🎙️ Recorder start was stopped before recording began")
                recorder.stop()
                // A stop or disposal that consumed the claim already stopped
                // this recorder and released. Release here only when this
                // cleanup consumes a claim a newer start replaced.
                if claim.cancel() {
                    HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
                }
                return
            }
            if let previous = self.audioRecorder, previous !== recorder {
                previous.stop()
            }
            self.audioRecorder = recorder
            self.startRecordTimer(for: recorder)
            claim.resolve(fileURL.absoluteString)
            self.sendsRecordData = claim.hadDataListener && self.recordDataListener != nil
            self.startRecordDataCapture()
        }
    }

    // A recorder start that fails gives the session back only when it still
    // owns the claim. Every session step runs under the claim, so a stop or
    // disposal that consumed it ran after that step and already released for
    // it; releasing again could stop audio the host app started since.
    private func failRecorderStart(_ claim: RecorderClaim, _ message: String) {
        HybridSound.sessionQueue.async {
            self.failRecorderStartOnQueue(claim, message)
        }
    }

    private func failRecorderStartOnQueue(_ claim: RecorderClaim, _ message: String) {
        if self.recorderClaim === claim {
            self.recorderClaim = nil
        }
        if claim.consume() {
            HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
        }
        claim.reject(message)
    }

    public func pauseRecorder() throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async {
            if let recorder = self.audioRecorder, recorder.isRecording {
                recorder.pause()
                self.stopRecordTimer()
                self.stopRecordDataCapture()
                promise.resolve(withResult: "Recorder paused")
            } else {
                promise.reject(withError: RuntimeError.error(withMessage: "Recorder is not recording"))
            }
        }

        return promise
    }

    public func resumeRecorder() throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async {
            if let recorder = self.audioRecorder, !recorder.isRecording {
                guard recorder.record() else {
                    promise.reject(withError: RuntimeError.error(withMessage: "Failed to resume recording"))
                    return
                }
                self.startRecordTimer(for: recorder)
                promise.resolve(withResult: "Recorder resumed")
                self.startRecordDataCapture()
            } else {
                let message = self.audioRecorder == nil ? "Recorder is not recording" : "Recorder is already recording"
                promise.reject(withError: RuntimeError.error(withMessage: message))
            }
        }

        return promise
    }

    public func stopRecorder() throws -> Promise<String> {
        let promise = Promise<String>()

        // Return immediately and process in background
        HybridSound.sessionQueue.async { [weak self] in
            guard let self = self else {
                promise.reject(withError: RuntimeError.error(withMessage: "Self is nil"))
                return
            }

            let claim = self.recorderClaim
            self.recorderClaim = nil

            guard let recorder = self.audioRecorder else {
                if claim?.cancel() == true {
                    // A start is still in flight (in its permission prompt or
                    // preparing). Cancelling it rejects it now, and there is
                    // no recording to return, now or on a repeated stop.
                    HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
                    promise.resolve(withResult: "recorder already stopped")
                    return
                }
                // stopRecorder is idempotent: a call after the recorder was
                // already stopped resolves with the same URI as the first one,
                // so a double-tapped stop button cannot hand the caller a
                // sentinel string where it expects a file path (#789, #693).
                // Calls made together run one after another here, so the
                // later ones resolve after the first one's release.
                promise.resolve(withResult: self.lastRecordingURI ?? "recorder already stopped")
                return
            }

            let url = recorder.url.absoluteString
            self.lastRecordingURI = url
            self.stopRecordDataCapture()
            recorder.stop()
            self.audioRecorder = nil
            self.stopRecordTimer()
            // The claim is this recording's, whose start already resolved,
            // or a newer start begun while it recorded; cancel() rejects
            // that start so its promise does not hang.
            _ = claim?.cancel()

            // Deactivate audio session and let interrupted apps (music,
            // podcasts) resume playback
            HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
            promise.resolve(withResult: url)
        }

        return promise
    }

    // The recording itself does not need the samples, so it goes on when they
    // are not available.
    private func startRecordDataCapture() {
        self.stopRecordDataCapture()
        guard self.sendsRecordData else { return }
        let capture = RecordDataCapture(queue: HybridSound.sessionQueue) { [weak self] capture, samples, sampleRate in
            guard let self = self, self.recordDataCapture === capture,
                  let listener = self.recordDataListener else { return }
            let buffer = samples.withUnsafeBytes { bytes -> ArrayBuffer in
                let buffer = ArrayBuffer.allocate(size: bytes.count)
                if let source = bytes.baseAddress {
                    memcpy(buffer.data, source, bytes.count)
                }
                return buffer
            }
            listener(RecordDataType(samples: buffer, sampleRate: sampleRate))
        }
        do {
            try capture.start()
            self.recordDataCapture = capture
        } catch {
            print("🎙️ Record data is not available: \(error)")
        }
    }

    private func stopRecordDataCapture() {
        self.recordDataCapture?.stop()
        self.recordDataCapture = nil
    }

    // MARK: - Playback Methods

    public func startPlayer(uri: String?, httpHeaders: Dictionary<String, String>?) throws -> Promise<String> {
        let promise = Promise<String>()

        // Return immediately and process in background
        HybridSound.sessionQueue.async { [weak self] in
            guard let self = self else {
                promise.reject(withError: RuntimeError.error(withMessage: "Self is nil"))
                return
            }

            // A new start replaces whatever this instance was playing or still
            // starting, as on Android. Its hold on the session keeps the
            // session active across that replacement.
            self.playbackRun += 1
            self.cancelPendingPlayerStart()
            self.discardPlayer()
            HybridSound.pendingPlayerStarts += 1
            let start = PlayerStart(run: self.playbackRun, promise: promise)
            self.pendingPlayerStart = start

            print("🎵 Starting player for URI: \(uri ?? "nil")")

            do {
                print("🎵 Setting up audio session for playback...")
                let audioSession = AVAudioSession.sharedInstance()
                // .playback has no input: a recording would go on as silence.
                // The recorder's .playAndRecord also plays.
                if !HybridSound.isRecorderInUseOnQueue() {
                    try audioSession.setCategory(.playback, mode: .default)
                    HybridSound.clearRecorderSessionSetup()
                }
                try audioSession.setActive(true)
                print("🎵 Audio session setup complete")
            } catch {
                print("🎵 ❌ Playback error: \(error)")
                self.failPlayerStart(start, "Playback error: \(error.localizedDescription)")
                return
            }

            // Loading the file or URL can take long; it runs off sessionQueue
            // so other instances' transitions are not held up.
            DispatchQueue.global(qos: .userInitiated).async {
                let player: AVAudioPlayer
                do {
                    player = try self.makePlayer(uri: uri, httpHeaders: httpHeaders)
                } catch let error as PlayerSetupError {
                    HybridSound.sessionQueue.async {
                        self.failPlayerStart(start, error.message)
                    }
                    return
                } catch {
                    print("🎵 ❌ Playback error: \(error)")
                    HybridSound.sessionQueue.async {
                        self.failPlayerStart(start, "Playback error: \(error.localizedDescription)")
                    }
                    return
                }

                HybridSound.sessionQueue.async {
                    self.finishPlayerStart(start, player: player, uri: uri ?? "")
                }
            }
        }

        return promise
    }

    private struct PlayerSetupError: Error {
        let message: String
    }

    // Creates a prepared player for a local file or a remote URL. Runs off
    // sessionQueue and touches no instance state.
    private func makePlayer(uri: String?, httpHeaders: [String: String]?) throws -> AVAudioPlayer {
        guard let uri = uri, !uri.isEmpty else {
            print("🎵 ❌ No URI provided")
            throw PlayerSetupError(message: "URI is required for playback")
        }
        print("🎵 URI provided: \(uri)")

        let player: AVAudioPlayer
        if uri.hasPrefix("http") {
            print("🎵 Detected remote URL")
            // TODO: Implement HTTP streaming with AVAudioEngine
            // For now, use basic implementation
            guard let audioURL = URL(string: uri) else {
                throw PlayerSetupError(message: "Invalid URL")
            }
            do {
                let data = try self.loadRemoteAudio(audioURL, headers: httpHeaders)
                player = try AVAudioPlayer(data: data)
            } catch let error as PlayerSetupError {
                throw error
            } catch {
                throw PlayerSetupError(message: error.localizedDescription)
            }
        } else {
            print("🎵 Detected local file")
            // Handle local file - check if file exists
            let url = self.localFileURL(from: uri)

            print("🎵 Final URL path: \(url.path)")
            print("🎵 Checking if file exists at path: \(url.path)")

            // Check if file exists
            if !FileManager.default.fileExists(atPath: url.path) {
                print("🎵 ❌ File does not exist at path: \(url.path)")

                // Let's also check the original path
                if uri.hasPrefix("file://") {
                    let originalPath = String(uri.dropFirst(7)) // Remove "file://"
                    print("🎵 Checking original path without file:// prefix: \(originalPath)")
                    if FileManager.default.fileExists(atPath: originalPath) {
                        print("🎵 ✅ File exists at original path: \(originalPath)")
                    } else {
                        print("🎵 ❌ File also does not exist at original path: \(originalPath)")
                    }
                }

                throw PlayerSetupError(message: "Audio file does not exist at path: \(uri)")
            }

            print("🎵 ✅ File exists, creating AVAudioPlayer...")
            player = try AVAudioPlayer(contentsOf: url)
            player.volume = 1.0
        }

        // Not prepared here: preparing can activate the session, and this
        // start may already be superseded. play() prepares it once
        // finishPlayerStart() confirms the start is still current.
        player.enableRate = true
        return player
    }

    // Accepts plain paths and file:// URIs, such as the ones stopRecorder()
    // returns. Before iOS 17, URL(string:) returns nil for a URI with
    // unescaped spaces or non-ASCII characters, so those fall back to the path.
    private func localFileURL(from uri: String) -> URL {
        let scheme = "file://"
        guard uri.hasPrefix(scheme) else { return URL(fileURLWithPath: uri) }
        if let url = URL(string: uri), url.isFileURL { return url }
        return URL(fileURLWithPath: String(uri.dropFirst(scheme.count)))
    }

    // The shared cache matches a response by URL only, so it could answer one
    // user's request with audio loaded with another user's credentials.
    private static let uncachedURLSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = nil
        return URLSession(configuration: configuration)
    }()

    // Blocks its caller until the download ends, so it runs off sessionQueue.
    private func loadRemoteAudio(_ url: URL, headers: [String: String]?) throws -> Data {
        guard let headers = headers, !headers.isEmpty else {
            return try Data(contentsOf: url)
        }
        var request = URLRequest(url: url)
        for (name, value) in headers {
            request.setValue(value, forHTTPHeaderField: name)
        }

        var result: Result<Data, Error> = .failure(PlayerSetupError(message: "No response from server"))
        let done = DispatchSemaphore(value: 0)
        HybridSound.uncachedURLSession.dataTask(with: request) { data, response, error in
            if let error = error {
                result = .failure(error)
            } else if let status = (response as? HTTPURLResponse)?.statusCode, !(200...299).contains(status) {
                result = .failure(PlayerSetupError(message: "Server responded with HTTP status \(status)"))
            } else if let data = data {
                result = .success(data)
            }
            done.signal()
        }.resume()
        done.wait()
        return try result.get()
    }

    // Installs and plays the start's player in one step on sessionQueue:
    // ending the start's hold, play(), and the player's own claim happen
    // together, so no release or finish callback can run between them.
    private func finishPlayerStart(_ start: PlayerStart, player: AVAudioPlayer, uri: String) {
        guard self.pendingPlayerStart === start, start.finish() else {
            // A newer startPlayer() or stopPlayer() superseded this start and
            // already settled its promise and released for it.
            player.stop()
            return
        }
        self.pendingPlayerStart = nil

        self.ensurePlayerDelegate()
        player.delegate = self.playerDelegateProxy
        player.rate = Float(self.playbackRate)
        self.audioPlayer = player
        self.isPaused = false
        self.settledFinishCallbacks = 0

        guard player.play() else {
            self.audioPlayer = nil
            HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
            start.promise.reject(withError: RuntimeError.error(withMessage: "Failed to start playback"))
            return
        }
        self.playerOwnsSession = true
        // The recorder may have ended while the track loaded.
        HybridSound.restorePlaybackCategoryOnQueue()
        self.startPlayTimer(for: player, run: start.run)
        start.promise.resolve(withResult: uri)
    }

    // The session was activated before the URI was validated or a player
    // existed, so every failed start gives it back.
    private func failPlayerStart(_ start: PlayerStart, _ message: String) {
        guard self.pendingPlayerStart === start, start.finish() else { return }
        self.pendingPlayerStart = nil
        HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
        start.promise.reject(withError: RuntimeError.error(withMessage: message))
    }

    // Rejects a start that is still loading. The caller releases the session
    // or keeps it for its own start.
    @discardableResult
    private func cancelPendingPlayerStart(_ reason: String = "Player start was superseded") -> Bool {
        guard let start = self.pendingPlayerStart else { return false }
        self.pendingPlayerStart = nil
        guard start.finish() else { return false }
        start.promise.reject(withError: RuntimeError.error(withMessage: reason))
        return true
    }

    // Stops and drops this instance's player and its claim. Returns whether it
    // owned the session; the caller decides whether to release.
    @discardableResult
    private func discardPlayer() -> Bool {
        let owned = self.playerOwnsSession
        self.playerOwnsSession = false
        self.isPaused = false
        self.settledFinishCallbacks = 0
        self.clearEndPosition()
        if let player = self.audioPlayer {
            player.stop()
            self.audioPlayer = nil
        }
        self.stopPlayTimer()
        return owned
    }

    public func stopPlayer() throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async { [weak self] in
            guard let self = self else {
                promise.reject(withError: RuntimeError.error(withMessage: "Self is nil"))
                return
            }

            self.playbackRun += 1
            // Release only if this instance held the session: a playing or
            // paused player, or a start still loading. A player whose natural
            // end was handled already released it, and releasing again could
            // cut off audio the host app has started since.
            let cancelledStart = self.cancelPendingPlayerStart()
            let owned = self.discardPlayer()
            if owned || cancelledStart {
                HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
            }
            promise.resolve(withResult: "Player stopped")
        }

        return promise
    }

    public func pausePlayer() throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async {
            self.settleObservedFinish()
            if let player = self.audioPlayer {
                self.pauseIfPlaying(player)
                promise.resolve(withResult: "Player paused")
            } else {
                promise.reject(withError: RuntimeError.error(withMessage: "No player instance"))
            }
        }

        return promise
    }

    // Returns whether this call paused the player. A track that has already
    // ended is not marked paused, so its finish callback still releases the
    // session and reports the end. The position is read before the check: a
    // finish after the check rewinds it, which the comparison below catches.
    @discardableResult
    private func pauseIfPlaying(_ player: AVAudioPlayer) -> Bool {
        let positionBefore = player.currentTime
        guard player.isPlaying else { return false }
        // Set before pause() so a timer tick that observes isPlaying == false
        // never mistakes this pause for the end of playback.
        self.isPaused = true
        player.pause()
        self.stopPlayTimer()
        self.cancelEndPositionTimer()
        // The track can end between the isPlaying check and pause(). A
        // finished player rewinds, so a position that went backwards means it
        // finished rather than paused: settle that finish now instead of
        // masking it.
        if player.currentTime < positionBefore {
            self.isPaused = false
            self.settleFinish(player)
            return false
        }
        return true
    }

    public func resumePlayer() throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async {
            guard let player = self.audioPlayer else {
                promise.reject(withError: RuntimeError.error(withMessage: "No player instance"))
                return
            }
            // A playing player has nothing to resume and keeps its run, so a
            // finish that follows belongs to that run. Read once, first: a
            // player that is not playing cannot start or finish before play()
            // below, so an ended run is settled deterministically.
            if player.isPlaying {
                promise.resolve(withResult: "Player resumed")
                return
            }
            self.settleObservedFinish()
            player.enableRate = true
            player.rate = Float(self.playbackRate)
            // A paused player keeps its pause flag and session ownership when
            // play() does not start playback.
            guard player.play() else {
                promise.reject(withError: RuntimeError.error(withMessage: "Failed to resume playback"))
                return
            }
            self.playerOwnsSession = true
            // A finished track can be replayed after a recorder has ended.
            HybridSound.restorePlaybackCategoryOnQueue()
            self.isPaused = false
            // A new run, so the resumed playback reports its own end, and a
            // finish callback from before the resume is recognised as stale.
            self.playbackRun += 1
            self.startPlayTimer(for: player, run: self.playbackRun)
            self.scheduleEndPosition()
            promise.resolve(withResult: "Player resumed")
        }

        return promise
    }

    public func seekToPlayer(time: Double) throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async {
            if let player = self.audioPlayer {
                // The seek moves the player off the start, which would hide a
                // finish from a later resume, so any finish is settled here.
                // isPlaying is read once, first. A player that is not playing
                // cannot start or finish before the seek, so an ended run is
                // settled deterministically. A seek never stops a playing
                // player, so one that was playing and is not after the seek
                // finished in between.
                let wasPlaying = player.isPlaying
                if !wasPlaying {
                    self.settleObservedFinish()
                    // Before the seek, which could move a player that was
                    // paused partway to the start, where it looks finished.
                    self.markSystemPause(player)
                }
                player.currentTime = time / 1000.0 // Convert ms to seconds
                if wasPlaying && !player.isPlaying {
                    self.settleFinish(player)
                }
                self.endPositionReached = false
                self.scheduleEndPosition()
                promise.resolve(withResult: "Seek completed to \(time)ms")
            } else {
                promise.reject(withError: RuntimeError.error(withMessage: "No player instance"))
            }
        }

        return promise
    }

    public func setVolume(volume: Double) throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async {
            if let player = self.audioPlayer {
                player.volume = Float(volume)
                promise.resolve(withResult: "Volume set to \(volume)")
            } else {
                promise.reject(withError: RuntimeError.error(withMessage: "No player instance"))
            }
        }

        return promise
    }

    public func setPlaybackSpeed(playbackSpeed: Double) throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async {
            // Persist desired rate for future players/resume
            self.playbackRate = playbackSpeed

            if let player = self.audioPlayer {
                player.enableRate = true
                player.rate = Float(playbackSpeed)
                self.scheduleEndPosition()
                promise.resolve(withResult: "Playback speed set to \(playbackSpeed)")
            } else {
                // No active player; apply on next start/resume
                promise.resolve(withResult: "Playback speed stored (no active player)")
            }
        }

        return promise
    }

    public func setPlaybackEndPosition(positionMs: Double) throws -> Promise<String> {
        let promise = Promise<String>()

        HybridSound.sessionQueue.async {
            guard self.audioPlayer != nil else {
                promise.reject(withError: RuntimeError.error(withMessage: "No player instance"))
                return
            }
            self.clearEndPosition()
            if positionMs > 0, positionMs.isFinite {
                self.endPosition = positionMs / 1000.0 // Convert ms to seconds
            }
            self.scheduleEndPosition()
            promise.resolve(withResult: "Playback end position set to \(positionMs)ms")
        }

        return promise
    }

    // Called whenever playback starts, moves or changes speed.
    private func scheduleEndPosition() {
        self.cancelEndPositionTimer()
        guard let player = self.audioPlayer, player.isPlaying,
              let end = self.endPosition, !self.endPositionReached else { return }
        // A track that is already there plays on. A seek can land slightly
        // before the position asked for.
        guard player.currentTime < end - 0.001 else { return }
        self.startEndPositionTimer(for: player, end: end)
    }

    private func startEndPositionTimer(for player: AVAudioPlayer, end: TimeInterval) {
        let remaining = (end - player.currentTime) / max(Double(player.rate), 0.01)
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: HybridSound.sessionQueue)
        timer.schedule(deadline: .now() + max(remaining, 0.001), leeway: .milliseconds(1))
        timer.setEventHandler { [weak self, weak player] in
            guard let self = self, let player = player, player === self.audioPlayer else { return }
            self.cancelEndPositionTimer()
            guard player.isPlaying else { return }
            // Playback can start late, so check the position itself.
            guard player.currentTime >= end else {
                self.startEndPositionTimer(for: player, end: end)
                return
            }
            let run = self.playbackRun
            guard self.pauseIfPlaying(player) else { return }
            self.endPositionReached = true
            // A run that reached the end of the track and then moved back has
            // already reported an end, but not this one.
            self.endEmittedRun = nil
            self.emitPlaybackEndEvents(
                run: run,
                durationMs: player.duration * 1000,
                positionMs: player.currentTime * 1000
            )
        }
        self.endPositionTimer = timer
        timer.resume()
    }

    private func cancelEndPositionTimer() {
        self.endPositionTimer?.cancel()
        self.endPositionTimer = nil
    }

    private func clearEndPosition() {
        self.cancelEndPositionTimer()
        self.endPosition = nil
        self.endPositionReached = false
    }

    // MARK: - Subscription

    public func setSubscriptionDuration(sec: Double) throws {
        HybridSound.sessionQueue.async {
            self.subscriptionDuration = sec
        }
    }

    // MARK: - Listeners

    // Set on sessionQueue, so a listener added before a start call is in
    // place when that start runs.
    public func addRecordBackListener(callback: @escaping (RecordBackType) -> Void) throws {
        HybridSound.sessionQueue.async { self.recordBackListener = callback }
    }

    public func removeRecordBackListener() throws {
        HybridSound.sessionQueue.async { self.recordBackListener = nil }
    }

    public func addRecordDataListener(callback: @escaping (RecordDataType) -> Void) throws {
        HybridSound.sessionQueue.async { self.recordDataListener = callback }
    }

    public func removeRecordDataListener() throws {
        HybridSound.sessionQueue.async {
            self.recordDataListener = nil
            self.sendsRecordData = false
            self.stopRecordDataCapture()
        }
    }

    public func addPlayBackListener(callback: @escaping (PlayBackType) -> Void) throws {
        HybridSound.sessionQueue.async { self.playBackListener = callback }
    }

    public func removePlayBackListener() throws {
        HybridSound.sessionQueue.async { self.playBackListener = nil }
    }

    public func addPlaybackEndListener(callback: @escaping (PlaybackEndType) -> Void) throws {
        HybridSound.sessionQueue.async { self.playbackEndListener = callback }
    }

    public func removePlaybackEndListener() throws {
        HybridSound.sessionQueue.async { self.playbackEndListener = nil }
    }

    // MARK: - Mixing

    public func mixAudio(tracks: [AudioMixTrack], outputUri: String?) throws -> Promise<String> {
        let promise = Promise<String>()
        let fail = { (message: String) in
            promise.reject(withError: RuntimeError.error(withMessage: message))
        }

        if tracks.isEmpty {
            fail("No tracks to mix")
            return promise
        }
        for track in tracks {
            if !(track.startMs >= 0 && track.startMs.isFinite) {
                fail("Invalid startMs: \(track.startMs)")
                return promise
            }
            if !(0...1).contains(track.volume) {
                fail("Invalid volume: \(track.volume)")
                return promise
            }
        }

        let output: URL
        if let outputUri = outputUri {
            output = self.localFileURL(from: outputUri)
        } else {
            let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            output = documents.appendingPathComponent("sound_mix_\(UUID().uuidString).m4a")
        }
        let sources = tracks.map {
            AudioMixer.Track(url: self.localFileURL(from: $0.uri), startMs: $0.startMs, volume: $0.volume)
        }
        DispatchQueue.global(qos: .userInitiated).async {
            AudioMixer.mix(sources, to: output) { result in
                switch result {
                case .success:
                    promise.resolve(withResult: output.absoluteString)
                case .failure(let error):
                    fail("Failed to mix audio: \(error.localizedDescription)")
                }
            }
        }

        return promise
    }

    // MARK: - Utility Methods

    public func mmss(secs: Double) throws -> String {
        let totalSeconds = safeInt(secs) ?? 0
        let minutes = totalSeconds / 60
        let seconds = totalSeconds % 60
        return String(format: "%02d:%02d", minutes, seconds)
    }

    public func mmssss(milisecs: Double) throws -> String {
        let totalSeconds = safeInt(milisecs / 1000) ?? 0
        let minutes = totalSeconds / 60
        let seconds = totalSeconds % 60
        let milliseconds = (safeInt(milisecs.truncatingRemainder(dividingBy: 1000)) ?? 0) / 10
        return String(format: "%02d:%02d:%02d", minutes, seconds, milliseconds)
    }

    // MARK: - Private Methods

    /// Safe Double→Int conversion that handles corrupted std::optional<double>
    /// values from NitroModules C++ interop (swiftlang/swift#85735).
    /// Returns nil for NaN, infinity, or out-of-range values instead of trapping.
    private func safeInt(_ value: Double?) -> Int? {
        guard let v = value, v.isFinite else { return nil }
        let truncated = v.rounded(.towardZero)
        return Int(exactly: truncated)
    }

    /// Safe Double that handles corrupted std::optional<double> values.
    /// Returns nil for NaN or infinity values.
    private func safeDouble(_ value: Double?) -> Double? {
        guard let v = value, v.isFinite else { return nil }
        return v
    }

    // isFinite alone is not enough: a corrupted std::optional<double> can carry
    // finite garbage (subnormals like 5e-324, or a plain wrong value) that passes
    // the `> 0` check, reaches AudioQueueNew, and gets rejected as 'fmt?' —
    // prepareToRecord() then fails, but only in optimized release builds (#766).
    // Upstream tracking: mrousavy/nitro#1319 (still open). Values outside the
    // range any iOS codec accepts are dropped in favor of the quality presets.
    private static let validSampleRateRange = 4_000.0...192_000.0
    private static let validBitRateRange = 8_000...1_536_000

    private func validSampleRate(_ value: Double?) -> Double? {
        guard let v = safeDouble(value), Self.validSampleRateRange.contains(v) else { return nil }
        return v
    }

    /// Upper bound for a requested channel count.
    ///
    /// A corrupted value can land inside a plausible range — release builds have
    /// been observed recording 5-channel 5.0 surround files from a phone mic
    /// (#741, #736), which a fixed 1...8 check would happily accept. Bounding by
    /// what the current input route can actually deliver rejects that while
    /// still allowing genuine multi-channel hardware. The floor of 2 keeps the
    /// built-in mono mic (maximumInputNumberOfChannels == 1) working with the
    /// stereo `.high` preset, which AVAudioRecorder upmixes as it always has.
    private func maxAllowedChannels() -> Int {
        max(2, AVAudioSession.sharedInstance().maximumInputNumberOfChannels)
    }

    private func validChannelCount(_ value: Double?) -> Int? {
        guard let v = safeInt(value), v >= 1, v <= maxAllowedChannels() else { return nil }
        return v
    }

    private func validBitRate(_ value: Double?) -> Int? {
        guard let v = safeInt(value), Self.validBitRateRange.contains(v) else { return nil }
        return v
    }

    private func getAudioSettings(audioSets: AudioSet?) -> [String: Any] {
        var settings: [String: Any] = [:]

        // Default to HIGH quality if not specified
        let audioQuality = audioSets?.AudioQuality ?? .high
        let defaults = Self.qualityPresets[audioQuality] ?? Self.qualityPresets[.high]!

        // Apply default settings based on AudioQuality.
        // AVSampleRateKey expects a floating-point number.
        settings[AVFormatIDKey] = Int(kAudioFormatMPEG4AAC)
        settings[AVSampleRateKey] = Double(defaults.samplingRate)
        settings[AVNumberOfChannelsKey] = defaults.channels
        settings[AVEncoderBitRateKey] = defaults.bitrate
        settings[AVEncoderAudioQualityKey] = defaults.encoderQuality.rawValue

        // Apply custom settings with explicit overrides taking precedence,
        // but only when they survive range validation.
        if let audioSets = audioSets {
            // iOS-specific settings take highest priority
            if let sampleRate = validSampleRate(audioSets.AVSampleRateKeyIOS) ?? validSampleRate(audioSets.AudioSamplingRate) {
                settings[AVSampleRateKey] = sampleRate
            } else if audioSets.AVSampleRateKeyIOS != nil || audioSets.AudioSamplingRate != nil {
                print("🎙️ ⚠️ Ignoring out-of-range sample rate, using preset \(defaults.samplingRate) Hz")
            }

            if let channels = validChannelCount(audioSets.AVNumberOfChannelsKeyIOS) ?? validChannelCount(audioSets.AudioChannels) {
                settings[AVNumberOfChannelsKey] = channels
            } else if audioSets.AVNumberOfChannelsKeyIOS != nil || audioSets.AudioChannels != nil {
                print("🎙️ ⚠️ Ignoring out-of-range channel count, using preset \(defaults.channels)")
            }

            if let bitRate = validBitRate(audioSets.AudioEncodingBitRate) {
                settings[AVEncoderBitRateKey] = bitRate
            } else if audioSets.AudioEncodingBitRate != nil {
                print("🎙️ ⚠️ Ignoring out-of-range bit rate, using preset \(defaults.bitrate) bps")
            }

            if let quality = audioSets.AVEncoderAudioQualityKeyIOS {
                let mappedQuality = mapToAVAudioQuality(quality)
                settings[AVEncoderAudioQualityKey] = mappedQuality
            }

            if let format = audioSets.AVFormatIDKeyIOS {
                settings[AVFormatIDKey] = getAudioFormatID(from: format)
                if format == .lpcm {
                    applyLinearPCMSettings(audioSets, to: &settings)
                }
            }
        }

        return settings
    }

    private func applyLinearPCMSettings(_ audioSets: AudioSet, to settings: inout [String: Any]) {
        if let bitDepth = audioSets.AVLinearPCMBitDepthKeyIOS {
            switch bitDepth {
            case .bit8: settings[AVLinearPCMBitDepthKey] = 8
            case .bit16: settings[AVLinearPCMBitDepthKey] = 16
            case .bit24: settings[AVLinearPCMBitDepthKey] = 24
            case .bit32: settings[AVLinearPCMBitDepthKey] = 32
            default: break
            }
        }
        if let isBigEndian = audioSets.AVLinearPCMIsBigEndianKeyIOS {
            settings[AVLinearPCMIsBigEndianKey] = isBigEndian
        }
        if let isFloat = audioSets.AVLinearPCMIsFloatKeyIOS {
            settings[AVLinearPCMIsFloatKey] = isFloat
        }
        if let isNonInterleaved = audioSets.AVLinearPCMIsNonInterleavedIOS {
            settings[AVLinearPCMIsNonInterleaved] = isNonInterleaved
        }
    }

    private func mapToAVAudioQuality(_ quality: AVEncoderAudioQualityIOSType) -> Int {
        switch quality {
        case .min: return AVAudioQuality.min.rawValue
        case .low: return AVAudioQuality.low.rawValue
        case .medium: return AVAudioQuality.medium.rawValue
        case .high: return AVAudioQuality.high.rawValue
        case .max: return AVAudioQuality.max.rawValue
        default:
            // Handle unexpected enum case by returning high quality as default
            return AVAudioQuality.high.rawValue
        }
    }

    private func getAudioFormatID(from format: AVEncodingOption) -> Int {
        // AVEncodingOption is an enum
        switch format {
        case .aac: return Int(kAudioFormatMPEG4AAC)
        case .alac: return Int(kAudioFormatAppleLossless)
        case .ima4: return Int(kAudioFormatAppleIMA4)
        case .lpcm: return Int(kAudioFormatLinearPCM)
        case .ulaw: return Int(kAudioFormatULaw)
        case .alaw: return Int(kAudioFormatALaw)
        case .mp1: return Int(kAudioFormatMPEGLayer1)
        case .mp2: return Int(kAudioFormatMPEGLayer2)
        case .mp4: return Int(kAudioFormatMPEG4AAC)
        case .opus: return Int(kAudioFormatOpus)
        case .amr: return Int(kAudioFormatAMR)
        case .flac: return Int(kAudioFormatFLAC)
        case .mac3, .mac6: return Int(kAudioFormatMPEG4AAC) // Default for unsupported formats
        default:
            // Handle unexpected enum case by returning AAC as default
            return Int(kAudioFormatMPEG4AAC)
        }
    }

    private func getAudioSessionMode(from mode: AVModeIOSOption) -> AVAudioSession.Mode {
        switch mode {
        case .gamechataudio:
            return .gameChat
        case .measurement:
            return .measurement
        case .movieplayback:
            return .moviePlayback
        case .spokenaudio:
            return .spokenAudio
        case .videochat:
            return .videoChat
        case .videorecording:
            return .videoRecording
        case .voicechat:
            return .voiceChat
        case .voiceprompt:
            if #available(iOS 12.0, *) {
                return .voicePrompt
            } else {
                return .default
            }
        @unknown default:
            return .default
        }
    }


    // MARK: - Timer Management
    //
    // Timers live on the main run loop, but each tick hands off to
    // sessionQueue, where it reads the player or recorder state in order with
    // every transition.

    // Called on sessionQueue.
    private func startRecordTimer(for recorder: AVAudioRecorder) {
        let interval = self.subscriptionDuration
        DispatchQueue.main.async { [weak self, weak recorder] in
            guard let self = self, let recorder = recorder else { return }

            print("🎙️ Starting record timer with interval: \(interval)")
            self.recordTimer?.invalidate()
            self.recordTimerRecorder = recorder
            self.recordTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self, weak recorder] _ in
                HybridSound.sessionQueue.async {
                    // A tick of a recorder that is gone is dropped; its
                    // timer was replaced or stopped, and stopping here could
                    // stop a newer recorder's timer.
                    guard let self = self, let recorder = recorder else { return }
                    self.recordTimerTick(recorder)
                }
            }
            print("🎙️ Record timer created and scheduled on main thread")
        }
    }

    private func recordTimerTick(_ recorder: AVAudioRecorder) {
        guard recorder === self.audioRecorder, recorder.isRecording else {
            print("🎙️ Timer callback: recorder is not recording anymore, stopping timer")
            self.stopRecordTimer(for: recorder)
            return
        }

        recorder.updateMeters()

        let currentTime = recorder.currentTime * 1000 // Convert to ms
        let currentMetering = recorder.averagePower(forChannel: 0)

        let recordBack = RecordBackType(
            isRecording: recorder.isRecording,
            currentPosition: currentTime,
            currentMetering: Double(currentMetering),
            recordSecs: currentTime
        )

        // Avoid interpolating RecordBackType directly to prevent Swift IRGen issues on Swift 6
        print("🎙️ Timer callback: time=\(currentTime)ms, metering=\(currentMetering)")

        if let listener = self.recordBackListener {
            listener(recordBack)
        } else {
            print("🎙️ Timer callback: recordBackListener is nil - not set up yet")
        }
    }

    // Stops the record timer, or only the one ticking for `recorder`, so a
    // late tick of an earlier recording cannot stop a newer one's timer.
    private func stopRecordTimer(for recorder: AVAudioRecorder? = nil) {
        onMain { [weak self] in
            guard let self = self else { return }
            if recorder != nil && self.recordTimerRecorder !== recorder { return }
            self.recordTimer?.invalidate()
            self.recordTimer = nil
            self.recordTimerRecorder = nil
        }
    }

    // Called on sessionQueue.
    private func startPlayTimer(for player: AVAudioPlayer, run: Int) {
        let interval = self.subscriptionDuration
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }

            print("🎵 Starting play timer with interval: \(interval)")
            self.playTimer?.invalidate()
            self.playTimerRun = run
            self.playTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
                HybridSound.sessionQueue.async {
                    self?.playTimerTick(run: run)
                }
            }
            print("🎵 Play timer created and scheduled on main thread")
        }
    }

    private func playTimerTick(run: Int) {
        // First check if we should stop the timer
        guard run == self.playbackRun,
              let player = self.audioPlayer else {
            print("🎵 Play timer callback: stopping timer - run ended or player is nil")
            self.stopPlayTimer(run: run)
            return
        }

        // Check if player is still playing
        if !player.isPlaying {
            // A pause by the user (#819) or by the system (#903) also reports
            // isPlaying == false; it must not emit playback-end events or apps
            // treat the pause as the track finishing and tear the player down.
            self.markSystemPause(player)
            if self.isPaused {
                print("🎵 Play timer callback: player paused, stopping timer without end events")
                self.stopPlayTimer(run: run)
                return
            }

            print("🎵 Play timer callback: player stopped, stopping timer")

            // Send final callback if duration is available. Without a playback
            // listener the finish callback reports the end instead.
            if self.playBackListener != nil && player.duration > 0 {
                self.emitPlaybackEndEvents(run: run, durationMs: player.duration * 1000)
            }

            self.stopPlayTimer(run: run)
            return
        }

        // Keep ticking without a listener: one added after playback started
        // must still receive updates.
        guard let listener = self.playBackListener else { return }

        let currentTime = player.currentTime * 1000 // Convert to ms
        let duration = player.duration * 1000 // Convert to ms

        let playBack = PlayBackType(
            isMuted: false,
            duration: duration,
            currentPosition: currentTime
        )

        listener(playBack)

        // An end position close to the end of the track reports its own end.
        guard self.endPositionTimer == nil else { return }

        // Check if playback finished - use a small threshold for floating point comparison
        let threshold = 100.0 // 100ms threshold
        if duration > 0 && currentTime >= (duration - threshold) {
            print("🎵 Play timer callback: playback finished by position")

            self.emitPlaybackEndEvents(run: run, durationMs: duration)

            self.stopPlayTimer(run: run)
            return
        }
    }

    // Stops the play timer, or only the one ticking for `run`, so a late tick
    // or finish callback of an earlier run cannot stop the next track's timer.
    private func stopPlayTimer(run: Int? = nil) {
        onMain { [weak self] in
            guard let self = self else { return }
            if let run = run, run != self.playTimerRun { return }
            self.playTimer?.invalidate()
            self.playTimer = nil
        }
    }

    // Runs `work` on main: inline when already there, otherwise queued. Never
    // waits, so sessionQueue is never blocked on the main thread.
    private func onMain(_ work: @escaping () -> Void) {
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    // Emits the final update and the end event once per run. `positionMs` is
    // the end of the track unless playback paused at an end position.
    private func emitPlaybackEndEvents(run: Int, durationMs: Double, positionMs: Double? = nil) {
        let position = positionMs ?? durationMs
        guard self.endEmittedRun != run else {
            print("🎵 Playback end already emitted, skipping duplicate")
            return
        }
        self.endEmittedRun = run

        if let listener = self.playBackListener {
            let finalPlayBack = PlayBackType(
                isMuted: false,
                duration: durationMs,
                currentPosition: position
            )
            print("🎵 Emitting final playback update at \(position)ms")
            listener(finalPlayBack)
        }

        if let endListener = self.playbackEndListener {
            let endEvent = PlaybackEndType(
                duration: durationMs,
                currentPosition: position
            )
            print("🎵 Emitting playback end event at \(position)ms")
            endListener(endEvent)
        }
    }

    // Playback that runs to the end never reaches stopPlayer(), so interrupted
    // apps would stay paused. Runs on sessionQueue. Ignored when the player
    // was stopped or replaced since, or is playing again. A callback whose
    // finish a pause, resume or seek already settled is ignored too, however
    // late it arrives and whatever that operation did to the player.
    private func handlePlaybackFinished(_ player: AVAudioPlayer) {
        guard player === self.audioPlayer else {
            print("🎵 Finish callback is stale, ignoring")
            return
        }
        // Consumed first, whatever the player does now, so a settled finish's
        // callback that arrives while a resumed run plays cannot later stand
        // in for that run's own finish.
        if self.settledFinishCallbacks > 0 {
            self.settledFinishCallbacks -= 1
            print("🎵 Finish already settled, ignoring its callback")
            return
        }
        guard !player.isPlaying else {
            print("🎵 Finish callback is stale, ignoring")
            return
        }
        self.finishPlayback(player)
    }

    // An interruption, such as a phone call, pauses the player without
    // pausePlayer(). A finished player rewinds to the start, so one that
    // stopped partway was paused: resumePlayer() continues it, and it has no
    // end to report. If it did finish and has not rewound yet, its finish
    // callback still ends the run.
    private func markSystemPause(_ player: AVAudioPlayer) {
        guard !self.isPaused, !player.isPlaying, player.currentTime > 0.001 else { return }
        print("🎵 Player was paused by the system")
        self.isPaused = true
    }

    // The finish callback can arrive after later operations on the same
    // player, since it reaches this queue through main. A player that this
    // instance still holds the session for, that is neither playing nor
    // paused, and that has rewound to the start, finished on its own. Each
    // pause, resume and seek settles such a finish first, in order with
    // itself, and the callback that follows is then ignored.
    private func settleObservedFinish() {
        guard let player = self.audioPlayer,
              !player.isPlaying,
              player.currentTime <= 0.001 else { return }
        self.settleFinish(player)
    }

    // Settles a finish of the current run that an operation observed before
    // its callback: ends the run now and counts the callback still to come.
    private func settleFinish(_ player: AVAudioPlayer) {
        guard player === self.audioPlayer,
              self.playerOwnsSession,
              !self.isPaused else { return }
        print("🎵 Settling a finish observed before its callback")
        self.finishPlayback(player)
        self.settledFinishCallbacks += 1
    }

    // Ends the current run after the player finished on its own.
    private func finishPlayback(_ player: AVAudioPlayer) {
        let run = self.playbackRun
        self.isPaused = false
        // The player rewinds, so a replay stops at the end position again.
        self.cancelEndPositionTimer()
        self.endPositionReached = false

        if self.playerOwnsSession {
            self.playerOwnsSession = false
            // stop() frees the finished player's audio resources first, since
            // deactivating while they are still held can fail.
            player.stop()
            HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
        }

        // Emitted after the release decision, so a next-track startPlayer()
        // from the end listener activates after it.
        self.emitPlaybackEndEvents(run: run, durationMs: player.duration * 1000)
        self.stopPlayTimer(run: run)
    }

    // MARK: - Shared audio session

    // A recorder start owns the session from the moment it takes its claim
    // until the claim is consumed. A paused player still owns the session, so
    // resumePlayer() continues without it being released underneath. A
    // finished player does not.
    private var isUsingAudioSession: Bool {
        return self.isUsingRecorder || self.playerOwnsSession
    }

    // Also true while a recording is paused or still starting.
    private var isUsingRecorder: Bool {
        return self.audioRecorder != nil || self.recorderClaim != nil
    }

    private static func isRecorderInUseOnQueue() -> Bool {
        dispatchPrecondition(condition: .onQueue(sessionQueue))
        return allLiveInstances().contains(where: { $0.isUsingRecorder })
    }

    private static func allLiveInstances() -> [HybridSound] {
        liveInstancesLock.lock()
        defer { liveInstancesLock.unlock() }
        return liveInstances.allObjects
    }

    // Recording and playback share AVAudioSession.sharedInstance(), across
    // every instance createSound() returns, and deactivating it stops any
    // audio objects still running. Release it only when no instance has a
    // recorder, a playing player, or a start in flight.
    //
    // Runs on sessionQueue, the serial queue that also runs every activation,
    // play() and transition, so no start can land between the check and the
    // deactivation, and a promise settled after it cannot let the caller start
    // audio that the release would then deactivate. Keeps setActive off the
    // main thread, where AVAudioSession warns it can hang the UI.
    private static func releaseSharedAudioSessionIfIdleOnQueue() {
        dispatchPrecondition(condition: .onQueue(sessionQueue))
        if pendingPlayerStarts > 0 || allLiveInstances().contains(where: { $0.isUsingAudioSession }) {
            print("🔈 Audio session kept active: a start is pending or audio is in use")
            restorePlaybackCategoryOnQueue()
            return
        }
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            print("🔈 Audio session released with notifyOthersOnDeactivation")
        } catch {
            print("🔈 Audio session release failed: \(error)")
        }
    }

    // Once the last recorder is gone, playback leaves the recorder's category,
    // which can keep a Bluetooth headset on its hands-free route. If that
    // fails, the audio plays on as it is. A track that is still loading has not
    // played yet and may never, so it changes nothing.
    private static func restorePlaybackCategoryOnQueue() {
        guard !isRecorderInUseOnQueue(),
              allLiveInstances().contains(where: { $0.playerOwnsSession }) else { return }
        recorderSessionSetupLock.lock()
        defer { recorderSessionSetupLock.unlock() }
        guard let setup = recorderSessionSetup else { return }
        let session = AVAudioSession.sharedInstance()
        // Another setup is the host app's own, so it stays.
        if session.category == .playAndRecord,
           session.mode == setup.mode,
           session.categoryOptions == setup.options {
            do {
                try session.setCategory(.playback, mode: .default)
            } catch {
                // Keeps the saved setup, so the next playback tries again.
                print("🔈 Playback keeps the recorder's audio session: \(error)")
                return
            }
        }
        recorderSessionSetup = nil
    }

    // How a recorder last set up .playAndRecord, until playback sets its own
    // category. A recorder start retries on main, so a lock guards it.
    private typealias SessionSetup = (mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)
    private static var recorderSessionSetup: SessionSetup?
    private static let recorderSessionSetupLock = NSLock()

    // Changes and saves the setup in one step, so overlapping recorder starts
    // cannot mix them up. Saves what was asked for, which the session reports
    // unchanged: reading it back could pick up a change by the host app.
    private static func setRecorderCategory(mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions) throws {
        recorderSessionSetupLock.lock()
        defer { recorderSessionSetupLock.unlock() }
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: mode, options: options)
        recorderSessionSetup = (mode, options)
    }

    private static func clearRecorderSessionSetup() {
        recorderSessionSetupLock.lock()
        defer { recorderSessionSetupLock.unlock() }
        recorderSessionSetup = nil
    }

    private static let sessionQueue = DispatchQueue(label: "com.hyochan.nitrosound.audio-session")

    // Every live instance, so the session idle check covers instances that
    // share the process-wide AVAudioSession. Weak, so it never extends a
    // lifetime.
    private static let liveInstances = NSHashTable<HybridSound>.weakObjects()
    private static let liveInstancesLock = NSLock()
    // startPlayer() calls between activating the session and play(), across
    // instances. Accessed on sessionQueue.
    private static var pendingPlayerStarts = 0

    override init() {
        super.init()
        HybridSound.liveInstancesLock.lock()
        HybridSound.liveInstances.add(self)
        HybridSound.liveInstancesLock.unlock()
    }

    // MARK: - Disposal

    // Called from JS dispose(). Stops everything this instance runs and gives
    // back its hold on the session now, rather than whenever the object is
    // deallocated. A recorder start still waiting on its permission prompt
    // is cancelled: its claim is consumed here, so the start ends without
    // recording, and neither its callback nor deinit releases for it again.
    public func dispose() {
        HybridSound.sessionQueue.async {
            self.playbackRun += 1
            var release = self.cancelPendingPlayerStart("Sound was disposed")
            if self.discardPlayer() {
                release = true
            }
            self.stopRecordDataCapture()
            if let recorder = self.audioRecorder {
                recorder.stop()
                self.audioRecorder = nil
                self.stopRecordTimer()
                release = true
            }
            if let claim = self.recorderClaim {
                self.recorderClaim = nil
                if claim.cancel() {
                    release = true
                }
            }
            if release {
                HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
            }
            // The app may keep the disposed object, which would otherwise keep
            // everything its listeners capture.
            self.recordBackListener = nil
            self.recordDataListener = nil
            self.playBackListener = nil
            self.playbackEndListener = nil
        }
    }

    // MARK: - AVAudioPlayerDelegate via proxy
    deinit {
        // Nothing else holds the instance any more, so its state can be read
        // here. The cleanup runs on sessionQueue without it.
        let recorder = self.audioRecorder
        let recordDataCapture = self.recordDataCapture
        let player = self.audioPlayer
        let claim = self.recorderClaim
        let pendingStart = self.pendingPlayerStart
        // An instance disposed without stopping would otherwise never give
        // back a session it owned, including one another instance's stop left
        // active for it.
        let ownedSession = recorder != nil || self.playerOwnsSession
        let timers = [self.recordTimer, self.playTimer]

        DispatchQueue.main.async {
            timers.forEach { $0?.invalidate() }
        }

        HybridSound.sessionQueue.async {
            recordDataCapture?.stop()
            recorder?.stop()
            player?.stop()
            var release = ownedSession
            // The permission callback of a start in its prompt may consume
            // the same claim; whichever comes first releases.
            if claim?.cancel() == true {
                release = true
            }
            if let start = pendingStart, start.finish() {
                start.promise.reject(withError: RuntimeError.error(withMessage: "Self is nil"))
                release = true
            }
            if release {
                HybridSound.releaseSharedAudioSessionIfIdleOnQueue()
            }
        }
    }

    private class AudioPlayerDelegateProxy: NSObject, AVAudioPlayerDelegate {
        weak var owner: HybridSound?
        init(owner: HybridSound) { self.owner = owner }

        func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
            print("🎵 AVAudioPlayer finished playing. success=\(flag)")
            guard let owner = owner else { return }
            HybridSound.sessionQueue.async {
                owner.handlePlaybackFinished(player)
            }
        }

        func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
            print("🎵 AVAudioPlayer decode error: \(String(describing: error))")
        }
    }

    // Accessed on sessionQueue.
    private var playerDelegateProxy: AudioPlayerDelegateProxy?
    private func ensurePlayerDelegate() {
        if playerDelegateProxy == nil { playerDelegateProxy = AudioPlayerDelegateProxy(owner: self) }
        else { playerDelegateProxy?.owner = self }
    }
}
