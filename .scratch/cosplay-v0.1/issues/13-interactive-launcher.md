# 13: Interactive launcher (bare `cosplay`)

**What to build:** Running `cosplay` with no arguments in a TTY opens simple Clack prompts: pick a project (registered or the current directory), a profile and a harness, preselected by the normal precedence. It then previews the resolved skills and any warnings, and launches after confirmation. In a non-TTY context it prints usage and exits nonzero instead of prompting.

**Blocked by:** 05, 07

**Status:** ready-for-agent

- [ ] TTY selection launches the same spec the equivalent `run` would (AC13)
- [ ] Non-TTY never waits for input (AC13)
- [ ] Cancelling at any prompt exits cleanly with no writes
- [ ] Resolution errors and warnings are shown before the confirm step
