# 04: `init` + `profile list/create/edit`

**What to build:** A new user runs `cosplay init` to get the config skeleton (`cosplay.yaml`, optional common `AGENTS.md`, `profiles/`, `projects.example.yaml`, `.gitignore` excluding `projects.yaml`). They then manage profiles with `profile list`, `profile create <name>` (scaffolds `profile.yaml` + `AGENTS.md`) and `profile edit <name>` (opens it in `$EDITOR`).

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Running `init` twice creates missing files only; existing user files are byte-identical afterwards (AC01)
- [ ] All writes are atomic
- [ ] `profile create` refuses existing names and invalid or traversal names
- [ ] `profile list` supports `--json`
- [ ] Non-interactive failures exit nonzero with actionable stderr
