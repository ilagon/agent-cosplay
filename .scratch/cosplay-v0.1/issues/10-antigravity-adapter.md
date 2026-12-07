# 10: Antigravity adapter (strict, fail-closed)

**What to build:** The same as ticket 09, for Antigravity (`-H agy`), based on the evidence from ticket 02, including `agy` detection in `harness list`. If ticket 02 is a no-go, this ticket records the blocker in `docs/harness-compatibility.md` instead of shipping a simulated adapter.

**Blocked by:** 02, 07

**Status:** ready-for-agent

- [ ] Only verified mechanisms are used; `$HOME/.agents/skills` and `~/.gemini/skills` leakage is either suppressed or blocks strict launch
- [ ] Global, project and shared `~/.gemini` config is never mutated; `$HOME` is not changed
- [ ] Native auth works with no credential exposure (AC08)
- [ ] Reserved passthrough flags are rejected (AC12)
- [ ] Opt-in native smoke test for two concurrent isolated profiles (AC06, AC07, AC14)
