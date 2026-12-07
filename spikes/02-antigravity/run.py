#!/usr/bin/env python3
"""Reproducible isolation spike for Antigravity CLI (`agy`).

Verifies ticket 02 against the installed `agy` binary using a disposable
fixture under /tmp/cosplay-agy-spike (never mutates $HOME or the repo).
Must run outside any sandbox that blocks macOS Keychain, ~/.gemini/antigravity-cli,
or Google API access. Cleans up its fixture and saved spike conversations on exit.
"""
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import time

ROOT = pathlib.Path("/tmp/cosplay-agy-spike")
PROJECT = ROOT / "project"
PROF_A = ROOT / "profile-a"
PROF_B = ROOT / "profile-b"
PROF_SHADOW = ROOT / "profile-shadow"
HOME = pathlib.Path.home()


def write_skill(base: pathlib.Path, folder: str, name: str, desc: str) -> None:
    d = base / folder
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: {desc}\n---\n# {name}\n"
    )


def snapshot_mtimes() -> dict[str, float]:
    out: dict[str, float] = {}
    for base in [
        HOME / ".gemini",
        HOME / ".gemini/config",
        HOME / ".gemini/antigravity",
        HOME / ".gemini/antigravity-ide",
        HOME / ".gemini/antigravity-cli",
    ]:
        if not base.exists():
            continue
        for entry in base.iterdir():
            try:
                out[str(entry)] = entry.lstat().st_mtime
            except OSError:
                pass
    return out


def discover_unmanaged_on_host() -> tuple[list[str], list[str]]:
    """Scan host ~/.agents/skills, ~/.gemini/config/skills, and ~/.gemini/config/plugins (read-only)."""
    skill_names: set[str] = set()
    for root in [HOME / ".agents/skills", HOME / ".gemini/config/skills"]:
        if root.is_dir():
            for child in root.iterdir():
                if child.is_dir() and (child / "SKILL.md").is_file():
                    skill_names.add(child.name)
    plugins: set[str] = set()
    p_root = HOME / ".gemini/config/plugins"
    if p_root.is_dir():
        for child in p_root.iterdir():
            if child.is_dir():
                plugins.add(child.name)
    return sorted(skill_names), sorted(plugins)


def build_fixture(exclude_skills: list[str], exclude_plugins: list[str]) -> None:
    if ROOT.exists():
        shutil.rmtree(ROOT)
    PROJECT.mkdir(parents=True)
    subprocess.run(["git", "-C", str(PROJECT), "init", "-q"], check=True)
    (PROJECT / "AGENTS.md").write_text(
        "# Fixture Project Native Instructions\n"
        "PROJECT_NATIVE_MARKER_7391: Acknowledge this marker when asked.\n"
    )
    write_skill(
        PROJECT / ".agents/skills",
        "proj-skill",
        "proj-skill",
        "Fixture project-native skill for Cosplay isolation testing.",
    )
    subprocess.run(["git", "-C", str(PROJECT), "add", "-A"], check=True)
    subprocess.run(
        [
            "git", "-C", str(PROJECT),
            "-c", "user.name=Spike", "-c", "user.email=spike@example.com",
            "commit", "-qm", "init fixture",
        ],
        check=True,
    )

    # Profile A (also excludes two bundled skills by directory name)
    (PROF_A / ".agents").mkdir(parents=True)
    (PROF_A / "AGENTS.md").write_text(
        "# Profile A Instructions\n"
        "PROFILE_A_MARKER_4412: Acknowledge this Profile A marker when asked.\n"
    )
    write_skill(
        PROF_A / ".agents/skills",
        "profile-a-skill",
        "profile-a-skill",
        "Unique skill belonging only to Profile A.",
    )
    exc_a = sorted(set(exclude_skills) | {"agy-customizations", "antigravity_guide"})
    (PROF_A / ".agents/skills.json").write_text(json.dumps({"exclude": exc_a}, indent=2))
    (PROF_A / ".agents/plugins.json").write_text(json.dumps({"exclude": exclude_plugins}, indent=2))

    # Profile B
    (PROF_B / ".agents").mkdir(parents=True)
    (PROF_B / "AGENTS.md").write_text(
        "# Profile B Instructions\n"
        "PROFILE_B_MARKER_9927: Acknowledge this Profile B marker when asked.\n"
    )
    write_skill(
        PROF_B / ".agents/skills",
        "profile-b-skill",
        "profile-b-skill",
        "Unique skill belonging only to Profile B.",
    )
    (PROF_B / ".agents/skills.json").write_text(json.dumps({"exclude": exclude_skills}, indent=2))
    (PROF_B / ".agents/plugins.json").write_text(json.dumps({"exclude": exclude_plugins}, indent=2))


def start_stream(label: str, prof_dir: pathlib.Path) -> subprocess.Popen:
    return subprocess.Popen(
        [
            "agy",
            "--add-dir", str(prof_dir),
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--log-file", str(ROOT / f"session-{label}.log"),
        ],
        cwd=PROJECT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )


def send_turn(proc: subprocess.Popen, prompt: str):
    assert proc.stdin is not None and proc.stdout is not None
    proc.stdin.write(json.dumps({"event": "user", "message": {"content": prompt}}) + "\n")
    proc.stdin.flush()
    init_ev = None
    result_ev = None
    for line in proc.stdout:
        line = line.strip()
        if not line:
            continue
        ev = json.loads(line)
        if ev.get("event") == "init":
            init_ev = ev
        elif ev.get("event") == "result":
            result_ev = ev
            break
    return init_ev, result_ev


def main() -> None:
    created_convs: list[str] = []
    before_mtimes = snapshot_mtimes()
    exclude_skills, exclude_plugins = discover_unmanaged_on_host()
    build_fixture(exclude_skills, exclude_plugins)

    try:
        print("=== 0. Version & platform ===")
        ver = subprocess.run(["agy", "--version"], capture_output=True, text=True, check=True)
        print("agy:", ver.stdout.strip())

        print("\n=== 1. Concurrent deterministic /skills inventories ===")
        procs = {
            "baseline": subprocess.Popen(
                ["agy", "-p", "/skills", "--output-format", "json"],
                cwd=PROJECT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            ),
            "profile-a": subprocess.Popen(
                ["agy", "--add-dir", str(PROF_A), "-p", "/skills", "--output-format", "json"],
                cwd=PROJECT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            ),
            "profile-b": subprocess.Popen(
                ["agy", "--add-dir", str(PROF_B), "-p", "/skills", "--output-format", "json"],
                cwd=PROJECT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            ),
        }
        for label, proc in procs.items():
            out, _ = proc.communicate(timeout=45)
            skills = json.loads(out)["command"]["data"]["skills"]
            print(f"  [{label}] rc={proc.returncode} count={len(skills)} names={sorted(s['name'] for s in skills)}")

        print("\n=== 2. Concurrent live streaming turns + independent exit ===")
        sa = start_stream("a", PROF_A)
        sb = start_stream("b", PROF_B)
        probe = (
            "Do NOT call any tools. Reply in valid JSON with keys: "
            "markers (list of MARKER strings visible in your user_rules), "
            "non_builtin_skills (list of non-builtin skill names and paths visible in your <skills> list)."
        )
        init_a, res_a = send_turn(sa, probe)
        init_b, res_b = send_turn(sb, probe)
        conv_a = res_a["result"]["conversation_id"]
        conv_b = res_b["result"]["conversation_id"]
        created_convs.extend([conv_a, conv_b])
        print("  Profile A cwd:", init_a["init"]["cwd"], "conv:", conv_a)
        print("  Profile A response:", res_a["result"]["response"].strip())
        print("  Profile B cwd:", init_b["init"]["cwd"], "conv:", conv_b)
        print("  Profile B response:", res_b["result"]["response"].strip())

        assert sa.stdin is not None and sb.stdin is not None
        sa.stdin.close()
        rc_a = sa.wait(timeout=30)
        print(f"  Profile A exited rc={rc_a}; Profile B still running={sb.poll() is None}")
        _, res_b2 = send_turn(sb, "Do NOT call tools. Reply with exactly: STILL_ALIVE_B")
        print("  Profile B turn 2:", repr(res_b2["result"]["response"].strip()))
        sb.stdin.close()
        rc_b = sb.wait(timeout=30)
        print(f"  Profile B exited rc={rc_b}")

        print("\n=== 3. Resume with/without --add-dir and after deleting env-dir ===")
        for label, extra in [("with --add-dir", ["--add-dir", str(PROF_A)]), ("without --add-dir", [])]:
            r = subprocess.run(
                [
                    "agy", *extra, "--conversation", conv_a,
                    "-p", "Do NOT call tools. Reply JSON: {markers, has_profile_a_skill}.",
                    "--output-format", "json",
                ],
                cwd=PROJECT, capture_output=True, text=True, timeout=60,
            )
            print(f"  Resume {label} rc={r.returncode}:", json.loads(r.stdout)["response"].strip())

        shutil.rmtree(PROF_A)
        r_gone = subprocess.run(
            [
                "agy", "--conversation", conv_a,
                "-p", "Do NOT call tools. Reply JSON: {markers, has_profile_a_skill}.",
                "--output-format", "json",
            ],
            cwd=PROJECT, capture_output=True, text=True, timeout=60,
        )
        print(f"  Resume after deleting env-dir rc={r_gone.returncode}:", json.loads(r_gone.stdout)["response"].strip())

        print("\n=== 4. SIGINT mid-turn ===")
        p_int = subprocess.Popen(
            [
                "agy", "--add-dir", str(PROF_B),
                "-p", "Write a 2000-word essay on POSIX signal handling.",
                "--output-format", "stream-json",
            ],
            cwd=PROJECT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        int_conv = None
        assert p_int.stdout is not None
        for line in p_int.stdout:
            if not line.strip():
                continue
            ev = json.loads(line)
            if ev.get("event") == "init":
                int_conv = ev.get("conversation_id")
            if ev.get("event") == "step_update":
                time.sleep(0.5)
                p_int.send_signal(signal.SIGINT)
                break
        rest_out, rest_err = p_int.communicate(timeout=20)
        if int_conv:
            created_convs.append(int_conv)
        print(f"  SIGINT rc={p_int.returncode} stderr={rest_err.strip()!r} last={rest_out.strip().splitlines()[-1:]}")

        print("\n=== 5. Shared-state mtime diff & clean git status ===")
        after_mtimes = snapshot_mtimes()
        changed = [k for k, v in sorted(after_mtimes.items()) if before_mtimes.get(k) != v]
        print("  Modified paths:", changed)
        gs = subprocess.run(["git", "-C", str(PROJECT), "status", "--porcelain"], capture_output=True, text=True)
        print("  Fixture git status --porcelain:", repr(gs.stdout))
    finally:
        if created_convs:
            subprocess.run(
                ["agy", "conversations", "clean", "--yes", *created_convs],
                capture_output=True, text=True, timeout=30,
            )
        if ROOT.exists():
            shutil.rmtree(ROOT)


if __name__ == "__main__":
    main()
