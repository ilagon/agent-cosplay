# 01: Cross-platform paths, environment resolution, config portability, and redaction

**What to build:** Make Cosplay resolve user configuration, machine-local data, home directories, native Windows paths, portable Profile paths, diagnostic redaction, and atomic file writes consistently across Linux, macOS, and Windows so users can configure and inspect Cosplay reliably on any OS and sync `~/.cosplay/` across machines without path errors (per ADR-0002 and ADR-0003).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Config directory resolves to `COSPLAY_CONFIG_DIR` when set, otherwise `~/.cosplay` (`%USERPROFILE%\.cosplay` on Windows) across Linux, macOS, and Windows.
- [ ] Data directory resolves in precedence order: `COSPLAY_DATA_DIR`, then `$XDG_DATA_HOME/cosplay` (when explicitly set and absolute), then `%LOCALAPPDATA%\cosplay` on Windows (falling back to `<home>/AppData/Local/cosplay`) or `~/.local/share/cosplay` on Linux and macOS.
- [ ] Home directory resolution on Windows prefers `USERPROFILE`, then `HOME`, then the OS home directory; on Linux and macOS it prefers `HOME`, then the OS home directory.
- [ ] Environment variable lookup on supplied environment maps handles Windows case-insensitive variable names (such as `Path` vs `PATH`, `PATHEXT`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `COMSPEC`, `SYSTEMROOT`).
- [ ] User-path expansion expands both `~/...` and `~\...`, and project-target resolution recognizes Windows drive-letter paths (including drive-relative paths), backslash paths, and UNC paths as explicit filesystem paths rather than project aliases.
- [ ] Relative paths in portable `profile.yaml` fields (`instructions` and harness config fragment paths) reject backslash (`\`) separators with an actionable error instructing users to use `/`, while machine-local `projects.yaml` and CLI arguments continue accepting native OS paths.
- [ ] Path equality comparisons (matching `cwd` to registered projects, deduplicating/checking registry paths, and comparing ancestor directories) normalize case on Windows while staying exact on POSIX.
- [ ] Diagnostic environment summaries include `USERPROFILE`, `LOCALAPPDATA`, and `APPDATA`, and redaction protects standard Windows system/user directory paths (`USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`, drive roots) from being mistakenly treated as secrets.
- [ ] Atomic file writes retry boundedly on transient Windows `EPERM`/`EACCES`/`EBUSY` rename errors, and `cosplay init` create-if-missing falls back cleanly to exclusive file creation when a filesystem does not support hardlinks.
- [ ] All config, path, init, project, and redaction unit and integration tests pass natively on Windows, Linux, and macOS (including cross-OS unit checks for both Windows and POSIX rules).
