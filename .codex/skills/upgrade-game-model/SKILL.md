---
name: upgrade-game-model
description: 'Run the full react-native-nitro-sound upgrade pass that follows a new Claude model: re-read the whole repository with the stronger model, prove and fix every defect, refresh dependencies, docs, CI and agent workflows, repeat until two passes are clean, then merge through the audio regression gate. Use when asked for upgrade-game-model, for a new-model pass, or to bring the whole repository to its best state. Never releases to npm unless asked.'
---

# Upgrade Game Model

A stronger model finds defects the previous one missed. Run this once per new
model, over the whole repository instead of a diff, and leave `main` in the
best state you can prove.

The name is the maintainer's. This repository has no game or model code, so do
not look for any.

## Authority

One invocation authorizes the whole pass without further questions: edits,
commits, topic branches, pull requests, and squash merges that meet the gates
below. It does not authorize:

- recording audio, also on a virtual device. An iOS Simulator records through
  the Mac's own microphone. Unless the same request already allows it, ask once
  at the start of the pass, naming the probe and the regression flow, and
  continue with the work that needs no recording while you wait;
- an npm release, unless the same request asks for one;
- running anything on a physical device, or on a simulator or emulator that
  another project or session is using;
- deleting branches, worktrees, or data this pass did not create;
- breaking the public API. Propose it in an issue instead.

Decide ordinary choices yourself and record them in the pull request.

## Load The Workflows

Read `AGENTS.md`, `$nitro-sound-workflows`, `$loop-review`, `$review-self`,
`$simulator-audio-e2e`, `.claude/commands/audit-code.md`, and
`.claude/commands/upgrade-deps.md`. They own their steps. This skill only sets
the scope, the order, and the bar. Keep judging the pass by the versions on the
starting `main`, even after editing them.

## 1. Take Stock

1. Update local `main` as `$loop-review` describes and work in a separate
   worktree, so the maintainer's checkout stays usable.
2. Collect open issues, open pull requests, Dependabot and code-scanning alerts,
   and the latest `main` runs. Read the annotations of passing runs too, since
   deprecation warnings appear only there.
3. Read the previous pass: merged pull requests that name this skill, and the
   issues it left open. Recheck what was blocked then.

## 2. Read Everything

Read these files completely. Searching finds only what you already suspect.

- `src/**`, `ios/*.swift`, `android/src/main/**`, `plugin/src/**`
- `README.md`, `docs/**`, `CONTRIBUTING.md`, `AGENTS.md`,
  `knowledge/_claude-context/**`, `.codex/**`, `.claude/**`
- `.github/**`, `scripts/**`, and every configuration file at the root

Apply every lens in `audit-code.md`, then compare the platforms method by
method. Most defects here have been differences between them:

- What does each method do when nothing is running, when called twice, while
  another call is pending, while paused, and after `dispose()`?
- Is every declared option used on every platform that declares it?
- Can `NaN`, zero, infinity, spaces, non-ASCII text, or a `file://` prefix crash
  it or change its meaning?
- Does every timer, listener, stream, object URL, and native handle end with
  the call that owns it?
- Does each README sentence, unit, default, and example match the code?

## 3. Prove Each Finding

Keep a finding only with a concrete input and a wrong result. Drop style
preferences and guesses. For each one you keep:

1. Write a test that fails on the old code. Run the new tests against the old
   sources and confirm that they fail.
2. For Swift or Kotlin behavior, which Jest cannot reach, use the probe below.
3. If it needs a physical device, such as an interruption, a phone call,
   Bluetooth, or background audio, do not ship a fix. Open or update an issue
   with the evidence, the suspected code, and the device steps.

### Native probe

`assets/probe-app.tsx` calls the library on a virtual device and reports each
result to `assets/probe-server.mjs`, which serves test audio on localhost. It
starts recording as soon as it launches, so run it only with the permission
described above.

1. Build the example app in Debug and install it on a simulator or emulator that
   you created for this pass, or on one where `sound.example` is not installed
   yet. Step 5 deletes the app with all its data. Take one platform at a time,
   and shut its device down before you start the next build. Running them
   together exhausts the maintainer's Mac.
2. Run `node .codex/skills/upgrade-game-model/assets/probe-server.mjs <log>`
   with a new log file for each run. Each launch adds a `START` line, so read
   only the lines after the last one. On Android, run `adb reverse` for ports
   8081 and 8099, start the emulator with `-no-audio` when host audio makes it hang, and
   run `adb shell settings put global hide_error_dialogs 1` on it, so a system
   "isn't responding" dialog cannot cover the app during the regression flow.
3. Copy the probe over `example/src/App.tsx`, start Metro, grant the microphone
   permission, and launch the app. Grant it again when the regression flow ran
   before, because its cleanup resets the app. Compare the log with the
   expectations written beside each check.
4. Add a check for every new native finding, and run it against the old native
   code too.
5. Delete the recordings after every run, also an interrupted one, by
   uninstalling the app: `xcrun simctl uninstall <udid> sound.example` or
   `adb -s <serial> uninstall sound.example`. Confirm that `simctl
get_app_container` or `adb shell pm path` no longer finds it.
6. Restore `example/src/App.tsx` before you commit.

The server must only serve audio and record results. Never let it run a command
that arrives in a request; read system state from your own shell instead.

## 4. Fix And Refresh

- Fix the cause with the smallest change that keeps the public API, and update
  the documentation in the same change.
- Take in-range dependency updates through `upgrade-deps.md`, and update
  outdated GitHub Actions after reading their breaking changes. Record what is
  blocked upstream in its tracking issue.
- Remove files, dependencies, and instructions that nothing uses, after proving
  it with a search.
- Refresh `knowledge/_claude-context/context.md`, and correct any skill or
  command that this pass showed to be wrong.
- Leave `CHANGELOG.md` and the version to the release workflow.

## 5. Repeat Until Clean

After each round of fixes, read the full diff and every changed file again from
the top, then repeat sections 2 and 3 for the areas it touched. Finish after two
consecutive passes over the whole repository find nothing to fix. The second
pass must start from the files, not from your notes. A large number of passes is
not a goal; two clean ones are.

Then run the complete `verify-all.md` checks, including both native builds.

## 6. Merge

Take each change through `$loop-review` from its commit phase. Group changes so
that each pull request can be reviewed and reverted on its own, but do not split
work that shares files or one regression run. Name this skill in the pull request
body, so that the next pass can find it.

The audio regression gate always applies when native code changed. Post the
results of the regression flow and the probe on the pull request before merging.

## 7. Report

Finish with `main` equal to `origin/main`, a clean worktree, and passing `main`
runs. Remove the worktree, virtual devices, and build output this pass created.

Report in the language of the request:

- what was wrong and is now fixed, by effect on an app;
- what was checked, and on which platforms;
- what remains, why, and where it is tracked;
- whether the fixes are on npm. Without a release they are not.
