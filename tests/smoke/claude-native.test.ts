import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { initCosplayConfig } from "../../src/commands/init.ts";
import { createProfile } from "../../src/commands/profile.ts";
import { loadCosplayConfig, loadProfile } from "../../src/config/load.ts";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import { ClaudeCodeAdapter } from "../../src/harnesses/claude.ts";
import { compileEnvironment } from "../../src/runtime/compiler.ts";
import { allocateSessionPaths, ensureSessionRuntimeDir } from "../../src/runtime/session.ts";
import { enableSkill } from "../../src/skills/enable.ts";
import { importLocalSkill } from "../../src/skills/import.ts";
import { resolveProfileSkills } from "../../src/skills/resolve.ts";
import type { EnvMap } from "../../src/types.ts";

const SMOKE_ENABLED = process.env.COSPLAY_NATIVE_SMOKE === "1";

const PROJECT_MARKER = "COSPLAY_SMOKE_PROJECT_MARKER_7731";
const PROFILE_A_MARKER = "COSPLAY_SMOKE_PROFILE_A_MARKER_4412";
const PROFILE_B_MARKER = "COSPLAY_SMOKE_PROFILE_B_MARKER_9927";

interface ClaudeInitEvent {
  readonly cwd?: string;
  readonly session_id?: string;
  readonly apiKeySource?: string;
  readonly skills?: readonly (string | { readonly name?: string })[];
  readonly plugins?: readonly (string | { readonly name?: string })[];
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
    if (
      key === "CLAUDECODE" ||
      key === "CLAUDE_PID" ||
      key === "CLAUDE_TMPDIR" ||
      key === "CLAUDE_EFFORT" ||
      (key.startsWith("CLAUDE_CODE_") && key !== "CLAUDE_CODE_PLUGIN_DIRS")
    ) {
      continue;
    }
    env[key] = value;
  }
  env.HOME = realHome;
  return env;
}

async function createSkillFixture(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Smoke test fixture skill ${name}. Never invoke.\n---\nFixture skill ${name}.\n`,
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
  const proc = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("Claude Code native smoke test (opt-in via COSPLAY_NATIVE_SMOKE=1)", () => {
  test.skipIf(!SMOKE_ENABLED)(
    "AC06/AC07/AC14: two concurrent profiles stay isolated against real claude without mutating project or global config",
    async () => {
      const realHome = process.env.HOME && process.env.HOME.trim().length > 0 ? process.env.HOME : homedir();
      // Fixture MUST live under $HOME because Claude Code skips project CLAUDE.md under /private/tmp/claude-*.
      const fixtureRoot = await mkdtemp(join(realHome, ".cosplay-smoke-claude-"));
      const transcriptProjectDirsToClean = new Set<string>();

      try {
        const nativeEnv = buildCleanNativeEnv(realHome);
        const adapter = new ClaudeCodeAdapter();
        const installation = await adapter.detect(nativeEnv);
        expect(installation).not.toBeNull();
        const caps = await adapter.capabilities(installation!, nativeEnv);
        expect(caps.strictIsolation).toBe(true);

        // Keep Cosplay config/data completely inside fixtureRoot while preserving real $HOME for claude OAuth.
        const cosplayPaths = resolveCosplayPaths(
          {
            HOME: fixtureRoot,
            XDG_DATA_HOME: join(fixtureRoot, "xdg-data"),
          },
          fixtureRoot,
        );

        await initCosplayConfig(cosplayPaths);
        await createProfile({ name: "smoke-a", description: "Smoke A", paths: cosplayPaths });
        await createProfile({ name: "smoke-b", description: "Smoke B", paths: cosplayPaths });

        await writeFile(
          join(cosplayPaths.profilesDir, "smoke-a", "AGENTS.md"),
          `# Smoke Profile A\n${PROFILE_A_MARKER}\n`,
          "utf8",
        );
        await writeFile(
          join(cosplayPaths.profilesDir, "smoke-b", "AGENTS.md"),
          `# Smoke Profile B\n${PROFILE_B_MARKER}\n`,
          "utf8",
        );

        const skillASrc = await createSkillFixture(
          join(fixtureRoot, "skill-src", "smoke-a-skill"),
          "smoke-a-skill",
        );
        const skillBSrc = await createSkillFixture(
          join(fixtureRoot, "skill-src", "smoke-b-skill"),
          "smoke-b-skill",
        );

        await importLocalSkill(skillASrc, cosplayPaths);
        await importLocalSkill(skillBSrc, cosplayPaths);
        await enableSkill("smoke-a-skill", "smoke-a", cosplayPaths);
        await enableSkill("smoke-b-skill", "smoke-b", cosplayPaths);

        // Clean Git fixture project with native CLAUDE.md and project skill
        const projectDir = join(fixtureRoot, "proj");
        await mkdir(projectDir, { recursive: true });
        await writeFile(join(projectDir, "CLAUDE.md"), `${PROJECT_MARKER}\n`, "utf8");
        await createSkillFixture(
          join(projectDir, ".claude", "skills", "smoke-project-skill"),
          "smoke-project-skill",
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
        expect((await runCmd(["git", "commit", "-q", "-m", "init"], projectDir, gitEnv)).exitCode).toBe(
          0,
        );

        const projectRealPath = await realpath(projectDir);
        const cosplayConfig = await loadCosplayConfig(cosplayPaths.cosplayFile);

        // Collect user's real ambient ~/.claude/skills entries (excluding bundled names) to assert zero leakage
        const ambientSources = await adapter.inspectAmbient(nativeEnv, projectRealPath);
        const userSkillEntries =
          ambientSources.find((s) => s.category === "user-skills")?.entries ?? [];
        const bundledSkillNames = new Set([
          "batch",
          "claude-api",
          "code-review",
          "debug",
          "keybindings-help",
          "loop",
          "remember",
          "simplify",
          "update-config",
          "verify",
        ]);
        const nonBundledUserSkills = userSkillEntries.filter(
          (name) => !bundledSkillNames.has(name),
        );

        const launchProfile = async (profileName: "smoke-a" | "smoke-b") => {
          const profile = await loadProfile(profileName, cosplayPaths);
          const resolvedSkills = await resolveProfileSkills({
            profileName: profile.name,
            profileSkills: profile.skills,
            globalSkills: cosplayConfig.skills,
            paths: cosplayPaths,
          });
          const compiledEnv = await compileEnvironment({
            paths: cosplayPaths,
            cosplayConfig,
            profile,
            skills: resolvedSkills,
            harnessId: adapter.id,
            harnessVersion: installation!.version,
            adapterVersion: adapter.version,
          });
          const session = allocateSessionPaths(cosplayPaths);
          await ensureSessionRuntimeDir(session);

          const launchCtx = {
            sessionId: session.sessionId,
            installation: installation!,
            profile,
            projectRealPath,
            runtimeDir: session.runtimeDir,
            environment: compiledEnv,
            instructionsFile: compiledEnv.instructionsFile,
            skillsDir: compiledEnv.skillsDir,
            skills: compiledEnv.skills,
            nativeArgs: [
              "-p",
              "Reply with exactly: OK",
              "--model",
              "haiku",
              "--max-turns",
              "1",
              "--output-format",
              "stream-json",
              "--verbose",
            ],
            env: nativeEnv as EnvMap,
          };

          const diagnostics = await adapter.validate(launchCtx);
          expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
          const spec = await adapter.prepare(launchCtx);

          const cleanSpecEnv: Record<string, string> = {};
          for (const [k, v] of Object.entries(spec.env)) {
            if (v !== undefined) {
              cleanSpecEnv[k] = v;
            }
          }

          const outcome = await runCmd([spec.executable, ...spec.args], spec.cwd, cleanSpecEnv);
          let initEvent: ClaudeInitEvent | null = null;
          for (const line of outcome.stdout.split(/\r?\n/)) {
            if (!line.trim()) {
              continue;
            }
            try {
              const parsed = JSON.parse(line) as { type?: string; subtype?: string } & ClaudeInitEvent;
              if (parsed.type === "system" && parsed.subtype === "init") {
                initEvent = parsed;
              }
            } catch {
              // Ignore non-JSON lines.
            }
          }

          const claudeProjectsDir = join(realHome, ".claude", "projects");
          const transcriptPath = initEvent?.session_id
            ? await findTranscriptBySessionId(claudeProjectsDir, initEvent.session_id)
            : null;
          if (transcriptPath && transcriptPath.includes("cosplay-smoke-claude-")) {
            transcriptProjectDirsToClean.add(dirname(transcriptPath));
          }
          const transcriptText = transcriptPath ? await readFile(transcriptPath, "utf8") : "";

          return { outcome, initEvent, transcriptText };
        };

        // Launch profiles A and B concurrently against the exact same project directory (AC07)
        const [runA, runB] = await Promise.all([launchProfile("smoke-a"), launchProfile("smoke-b")]);

        expect(runA.outcome.exitCode, runA.outcome.stderr).toBe(0);
        expect(runB.outcome.exitCode, runB.outcome.stderr).toBe(0);
        expect(runA.initEvent).not.toBeNull();
        expect(runB.initEvent).not.toBeNull();

        expect(runA.initEvent?.cwd).toBe(projectRealPath);
        expect(runB.initEvent?.cwd).toBe(projectRealPath);
        expect(runA.initEvent?.memory_paths ?? []).toEqual([]);
        expect(runB.initEvent?.memory_paths ?? []).toEqual([]);

        const skillsA = normalizeNames(runA.initEvent?.skills);
        const skillsB = normalizeNames(runB.initEvent?.skills);

        expect(skillsA).toContain("cosplay-profile-smoke-a:smoke-a-skill");
        expect(skillsA).toContain("smoke-project-skill");
        expect(skillsA).not.toContain("cosplay-profile-smoke-b:smoke-b-skill");
        expect(skillsA).not.toContain("smoke-b-skill");

        expect(skillsB).toContain("cosplay-profile-smoke-b:smoke-b-skill");
        expect(skillsB).toContain("smoke-project-skill");
        expect(skillsB).not.toContain("cosplay-profile-smoke-a:smoke-a-skill");
        expect(skillsB).not.toContain("smoke-a-skill");

        for (const leakedName of nonBundledUserSkills) {
          expect(skillsA).not.toContain(leakedName);
          expect(skillsB).not.toContain(leakedName);
        }

        // Deterministic transcript instruction-marker evidence
        expect(runA.transcriptText).toContain(PROFILE_A_MARKER);
        expect(runA.transcriptText).toContain(PROJECT_MARKER);
        expect(runA.transcriptText).not.toContain(PROFILE_B_MARKER);

        expect(runB.transcriptText).toContain(PROFILE_B_MARKER);
        expect(runB.transcriptText).toContain(PROJECT_MARKER);
        expect(runB.transcriptText).not.toContain(PROFILE_A_MARKER);

        // Clean project working tree (AC11)
        const gitStatus = await runCmd(["git", "status", "--porcelain"], projectDir, nativeEnv);
        expect(gitStatus.exitCode).toBe(0);
        expect(gitStatus.stdout).toBe("");
      } finally {
        await rm(fixtureRoot, { recursive: true, force: true });
        for (const dirToClean of transcriptProjectDirsToClean) {
          await rm(dirToClean, { recursive: true, force: true });
        }
      }
    },
    120_000,
  );
});
