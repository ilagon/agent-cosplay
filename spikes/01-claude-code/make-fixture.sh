#!/bin/sh
# Builds the disposable fixture under $1 (default: ./fixture). Idempotent.
set -eu
F=${1:?usage: make-fixture.sh <dir under $HOME, outside any repo; Claude Code skips CLAUDE.md under /private/tmp/claude-*>}
rm -rf "$F"; mkdir -p "$F"
skill() { mkdir -p "$1/$2"; printf -- '---\nname: %s\ndescription: Spike fixture skill %s. Never use.\n---\nFixture skill %s.\n' "$2" "$2" "$2" > "$1/$2/SKILL.md"; }
# Project with native instructions + a project skill
mkdir -p "$F/proj"; (cd "$F/proj" && git init -q --template=)
echo "PROJECT_MARKER_7731 is the project instruction marker." > "$F/proj/CLAUDE.md"
skill "$F/proj/.claude/skills" spike-project-skill
for P in a b; do
  # Profile as a plugin dir (mechanism 1)
  D="$F/profile-$P/plugin"; mkdir -p "$D/.claude-plugin"
  printf '{"name":"cosplay-profile-%s","version":"0.0.1"}\n' "$P" > "$D/.claude-plugin/plugin.json"
  skill "$D/skills" "spike-profile-$P-skill"
  echo "PROFILE_${P}_MARKER_42 is the profile instruction marker." | tr a-z A-Z > "$F/profile-$P/AGENTS.md"
  # Profile as a config dir (mechanism 2)
  C="$F/profile-$P/config"; mkdir -p "$C"
  skill "$C/skills" "spike-profile-$P-skill"
  cp "$F/profile-$P/AGENTS.md" "$C/CLAUDE.md"
done
echo "$F"
