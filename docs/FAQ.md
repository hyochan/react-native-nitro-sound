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

The recording is a separate file with what the microphone picks up. To get one file with both, [mix them](#mixing-a-voice-and-a-track-into-one-file-381). Without headphones, the microphone also records the track from the speaker.

On iOS, version 0.2.28 and earlier record silence once a track starts during a recording. There, start the track before the recording.

## Mixing a voice and a track into one file (#381)

`mixAudio()` puts several audio files into a new one. Each track has a start time and a volume:

```ts
const uri = await sound.mixAudio([
  { uri: trackUri, startMs: 0, volume: 0.6 },
  { uri: voiceUri, startMs: 250, volume: 1 },
]);
await sound.startPlayer(uri);
```

- `startMs` is where the track starts in the mix, from 0 up. The mix ends with its last track.
- `volume` is from 0 to 1. Loud tracks can add up to more than the file can hold, which distorts; lower the volumes then.
- iOS and Android write an M4A file, to `outputUri` if you pass one. Its folder must exist, and a file already there is replaced once the mix is complete. Web returns a `blob:` URL of a WAV file and ignores `outputUri`. The browser keeps that file in memory until you call `URL.revokeObjectURL(uri)`, so do that once you no longer play or save the mix.
- The tracks must be files on the device; download a remote one first. Web can fetch any URL the page may read.
- A long mix takes a while. A minute of two tracks took about 6 seconds on an Android emulator. Your app keeps running meanwhile.

The module does not know how far apart your track and your recording started. To line them up, start the recording first and note the time that passes until the track plays, then use it as the track's `startMs`. Players and recorders also need a moment to start, which differs between devices, so let users adjust the offset if it must be exact.

## Reading the microphone's samples (#279, #277)

`addRecordDataListener()` sends the sound itself while a recording runs, for example to draw a waveform:

```ts
import { createSound } from 'react-native-nitro-sound';

const sound = createSound();

// Before startRecorder(): a recording started without it sends no samples.
sound.addRecordDataListener(({ samples, sampleRate }) => {
  const values = new Float32Array(samples); // one channel, from -1 to 1
  drawWaveform(values, sampleRate);
});

await sound.startRecorder();
```

- Events arrive many times per second, and their size and sample rate depend on the platform and device. A paused recording sends none. Keep the callback short, and do not set React state from every event.
- If the samples are not available, the recording goes on without them. Android needs version 10 or later. On Web, the browser must support `AudioWorklet`, and a content security policy must allow `blob:` scripts.
- The samples come from a second reader next to the recording, so they do not match the file sample by sample. The last fraction of a second before a pause or stop may not arrive; the file has it.
- There is no such event for playback.

To get the frequency of a voice, look for the shortest time after which the sound repeats:

```ts
// Frequency in Hz of a voice or a note from 70 to 500 Hz, or null when there
// is none. It needs about 35 ms of samples.
function getPitch(samples: Float32Array, sampleRate: number): number | null {
  // Fewer samples are enough for this range and much faster.
  const step = Math.max(1, Math.floor(sampleRate / 12000));
  const rate = sampleRate / step;
  const x: number[] = [];
  for (let i = 0; i + step <= Math.min(samples.length, sampleRate * 0.04); i += step) {
    let sum = 0;
    for (let j = 0; j < step; j++) sum += samples[i + j]!;
    x.push(sum / step);
  }

  const minLag = Math.floor(rate / 500);
  const maxLag = Math.ceil(rate / 70);
  const size = x.length - maxLag - 1;
  if (size < maxLag) return null;

  // How well the sound repeats after `lag` samples, from -1 to 1.
  const match = (lag: number) => {
    let product = 0;
    let energy = 0;
    for (let i = 0; i < size; i++) {
      const a = x[i]!;
      const b = x[i + lag]!;
      product += a * b;
      energy += a * a + b * b;
    }
    return energy > size * 1e-5 ? (2 * product) / energy : 0;
  };

  const peaks: { lag: number; height: number }[] = [];
  let before = match(minLag - 1);
  let current = match(minLag);
  for (let lag = minLag; lag <= maxLag; lag++) {
    const after = match(lag + 1);
    if (current > 0.8 && current >= before && current > after) {
      // The peak lies between two samples.
      const shift = (before - after) / (2 * (before - 2 * current + after));
      const height = current - ((before - after) * shift) / 4;
      peaks.push({ lag: lag + shift, height });
    }
    before = current;
    current = after;
  }

  // A strong overtone repeats sooner, but not as well as the whole sound.
  const best = Math.max(0.9, ...peaks.map((peak) => peak.height * 0.95));
  const first = peaks.find((peak) => peak.height >= best);
  return first ? rate / first.lag : null;
}
```

Call it with the values from the listener: `getPitch(values, sampleRate)`. If one event has less than 35 ms, join it to the next one first.

## Android: recording while another app uses the microphone (#614)

Since Android 10, starting a recording does not fail when another app holds the microphone, for example during a phone call. The system lets the recording start but silences it, so the file contains only silence. On Android 10 and later, `startRecorder()` checks for this right after the recording starts. If the system reports the recording as silenced, `startRecorder()` deletes the empty file and rejects with `Microphone is in use by another app; the recording would be silent`, much as iOS fails when it cannot activate the audio session. Android can also refuse the start itself, and `startRecorder()` then rejects with the system's error (for example, `start failed`).

The check waits up to 500 ms for the system to report the new recording; if no report arrives, `startRecorder()` resolves as before. This check runs only when the recording starts. If another app takes the microphone during a recording, the rest of that recording is silent and no error is reported. Android 9 and earlier don't report whether a recording is silenced, so `startRecorder()` starts as before there.

On Android, `startRecorder()`, `stopRecorder()`, `pauseRecorder()` and `resumeRecorder()` calls on one instance run one at a time, in the order you make them, each after the previous one has settled:

- A `stopRecorder()` made right after `startRecorder()` waits for that start, including the check. It then stops the recording and resolves with its file path, or resolves with `"recorder already stopped"` if the start failed. If the recording is too short to hold any audio yet, Android's `MediaRecorder` cannot finish the file, and `stopRecorder()` rejects with its `stop failed` error. (On iOS, such a stop cancels the pending start instead.)
- A new `startRecorder()` on the same instance stops and releases the recording that instance was making, so an earlier recorder no longer keeps holding the microphone.
- Several `stopRecorder()` calls made after a recording all resolve with the same file path.
- `dispose()` ends a recording in progress and frees the microphone. A `startRecorder()` that is still pending runs first and is then stopped.
