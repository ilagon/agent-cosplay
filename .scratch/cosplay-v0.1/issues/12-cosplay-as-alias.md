# 12: `cosplay as` alias

**What to build:** `cosplay as <profile> [-w <workspace>] -- <harness> [native args…]` is sugar over the `run` engine. `-w` takes an alias or path and defaults to the cwd. The first token after `--` must be a supported harness ID, and the remaining tokens go through the adapter's passthrough validation.

**Blocked by:** 05, 09

**Status:** ready-for-agent

- [ ] `as coding -w allsight -- claude` produces the same launch spec as `run allsight -p coding -H claude`
- [ ] A first token after `--` that isn't a harness ID is rejected, so arbitrary binaries never run
- [ ] Reserved flags are rejected exactly as in `run` (AC12)
- [ ] `--help` documents the syntax
