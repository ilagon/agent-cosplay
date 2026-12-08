# Node-compatible runtime and dual distribution

Cosplay is developed and tested with Bun, but must support `npm install -g` and `bun install -g` alongside standalone compiled executables across Linux, macOS, and Windows. We decided to keep `src/` free of Bun-only runtime APIs (using standard `node:*` modules such as `node:child_process`) and ship a bundled Node 20+ ESM entrypoint (`dist/cli.mjs` with `#!/usr/bin/env node`) for global package installs, while continuing to use `bun build --compile` for standalone binaries (`cosplay` / `cosplay.exe`) and `bun test` for the test suite.

## Considered Options

- **Bun-only `src/` with platform `optionalDependencies` binary packages on npm**: Avoids replacing `Bun.spawn`, but requires maintaining and publishing per-OS/architecture binary packages (50–100 MB each) and breaks on unsupported targets (e.g., Windows `arm64`, musl/Alpine) where a bundled JS entrypoint works out of the box.
- **Require Bun for `npm install -g` (`#!/usr/bin/env bun`)**: Fails on machines without Bun and breaks Windows npm `.cmd` shims, which invoke Node.js.

## Consequences

- Runtime code in `src/` must not import `bun` or call `Bun.*` / `import.meta.main`; Bun-only APIs stay confined to build scripts and tests (`bun:test`).
- CI must verify both the `bun build --compile` executable and the packed npm tarball installed and executed under real Node.js on Linux, macOS, and Windows.
