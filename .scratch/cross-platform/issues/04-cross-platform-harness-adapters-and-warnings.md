# 04: Cross-platform Claude Code & Antigravity CLI adapters and unverified-OS warnings

**What to build:** Make both the Claude Code (`claude`) and Antigravity CLI (`agy`) harness adapters work natively on Windows, Linux, and macOS with fail-closed strict isolation, surface explicit `unverified on <os>` warnings for empirically unverified OS/harness pairs without blocking launch, and bring the entire unit and integration test suite to 100% green on all three operating systems.

**Blocked by:** 02 (Node-compatible process runner, PATHEXT resolution, Windows EDITOR, and signal handling), 03 (Portable Skill digests, symlink materialization, and cross-OS Skill install/import/compile)

**Status:** ready-for-agent

- [ ] Both `claude` and `agy` adapters resolve binaries via the shared `PATHEXT`-aware resolver (including `COSPLAY_CLAUDE_BIN` and `COSPLAY_AGY_BIN` overrides containing backslashes), resolve home directories via Windows `USERPROFILE` → `HOME` precedence, and spawn `.cmd`/`.bat` shims safely.
- [ ] The Claude Code adapter materializes compiled plugin Skills without any `fs.symlink()` calls and guards `ino`/`nlink` checks on volumes reporting `ino === 0`.
- [ ] The Antigravity adapter uses case-normalized path equality on Windows when excluding `~/.agents/skills` from project Skill roots and traversing ancestors to the Git root, and handles unreadable ambient-source fail-closed checks portably.
- [ ] Harness adapters expose per-`(harness, os)` empirical verification status metadata; empirically unverified OS/harness pairs remain launchable with full fail-closed ambient and reserved-flag enforcement while emitting a clear `unverified on <os>` warning in `cosplay doctor`, `cosplay inspect`, and `cosplay harness list` (both human-readable and `--json` output).
- [ ] All existing unit and integration tests across adapters, `run`, `as`, `inspect`, `doctor`, `harness list`, `global import`, and the interactive launcher use cross-platform shims, OS path delimiters, and platform-appropriate filesystem assertions, so the entire `bun test` suite passes natively on Windows, Linux, and macOS.
