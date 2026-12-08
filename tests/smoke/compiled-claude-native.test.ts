import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { removeDirectoryWithRetry } from "../../src/config/atomic.ts";
import { isWindowsPlatform, pathsEqual, resolveHomeDir } from "../../src/config/platform.ts";
import { ClaudeCodeAdapter } from "../../src/harnesses/claude.ts";
import { resolveExecutable, runCapturedProcess } from "../../src/runtime/process.ts";
import type { SessionManifest } from "../../src/types.ts";

const SMOKE_ENABLED = process.env.COSPLAY_NATIVE_SMOKE === "1";
const REPO_ROOT = resolve(import.meta.dir, "../..");
const CLI_ENTRY = resolve(REPO_ROOT, "src/cli/index.ts");

const PROJECT_MARKER = "COSPLAY_COMPILED_SMOKE_PROJECT_7731";
const PROFILE_A_MARKER = "COSPLAY_COMPILED_SMOKE_A_4412";
const PROFILE_B_MARKER = "COSPLAY_COMPILED_SMOKE_B_9927";

interface ClaudeInitEvent {
  readonly cwd?: string;
  readonly session_id?: string;
  readonly skills?: readonly (string | { readonly name?: string })[];
  readonly memory_paths?: readonly string[] | null;
}

function normalizeNames(items: readonly (string | { readonly name?: string })[] | undefined): string[] {
  return (items ?? [])
    .map((item) => (typeof item === "string" ? item : (item.name ?? "")))
    .filter((name) => name.length > 0)
    .sort();
}

function buildCleanNativeEnv(realHome: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (
      upper === "CLAUDECODE" ||
      upper === "CLAUDE_PID" ||
      upper === "CLAUDE_TMPDIR" ||
      upper === "CLAUDE_EFFORT" ||
      (upper.startsWith("CLAUDE_CODE_") && upper !== "CLAUDE_CODE_PLUGIN_DIRS")
    ) {
      continue;
    }
    env[key] = value;
  }
  if (isWindowsPlatform()) {
    env.USERPROFILE = realHome;
  }
  env.HOME = realHome;
  return env;
}

async function createSkillFixture(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Compiled smoke test fixture skill ${name}. Never invoke.\n---\nFixture skill ${name}.\n`,
    "utf8",
  );
  return dir;
}

async function findTranscriptBySessionId(
  claudeProjectsDir: string,
  sessionId: string,
): Promise<string | null> {
  const projectDirs = await readdir(claudeProjectsDir).catch(() => []);
  for (const dirName of projectDirs) {
    const candidate = join(claudeProjectsDir, dirName, `${sessionId}.jsonl`);
    try {
      await readFile(candidate, "utf8");
      return candidate;
    } catch {
      // Not in this project dir.
    }
  }
  return null;
}

async function runCmd(cmd: string[], cwd: string, env: Record<string, string>) {
  return runCapturedProcess(cmd[0]!, cmd.slice(1), { cwd, env });
}

function runCmdExeCommand(
  commandLine: string,
  cwd: string,
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const comspec = env.COMSPEC ?? env.ComSpec ?? "cmd.exe";
    const child = spawn(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsVerbatimArguments: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer | string) => {
      out.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      err.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      resolvePromise({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        exitCode: code ?? 1,
      });
    });
  });
}

async function resolveGitBashExecutable(env: Record<string, string>): Promise<string | null> {
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ];
  for (const candidate of candidates) {
    try {
      const st = await lstat(candidate);
      if (st.isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  return resolveExecutable("bash", { env });
}

describe("Compiled binary native smoke test (opt-in via COSPLAY_NATIVE_SMOKE=1)", () => {
  test.skipIf(!SMOKE_ENABLED)(
    "runs quickstart and two concurrent sessions via compiled `cosplay` binary against real claude (AC07, AC11, AC14)",
    async () => {
      const realHome = resolveHomeDir(process.env);
      // Fixture lives under real home (macOS Claude Code skips project CLAUDE.md under /private/tmp/claude-*).
      const fixtureRoot = await mkdtemp(join(realHome, ".cosplay-compiled-smoke-"));
      const transcriptProjectDirsToClean = new Set<string>();

      try {
        const nativeEnv = buildCleanNativeEnv(realHome);
        const adapter = new ClaudeCodeAdapter();
        const installation = await adapter.detect(nativeEnv);
        expect(installation).not.toBeNull();

        // Build compiled binary into fixtureRoot/bin/cosplay(.exe)
        const compiledBin = join(
          fixtureRoot,
          "bin",
          isWindowsPlatform() ? "cosplay.exe" : "cosplay",
        );
        await mkdir(dirname(compiledBin), { recursive: true });
        const buildRes = await runCmd(
          [process.execPath, "build", "--compile", CLI_ENTRY, "--outfile", compiledBin],
          REPO_ROOT,
          nativeEnv,
        );
        expect(buildRes.exitCode, buildRes.stderr).toBe(0);

        const configDir = join(fixtureRoot, "cosplay-config");
        const dataDir = join(fixtureRoot, "cosplay-data");
        await mkdir(dataDir, { recursive: true });

        const cliEnv: Record<string, string> = {
          ...nativeEnv,
          COSPLAY_CONFIG_DIR: configDir,
          COSPLAY_DATA_DIR: dataDir,
        };

        // Snapshot user's real ~/.claude/skills and ~/.claude/settings.json to assert zero global mutation
        const claudeSkillsBefore = await readdir(join(realHome, ".claude", "skills")).catch(() => []);
        const claudeSettingsBefore = await readFile(
          join(realHome, ".claude", "settings.json"),
          "utf8",
        ).catch(() => null);

        // Quickstart commands strictly via compiled binary:
        // init -> profile create -> skill import -> skill enable -> project add
        expect((await runCmd([compiledBin, "init"], fixtureRoot, cliEnv)).exitCode).toBe(0);
        expect(
          (await runCmd([compiledBin, "profile", "create", "smoke-a"], fixtureRoot, cliEnv))
            .exitCode,
        ).toBe(0);
        expect(
          (await runCmd([compiledBin, "profile", "create", "smoke-b"], fixtureRoot, cliEnv))
            .exitCode,
        ).toBe(0);

        await writeFile(
          join(configDir, "profiles", "smoke-a", "AGENTS.md"),
          `# Smoke Profile A\n${PROFILE_A_MARKER}\n`,
          "utf8",
        );
        await writeFile(
          join(configDir, "profiles", "smoke-b", "AGENTS.md"),
          `# Smoke Profile B\n${PROFILE_B_MARKER}\n`,
          "utf8",
        );

        const skillASrc = await createSkillFixture(
          join(fixtureRoot, "skill-src", "compiled-smoke-a"),
          "compiled-smoke-a",
        );
        const skillBSrc = await createSkillFixture(
          join(fixtureRoot, "skill-src", "compiled-smoke-b"),
          "compiled-smoke-b",
        );

        expect(
          (await runCmd([compiledBin, "skill", "import", skillASrc], fixtureRoot, cliEnv)).exitCode,
        ).toBe(0);
        expect(
          (await runCmd([compiledBin, "skill", "import", skillBSrc], fixtureRoot, cliEnv)).exitCode,
        ).toBe(0);
        expect(
          (
            await runCmd(
              [compiledBin, "skill", "enable", "local/compiled-smoke-a", "-p", "smoke-a"],
              fixtureRoot,
              cliEnv,
            )
          ).exitCode,
        ).toBe(0);
        expect(
          (
            await runCmd(
              [compiledBin, "skill", "enable", "local/compiled-smoke-b", "-p", "smoke-b"],
              fixtureRoot,
              cliEnv,
            )
          ).exitCode,
        ).toBe(0);

        // Clean Git fixture project with native CLAUDE.md and project skill
        const projectDir = join(fixtureRoot, "proj");
        await mkdir(projectDir, { recursive: true });
        await writeFile(join(projectDir, "CLAUDE.md"), `${PROJECT_MARKER}\n`, "utf8");
        await createSkillFixture(
          join(projectDir, ".claude", "skills", "compiled-proj-skill"),
          "compiled-proj-skill",
        );

        const gitEnv: Record<string, string> = {
          ...nativeEnv,
          GIT_AUTHOR_NAME: "Cosplay Smoke",
          GIT_AUTHOR_EMAIL: "smoke@example.com",
          GIT_COMMITTER_NAME: "Cosplay Smoke",
          GIT_COMMITTER_EMAIL: "smoke@example.com",
        };
        expect((await runCmd(["git", "init", "-q"], projectDir, gitEnv)).exitCode).toBe(0);
        expect((await runCmd(["git", "add", "."], projectDir, gitEnv)).exitCode).toBe(0);
        expect(
          (await runCmd(["git", "commit", "-q", "-m", "init"], projectDir, gitEnv)).exitCode,
        ).toBe(0);

        expect(
          (
            await runCmd(
              [compiledBin, "project", "add", projectDir, "--name", "smoke-proj"],
              fixtureRoot,
              cliEnv,
            )
          ).exitCode,
        ).toBe(0);

        const projectRealPath = await realpath(projectDir);

        // Collect user's non-bundled ~/.claude/skills entries to verify zero leakage
        const ambientSources = await adapter.inspectAmbient(nativeEnv, projectRealPath);
        const userSkillEntries =
          ambientSources.find((s) => s.category === "user-skills")?.entries ?? [];
        const bundledSkillNames = new Set([
          "batch",
          "claude-api",
          "claude-approvals",
          "code-review",
          "dataviz",
          "debug",
          "design",
          "design-sync",
          "doctor",
          "fewer-permission-prompts",
          "keybindings-help",
          "loop",
          "plugin-authoring",
          "remember",
          "run",
          "run-skill-generator",
          "schedule",
          "simplify",
          "update-config",
          "verify",
        ]);
        const nonBundledUserSkills = userSkillEntries.filter(
          (name) => !bundledSkillNames.has(name),
        );

        const nativeTurnArgs = [
          "-p",
          "Reply with exactly: OK",
          "--model",
          "haiku",
          "--max-turns",
          "1",
          "--output-format",
          "stream-json",
          "--verbose",
        ];

        // Launch two concurrent sessions with different profiles via compiled binary (`run` + `as`)
        const [runA, runB] = await Promise.all([
          runCmd(
            [compiledBin, "run", "smoke-proj", "-p", "smoke-a", "-H", "claude", "--", ...nativeTurnArgs],
            fixtureRoot,
            cliEnv,
          ),
          runCmd(
            [compiledBin, "as", "smoke-b", "-w", "smoke-proj", "--", "claude", ...nativeTurnArgs],
            fixtureRoot,
            cliEnv,
          ),
        ]);

        expect(runA.exitCode, runA.stderr).toBe(0);
        expect(runB.exitCode, runB.stderr).toBe(0);

        const parseInitEvent = (stdout: string): ClaudeInitEvent | null => {
          for (const line of stdout.split(/\r?\n/)) {
            if (!line.trim()) {
              continue;
            }
            try {
              const parsed = JSON.parse(line) as { type?: string; subtype?: string } & ClaudeInitEvent;
              if (parsed.type === "system" && parsed.subtype === "init") {
                return parsed;
              }
            } catch {
              // Ignore non-JSON lines.
            }
          }
          return null;
        };

        const initA = parseInitEvent(runA.stdout);
        const initB = parseInitEvent(runB.stdout);
        expect(initA).not.toBeNull();
        expect(initB).not.toBeNull();
        expect(pathsEqual(initA?.cwd ?? "", projectRealPath)).toBe(true);
        expect(pathsEqual(initB?.cwd ?? "", projectRealPath)).toBe(true);
        expect(initA?.memory_paths ?? []).toEqual([]);
        expect(initB?.memory_paths ?? []).toEqual([]);

        const skillsA = normalizeNames(initA?.skills);
        const skillsB = normalizeNames(initB?.skills);

        expect(skillsA).toContain("cosplay-profile-smoke-a:compiled-smoke-a");
        expect(skillsA).toContain("compiled-proj-skill");
        expect(skillsA).not.toContain("cosplay-profile-smoke-b:compiled-smoke-b");
        expect(skillsA).not.toContain("compiled-smoke-b");

        expect(skillsB).toContain("cosplay-profile-smoke-b:compiled-smoke-b");
        expect(skillsB).toContain("compiled-proj-skill");
        expect(skillsB).not.toContain("cosplay-profile-smoke-a:compiled-smoke-a");
        expect(skillsB).not.toContain("compiled-smoke-a");

        for (const leakedName of nonBundledUserSkills) {
          expect(skillsA).not.toContain(leakedName);
          expect(skillsB).not.toContain(leakedName);
        }

        // Verify deterministic instruction markers in session transcripts
        const claudeProjectsDir = join(realHome, ".claude", "projects");
        const transcriptPathA = initA?.session_id
          ? await findTranscriptBySessionId(claudeProjectsDir, initA.session_id)
          : null;
        const transcriptPathB = initB?.session_id
          ? await findTranscriptBySessionId(claudeProjectsDir, initB.session_id)
          : null;
        if (transcriptPathA && transcriptPathA.toLowerCase().includes("cosplay-compiled-smoke-")) {
          transcriptProjectDirsToClean.add(dirname(transcriptPathA));
        }
        if (transcriptPathB && transcriptPathB.toLowerCase().includes("cosplay-compiled-smoke-")) {
          transcriptProjectDirsToClean.add(dirname(transcriptPathB));
        }

        const transcriptTextA = transcriptPathA ? await readFile(transcriptPathA, "utf8") : "";
        const transcriptTextB = transcriptPathB ? await readFile(transcriptPathB, "utf8") : "";

        expect(transcriptTextA).toContain(PROFILE_A_MARKER);
        expect(transcriptTextA).toContain(PROJECT_MARKER);
        expect(transcriptTextA).not.toContain(PROFILE_B_MARKER);

        expect(transcriptTextB).toContain(PROFILE_B_MARKER);
        expect(transcriptTextB).toContain(PROJECT_MARKER);
        expect(transcriptTextB).not.toContain(PROFILE_A_MARKER);

        // Verify independent session manifests
        const sessionsDir = join(dataDir, "sessions");
        const sessionIds = await readdir(sessionsDir);
        expect(sessionIds).toHaveLength(2);
        const manifests = await Promise.all(
          sessionIds.map(
            async (id) =>
              JSON.parse(
                await readFile(join(sessionsDir, id, "manifest.json"), "utf8"),
              ) as SessionManifest,
          ),
        );
        expect(manifests.map((m) => m.profile).sort()).toEqual(["smoke-a", "smoke-b"]);
        for (const m of manifests) {
          expect(m.status).toBe("completed");
          expect(m.exit_code).toBe(0);
          expect(pathsEqual(m.project_real_path, projectRealPath)).toBe(true);
        }

        // Verify zero global ~/.claude mutation and clean git status
        const claudeSkillsAfter = await readdir(join(realHome, ".claude", "skills")).catch(() => []);
        expect(claudeSkillsAfter).toEqual(claudeSkillsBefore);
        const claudeSettingsAfter = await readFile(
          join(realHome, ".claude", "settings.json"),
          "utf8",
        ).catch(() => null);
        expect(claudeSettingsAfter).toBe(claudeSettingsBefore);

        const gitStatus = await runCmd(["git", "status", "--porcelain"], projectDir, nativeEnv);
        expect(gitStatus.exitCode).toBe(0);
        expect(gitStatus.stdout).toBe("");
      } finally {
        await removeDirectoryWithRetry(fixtureRoot, { maxRetries: 15, retryDelay: 100 });
        for (const dirToClean of transcriptProjectDirsToClean) {
          await removeDirectoryWithRetry(dirToClean, { maxRetries: 15, retryDelay: 100 });
        }
      }
    },
    120_000,
  );

  test.skipIf(!SMOKE_ENABLED || !isWindowsPlatform())(
    "executes compiled cosplay.exe cleanly from PowerShell, cmd.exe, and Git Bash without mutating host config",
    async () => {
      const realHome = resolveHomeDir(process.env);
      const fixtureRoot = await mkdtemp(join(realHome, ".cosplay-win-shells-smoke-"));

      try {
        const nativeEnv = buildCleanNativeEnv(realHome);
        const compiledBin = join(fixtureRoot, "bin", "cosplay.exe");
        await mkdir(dirname(compiledBin), { recursive: true });
        const buildRes = await runCmd(
          [process.execPath, "build", "--compile", CLI_ENTRY, "--outfile", compiledBin],
          REPO_ROOT,
          nativeEnv,
        );
        expect(buildRes.exitCode, buildRes.stderr).toBe(0);

        const configDir = join(fixtureRoot, "cosplay-config");
        const dataDir = join(fixtureRoot, "cosplay-data");
        const projectDir = join(fixtureRoot, "proj");
        await mkdir(dataDir, { recursive: true });
        await mkdir(projectDir, { recursive: true });

        const cliEnv: Record<string, string> = {
          ...nativeEnv,
          COSPLAY_CONFIG_DIR: configDir,
          COSPLAY_DATA_DIR: dataDir,
        };

        const claudeSkillsBefore = await readdir(join(realHome, ".claude", "skills")).catch(() => []);
        const geminiConfigBefore = await readdir(join(realHome, ".gemini", "config")).catch(() => []);

        expect((await runCmd([compiledBin, "init"], fixtureRoot, cliEnv)).exitCode).toBe(0);
        expect(
          (await runCmd([compiledBin, "profile", "create", "shell-check"], fixtureRoot, cliEnv))
            .exitCode,
        ).toBe(0);

        const assertHarnessList = (stdout: string, shellLabel: string) => {
          const parsed = JSON.parse(stdout) as Array<{
            id: string;
            installed: boolean;
            strictIsolation: boolean;
            warning: string | null;
            platformVerification: { platform: string; status: string } | null;
          }>;
          const claude = parsed.find((h) => h.id === "claude");
          const agy = parsed.find((h) => h.id === "agy");
          expect(claude?.installed, `${shellLabel}: claude installed`).toBe(true);
          expect(claude?.platformVerification?.status, `${shellLabel}: claude verified`).toBe(
            "verified",
          );
          expect(claude?.warning, `${shellLabel}: claude warning`).toBeNull();
          expect(agy?.installed, `${shellLabel}: agy installed`).toBe(true);
          expect(agy?.platformVerification?.status, `${shellLabel}: agy verified`).toBe("verified");
          expect(agy?.warning, `${shellLabel}: agy warning`).toBeNull();
        };

        // 1. PowerShell
        const psHarness = await runCmd(
          [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `& '${compiledBin}' harness list --json`,
          ],
          fixtureRoot,
          cliEnv,
        );
        expect(psHarness.exitCode, psHarness.stderr).toBe(0);
        assertHarnessList(psHarness.stdout, "PowerShell");

        const psInspect = await runCmd(
          [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `& '${compiledBin}' inspect '${projectDir}' -p shell-check -H claude --json`,
          ],
          fixtureRoot,
          cliEnv,
        );
        expect(psInspect.exitCode, psInspect.stderr).toBe(0);
        expect(JSON.parse(psInspect.stdout).readyToLaunch).toBe(true);

        // 2. cmd.exe
        const cmdHarness = await runCmdExeCommand(
          `"${compiledBin}" harness list --json`,
          fixtureRoot,
          cliEnv,
        );
        expect(cmdHarness.exitCode, cmdHarness.stderr).toBe(0);
        assertHarnessList(cmdHarness.stdout, "cmd.exe");

        const cmdInspect = await runCmdExeCommand(
          `"${compiledBin}" inspect "${projectDir}" -p shell-check -H claude --json`,
          fixtureRoot,
          cliEnv,
        );
        expect(cmdInspect.exitCode, cmdInspect.stderr).toBe(0);
        expect(JSON.parse(cmdInspect.stdout).readyToLaunch).toBe(true);

        // 3. Git Bash
        const gitBash = await resolveGitBashExecutable(cliEnv);
        expect(gitBash).not.toBeNull();
        const binPosix = compiledBin.replaceAll("\\", "/");
        const projPosix = projectDir.replaceAll("\\", "/");

        const bashHarness = await runCmd(
          [gitBash!, "-c", `"${binPosix}" harness list --json`],
          fixtureRoot,
          cliEnv,
        );
        expect(bashHarness.exitCode, bashHarness.stderr).toBe(0);
        assertHarnessList(bashHarness.stdout, "Git Bash");

        const bashInspect = await runCmd(
          [gitBash!, "-c", `"${binPosix}" inspect "${projPosix}" -p shell-check -H claude --json`],
          fixtureRoot,
          cliEnv,
        );
        expect(bashInspect.exitCode, bashInspect.stderr).toBe(0);
        expect(JSON.parse(bashInspect.stdout).readyToLaunch).toBe(true);

        // Verify zero mutation of host global directories
        expect(await readdir(join(realHome, ".claude", "skills")).catch(() => [])).toEqual(
          claudeSkillsBefore,
        );
        expect(await readdir(join(realHome, ".gemini", "config")).catch(() => [])).toEqual(
          geminiConfigBefore,
        );
      } finally {
        await removeDirectoryWithRetry(fixtureRoot, { maxRetries: 15, retryDelay: 100 });
      }
    },
    120_000,
  );
});
