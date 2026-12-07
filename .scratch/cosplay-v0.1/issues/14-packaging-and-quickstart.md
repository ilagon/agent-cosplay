# 14: Packaging + quickstart

**What to build:** A compiled `cosplay` executable for macOS and Linux, a README quickstart that goes from install to init, skill import, enable, project add and run, and a concurrent-session smoke test against a verified adapter. Nothing is published to a package registry or remote without explicit owner approval.

**Blocked by:** 09 (ticket 10 can substitute if the Claude Code spike is a no-go)

**Status:** done

- [x] `bun build --compile` produces a working binary; the smoke test runs against it
- [x] Two concurrent sessions with different profiles show no global mutation, no cross-profile leakage and independent lifecycles (AC07)
- [x] README quickstart and `docs/harness-compatibility.md` reflect what was actually verified
- [x] Nothing is published

## Comments

- **2026-12-08:** Added `bun build --compile` build scripts (`build`, `build:macos-arm64`, `build:macos-x64`, `build:linux-x64`, `build:linux-arm64`) and `smoke:native` to `package.json`, wrote `README.md`, and updated `docs/harness-compatibility.md` in place. Verified `dist/cosplay` (macOS `arm64`) plus cross-compilation for `bun-linux-x64` and `bun-linux-arm64` (Linux runtime execution unverified, documented explicitly). Passed `tests/integration/cli-compiled-binary.test.ts` (independent concurrent lifecycles + SIGINT isolation against `claude` shim) and `COSPLAY_NATIVE_SMOKE=1 bun test tests/smoke/compiled-claude-native.test.ts` (117 assertions passing against real `claude` with compiled `cosplay` binary). Nothing published or pushed.
