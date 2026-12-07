#!/bin/sh
# Reproduce ticket 01's evidence. Uses your existing Claude Code login and a
# few short Haiku prompts. Must run outside any sandbox that blocks
# api.anthropic.com or writes to ~/.claude. Cleans up its fixture and the
# session logs it created.
set -eu
cd "$(dirname "$0")"
F="$HOME/cosplay-spike/fx"   # under $HOME: CLAUDE.md is skipped under /private/tmp/claude-*
./make-fixture.sh "$F" >/dev/null
prof() { echo "--setting-sources project,local --plugin-dir $F/profile-$1/plugin --append-system-prompt-file $F/profile-$1/AGENTS.md --settings {\"autoMemoryEnabled\":false}"; }

# 1. Concurrent profiles A and B (mechanism 1)
./probe.py m1-a "$F/proj" -- $(prof a) > out-m1-a.json &
./probe.py m1-b "$F/proj" -- $(prof b) > out-m1-b.json &
# 2. CLAUDE_CONFIG_DIR per profile (mechanism 2): expect "Not logged in"
./probe.py m2-a "$F/proj" --env CLAUDE_CONFIG_DIR="$F/profile-a/config" > out-m2-a.json &
wait
for f in out-m1-a.json out-m1-b.json out-m2-a.json; do python3 summarize.py < "$f"; done

# 3. Resume A's session with A's flags, B's flags, and no flags
SA=$(python3 -c 'import json;print(json.load(open("out-m1-a.json"))["session_id"])')
./probe.py resume-aa "$F/proj" -- --resume "$SA" $(prof a) > out-resume-aa.json
./probe.py resume-ab "$F/proj" -- --resume "$SA" $(prof b) > out-resume-ab.json
./probe.py resume-plain "$F/proj" -- --resume "$SA" > out-resume-plain.json
for f in out-resume-aa.json out-resume-ab.json out-resume-plain.json; do python3 summarize.py < "$f"; done

# 4. SIGINT profile A mid-turn while B runs
./interrupt.py "$F"

rm -rf "$HOME/cosplay-spike" "$HOME/.claude/projects/$(echo "$HOME" | tr / -)-cosplay-spike-fx-proj"
