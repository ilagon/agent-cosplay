# 09: Claude Code adapter (strict, fail-closed) + `harness list`

**What to build:** `cosplay run <project> -H claude` launches the real Claude Code interactively in the project with exactly the selected profile's instructions and skills, using only the mechanisms ticket 01 verified. The adapter enumerates ambient skill sources and refuses a strict launch when unselected user-managed skills can't be suppressed. It owns its native flags and env vars and rejects reserved passthrough flags (home/config/cwd/instruction options). `cosplay harness list` detects installed supported harnesses and their versions.

**Blocked by:** 01, 07

**Status:** ready-for-agent

- [ ] Only mechanisms evidenced in `docs/harness-compatibility.md` are used; nothing is simulated
- [ ] Strict launch is blocked with an explicit diagnostic when isolation can't be established
- [ ] Global or project config is never renamed, swapped or mutated, and `$HOME` is not changed
- [ ] Native auth works through the verified mechanism; no credentials are read, copied or logged (AC08)
- [ ] Reserved passthrough flags are rejected (AC12, flags half); other args after `--` are passed through untouched
- [ ] Opt-in native smoke test reproduces the two-concurrent-profile isolation check (AC06, AC07, AC14)
- [ ] `harness list` supports `--json`
