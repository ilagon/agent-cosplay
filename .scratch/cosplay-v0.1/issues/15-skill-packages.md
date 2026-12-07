# 15: Skill packages: group, enable and pick

**What to build:** Skills are grouped into skill packages (see `GLOSSARY.md`) so a user can add a whole package to a profile or pick individual skills from it. The package ID is the qualified skill ID minus its last segment; local imports with no known source belong to `local`. Enabling a package writes its current member skill IDs into the profile; the profile never stores a package reference. Source: handover §8 "Skill packages and global skills".

**Blocked by:** 06, 08

**Status:** ready-for-agent

- [ ] `skill list` groups by package; `--json` includes a `package` field per skill
- [ ] `skill enable/disable <x> -p <profile>` resolves `<x>` as exact skill ID, then exact package ID, then unambiguous short name; ambiguity fails listing candidates, with no write
- [ ] Enabling a package adds each member skill ID (already-enabled ones are no-ops); disabling a package removes each member; enable-package then disable-one leaves the rest enabled
- [ ] `profile create` in a TTY offers a Clack picker: tick a whole package or open it to tick individual skills; result is identical to the equivalent `skill enable` calls; cancel writes nothing
- [ ] Non-TTY `profile create` never prompts
