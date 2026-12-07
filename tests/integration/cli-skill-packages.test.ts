import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadProfile } from "../../src/config/load.ts";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import { saveSkillsLockAtomic } from "../../src/skills/lockfile.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-pkg-int-"): Promise<string> {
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

async function setupMultiPackageFixture() {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const localSkillDir = join(root, "local-alpha");
  const gitRepoDir = join(root, "acme", "suite");

  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  await mkdir(localSkillDir, { recursive: true });
  await mkdir(join(gitRepoDir, "skills", "tdd"), { recursive: true });
  await mkdir(join(gitRepoDir, "skills", "grilling"), { recursive: true });

  await writeFile(
    join(localSkillDir, "SKILL.md"),
    "---\nname: local-alpha\ndescription: Local alpha skill\n---\n# Alpha\n",
    "utf8",
  );
  await writeFile(
    join(gitRepoDir, "skills", "tdd", "SKILL.md"),
    "---\nname: tdd\ndescription: TDD workflow\n---\n# TDD\n",
    "utf8",
  );
  await writeFile(
    join(gitRepoDir, "skills", "grilling", "SKILL.md"),
    "---\nname: grilling\ndescription: Grill plan\n---\n# Grilling\n",
    "utf8",
  );

  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_TERMINAL_PROMPT: "0",
  };
  expect((await runCmd(["git", "init", "-b", "main"], { cwd: gitRepoDir, env: gitEnv })).exitCode).toBe(0);
  expect((await runCmd(["git", "add", "."], { cwd: gitRepoDir, env: gitEnv })).exitCode).toBe(0);
  expect((await runCmd(["git", "commit", "-m", "init"], { cwd: gitRepoDir, env: gitEnv })).exitCode).toBe(0);

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    XDG_DATA_HOME: xdgDataHome,
  };

  expect((await runCli(["init"], { env })).exitCode).toBe(0);
  expect((await runCli(["skill", "import", localSkillDir], { env })).exitCode).toBe(0);
  expect((await runCli(["skill", "install", pathToFileURL(gitRepoDir).href], { env })).exitCode).toBe(0);

  return { root, homeDir, xdgDataHome, env };
}

describe("skill packages CLI", () => {
  test("skill list groups by package and --json includes a package field per skill", async () => {
    const fx = await setupMultiPackageFixture();

    const human = await runCli(["skill", "list"], { env: fx.env });
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("acme/suite\n");
    expect(human.stdout).toContain("  acme/suite/grilling");
    expect(human.stdout).toContain("  acme/suite/tdd");
    expect(human.stdout).toContain("local\n");
    expect(human.stdout).toContain("  local/local-alpha");

    const jsonRes = await runCli(["skill", "list", "--json"], { env: fx.env });
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      skills: Array<{ id: string; package: string }>;
    };
    expect(parsed.skills.map((s) => ({ id: s.id, package: s.package }))).toEqual([
      { id: "acme/suite/grilling", package: "acme/suite" },
      { id: "acme/suite/tdd", package: "acme/suite" },
      { id: "local/local-alpha", package: "local" },
    ]);
  });

  test("non-TTY profile create never prompts even with multiple packages installed", async () => {
    const fx = await setupMultiPackageFixture();
    const res = await runCli(["profile", "create", "coding"], { env: fx.env });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain('Created profile "coding"');
    const paths = resolveCosplayPaths(fx.env);
    expect((await loadProfile("coding", paths)).skills).toEqual([]);
  });

  test("skill enable/disable package expands to members, handles enable-package then disable-one, and fails safely on ambiguity", async () => {
    const fx = await setupMultiPackageFixture();
    expect((await runCli(["profile", "create", "coding"], { env: fx.env })).exitCode).toBe(0);

    // Enable whole package
    const enPkg = await runCli(["skill", "enable", "acme/suite", "-p", "coding", "--json"], {
      env: fx.env,
    });
    expect(enPkg.exitCode).toBe(0);
    expect(JSON.parse(enPkg.stdout)).toMatchObject({
      resolved_kind: "package",
      added: ["acme/suite/grilling", "acme/suite/tdd"],
      skills: ["acme/suite/grilling", "acme/suite/tdd"],
    });

    // Re-enable is a no-op
    const enAgain = await runCli(["skill", "enable", "acme/suite", "-p", "coding", "--json"], {
      env: fx.env,
    });
    expect(enAgain.exitCode).toBe(0);
    expect(JSON.parse(enAgain.stdout)).toMatchObject({
      status: "unchanged",
      added: [],
    });

    // Disable one leaves the rest enabled
    const disOne = await runCli(["skill", "disable", "grilling", "-p", "coding", "--json"], {
      env: fx.env,
    });
    expect(disOne.exitCode).toBe(0);
    expect(JSON.parse(disOne.stdout)).toMatchObject({
      removed: ["acme/suite/grilling"],
      skills: ["acme/suite/tdd"],
    });

    // Enable local package then disable acme/suite package
    expect((await runCli(["skill", "enable", "local", "-p", "coding"], { env: fx.env })).exitCode).toBe(0);
    const disPkg = await runCli(["skill", "disable", "acme/suite", "-p", "coding", "--json"], {
      env: fx.env,
    });
    expect(disPkg.exitCode).toBe(0);
    expect(JSON.parse(disPkg.stdout)).toMatchObject({
      resolved_kind: "package",
      removed: ["acme/suite/tdd"],
      skills: ["local/local-alpha"],
    });

    // Verify profile.yaml stores member IDs only, never package IDs
    const profileYamlPath = join(fx.homeDir, ".cosplay", "profiles", "coding", "profile.yaml");
    const yamlBefore = await readFile(profileYamlPath, "utf8");
    expect(yamlBefore).toContain("local/local-alpha");
    expect(yamlBefore).not.toContain("- local\n");
    expect(yamlBefore).not.toContain("acme/suite");

    // Inject colliding short name into lockfile and ensure ambiguous enable/disable fails with candidates & zero write
    const paths = resolveCosplayPaths(fx.env);
    const fakeDigest = `sha256:${"a".repeat(64)}`;
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        "pkg-one/shared": { source: "https://example.com/1.git", revision: "a".repeat(40), integrity: fakeDigest },
        "pkg-two/shared": { source: "https://example.com/2.git", revision: "b".repeat(40), integrity: fakeDigest },
      },
    });

    const ambigEn = await runCli(["skill", "enable", "shared", "-p", "coding"], { env: fx.env });
    expect(ambigEn.exitCode).toBe(1);
    expect(ambigEn.stderr).toContain("pkg-one/shared");
    expect(ambigEn.stderr).toContain("pkg-two/shared");

    const ambigDis = await runCli(["skill", "disable", "shared", "-p", "coding"], { env: fx.env });
    expect(ambigDis.exitCode).toBe(1);
    expect(ambigDis.stderr).toContain("pkg-one/shared");
    expect(ambigDis.stderr).toContain("pkg-two/shared");

    expect(await readFile(profileYamlPath, "utf8")).toBe(yamlBefore);
  });
});
