# Session Review: Problems, Caveats, Fixes & Improvements

Compiled from hands-on installation, global skill migration, profile setup, and `agy`/`claude` verification on Windows (`agent-cosplay` @ `69a0870`).

---

## 1. Bugs & Concrete Fixes

### 1.1 Claude ambient scanner reports non-skill directories as user skills
- **Observed:** `cosplay doctor` and `cosplay inspect` listed `synced` under `C:\Users\loren\.claude\skills` as a suppressed user skill, even though `synced/` contains no `SKILL.md` (it is Claude Code's internal synced-skills bucket folder).
- **Root cause:** `listSkillDirEntries()` in [src/harnesses/claude.ts](file:///C:/Repos/tools/agent-cosplay/src/harnesses/claude.ts#L241-L265) checks only `targetStat.isDirectory()` (skipping dot-prefixed entries) and does not verify `SKILL.md` exists.
- **Fix:** Require a `SKILL.md` file inside each candidate directory before reporting it as an ambient skill.

### 1.2 `cosplay skill list` omits Global Skill membership
- **Observed:** After adding `JuliusBrussee/caveman/caveman` to `skills:` in `~/.cosplay/cosplay.yaml`, `cosplay skill list` did not reflect that it was globally enabled (showing only explicit profile entries, or `(none)` before it was added to `mp-orca`).
- **Root cause:** `listSkills()` in [src/skills/list.ts](file:///C:/Repos/tools/agent-cosplay/src/skills/list.ts#L109-L180) reads `skills.lock.yaml` and `profiles/*/profile.yaml`, but never reads `cosplay.yaml`.
- **Fix:**
  - Load `cosplay.yaml` in `listSkills()`.
  - Surface global membership in both human output (e.g., `profiles: [global], mp-orca`) and `--json` output (e.g., `is_global: true`).
  - Include global skills when filtering via `cosplay skill list -p <profile>` (since they are active in every profile).

### 1.3 Inaccurate removal notice from `cosplay skill import --global`
- **Observed:** After importing 40 skills from `~/.agents/skills`, Cosplay printed:
  > `Note: until removed, these folders remain unmanaged skills reported by cosplay doctor/inspect and treated as leaks in strict mode.`
  In reality, `~/.agents/skills` is `[suppressed]` (not a blocking leak) for both `claude` and `agy`, while `~/.gemini/skills/impeccable` — which *did* block `agy` strict mode — was neither imported nor mentioned.
- **Root cause:** `formatGlobalImportHuman()` in [src/commands/skill.ts](file:///C:/Repos/tools/agent-cosplay/src/commands/skill.ts#L79-L110) emits a blanket warning, and `importGlobalSkills()` only inspects `~/.agents/skills`.
- **Fix:**
  - Clarify that `~/.agents/skills` folders are suppressed in strict mode (and safe to remove if no longer needed outside Cosplay), whereas unsuppressible folders like `~/.gemini/skills` *do* block `agy` strict launches.
  - Optionally scan or warn about `~/.gemini/skills` and `~/.gemini/antigravity-cli/skills` during `import --global`.

### 1.4 Namespace & collision trap between `skill import <path>` and `skill import --global`
- **Observed:**
  - `cosplay doctor` tells users to run `cosplay skill import <path>` on blocking folders like `C:\Users\loren\.gemini\skills\impeccable`. If `impeccable` was already imported from `~/.agents/skills`, importing the `.gemini/skills` copy collides on visible name (`local/impeccable`).
  - Similarly, if a user installs a new skill (like `caveman`) via `skills.sh` and runs `cosplay skill import ~/.agents/skills/caveman` instead of `--global`, `importLocalSkill()` in [src/skills/import.ts](file:///C:/Repos/tools/agent-cosplay/src/skills/import.ts#L56-L102) defaults `namespace` to `"local"` and ignores `~/.agents/.skill-lock.json`, registering `local/caveman` instead of `JuliusBrussee/caveman/caveman` and breaking a future `import --global` with a duplicate-visible-name error.
- **Fix:**
  - When `importLocalSkill()` receives a path inside `~/.agents/skills`, resolve its package from `~/.agents/.skill-lock.json` automatically (unless overridden).
  - When `checkDuplicateVisibleName()` trips, tell the user whether the existing registry skill has identical or differing content and show the exact existing skill ID so they can decide whether to skip or replace it.

### 1.5 `cosplay doctor` reports a missing config file as `(invalid)`
- **Observed:** Before `cosplay init`, `cosplay doctor` printed `Config: C:\Users\loren\.cosplay\cosplay.yaml (invalid)` even though the diagnostic code was `CONFIG_MISSING`.
- **Root cause:** `formatDoctorHuman()` in [src/commands/doctor.ts](file:///C:/Repos/tools/agent-cosplay/src/commands/doctor.ts#L10) formats the header with `result.config.valid ? "ok" : "invalid"`.
- **Fix:** Display `(missing — run "cosplay init")` when `CONFIG_MISSING` is raised, reserving `(invalid)` for schema/YAML parse errors.

### 1.6 `cosplay inspect` dumps huge internal environment blobs
- **Observed:** `cosplay inspect` printed `ANTIGRAVITY_SOURCE_METADATA={...}` verbatim — a multi-kilobyte JSON blob containing full tool call payloads — alongside dozens of `ORCA_*` internal variables, making human output hard to scan and risking accidental leak of command arguments in shared logs.
- **Root cause:** `RELEVANT_ENV_PREFIXES` in [src/diagnostics/redaction.ts](file:///C:/Repos/tools/agent-cosplay/src/diagnostics/redaction.ts#L47-L57) matches all `ANTIGRAVITY_*` and `ORCA_*` variables with no value length cap or noisy-key filter.
- **Fix:**
  - Truncate long values in human output (e.g., cap at 160 chars with `... (N chars)`).
  - Exclude or summarize noisy metadata keys like `ANTIGRAVITY_SOURCE_METADATA`.
  - Consider collapsing the env dump behind `--verbose` / `--show-env` while keeping `--json` complete.

---

## 2. CLI & UX Improvements

### 2.1 First-class CLI commands for Global Skills
- **Observed:** Configuring `caveman` as a Global Skill required hand-editing `~/.cosplay/cosplay.yaml` because `cosplay skill enable` and `disable` require `-p <profile>` ([src/commands/skill.ts](file:///C:/Repos/tools/agent-cosplay/src/commands/skill.ts#L282-L346)).
- **Improvement:**
  - Support `cosplay skill enable <id> --global` and `cosplay skill disable <id> --global` (mutually exclusive with `-p/--profile`).
  - Support `cosplay skill list --global`.
  - Clearly differentiate **Global Skills** (Cosplay-managed, active in all profiles) from **Unmanaged Skills** (native harness dirs) in `--help` text to reduce terminology confusion.

### 2.2 Bulk skill management & editing skills on existing profiles
- **Observed:** Enabling all 41 registered skills on `mp-orca` required looping `cosplay skill enable` across 5 package names manually. Once a profile is created, the interactive skill picker is no longer accessible.
- **Improvement:**
  - Accept variadic `<ids...>` and `--all` on `cosplay skill enable` and `cosplay skill disable`.
  - Add `cosplay profile edit <name> --skills` to re-open the interactive package/skill picker for an existing profile.
  - Add `--skills <ids...>` / `--all-skills` to `cosplay profile create` for non-interactive scripting.
  - Print a brief hint when enabling a skill in a profile that is already enabled globally in `cosplay.yaml` (`origin=global+profile`).

### 2.3 Guided remediation for blocking `agy` unmanaged skills
- **Observed:** Launching `agy` failed closed due to `C:\Users\loren\.gemini\skills\impeccable`. Verifying it was a duplicate of `local/impeccable` (`v4.10.0`) and removing it had to be done manually.
- **Improvement:**
  - In `doctor` and `inspect`, cross-check blocking unmanaged skills against `skills.lock.yaml` by visible name and version/digest, reporting e.g. *"already in registry as `local/impeccable` (same version `4.10.0`)"*.
  - Provide an explicit, opt-in migration helper (e.g., `cosplay doctor --quarantine` or `cosplay skill migrate --blocking`) that moves blocking folders into a reversible backup directory instead of asking users to delete them by hand.

### 2.4 Cleaner output & progress for large `skill import --global` runs
- **Observed:** Importing 40 skills took ~14 seconds with zero progress output, preceded by an unwrapped wall of 100+ `.js`/`.mjs` asset paths from `design-taste-frontend` and `impeccable` (`formatGlobalPreImportNotice()` in [src/commands/skill.ts](file:///C:/Repos/tools/agent-cosplay/src/commands/skill.ts#L37-L50)).
- **Improvement:**
  - Cap displayed script paths per skill (e.g., show count + first 3 entries + `... and N more`, with full list under `--verbose` or `--json`).
  - Show incremental progress (`[12/40] Importing ...`) when attached to a TTY.

### 2.5 Profile cloning / templates & config defaults CLI
- **Observed:**
  - User asked whether profile templates exist (pointing to demand for reusable profile starting points / Skill Packs, currently deferred in [GLOSSARY.md](file:///C:/Repos/tools/agent-cosplay/GLOSSARY.md#L29-L31)).
  - Setting `default_profile` or `default_harness` requires manually editing `cosplay.yaml`, making repeated `cosplay run . -p mp-orca -H agy` invocations verbose.
- **Improvement:**
  - Add `cosplay profile create <name> --from <existing-profile>` as a lightweight clone/template mechanism before full Skill Packs land.
  - Add `cosplay config set default_profile <name>` and `cosplay config set default_harness <id>` (or `cosplay profile set-default <name>`).
  - Add `cosplay doctor -H <harness>` so users only targeting one harness can check health without an unrelated harness causing exit code `1`.

---

## 3. Environment & Ecosystem Caveats

### 3.1 Windows installation & `nvm4w` caveat
- **Caveat:**
  - [package.json](file:///C:/Repos/tools/agent-cosplay/package.json) is `"private": true`, requiring a multi-step `npm pack` + `npm install -g ./agent-cosplay-0.1.0.tgz` flow.
  - On Windows systems using `nvm4w`, global `npm` shims are tied to the active Node version and disappear if the user switches Node versions.
  - Installing the standalone compiled `cosplay.exe` into `%USERPROFILE%\.local\bin` avoids Node/Bun version coupling, but weighs ~116 MB (`116,213,760` bytes) due to the embedded Bun runtime.
- **Improvement:**
  - Add a cross-platform `bun run install:local` script (`scripts/install-local.mjs`) that builds and installs `cosplay`/`cosplay.exe` into `~/.local/bin` and checks `PATH`.
  - Document the `nvm4w` trade-off in [README.md](file:///C:/Repos/tools/agent-cosplay/README.md#L111-L165).

### 3.2 Asymmetric strict-mode impact between `claude` and `agy`
- **Caveat:** `claude` suppresses `~/.claude/skills` per session via `--setting-sources project,local`, so users can keep native global skills intact for bare `claude` sessions. `agy` cannot suppress `~/.gemini/skills`, so removing a skill there to unblock Cosplay also removes it from non-Cosplay `agy` runs.
- **Improvement:** Call out this trade-off explicitly in `cosplay doctor` remediation text and [README.md](file:///C:/Repos/tools/agent-cosplay/README.md#L86-L94).

### 3.3 Skills with hardcoded fallback paths (e.g., `impeccable`)
- **Caveat:** `impeccable`'s `SKILL.md` references `<skill-base-dir>/scripts/impeccable` with `.agents/skills/impeccable/scripts/impeccable` (or `.gemini/skills/...` in the Gemini copy) as a fallback when a harness doesn't provide `<skill-base-dir>`. If a user deletes `~/.agents/skills/impeccable` after importing into Cosplay and a harness fails to pass the compiled environment's skill base dir, those fallback script paths will break.
- **Improvement:** Verify in native smoke tests that both `claude` (`--plugin-dir`) and `agy` (`--add-dir`) pass the compiled environment skill base path so skills with bundled scripts resolve from the compiled environment rather than `~/.agents/skills`.

### 3.4 Harness compatibility matrix version drift
- **Caveat:** Live Windows harnesses detected in this session (`agy` `1.5.31`, `claude` `2.1.339`) are already ahead of the `agy` `1.5.26` version listed in [README.md](file:///C:/Repos/tools/agent-cosplay/README.md#L386-L394).
- **Improvement:** Note verified minimum/range versions or document how to run `bun run smoke:native` locally when a harness auto-updates.

---

## Suggested Priority Order

| Priority | Item | Effort | Impact |
| --- | --- | --- | --- |
| **P0** | Fix `cosplay skill list` to include Global Skills (`1.2`) | Small | High — eliminates confusing `(none)` output |
| **P0** | Add `cosplay skill enable/disable --global` (`2.1`) | Small | High — removes manual YAML editing |
| **P0** | Fix `importLocalSkill()` lockfile awareness + duplicate diff hint (`1.4`) | Small | High — prevents accidental `local/*` duplicates |
| **P1** | Fix Claude scanner ignoring missing `SKILL.md` (`1.1`) | Tiny | Medium — eliminates false positive (`synced`) |
| **P1** | Fix `import --global` misleading removal note (`1.3`) | Tiny | Medium — accurate strict-mode guidance |
| **P1** | Truncate/filter `ANTIGRAVITY_SOURCE_METADATA` in `inspect` (`1.6`) | Small | Medium — clean, safe diagnostics |
| **P1** | Support variadic `<ids...>` / `--all` on `skill enable` & `profile edit --skills` (`2.2`) | Medium | High — smooth bulk profile setup |
| **P2** | `doctor` `(missing)` label + `-H <harness>` + duplicate check on blocking dirs (`1.5`, `2.3`, `2.5`) | Small–Med | Medium — clearer diagnostics & onboarding |
| **P2** | Summarize pre-import executable script lists + TTY progress (`2.4`) | Small | Medium — much cleaner import UX |
| **P2** | `profile create --from`, `config set`, `install:local` script (`2.5`, `3.1`) | Medium | Medium — faster day-to-day ergonomics |
