# 04: `init` + `profile list/create/edit`

**What to build:** A new user runs `cosplay init` to get the config skeleton (`cosplay.yaml`, optional common `AGENTS.md`, `profiles/`, `projects.example.yaml`, `.gitignore` excluding `projects.yaml`). They then manage profiles with `profile list`, `profile create <name>` (scaffolds `profile.yaml` + `AGENTS.md`) and `profile edit <name>` (opens it in `$EDITOR`).

**Blocked by:** 03

**Status:** done

- [x] Running `init` twice creates missing files only; existing user files are byte-identical afterwards (AC01)
- [x] All writes are atomic
- [x] `profile create` refuses existing names and invalid or traversal names
- [x] `profile list` supports `--json`
- [x] Non-interactive failures exit nonzero with actionable stderr

## Comments

- **2026-12-07:** Implemented and landed on `main` (`2845825`). Verified with `tsc --noEmit` (0 errors) and `bun test` (unit, integration, and cross-feature e2e suites passing).
