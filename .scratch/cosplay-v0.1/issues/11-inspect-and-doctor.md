# 11: `inspect` + `doctor`

**What to build:** `cosplay inspect <project> [-p …] [-H …]` shows the effective resolution without launching: chosen profile and harness (and why), ordered instruction sources, skill IDs with revisions and origins, and launch diagnostics. `cosplay doctor` checks config validity, lockfile/registry consistency, detected harness versions, ambient skill sources and isolation support for each adapter present.

**Blocked by:** 07

**Status:** done

- [x] Both commands support `--json`
- [x] Secrets and env values are redacted everywhere (AC09)
- [x] Unsupported or unverified isolation is reported explicitly
- [x] `inspect` makes no writes and starts no process
- [x] `doctor` exits nonzero when it finds blocking problems

## Comments

- **2026-12-07:** Implemented and landed on `main` (`d472619`). Verified with `bun run typecheck` (0 errors) and `bun test` (unit, integration, and cross-ticket adapter/inspect/doctor suites passing).
