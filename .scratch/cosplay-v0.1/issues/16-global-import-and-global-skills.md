# 16: Import native global skills + Cosplay global skills

**What to build:** `cosplay skill import --global` imports every skill in `~/.agents/skills` into the registry, using skills.sh's `~/.agents/.skill-lock.json` (when present) to assign each to its source skill package; skills without an entry go to `local`. It then prints a report of native global folders now safe to remove. Cosplay never deletes them. Separately, a `skills:` list in `cosplay.yaml` defines global skills that the resolver adds to every profile, with no per-profile opt-out. Source: handover §8 "Skill packages and global skills".

**Blocked by:** 15

**Status:** ready-for-agent

- [ ] Import is non-destructive: `~/.agents/skills` and `.skill-lock.json` are byte-identical afterwards
- [ ] Lock-file sources map to package IDs (e.g. `mattpocock/skills`); missing or unreadable lock file falls back to `local` with a warning, not a failure
- [ ] Re-running import is idempotent: already-registered skills with matching digests are skipped
- [ ] Removal report lists each imported folder and its registry ID; `--json` supported
- [ ] Global skills from `cosplay.yaml` appear in every profile's resolved set and in `inspect` with their origin; a missing global skill fails like any missing skill (AC04)
- [ ] Native global skill folders remain unmanaged skills: `doctor`/`inspect` report them and strict mode treats them as leaks
