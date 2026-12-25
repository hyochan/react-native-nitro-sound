# FAQ

## Swift 6 compile error: `function type mismatch … has_value` (#718)

If Xcode fails with errors similar to `function type mismatch, declared as '@convention(method) (__ObjC.std.__1.optional<>) -> Swift.Bool'` and duplicate symbols for `has_value`, you are running into the Swift 6 compiler bug tracked in [issue #718](https://github.com/hyochan/react-native-nitro-sound/issues/718). The bug affects Apple toolchains shipped with Xcode **16.4 and earlier** when compiling the generated Nitrogen bindings.

**Recommended fix: upgrade to Xcode 26.0 or newer.** Xcode 16.4 is still in the affected range, so it is not a sufficient baseline for this package. The repository CI currently verifies Xcode 26.3. After upgrading:

1. Delete `node_modules`, `ios/Pods`, and the Xcode DerivedData folder.
2. Reinstall dependencies (`yarn install`) and run `pod install --clean-install` inside `ios`.
3. Build again with the updated Xcode.

Should problems persist after the upgrade, please attach your full build log and toolchain versions when commenting on the issue.

## iOS: music from another app stays paused after recording or playback (#344)

Starting a recording or playback interrupts other apps such as Apple Music or podcasts. The module gives the shared `AVAudioSession` back with `.notifyOthersOnDeactivation`, so those apps can resume, when:

- `stopRecorder()` finishes;
- a recording start fails before recording begins (microphone permission denied, or session or recorder setup failed), or `stopRecorder()` is called after a later failure;
- `stopPlayer()` stops a player, or cancels a `startPlayer()` that is still loading;
- playback reaches the end of the file;
- `startPlayer()` fails;
- `dispose()` is called on an instance that is recording, playing, or starting either.

The session stays active while any instance from `createSound()` has a recorder, a playing or paused player, or a start in progress, so stopping one of them does not cut off the others. Pausing does not release the session.

Calls on one instance take effect in the order you make them:

- A `startPlayer()` that is still loading is cancelled by a later `startPlayer()` or `stopPlayer()` on the same instance, and rejects with `Player start was superseded`. A new `startPlayer()` also stops the track that instance was playing.
- A `stopRecorder()` made while `startRecorder()` is still pending (for example, while the microphone permission prompt is showing) cancels that start, which rejects with `Recording was stopped before it started`. Since nothing was recorded, that `stopRecorder()` resolves with `"recorder already stopped"` rather than a file path. `dispose()` cancels a pending start the same way.
- Several `stopRecorder()` calls made while one stop is in progress all resolve with the same file path.

## iOS: a phone call or another app interrupts playback or recording (#903)

iOS pauses playback and recording when something interrupts the audio session, for example a phone call, Siri or an alarm. The module treats this as a pause:

- Playback does not report its end. `addPlaybackEndListener()` fires only when the track really finishes. Call `resumePlayer()` to continue from the same position, or `stopPlayer()` to give the audio session back.
- A recording keeps what it has recorded. Call `resumeRecorder()` to continue in the same file, or `stopRecorder()` to finish it.

Nothing restarts on its own, and no event reports the interruption, so `state.isPlaying` and `state.isRecording` of the hooks keep their last value. Progress updates stop until you resume. If a screen enables its Resume button only while `state.isPlaying` is `false`, call `pausePlayer()` when the app becomes active again after an interruption: it resolves for an interrupted player and updates the state.

## Playing audio while recording (#381)

You can record a voice over a backing track. Use one instance from `createSound()` to play and another to record, in either order:

```ts
const track = createSound();
const voice = createSound();

await track.startPlayer(trackUri);
await voice.startRecorder();
```

The recording is a separate file with what the microphone picks up. The module does not mix the two files into one; do that with an audio tool or on a server. Without headphones, the microphone also records the track from the speaker.

On iOS, version 0.2.28 and earlier record silence once a track starts during a recording. There, start the track before the recording.

## Android: recording while another app uses the microphone (#614)

Since Android 10, starting a recording does not fail when another app holds the microphone, for example during a phone call. The system lets the recording start but silences it, so the file contains only silence. On Android 10 and later, `startRecorder()` checks for this right after the recording starts. If the system reports the recording as silenced, `startRecorder()` deletes the empty file and rejects with `Microphone is in use by another app; the recording would be silent`, much as iOS fails when it cannot activate the audio session. Android can also refuse the start itself, and `startRecorder()` then rejects with the system's error (for example, `start failed`).

The check waits up to 500 ms for the system to report the new recording; if no report arrives, `startRecorder()` resolves as before. This check runs only when the recording starts. If another app takes the microphone during a recording, the rest of that recording is silent and no error is reported. Android 9 and earlier don't report whether a recording is silenced, so `startRecorder()` starts as before there.

On Android, `startRecorder()`, `stopRecorder()`, `pauseRecorder()` and `resumeRecorder()` calls on one instance run one at a time, in the order you make them, each after the previous one has settled:

- A `stopRecorder()` made right after `startRecorder()` waits for that start, including the check. It then stops the recording and resolves with its file path, or resolves with `"recorder already stopped"` if the start failed. If the recording is too short to hold any audio yet, Android's `MediaRecorder` cannot finish the file, and `stopRecorder()` rejects with its `stop failed` error. (On iOS, such a stop cancels the pending start instead.)
- A new `startRecorder()` on the same instance stops and releases the recording that instance was making, so an earlier recorder no longer keeps holding the microphone.
- Several `stopRecorder()` calls made after a recording all resolve with the same file path.
- `dispose()` ends a recording in progress and frees the microphone. A `startRecorder()` that is still pending runs first and is then stopped.
