# 06: 3-OS GitHub Actions CI matrix

**What to build:** Add an automated continuous integration workflow running across Linux, macOS, and Windows so every push and pull request verifies TypeScript compilation, the full `bun test` suite, standalone compiled binaries, and the real Node.js `npm pack` + global-install end-to-end smoke test on all three operating systems.

**Blocked by:** 05 (Dual distribution (npm/bun global Node CLI + Windows standalone binary) and install docs)

**Status:** ready-for-agent

- [ ] A GitHub Actions CI workflow runs on pushes and pull requests across a 3-OS matrix: `ubuntu-latest`, `macos-latest`, and `windows-latest`.
- [ ] Each OS job installs both Bun and Node.js 20+ and runs typechecking, the full `bun test` unit and integration suite, standalone compiled-binary verification (`cosplay` / `cosplay.exe`), and the real Node.js `npm pack` + global-install smoke test.
- [ ] Workflow steps use shell-portable commands so all jobs execute cleanly without POSIX-only assumptions on `windows-latest`.
- [ ] CI fails fast or surfaces clear per-OS diagnostics whenever a regression breaks any of the three operating systems or either distribution runtime (Bun compiled binary or Node.js npm package).
