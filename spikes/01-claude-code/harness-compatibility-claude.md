## Claude Code (`claude`)

> Ticket 01 section. Owned by the ticket 01 spike: edit in place, never rewrite the file wholesale. Canonical copy: `spikes/01-claude-code/harness-compatibility-claude.md`.

### Verdict: Go on strict mode (mechanism 1). Verified 2026-12-07.

| | |
|---|---|
| Version | Claude Code 2.1.332 (`~/.local/bin/claude`). It auto-updated to 2.1.337 during the Orca run; results identical |
| Platform | macOS, Darwin 27.0.0, arm64 |
| Auth | Existing claude.ai OAuth login (`apiKeySource: none`), shared, no new login, no credentials read |
| Reproduce | `spikes/01-claude-code/run.sh` (print mode, about 10 Haiku prompts, cleans up). Orca check: `spikes/01-claude-code/orca-launch.sh` |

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

- Reserved passthrough flags: `--setting-sources`, `--plugin-dir`, `--append-system-prompt[-file]`, `--system-prompt[-file]`, `--settings`, `--add-dir`, `--bare`, `--resume`/`-r`, `--continue`/`-c`. Cosplay owns resume.
- With `user` dropped, the rest of the user's `settings.json` (model, permissions, other hooks, enabled plugins) no longer applies. Only `statusLine` is carried over, and other keys could be carried the same way if wanted. Profile settings go through the same `--settings` file.
- Untested alternative to plugin-namespaced skills: a skills dir passed via `--add-dir`, which the `project` source scans. It also grants file access.
- Quirk: the project's `CLAUDE.md` is skipped when the project lives under `/private/tmp/claude-*`. Fixtures live under `$HOME`.
- Record the harness version per launch; Claude Code auto-updates between sessions.

### Docs vs observation

- `--setting-sources` scope (`user` = `~/.claude/settings.json`, `CLAUDE.md`, rules, skills, commands, agents): matches.
- Auto memory and `~/.claude.json` are read regardless of `settingSources`: matches (auto memory loaded until disabled).
- `CLAUDE_CONFIG_DIR` is documented (Agent SDK hosting guide) but absent from `claude --help`.

### Not verified

- Linux.
