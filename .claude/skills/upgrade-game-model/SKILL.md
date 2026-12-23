---
name: upgrade-game-model
description: 'Run the full react-native-nitro-sound upgrade pass that follows a new Claude model: re-read the whole repository, prove and fix every defect, refresh dependencies, docs, CI and agent workflows, repeat until clean, and merge through the audio regression gate. Use when a new model ships, or when asked to review and improve the whole repository.'
---

# Upgrade Game Model (Claude Code)

Read `.codex/skills/upgrade-game-model/SKILL.md` and follow it fully.

Use Claude Code's matching skills or commands for each delegated phase:

- `/loop-review` for commit, pull request, review, regression gate, and merge.
- `/review-self` for the repeated passes.
- `/simulator-audio-e2e` for the regression flow.
- `/upgrade-deps`, `/verify-all`, and `/generate-doc` for their parts.
- `/release` only when the user also asked for a release.

Do not stop to ask between phases. Ask only for something the skill does not
authorize, and finish everything else first.
