# 06: 3-OS GitHub Actions CI matrix

**What to build:** Add an automated continuous integration workflow running across Linux, macOS, and Windows so every push and pull request verifies TypeScript compilation, the full `bun test` suite, standalone compiled binaries, and the real Node.js `npm pack` + global-install end-to-end smoke test on all three operating systems.

**Blocked by:** 05 (Dual distribution (npm/bun global Node CLI + Windows standalone binary) and install docs)

**Status:** done

- [x] A GitHub Actions CI workflow runs on pushes and pull requests across a 3-OS matrix: `ubuntu-latest`, `macos-latest`, and `windows-latest`.
- [x] Each OS job installs both Bun and Node.js 20+ and runs typechecking, the full `bun test` unit and integration suite, standalone compiled-binary verification (`cosplay` / `cosplay.exe`), and the real Node.js `npm pack` + global-install smoke test.
- [x] Workflow steps use shell-portable commands so all jobs execute cleanly without POSIX-only assumptions on `windows-latest`.
- [x] CI fails fast or surfaces clear per-OS diagnostics whenever a regression breaks any of the three operating systems or either distribution runtime (Bun compiled binary or Node.js npm package).

## Comments

- **2026-12-08:** Added `.github/workflows/ci.yml` (push & pull_request triggers, `permissions: { contents: read }`, concurrency cancellation, 3-OS matrix across `ubuntu-latest`, `macos-latest`, and `windows-latest` with `fail-fast: false`, `oven-sh/setup-bun@v2`, `actions/setup-node@v4` Node 22, `bun install --frozen-lockfile`, `bun x tsc --noEmit`, `bun test`, `bun run build` + per-OS `${{ matrix.binary }} --version`, and `node scripts/smoke-node-dist.mjs`, all shell-portable across `bash` and `pwsh`) and `tests/unit/ci-workflow.test.ts`. Merged commit `da03f3b` onto `ilagon/cross-platform` and verified with `bun x tsc --noEmit` (0 errors) and `bun test tests/unit/ci-workflow.test.ts tests/unit/packaging.test.ts` (10 pass, 0 fail, 158 expect() calls).
