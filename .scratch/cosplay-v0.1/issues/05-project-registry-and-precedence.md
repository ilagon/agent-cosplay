# 05: Project registry + resolution precedence

**What to build:** Users register projects with `project add <path> [--name <alias>]`, see them with `project list`, and launch by alias with `cosplay run <alias>`. Profile resolves as CLI > project default > global default, and harness as CLI > project default > profile default > global default. When nothing resolves, non-interactive mode errors out. Explicit path syntax (`.`, `./x`, `/x`, `~/x`) is distinguished from aliases.

**Blocked by:** 03

**Status:** done

- [x] `projects.yaml` is validated; `project add` checks the target exists and is a directory and writes atomically
- [x] `run <alias>` launches with cwd equal to the alias's real path (AC05)
- [x] Precedence is unit-tested for every level, profile and harness alike
- [x] Unknown aliases, ambiguous targets and unresolvable profile/harness give clear errors with no launch and no config mutation (AC04)
- [x] `project list` supports `--json`
- [x] No registry command ever deletes a project directory

## Comments

- **2026-12-07:** Implemented and landed on `main` (`ec7b84d`). Verified with `tsc --noEmit` (0 errors) and `bun test` (unit, integration, and cross-feature e2e suites passing).
