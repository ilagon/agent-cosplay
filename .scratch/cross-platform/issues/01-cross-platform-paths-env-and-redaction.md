# 01: Cross-platform paths, environment resolution, config portability, and redaction

**What to build:** Make Cosplay resolve user configuration, machine-local data, home directories, native Windows paths, portable Profile paths, diagnostic redaction, and atomic file writes consistently across Linux, macOS, and Windows so users can configure and inspect Cosplay reliably on any OS and sync `~/.cosplay/` across machines without path errors (per ADR-0002 and ADR-0003).

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Config directory resolves to `COSPLAY_CONFIG_DIR` when set, otherwise `~/.cosplay` (`%USERPROFILE%\.cosplay` on Windows) across Linux, macOS, and Windows.
- [x] Data directory resolves in precedence order: `COSPLAY_DATA_DIR`, then `$XDG_DATA_HOME/cosplay` (when explicitly set and absolute), then `%LOCALAPPDATA%\cosplay` on Windows (falling back to `<home>/AppData/Local/cosplay`) or `~/.local/share/cosplay` on Linux and macOS.
- [x] Home directory resolution on Windows prefers `USERPROFILE`, then `HOME`, then the OS home directory; on Linux and macOS it prefers `HOME`, then the OS home directory.
- [x] Environment variable lookup on supplied environment maps handles Windows case-insensitive variable names (such as `Path` vs `PATH`, `PATHEXT`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `COMSPEC`, `SYSTEMROOT`).
- [x] User-path expansion expands both `~/...` and `~\...`, and project-target resolution recognizes Windows drive-letter paths (including drive-relative paths), backslash paths, and UNC paths as explicit filesystem paths rather than project aliases.
- [x] Relative paths in portable `profile.yaml` fields (`instructions` and harness config fragment paths) reject backslash (`\`) separators with an actionable error instructing users to use `/`, while machine-local `projects.yaml` and CLI arguments continue accepting native OS paths.
- [x] Path equality comparisons (matching `cwd` to registered projects, deduplicating/checking registry paths, and comparing ancestor directories) normalize case on Windows while staying exact on POSIX.
- [x] Diagnostic environment summaries include `USERPROFILE`, `LOCALAPPDATA`, and `APPDATA`, and redaction protects standard Windows system/user directory paths (`USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`, drive roots) from being mistakenly treated as secrets.
- [x] Atomic file writes retry boundedly on transient Windows `EPERM`/`EACCES`/`EBUSY` rename errors, and `cosplay init` create-if-missing falls back cleanly to exclusive file creation when a filesystem does not support hardlinks.
- [x] All config, path, init, project, and redaction unit and integration tests pass natively on Windows, Linux, and macOS (including cross-OS unit checks for both Windows and POSIX rules).

## Comments

- **2026-12-08:** Implemented centralized cross-platform path/env helpers in `src/config/platform.ts`, updated config/data/home resolution in `src/config/paths.ts`, added `PortableProfilePathSchema` forward-slash validation in `src/config/schemas.ts`, expanded explicit Windows/UNC path handling and case-normalized path comparisons across `src/runtime/resolve.ts`, `src/cli/interactive.ts`, `src/commands/profile.ts`, `src/runtime/doctor.ts`, `src/harnesses/agy.ts`, `src/harnesses/claude.ts`, and `src/skills/resolve.ts`, extended Windows env summary and path redaction protection in `src/diagnostics/redaction.ts`, added bounded transient Windows rename retries in `src/config/atomic.ts`, and added `wx` exclusive creation fallback in `src/commands/init.ts`. Merged commits `5316cbe` and `338c0d3` onto `ilagon/cross-platform` and verified with `bun x tsc --noEmit` (0 errors) and `bun test tests/unit/platform.test.ts tests/unit/config.test.ts tests/unit/init-profile.test.ts tests/unit/projects-precedence.test.ts tests/unit/inspect-doctor.test.ts tests/integration/cli-init-profile.test.ts tests/integration/cli-projects.test.ts tests/integration/cli-inspect-doctor.test.ts` (101 pass, 0 fail, 709 expect() calls across 8 files).
