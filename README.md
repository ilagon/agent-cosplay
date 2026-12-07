# Cosplay (`agent-cosplay`)

**Same agent. Different character.**

Cosplay is a local-first, harness-agnostic environment manager that lets you run AI coding agents with different instructions and skills per task — without installing skills globally or adding Cosplay files to project repositories.

- **Profiles** define instructions (`AGENTS.md`) and selected skills.
- **Skill Registry & Skill Packages** store immutable, digest-verified skill directories once under `$XDG_DATA_HOME/cosplay` (default `~/.local/share/cosplay`) and group skills by source package (`owner/repo` or `local`).
- **Projects** register local working directories by alias (`~/.cosplay/projects.yaml`, gitignored by default) or accept explicit paths (`.`, `~/dev/app`).
- **Harness Adapters** compile content-addressed environments and launch verified harnesses in strict isolation mode with real project `cwd` and existing native authentication.

---

## Prerequisites

- [Bun](https://bun.sh) `1.3+` (tested with `1.3.14`)
- Git (for `cosplay skill install <git-url>`)
- At least one supported AI coding harness installed on `PATH` (see [Harness Compatibility](docs/harness-compatibility.md))

---

## Build the Compiled Executable

Cosplay builds to a standalone executable with `bun build --compile`. Binaries are built locally and are **not** published to a package registry.

```bash
bun install
bun run build
./dist/cosplay --version
```

Put `dist/cosplay` on your `PATH` (for example, `ln -sf "$(pwd)/dist/cosplay" ~/.local/bin/cosplay`), or build a target-specific binary:

```bash
bun run build:macos-arm64   # dist/cosplay-darwin-arm64 (verified runtime on macOS arm64)
bun run build:macos-x64     # dist/cosplay-darwin-x64
bun run build:linux-x64     # dist/cosplay-linux-x64   (cross-compile verified; Linux runtime unverified)
bun run build:linux-arm64   # dist/cosplay-linux-arm64 (cross-compile verified; Linux runtime unverified)
```

---

## Quickstart

### 1. Initialize configuration

Creates `~/.cosplay/` (`cosplay.yaml`, `AGENTS.md`, `profiles/`, `projects.example.yaml`, `.gitignore`) without overwriting existing files:

```bash
cosplay init
```

Check your environment and installed harnesses at any time:

```bash
cosplay harness list
cosplay doctor
```

### 2. Create a profile

```bash
cosplay profile create coding --description "Software engineering" -H claude
cosplay profile edit coding --instructions
```

When run in an interactive TTY with installed skills, `cosplay profile create` opens a Clack package picker so you can tick whole skill packages or open a package to pick individual skills. In non-TTY scripts it creates an empty skill list without prompting.

### 3. Import or install skills, then enable them

Install a skill package from a Git repository or import a local skill directory (neither modifies any profile implicitly):

```bash
cosplay skill import ~/path/to/my-skill
cosplay skill install https://github.com/owner/skills.git
cosplay skill list
```

Enable a skill or an entire skill package in a profile (package targets expand to their current member skill IDs so `profile.yaml` stays explicit):

```bash
cosplay skill enable local/my-skill -p coding
cosplay skill enable owner/skills -p coding
cosplay skill disable some-unneeded-skill -p coding
```

If you already have unmanaged global skills under `~/.agents/skills`, check `cosplay doctor` for unmanaged/blocking sources and import them with `cosplay skill import <path>`.

### 4. Register a project (optional)

```bash
cosplay project add ~/dev/allsight --name allsight -p coding -H claude
cosplay project list
```

### 5. Inspect and run

Preview the effective resolution, instruction provenance, skills, ambient sources, and diagnostics without launching or writing runtime state:

```bash
cosplay inspect allsight
```

Launch using `run` or the `as` alias, or run bare `cosplay` in a TTY for the interactive launcher:

```bash
cosplay run allsight
cosplay run . -p coding -H claude -- --model sonnet
cosplay as coding -w allsight -- claude --model sonnet
cosplay                 # interactive TTY launcher (prints usage & exits nonzero in non-TTY)
```

Resolution precedence:
- **Profile:** `-p/--profile` > project `default_profile` > global `default_profile` (`~/.cosplay/cosplay.yaml`)
- **Harness:** `-H/--harness` > project `default_harness` > profile `default_harness` > global `default_harness`

---

## Harness Compatibility

See [docs/harness-compatibility.md](docs/harness-compatibility.md) for verified evidence, isolation mechanisms, ambient discovery rules, and limitations:

| Harness | Status (macOS `arm64`) | Linux | Auth |
| --- | --- | --- | --- |
| Claude Code (`claude`) | **Go** (strict isolation verified on `2.1.332` / `2.1.337`) | Unverified | Shared native OAuth |
| Antigravity CLI (`agy`) | **Conditional Go** (fail-closed verified on `1.5.25`) | Unverified | Shared native macOS Keychain |
| Codex (`codex`) | Deferred in v0.1 | Deferred | — |

---

## Development and Testing

```bash
bun run typecheck
bun test
```

Opt-in native smoke tests (exercise real `claude` and `agy` installations using isolated temporary fixtures without mutating your global config or project repos):

```bash
bun run smoke:native
# Or specifically the compiled-binary concurrent Claude Code smoke test:
COSPLAY_NATIVE_SMOKE=1 bun test tests/smoke/compiled-claude-native.test.ts
```
