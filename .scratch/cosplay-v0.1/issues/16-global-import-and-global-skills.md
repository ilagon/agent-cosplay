# 16: Import native global skills + Cosplay global skills

**What to build:** `cosplay skill import --global` imports every skill in `~/.agents/skills` into the registry, using skills.sh's `~/.agents/.skill-lock.json` (when present) to assign each to its source skill package; skills without an entry go to `local`. It then prints a report of native global folders now safe to remove. Cosplay never deletes them. Separately, a `skills:` list in `cosplay.yaml` defines global skills that the resolver adds to every profile, with no per-profile opt-out. Source: handover §8 "Skill packages and global skills".

**Blocked by:** 15

**Status:** done

- [x] Import is non-destructive: `~/.agents/skills` and `.skill-lock.json` are byte-identical afterwards
- [x] Lock-file sources map to package IDs (e.g. `mattpocock/skills`); missing or unreadable lock file falls back to `local` with a warning, not a failure
- [x] Re-running import is idempotent: already-registered skills with matching digests are skipped
- [x] Removal report lists each imported folder and its registry ID; `--json` supported
- [x] Global skills from `cosplay.yaml` appear in every profile's resolved set and in `inspect` with their origin; a missing global skill fails like any missing skill (AC04)
- [x] Native global skill folders remain unmanaged skills: `doctor`/`inspect` report them and strict mode treats them as leaks

## Comments

- **2026-12-08:** Implemented `importGlobalSkills` in `src/skills/import-global.ts`, wired `cosplay skill import --global [--json]` with removal reporting in `src/commands/skill.ts`, updated `README.md`, and verified global skills resolution (`cosplay.yaml` `skills:`) plus post-import unmanaged skill reporting and strict-mode leak suppression across `resolveProfileSkills`, `inspectSession`, `runDoctor`, `AntigravityAdapter`, and `ClaudeCodeAdapter`. Verified with `tests/unit/global-import-and-skills.test.ts` (5 pass), `tests/integration/cli-global-import-and-skills.test.ts` (4 pass), `bun run typecheck` (0 errors), and the full `bun test` suite (224 pass, 3 opt-in native smoke tests skipped, 0 fail).
