# Cosplay (`agent-cosplay`)

**Same agent. Different character.**

Cosplay runs AI coding agents (Claude Code, Antigravity CLI) with different instructions and skills for each task. It works locally, supports more than one harness, and installs nothing globally. Skills never go into your global agent config, Cosplay never writes files into your project repositories, and you never log in a second time.

```bash
cosplay run my-app -p reviewer      # Claude Code in ~/dev/my-app, with only the "reviewer" instructions and skills
cosplay run my-app -p coding        # same repo, same agent, a different character, at the same time
```

---

## Table of Contents

- [Why Cosplay](#why-cosplay)
- [Features](#features)
- [How It Works](#how-it-works)
- [Installation](#installation)
- [Quickstart](#quickstart)
- [Usage](#usage)
- [Configuration Reference](#configuration-reference)
- [Supported Harnesses](#supported-harnesses)
- [Environment Variables](#environment-variables)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

---

## Why Cosplay

Coding agents load their instructions and skills from global locations such as `~/.claude/`, `~/.agents/skills/` and `~/.gemini/`. As a result:

- Every session gets every skill you have ever installed, so context fills up and unrelated skills trigger by accident.
- Switching between a "careful reviewer" setup and a "fast prototyper" setup means editing global files by hand.
- Two sessions with different setups can't run side by side.
- Committing per-task agent config into a project repo pollutes it for everyone else.

Cosplay fixes this with **Profiles**. A profile is a named set of instructions and skills. Cosplay compiles each profile into an isolated, content-addressed environment and launches the native harness in your real project directory with only that profile's character loaded.

---

## Features

- **Profiles.** Each profile has its own `AGENTS.md` instructions and an explicit list of skills, plus an optional default harness. Instructions in `~/.cosplay/AGENTS.md` are shared by every profile.
- **Strict isolation.** User-global skills, rules, `CLAUDE.md`, plugins and auto memory are suppressed for each session. If the harness can't guarantee isolation, Cosplay **fails closed** and tells you how to fix the problem. It does not launch a leaky session.
- **Immutable skill registry.** Skills are stored once, verified by digest, and pinned in a lockfile (`skills.lock.yaml`). Installing a skill never changes a profile without you asking.
- **Skill packages.** Install a whole Git repository of skills (`owner/repo`) or import local skill directories (`local/...`). You can enable a whole package in one command, and the profile still lists every skill ID it uses.
- **Git installs with pinning.** `cosplay skill install <git-url> --rev <ref> --subpath <dir>` installs skills from https, ssh, `git@` or `file://` sources.
- **Project aliases.** Register directories once with a default profile and harness, then launch by name. Any path (`.`, `~/dev/app`) also works.
- **Concurrent sessions.** Run several profiles at once, in the same repo or in different repos. Each session has its own runtime directory and manifest.
- **Native authentication.** Cosplay uses the harness's existing login (OAuth or Keychain). It never reads, copies or stores credentials, and it never relocates `$HOME`.
- **Project-native config respected.** A project's own `AGENTS.md`, `CLAUDE.md` and project skills still load, as the project's authors intended.
- **Inspect before you launch.** `cosplay inspect` shows the resolved profile and harness, where each instruction comes from, the skills, and any ambient sources. It shows the same diagnostics a launch would check, and it writes nothing.
- **Doctor.** `cosplay doctor` validates config, lockfile and registry consistency, the installed harnesses, Unmanaged Skills, and whether isolation is supported.
- **Interactive launcher.** Running a bare `cosplay` in a terminal gives you a guided picker for project, profile and harness. `profile create` also lets you pick skills from a package picker.
- **Scriptable.** Most read commands accept `--json`. Prompts only appear when the session is an interactive TTY.
- **Dual distribution.** Install globally with `npm install -g` or `bun install -g` (bundled Node 20+ ESM CLI), or build a zero-dependency standalone executable (`cosplay` on macOS/Linux, `cosplay.exe` on Windows).

---

## How It Works

```
 ~/.cosplay/                        Data dir (OS default):
 (%USERPROFILE%\.cosplay on Win)    - macOS/Linux: ~/.local/share/cosplay ($XDG_DATA_HOME/cosplay)
 ├── cosplay.yaml   (globals)       - Windows:     %LOCALAPPDATA%\cosplay
 ├── AGENTS.md      (common)        ├── registry/      immutable, digest-verified skills
 ├── profiles/<name>/               ├── environments/  compiled, content-addressed envs
 │   ├── profile.yaml               ├── sessions/      per-launch runtime + manifest
 │   └── AGENTS.md                  └── tmp/
 ├── projects.yaml  (aliases)
 └── skills.lock.yaml
```

Human-authored configuration lives in `~/.cosplay` (`%USERPROFILE%\.cosplay` on Windows) so it is easy to sync across macOS, Linux, and Windows with dotfiles (excluding machine-local `projects.yaml`). Machine-local runtime state lives in `%LOCALAPPDATA%\cosplay` on Windows (falling back to `~/AppData/Local/cosplay`) and `$XDG_DATA_HOME/cosplay` (default `~/.local/share/cosplay`) on Linux and macOS. Set `COSPLAY_DATA_DIR` to override the data directory on any OS.

When you run `cosplay run <target>`, Cosplay goes through these steps:

1. **Resolve.** Cosplay resolves the project (alias or path), the profile and the harness using the [precedence rules](#resolution-precedence).
2. **Check.** The harness adapter scans for ambient sources the harness would load by itself, such as user-global skills, rules, plugins and memory. It decides whether each one can be suppressed. If something can't be suppressed, the launch is refused before any state is created, and you get concrete steps to fix it.
3. **Compile.** Cosplay merges the common instructions with the profile's instructions. It copies the selected skills from the registry into an environment directory. The directory name is a hash of the profile snapshot, the skill digests, the harness version and the adapter version. A later launch with identical inputs reuses the cached environment. Environments are immutable and are kept after a session exits, so you can still inspect what a session ran with.
4. **Launch.** Cosplay starts the real harness binary in the **real project `cwd`**. It passes isolation flags that point at the compiled environment, and it forwards any native arguments you gave after `--`. Your existing native login is used as it is.
5. **Record.** Each session gets an ID, a runtime directory and a manifest (`running` → `completed` / `interrupted` / `failed`) under `sessions/`.

Cosplay isolates each harness with that harness's own flags:

| Harness | Isolation mechanism |
| --- | --- |
| Claude Code | `--setting-sources project,local` drops user scope. `--plugin-dir <env>` adds the profile's skills, `--append-system-prompt-file` adds its instructions, and session `--settings` turns off auto memory. |
| Antigravity CLI | `--add-dir <env>` with a generated `AGENTS.md` and `.agents/{skills,plugins,rules}.json` exclude manifests. Launch fails closed if unsuppressible global skills or rules exist. |

The full evidence, discovery matrices and known limits for each harness are in [docs/harness-compatibility.md](docs/harness-compatibility.md).

---

## Installation

Cosplay supports **macOS**, **Linux** (including WSL running natively as Linux), and **Windows** (PowerShell, `cmd.exe`, and Git Bash) through two distribution modes:

1. **Global package install (`npm install -g` or `bun install -g`)** running on **Node.js `>=20`** (no Bun required at runtime).
2. **Standalone compiled executables** (`cosplay` on macOS/Linux, `cosplay.exe` on Windows) built with `bun build --compile`.

### Prerequisites

- **Runtime (global npm install):** [Node.js](https://nodejs.org) `>=20`
- **Building from source / standalone binaries / Bun global install:** [Bun](https://bun.sh) `1.3+`
- **Git**, for `cosplay skill install`
- At least one supported harness on your `PATH`: `claude` and/or `agy`, already logged in

### Option 1: Install globally with `npm` (Node.js 20+)

> The package is currently `"private": true` while pre-release packaging is finalized, so pack a local tarball from a source checkout (building the self-contained `dist/cli.mjs` bundle via `prepack`) and install it globally:

```bash
git clone <this-repo> agent-cosplay
cd agent-cosplay
bun install
npm pack
npm install -g ./agent-cosplay-0.1.0.tgz
cosplay --version
```

Once published, this becomes `npm install -g agent-cosplay`.

### Option 2: Install globally with `bun`

```bash
git clone <this-repo> agent-cosplay
cd agent-cosplay
bun install
bun run build:node
bun install -g .
cosplay --version
```

Once published, this becomes `bun install -g agent-cosplay`.

### Option 3: Standalone compiled binary (`cosplay` / `cosplay.exe`)

Build a zero-dependency executable for your current OS (`dist/cosplay` on macOS/Linux, `dist/cosplay.exe` on Windows):

```bash
git clone <this-repo> agent-cosplay
cd agent-cosplay
bun install
bun run build
```

Verify the compiled binary:

- **macOS / Linux / Git Bash:** `./dist/cosplay --version`
- **Windows (PowerShell):** `.\dist\cosplay.exe --version`
- **Windows (`cmd.exe`):** `dist\cosplay.exe --version`

To cross-compile for a specific target platform:

```bash
bun run build:macos-arm64    # dist/cosplay-darwin-arm64
bun run build:macos-x64      # dist/cosplay-darwin-x64
bun run build:linux-x64      # dist/cosplay-linux-x64
bun run build:linux-arm64    # dist/cosplay-linux-arm64
bun run build:windows-x64    # dist/cosplay-windows-x64.exe
bun run build:windows-arm64  # dist/cosplay-windows-arm64.exe
```

You can also run directly from source without building: `bun run dev -- <command>`.

### Adding `cosplay` to `PATH`

If you installed via `npm install -g` or `bun install -g`, make sure your global bin directory (`npm prefix -g` / `~/.bun/bin`) is on `PATH`. If you built a standalone binary, copy or link it into a user bin directory:

#### macOS and Linux (`bash` / `zsh`, including WSL)

```bash
mkdir -p ~/.local/bin
ln -sf "$(pwd)/dist/cosplay" ~/.local/bin/cosplay
```

Ensure `~/.local/bin` is on `PATH` in `~/.zshrc` or `~/.bashrc`:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

#### Windows — PowerShell

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.local\bin" | Out-Null
Copy-Item ".\dist\cosplay.exe" "$env:USERPROFILE\.local\bin\cosplay.exe" -Force

# Add %USERPROFILE%\.local\bin to your user PATH (open a new terminal afterward)
$binDir = "$env:USERPROFILE\.local\bin"
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($userPath -split ";" | Where-Object { $_ -ieq $binDir })) {
  [Environment]::SetEnvironmentVariable("Path", "$userPath;$binDir", "User")
}
```

#### Windows — `cmd.exe`

```cmd
if not exist "%USERPROFILE%\.local\bin" mkdir "%USERPROFILE%\.local\bin"
copy /Y dist\cosplay.exe "%USERPROFILE%\.local\bin\cosplay.exe"
REM Current session only:
set "PATH=%USERPROFILE%\.local\bin;%PATH%"
```

> To persist `%USERPROFILE%\.local\bin` on your User `PATH` across sessions without truncating `PATH` (avoid `setx PATH "%PATH%;..."`), run the PowerShell snippet above or add `%USERPROFILE%\.local\bin` in Windows Settings (**Edit environment variables for your account**), then open a new terminal window.

#### Windows — Git Bash

```bash
mkdir -p "$USERPROFILE/.local/bin"
cp ./dist/cosplay.exe "$USERPROFILE/.local/bin/cosplay.exe"
echo 'export PATH="$USERPROFILE/.local/bin:$PATH"' >> ~/.bashrc
```

> **WSL note:** Inside WSL, install and run Cosplay as a native Linux CLI (via `npm install -g`, `bun install -g`, or `dist/cosplay`) alongside Linux harnesses rather than invoking `cosplay.exe` across the Windows/WSL boundary.

---

## Quickstart

```bash
# 1. Create ~/.cosplay (never overwrites existing files)
cosplay init

# 2. Check which harnesses are installed and whether isolation is possible
cosplay harness list
cosplay doctor

# 3. Create a profile and write its instructions
cosplay profile create coding --description "Software engineering" -H claude
cosplay profile edit coding --instructions

# 4. Add skills to the registry, then enable them in the profile
cosplay skill install https://github.com/owner/skills.git
cosplay skill import ~/path/to/my-skill
cosplay skill enable owner/skills -p coding
cosplay skill enable local/my-skill -p coding

# 5. Register a project and launch
cosplay project add ~/dev/my-app --name my-app -p coding -H claude
cosplay inspect my-app
cosplay run my-app
```

---

## Usage

### Launching sessions

```bash
cosplay run <project-alias-or-path> [-p <profile>] [-H <harness>] [-- <native args...>]
```

```bash
cosplay run my-app                         # project defaults
cosplay run . -p coding -H claude          # current dir, explicit profile and harness
cosplay run my-app -- --model sonnet       # args after -- go to the harness unchanged
```

`cosplay as` is shorthand that puts the profile first and names the harness after `--`:

```bash
cosplay as coding -w my-app -- claude --model sonnet
cosplay as coding -- agy                   # workspace defaults to the current directory
```

`cosplay as` only launches supported harness IDs. It can't run arbitrary binaries.

Running a bare `cosplay` in an interactive terminal opens the **interactive launcher**. If stdin/stdout isn't a TTY, it prints usage and exits with a nonzero status.

> **Reserved flags.** Both adapters reject passthrough flags that would break isolation, and launch nothing if you pass one. For Claude Code these include `--setting-sources`, `--plugin-dir`, `--append-system-prompt[-file]`, `--settings`, `--add-dir` and the resume flags `--resume`/`-r` and `--continue`/`-c`. For Antigravity they include `--add-dir`, `--settings`, `--remote-agent` and the resume flags `--continue`/`-c`, `--conversation` and `--resume`/`-r`.

### Resuming sessions

Cosplay v0.1 has no resume command, and it rejects the harnesses' resume flags (see above), because a native resume does not know which profile a session was started with. Inside a running session, Claude Code's `/resume` and Antigravity's `/resume` still list every conversation for the project directory, including ones started with other profiles. In Claude Code, resuming another profile's conversation replays that conversation's instructions with the current profile's skills. Only resume conversations that were started with the same profile. A profile-aware `cosplay resume` is an open design question.

### Resolution precedence

| Setting | Order (first match wins) |
| --- | --- |
| Profile | `-p/--profile` → project `default_profile` → global `default_profile` |
| Harness | `-H/--harness` → project `default_harness` → profile `default_harness` → global `default_harness` |

### Profiles

```bash
cosplay profile list [--json]
cosplay profile create <name> [-d <description>] [-H <harness>]
cosplay profile edit <name>                  # opens profile.yaml in $EDITOR
cosplay profile edit <name> --instructions   # opens the profile's AGENTS.md
```

In an interactive terminal with skills installed, `profile create` opens a picker. You can tick whole skill packages, or open a package to choose individual skills. When it runs in a script, it creates the profile with an empty skill list.

### Skills

```bash
cosplay skill install <git-url> [--rev <ref>] [--subpath <path>] [--json]
cosplay skill import <path> [--json]
cosplay skill import --global [--json]
cosplay skill list [-p <profile>] [--json]
cosplay skill enable  <skill-id | package-id | short-name> -p <profile> [--json]
cosplay skill disable <skill-id | package-id | short-name> -p <profile> [--json]
```

- **Skill IDs** are qualified by package: `owner/repo/skill-name` for Git installs and `local/skill-name` for imports. You can use a short name when it is unambiguous.
- **Enabling a package** expands to the package's current member skill IDs, so `profile.yaml` always lists exactly what the profile uses.
- **Disabling** removes the skill from the profile only. The registry copy stays.
- Installing or importing never enables a skill in any profile.
- **Global Skills** are listed under `skills:` in `~/.cosplay/cosplay.yaml` and are added to every profile.

**Migrating existing skills.** `cosplay doctor` reports Unmanaged Skills the harness would discover from outside Cosplay, such as folders in `~/.agents/skills`. Run `cosplay skill import --global` to import every skill in `~/.agents/skills` grouped by Skill Package (using `~/.agents/.skill-lock.json` when present, or `local` otherwise) and print a report of native folders safe to remove (Cosplay never deletes them); or import individual directories with `cosplay skill import <path>`.

### Projects

```bash
cosplay project add <path> [-n <alias>] [-p <profile>] [-H <harness>]
cosplay project list [--json]
```

Aliases are stored in `~/.cosplay/projects.yaml`, which is machine-local and gitignored by default. You don't have to register a project: any command that takes a project also accepts a path.

### Diagnostics

```bash
cosplay inspect <project> [-p <profile>] [-H <harness>] [--json]
cosplay doctor [--json]
cosplay harness list [--json]
```

- `inspect` shows the effective profile, harness, instruction sources, skills, ambient sources and launch diagnostics. It does not launch anything or write runtime state.
- `doctor` checks config validity, that the lockfile matches the registry, the detected harnesses, Unmanaged Skills and blocking sources, and isolation support.
- `harness list` detects the installed harnesses, their versions and what isolation they support.

---

## Configuration Reference

### `~/.cosplay/cosplay.yaml`

```yaml
schema_version: 1
default_profile: coding      # optional
default_harness: claude      # optional
skills: []                   # Global Skills added to every profile
```

### `~/.cosplay/profiles/<name>/profile.yaml`

```yaml
schema_version: 1
name: coding
description: Software engineering
default_harness: claude          # optional
instructions: AGENTS.md          # optional; relative to this file
skills:
  - owner/skills/tdd
  - local/my-skill
harnesses:                       # optional per-harness config fragments
  claude:
    config: harnesses/claude.json
```

Claude config fragments are validated. Keys that would weaken isolation or security are rejected. Relative paths inside `profile.yaml` (`instructions` and `harnesses.<id>.config`) must use forward slashes (`/`) so Profiles remain portable across macOS, Linux, and Windows.

### `~/.cosplay/projects.yaml`

```yaml
schema_version: 1
projects:
  my-app:
    path: ~/dev/my-app   # native OS paths (e.g. C:\dev\my-app or ~\dev\my-app on Windows) are accepted
    default_profile: coding
    default_harness: claude
```

All config files are strictly validated. Unknown keys are errors, and profile names and skill IDs that contain path traversal are rejected. Writes are atomic.

---

## Supported Harnesses

| Harness | macOS (`arm64`) | Windows (`x64`) | Linux | Auth |
| --- | --- | --- | --- | --- |
| Claude Code (`claude`) | **Go**: verified on `2.1.332` / `2.1.337` | **Go**: verified on `2.1.339` | Unverified (warning-only; fail-closed checks active) | Shared native OAuth |
| Antigravity CLI (`agy`) | **Conditional Go**: fail-closed, verified on `1.5.25` | **Conditional Go**: fail-closed, verified on `1.5.26` | Unverified (warning-only; fail-closed checks active) | Shared native Keychain / Windows Credential Manager |
| Codex (`codex`) | Deferred in v0.1 | Deferred in v0.1 | Deferred | n/a |

See [docs/harness-compatibility.md](docs/harness-compatibility.md) for the evidence behind each verdict and for known limitations (for example, Antigravity's static denylist on native resume).

---

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `COSPLAY_CONFIG_DIR` | Override the config directory (default `~/.cosplay`; `%USERPROFILE%\.cosplay` on Windows) |
| `COSPLAY_DATA_DIR` | Override the data directory with highest precedence on every OS (takes precedence over `XDG_DATA_HOME` and OS defaults) |
| `XDG_DATA_HOME` | Optional data root when set to an absolute path: `$XDG_DATA_HOME/cosplay`. Defaults to `~/.local/share/cosplay` on macOS/Linux and `%LOCALAPPDATA%\cosplay` (fallback `~/AppData/Local/cosplay`) on Windows |
| `COSPLAY_CLAUDE_BIN` | Path to the `claude` binary (`.exe`, `.cmd`, `.bat`, or POSIX executable), if it isn't on `PATH` |
| `COSPLAY_AGY_BIN` | Path to the `agy` binary (`.exe`, `.cmd`, `.bat`, or POSIX executable), if it isn't on `PATH` |
| `EDITOR` / `VISUAL` | Editor used by `cosplay profile edit` (e.g., `code --wait` or `notepad` on Windows; `code --wait` or `vi` on macOS/Linux) |

Cosplay exports these to every launched session: `COSPLAY_SESSION_ID`, `COSPLAY_PROFILE`, `COSPLAY_PROFILE_SNAPSHOT_HASH`, `COSPLAY_ENVIRONMENT_DIR`, `COSPLAY_ENVIRONMENT_CACHE_KEY`, `COSPLAY_INSTRUCTIONS_FILE`, `COSPLAY_SKILLS_DIR` and `COSPLAY_RUNTIME_DIR`.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `refused strict launch` | Read the listed blocking sources. Usually you need to import an Unmanaged Skill with `cosplay skill import <path>` and then remove the original, or empty a global rules file. |
| Harness not detected | Run `cosplay harness list`. Install the harness, or set `COSPLAY_CLAUDE_BIN` / `COSPLAY_AGY_BIN`. |
| A skill doesn't appear in the session | Run `cosplay inspect <project> -p <profile>` and check that the skill is enabled and resolved. |
| Lockfile or registry mismatch | Run `cosplay doctor` and follow its remediation. |
| `cosplay` prints help and exits 1 | The bare launcher needs an interactive TTY. Use `cosplay run` in scripts. |

---

## Development

All package scripts are cross-shell and work identically in `bash`, `zsh`, PowerShell, and `cmd.exe`:

```bash
bun install
bun run typecheck
bun test                                                         # unit + integration (including compiled binary)
bun run build                                                    # native standalone binary (dist/cosplay or dist/cosplay.exe)
bun run build:node                                               # self-contained Node 20+ ESM bundle (dist/cli.mjs)
bun run smoke:node                                               # npm pack + global install + E2E check under Node without Bun on PATH
bun run smoke:native                                             # opt-in: exercises real claude/agy with isolated temp fixtures
bun run smoke:native tests/smoke/compiled-claude-native.test.ts  # opt-in: single native smoke test file
```

The native smoke tests never change your global config or your project repos.

Project layout:

```
src/cli/          entry point, interactive launcher, prompts
src/commands/     one file per CLI command
src/config/       paths, platform helpers, schemas (zod), loading, atomic writes, file locks
src/skills/       registry: import, git install, digest, verify, materialize, lockfile, enable, picker
src/runtime/      resolve → compile → launch, process runner, sessions, inspect, doctor
src/harnesses/    adapters: claude, agy, fake (tests; source runs only, not in the compiled binary)
src/util/         small shared helpers: ordering, hashing
scripts/          cross-shell build, Node distribution smoke, and native smoke runners
docs/             harness compatibility evidence, agent docs, ADRs
```

Domain terms (Profile, Skill, Skill Package, Global Skill, Unmanaged Skill) are defined in [GLOSSARY.md](GLOSSARY.md).
