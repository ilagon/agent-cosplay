# Cross-Platform Compatibility (Linux, macOS, and Windows)

Status: ready-for-agent

## Problem Statement

Developers run AI coding agents across macOS, Linux, and Windows machines — often syncing one configuration across multiple operating systems or collaborating on teams with mixed OSes. Today, Cosplay only works reliably on macOS (with Linux cross-compiled but unverified and Windows unsupported):

- Installation assumes a standalone Bun-compiled POSIX binary or a Bun-only CLI entrypoint, blocking developers who want to install Cosplay globally via `npm install -g` or `bun install -g` on Node.js machines or run a native Windows executable.
- Configuration and runtime paths assume POSIX `HOME`, `~/`, and XDG conventions, failing to honor Windows `USERPROFILE`, `~\`, or `%LOCALAPPDATA%`.
- Skill integrity digests include OS-dependent POSIX executable bits and rely on OS-level symlink creation and default Git line endings, so syncing `~/.cosplay/` and `skills.lock.yaml` between macOS, Linux, and Windows produces mismatched digests or fails outright on Windows without Developer Mode.
- Harness binary lookup, `.cmd`/`.bat` wrapper execution, `EDITOR` parsing, signal forwarding, atomic directory renames, and the automated test suite all assume POSIX semantics, leaving Windows broken and Linux unverified in CI.

## Solution

Make Cosplay natively compatible across **Linux**, **macOS**, and **Windows** from the get-go — with identical fail-closed strict isolation guarantees, portable `~/.cosplay/` configuration and `skills.lock.yaml` digests, dual distribution (`npm`/`bun` global install on Node 20+ alongside standalone compiled binaries), cross-platform process/filesystem/editor/signal handling, a 3-OS CI matrix, and empirical harness isolation verification recorded per OS.

## User Stories

### Installation & Distribution

1. As a developer without Bun installed, I want to install Cosplay globally via `npm install -g` on Linux, macOS, or Windows (Node 20+), so that I can run `cosplay` without installing an extra runtime.
2. As a Bun user, I want to install Cosplay globally via `bun install -g` on Linux, macOS, or Windows, so that `cosplay` works natively with my preferred toolchain.
3. As a developer who prefers a zero-dependency executable, I want standalone compiled binaries (`cosplay` on Linux/macOS, `cosplay.exe` on Windows) for macOS (`arm64`, `x64`), glibc Linux (`x64`, `arm64`), and Windows (`x64`, plus `arm64` where supported), so that I can place one binary on `PATH` and run it immediately.
4. As a Windows developer using PowerShell, `cmd.exe`, or Git Bash, I want `cosplay` to work consistently across all three shells, so that my terminal choice does not change Cosplay's behavior.
5. As a WSL user, I want Cosplay to run natively as a standard Linux binary inside WSL without fragile cross-OS path translation, so that Linux workflows inside WSL behave identically to native Linux.
6. As a new user reading the documentation, I want OS-specific installation and `PATH` setup instructions for macOS, Linux, and Windows, so that I can get started quickly without translating POSIX shell commands by hand.

### Config, Data, & Path Resolution

7. As a Windows developer, I want Cosplay's user-authored configuration to live in `%USERPROFILE%\.cosplay` (`~/.cosplay`) — matching `~/.claude`, `~/.gemini`, and `~/.agents` — so that my config is easy to find and sync with dotfiles.
8. As a Windows developer, I want Cosplay's machine-local data (registry, compiled environments, sessions, and temporary staging files) to live in `%LOCALAPPDATA%\cosplay` by default (falling back to `~/AppData/Local/cosplay`), so that generated runtime state follows Windows conventions instead of creating `.local/share` in my home folder.
9. As a Linux or macOS developer, I want Cosplay's machine-local data to remain in `$XDG_DATA_HOME/cosplay` (defaulting to `~/.local/share/cosplay`), so that existing Unix conventions stay intact.
10. As a developer on any OS, I want an explicit `COSPLAY_DATA_DIR` environment variable that overrides the data directory with highest precedence (ahead of `XDG_DATA_HOME` and OS defaults), so that I can relocate runtime state cleanly on any platform.
11. As a Windows developer running inside Git Bash, I want Cosplay to prefer `USERPROFILE` over `HOME` (falling back to `HOME` then OS home directory), so that Cosplay inspects the exact same home directory that native Windows `claude` and `agy` binaries read.
12. As a Windows developer, I want `~\...` and `~/...` tilde paths, backslash paths, drive-letter paths (including drive-relative forms), and UNC paths to be recognized and expanded properly in CLI arguments and `projects.yaml`, so that native Windows paths never get misclassified as project aliases or remote identifiers.
13. As a developer using `cosplay inspect`, `cosplay doctor`, or `cosplay run`, I want path equality checks (such as matching `cwd` against registered projects, detecting `~` vs project Skill directories, and comparing registry paths) to handle Windows drive-letter and filename case differences accurately, so that valid paths never mismatch due to casing.
14. As a Windows developer running `cosplay inspect` or `cosplay doctor`, I want environment variable lookups (such as `Path` vs `PATH`) to work regardless of casing and redaction summaries to recognize Windows-relevant environment keys (`USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`), so that diagnostics are accurate and never accidentally redact standard system paths.

### Cross-OS Config & Skill Portability

15. As a developer who syncs `~/.cosplay/` (Profiles, `cosplay.yaml`, and `skills.lock.yaml`, excluding machine-local `projects.yaml`) between macOS, Linux, and Windows, I want the exact same Skill to produce the exact same `integrity` digest on all three OSes, so that lockfile verification and `cosplay doctor` pass everywhere without re-locking.
16. As a developer installing a Skill Package containing shell or Python scripts on Windows, I want the Skill's `integrity` digest not to diverge just because NTFS lacks POSIX execute bits, while still receiving executable-script warnings during install and preserving `+x` permissions on Linux and macOS.
17. As a Windows developer with Git's default `core.autocrlf=true`, I want `cosplay skill install` to check out Skills with exact repository line endings (`core.autocrlf=false`), so that installed Skills are byte-identical to Linux and macOS checkouts.
18. As a Windows developer without Developer Mode or administrator privileges, I want importing or installing a Skill that contains valid internal relative file symlinks to succeed without `EPERM` errors, by dereferencing those symlinks into regular copied files in the registry.
19. As a Windows developer installing a Git Skill Package when Git defaults to `core.symlinks=false`, I want Cosplay to detect Git symlink tree entries and materialize their real in-Skill target bytes (while rejecting escaping, absolute, dangling, cyclic, or directory symlinks), so that Windows never installs broken text-stub files or produces mismatched digests.
20. As a developer authoring a Profile on Windows, I want Cosplay to reject backslash separators in portable relative paths inside `profile.yaml` (`instructions` and harness config paths) with clear guidance to use forward slashes (`/`), so that synced Profiles never break when opened on Linux or macOS.
21. As a developer importing Unmanaged Skills via `cosplay skill import --global` on Windows, I want local filesystem sources in `~/.agents/.skill-lock.json` (including Windows drive-letter, backslash, `~\`, and UNC paths) to be recognized as local rather than treated as broken remote package names.
22. As a developer installing a Skill from a `file://` Git URL on Windows, Linux, or macOS, I want valid OS-native `file://` URLs to derive a clean Skill Package identifier and install reliably, with Git hooks disabled in a portable way that does not depend on POSIX `/dev/null`.

### Harness Execution, Editor, Filesystem & Signals

23. As a Windows developer with `claude` or `agy` installed as `.exe`, `.cmd`, or `.bat` on `PATH` (or pointed to via `COSPLAY_CLAUDE_BIN` / `COSPLAY_AGY_BIN` with backslashes), I want Cosplay to detect and version-check the harness reliably using Windows `PATHEXT` rules, so that `cosplay harness list`, `doctor`, `inspect`, `run`, and `as` find my installed harnesses.
24. As a Windows developer whose harness or editor is a `.cmd` or `.bat` wrapper (such as an npm-installed CLI shim), I want Cosplay to spawn it safely while preserving exact passthrough arguments without exposing shell metacharacters to command injection.
25. As a Windows developer running `cosplay profile edit`, I want `EDITOR` values containing Windows backslashes (such as `"C:\Program Files\...\code.cmd" --wait` or unquoted paths) to parse without stripping backslashes, TTY-only editor detection to recognize `.exe`/`.cmd`/`.bat` suffixes (e.g., `vim.exe`, `nvim.exe`), and missing-editor errors to show OS-appropriate examples (`code --wait`, `notepad`) without silently launching `notepad`.
26. As a Windows developer running concurrent sessions or rapid config updates, I want atomic file writes and concurrent content-addressed environment/registry publishes to survive transient Windows file-lock `EPERM`/`EACCES`/`EBUSY` errors and directory-rename races, and never abort with false-positive hardlink errors on filesystems where `ino` is `0`.
27. As a Windows developer interrupting a running harness session with Ctrl-C, I want Cosplay to stay alive while the child harness handles console `SIGINT` and finishes cleanly, record `status: "interrupted"` if the harness exits non-zero after interruption, propagate `SIGBREAK`/`SIGTERM` termination cleanly, and preserve native Windows exit codes (while keeping POSIX `128 + signum` semantics unchanged on Linux and macOS).

### Strict Isolation, Diagnostics & Empirical Verification

28. As a developer on any OS, I want Cosplay's fail-closed strict isolation policy to be identical across Linux, macOS, and Windows, so that Cosplay never silently downgrades isolation when a harness has an OS-specific leak or blocking ambient source.
29. As a developer running Cosplay on an OS/harness pair that has not yet been empirically verified (such as Linux prior to a live Linux harness spike), I want `cosplay run` to remain usable with full fail-closed ambient and reserved-flag checks, while `cosplay doctor`, `cosplay inspect`, and `cosplay harness list` explicitly warn that the OS/harness pair is empirically unverified.
30. As a Windows developer using Claude Code or Antigravity CLI, I want strict isolation on Windows empirically verified against real local binaries and recorded in the harness compatibility matrix (including native Windows auth behavior such as Windows Credential Manager / OAuth), so that I know exactly what is verified and what caveats exist on Windows.
31. As a maintainer, I want a 3-OS CI matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`) that runs typechecking, the full test suite, compiled-binary tests, and a real Node.js `npm pack` + global-install end-to-end smoke test on every change, so that cross-platform regressions are caught automatically before merge.

## Implementation Decisions

### Runtime & Packaging (ADR-0001)

- **Zero Bun-only runtime APIs in core source**: Introduce a small, shared cross-platform process execution helper built on standard Node child-process APIs and replace all Bun-only process spawning (`Bun.spawn`) across session launching, harness detection, Git execution, and profile editing. Replace `import.meta.main` in the CLI entry module with a Node- and Bun-compatible direct-execution check, and replace `Bun.stdin` usage in the test fake harness binary with standard Node stream reading.
- **Safe Windows `.cmd`/`.bat` shim spawning**: The shared process execution helper detects `.cmd` and `.bat` targets on Windows and invokes them safely through `cmd.exe` with strict argument escaping/validation so passthrough arguments cannot trigger command-shell injection, while spawning `.exe` and POSIX executables directly without a shell.
- **Dual distribution in the package manifest**:
  - Add `"engines": { "node": ">=20" }`.
  - Add a JS bundling build step producing a single ESM CLI entrypoint with a `#!/usr/bin/env node` shebang, point `"bin": { "cosplay": ... }` to that bundled entrypoint, whitelist published files via `"files"`, and hook the bundle build into `prepack`.
  - Keep `"private": true` for now so local `npm pack` + global-install verification works without prematurely enabling public npm publishing.
  - Add a Windows standalone compile script (`bun-windows-x64`, plus `arm64` if supported by Bun's compiler) alongside the existing macOS and Linux targets, and make the default build script produce the platform-appropriate binary (`cosplay` on POSIX, `cosplay.exe` on Windows).
  - Replace POSIX-only inline environment syntax in package scripts where needed so native smoke scripts work across shells.

### Cross-Platform Paths, Environment, & Redaction (ADR-0002)

- **Centralized platform path & env helpers**: Consolidate duplicated home-directory resolution, `PATH` lookup, and path-comparison helpers into a shared cross-platform path/environment module rather than repeating POSIX-only helpers across config and harness adapters.
- **Home resolution**: On Windows, prefer `USERPROFILE`, then `HOME`, then `os.homedir()`; on Linux and macOS, prefer `HOME`, then `os.homedir()`. Perform case-insensitive lookup on supplied `EnvMap` objects when reading well-known Windows variables (`PATH`/`Path`, `PATHEXT`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `COMSPEC`, `SYSTEMROOT`) so cloned plain-object env maps behave consistently on Windows.
- **Directory precedence**:
  - Config directory: `COSPLAY_CONFIG_DIR` → `~/.cosplay` (`%USERPROFILE%\.cosplay` on Windows).
  - Data directory: `COSPLAY_DATA_DIR` → `$XDG_DATA_HOME/cosplay` (when explicitly set and absolute) → `%LOCALAPPDATA%\cosplay` on Windows (falling back to `<home>/AppData/Local/cosplay`) or `~/.local/share/cosplay` on Linux/macOS.
- **Tilde & native path support**: Expand both `~/...` and `~\...` in user-path expansion. Recognize Windows drive-letter paths (including drive-relative paths like `C:foo`), backslash paths, and UNC paths as explicit filesystem paths in project resolution and global Skill import source classification.
- **Portable relative paths in `profile.yaml`**: Reject backslash (`\`) separators in `profile.yaml` relative path fields (`instructions` and harness config fragment paths) during schema/config validation with remediation instructing users to use `/`. Keep `projects.yaml` and CLI target arguments accepting native OS paths.
- **Case-normalized path comparisons on Windows**: Use a shared path-canonicalization/equality helper (case-folded on Windows, exact on POSIX) for comparing `cwd` against registered projects, excluding `~/.agents/skills` from project Skill roots, matching Git root ancestors, and checking registry lockfile membership in `doctor`.
- **Redaction updates**: Include `USERPROFILE`, `LOCALAPPDATA`, and `APPDATA` in relevant diagnostic environment keys and protect `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`, and Windows drive roots from being treated as redactable secrets.
- **Remediation & quoting helpers**: Ensure shell-quoting helpers for user-facing remediation commands avoid POSIX-only backslash doubling on Windows paths and format OS-appropriate examples.

### Portable Skill Digests, Symlink Materialization, & Filesystem Hardening (ADR-0003)

- **Skill digest format**: Remove the OS-dependent `execFlag` field from the Skill directory SHA-256 digest calculation so every regular file hashes its normalized POSIX relative path, byte length, and raw bytes identically on Linux, macOS, and Windows. Continue preserving POSIX `+x` mode bits when staging/copying files on Unix and continue cross-platform executable-script detection (via `scripts/` path, script extensions including `.ps1`/`.bat`/`.cmd`/`.sh`/etc., `#!` shebang, and Unix mode bit) for install warnings. No v0.1-dev lockfile hash migration shim is required.
- **Symlink materialization at import/install time**:
  - Continue validating and rejecting absolute, escaping, dangling, cyclic, and non-file (directory/special) symlinks inside Skills, normalizing Windows `\` separators returned by `readlink()` before lexical containment checks.
  - Dereference valid internal relative file symlinks into regular copied files during Skill inspection/staging so published immutable registry revisions and compiled environments contain **only** regular files and directories — eliminating all `fs.symlink()` calls across Skill publishing, environment compilation, and the Claude Code adapter (matching what the Antigravity adapter already does).
  - During `cosplay skill install`, inspect the checked-out Git commit tree (`git ls-tree -r`) for mode `120000` symlink entries. When Git on Windows has `core.symlinks=false` and writes a text stub instead of an OS symlink, validate the target with the exact same containment and regular-file rules and materialize the real target file's bytes, guaranteeing byte-identical digests across all OSes without Windows Developer Mode.
- **Portable Git invocation**:
  - Pass `-c core.autocrlf=false` in Git skill installs so repository line endings are preserved verbatim on Windows.
  - Replace `-c core.hooksPath=/dev/null` with an empty temporary hooks directory (created inside the install work directory) so Git hook suppression works identically on Windows, Linux, and macOS.
  - Handle Windows `file://` URLs cleanly while keeping traversal and safety validation intact.
- **Windows filesystem resilience**:
  - Add bounded retry with short backoff on transient `EPERM`/`EACCES`/`EBUSY` errors during atomic file `rename()` on Windows.
  - Treat `EPERM` and `EACCES` alongside `EEXIST`/`ENOTEMPTY`/`EISDIR` when handling concurrent directory-rename races during immutable Skill revision and compiled environment publishing (verifying the existing target's integrity before reusing it).
  - Guard `ino`/`nlink` hardlink verification checks so non-NTFS volumes reporting `ino === 0` do not trigger false-positive hardlink aborts (verify `ino !== 0` before comparing inodes, and keep `nlink > 1` checks meaningful).
  - In `init`'s create-if-missing helper, avoid failing on filesystems that reject hardlinks (`EPERM`/`ENOSYS`/`EXDEV`) by falling back cleanly to exclusive creation (`wx`).

### Binary Resolution, `EDITOR` Parsing, Signals, & Harness Verification

- **Executable resolution (`PATHEXT`)**: Replace POSIX-only `access(..., X_OK)` and bare-filename `PATH` scanning in the Claude Code and Antigravity adapters with a shared executable resolver. On Windows, honor `PATHEXT` (defaulting to `.COM;.EXE;.BAT;.CMD` when unset), handle `COSPLAY_CLAUDE_BIN` / `COSPLAY_AGY_BIN` overrides containing either `/` or `\`, and verify the resolved path is a regular file (skipping POSIX `X_OK` assumptions on Windows).
- **`EDITOR` command parsing & TTY checks**: Update editor command parsing to be platform-aware: on Windows, treat `\` as a literal path character outside quotes and preserve Windows/UNC backslashes inside double quotes (only unescaping `\"`). Strip Windows executable extensions (`.exe`, `.cmd`, `.bat`) before matching interactive TTY-only editors (`vi`, `vim`, `nvim`, `nano`, `emacs`, etc.). Keep requiring explicit `EDITOR` or `VISUAL`, with OS-appropriate hint text (`code --wait` / `notepad` on Windows vs `code --wait` / `vi` on POSIX).
- **Signal & interruption handling**:
  - On Linux and macOS, preserve existing `SIGINT`/`SIGTERM`/`SIGHUP` forwarding, session `interrupted` status, and `128 + signum` exit codes.
  - On Windows, install a `SIGINT` listener that records interruption without calling `TerminateProcess` (`child.kill()`), letting the harness handle console Ctrl-C naturally while Cosplay waits for child exit and records `status: "interrupted"` if exit code is non-zero; handle `SIGBREAK`/`SIGTERM` by terminating the child cleanly; and preserve the child's native Windows exit code instead of fabricating POSIX `128 + signum` values.
- **Per-OS empirical verification status & warnings**:
  - Track empirical verification status per `(harness, platform)` pair in the harness adapter metadata / capabilities reporting.
  - Allow launch on empirically unverified OS/harness pairs (e.g., Linux before a live Linux spike) while keeping every fail-closed ambient scan and reserved-flag check active, and emit an explicit warning (`unverified on <os>`) in `cosplay doctor`, `cosplay inspect`, and `cosplay harness list`.
  - Run empirical strict-isolation verification against locally installed Windows `claude` and `agy` binaries, fix any Windows-specific harness quirks uncovered, and update the harness compatibility matrix and user documentation with per-OS verdicts, auth notes, and Windows install/usage examples.
- **3-OS CI workflow**: Add a GitHub Actions workflow with a matrix across `ubuntu-latest`, `macos-latest`, and `windows-latest` running `tsc --noEmit`, `bun test`, compiled-binary integration checks, and a real Node.js (`node >= 20`) `npm pack` + global-install end-to-end smoke test.

## Testing Decisions

- **What makes a good test**: Tests exercise external behavior at the highest practical boundary (CLI invocation, exit codes, stdout/stderr, written config/lockfiles/manifests, compiled environments) rather than asserting on private helper structure. Cross-platform tests must never rely on POSIX-only shell shims, hardcoded `:` `PATH` separators, Unix-only `chmod` side effects, or elevated Windows symlinks to validate portable behavior.
- **Test seams & coverage**:
  1. **Primary seam — CLI process boundary**: Run `cosplay` as a black-box subprocess across all three distribution modes — source entrypoint (Bun), standalone compiled executable (`cosplay` / `cosplay.exe`), and packed npm tarball installed globally and executed under real Node.js (`node >= 20`) — using cross-platform harness shims (POSIX script + Windows `.cmd` wrapper) and preserving required Windows system env vars (`SYSTEMROOT`, `COMSPEC`, `WINDIR`) in isolated child environments.
  2. **Secondary seam — Existing unit-level module & adapter entrypoints**: Test cross-OS path resolution (`USERPROFILE` vs `HOME`, `COSPLAY_DATA_DIR`, `%LOCALAPPDATA%`, `~\`), `profile.yaml` backslash rejection, Windows `EDITOR` parsing and TTY-editor suffix stripping, `PATHEXT` binary lookup and safe `.cmd` spawning, Skill digest invariance across line endings and dereferenced symlinks (including Git `120000` entries), Windows rename-race handling, Windows env redaction, and `unverified on <os>` warnings.
  3. **Empirical seam — Opt-in native smoke suite**: Update existing native smoke tests (`COSPLAY_NATIVE_SMOKE=1`) to resolve Windows home directories (`USERPROFILE`), `PATHEXT` binaries, and `.exe` compiled outputs, and run them empirically against real `claude` and `agy` installations on Windows.
- **Test runner & prior art**: Keep `bun test` as the single automated test runner across all three OSes, refactoring existing POSIX-only unit and integration tests (following the established black-box fixture pattern in the existing integration, unit, compiled-binary, and opt-in smoke suites) so every test passes natively on Linux, macOS, and Windows, complemented by the dedicated Node.js `npm pack` + global-install smoke test in CI. Guard truly POSIX-only assertions (such as `+x` preservation and POSIX `128 + signum` signal tests) by platform while pairing them with Windows-native counterparts (such as `.cmd` shim execution, `PATHEXT` resolution, and Windows interruption/exit handling).

## Out of Scope

- Package manager distribution beyond `npm install -g` and `bun install -g` (Homebrew, Scoop, Winget, Chocolatey, Nix).
- Publishing to the public npm registry (`"private": true` remains set until a dedicated release step).
- musl / Alpine Linux binary targets or testing.
- Cross-boundary Windows↔WSL path translation or launching Windows harnesses from inside WSL (WSL runs as standard Linux).
- Codex harness support (remains deferred).
- Non-strict or degraded isolation fallback modes on any OS.
- Backward-compatibility migration shims for pre-release v0.1 Skill digest hashes.
- Migrating or duplicating the `bun:test` unit/integration suite into `node:test` or another test runner.
- Running live empirical Linux `claude`/`agy` verification without access to a Linux host with authenticated binaries (tracked as unverified in the compatibility matrix until executed there).

## Further Notes

- **Architectural Decision Records**: Key trade-offs are recorded in ADR-0001 (Node-compatible runtime & dual distribution), ADR-0002 (cross-platform config & data directory layout), and ADR-0003 (portable Skill digests & symlink materialization).
- **Windows host verification**: Because development is taking place on a Windows host, live empirical strict-isolation verification of `claude` and `agy` on Windows is part of this effort; any OS-specific harness discovery paths or quirks found during that verification must be folded into the adapters and documented in the harness compatibility matrix rather than silently worked around.
- **Git for Windows & Windows test environment nuance**: Isolated child test environments on Windows must continue passing baseline Windows system variables (`SYSTEMROOT`, `COMSPEC`, `WINDIR`, `TEMP`/`TMP`) alongside isolated `USERPROFILE`/`LOCALAPPDATA`/`PATH` so spawned `git`, `cmd.exe`, and runtime networking/crypto primitives initialize cleanly.
