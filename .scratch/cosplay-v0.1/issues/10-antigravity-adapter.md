# 10: Antigravity adapter (strict, fail-closed)

**What to build:** The same as ticket 09, for Antigravity (`-H agy`), based on the evidence from ticket 02, including `agy` detection in `harness list`. If ticket 02 is a no-go, this ticket records the blocker in `docs/harness-compatibility.md` instead of shipping a simulated adapter.

**Blocked by:** 02, 07

**Status:** done

- [x] Only verified mechanisms are used; `$HOME/.agents/skills` and `~/.gemini/skills` leakage is either suppressed or blocks strict launch
- [x] Global, project and shared `~/.gemini` config is never mutated; `$HOME` is not changed
- [x] Native auth works with no credential exposure (AC08)
- [x] Reserved passthrough flags are rejected (AC12)
- [x] Opt-in native smoke test for two concurrent isolated profiles (AC06, AC07, AC14)

## Comments

- **2026-12-07:** Implemented and landed on `main` (`13f06f9`). Verified with `bun run typecheck` (0 errors), `bun test` (unit, integration, and cross-ticket adapter/inspect/doctor suites passing), and `COSPLAY_NATIVE_SMOKE=1 bun test tests/smoke/` (passing).
