# Cosplay — Engineering Handover

**Repository:** `agent-cosplay`  
**Executable:** `cosplay`  
**Tagline:** Same agent. Different character.  
**Status:** Proposed implementation specification, v0.1  
**Audience:** Coding agents and maintainers

## 1. Mission and context

Cosplay is a local-first, harness-agnostic environment manager for AI agents. A developer may use the same coding harness for software engineering, marketing, game creation and experimental workflows, each requiring different instructions and skills. Installing all skills globally creates overlap and irrelevant capabilities; repeatedly installing and uninstalling them is cumbersome. Installing skills into every project repository is explicitly undesirable.

Cosplay separates four concepts: a **profile** defines how an agent works; a **skill registry** stores capabilities independently of their activation; a **project** defines where work happens; and a **harness** executes the session. A launch combines these with optional session overrides. The actual project should not need Cosplay-specific files.

The owner selected the names Cosplay and `agent-cosplay`. Other technical choices in this document are recommended defaults, not claims of already implemented or tested behavior. No source repository or existing implementation has been inspected.

## 2. Product requirements

- Install a skill once and selectively expose it to any number of profiles. Disabling a skill must not uninstall it.
- Each profile has its own `AGENTS.md` and declarative configuration. Profiles may represent coding, marketing, game development or experimental workflows.
- Keep skills and configuration outside project repositories. Do not create, modify or delete project configuration as a side effect of launch.
- Launch a chosen harness in the actual project directory with the chosen profile. Registered project aliases and arbitrary paths are supported.
- Preserve native harness interactivity, terminal behavior, authentication and normal project-specific instructions where supported.
- Support simultaneous sessions with different profiles without mutating shared global skill directories during launch.
- Provide an interactive launcher and scriptable CLI. Make effective configuration inspectable and failures actionable.
- Keep user configuration portable and version-controllable; exclude secrets, caches, session state and machine-specific paths as appropriate.
- Allow optional profile-local project navigation symlinks, but never depend on them for instruction discovery or isolation.

### Non-goals for v0.1

No hosted service, database, web UI, model proxy, autonomous orchestration, security sandbox implementation, semantic overlap detection, benchmark suite, team sharing, or remote execution. Do not reinvent a harness's own permissions or authentication. Do not promise all harnesses have identical behavior.

## 3. Architecture and invariants

```mermaid
flowchart TD
    P[Profile definitions] --> R[Profile resolver]
    S[Skill registry and lockfile] --> R
    W[Project registry or explicit path] --> R
    O[Session overrides] --> R
    R --> V[Validation and diagnostics]
    V --> C[Environment compiler]
    C --> A[Harness adapter]
    A --> L[Session launcher]
    L --> H[Native interactive harness in actual project directory]
```

The core owns the canonical profile, not native harness configuration formats. Adapters translate it into supported harness-specific inputs. Runtime files are derived artifacts. The registry is not a globally discoverable skill directory.

**Invariants:** no silent skill leakage; no destructive modification of existing global or project config; no shell interpolation of user-provided arguments; no credential export into configuration repositories; immutable resolved skill versions for active sessions; explicit reporting of unsupported isolation or configuration features. An adapter must fail closed when strict profile isolation cannot be established, rather than silently launching with unexpected skills. An opt-in degraded launch may be added later with clear warnings.

Configuration isolation is not a filesystem security boundary. A harness can still access other files according to its native permissions. Concurrent sessions in the same working tree can conflict over source edits; profile isolation does not resolve that problem.

## 4. Filesystem layout

Recommended configuration repository (can be a private Git repository separate from the application source):

```text
~/.cosplay/
├── cosplay.yaml
├── AGENTS.md                 # optional common instructions
├── profiles/
│   ├── coding/
│   │   ├── profile.yaml
│   │   ├── AGENTS.md
│   │   ├── skills/            # optional user-authored profile-local skill dirs
│   │   └── harnesses/         # optional native config fragments
│   ├── marketing/
│   ├── game-dev/
│   └── experimental/
├── skills.lock.yaml
├── projects.yaml             # machine-local by default (gitignored)
├── projects.example.yaml
├── shared/                   # optional reusable instructions/templates
└── .gitignore
```

Runtime and registry (default under `$XDG_DATA_HOME/cosplay` or `~/.local/share/cosplay`; platform path selection belongs in a single module):

```text
<cosplay-data>/
├── registry/
│   └── <source-namespace>/<skill>/<revision>/
│       ├── SKILL.md
│       ├── references/
│       └── scripts/
├── environments/
│   └── <profile>/<harness>/<content-hash>/
├── sessions/
│   └── <session-id>/
│       ├── manifest.json
│       └── runtime/
└── tmp/
```

The registry is conceptually the Wardrobe; use conventional terms in CLI/schema, playful language in UI. Store registry provenance and immutable revision references in the lockfile. Local authored skills can live in the version-controlled profile or shared directory and must be snapshotted before launch. Third-party fetched files remain in the data directory; reproducibility comes from the lockfile, not committing caches. Project paths commonly differ across machines. Do not commit symlinks to machine-specific project directories.

The actual projects remain in e.g. `~/dev/allsight` or `~/dev/my-saas`. A profile may optionally have a `projects` symlink for browsing, but launching must resolve the real project path and must not rely on parent-directory discovery.

## 5. Canonical configuration (proposed schema)

Use YAML with strict validation (Zod or equivalent), `schema_version: 1`, actionable errors with file paths, and deterministic normalization. Resolve relative paths with respect to the declaring file. Expand leading `~` explicitly; no arbitrary shell expansion. Never accept unvalidated path traversal for profile names or registry identifiers.

`cosplay.yaml`:

```yaml
schema_version: 1
default_profile: coding
default_harness: agy
skills:                     # global skills: added to every profile, no per-profile opt-out in v0.1
  - mattpocock/skills/grilling
```

`profiles/coding/profile.yaml`:

```yaml
schema_version: 1
name: coding
description: General software engineering
default_harness: agy
instructions: AGENTS.md
skills:
  - owner/toolkit/brainstorming
  - owner/toolkit/systematic-debugging
  - owner/design/frontend-design
harnesses:
  agy:
    config: harnesses/agy.json  # native format unverified; see ticket 02
  claude:
    config: harnesses/claude.json
```

Native config fragments are optional. The adapter validates supported fields and refuses fragments that undermine isolation or security. Do not invent native harness settings. Preserve native defaults unless explicitly overridden. Avoid exposing credentials in YAML or diagnostics.

`projects.yaml`:

```yaml
schema_version: 1
projects:
  allsight:
    path: ~/dev/allsight
    default_profile: coding
    default_harness: agy
  my-saas:
    path: ~/dev/my-saas
    default_profile: coding
  my-game:
    path: ~/dev/my-game
    default_profile: game-dev
```

`skills.lock.yaml` (illustrative, hashes and revisions are populated from actual sources):

```yaml
schema_version: 1
skills:
  owner/design/frontend-design:
    source: https://github.com/owner/design.git
    subpath: skills/frontend-design
    revision: <full-commit-sha>
    integrity: <sha256-content-digest>
```

Use qualified IDs internally to avoid short-name collisions. A short name can be accepted only when it resolves unambiguously. For v0.1 one pinned revision per qualified ID in the active configuration is sufficient; immutable registry storage permits future multi-version selection. Existing sessions retain their resolved content even after updates. Profile-local skills use a distinct namespace and the same collision checks.

## 6. Resolution and policy

1. Resolve project from alias or path (`.` means caller cwd); validate that it exists and is a directory. Explicit path syntax distinguishes paths from aliases; report ambiguous or missing targets.
2. Resolve profile: explicit CLI option > project default > global default > interactive selection/error in non-interactive mode.
3. Resolve harness: explicit CLI option > project default > selected profile default > global default > interactive selection/error.
4. Load optional common instructions and selected profile instructions in that order. Preserve provenance. Project-native instructions remain handled by the harness; verify actual precedence in each adapter. Do not claim that profile directives override system or safety policies.
5. Resolve the profile's skill references against the lockfile and validate content digests, entry files and visible-name collisions. Missing skill or lock entry fails with remediation command.
6. Apply optional session additions/removals (planned v0.2); reject conflicting overrides explicitly. Sort/normalize resolved data for stable manifests, preserving declared instruction ordering.
7. Validate harness configuration and capabilities. Inspect ambient skill sources and report unmanaged skills that cannot be suppressed.
8. Compile a content-addressed environment, create private session runtime state, and launch with real project cwd.

Future inheritance: single parent initially, acyclic graph, parent instructions then child instructions, parent skills then explicit `add`/`remove`; scalar values override, native config merge is adapter-defined. Reject cycles, unknown parents and conflicting names. Do not implement generic deep merge of arbitrary native configurations. Skill packs and multi-parent inheritance are later extensions.

## 7. CLI contract

Canonical launch syntax is project-first, so commands remain consistent across previous brainstormed alternatives. `cosplay as` is a convenience alias, not a second engine.

```bash
cosplay init
cosplay                              # interactive launcher
cosplay run allsight
cosplay run allsight -p marketing -H claude
cosplay run . -p coding -H agy
cosplay run ~/dev/new-project -p coding
cosplay run allsight -H agy -- <native-harness-args>
cosplay as coding -w allsight -- agy
```

For `as`, `-w` selects workspace; after `--`, the first token must be a supported harness ID and remaining tokens are native arguments. Defaults to current directory if `-w` omitted. Reserve adapter-owned flags (home/config/cwd/instruction options) to avoid bypassing the selected environment; validate passthrough. Do not execute arbitrary binaries through this syntax.

| Command | Behavior | Target |
|---|---|---|
| `init` | Create missing configuration skeleton; never overwrite | v0.1 |
| `profile list/create/edit` | Inspect, scaffold, open profile in editor | v0.1 |
| `skill install <source>` | Fetch and pin every skill in the source's skill package (or one with `--subpath`); never enables | v0.1 |
| `skill enable/disable <id\|package> -p <profile>` | Change profile selection only; a package ID expands to its member skill IDs | v0.1 |
| `skill list` | List registry grouped by skill package, with usage; optional profile filter | v0.1 |
| `skill import <path>` | Copy existing complete skill directory; never remove source | v0.1 |
| `skill import --global` | Import all of `~/.agents/skills`, grouped by package via `.skill-lock.json`; print a removal report, never delete | v0.1 |
| `project add <path> [--name <alias>]` | Validate and register project | v0.1 |
| `project list` | Show aliases and defaults | v0.1 |
| `harness list` | Detect available supported installations | v0.1 |
| `run`, `as` | Resolve, validate, launch native harness | v0.1 |
| `inspect <project> [-p ...] [-H ...]` | Show effective instructions, skill IDs, origins and launch diagnostics without launching | v0.1 |
| `doctor` | Check config, harnesses, ambient skills and isolation | v0.1 |
| `profile fork/diff/delete/merge` | Experiment and promote configurations | v0.2 |
| `skill update/prune` | Explicit updates and safe garbage collection | v0.2 |
| `run --with/--without` | Temporary session-only skill overrides | v0.2 |
| `sync` | Rebuild derived environments from pinned config | v0.2 |

All writes should be atomic with locking where concurrent writers are possible. Never delete a project with a registry command. Non-interactive commands fail with nonzero status and actionable stderr. Support `--help`, `--version`, and machine-readable `--json` on inspection/list commands where practical. Keep interactive prompts out of non-TTY pipelines. Preserve child exit status and forward signals to the child process.

Interactive launcher: select project (registered or current), profile, harness; show resolved skills and warnings; confirm launch; fuzzy search and recents can follow later. Use simple prompts before building a full TUI.

## 8. Skill registry implementation

Accept a local skill directory and Git repository plus explicit skill subpath/revision in the initial implementation. Support skills.sh-style source specifiers as a convenience only after validating the actual source resolution contract; do not assume a private registry API exists. A Git repository is a skill package: install every candidate skill in it by default, or a single skill with an explicit subpath. Never run installation scripts automatically.

Installation flow: fetch into a temporary directory; resolve immutable commit; locate and validate `SKILL.md` and its frontmatter; preserve the entire skill directory including referenced assets; reject escaping symlinks, unsafe paths and duplicate visible names; calculate deterministic integrity digest; atomically publish immutable registry revision and update lockfile. Treat third-party skills as untrusted content. Show source, revision and whether executable scripts are present before installation where practical. A skill is not safe merely because its manifest validates.

### Skill packages and global skills

A skill package is the group of skills sharing one source. Its ID is the qualified skill ID minus the last segment (`mattpocock/skills/tdd` belongs to `mattpocock/skills`); local imports with no known source belong to `local`. Packages are a grouping and selection aid only: enabling a package writes its current member skill IDs into the profile, so profiles stay explicit and reproducible, and "all but one" is enable-package then disable-skill. Skills added to a package by a later update are reported, not enabled. `skill enable/disable` resolves its argument as exact skill ID, then exact package ID, then unambiguous short name; anything ambiguous fails with the candidates listed. `profile create` in a TTY offers a picker where a whole package can be ticked or opened to select individual skills.

`skill import --global` reads `~/.agents/skills` and, where present, skills.sh's `~/.agents/.skill-lock.json` to recover each skill's source package. It prints a report of native global folders that are now safe to remove; Cosplay never deletes them. Global skills are a `skills:` list in `cosplay.yaml` added to every profile; profiles cannot opt out in v0.1. Skill folders the harness discovers natively are unmanaged skills and count as leaks in strict mode.

Materialization may use read-only copies or symlinks only where the target harness supports them. Prefer copying for v0.1 to avoid discovery and sandbox ambiguity. Do not hardlink writable registry files. Validate that the materialized content matches the digest. Never mutate registry revisions in place. An interrupted install should leave previous config valid and may leave only recoverable temporary files.

## 9. Harness adapters and technical spike (implementation gate)

**The primary technical risk is profile isolation with working native authentication.** Run a capability spike before building broad CLI features. Current harness behavior is version-dependent; the mechanisms below are hypotheses to verify against installed versions and current official documentation, not tested integration contracts.

| Harness | Candidate mechanisms | Critical verification |
|---|---|---|
| Antigravity (`agy` CLI) | Native config/state directory under `~/.gemini/antigravity-cli` (relocation mechanism unverified), generated `AGENTS.md`/`GEMINI.md`, native config and skill controls | Discovery of `$HOME/.agents/skills`, `~/.gemini/skills`, state shared with the Antigravity IDE and Gemini CLI, project skills, bundled skills, auth and resume behavior |
| Codex (deferred) | `CODEX_HOME`, generated `AGENTS.md`, native config and skill controls | Deferred: owner has no Codex subscription; same checks as Antigravity when resumed |
| Claude Code | `CLAUDE_CONFIG_DIR`, generated `CLAUDE.md`, native settings and supported directory flags | Global/plugin/project skill discovery; instruction precedence; auth/keychain and session state |
| OpenCode (v0.2) | `OPENCODE_CONFIG_DIR`, native JSON config and instructions | Layered config, global discovery and plugin behavior |

Reference starting points (verify current docs during implementation):
- Antigravity: https://antigravity.google/docs (verify) and `agy --help`
- Codex (deferred): https://developers.openai.com/codex/ and https://github.com/openai/codex
- Claude Code: https://code.claude.com/docs/
- OpenCode: https://opencode.ai/docs/

For each initial harness, install or locate the executable, record version and platform, and test in a disposable environment. Create a baseline global skill, two unique profile skills, two profile instruction markers and a clean fixture project with native instructions. Launch both profiles concurrently. Verify that profile A cannot discover profile B's skill through native skill inventory and vice versa, that profile instructions are loaded, that real cwd and project-native instructions work, and that exiting one does not affect the other. Verify authentication through supported native mechanisms without printing or copying secrets into tracked files. Test interruption, cleanup and native resumption behavior. Use deterministic discovery/config inspection where available; an LLM response alone is insufficient evidence of strict isolation.

Document whether each source category (global, selected profile, project, plugin, bundled) is suppressible. By design, Cosplay controls user-managed profile skills; native bundled capabilities and existing project-provided skills may be allowed and clearly enumerated, but unselected user-managed global skills must not leak in strict mode. If a harness cannot enumerate or suppress relevant ambient sources, mark strict support unverified and block strict launch. Do not rename or swap users' global folders at runtime. Do not change `$HOME` blindly: it can break authentication, tools and Git. An isolated home or OS sandbox is only a possible future opt-in strategy after verification, not a default workaround.

If only one initial adapter meets the gate, ship that adapter first and report the blocker for the other. Do not simulate support. Native auth can remain shared if supported; if the only supported approach requires separate login, disclose it and obtain owner approval before adopting that design. Never read or reserialize credentials unnecessarily.

### Adapter interface (illustrative TypeScript)

```ts
interface HarnessAdapter {
  readonly id: string;
  detect(): Promise<HarnessInstallation | null>;
  capabilities(installation: HarnessInstallation): Promise<Capabilities>;
  validate(context: LaunchContext): Promise<Diagnostic[]>;
  prepare(context: LaunchContext): Promise<LaunchSpec>;
  cleanup(session: SessionManifest): Promise<void>;
}
interface LaunchSpec {
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}
```

`LaunchContext` includes installed version, resolved profile, resolved project, pinned skills, runtime path and validated native args. The core owns resolving profiles and sessions; adapters own native filenames, flags, environment variables and compatibility checks. Never pass arbitrary untrusted config directly to a shell. Environment values containing secrets must not appear in inspection output or manifests. Preserve required inherited environment variables only as appropriate for the verified adapter behavior.

## 10. Runtime and session lifecycle

Runtime environment cache keys include canonical resolved configuration, instruction contents, skill digests, adapter version, harness version and any relevant machine/project inputs. Use deterministic hashing and atomic publication to avoid concurrent partial environments. A saved environment is immutable; mutable harness state must live separately (session-specific or profile-specific as required by actual harness behavior). Do not assume a harness can consume a read-only config home; test and separate writable state when necessary.

Session manifest fields: schema version, session ID, timestamps, status, profile name and snapshot hash, project real path, harness ID/version, adapter version, skill IDs/revisions/digests, runtime path and optional native session ID when reliably obtainable. Exclude tokens, credentials and raw environment. v0.1 tracks process lifecycle, not full conversation history or automatic resume.

Launch using inherited stdin/stdout/stderr and a native subprocess (no shell). Preserve interactive TTY behavior; validate Ctrl-C, terminal resize and exit status on target platform. Mark interrupted sessions appropriately and retain useful diagnostics. Use guarded cleanup of owned runtime paths only; do not delete a live session or referenced revision. Cache GC is deferred; temporary-file recovery is required.

## 11. Implementation stack and suggested code layout

TypeScript + Bun; Commander.js (CLI), Clack Prompts (interactive UI), Zod (validation), a maintained YAML parser, native filesystem APIs and Bun.spawn. Use `bun:test`; use process and filesystem abstractions where useful for testing. No database initially. Aim for a compiled executable once runtime behavior is stable. macOS and Linux are recommended initial targets; Windows support is deferred pending platform-specific testing.

```text
agent-cosplay/
├── package.json
├── tsconfig.json
├── README.md
├── src/
│   ├── cli/                 # parser, commands, interactive launcher
│   ├── config/              # schemas, loading, paths, atomic writes
│   ├── profiles/            # CRUD and resolver
│   ├── skills/              # sources, registry, integrity, activation
│   ├── projects/            # aliases, paths, defaults
│   ├── harnesses/           # contract, detection, adapters
│   │   ├── agy.ts
│   │   └── claude.ts
│   ├── runtime/             # compiler, cache, sessions, process launcher
│   └── diagnostics/         # doctor, inspect, redaction
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
└── docs/
    ├── architecture.md
    └── harness-compatibility.md
```

Keep modules small and dependency direction explicit. CLI commands call application services; services depend on domain contracts; adapters implement external integrations. Prefer plain typed data over unnecessary framework abstractions. Use temporary fixture homes for tests, never a developer's actual global config.

## 12. Milestones and implementation order

### M0 — Feasibility spike
- Verify two installed harnesses as described in section 9; record versions, exact native discovery paths, flags, auth behavior and limitations.
- Prove one harness can launch two isolated profile sessions in real working directories without shared configuration mutation.
- Present blockers and compatibility matrix. Proceed with only verified support.

### M1 — Core configuration and registries
- Scaffold repo, tooling, schemas, path helpers, `init`, profile and project commands.
- Implement local skill import, Git source acquisition, pinned lockfile, immutable registry and activation commands.
- Add unit tests for schema, paths, collisions, lockfile consistency and safe writes.

### M2 — Resolver and native launcher
- Implement deterministic profile/project resolution, environment compiler and runtime manifests.
- Implement verified adapter(s), launch passthrough validation and subprocess management.
- Add `inspect`, `doctor`, and integration tests with fake harnesses plus opt-in native smoke tests.

### M3 — MVP usability and packaging
- Interactive selection, `cosplay as`, help messages, migration documentation and error UX.
- Test concurrent launches, cancellation and existing auth. Document native limitations.
- Compile/distribute executable and provide quickstart for macOS/Linux. Do not publish packages or repositories without explicit approval.

## 13. Acceptance criteria (definition of done)

| ID | Scenario | Expected outcome |
|---|---|---|
| AC01 | Run `init` twice | Missing files created; existing user files unchanged |
| AC02 | Install a skill | Complete directory stored once with pinned provenance; no profile enabled implicitly |
| AC03 | Enable in two profiles, disable in one | Remaining profile and installed registry content unchanged |
| AC04 | Missing skill, invalid YAML, ambiguous short ID | Clear error, no launch or partial config mutation |
| AC05 | Launch alias or explicit path | Native process cwd equals real requested project path |
| AC06 | Select different profiles | Correct instructions and skill set materialized; unrelated user-managed skills not discovered in verified strict mode |
| AC07 | Two concurrent sessions | No global mutation or cross-profile leakage; independent runtime lifecycle |
| AC08 | Existing native auth | Works through verified mechanism; otherwise explicit compatibility blocker, no credential leakage |
| AC09 | Inspect/doctor | Reports resolved settings, provenance, native versions and unsupported isolation without exposing secrets |
| AC10 | Interrupt or child exits nonzero | Correct exit behavior, no corrupted registry/config or destructive cleanup |
| AC11 | Launch against clean Git project | No Cosplay-created project files; verify working tree before/after using inert test harness |
| AC12 | Malicious paths/symlinks or reserved flag passthrough | Reject without writes outside owned paths or policy bypass |
| AC13 | Interactive and non-interactive | TTY selection works; script mode never hangs for input |
| AC14 | Native adapter compatibility | Versioned evidence for each claimed supported harness; fake harness tests alone are insufficient |

Testing: unit tests for pure resolution and normalization, filesystem integration tests in temporary roots, fake executable argument/env/cwd capture with redaction, and optional native smoke tests requiring the user's environment. Verify path spaces, Unicode, symlinks, failed downloads, stale cache recovery, concurrent writes and invalid config. Keep tests deterministic and avoid paid model calls in routine CI.

## 14. Future roadmap (not MVP scope)

- v0.2: Codex adapter (deferred from v0.1), OpenCode adapter, inheritance, profile fork/diff/merge, temporary `--with`/`--without` overrides, multiple pinned versions, explicit updates and safe pruning, richer diagnostics.
- v0.3: MCP configurations, subagents, commands, hooks, model and permission profiles, skill packs (user-curated bundles; source-defined skill packages already ship in v0.1), optional Git worktrees and native session resume with immutable snapshots.
- v1.0 possibilities: remote profile sync/SSH launch, shareable templates, harness adapter extensions, semantic skill conflict hints, profile benchmarking and cross-machine portability.
- Future experiment workflow: fork stable profile, swap one skill, launch each in separate worktrees, compare changes and tests, selectively promote. Do not automatically merge competing config or code changes.

## 15. Agent execution instructions and open decisions

Begin by inspecting the actual repository (if present), its existing instructions, package tooling and installed harness versions. Do not overwrite existing work. Create an implementation plan mapped to M0–M3 and acceptance criteria; implement the spike first, with reproducible results. Where documentation conflicts with observations, record both. Prefer a small verified adapter over broad speculative compatibility. Maintain README quickstart and compatibility documentation as work progresses. Run tests and report actual commands/results, not assumed passes.

The owner has explicitly confirmed the project and repository names. The architecture carries forward the accepted brainstorm; specific schemas, flag precedence, storage paths, stack, MVP boundaries, strict-mode policy and initial OS targets in this document are proposed engineering decisions. The principal unresolved questions are native isolation/authentication feasibility, how existing global skills should be migrated without affecting other tools (v0.1 answer: `skill import --global` plus a removal report), and whether machine-specific native state can be safely shared. Migration must be opt-in and non-destructive; provide a report before suggesting removal of existing global skills. No live harness tests, package-name availability checks or source repository inspection were performed in preparing this handover.

**Success:** the owner can install skills once, maintain several independent profiles, and type `cosplay as coding -w allsight -- agy` (or the equivalent `run` command) to work in the real project with the intended verified environment, without manually reinstalling skills or writing Cosplay files into the project.
