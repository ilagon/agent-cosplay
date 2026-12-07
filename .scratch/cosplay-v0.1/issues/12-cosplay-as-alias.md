# 12: `cosplay as` alias

**What to build:** `cosplay as <profile> [-w <workspace>] -- <harness> [native args…]` is sugar over the `run` engine. `-w` takes an alias or path and defaults to the cwd. The first token after `--` must be a supported harness ID, and the remaining tokens go through the adapter's passthrough validation.

**Blocked by:** 05, 09

**Status:** done

- [x] `as coding -w allsight -- claude` produces the same launch spec as `run allsight -p coding -H claude`
- [x] A first token after `--` that isn't a harness ID is rejected, so arbitrary binaries never run
- [x] Reserved flags are rejected exactly as in `run` (AC12)
- [x] `--help` documents the syntax

## Comments

- **2026-12-08:** Implemented `cosplay as` in `src/commands/as.ts` (`translateAsToRunOptions`, `registerAsCommand`) forwarding into `runSession` and validating the post-`--` harness token with `isSupportedHarnessId` (excluding test-only `fake`). Verified with `bun run typecheck` (0 errors), `tests/unit/as-command.test.ts` (5 pass), `tests/integration/cli-as.test.ts` (5 pass), and the full `bun test` suite.
