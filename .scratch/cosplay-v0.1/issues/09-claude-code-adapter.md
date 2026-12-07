# 09: Claude Code adapter (strict, fail-closed) + `harness list`

**What to build:** `cosplay run <project> -H claude` launches the real Claude Code interactively in the project with exactly the selected profile's instructions and skills, using only the mechanisms ticket 01 verified. The adapter enumerates ambient skill sources and refuses a strict launch when unselected user-managed skills can't be suppressed. It owns its native flags and env vars and rejects reserved passthrough flags (home/config/cwd/instruction options). `cosplay harness list` detects installed supported harnesses and their versions.

**Blocked by:** 01, 07

**Status:** done

- [x] Only mechanisms evidenced in `docs/harness-compatibility.md` are used; nothing is simulated
- [x] Strict launch is blocked with an explicit diagnostic when isolation can't be established
- [x] Global or project config is never renamed, swapped or mutated, and `$HOME` is not changed
- [x] Native auth works through the verified mechanism; no credentials are read, copied or logged (AC08)
- [x] Reserved passthrough flags are rejected (AC12, flags half); other args after `--` are passed through untouched
- [x] Opt-in native smoke test reproduces the two-concurrent-profile isolation check (AC06, AC07, AC14)
- [x] `harness list` supports `--json`

## Comments

- **2026-12-07:** Implemented and landed on `main` (`59fe1ce`). Verified with `bun run typecheck` (0 errors), `bun test` (unit, integration, and cross-ticket adapter/inspect/doctor suites passing), and `COSPLAY_NATIVE_SMOKE=1 bun test tests/smoke/` (passing).
