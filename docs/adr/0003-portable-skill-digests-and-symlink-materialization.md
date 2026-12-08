# Portable skill digests and symlink materialization

Because `~/.cosplay/` (including `skills.lock.yaml`, excluding machine-local `projects.yaml`) must be portable across Linux, macOS, and Windows, the exact same Skill must produce the same `integrity` digest and install reliably on all three OSes without Windows Developer Mode or administrator privileges. We decided to:

1. Exclude OS-dependent POSIX executable mode bits (`mode & 0o111`) from the Skill SHA-256 digest (hashing relative paths, byte lengths, and raw bytes only), while preserving `+x` on POSIX copies and keeping cross-platform script detection for install warnings.
2. Force `-c core.autocrlf=false` during Git skill installs so checkouts on Windows preserve repository line endings byte-for-byte.
3. Dereference valid internal relative file symlinks into regular copied files at import/install time (including resolving Git `120000` symlink blobs when `core.symlinks=false` on Windows), while continuing to reject absolute, escaping, dangling, cyclic, and directory symlinks.

## Considered Options

- **Include POSIX executable bits in the digest**: NTFS lacks POSIX execute bits, so any Skill with an executable script hashes differently on Windows than on Linux/macOS and breaks shared `skills.lock.yaml` verification.
- **Preserve symlinks in the registry and compiled environments**: `fs.symlink()` fails with `EPERM` on Windows without Developer Mode or elevation, Git defaults to `core.symlinks=false` (writing text stubs), and `agy` already skips symlinks inside `.agents/skills/`.
- **Reject all symlinks inside Skills**: Simpler, but breaks legitimate upstream Git skill repositories that use internal relative file symlinks.

## Consequences

- The immutable registry and compiled environments contain only regular files and directories, eliminating OS symlink creation failures across every harness adapter.
- Relative paths inside portable `profile.yaml` (`instructions`, `harnesses.<id>.config`) require forward slashes (`/`) and reject backslashes (`\`) so configs edited on Windows stay valid on Linux and macOS.
