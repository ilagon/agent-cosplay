# 07: Enable/disable + environment compiler

**What to build:** `skill enable/disable <id> -p <profile>` edits only the profile's selection. At launch, the resolver checks the profile's skill references against the lockfile: content digests, entry files, visible-name collisions, and short IDs accepted only when unambiguous. It then compiles a content-addressed, immutable environment containing the common and profile instructions (in order, with provenance) and copies of the selected skills, and hands it to the adapter. The fake harness from 03 now receives that set.

**Blocked by:** 06

**Status:** done

- [x] Enable in two profiles, disable in one: the other profile and the registry content are unchanged (AC03)
- [x] A missing skill, missing lock entry, digest mismatch or ambiguous short ID fails with a remediation command, with no launch and no partial mutation (AC04)
- [x] The environment cache key covers resolved config, instruction contents, skill digests, adapter version and harness version; publication is atomic under concurrent launches
- [x] Materialized copies are verified against their digests; nothing is hardlinked to the registry
- [x] Two profiles launched against the fake harness receive different, correct instruction and skill sets (AC06 with the fake harness)
- [x] Session manifest records skill IDs, revisions and digests plus the profile snapshot hash

## Comments

- **2026-12-07:** Implemented and landed on `feat/issues-04-05-06` (`03398fd`). Verified with `tsc --noEmit` (0 errors) and `bun test` (unit, integration, and cross-feature e2e suites passing).
