import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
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
import { delimiter, join, resolve } from "node:path";

const CLI_ENTRY = resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-agy-int-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function runCmd(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env,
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

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return runCmd([process.execPath, CLI_ENTRY, ...args], options);
}

async function writeSkillDir(baseDir: string, folderName: string, name = folderName): Promise<string> {
  const dir = join(baseDir, folderName);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Skill ${name}\n---\n# ${name}\n`,
    "utf8",
  );
  return dir;
}

async function installFakeAgyShim(binDir: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const shimPath = join(binDir, "agy");
  const script = `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") {
  process.stdout.write("1.5.25\\n");
  process.exit(0);
}

const recordPath = process.env.FAKE_AGY_RECORD;
if (recordPath) {
  writeFileSync(
    recordPath,
    JSON.stringify({
      args,
      cwd: process.cwd(),
      home: process.env.HOME,
    }),
    "utf8",
  );
}
process.exit(0);
`;
  await writeFile(shimPath, script, "utf8");
  await chmod(shimPath, 0o755);
  return shimPath;
}

async function setupFixture() {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const binDir = join(root, "fake-bin");
  const projectDir = join(root, "project");

  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await installFakeAgyShim(binDir);

  await writeFile(join(projectDir, "README.md"), "# Fixture Repo\n", "utf8");
  await writeSkillDir(join(projectDir, ".agents", "skills"), "proj-skill");

  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  expect((await runCmd(["git", "init", "-q"], { cwd: projectDir, env: gitEnv })).exitCode).toBe(0);
  expect((await runCmd(["git", "add", "-A"], { cwd: projectDir, env: gitEnv })).exitCode).toBe(0);
  expect(
    (await runCmd(["git", "commit", "-q", "-m", "init"], { cwd: projectDir, env: gitEnv }))
      .exitCode,
  ).toBe(0);

  const projectRealPath = await realpath(projectDir);
  const baseEnv: Record<string, string> = {
    PATH: `${binDir}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: homeDir,
    XDG_DATA_HOME: xdgDataHome,
  };

  expect((await runCli(["init"], { env: baseEnv })).exitCode).toBe(0);

  return { root, homeDir, xdgDataHome, binDir, projectDir, projectRealPath, baseEnv };
}

describe("cosplay run -H agy integration (fake agy shim on PATH)", () => {
  test("launches agy in real project cwd with --add-dir, --settings, exclusions, retained env, clean git tree, and no $HOME mutation", async () => {
    const fx = await setupFixture();

    // Create a profile with instructions and validated agy settings
    expect((await runCli(["profile", "create", "coding"], { env: fx.baseEnv })).exitCode).toBe(0);
    const profileDir = join(fx.homeDir, ".cosplay", "profiles", "coding");
    await writeFile(join(fx.homeDir, ".cosplay", "AGENTS.md"), "# Common rules\nCOMMON_42\n", "utf8");
    await writeFile(join(profileDir, "AGENTS.md"), "# Coding rules\nCODING_99\n", "utf8");
    await mkdir(join(profileDir, "harnesses"), { recursive: true });
    await writeFile(
      join(profileDir, "harnesses", "agy.json"),
      JSON.stringify({ effort: "high" }),
      "utf8",
    );
    await writeFile(
      join(profileDir, "profile.yaml"),
      [
        "schema_version: 1",
        "name: coding",
        "instructions: AGENTS.md",
        "skills: []",
        "harnesses:",
        "  agy:",
        "    config: harnesses/agy.json",
        "",
      ].join("\n"),
      "utf8",
    );

    // Import and enable `tdd` skill (which also exists as an unmanaged skill in ~/.agents/skills)
    const skillSource = await writeSkillDir(join(fx.root, "skill-src"), "tdd");
    expect((await runCli(["skill", "import", skillSource], { env: fx.baseEnv })).exitCode).toBe(0);
    expect(
      (await runCli(["skill", "enable", "local/tdd", "-p", "coding"], { env: fx.baseEnv }))
        .exitCode,
    ).toBe(0);

    // Populate suppressible ambient sources + harmless 0-byte global rule
    await writeSkillDir(join(fx.homeDir, ".agents", "skills"), "tdd");
    await writeSkillDir(join(fx.homeDir, ".agents", "skills"), "caveman");
    await writeSkillDir(join(fx.homeDir, ".gemini", "config", "skills"), "config-unmanaged");
    await mkdir(join(fx.homeDir, ".gemini", "config", "plugins", "plugin-x"), { recursive: true });
    await mkdir(join(fx.homeDir, ".gemini", "config", "rules"), { recursive: true });
    await writeFile(join(fx.homeDir, ".gemini", "config", "rules", "my-rule.md"), "# Rule\n", "utf8");
    await writeFile(join(fx.homeDir, ".gemini", "AGENTS.md"), "", "utf8");

    const recordPath = join(fx.root, "agy-record.json");
    const runResult = await runCli(
      [
        "run",
        fx.projectDir,
        "-p",
        "coding",
        "-H",
        "agy",
        "--",
        "-p",
        "hello",
        "--output-format",
        "json",
      ],
      {
        env: {
          ...fx.baseEnv,
          FAKE_AGY_RECORD: recordPath,
          GEMINI_API_KEY: "secret-must-not-appear-in-manifest",
        },
      },
    );

    expect(runResult.exitCode).toBe(0);
    expect(runResult.stderr).toBe("");

    const record = JSON.parse(await readFile(recordPath, "utf8")) as {
      args: string[];
      cwd: string;
      home: string;
    };

    expect(record.cwd).toBe(fx.projectRealPath);
    expect(record.home).toBe(fx.homeDir);
    expect(record.args[0]).toBe("--add-dir");
    const agyEnvDir = record.args[1]!;
    expect(record.args[2]).toBe("--settings");
    const settingsPath = record.args[3]!;
    expect(record.args.slice(4)).toEqual(["-p", "hello", "--output-format", "json"]);

    // Verify agy-env contents and retention after exit
    const agentsMd = await readFile(join(agyEnvDir, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("COMMON_42");
    expect(agentsMd).toContain("CODING_99");
    expect((await stat(join(agyEnvDir, ".agents", "skills", "tdd", "SKILL.md"))).isFile()).toBe(
      true,
    );

    const skillsJson = JSON.parse(
      await readFile(join(agyEnvDir, ".agents", "skills.json"), "utf8"),
    ) as { exclude: string[] };
    expect(skillsJson.exclude).toEqual(["caveman", "config-unmanaged"]);

    const pluginsJson = JSON.parse(
      await readFile(join(agyEnvDir, ".agents", "plugins.json"), "utf8"),
    ) as { exclude: string[] };
    expect(pluginsJson.exclude).toEqual(["plugin-x"]);

    const rulesJson = JSON.parse(
      await readFile(join(agyEnvDir, ".agents", "rules.json"), "utf8"),
    ) as { exclude: string[] };
    expect(rulesJson.exclude).toEqual(["my-rule.md"]);

    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual({ effort: "high" });

    // Clean git tree (AC11)
    const gitStatus = await runCmd(["git", "status", "--porcelain"], {
      cwd: fx.projectDir,
      env: fx.baseEnv,
    });
    expect(gitStatus.exitCode).toBe(0);
    expect(gitStatus.stdout).toBe("");

    // Session manifest records agy metadata and excludes secrets
    const sessionsDir = join(fx.xdgDataHome, "cosplay", "sessions");
    const sessionIds = await readdir(sessionsDir);
    expect(sessionIds).toHaveLength(1);
    const manifestRaw = await readFile(join(sessionsDir, sessionIds[0]!, "manifest.json"), "utf8");
    expect(manifestRaw).not.toContain("secret-must-not-appear-in-manifest");
    const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
    expect(manifest.harness_id).toBe("agy");
    expect(manifest.harness_version).toBe("1.5.25");
    expect(manifest.status).toBe("completed");
  });

  test("supports two concurrent profiles without cross-profile leakage or git tree pollution", async () => {
    const fx = await setupFixture();

    expect((await runCli(["profile", "create", "alpha"], { env: fx.baseEnv })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "beta"], { env: fx.baseEnv })).exitCode).toBe(0);

    await writeFile(
      join(fx.homeDir, ".cosplay", "profiles", "alpha", "AGENTS.md"),
      "ALPHA_ONLY_MARKER\n",
      "utf8",
    );
    await writeFile(
      join(fx.homeDir, ".cosplay", "profiles", "beta", "AGENTS.md"),
      "BETA_ONLY_MARKER\n",
      "utf8",
    );

    const skillA = await writeSkillDir(join(fx.root, "src-a"), "skill-alpha");
    const skillB = await writeSkillDir(join(fx.root, "src-b"), "skill-beta");
    expect((await runCli(["skill", "import", skillA], { env: fx.baseEnv })).exitCode).toBe(0);
    expect((await runCli(["skill", "import", skillB], { env: fx.baseEnv })).exitCode).toBe(0);
    expect(
      (await runCli(["skill", "enable", "local/skill-alpha", "-p", "alpha"], { env: fx.baseEnv }))
        .exitCode,
    ).toBe(0);
    expect(
      (await runCli(["skill", "enable", "local/skill-beta", "-p", "beta"], { env: fx.baseEnv }))
        .exitCode,
    ).toBe(0);

    const recordA = join(fx.root, "record-alpha.json");
    const recordB = join(fx.root, "record-beta.json");

    const [resA, resB] = await Promise.all([
      runCli(["run", fx.projectDir, "-p", "alpha", "-H", "agy"], {
        env: { ...fx.baseEnv, FAKE_AGY_RECORD: recordA },
      }),
      runCli(["run", fx.projectDir, "-p", "beta", "-H", "agy"], {
        env: { ...fx.baseEnv, FAKE_AGY_RECORD: recordB },
      }),
    ]);

    expect(resA.exitCode).toBe(0);
    expect(resB.exitCode).toBe(0);

    const recA = JSON.parse(await readFile(recordA, "utf8")) as { args: string[]; cwd: string };
    const recB = JSON.parse(await readFile(recordB, "utf8")) as { args: string[]; cwd: string };
    const envDirA = recA.args[1]!;
    const envDirB = recB.args[1]!;
    expect(envDirA).not.toBe(envDirB);

    expect(await readdir(join(envDirA, ".agents", "skills"))).toEqual(["skill-alpha"]);
    expect(await readdir(join(envDirB, ".agents", "skills"))).toEqual(["skill-beta"]);
    expect(await readFile(join(envDirA, "AGENTS.md"), "utf8")).toContain("ALPHA_ONLY_MARKER");
    expect(await readFile(join(envDirA, "AGENTS.md"), "utf8")).not.toContain("BETA_ONLY_MARKER");
    expect(await readFile(join(envDirB, "AGENTS.md"), "utf8")).toContain("BETA_ONLY_MARKER");
    expect(await readFile(join(envDirB, "AGENTS.md"), "utf8")).not.toContain("ALPHA_ONLY_MARKER");
  });

  test("fails closed before spawning agy when blocking ambient files or reserved flags are present", async () => {
    const fx = await setupFixture();
    expect((await runCli(["profile", "create", "coding"], { env: fx.baseEnv })).exitCode).toBe(0);

    const recordPath = join(fx.root, "must-not-spawn.json");
    const env = { ...fx.baseEnv, FAKE_AGY_RECORD: recordPath };

    // 1. Reserved passthrough flag
    const reservedRes = await runCli(
      ["run", fx.projectDir, "-p", "coding", "-H", "agy", "--", "--add-dir", "/tmp/evil"],
      { env },
    );
    expect(reservedRes.exitCode).toBe(1);
    expect(reservedRes.stderr).toContain("--add-dir");
    expect(await stat(recordPath).then(() => true).catch(() => false)).toBe(false);

    // 2. Blocking ~/.gemini/skills
    await writeSkillDir(join(fx.homeDir, ".gemini", "skills"), "leaky-skill");
    const geminiSkillRes = await runCli(["run", fx.projectDir, "-p", "coding", "-H", "agy"], {
      env,
    });
    expect(geminiSkillRes.exitCode).toBe(1);
    expect(geminiSkillRes.stderr).toContain("leaky-skill");
    expect(geminiSkillRes.stderr).toMatch(/import|remove/i);
    expect(await stat(recordPath).then(() => true).catch(() => false)).toBe(false);

    // Clean up ~/.gemini/skills, add non-empty ~/.gemini/GEMINI.md
    await rm(join(fx.homeDir, ".gemini", "skills"), { recursive: true, force: true });
    await writeFile(join(fx.homeDir, ".gemini", "GEMINI.md"), "# Global leaked rule\n", "utf8");
    const globalRuleRes = await runCli(["run", fx.projectDir, "-p", "coding", "-H", "agy"], {
      env,
    });
    expect(globalRuleRes.exitCode).toBe(1);
    expect(globalRuleRes.stderr).toContain("GEMINI.md");
    expect(await stat(recordPath).then(() => true).catch(() => false)).toBe(false);

    // Zero sessions were created for any refused launch
    const sessionsDir = join(fx.xdgDataHome, "cosplay", "sessions");
    const sessions = await readdir(sessionsDir).catch(() => []);
    expect(sessions).toEqual([]);
  });
});
