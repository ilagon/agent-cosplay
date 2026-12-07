# 11: `inspect` + `doctor`

**What to build:** `cosplay inspect <project> [-p …] [-H …]` shows the effective resolution without launching: chosen profile and harness (and why), ordered instruction sources, skill IDs with revisions and origins, and launch diagnostics. `cosplay doctor` checks config validity, lockfile/registry consistency, detected harness versions, ambient skill sources and isolation support for each adapter present.

**Blocked by:** 07

**Status:** ready-for-agent

- [ ] Both commands support `--json`
- [ ] Secrets and env values are redacted everywhere (AC09)
- [ ] Unsupported or unverified isolation is reported explicitly
- [ ] `inspect` makes no writes and starts no process
- [ ] `doctor` exits nonzero when it finds blocking problems
