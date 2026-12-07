# 02: Spike: Antigravity profile isolation

**What to build:** The same versioned isolation evidence as ticket 01, for the Antigravity CLI (`agy`). Candidate mechanisms: relocating its native config/state directory (currently `~/.gemini/antigravity-cli`), generated `AGENTS.md`/`GEMINI.md`, native config and skill controls. All are hypotheses to verify against the installed version and current docs. Must cover discovery of `$HOME/.agents/skills`, `~/.gemini/skills`, state shared with the Antigravity IDE and Gemini CLI under `~/.gemini`, project skills, bundled skills, auth and resume. Codex is deferred (no subscription). Source: handover §9 and M0.

**Blocked by:** None (can start immediately)

**Status:** ready-for-human

- [x] Installed `agy` version and platform recorded
- [x] Same fixture and concurrent two-profile test as ticket 01, verified through deterministic inspection
- [x] `$HOME/.agents/skills`, `~/.gemini/skills`, project-skill and bundled-skill discovery documented as suppressible or not
- [x] Whether a profile session reads or writes state shared with the Antigravity IDE or Gemini CLI is documented
- [x] Auth works through a supported native mechanism with no credential copying; a separate-login requirement is flagged for owner approval
- [x] Interruption, cleanup and resume behaviour documented
- [x] Findings and a go/no-go on strict mode written to `docs/harness-compatibility.md`

## Comments

- **2026-12-07:** Completed feasibility spike against `agy 1.5.25` on macOS `27.0.1` (`arm64`). Verdict: **Conditional Go (fail-closed)** on strict mode via `--add-dir <env-dir>` + generated `.agents/{skills,plugins,rules}.json` and `AGENTS.md`, keeping native macOS Keychain auth intact with no separate login and no `$HOME` mutation. Evidence written to `docs/harness-compatibility.md`; reproduce with `spikes/02-antigravity/run.py`. Remaining human check: interactive TTY sessions (all automated evidence is print and `stream-json` mode).
