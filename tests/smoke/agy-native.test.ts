import { afterEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadedProfile } from "../../src/config/load.ts";
import { isWindowsPlatform, pathsEqual, resolveHomeDir } from "../../src/config/platform.ts";
import type { LaunchContext } from "../../src/harnesses/adapter.ts";
import { AntigravityAdapter } from "../../src/harnesses/agy.ts";
import type { CompiledEnvironment } from "../../src/runtime/compiler.ts";
import { runCapturedProcess } from "../../src/runtime/process.ts";
import type { EnvMap } from "../../src/types.ts";

const RUN_NATIVE_SMOKE = process.env.COSPLAY_NATIVE_SMOKE === "1";
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-agy-smoke-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

function buildCleanNativeEnv(hostHome: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (isWindowsPlatform()) {
    env.USERPROFILE = hostHome;
  }
  env.HOME = hostHome;
  return env;
}

async function runCmd(
  cmd: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return runCapturedProcess(cmd[0]!, cmd.slice(1), {
    cwd: options.cwd,
    env: options.env ?? process.env,
  });
}

async function writeSkillDir(baseDir: string, folderName: string): Promise<string> {
  const dir = join(baseDir, folderName);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${folderName}\ndescription: Smoke test skill ${folderName}\n---\n# ${folderName}\n`,
    "utf8",
  );
  return dir;
}

async function snapshotDirMtimes(dirPath: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch {
    return out;
  }
  for (const name of entries.sort()) {
    try {
      const st = await lstat(join(dirPath, name));
      out[name] = st.mtimeMs;
    } catch {
      // Ignore entries disappearing concurrently.
    }
  }
  return out;
}

function makeSmokeLaunchContext(input: {
  sessionId: string;
  profileName: string;
  installation: { id: string; executable: string; version: string };
  projectRealPath: string;
  runtimeDir: string;
  envRoot: string;
  instructionsFile: string;
  skillName: string;
  skillPath: string;
  env: EnvMap;
}): LaunchContext {
  const profile: LoadedProfile = {
    name: input.profileName,
    profileDir: join(input.envRoot, "profiles", input.profileName),
    profileFile: join(input.envRoot, "profiles", input.profileName, "profile.yaml"),
    skills: [],
    harnesses: {},
  };

  const skills = [
    {
      id: `smoke/pkg/${input.skillName}`,
      package: "smoke/pkg",
      visibleName: input.skillName,
      frontmatterName: input.skillName,
      revision: "smoke-rev",
      integrity: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      origin: "profile" as const,
      path: input.skillPath,
    },
  ];

  const environment: CompiledEnvironment = {
    profileName: input.profileName,
    profileSnapshotHash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    harnessId: "agy",
    harnessVersion: input.installation.version,
    adapterVersion: "0.1.0",
    cacheKey: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    contentHash: "1111111111111111111111111111111111111111111111111111111111111111",
    environmentDir: input.envRoot,
    metadataFile: join(input.envRoot, "environment.json"),
    instructionsFile: input.instructionsFile,
    instructionSources: [],
    skillsDir: join(input.envRoot, "skills"),
    skills,
    cacheHit: false,
  };

  return {
    sessionId: input.sessionId,
    installation: input.installation,
    profile,
    projectRealPath: input.projectRealPath,
    runtimeDir: input.runtimeDir,
    environment,
    instructionsFile: input.instructionsFile,
    skillsDir: environment.skillsDir,
    skills,
    nativeArgs: ["-p", "/skills", "--output-format", "json"],
    env: input.env,
  };
}

describe("Antigravity CLI native smoke test (opt-in via COSPLAY_NATIVE_SMOKE=1)", () => {
  test.skipIf(!RUN_NATIVE_SMOKE)(
    "verifies fail-closed host check and two-concurrent-profile isolation against real agy without mutating $HOME (AC06, AC07, AC08, AC11, AC14)",
    async () => {
      const hostHome = resolveHomeDir(process.env);
      const nativeEnv = buildCleanNativeEnv(hostHome);
      const adapter = new AntigravityAdapter();
      const installation = await adapter.detect(nativeEnv);
      expect(installation).not.toBeNull();
      expect(installation?.id).toBe("agy");

      const caps = await adapter.capabilities(installation!, nativeEnv);
      expect(caps.strictIsolation).toBe(true);

      const sharedConfigDir = join(hostHome, ".gemini", "config");
      const geminiSkillsDir = join(hostHome, ".gemini", "skills");
      const agentsSkillsDir = join(hostHome, ".agents", "skills");
      const [mtimesBefore, geminiSkillsBefore, agentsSkillsBefore] = await Promise.all([
        snapshotDirMtimes(sharedConfigDir),
        snapshotDirMtimes(geminiSkillsDir),
        snapshotDirMtimes(agentsSkillsDir),
      ]);

      // Build disposable clean Git fixture project under tmpdir (never touches host home)
      const root = await makeTempDir();
      const projectDir = join(root, "project");
      await mkdir(projectDir, { recursive: true });
      await writeFile(join(projectDir, "AGENTS.md"), "# Project Native\nPROJECT_SMOKE_MARKER\n", "utf8");
      await writeSkillDir(join(projectDir, ".agents", "skills"), "cosplay-smoke-proj-skill");

      const gitEnv = {
        ...nativeEnv,
        GIT_AUTHOR_NAME: "Smoke",
        GIT_AUTHOR_EMAIL: "smoke@example.com",
        GIT_COMMITTER_NAME: "Smoke",
        GIT_COMMITTER_EMAIL: "smoke@example.com",
      };
      expect((await runCmd(["git", "init", "-q"], { cwd: projectDir, env: gitEnv })).exitCode).toBe(0);
      expect((await runCmd(["git", "add", "-A"], { cwd: projectDir, env: gitEnv })).exitCode).toBe(0);
      expect(
        (await runCmd(["git", "commit", "-q", "-m", "init"], { cwd: projectDir, env: gitEnv }))
          .exitCode,
      ).toBe(0);

      const projectRealPath = await realpath(projectDir);

      // Prepare two distinct profiles (A and B)
      const envRootA = join(root, "env-a");
      const envRootB = join(root, "env-b");
      const runtimeA = join(root, "runtime-a");
      const runtimeB = join(root, "runtime-b");
      await Promise.all([
        mkdir(envRootA, { recursive: true }),
        mkdir(envRootB, { recursive: true }),
        mkdir(runtimeA, { recursive: true }),
        mkdir(runtimeB, { recursive: true }),
      ]);

      const instrA = join(envRootA, "AGENTS.md");
      const instrB = join(envRootB, "AGENTS.md");
      await writeFile(instrA, "# Profile A\nSMOKE_PROFILE_A_MARKER\n", "utf8");
      await writeFile(instrB, "# Profile B\nSMOKE_PROFILE_B_MARKER\n", "utf8");

      const skillPathA = await writeSkillDir(join(envRootA, "skills"), "cosplay-smoke-profile-a");
      const skillPathB = await writeSkillDir(join(envRootB, "skills"), "cosplay-smoke-profile-b");

      const ctxA = makeSmokeLaunchContext({
        sessionId: "smoke-a",
        profileName: "smoke-a",
        installation: installation!,
        projectRealPath,
        runtimeDir: runtimeA,
        envRoot: envRootA,
        instructionsFile: instrA,
        skillName: "cosplay-smoke-profile-a",
        skillPath: skillPathA,
        env: nativeEnv,
      });
      const ctxB = makeSmokeLaunchContext({
        sessionId: "smoke-b",
        profileName: "smoke-b",
        installation: installation!,
        projectRealPath,
        runtimeDir: runtimeB,
        envRoot: envRootB,
        instructionsFile: instrB,
        skillName: "cosplay-smoke-profile-b",
        skillPath: skillPathB,
        env: nativeEnv,
      });

      // Validate fail-closed behavior honestly against real host state
      const ambient = await adapter.inspectAmbient(nativeEnv, projectRealPath);
      const blockingAmbient = ambient.filter((s) => s.status === "blocking");
      const diagsA = await adapter.validate(ctxA);
      const errorsA = diagsA.filter((d) => d.severity === "error");

      if (blockingAmbient.length > 0) {
        // Host has unsuppressible ambient skills/rules -> adapter MUST fail closed in both
        // validate() and prepare() (defense-in-depth)!
        expect(errorsA.length).toBeGreaterThanOrEqual(blockingAmbient.length);
        for (const source of blockingAmbient) {
          expect(errorsA.some((e) => e.message.includes(source.path))).toBe(true);
        }
        await expect(adapter.prepare(ctxA)).rejects.toThrow("refused strict launch");
      } else {
        expect(errorsA).toEqual([]);
      }

      // Run concurrent deterministic /skills inventory checks for Profile A and Profile B.
      // When the host has unsuppressible blocking ambient sources (already verified to fail
      // closed above), mask only those blocking paths in a smoke-only adapter so we can still
      // exercise live concurrent agy isolation without mutating the user's real $HOME.
      const blockingPaths = blockingAmbient.map((source) => source.path);
      const isMaskedBlockingPath = (targetPath: string): boolean =>
        blockingPaths.some((blocked) => pathsEqual(targetPath, blocked));
      const enoentFor = (targetPath: string): NodeJS.ErrnoException => {
        const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        return err;
      };
      const prepareAdapter =
        blockingPaths.length > 0
          ? new AntigravityAdapter({
              ambientFs: {
                readdir: async (targetPath) => {
                  if (isMaskedBlockingPath(targetPath)) {
                    throw enoentFor(targetPath);
                  }
                  return readdir(targetPath);
                },
                stat: async (targetPath) => {
                  if (isMaskedBlockingPath(targetPath)) {
                    throw enoentFor(targetPath);
                  }
                  return stat(targetPath);
                },
                readFile: async (targetPath, encoding) => {
                  if (isMaskedBlockingPath(targetPath)) {
                    throw enoentFor(targetPath);
                  }
                  return readFile(targetPath, encoding);
                },
              },
            })
          : adapter;

      const [specA, specB] = await Promise.all([
        prepareAdapter.prepare(ctxA),
        prepareAdapter.prepare(ctxB),
      ]);
      const [resA, resB] = await Promise.all([
        runCmd([specA.executable, ...specA.args], { cwd: specA.cwd, env: specA.env }),
        runCmd([specB.executable, ...specB.args], { cwd: specB.cwd, env: specB.env }),
      ]);

      expect(resA.exitCode, `Profile A agy stderr: ${resA.stderr}`).toBe(0);
      expect(resB.exitCode, `Profile B agy stderr: ${resB.stderr}`).toBe(0);

      const parseSkillNames = (rawStdout: string): string[] => {
        const parsed = JSON.parse(rawStdout) as {
          command?: { data?: { skills?: Array<{ name: string }> } };
        };
        return (parsed.command?.data?.skills ?? []).map((s) => s.name).sort();
      };

      const namesA = parseSkillNames(resA.stdout);
      const namesB = parseSkillNames(resB.stdout);

      expect(namesA).toContain("cosplay-smoke-profile-a");
      expect(namesA).toContain("cosplay-smoke-proj-skill");
      expect(namesA).not.toContain("cosplay-smoke-profile-b");

      expect(namesB).toContain("cosplay-smoke-profile-b");
      expect(namesB).toContain("cosplay-smoke-proj-skill");
      expect(namesB).not.toContain("cosplay-smoke-profile-a");

      // Verify suppressed host skills from ~/.agents/skills and ~/.gemini/config/skills did not leak
      const suppressedNames = new Set(
        ambient
          .filter((s) => s.status === "suppressed" && s.category === "unmanaged-skills")
          .flatMap((s) => s.entries ?? []),
      );
      for (const name of suppressedNames) {
        expect(namesA).not.toContain(name);
        expect(namesB).not.toContain(name);
      }

      // Clean git tree (AC11) and untouched ~/.gemini/config, ~/.gemini/skills, ~/.agents/skills
      const gitStatus = await runCmd(["git", "status", "--porcelain"], {
        cwd: projectDir,
        env: nativeEnv,
      });
      expect(gitStatus.exitCode).toBe(0);
      expect(gitStatus.stdout).toBe("");

      const [mtimesAfter, geminiSkillsAfter, agentsSkillsAfter] = await Promise.all([
        snapshotDirMtimes(sharedConfigDir),
        snapshotDirMtimes(geminiSkillsDir),
        snapshotDirMtimes(agentsSkillsDir),
      ]);
      expect(mtimesAfter).toEqual(mtimesBefore);
      expect(geminiSkillsAfter).toEqual(geminiSkillsBefore);
      expect(agentsSkillsAfter).toEqual(agentsSkillsBefore);
    },
    60_000,
  );
});
