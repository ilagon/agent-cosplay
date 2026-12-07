import json,sys
d=json.load(sys.stdin)
user_globals={"caveman","grilling","code-review","diagnosing-bugs","tdd"}  # sample of ~/.claude/skills
print(f"== {d['label']} exit={d['exit']} v={d['claude_code_version']} auth={d['apiKeySource']}")
print(" spike skills:", [s for s in d['skills'] if 'spike' in s])
print(" user-global skills leaked:", sorted(user_globals & {s.split(':')[-1] for s in d['skills']}))
print(" #skills:", len(d['skills']), " plugins:", d['plugins'])
print(" memory_paths:", d['memory_paths'])
print(" mcp:", d['mcp_servers'], " cwd:", d['cwd'])
print(" result:", d['result'], "| stderr:", d['stderr'][-200:])
print(" marker_hits:", d['marker_hits'], " instructions_attached:", 'instructions' in d['attachments'])
