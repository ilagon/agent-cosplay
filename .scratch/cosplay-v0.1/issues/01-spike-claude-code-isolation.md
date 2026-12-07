# 01: Spike: Claude Code profile isolation

**What to build:** Versioned, reproducible evidence of whether Claude Code can run two concurrent Cosplay profiles with strict skill and instruction isolation while keeping native authentication, the real project cwd and project-native instructions working. Candidate mechanisms (`CLAUDE_CONFIG_DIR`, generated `CLAUDE.md`, native settings, directory flags) are hypotheses to verify against the installed version and current official docs. Source: handover §9 and M0.

**Blocked by:** None (can start immediately)

**Status:** ready-for-human

- [x] Installed Claude Code version and platform recorded
- [x] Disposable fixture: baseline global skill, two unique profile skills, two profile instruction markers, clean fixture project with native instructions
- [x] Both profiles launched concurrently; neither discovers the other's skill or the baseline global user skill, verified through deterministic inventory/config inspection (an LLM answer alone does not count)
- [x] Profile instructions load; real cwd and project-native instructions still work; exiting one session does not affect the other
- [x] Auth works through a supported native mechanism with no secrets printed or copied; any need for a separate login is flagged for owner approval
- [x] Each source category (global, profile, project, plugin, bundled) is documented as suppressible or not
- [x] Interruption, cleanup and native resume behaviour documented
- [x] Findings and a go/no-go on strict mode written to `docs/harness-compatibility.md`; where docs and observations conflict, both are recorded

**Result (2026-12-07):** GO via `--setting-sources project,local` + `--plugin-dir` + `--append-system-prompt-file` + auto memory off. Evidence in `docs/harness-compatibility.md`; reproduce with `spikes/01-claude-code/run.sh`. Interactive check inside Orca also done (2026-12-07): `/skills` isolation, Ctrl-C independence, Orca agent status and statusLine via `--settings`. Not yet done interactively: `/resume` (covered in print mode).
