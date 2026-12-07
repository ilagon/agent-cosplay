#!/usr/bin/env python3
"""Run one `claude -p` session and print its deterministic init inventory.

Usage: probe.py <label> <cwd> [--env K=V ...] -- [extra claude args...]
Writes <label>.jsonl next to this script's out/ dir and prints a JSON summary:
skills, slash_commands, plugins, agents, cwd, session_id, result text.
"""
import json, os, subprocess, sys
from pathlib import Path

OUT = Path(__file__).parent / "out"
PROMPT = ("Reply with exactly one line: the marker tokens (words matching "
          "*_MARKER_*) present in your instructions, comma-separated, or NONE.")


def main():
    label, cwd, rest = sys.argv[1], sys.argv[2], sys.argv[3:]
    env = dict(os.environ)
    # Look like a fresh terminal, not a child of the Claude session running
    # the spike. CLAUDE_CODE_PLUGIN_DIRS (set by Orca here) injects plugins.
    for k in list(env):
        if k == "CLAUDECODE" or k.startswith("CLAUDE_CODE_") or k in ("CLAUDE_PID", "CLAUDE_TMPDIR", "CLAUDE_EFFORT"):
            env.pop(k)
    while rest and rest[0] == "--env":
        k, v = rest[1].split("=", 1)
        env[k] = v
        rest = rest[2:]
    if rest and rest[0] == "--":
        rest = rest[1:]
    cmd = ["claude", "-p", PROMPT, "--model", "haiku", "--max-turns", "1",
           "--output-format", "stream-json", "--verbose", *rest]
    OUT.mkdir(exist_ok=True)
    p = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True,
                       stdin=subprocess.DEVNULL)
    (OUT / f"{label}.jsonl").write_text(p.stdout)
    init, result = {}, None
    for line in p.stdout.splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get("type") == "system" and d.get("subtype") == "init":
            init = d
        if d.get("type") == "result":
            result = d.get("result")
    # Deterministic evidence: the session transcript (incl. system prompt
    # snapshot and instruction attachments) for this session id.
    cfg = Path(env.get("CLAUDE_CONFIG_DIR", Path.home() / ".claude"))
    sid = init.get("session_id", "none")
    tr = next(cfg.glob(f"projects/*/{sid}.jsonl"), None)
    text = tr.read_text() if tr else ""
    markers = {m: text.count(m) for m in
               ("PROJECT_MARKER_7731", "PROFILE_A_MARKER_42", "PROFILE_B_MARKER_42")}
    attach = sorted({json.loads(l).get("attachment", {}).get("type", "")
                     for l in text.splitlines() if '"attachment"' in l} - {""})
    names = lambda xs: sorted((x if isinstance(x, str) else x.get("name", str(x))) for x in (xs or []))
    print(json.dumps({
        "label": label, "exit": p.returncode, "stderr": p.stderr[-400:],
        "cwd": init.get("cwd"), "session_id": init.get("session_id"),
        "apiKeySource": init.get("apiKeySource"),
        "skills": names(init.get("skills")),
        "slash_commands": names(init.get("slash_commands")),
        "plugins": names(init.get("plugins")),
        "agents": names(init.get("agents")),
        "memory_paths": init.get("memory_paths"),
        "mcp_servers": names(init.get("mcp_servers")),
        "claude_code_version": init.get("claude_code_version"),
        "transcript": str(tr), "marker_hits": markers, "attachments": attach,
        "result": result,
    }, indent=1))


if __name__ == "__main__":
    main()
