# 07: Empirical Windows harness strict-isolation verification (claude & agy) and compatibility matrix update

**What to build:** Make the opt-in native harness smoke suite work natively on Windows, empirically verify strict isolation for real local Windows `claude` and `agy` installations without mutating host config or project repositories, address any Windows-specific harness quirks discovered, and update the harness compatibility matrix and adapter verification status per OS.

**Blocked by:** 04 (Cross-platform Claude Code & Antigravity CLI adapters and unverified-OS warnings), 05 (Dual distribution (npm/bun global Node CLI + Windows standalone binary) and install docs)

**Status:** done

- [x] The opt-in native smoke suite (`COSPLAY_NATIVE_SMOKE=1`) resolves real Windows home directories (`USERPROFILE`), locates Windows harness binaries via `PATHEXT`, compiles and invokes `cosplay.exe`, and executes cleanly from PowerShell, `cmd.exe`, and Git Bash without mutating user-global harness config or project repositories.
- [x] Empirical strict-isolation checks are run on this Windows host against real locally installed `claude` and `agy` binaries (verifying Profile instruction loading, Profile Skill isolation, Unmanaged Skill suppression or fail-closed blocking, concurrent two-Profile isolation, native auth reuse without re-login, and zero global/repo mutation).
- [x] Any Windows-specific harness paths, flags, or isolation quirks uncovered during live verification are fixed in the corresponding harness adapter with regression tests.
- [x] Empirical per-`(harness, os)` verification status metadata is updated for every harness empirically verified on Windows (clearing the `unverified on windows` warning once verified, while keeping Linux marked unverified until empirically run on a Linux host).
- [x] The harness compatibility matrix records the tested Windows versions, architecture, strict-mode verdicts, isolation evidence, native Windows auth behavior, and explicit per-OS verification status across macOS, Windows, and Linux.

## Comments

- **2026-12-08:** Updated `CLAUDE_VERIFIED_PLATFORMS` and `AGY_VERIFIED_PLATFORMS` in `src/harnesses/claude.ts` and `src/harnesses/agy.ts` to `["darwin", "win32"]` (clearing `unverified on Windows` warnings while keeping `linux` unverified), made `tests/smoke/{agy-native,claude-native,compiled-claude-native}.test.ts` natively Windows-compatible (`USERPROFILE`, `PATHEXT`, `COSPLAY_DATA_DIR`, compiled `cosplay.exe`, PowerShell/`cmd.exe`/Git Bash execution, and before/after zero-mutation host snapshots), updated unit/integration tests for `darwin`/`win32` verified vs `linux` unverified, and recorded tested Windows 11 Pro `26H2` (`10.0.26300.9974`, `x64`), `claude 2.1.339` (**Go**), `agy 1.5.26` (**Conditional Go**, fail-closed), native auth details, empirical isolation evidence, and per-OS status in `docs/harness-compatibility.md` and `README.md`. Merged commit `416f53d` onto `ilagon/cross-platform` and verified with `bun x tsc --noEmit` (0 errors), `node scripts/smoke-node-dist.mjs` (PASS on Node.js 24.11.0 without Bun on runtime `PATH`), full `bun test` (289 pass, 4 opt-in native smoke tests skipped, 0 fail, 2833 expect() calls across 36 files), and live `bun scripts/run-native-smoke.mjs` (4 pass, 0 fail, 338 expect() calls across 3 files).
