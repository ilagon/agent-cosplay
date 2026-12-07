#!/usr/bin/env python3
"""Start profiles A and B concurrently, SIGINT A mid-turn, check B finishes.

Usage: interrupt.py <fixture dir>
"""
import json, os, signal, subprocess, sys, time

F = sys.argv[1]
env = {k: v for k, v in os.environ.items()
       if not (k == "CLAUDECODE" or k.startswith("CLAUDE_CODE_") or k in ("CLAUDE_PID", "CLAUDE_TMPDIR", "CLAUDE_EFFORT"))}


def start(p):
    return subprocess.Popen(
        ["claude", "-p", "Write a 4000-word story about a lighthouse, in 20 numbered chapters.", "--model", "haiku",
         "--output-format", "stream-json", "--verbose", "--setting-sources", "project,local",
         "--plugin-dir", f"{F}/profile-{p}/plugin",
         "--append-system-prompt-file", f"{F}/profile-{p}/AGENTS.md"],
        cwd=f"{F}/proj", env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


a, b = start("a"), start("b")
time.sleep(4)
a.send_signal(signal.SIGINT)
out_a, _ = a.communicate()
out_b, _ = b.communicate()


def sid(out):
    for l in out.splitlines():
        d = json.loads(l)
        if d.get("subtype") == "init":
            return d["session_id"]


res_b = [json.loads(l) for l in out_b.splitlines() if '"type":"result"' in l.replace(" ", "")]
print(json.dumps({
    "a_exit": a.returncode, "a_session": sid(out_a),
    "a_result": [{k: json.loads(l).get(k) for k in ("subtype", "is_error", "result", "stop_reason", "num_turns")}
                 for l in out_a.splitlines() if '"type":"result"' in l.replace(" ", "")],
    "b_exit": b.returncode, "b_session": sid(out_b),
    "b_result_subtype": res_b[0].get("subtype") if res_b else None,
    "b_result_chars": len(res_b[0].get("result") or "") if res_b else 0,
}, indent=1))
