import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathsEqual } from "../../src/config/platform.ts";
import type { SessionManifest } from "../../src/types.ts";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createExecutableShim,
  makeTempDirWithCleanup,
  REPO_ROOT,
  runSubprocess,
} from "../helpers/process.ts";

let buildDir = "";
let compiledBinary = "";
const tempDirs: string[] = [];

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

afterAll(async () => {
  if (buildDir) {
    await cleanupTempDirs([buildDir]);
  }
});

async function waitForFile(filePath: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await stat(filePath);
      if (st.isFile()) {
        return;
      }
    } catch {
      // Not ready yet.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function createControllableClaudeShim(binDir: string): Promise<string> {
  const scriptContent = [
    'import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "const args = process.argv.slice(2);",
    'if (args.length === 1 && args[0] === "--version") {',
    '  process.stdout.write("2.1.337 (Claude Code)\\n");',
    "  process.exit(0);",
    "}",
    "const getFlagValue = (flag) => {",
    "  const idx = args.indexOf(flag);",
    "  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;",
    "};",
    'const pluginDir = getFlagValue("--plugin-dir");',
    'const promptFile = getFlagValue("--append-system-prompt-file");',
    'const pluginSkills = pluginDir && existsSync(join(pluginDir, "skills"))',
    '  ? readdirSync(join(pluginDir, "skills")).sort()',
    "  : [];",
    'const promptContent = promptFile && existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";',
    "const recordPath = process.env.TEST_CLAUDE_RECORD;",
    "if (recordPath) {",
    "  writeFileSync(",
    "    recordPath,",
    "    JSON.stringify({ args, cwd: process.cwd(), pluginDir, pluginSkills, promptContent }, null, 2),",
    "  );",
    "}",
    "const readyFile = process.env.TEST_READY_FILE;",
    "if (readyFile) {",
    '  writeFileSync(readyFile, "ready\\n");',
    "}",
    "const releaseFile = process.env.TEST_RELEASE_FILE;",
    "if (releaseFile) {",
    '  if (process.platform !== "win32") {',
    '    process.once("SIGINT", () => {',
    '      process.removeAllListeners("SIGINT");',
    '      process.kill(process.pid, "SIGINT");',
    "    });",
    "  }",
    "  while (!existsSync(releaseFile)) {",
    "    await new Promise((r) => setTimeout(r, 25));",
    "  }",
    "}",
    "const exitCode = Number(process.env.TEST_EXIT_CODE ?? \"0\");",
    "process.exit(Number.isNaN(exitCode) ? 0 : exitCode);",
    "",
  ].join("\n");

  const shim = await createExecutableShim({
    dir: binDir,
    name: "claude",
    scriptContent,
  });
  return shim.executablePath;
}

async function createSkillDir(parent: string, name: string): Promise<string> {
  const dir = join(parent, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Skill ${name}\n---\n# ${name}\n`,
    "utf8",
  );
  return dir;
}

async function getCompiledBinary(): Promise<string> {
  if (compiledBinary) {
    return compiledBinary;
  }
  buildDir = await mkdtemp(join(tmpdir(), "cosplay-compiled-bin-"));
  const binaryName = process.platform === "win32" ? "cosplay.exe" : "cosplay";
  const outPath = join(buildDir, binaryName);
  const buildRes = await runSubprocess(
    process.execPath,
    [join(REPO_ROOT, "scripts/build.mjs"), "compile", "--outfile", outPath],
    {
      cwd: REPO_ROOT,
      env: buildIsolatedEnv(),
    },
  );
  expect(buildRes.exitCode, buildRes.stderr).toBe(0);
  const st = await stat(outPath);
  expect(st.isFile()).toBe(true);
  compiledBinary = outPath;
  return compiledBinary;
}

describe("compiled cosplay binary quickstart and concurrent sessions", () => {
  test("quickstart workflow and two concurrent sessions with independent lifecycles via compiled binary", async () => {
    const bin = await getCompiledBinary();
    const root = await makeTempDirWithCleanup(tempDirs, "cosplay-bin-int-");
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg-data");
    const localAppData = join(root, "local-app-data");
    const binDir = join(root, "bin");
    const projectDir = join(root, "my-app");
    const alphaSrc = await createSkillDir(join(root, "src-skills"), "alpha-skill");
    const betaSrc = await createSkillDir(join(root, "src-skills"), "beta-skill");

    await mkdir(join(homeDir, ".claude", "skills", "ambient-leaked-skill"), { recursive: true });
    await writeFile(
      join(homeDir, ".claude", "skills", "ambient-leaked-skill", "SKILL.md"),
      "---\nname: ambient-leaked-skill\ndescription: Unmanaged skill\n---\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".claude", "settings.json"),
      JSON.stringify({ theme: "dark" }, null, 2),
      "utf8",
    );
    await mkdir(xdgDataHome, { recursive: true });
    await mkdir(localAppData, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "CLAUDE.md"), "# My App\nPROJECT_MARKER_100\n", "utf8");

    const claudeBin = await createControllableClaudeShim(binDir);
    const gitEnv = buildIsolatedEnv({
      HOME: homeDir,
      USERPROFILE: homeDir,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    });
    expect((await runSubprocess("git", ["init", "-q"], { cwd: projectDir, env: gitEnv })).exitCode).toBe(0);
    expect((await runSubprocess("git", ["add", "."], { cwd: projectDir, env: gitEnv })).exitCode).toBe(0);
    expect(
      (await runSubprocess("git", ["commit", "-q", "-m", "init"], { cwd: projectDir, env: gitEnv })).exitCode,
    ).toBe(0);

    const baseEnv = buildIsolatedEnv(
      {
        HOME: homeDir,
        USERPROFILE: homeDir,
        LOCALAPPDATA: localAppData,
        XDG_DATA_HOME: xdgDataHome,
        COSPLAY_CLAUDE_BIN: claudeBin,
      },
      { prependPath: [binDir] },
    );

    // 1. Version, non-TTY bare invocation, and bare `--` check on compiled binary
    const versionRes = await runSubprocess(bin, ["--version"], { env: baseEnv });
    expect(versionRes.exitCode, versionRes.stderr).toBe(0);
    expect(versionRes.stdout.trim()).toBe("0.1.0");

    const nonTty = await runSubprocess(bin, [], { env: baseEnv });
    expect(nonTty.exitCode).toBe(1);
    expect(nonTty.stderr).toContain("Usage: cosplay");

    const bareDash = await runSubprocess(bin, ["--", "--foo"], { env: baseEnv });
    expect(bareDash.exitCode).toBe(1);
    expect(bareDash.stderr).toContain("Unexpected passthrough arguments");

    // 2. Quickstart: init -> profile create -> skill import -> skill enable -> project add -> inspect -> doctor
    const initRes = await runSubprocess(bin, ["init"], { env: baseEnv });
    expect(initRes.exitCode, initRes.stderr).toBe(0);
    expect((await runSubprocess(bin, ["profile", "create", "coding"], { env: baseEnv })).exitCode).toBe(0);
    expect((await runSubprocess(bin, ["profile", "create", "marketing"], { env: baseEnv })).exitCode).toBe(0);

    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "AGENTS.md"),
      "# Coding\nCODING_MARKER_AAA\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "marketing", "AGENTS.md"),
      "# Marketing\nMARKETING_MARKER_BBB\n",
      "utf8",
    );

    expect((await runSubprocess(bin, ["skill", "import", alphaSrc], { env: baseEnv })).exitCode).toBe(0);
    expect((await runSubprocess(bin, ["skill", "import", betaSrc], { env: baseEnv })).exitCode).toBe(0);
    expect(
      (await runSubprocess(bin, ["skill", "enable", "local/alpha-skill", "-p", "coding"], { env: baseEnv })).exitCode,
    ).toBe(0);
    expect(
      (await runSubprocess(bin, ["skill", "enable", "local/beta-skill", "-p", "marketing"], { env: baseEnv })).exitCode,
    ).toBe(0);
    expect(
      (await runSubprocess(bin, ["project", "add", projectDir, "--name", "app"], { env: baseEnv })).exitCode,
    ).toBe(0);

    const inspectRes = await runSubprocess(bin, ["inspect", "app", "-p", "coding", "-H", "claude", "--json"], {
      env: baseEnv,
    });
    expect(inspectRes.exitCode, inspectRes.stderr).toBe(0);
    const inspected = JSON.parse(inspectRes.stdout) as {
      readyToLaunch: boolean;
      skills: Array<{ id: string }>;
    };
    expect(inspected.readyToLaunch).toBe(true);
    expect(inspected.skills.map((s) => s.id)).toEqual(["local/alpha-skill"]);

    const doctorRes = await runSubprocess(bin, ["doctor", "--json"], { env: baseEnv });
    expect(doctorRes.exitCode, doctorRes.stderr).toBe(0);

    // The test-only fake harness is not part of the compiled binary.
    const fakeRes = await runSubprocess(bin, ["run", "app", "-p", "coding", "-H", "fake"], {
      env: baseEnv,
    });
    expect(fakeRes.exitCode).toBe(1);
    expect(fakeRes.stderr).toContain('Unknown harness "fake"');

    // 3. Two concurrent sessions with different profiles (run + as) and independent lifecycles
    const claudeSettingsBefore = await readFile(join(homeDir, ".claude", "settings.json"), "utf8");
    const recA = join(root, "rec-a.json");
    const recB = join(root, "rec-b.json");
    const readyA = join(root, "ready-a");
    const readyB = join(root, "ready-b");
    const releaseA = join(root, "release-a");
    const releaseB = join(root, "release-b");

    const procA = Bun.spawn([bin, "run", "app", "-p", "coding", "-H", "claude"], {
      cwd: root,
      env: {
        ...baseEnv,
        TEST_CLAUDE_RECORD: recA,
        TEST_READY_FILE: readyA,
        TEST_RELEASE_FILE: releaseA,
        ...(process.platform === "win32" ? { TEST_EXIT_CODE: "2" } : {}),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const procB = Bun.spawn([bin, "as", "marketing", "-w", "app", "--", "claude"], {
      cwd: root,
      env: {
        ...baseEnv,
        TEST_CLAUDE_RECORD: recB,
        TEST_READY_FILE: readyB,
        TEST_RELEASE_FILE: releaseB,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    await Promise.all([waitForFile(readyA), waitForFile(readyB)]);

    if (process.platform !== "win32") {
      // Interrupt Session A while Session B stays running
      procA.kill("SIGINT");
      const exitA = await procA.exited;
      expect(exitA).toBe(130);
    } else {
      // End Session A with a non-zero exit while Session B stays running
      await writeFile(releaseA, "fail\n", "utf8");
      const exitA = await procA.exited;
      expect(exitA).toBe(2);
    }
    expect(procB.exitCode).toBeNull();

    // Let Session B complete normally
    await writeFile(releaseB, "go\n", "utf8");
    const exitB = await procB.exited;
    expect(exitB).toBe(0);

    const parsedA = JSON.parse(await readFile(recA, "utf8")) as {
      cwd: string;
      args: string[];
      pluginSkills: string[];
      promptContent: string;
    };
    const parsedB = JSON.parse(await readFile(recB, "utf8")) as {
      cwd: string;
      args: string[];
      pluginSkills: string[];
      promptContent: string;
    };
    const projectReal = await realpath(projectDir);

    expect(pathsEqual(parsedA.cwd, projectReal)).toBe(true);
    expect(parsedA.args).toContain("--setting-sources");
    expect(parsedA.args).toContain("project,local");
    expect(parsedA.pluginSkills).toEqual(["alpha-skill"]);
    expect(parsedA.promptContent).toContain("CODING_MARKER_AAA");
    expect(parsedA.promptContent).not.toContain("MARKETING_MARKER_BBB");

    expect(pathsEqual(parsedB.cwd, projectReal)).toBe(true);
    expect(parsedB.args).toContain("--setting-sources");
    expect(parsedB.args).toContain("project,local");
    expect(parsedB.pluginSkills).toEqual(["beta-skill"]);
    expect(parsedB.promptContent).toContain("MARKETING_MARKER_BBB");
    expect(parsedB.promptContent).not.toContain("CODING_MARKER_AAA");

    // Verify independent session manifests & zero global/project mutation
    const sessionsDir = join(xdgDataHome, "cosplay", "sessions");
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
    const mCoding = manifests.find((m) => m.profile === "coding");
    const mMarketing = manifests.find((m) => m.profile === "marketing");
    if (process.platform !== "win32") {
      expect(mCoding?.status).toBe("interrupted");
      expect(mCoding?.exit_code).toBe(130);
    } else {
      expect(mCoding?.status).toBe("failed");
      expect(mCoding?.exit_code).toBe(2);
    }
    expect(mMarketing?.status).toBe("completed");
    expect(mMarketing?.exit_code).toBe(0);

    expect(await readFile(join(homeDir, ".claude", "settings.json"), "utf8")).toBe(
      claudeSettingsBefore,
    );
    const gitStatus = await runSubprocess("git", ["status", "--porcelain"], {
      cwd: projectDir,
      env: gitEnv,
    });
    expect(gitStatus.stdout).toBe("");
  }, 60_000);
});
