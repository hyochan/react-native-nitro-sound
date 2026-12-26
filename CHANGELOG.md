# Changelogs

## [0.3.0] — 2026-12-26


### ⚡️ Breaking Changes

- report isRecording as false while paused ([#912](https://github.com/hyochan/react-native-nitro-sound/pull/912))

### ✨ New Features

- add mixAudio ([#914](https://github.com/hyochan/react-native-nitro-sound/pull/914))
- add a record data listener ([#913](https://github.com/hyochan/react-native-nitro-sound/pull/913))
- add setPlaybackEndPosition ([#911](https://github.com/hyochan/react-native-nitro-sound/pull/911))

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.29...0.3.0

---


## [0.2.29] — 2026-12-26


### 🐛 Bug Fixes

- keep recording when playback starts ([#910](https://github.com/hyochan/react-native-nitro-sound/pull/910))

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.28...0.2.29

---


## [0.2.28] — 2026-12-24


### 🐛 Bug Fixes

- treat an interruption as a pause ([#909](https://github.com/hyochan/react-native-nitro-sound/pull/909))

### ✨ New Features

- add isRecordingPaused to the hook states ([#908](https://github.com/hyochan/react-native-nitro-sound/pull/908))

### 📦 Dependency Updates

1 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.27...0.2.28) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.27...0.2.28

---


## [0.2.27] — 2026-12-23


### 🐛 Bug Fixes

- correct native, web and hook defects ([#905](https://github.com/hyochan/react-native-nitro-sound/pull/905))

### 📦 Dependency Updates

1 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.26...0.2.27) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.26...0.2.27

---


## [0.2.26] — 2026-12-22


### 🐛 Bug Fixes

- resolve the web entry in package exports ([#899](https://github.com/hyochan/react-native-nitro-sound/pull/899))
- stop record events before stopRecorder resolves ([#901](https://github.com/hyochan/react-native-nitro-sound/pull/901))

### 📦 Dependency Updates

3 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.25...0.2.26) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.25...0.2.26

---


## [0.2.25] — 2026-12-07


### 🐛 Bug Fixes

- reject startRecorder when another app silences the mic ([#895](https://github.com/hyochan/react-native-nitro-sound/pull/895))

### 📦 Dependency Updates

8 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.24...0.2.25) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.24...0.2.25

---


## [0.2.24] — 2026-12-01


### 🐛 Bug Fixes

- supersede player starts in call order ([#886](https://github.com/hyochan/react-native-nitro-sound/pull/886))
- serialize player and recorder state on the session queue ([#885](https://github.com/hyochan/react-native-nitro-sound/pull/885))

### 📦 Dependency Updates

1 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.23...0.2.24) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.23...0.2.24

---


## [0.2.23] — 2026-11-30


### 🐛 Bug Fixes

- ship the config plugin in the npm package ([#882](https://github.com/hyochan/react-native-nitro-sound/pull/882))

### 📦 Dependency Updates

2 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.22...0.2.23) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.22...0.2.23

---


## [0.2.22] — 2026-11-29


### 🐛 Bug Fixes

- adopt the UIScene life cycle on iOS ([#878](https://github.com/hyochan/react-native-nitro-sound/pull/878))
- refresh nanoid, ip-address and zod for dev advisories ([#877](https://github.com/hyochan/react-native-nitro-sound/pull/877))
- stop installing slider into consumer apps ([#875](https://github.com/hyochan/react-native-nitro-sound/pull/875))
- resolve open security advisories in the lockfile ([#874](https://github.com/hyochan/react-native-nitro-sound/pull/874))

### 📦 Dependency Updates

2 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.21...0.2.22) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.21...0.2.22

---


## [0.2.21] — 2026-11-19


### 🐛 Bug Fixes

- release audio session on stop ([#857](https://github.com/hyochan/react-native-nitro-sound/pull/857))
- keep ES module imports in the web demo build ([#869](https://github.com/hyochan/react-native-nitro-sound/pull/869))

### 📦 Dependency Updates

18 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.20...0.2.21) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.20...0.2.21

---


## [0.2.20] — 2026-09-06


### 🐛 Bug Fixes

- skip explicit Kotlin plugin when AGP registers the kotlin extension ([#846](https://github.com/hyochan/react-native-nitro-sound/pull/846))

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.19...0.2.20

---


## [0.2.19] — 2026-08-07


### 🔧 Maintenance Release

This release contains dependency updates and internal improvements only.

### 📦 Dependency Updates

2 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.18...0.2.19) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.18...0.2.19

---


## [0.2.18] — 2026-08-07

```sh
yarn add react-native-nitro-sound@0.2.18
```

### 🐛 Reliability fixes

- Harden Android `MediaPlayer` ownership and cleanup so stale callbacks from replaced players cannot settle newer playback operations. ([#838](https://github.com/hyochan/react-native-nitro-sound/pull/838))
- Use the current iOS Bluetooth HFP audio-session category option consistently across recorder and player setup. ([#838](https://github.com/hyochan/react-native-nitro-sound/pull/838))
- Remove obsolete Android external-storage permission requests and consolidate microphone permission handling in the example app. ([#838](https://github.com/hyochan/react-native-nitro-sound/pull/838))

### ⚙️ Compatibility and tooling

- Move the supported iOS build baseline to Xcode 26.0+ and align CI, CocoaPods setup, and compatibility documentation.
- Align development and example tooling with Node 22, Yarn 4.18, React Native 0.86.2, and Nitro 0.36.5. The published peer dependency now requires `react-native-nitro-modules >=0.36.5`.

### 🧪 Verification

- Expand native and Web unit coverage and add guarded Simulator audio regression flows for recorder and player state transitions.
- The iOS Simulator lane covered record, pause/resume, stop, play, pause/resume, and stop. Bluetooth routing, interruptions, backgrounding, route changes, audio focus, physical-device-only behavior, and audible fidelity remain outside Simulator coverage.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.17...0.2.18

---


## [0.2.17] — 2026-08-05

```sh
yarn add react-native-nitro-sound@0.2.17
```

### 🐛 Bug Fixes

- return the recording URI from repeated stopRecorder calls ([#837](https://github.com/hyochan/react-native-nitro-sound/pull/837))
- bound channel count by what the input route supports ([#836](https://github.com/hyochan/react-native-nitro-sound/pull/836))

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.16...0.2.17

---


## [0.2.16] — 2026-08-05

```sh
yarn add react-native-nitro-sound@0.2.16
```

### 🐛 Bug Fixes

- support android.resource:// URIs in startPlayer ([#834](https://github.com/hyochan/react-native-nitro-sound/pull/834))
- force 16 KB page-size alignment for libNitroSound.so ([#833](https://github.com/hyochan/react-native-nitro-sound/pull/833))
- range-validate recording settings to survive corrupted values ([#832](https://github.com/hyochan/react-native-nitro-sound/pull/832))
- make stopRecorder idempotent ([#831](https://github.com/hyochan/react-native-nitro-sound/pull/831))
- make pause and resume reliable for playback ([#830](https://github.com/hyochan/react-native-nitro-sound/pull/830))

### 📦 Dependency Updates

24 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.15...0.2.16) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.15...0.2.16

---


## [0.2.15] — 2026-05-22

```sh
yarn add react-native-nitro-sound@0.2.15
```

### 🔧 Maintenance Release

This release contains dependency updates and internal improvements only.

### 📦 Dependency Updates

7 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.14...0.2.15) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.14...0.2.15

---


## [0.2.14] — 2026-04-25

```sh
yarn add react-native-nitro-sound@0.2.14
```

### 🐛 Bug Fixes

- use HEAD^ to find previous tag before version bump

### 📦 Dependency Updates

1 dependency bump(s) — see the [full diff](https://github.com/hyochan/react-native-nitro-sound/compare/0.2.13...0.2.14) for details.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.13...0.2.14

---


## [0.2.13] — 2026-04-17

```sh
yarn add react-native-nitro-sound@0.2.13
```

### 🔧 Maintenance Release

This release contains dependency updates and internal improvements only.

---

**Full Changelog**: https://github.com/hyochan/react-native-nitro-sound/compare/0.2.12...0.2.13

---


[Check out releases](https://github.com/hyochan/react-native-nitro-sound/releases)
