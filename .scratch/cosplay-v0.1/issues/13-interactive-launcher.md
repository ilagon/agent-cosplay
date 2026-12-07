# 13: Interactive launcher (bare `cosplay`)

**What to build:** Running `cosplay` with no arguments in a TTY opens simple Clack prompts: pick a project (registered or the current directory), a profile and a harness, preselected by the normal precedence. It then previews the resolved skills and any warnings, and launches after confirmation. In a non-TTY context it prints usage and exits nonzero instead of prompting.

**Blocked by:** 05, 07

**Status:** done

- [x] TTY selection launches the same spec the equivalent `run` would (AC13)
- [x] Non-TTY never waits for input (AC13)
- [x] Cancelling at any prompt exits cleanly with no writes
- [x] Resolution errors and warnings are shown before the confirm step

## Comments

- **2026-12-08:** Implemented bare `cosplay` interactive launcher in `src/cli/interactive.ts` + `src/cli/prompts.ts` (`@clack/prompts`) and wired the root Commander `.action()` in `src/cli/index.ts`. Preselects project (registered alias matching cwd or current directory), profile, and harness using normal precedence, renders `inspectSession` preview (skills, warnings, errors) before confirmation, and prints usage + exits nonzero in non-TTY contexts. Verified with `bun run typecheck` (0 errors), `tests/unit/interactive-launcher.test.ts` (6 pass), `tests/integration/cli-interactive.test.ts` (2 pass), and the full `bun test` suite.
