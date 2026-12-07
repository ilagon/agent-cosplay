#!/bin/sh
# Launch an interactive mechanism-1 profile session the way the adapter would
# inside Orca: keep CLAUDE_CODE_PLUGIN_DIRS, add Orca's status-hook plugin, and
# carry the user's statusLine over via --settings (user settings are dropped).
# Usage: [NO_STATUSLINE=1] orca-launch.sh <fixture dir> <a|b>
set -eu
F=$1 P=$2
S="$F/profile-$P/settings.json"
python3 - "$S" <<'PY'
import json, os, sys
user = json.load(open(os.path.expanduser("~/.claude/settings.json")))
s = {"autoMemoryEnabled": False}
if "statusLine" in user and not os.environ.get("NO_STATUSLINE"):
    s["statusLine"] = user["statusLine"]
json.dump(s, open(sys.argv[1], "w"))
PY
set -- --setting-sources project,local --plugin-dir "$F/profile-$P/plugin" \
  --append-system-prompt-file "$F/profile-$P/AGENTS.md" --settings "$S" --model haiku
[ -n "${ORCA_CLAUDE_HOOK_PLUGIN_DIR:-}" ] && set -- "$@" --plugin-dir "$ORCA_CLAUDE_HOOK_PLUGIN_DIR"
cd "$F/proj" && exec claude "$@"
