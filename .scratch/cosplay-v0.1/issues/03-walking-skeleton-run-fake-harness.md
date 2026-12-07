# 03: Walking skeleton: `cosplay run <path> -p <profile> -H fake`

**What to build:** The thinnest end-to-end launch. A user with a `cosplay.yaml` and one profile (with `AGENTS.md` instructions) runs `cosplay run <path> -p <profile> -H fake`. Cosplay resolves the explicit path, loads and strictly validates the config, compiles a runtime directory holding the profile instructions, and launches an inert fake-harness executable in the real project directory. The fake harness records its args, env (redacted) and cwd for tests. This sets up the stack (TypeScript, Bun, Commander, Zod, a YAML parser, `bun:test`), the single platform-paths module (XDG data dir), the adapter contract and the session manifest.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Bun/TS project scaffolded with `bun test` passing; `--help` and `--version` work
- [x] `cosplay.yaml` and `profile.yaml` validated strictly (`schema_version: 1`); errors name the file and field; profile names reject path traversal
- [x] Leading `~` expanded explicitly with no shell expansion; relative paths resolve against the declaring file
- [x] Child launched with no shell, inheriting stdin/stdout/stderr, with cwd equal to the real requested path (AC05, path form)
- [x] Signals forwarded to the child; the child's exit status is preserved, including nonzero (AC10)
- [x] Session manifest written with schema version, session ID, timestamps, status, profile, real project path, harness ID and runtime path, and no secrets or raw env; interrupted sessions are marked as such
- [x] Launching against a clean Git fixture leaves `git status` unchanged (AC11)
- [x] Tests use temporary fixture homes, never the developer's real config

## Comments

- **2026-12-07:** Implemented and committed on `main` (`f4c3c77`). Verified with `bun test` (27 pass, 0 fail across unit and integration suites) and `./node_modules/.bin/tsc --noEmit` (0 errors).
