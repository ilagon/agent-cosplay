# Harness Compatibility Matrix

Versioned compatibility and isolation evidence for each AI coding harness evaluated by Cosplay. Each section distinguishes behavior verified empirically against the installed binary from behavior documented by the vendor (where host `$HOME` was not mutated), and records every docs-vs-runtime discrepancy.

## Summary

| Harness | Tested Versions | Platforms Verified | Strict Mode Verdict | Isolation Mechanism | Auth | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Antigravity CLI (`agy`) | `1.5.25` (macOS), `1.5.26` (Windows) | macOS `27.0.1` (`arm64`), Windows 11 Pro `26H2` (`10.0.26300.9974`, `x64`); Linux **unverified** | **Conditional Go** (fail-closed) | `--add-dir <env-dir>` + generated `.agents/{skills,plugins,rules}.json` and `AGENTS.md` | Native macOS Keychain / Windows Credential Manager (`LegacyGeneric:target=gemini:antigravity`) — shared, no separate login, no credential copying | Fails closed if `~/.gemini/skills/`, `~/.gemini/antigravity-cli/skills/`, or non-empty standalone global `AGENTS.md`/`GEMINI.md` files exist. Repro: `spikes/02-antigravity/run.py`, `bun run smoke:native tests/smoke/agy-native.test.ts`. |
| Claude Code (`claude`) | `2.1.332` / `2.1.337` (macOS), `2.1.339` (Windows) | macOS `27.0` (`arm64`), Windows 11 Pro `26H2` (`10.0.26300.9974`, `x64`); Linux **unverified** | **Go** | `--setting-sources project,local` + `--plugin-dir <env>` + `--append-system-prompt-file` + `--settings` (auto memory off) | Native OAuth (`~/.claude/.credentials.json` on Windows, native OAuth on macOS; `apiKeySource: none`) — shared, no separate login | Resume must be pinned to the profile by Cosplay. Works inside Orca with its hooks-only plugins passed through. Repro: `bun run smoke:native`. |
| Codex (`codex`) | _Deferred_ | — | _Deferred_ | — | — | Deferred in v0.1 (no subscription). |

### Per-OS Verification Status

| Harness | macOS (`darwin`) | Windows (`win32`) | Linux (`linux`) |
| --- | --- | --- | --- |
| Claude Code (`claude`) | **Verified** (`2.1.332` / `2.1.337`, `arm64`, `2026-12-07` & `2026-12-08`) | **Verified** (`2.1.339`, `x64`, `2026-12-08`) | **Unverified** — launch allowed with full fail-closed checks + `unverified on Linux` warning in `harness list`, `inspect`, and `doctor` |
| Antigravity CLI (`agy`) | **Verified** (`1.5.25`, `arm64`, `2026-12-07`) | **Verified** (`1.5.26`, `x64`, `2026-12-08`) | **Unverified** — launch allowed with full fail-closed checks + `unverified on Linux` warning in `harness list`, `inspect`, and `doctor` |
| Codex (`codex`) | _Deferred_ | _Deferred_ | _Deferred_ |

---

## Antigravity CLI (`agy`)

**Verified on:** `2026-12-07`  
**Installed binary:** `/Users/lorenzo/.local/bin/agy` (Mach-O 64-bit `arm64`), version `1.5.25`  
**Platform:** macOS `27.0.1` (`BuildVersion 26A434`), Darwin `27.0.0` (`RELEASE_ARM64_T8132`, `arm64`)  
**Repro script:** `spikes/02-antigravity/run.py`  
**Official docs consulted:**
- `https://antigravity.google/docs/cli/reference.md`
- `https://antigravity.google/docs/customization-discovery.md`
- `https://antigravity.google/docs/skills.md`
- `https://antigravity.google/docs/rules.md`
- `https://antigravity.google/docs/plugins.md`
- `https://antigravity.google/docs/settings.md`
- `https://antigravity.google/schemas/v1/settings.json`
- `https://antigravity.google/docs/install.md`
- `https://antigravity.google/docs/cli/conversations.md`
- `https://antigravity.google/docs/cli/commands/resume.md`
- `https://antigravity.google/docs/cli/headless.md`
- Bundled offline docs under `~/.gemini/antigravity-cli/builtin/skills/{antigravity_guide,agy-customizations}/`

### Verdict: Conditional Go on Strict Mode

Strict mode is **feasible and supported (fail-closed)** for `agy 1.5.25` without mutating `$HOME`, project repositories, or shared `~/.gemini` config, and without copying credentials or requiring a separate login.

**Verified launch mechanism:**
1. Compile each Profile and Cosplay's Global Skills into an immutable `<env-dir>` containing:
   - `AGENTS.md` — compiled common (`~/.cosplay/AGENTS.md`) + Profile instructions.
   - `.agents/skills/<skill-name>/` — copied immutable Skill directories for the Profile's selected Skills and Global Skills.
   - `.agents/skills.json` — top-level `"exclude"` listing every Unmanaged Skill discovered in `~/.agents/skills/` and `~/.gemini/config/skills/` **minus** any name selected by the Profile, Global Skills, or the project's own `.agents/skills/` (see [Same-name shadowing and denylist limits](#same-name-shadowing-and-denylist-limits)).
   - `.agents/plugins.json` — top-level `"exclude"` listing every installed Antigravity plugin directory in `~/.gemini/config/plugins/` (suppresses both plugin skills and plugin rules).
   - `.agents/rules.json` — top-level `"exclude"` listing every modular rule file in `~/.gemini/config/rules/*.md`.
2. Before launch, **fail closed** in strict mode by scanning disk directly if any unsuppressible Unmanaged Skill or unmanaged global rule exists:
   - Any `*/SKILL.md` under `~/.gemini/skills/` or `~/.gemini/antigravity-cli/skills/`.
   - Any non-empty standalone global rule file (`~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.gemini/config/AGENTS.md`, `~/.gemini/config/GEMINI.md`; 0-byte files are harmless and allowed).
3. Launch `agy` in the real project `cwd` with `--add-dir <env-dir>` (and optional `--settings <session-settings.json>` for session-only `settings.json` overrides).

**Remaining human verification:** All automated checks ran in print and `stream-json` modes; interactive TTY sessions (keyboard shortcuts, resize, TUI `/skills`) remain to be spot-checked manually.

### Candidate Mechanisms Evaluated

| Candidate Mechanism | Result | Evidence |
| --- | --- | --- |
| `--add-dir <env-dir>` + `.agents/{skills,plugins,rules}.json` + `AGENTS.md` | **Works (chosen)** | Loads Profile `AGENTS.md` cumulatively alongside project `AGENTS.md`, loads Profile Skills, and suppresses `~/.agents/skills/*`, `~/.gemini/config/skills/*`, and `~/.gemini/config/plugins/*` (skills + rules) without touching the project repo or `$HOME`. |
| Config-dir CLI flags (`--gemini-dir`, `--app-data-dir`, `--include-default-customizations`) | **Rejected (unsupported on interactive CLI)** | Flags exist only on `agy acp` (stdio JSON-RPC server). Top-level `agy` exits with `flags provided but not defined`. |
| Config-dir env vars (`ANTIGRAVITY_GEMINI_DIR`, `ANTIGRAVITY_APP_DATA_DIR`, `ANTIGRAVITY_CONFIG_REL_DIR`, `GEMINI_HOME`) | **Rejected (ignored by `agy`)** | Empirically tested with `agy plugin list` and `agy --log-file ... agent`: `agy` ignores all four variables and resolves `~/.gemini/antigravity-cli` and `~/.gemini/config` from `os.UserHomeDir()` (`$HOME`). |
| Relocating `$HOME` (`HOME=<isolated>`) | **Rejected for v0.1** | Breaks macOS Keychain silent sign-in (forces interactive OAuth re-login), triggers full `~/.gemini/config/.migrated` and `builtin/` extraction per home, and risks breaking Git/SSH/tool config inside the session. |
| `--settings <json\|path>` | **Settings only** | Accepted by `agy 1.5.25` for session-only `settings.json` keys (never persisted). Per `schemas/v1/settings.json`, no keys control Skill, rule, plugin, or config-dir discovery. |
| `--agent <custom-agent>` | **Not sufficient alone** | `--add-dir` custom agents (`.agents/agents/*.md`) appear in `agy agents`, but custom agent definitions do not replace Unmanaged Skill and global rule discovery. |

### Discovery and Suppression Matrix

| Source Category | Path(s) | Discovered by `agy`? | Suppressible via `--add-dir` Manifests? | Verification Basis | Strict Mode Policy |
| --- | --- | --- | --- | --- | --- |
| **Profile & Global Skills (Cosplay)** | `<env-dir>/.agents/skills/<name>/SKILL.md` | Yes (via `--add-dir`) | N/A (desired) | Empirically verified | Allowed (compiled by Cosplay) |
| **Unmanaged Skills (`~/.agents`)** | `~/.agents/skills/<name>/SKILL.md` | Yes (**missing from official discovery docs**) | **Yes** — `.agents/skills.json` `exclude` (35/35 suppressed) | Empirically verified (`/skills` + live turn) | Suppress via `skills.json` `exclude` |
| **Unmanaged Skills (`~/.gemini/config`)** | `~/.gemini/config/skills/<name>/SKILL.md` | Yes (shared with Antigravity App & IDE) | **Yes** — `.agents/skills.json` `exclude` (12/12 suppressed in `/skills`) | Empirically verified | Suppress via `skills.json` `exclude` |
| **Unmanaged Skills (`~/.gemini/skills`)** | `~/.gemini/skills/<name>/SKILL.md` | Yes (shared with Gemini CLI) | **No** — bypasses `skills.json` `exclude` in live turns | Empirically verified + official docs | **Fail closed** on disk scan; guide user to import/remove |
| **Unmanaged Skills (`~/.gemini/antigravity-cli/skills`)** | `~/.gemini/antigravity-cli/skills/<name>/SKILL.md` | Yes (CLI-only) | **No** — bypasses `skills.json` `exclude` | Official docs only (host `$HOME` not mutated) | **Fail closed** on disk scan; guide user to import/remove |
| **Antigravity Plugins (global)** | `~/.gemini/config/plugins/<plugin>/` (skills, rules, agents, hooks, MCP) | Yes (shared with Antigravity App & IDE) | **Yes** — `.agents/plugins.json` `exclude` (9/9 plugins, 58 skills, and `structural-biology` rule suppressed) | Empirically verified (`/skills` + live turn) | Suppress via `plugins.json` `exclude` |
| **Project Skills** | `<project>/.agents/skills/<name>/SKILL.md` (plus `.agent/`, `_agents/`, `_agent/`, ancestors up to `.git`) | Yes | **Yes** — `.agents/skills.json` `exclude` (`proj-skill` hidden when excluded, kept when omitted) | Empirically verified | Allowed by default (enumerated in `inspect`/`doctor`) |
| **Bundled Skills** | `~/.gemini/antigravity-cli/builtin/{skills,contrib/skills}/*` | Yes | **Yes** — `.agents/skills.json` `exclude` by directory name (`agy-customizations`, `antigravity_guide` hidden) | Empirically verified | Allowed by default (enumerated in `inspect`/`doctor`) |
| **Profile & Project Rules (`AGENTS.md` / `GEMINI.md`)** | `<env-dir>/AGENTS.md`, `<project>/AGENTS.md`, `<project>/GEMINI.md` | Yes (cumulative) | **No** — `.agents/rules.json` `exclude` does not match standalone `AGENTS.md`/`GEMINI.md` | Empirically verified (live turn) | Desired; both load cumulatively |
| **Global Standalone Rules** | `~/.gemini/{AGENTS,GEMINI}.md`, `~/.gemini/config/{AGENTS,GEMINI}.md` | Yes (cumulative, shared with App/IDE/Gemini CLI) | **No** — `.agents/rules.json` `exclude` does not match standalone `AGENTS.md`/`GEMINI.md` | Inferred from live `AGENTS.md` test + official docs | **Fail closed** if non-empty (> 0 bytes after trim); 0-byte files allowed |
| **Global Modular Rules** | `~/.gemini/config/rules/*.md` | Yes | **Yes** — `.agents/rules.json` `exclude` by filename | Official docs only (host `$HOME` not mutated) | Suppress via `rules.json` `exclude` |
| **Global Hooks & MCP Servers** | `~/.gemini/config/hooks.json`, `~/.gemini/config/mcp_config.json` | Yes (shared with App & IDE) | **No** — no manifest `exclude` exists | Official docs | Out of v0.1 scope (`COSPLAY_HANDOVER.md` §14); report in `inspect`/`doctor` |

#### Same-Name Shadowing and Denylist Limits

Verified empirically using `tdd` (present in `~/.agents/skills/tdd`):
- Placing a Profile copy at `<env-dir>/.agents/skills/tdd/SKILL.md` **without** `"tdd"` in `.agents/skills.json` `exclude` loads `<env-dir>/.agents/skills/tdd/SKILL.md` (`--add-dir` shadows `~/.agents/skills` and `~/.gemini/config/skills`).
- Including `"tdd"` in `.agents/skills.json` top-level `"exclude"` hides **both** the unmanaged copy and the Profile copy (`tdd` becomes absent). The same applies to project skills: excluding a name that also exists in `<project>/.agents/skills/` hides the project skill too.
- **Adapter exclusion formula:** Compute `skills.json` `exclude` as `(Unmanaged Skill directory names and frontmatter names in ~/.agents/skills and ~/.gemini/config/skills) \ (selected Profile + Global Skills ∪ project skills)`.
- **Copy requirement:** Per `agy` changelog and docs, workspace `skills.json` `entries` skip paths outside that workspace root (absolute paths, `../`, symlinks). Cosplay must copy selected Skills directly into `<env-dir>/.agents/skills/<name>/`.
- **Static denylist drift on native resume:** Because `agy` re-reads the saved `<env-dir>/.agents/skills.json` when resuming via bare `agy --conversation <id>`, any new Unmanaged Skill added to `~/.agents/skills/` or `~/.gemini/config/skills/` *after* `<env-dir>` was compiled will not be listed in that static denylist on bare resume.
- **Passthrough caveat:** Passing `--add-dir`, `--settings`, or `--remote-agent` through to `agy` can bypass or override Cosplay's compiled `<env-dir>` isolation, so the adapter rejects them (along with the resume flags).
- **Name collisions the denylist cannot cover:** an Unmanaged Skill whose *directory name* collides with a selected skill is left out of `exclude`. Only an exact directory-name match is verified to be shadowed by the `--add-dir` copy. A case-only match, or a directory named after the selected skill's frontmatter name, is unverified: strict mode allows it only if it is byte-identical to the pinned digest and otherwise fails closed (`AGY_UNMANAGED_SKILL_COLLISION`). A collision on frontmatter name alone is harmless, because `exclude` hides the entry by its directory name.

### Concurrent Two-Profile Isolation Evidence

**Disposable fixture (`spikes/02-antigravity/run.py`):**
- Clean Git repo at `/tmp/agy-spike/project` with native `AGENTS.md` (`PROJECT_NATIVE_MARKER_7391`) and `.agents/skills/proj-skill/SKILL.md`.
- Profile A (`/tmp/agy-spike/profile-a`): `PROFILE_A_MARKER_4412`, `profile-a-skill`, `skills.json` excluding all 47 host Unmanaged Skills plus 2 Bundled Skills (`agy-customizations`, `antigravity_guide`), `plugins.json` excluding all 9 installed plugins.
- Profile B (`/tmp/agy-spike/profile-b`): `PROFILE_B_MARKER_9927`, `profile-b-skill`, `skills.json` excluding all 47 host Unmanaged Skills, `plugins.json` excluding all 9 installed plugins.
- Host Unmanaged Skills present during test (not mutated): `35` in `~/.agents/skills/`, `12` in `~/.gemini/config/skills/` (also present in `~/.gemini/skills/`), and `58` across `9` plugins in `~/.gemini/config/plugins/`.

**Deterministic inspection results (launched concurrently in `/tmp/agy-spike/project`):**
- **Baseline (`agy -p /skills --output-format json`, no `--add-dir`):** `113` skills (`58` plugin, `35` `~/.agents/skills`, `12` `~/.gemini/config/skills`, `7` Bundled Skills, `1` `proj-skill`). *(Note: running in the host repo earlier showed an 8th non-model-invocable Bundled Skill, `swarm`, which was absent in the fixture project.)*
- **Concurrent Profile A (`--add-dir /tmp/agy-spike/profile-a`):** `7` skills (`profile-a-skill`, `proj-skill`, `5` non-excluded Bundled Skills). Zero skills from Profile B, `~/.agents/skills`, `~/.gemini/config/skills`, or `~/.gemini/config/plugins`.
- **Concurrent Profile B (`--add-dir /tmp/agy-spike/profile-b`):** `9` skills (`profile-b-skill`, `proj-skill`, `7` Bundled Skills). Zero skills from Profile A, `~/.agents/skills`, `~/.gemini/config/skills`, or `~/.gemini/config/plugins`.
- **`stream-json` `init` events:** Both concurrent sessions reported `init.cwd == "/private/tmp/agy-spike/project"`.
- **Independent lifecycle:** Closing Profile A (`rc=0`) while Profile B remained running did not affect Profile B (`poll() == None`), which completed Turn 2 (`STILL_ALIVE_B`, `rc=0`).
- **Clean project tree:** `git -C /tmp/agy-spike/project status --porcelain` remained empty (`""`) throughout.

**Live-turn prompt cross-check** *(used alongside deterministic checks because `agy` has no deterministic `/rules` or prompt-dump CLI command)*:
- Profile A reported `PROFILE_A_MARKER_4412` + `PROJECT_NATIVE_MARKER_7391`, `profile-a-skill` + `proj-skill`, `has_science_rule: false` (`structural-biology` plugin rule suppressed), and zero skills from `~/.agents/skills/` or plugins.
- Profile B reported `PROFILE_B_MARKER_9927` + `PROJECT_NATIVE_MARKER_7391`, `profile-b-skill` + `proj-skill`, `has_science_rule: false`, and zero skills from Profile A, `~/.agents/skills/`, or plugins.
- **Leak caught only by live-turn cross-check:** Both Profile A and Profile B still saw all `12` skills from `~/.gemini/skills/` in their live `<skills>` prompt even though `agy -p /skills` had excluded them.

### Shared State with Antigravity IDE, Antigravity App, and Gemini CLI

Measured via filesystem `mtime` snapshots across `~/.gemini`, `~/.gemini/config`, `~/.gemini/antigravity`, `~/.gemini/antigravity-ide`, and `~/.gemini/antigravity-cli` before and after concurrent runs, resumes, and `SIGINT`, plus `agy` startup logs:

| Directory | Owner / Tool | Read by `agy` Profile Session? | Written During Steady-State Session? | Written on First Run / Interactive Management? |
| --- | --- | --- | --- | --- |
| `~/.gemini/antigravity-cli/` | Antigravity CLI only | Yes (`settings.json`, `installation_id`, `builtin/`, `conversations/`, `cache/`, `conversation_summaries.db`, `jetski_state.pbtxt`) | **Yes** (`brain/`, `cache/`, `cli.log`, `conversation_summaries.db{,-shm,-wal}`, `conversations/`, `crashes/`, `implicit/`, `jetbox_summaries_proto.pb`, `last_check.timestamp`, `log/`, `presence/`, `updater/`) | Yes (initial setup, `builtin/` extraction, `/config`) |
| `~/.gemini/config/` | **Shared** with Antigravity App & Antigravity IDE | Yes (`config.json`, `skills/`, `rules/`, `plugins/`, `agents/`, `hooks.json`, `mcp_config.json`, `projects/`, `*.json` manifests) | **No** (zero `mtime` changes observed during steady-state runs) | **Yes** — first-run migration writes `.migrated`, `config.json`, `mcp_config.json`, `projects/default-cli-project.json`; interactive `/plugin`, `/mcp`, `/hooks`, `/fork <project>` mutate shared files |
| `~/.gemini/` (root) | **Shared** with Gemini CLI | Yes (`AGENTS.md`, `GEMINI.md`, `skills/`) | **No** (zero `mtime` changes observed) | No |
| `~/.gemini/antigravity/` | Antigravity App | Yes — reads `conversations/` on startup to populate `/resume`'s "Other" tab | **No** (zero `mtime` changes observed) | No |
| `~/.gemini/antigravity-ide/` | Antigravity IDE | **No** (not referenced in startup logs) | **No** (zero `mtime` changes observed) | No |
| `~/.agents/skills/` | Cross-tool Unmanaged Skills (`skills.sh`, Codex, etc.) | Yes (suppressed per-profile via `skills.json` `exclude`) | **No** | No |

### Authentication

- **Native macOS Keychain (verified default):** Works silently with real `$HOME` and `--add-dir`. No credentials are read, copied, printed, or stored by Cosplay, and **no separate login is required** (no owner exception needed).
- **Relocated `$HOME` (tested & rejected):** Running `HOME=/tmp/... agy -p /skills` outside the sandbox failed silent auth (`Print mode: silent auth failed`) and initiated an interactive Google OAuth browser flow, because macOS Keychain lookup depends on `~/Library/Keychains/login.keychain-db` and account metadata under `~/.gemini/antigravity-cli/`.

### Interruption, Cleanup, and Resume Behavior

- **Interruption (`SIGINT` mid-turn):** `agy` terminated cleanly with exit code `1`, printed `error: interrupted` to `stderr`, emitted a terminal JSON event (`{"status":"ERROR","error":"interrupted","finished_reason":"interrupted"}`), left **zero** lingering child processes (`pgrep`), and left the fixture Git repo clean.
- **Resume (`--conversation <id>` and `-c` / `--continue`):**
  - `agy` persists `--add-dir` paths inside the saved conversation trajectory. Resuming Profile A's conversation (`agy --conversation <id>`, both with and without re-passing `--add-dir`) retained `PROFILE_A_MARKER_4412`, `PROJECT_NATIVE_MARKER_7391`, `profile-a-skill`, and the `caveman` exclusion.
  - **Cleanup invariant:** After deleting `/tmp/agy-spike/profile-a` and resuming the same conversation (`agy --conversation <id>`), `agy` exited `0` (`SUCCESS`) and **silently dropped** the missing `<env-dir>` — `PROFILE_A_MARKER_4412` and `profile-a-skill` disappeared, and `caveman` reappeared. Therefore `--add-dir` must point to an immutable cached `<env-dir>` that is not deleted on session exit.
  - `agy -c` / `--continue` uses `~/.gemini/antigravity-cli/cache/last_conversations.json`, which maps **one conversation ID per workspace path** (not per Profile). In the concurrent test, `/private/tmp/agy-spike/project` held only Profile B's ID (whichever exited last); resuming a specific Profile session requires `--conversation <id>` or `/resume`.
  - `agy conversations clean --yes <id...>` deletes saved conversations cleanly (`--yes` must precede positional IDs due to Go's `flag` parser).

### Documentation vs. Observed Behavior Discrepancies

| Area | Official Docs (`antigravity.google/docs`) | Observed in `agy 1.5.25` | Impact on Cosplay |
| --- | --- | --- | --- |
| **`~/.agents/skills/` discovery** | Omitted from `customization-discovery.md` and `skills.md` (mentioned only in `agy changelog`). | Discovered by default (`35` skills on test host) and suppressible via `.agents/skills.json` `exclude`. | Scan `~/.agents/skills/` and add unselected names to `.agents/skills.json` `exclude`. |
| **`agy -p /skills` vs live prompt for `~/.gemini/skills/`** | `customization-discovery.md` states `~/.gemini/skills/` and `~/.gemini/antigravity-cli/skills/` ignore `skills.json` `exclude`. | `agy -p /skills --output-format json` hides excluded `~/.gemini/skills/*` entries, **but the live model prompt still injects them**. | Never treat `agy -p /skills` as proof of isolation; inspect `~/.gemini/skills/` and `~/.gemini/antigravity-cli/skills/` directly on disk and fail closed. |
| **`--settings` flag** | Absent from `cli/reference.md`. | Present in `agy --help` (`1.5.25`) for session-only `settings.json` overrides (never saved). | Usable for optional validated profile settings without mutating global `settings.json`. |
| **`SIGINT` JSON `status` field** | `cli/headless.md` documents `"status": "INTERRUPTED"`. | Emits `"status": "ERROR"` with `"error": "interrupted"` and `"finished_reason": "interrupted"`, exit code `1`. | Check `finished_reason`/`error` alongside non-zero exit status. |
| **Bundled Skills exclusion matching** | `customization-discovery.md` states `exclude` matches by folder name. | Confirmed for Bundled Skills (`antigravity_guide`, `agy-customizations`): matches **directory name** (`antigravity_guide`), not hyphenated frontmatter name (`antigravity-guide`). | Keep Bundled Skills allowed by default; match directory name if ever excluding. |

### Windows Empirical Verification (`agy 1.5.26`, `win32` `x64`)

**Verified on:** `2026-12-08`  
**Installed binary:** `C:\Users\loren\AppData\Local\agy\bin\agy.exe`, version `1.5.26` (resolved via `PATHEXT`)  
**Platform:** Windows 11 Pro `26H2` (`10.0.26300.9974`, `x64`)  
**Repro:** `bun run smoke:native tests/smoke/agy-native.test.ts` (opt-in `COSPLAY_NATIVE_SMOKE=1`)

**Verdict on Windows:** **Conditional Go** (fail-closed), matching macOS strict-isolation guarantees with zero Windows-only escape hatches.

- **Config & customization paths on Windows:** `%LOCALAPPDATA%\agy\bin\` holds only the CLI executable; all customization discovery uses `%USERPROFILE%\.gemini\` (`config/`, `skills/`, `antigravity-cli/`) and `%USERPROFILE%\.agents\skills\`, matching macOS. Cosplay's `USERPROFILE`-first home resolution ensures PowerShell, `cmd.exe`, and Git Bash (`C:\Program Files\Git\bin\bash.exe`) inspect the exact same home directory that native `agy.exe` reads.
- **Fail-closed blocking confirmed on live host:** Host `%USERPROFILE%\.gemini\skills\impeccable\SKILL.md` was present (not mutated). `AntigravityAdapter.inspectAmbient()` and `validate()` detected it on disk and failed closed with `AGY_UNSUPPRESSIBLE_GEMINI_SKILLS`. In a live `stream-json` turn, `impeccable` was hidden from `agy -p /skills --output-format json` yet **still leaked into the live model prompt (`has_impeccable: true`)**, confirming why fail-closed disk scanning of `%USERPROFILE%\.gemini\skills\` is essential on Windows as well as macOS.
- **Concurrent two-Profile isolation evidence (same clean Git fixture project):**
  - Host Unmanaged Skills present during test (untouched): `40` in `%USERPROFILE%\.agents\skills\`, `40` in `%USERPROFILE%\.gemini\config\skills\`, `5` plugins in `%USERPROFILE%\.gemini\config\plugins\`. Baseline `agy -p /skills --output-format json` returned `46` skills.
  - **Concurrent `/skills` inventory:** Profile A (`--add-dir <env-a>`, with `win-agy-profile-a` + same-name shadow `tdd`) saw `10` skills (`win-agy-profile-a`, `tdd`, `win-agy-proj-skill`, `7` bundled); Profile B (`--add-dir <env-b>`, with `win-agy-profile-b`) saw `9` skills (`win-agy-profile-b`, `win-agy-proj-skill`, `7` bundled). Zero cross-profile leakage and zero leaked skills from `%USERPROFILE%\.agents\skills\`, `%USERPROFILE%\.gemini\config\skills\`, or `%USERPROFILE%\.gemini\config\plugins\`.
  - **Live `stream-json` turns:** Both concurrent sessions reported exact Windows `init.cwd` matching `projectRealPath`. Profile A loaded `WIN_AGY_PROJECT_MARKER_7391` + `WIN_AGY_PROFILE_A_4412` cumulatively (zero Profile B marker), shadowed `tdd` with Profile A's copy (`SHADOW_TDD_WIN_5511`), and suppressed unmanaged skills (`grilling: false`); Profile B loaded `WIN_AGY_PROJECT_MARKER_7391` + `WIN_AGY_PROFILE_B_9927` (zero Profile A marker, `tdd: false`, `grilling: false`).
  - **Cleanup & zero mutation:** `agy conversations clean --yes <ids>` deleted both temporary conversations cleanly; `%USERPROFILE%\.gemini\config`, `%USERPROFILE%\.gemini\skills`, `%USERPROFILE%\.agents\skills`, and the fixture Git repo (`git status --porcelain == ""`) had zero mutations.
- **Native Windows Authentication:**
  - Silent authentication works out of the box via **Windows Credential Manager** (`LegacyGeneric:target=gemini:antigravity`) with real `USERPROFILE` and `--add-dir` — no re-login and no credential copying.
  - Testing relocated `USERPROFILE`/`HOME` showed `/skills` still accessed Windows Credential Manager, but immediately created a full fresh `.gemini/` directory tree (migration + `builtin/` extraction) in the relocated home and risks breaking Git/SSH/tool config; preserving real `USERPROFILE` with `--add-dir` remains the required mechanism.
- **Multi-shell compiled binary verification:** `cosplay.exe` (`harness list --json`, `inspect`) verified across PowerShell, `cmd.exe`, and Git Bash (`C:\Program Files\Git\bin\bash.exe`) with `platformVerification.status === "verified"` and zero `unverified on Windows` warnings.

---

## Claude Code (`claude`)

> Ticket 01 section. Owned by the ticket 01 spike: edit in place, never rewrite the file wholesale. Canonical copy: `spikes/01-claude-code/harness-compatibility-claude.md`.

### Verdict: Go on strict mode (mechanism 1). Verified 2026-12-07.

| | |
|---|---|
| Version | Claude Code 2.1.332 (`~/.local/bin/claude`). It auto-updated to 2.1.337 during the Orca run; results identical |
| Platform | macOS, Darwin 27.0.0, arm64 |
| Auth | Existing claude.ai OAuth login (`apiKeySource: none`), shared, no new login, no credentials read |
| Reproduce | `spikes/01-claude-code/run.sh` (print mode, about 10 Haiku prompts, cleans up). Orca check: `spikes/01-claude-code/orca-launch.sh`. Compiled binary concurrent smoke test: `COSPLAY_NATIVE_SMOKE=1 bun test tests/smoke/compiled-claude-native.test.ts` (verified `2026-12-08` on macOS `arm64`: end-to-end `init`, `profile create`, `skill import`, `skill enable`, `project add`, and concurrent `run` + `as` sessions via `bun build --compile` executable with zero cross-profile leakage and zero `~/.claude` or Git repo mutation). |

### Evidence method

Print-mode runs use `claude -p --output-format stream-json --verbose`. The `system/init` event lists `skills`, `plugins`, `agents`, `mcp_servers` and `memory_paths`; that is the inventory. Instruction loading is checked by counting marker strings in the session transcript (`~/.claude/projects/<cwd>/<session>.jsonl`), which holds the system-prompt snapshot and the `instructions` attachment for `CLAUDE.md`. Interactive runs were checked with `/skills` and Orca's agent state (see "Running inside Orca"). The model's answer is never the evidence.

Fixture (`make-fixture.sh`): a project with `CLAUDE.md` (`PROJECT_MARKER_7731`) and a project skill; profiles A and B, each with a unique skill and an instruction marker. The baseline global skills are the user's real `~/.claude/skills` entries. Those entries are symlinks into `~/.agents/skills`, so that folder is covered too.

### Mechanism 1 (verified): flags only, no global changes

```
claude --setting-sources project,local \
       --plugin-dir <compiled profile env as a plugin dir> \
       --append-system-prompt-file <compiled profile instructions> \
       --settings <file: {"autoMemoryEnabled":false, "statusLine": <user's statusLine, if any>}> \
       [--plugin-dir "$ORCA_CLAUDE_HOOK_PLUGIN_DIR"]   # inside Orca; keep CLAUDE_CODE_PLUGIN_DIRS
```

| Check (A and B concurrent, same project) | A | B |
|---|---|---|
| Own profile skill | `cosplay-profile-a:spike-profile-a-skill` | `cosplay-profile-b:spike-profile-b-skill` |
| Other profile's skill | absent | absent |
| User global skills / user plugins (93 skills in baseline → 20) | absent | absent |
| Own / other profile marker in transcript | yes / 0 hits | yes / 0 hits |
| Project `CLAUDE.md` (`instructions` attachment), project skill, real cwd | yes | yes |
| Interactive `/skills` (inside Orca) | only `cosplay-profile-a:…` + `spike-project-skill` | only `cosplay-profile-b:…` + `spike-project-skill` |

Interruption: in print mode, SIGINT to A gave `error_during_execution` and B finished `success`. Interactively, Ctrl-C in A showed "Interrupted" and B completed its turn. A's transcript was kept and resumed correctly with A's flags.

### Source categories

| Source | Suppressible? | How / notes |
|---|---|---|
| User global (`~/.claude/skills` incl. symlinked `~/.agents/skills`, `~/.claude/CLAUDE.md`, rules, commands, agents, user `settings.json` incl. hooks, statusLine, enabled plugins) | **Yes** | Leave `user` out of `--setting-sources` (docs agree) |
| Selected profile | Yes (added) | `--plugin-dir` (skills namespaced `cosplay-profile-<name>:`, "locked by plugin" in `/skills`); `--append-system-prompt-file` |
| Project (`CLAUDE.md`, `.claude/skills`, settings; `local` adds `CLAUDE.local.md`) | Kept, by design | `project,local` sources |
| Env-injected plugins (`CLAUDE_CODE_PLUGIN_DIRS`) | Yes, but keep for Orca | Orca's `orca-agent-view` holds hooks only, no skills |
| Bundled skills (`batch`, `code-review`, `simplify`, `loop`, `debug`, `verify`, …) | No | Present even with an empty `CLAUDE_CONFIG_DIR`. Enumerate. Bundled `code-review` shares a name with a user skill |
| Built-in plugins (`cc-plugin-agents-md`, `-plugin-authoring`, `-privacy`, `-telemetry`) | No | `@builtin` in `claude plugin list`. Enumerate |
| Auto memory (`~/.claude/projects/<cwd>/memory/`) | Yes, not via setting sources | Docs: loads regardless of `settingSources`. `autoMemoryEnabled:false` in `--settings` removed it (`memory_paths: null`); `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` also documented |
| `~/.claude.json` (user MCP, trust, account) | No | Read regardless (docs). claude.ai connector MCP servers appeared in some runs |
| Managed / server-managed policy | No | Always applies (docs). None on this machine |

### Rejected mechanisms

- **`CLAUDE_CONFIG_DIR` per profile:** isolates skills and instructions, but sessions fail with "Not logged in · Please run /login". It would need a separate login per profile (owner approval) and writes state into the profile dir.
- **`--bare`:** per `--help`, accepts only `ANTHROPIC_API_KEY`/`apiKeyHelper`, not OAuth. Not tested.

### Resume

| Resume of a profile-A session | Inventory | Instructions |
|---|---|---|
| `--resume <id>` + A's flags | A's | A's ✔ |
| `--resume <id>` + B's flags | **B's** | **A's** (system-prompt snapshot replayed) |
| `--resume <id>`, no flags | **all user skills** | A's |

Flags are not stored with the session, and transcripts live in the shared `~/.claude/projects/<cwd>/`. Native `claude -c`/`-r` can therefore reopen a profile session without isolation. The adapter must record session → profile, resume only with the same profile's flags, and refuse cross-profile resume.

**Status (v0.1):** not implemented. The adapter rejects `-c`/`-r` and there is no `cosplay resume` yet, so v0.1 offers no isolated resume path. In-session `/resume` cannot be blocked by flags and still lists other profiles' sessions. Tracked in `.scratch/cosplay-v0.1/issues/17-session-resume.md`.

### Running inside Orca (verified interactively 2026-12-07, Orca 1.4.284)

| Orca channel | What it does | With mechanism 1 |
|---|---|---|
| `CLAUDE_CODE_PLUGIN_DIRS` → `orca-agent-view` | Opens subagents from the Orca sidebar | Works if the env var is passed through |
| Status hooks (normally in user `settings.json`) | Orca agent state: working / done / needs permission | **Works** via `--plugin-dir "$ORCA_CLAUDE_HOOK_PLUGIN_DIR"` (`orca-status-hooks`) |
| `statusLine` (normally in user `settings.json`) | Prints nothing visible. `~/.orca/agent-hooks/claude-statusline.sh` POSTs usage/rate-limit data to Orca (`/statusline/claude`) | **Works** when the user's `statusLine` object is copied into the `--settings` file |

Evidence: two Orca terminals running `orca-launch.sh` (profile A with statusLine, profile B with `NO_STATUSLINE=1` as a control):
- `orca agent list` showed each session go `working` → `done`, with the correct `lastAssistantMessage` (`OK`, `OK-B`).
- The statusline stamp `$TMPDIR/orca-claude-statusline-last-<pane>` was written for A's pane at the end of its turn, and not for B's.
- `/skills` showed exactly the selected profile's skill plus the project skill in each.
- Neither Orca plugin contains `skills/`. A strict launch can verify that before passing them through.

Known Orca quirk, not caused by Cosplay: after Ctrl-C, `orca agent list` keeps showing the session as `working`. A plain `claude` session with the user's own settings and hooks shows the same, because no Stop hook fires on a user interrupt.

### Constraints for the adapter (ticket 09)

- Reserved passthrough flags: `--setting-sources`, `--plugin-dir`, `--append-system-prompt[-file]`, `--system-prompt[-file]`, `--settings`, `--add-dir`, `--bare`, `--resume`/`-r`, `--continue`/`-c`. Cosplay is meant to own resume; until that exists (ticket 17) these flags are simply rejected.
- With `user` dropped, the rest of the user's `settings.json` (model, permissions, other hooks, enabled plugins) no longer applies. Only `statusLine` is carried over, and other keys could be carried the same way if wanted. Profile settings go through the same `--settings` file.
- Untested alternative to plugin-namespaced skills: a skills dir passed via `--add-dir`, which the `project` source scans. It also grants file access.
- Quirk: the project's `CLAUDE.md` is skipped when the project lives under `/private/tmp/claude-*`. Fixtures live under `$HOME`.
- Record the harness version per launch; Claude Code auto-updates between sessions.

### Docs vs observation

- `--setting-sources` scope (`user` = `~/.claude/settings.json`, `CLAUDE.md`, rules, skills, commands, agents): matches.
- Auto memory and `~/.claude.json` are read regardless of `settingSources`: matches (auto memory loaded until disabled).
- `CLAUDE_CONFIG_DIR` is documented (Agent SDK hosting guide) but absent from `claude --help`.

### Windows Empirical Verification (`claude 2.1.339`, `win32` `x64`)

**Verified on:** `2026-12-08`  
**Installed binary:** `C:\Users\loren\.local\bin\claude.exe`, version `2.1.339 (Claude Code)` (resolved via `PATHEXT`)  
**Platform:** Windows 11 Pro `26H2` (`10.0.26300.9974`, `x64`)  
**Repro:** `bun run smoke:native tests/smoke/claude-native.test.ts tests/smoke/compiled-claude-native.test.ts` (opt-in `COSPLAY_NATIVE_SMOKE=1`)

**Verdict on Windows:** **Go** on strict mode (Mechanism 1, identical flags to macOS).

- **Native Windows Authentication:**
  - Reuses the existing claude.ai OAuth login (`apiKeySource: "none"`) stored natively in `%USERPROFILE%\.claude\.credentials.json` + `%USERPROFILE%\.claude.json` — no separate login and no credentials read or copied by Cosplay.
  - Empirically confirmed that relocating `USERPROFILE`/`HOME` fails immediately with exit code `1` (`Not logged in · Please run /login`), confirming Mechanism 1 (flags-only with real `USERPROFILE`) is required on Windows too.
- **Concurrent two-Profile isolation evidence (same clean Git fixture project):**
  - Baseline (no Cosplay flags): `92` skills (including `32` non-hidden user skills under `%USERPROFILE%\.claude\skills`, plus user plugins `render`, `understand-anything`, `anthropic-skills`).
  - Concurrent Profile A and Profile B (tested both via `ClaudeCodeAdapter` directly and end-to-end via compiled `cosplay.exe` using `run` + `as`):
    - `init.cwd` matched `projectRealPath`; `memory_paths` empty (`autoMemoryEnabled: false`).
    - Each session exposed exactly `20` skills: its own namespaced Profile skill (`cosplay-profile-<name>:<skill>`), the project skill, and `18` native bundled skills (`batch`, `claude-api`, `claude-approvals`, `code-review`, `dataviz`, `debug`, `design`, `design-sync`, `doctor`, `fewer-permission-prompts`, `loop`, `plugin-authoring`, `run`, `run-skill-generator`, `schedule`, `simplify`, `update-config`, `verify`). Zero cross-profile skills, zero non-bundled user skills, and zero user plugins leaked.
    - Deterministic transcript inspection under `%USERPROFILE%\.claude\projects\<encoded-win-path>\<session_id>.jsonl` (Windows paths encode as e.g. `C--Users-loren--cosplay-...`): Profile A contained Profile A + project `CLAUDE.md` markers and `0` hits for Profile B; Profile B contained Profile B + project `CLAUDE.md` markers and `0` hits for Profile A.
  - Zero mutation of `%USERPROFILE%\.claude\skills`, `%USERPROFILE%\.claude\settings.json`, and the fixture Git repo (`git status --porcelain == ""`); temporary fixture transcript directories under `%USERPROFILE%\.claude\projects\` are removed in cleanup.
- **Windows-specific observations:**
  - Unlike macOS `/private/tmp/claude-*`, projects located under Windows `%TEMP%` (`%USERPROFILE%\AppData\Local\Temp\...`) **do** load project `CLAUDE.md` normally.
  - Running inside Orca on Windows (`CLAUDE_CODE_PLUGIN_DIRS` and `ORCA_CLAUDE_HOOK_PLUGIN_DIR` under `%APPDATA%\orca\...`) passed hooks-only verification and carried `statusLine` cleanly without mutating user `settings.json`.
  - Compiled `cosplay.exe` verified across **PowerShell**, **`cmd.exe`**, and **Git Bash** (`C:\Program Files\Git\bin\bash.exe`) with `harness list --json`, `inspect`, `run`, and `as` (`platformVerification.status === "verified"`, zero `unverified on Windows` warnings).

### Not verified

- **Linux (`linux`)**: Neither `claude` nor `agy` has been empirically verified on a Linux host yet. Both remain launchable on Linux with full fail-closed checks active, while `cosplay harness list`, `cosplay inspect`, and `cosplay doctor` emit an explicit `unverified on Linux` warning until live Linux verification is recorded here.
