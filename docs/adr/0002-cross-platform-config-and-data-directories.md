# Cross-platform config and data directories

Cosplay separates human-authored, dotfile-syncable configuration from machine-local runtime state (`registry/`, `environments/`, `sessions/`, `tmp/`). We decided to keep the config directory at `~/.cosplay` on all three operating systems (including `%USERPROFILE%\.cosplay` on Windows, overridable via `COSPLAY_CONFIG_DIR`) while placing machine-local data in `%LOCALAPPDATA%\cosplay` on Windows and `$XDG_DATA_HOME/cosplay` (default `~/.local/share/cosplay`) on Linux and macOS, with a cross-OS `COSPLAY_DATA_DIR` override taking highest precedence.

## Considered Options

- **Pure OS-native directories everywhere (`%APPDATA%\cosplay` on Windows, `~/Library/Application Support/cosplay` on macOS)**: Diverges from the `~/.claude`, `~/.gemini`, and `~/.agents` dotfile conventions already used by every supported harness on all three OSes and complicates dotfiles syncing and documentation.
- **Uniform `~/.local/share/cosplay` on Windows**: Ignores Windows's standard local-app-data location for caches and generated artifacts, polluting `%USERPROFILE%` with a POSIX-only `.local/share` tree.

## Consequences

- On Windows, home resolution prefers `USERPROFILE`, then `HOME`, then `os.homedir()`, so Cosplay matches the paths read by native Windows `claude` and `agy` even when launched from Git Bash.
- Both `~/` and `~\` expand to the resolved home directory everywhere user paths are accepted.
- Data directory precedence on all OSes is `COSPLAY_DATA_DIR` -> `XDG_DATA_HOME/cosplay` (if set and absolute) -> OS default (`%LOCALAPPDATA%\cosplay` on Windows, falling back to `~/AppData/Local/cosplay`; `~/.local/share/cosplay` on Linux/macOS).
