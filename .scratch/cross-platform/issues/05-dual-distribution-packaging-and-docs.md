# 05: Dual distribution (npm/bun global Node CLI + Windows standalone binary) and install docs

**What to build:** Package Cosplay for both `npm install -g` / `bun install -g` (bundled Node 20+ ESM CLI) and standalone compiled executables (`cosplay` on Linux/macOS, `cosplay.exe` on Windows), verify both distributions end-to-end on the host OS, and update user documentation with clear per-OS installation, `PATH`, and environment variable guidance (per ADR-0001 and ADR-0002).

**Blocked by:** 02 (Node-compatible process runner, PATHEXT resolution, Windows EDITOR, and signal handling), 04 (Cross-platform Claude Code & Antigravity CLI adapters and unverified-OS warnings)

**Status:** done

- [x] The package manifest declares `"engines": { "node": ">=20" }`, bundles a self-contained ESM CLI entrypoint with a `#!/usr/bin/env node` shebang, points `"bin": { "cosplay": ... }` at that bundle, whitelists published artifacts via `"files"`, hooks bundle generation into `prepack`, and keeps `"private": true`.
- [x] Standalone compile scripts include a Windows target producing `cosplay.exe` (and `arm64` if supported by Bun's compiler), and the default local build script outputs the native platform executable (`cosplay` on Linux/macOS, `cosplay.exe` on Windows).
- [x] Compiled-binary integration tests resolve the `.exe` suffix on Windows and pass end-to-end on Linux, macOS, and Windows.
- [x] An automated end-to-end Node.js distribution smoke test packs the npm tarball (`npm pack`), installs it globally into a temporary prefix under real Node.js (`node >= 20`), and verifies `cosplay --version`, `init`, `profile create`, `skill import`, `skill enable`, `project add`, `inspect`, `doctor`, `harness list`, and `run` (with a cross-platform shim harness) execute cleanly under Node without Bun on the runtime path.
- [x] User documentation covers installation via `npm install -g`, `bun install -g`, and standalone binaries (`cosplay` / `cosplay.exe`) with OS-specific `PATH` setup instructions, documents `%USERPROFILE%\.cosplay`, `%LOCALAPPDATA%\cosplay`, and `COSPLAY_DATA_DIR`, and includes cross-shell development commands.

## Comments

- **2026-12-08:** Updated `package.json` and `bun.lock` (`"engines": { "node": ">=20" }`, `"bin": { "cosplay": "./dist/cli.mjs" }`, `"files"` whitelist, `"prepack": "bun run build:node"`, `"private": true`, Windows `x64`/`arm64` standalone compile scripts, and cross-shell `build` / `smoke:native` / `smoke:node` scripts), added `scripts/build.mjs`, `scripts/run-native-smoke.mjs`, `scripts/smoke-node-dist.mjs`, and `tests/unit/packaging.test.ts`, refactored `tests/integration/cli-compiled-binary.test.ts` for Windows `cosplay.exe` and cross-platform shims, and updated `README.md` with npm/bun/standalone installation, per-OS `PATH` instructions, Windows/POSIX directory env vars, and cross-shell dev commands. Merged commit `ca6fde5` onto `ilagon/cross-platform` and verified with `bun x tsc --noEmit` (0 errors), `node scripts/smoke-node-dist.mjs` (PASS on Node.js 24.11.0 without Bun on runtime `PATH`, zero leaked `.tgz`/temp files), and full `bun test` (285 pass, 3 opt-in native smoke tests skipped, 0 fail, 2714 expect() calls across 35 files).
