# 05: Dual distribution (npm/bun global Node CLI + Windows standalone binary) and install docs

**What to build:** Package Cosplay for both `npm install -g` / `bun install -g` (bundled Node 20+ ESM CLI) and standalone compiled executables (`cosplay` on Linux/macOS, `cosplay.exe` on Windows), verify both distributions end-to-end on the host OS, and update user documentation with clear per-OS installation, `PATH`, and environment variable guidance (per ADR-0001 and ADR-0002).

**Blocked by:** 02 (Node-compatible process runner, PATHEXT resolution, Windows EDITOR, and signal handling), 04 (Cross-platform Claude Code & Antigravity CLI adapters and unverified-OS warnings)

**Status:** ready-for-agent

- [ ] The package manifest declares `"engines": { "node": ">=20" }`, bundles a self-contained ESM CLI entrypoint with a `#!/usr/bin/env node` shebang, points `"bin": { "cosplay": ... }` at that bundle, whitelists published artifacts via `"files"`, hooks bundle generation into `prepack`, and keeps `"private": true`.
- [ ] Standalone compile scripts include a Windows target producing `cosplay.exe` (and `arm64` if supported by Bun's compiler), and the default local build script outputs the native platform executable (`cosplay` on Linux/macOS, `cosplay.exe` on Windows).
- [ ] Compiled-binary integration tests resolve the `.exe` suffix on Windows and pass end-to-end on Linux, macOS, and Windows.
- [ ] An automated end-to-end Node.js distribution smoke test packs the npm tarball (`npm pack`), installs it globally into a temporary prefix under real Node.js (`node >= 20`), and verifies `cosplay --version`, `init`, `profile create`, `skill import`, `skill enable`, `project add`, `inspect`, `doctor`, `harness list`, and `run` (with a cross-platform shim harness) execute cleanly under Node without Bun on the runtime path.
- [ ] User documentation covers installation via `npm install -g`, `bun install -g`, and standalone binaries (`cosplay` / `cosplay.exe`) with OS-specific `PATH` setup instructions, documents `%USERPROFILE%\.cosplay`, `%LOCALAPPDATA%\cosplay`, and `COSPLAY_DATA_DIR`, and includes cross-shell development commands.
