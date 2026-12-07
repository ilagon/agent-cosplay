# 14: Packaging + quickstart

**What to build:** A compiled `cosplay` executable for macOS and Linux, a README quickstart that goes from install to init, skill import, enable, project add and run, and a concurrent-session smoke test against a verified adapter. Nothing is published to a package registry or remote without explicit owner approval.

**Blocked by:** 09 (ticket 10 can substitute if the Claude Code spike is a no-go)

**Status:** ready-for-agent

- [ ] `bun build --compile` produces a working binary; the smoke test runs against it
- [ ] Two concurrent sessions with different profiles show no global mutation, no cross-profile leakage and independent lifecycles (AC07)
- [ ] README quickstart and `docs/harness-compatibility.md` reflect what was actually verified
- [ ] Nothing is published
