# 17: Profile-aware session resume

**What to build:** Decide whether Cosplay should offer a profile-aware resume, and if so build `cosplay resume <session>`. Today both adapters reject the native resume flags (Claude `--resume`/`-r`, `--continue`/`-c`; agy `--continue`/`-c`, `--conversation`, `--resume`/`-r`), so v0.1 has no isolated resume path. The README documents this limitation (section "Resuming sessions"). Source: `docs/harness-compatibility.md` § Resume, which found that Claude resume flags are not stored with the session, so resuming with another profile's flags (or none) replays the old instructions with the wrong skill inventory.

**Blocked by:** none

**Status:** needs-triage

## Decision needed

1. **Build it.** Each session manifest already records profile, snapshot hash, environment path and runtime path. `cosplay resume <cosplay-session-id>` would reload the manifest, refuse if the profile's current snapshot differs (or offer to resume against the original, retained environment), and relaunch with the same isolation flags plus the native resume argument.
   - Claude: the native session ID must be known up front. Candidate: pass `--session-id <cosplay session UUID>` at launch, then `--resume <same UUID>` on resume. Needs a spike to confirm the flag's behavior with `--setting-sources`/`--plugin-dir`.
   - agy: `--conversation <id>` against the retained `<runtime>/agy-env`. The conversation ID has to be captured (agy logs, or `~/.gemini/antigravity-cli/cache/last_conversations.json`, which is per workspace and not per profile).
2. **Leave it out of v0.1.** Keep rejecting the flags and keep the README limitation.

Either way, in-session `/resume` cannot be blocked by launch flags and still lists other profiles' conversations. That should stay documented.

- [ ] Decision recorded here
- [ ] If building: spike Claude `--session-id` + `--resume` under Cosplay's isolation flags
- [ ] If building: `cosplay resume` refuses cross-profile and snapshot-mismatched resumes with remediation

## Comments

- **2026-12-08:** Opened from the code review. The README previously claimed "native resume keeps working", which contradicted the reserved-flag checks; the docs now describe the actual behavior.
