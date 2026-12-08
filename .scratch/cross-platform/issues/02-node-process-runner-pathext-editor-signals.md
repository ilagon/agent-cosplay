# 02: Node-compatible process runner, PATHEXT resolution, Windows EDITOR, and signal handling

**What to build:** Remove all Bun-only runtime dependencies from Cosplay's core source so the CLI, session launcher, Profile editor, Git invocation, and executable lookup run identically under both Bun and Node.js 20+ across Linux, macOS, and Windows — including Windows `PATHEXT` binary discovery, safe `.cmd`/`.bat` wrapper execution, Windows-safe `EDITOR` parsing, Windows console interruption handling, and reusable cross-platform test harness shims (per ADR-0001).

**Blocked by:** 01 (Cross-platform paths, environment resolution, config portability, and redaction)

**Status:** ready-for-agent

- [ ] Core source contains zero Bun-only runtime APIs (`Bun.spawn`, `Bun.stdin`, `import.meta.main`), using standard Node child-process, stream, and direct-execution mechanisms instead.
- [ ] Executable resolution on `PATH` honors Windows `PATHEXT` (defaulting to `.COM;.EXE;.BAT;.CMD` when unset), accepts override paths containing either `/` or `\`, verifies the target is a regular file, and avoids relying on POSIX-only `X_OK` checks on Windows.
- [ ] The shared process runner spawns `.exe` and POSIX binaries directly without a shell and spawns Windows `.cmd`/`.bat` wrappers safely through `cmd.exe` with strict argument escaping/validation that prevents shell-metacharacter injection in passthrough arguments.
- [ ] `cosplay profile edit` parses Windows `EDITOR` values without stripping literal path backslashes (including quoted paths with spaces and UNC paths), strips `.exe`/`.cmd`/`.bat` suffixes when detecting TTY-only terminal editors (`vi`, `vim`, `nvim`, `nano`, `emacs`, etc.), and continues requiring explicit `EDITOR` or `VISUAL` with OS-appropriate hint text (no silent `notepad` fallback).
- [ ] Session and editor interruption handling preserves POSIX `SIGINT`/`SIGTERM`/`SIGHUP` forwarding and `128 + signum` exit codes on Linux and macOS, while on Windows letting the child harness handle console `SIGINT` without force-killing it, recording `status: "interrupted"` on non-zero exit after interruption, terminating cleanly on `SIGBREAK`/`SIGTERM`, and preserving native Windows exit codes.
- [ ] A reusable cross-platform test helper creates runnable harness and editor shims on both POSIX and Windows (`.cmd` wrappers alongside POSIX executables) and preserves required Windows system environment variables (`SYSTEMROOT`, `COMSPEC`, `WINDIR`) in isolated child environments.
- [ ] Process runner, `EDITOR` parsing, `cosplay profile edit`, and `cosplay run` / signal integration tests pass natively on Windows, Linux, and macOS.
