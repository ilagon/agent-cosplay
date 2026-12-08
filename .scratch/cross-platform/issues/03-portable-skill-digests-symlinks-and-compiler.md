# 03: Portable Skill digests, symlink materialization, and cross-OS Skill install/import/compile

**What to build:** Ensure that installing, importing, locking, verifying, and compiling any Skill or Skill Package produces byte-identical `integrity` digests across Linux, macOS, and Windows without requiring Windows Developer Mode or administrator privileges, and that concurrent registry and compiled-environment publishes work reliably on Windows filesystems (per ADR-0003).

**Blocked by:** 01 (Cross-platform paths, environment resolution, config portability, and redaction), 02 (Node-compatible process runner, PATHEXT resolution, Windows EDITOR, and signal handling)

**Status:** ready-for-agent

- [ ] Skill directory SHA-256 `integrity` digests hash normalized POSIX relative paths, byte lengths, and raw file bytes without the OS-dependent POSIX executable bit, producing identical digests for the same Skill across Windows, Linux, and macOS.
- [ ] Copying and staging Skills still preserves `+x` permissions on POSIX and continues reporting executable-script install warnings across all OSes (using `scripts/` paths, script file extensions, `#!` shebangs, and Unix mode bits).
- [ ] Valid internal relative file symlinks inside Skills (handling both `/` and `\` target separators on Windows) are dereferenced into regular copied files during import/install so immutable registry revisions and compiled environments contain only regular files and directories with zero `fs.symlink()` calls, while absolute, escaping, dangling, cyclic, and directory/special symlinks are still rejected.
- [ ] `cosplay skill install` forces `-c core.autocrlf=false` so Git checkouts preserve repository line endings verbatim on Windows, disables Git hooks using an empty temporary hooks directory instead of `/dev/null`, and inspects Git tree mode `120000` entries so symlinks checked out as text stubs under `core.symlinks=false` on Windows are validated and materialized to their real target file bytes.
- [ ] `cosplay skill install` supports OS-native `file://` Git URLs on Windows, Linux, and macOS with existing traversal protections intact.
- [ ] `cosplay skill import --global` classifies Windows local paths (drive letters, backslashes, `~\`, UNC paths) in `~/.agents/.skill-lock.json` as local sources rather than invalid remote packages.
- [ ] Concurrent immutable registry revision and compiled environment publishes treat Windows `EPERM`/`EACCES` directory-rename conflicts identically to POSIX `EEXIST`/`ENOTEMPTY`/`EISDIR` (verifying target integrity before reusing), and hardlink verification guards against filesystems reporting `ino === 0`.
- [ ] User-facing remediation hints format Windows paths cleanly without POSIX-only backslash doubling.
- [ ] All Skill validation, digest, local import, global import, Git install, lockfile, Skill Package, and environment compiler unit and integration tests pass natively on Windows, Linux, and macOS.
