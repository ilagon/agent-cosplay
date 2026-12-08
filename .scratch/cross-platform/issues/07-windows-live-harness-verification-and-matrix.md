# 07: Empirical Windows harness strict-isolation verification (claude & agy) and compatibility matrix update

**What to build:** Make the opt-in native harness smoke suite work natively on Windows, empirically verify strict isolation for real local Windows `claude` and `agy` installations without mutating host config or project repositories, address any Windows-specific harness quirks discovered, and update the harness compatibility matrix and adapter verification status per OS.

**Blocked by:** 04 (Cross-platform Claude Code & Antigravity CLI adapters and unverified-OS warnings), 05 (Dual distribution (npm/bun global Node CLI + Windows standalone binary) and install docs)

**Status:** ready-for-agent

- [ ] The opt-in native smoke suite (`COSPLAY_NATIVE_SMOKE=1`) resolves real Windows home directories (`USERPROFILE`), locates Windows harness binaries via `PATHEXT`, compiles and invokes `cosplay.exe`, and executes cleanly from PowerShell, `cmd.exe`, and Git Bash without mutating user-global harness config or project repositories.
- [ ] Empirical strict-isolation checks are run on this Windows host against real locally installed `claude` and `agy` binaries (verifying Profile instruction loading, Profile Skill isolation, Unmanaged Skill suppression or fail-closed blocking, concurrent two-Profile isolation, native auth reuse without re-login, and zero global/repo mutation).
- [ ] Any Windows-specific harness paths, flags, or isolation quirks uncovered during live verification are fixed in the corresponding harness adapter with regression tests.
- [ ] Empirical per-`(harness, os)` verification status metadata is updated for every harness empirically verified on Windows (clearing the `unverified on windows` warning once verified, while keeping Linux marked unverified until empirically run on a Linux host).
- [ ] The harness compatibility matrix records the tested Windows versions, architecture, strict-mode verdicts, isolation evidence, native Windows auth behavior, and explicit per-OS verification status across macOS, Windows, and Linux.
