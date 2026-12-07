# 06: Local skill import → immutable registry + lockfile

**What to build:** `cosplay skill import <path>` copies a complete existing skill directory into the immutable registry under a qualified ID, pins it in `skills.lock.yaml` with provenance and an integrity digest, and leaves the source untouched. `cosplay skill list` shows the registry and which profiles use each skill. Importing never enables a skill.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] `SKILL.md` and its frontmatter are validated; the whole directory (references, scripts, assets) is preserved
- [ ] Escaping symlinks, unsafe paths and duplicate visible names are rejected with no writes outside owned paths (AC12, path half)
- [ ] Deterministic content digest; registry revisions are published atomically and never mutated in place
- [ ] Lockfile updated atomically; an interrupted import leaves the previous config valid
- [ ] The skill is stored once and no profile is enabled implicitly (AC02)
- [ ] Presence of executable scripts is shown before import
- [ ] `skill list` supports `--json` and an optional profile filter
