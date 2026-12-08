import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_ENTRY = resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-proj-int-"): Promise<string> {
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

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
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

interface FixtureEnv {
  root: string;
  homeDir: string;
  xdgDataHome: string;
  configDir: string;
  baseEnv: Record<string, string>;
}

async function createBaseEnv(): Promise<FixtureEnv> {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const configDir = join(homeDir, ".cosplay");
  await mkdir(join(configDir, "profiles"), { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });

  const localAppData = join(root, "local-app-data");
  await mkdir(localAppData, { recursive: true });

  return {
    root,
    homeDir,
    xdgDataHome,
    configDir,
    baseEnv: {
      ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
      ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
      ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
      ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
      ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: homeDir,
      USERPROFILE: homeDir,
      LOCALAPPDATA: localAppData,
      XDG_DATA_HOME: xdgDataHome,
    },
  };
}

async function createProfile(
  configDir: string,
  name: string,
  options: { defaultHarness?: string; marker?: string } = {},
): Promise<void> {
  const profileDir = join(configDir, "profiles", name);
  await mkdir(profileDir, { recursive: true });
  const yamlLines = ["schema_version: 1", `name: ${name}`, "instructions: AGENTS.md"];
  if (options.defaultHarness !== undefined) {
    yamlLines.push(`default_harness: ${options.defaultHarness}`);
  }
  await writeFile(join(profileDir, "profile.yaml"), `${yamlLines.join("\n")}\n`);
  await writeFile(
    join(profileDir, "AGENTS.md"),
    `# ${name}\n${options.marker ?? `MARKER_${name}`}\n`,
  );
}

describe("cosplay project add / list", () => {
  test("project list works when no projects are registered (text and --json)", async () => {
    const env = await createBaseEnv();

    const textRes = await runCli(["project", "list"], { env: env.baseEnv });
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stdout).toMatch(/no projects/i);

    const jsonRes = await runCli(["project", "list", "--json"], { env: env.baseEnv });
    expect(jsonRes.exitCode).toBe(0);
    expect(JSON.parse(jsonRes.stdout)).toEqual([]);
  });

  test("project add registers projects with derived or --name alias, lists in text and --json, and never deletes directories", async () => {
    const env = await createBaseEnv();
    const alphaDir = join(env.root, "alpha-app");
    const betaDir = join(env.root, "beta project");
    await mkdir(alphaDir, { recursive: true });
    await mkdir(betaDir, { recursive: true });
    await writeFile(join(alphaDir, "sentinel.txt"), "keep me\n");
    await writeFile(join(betaDir, "sentinel.txt"), "keep me too\n");

    const alphaReal = await realpath(alphaDir);
    const betaReal = await realpath(betaDir);

    const add1 = await runCli(["project", "add", alphaDir], { env: env.baseEnv });
    expect(add1.exitCode).toBe(0);
    expect(add1.stdout).toContain("alpha-app");

    const add2 = await runCli(
      ["project", "add", betaDir, "--name", "beta", "-p", "coding", "-H", "fake"],
      {
        env: env.baseEnv,
      },
    );
    expect(add2.exitCode).toBe(0);
    expect(add2.stdout).toContain("beta");

    const listText = await runCli(["project", "list"], { env: env.baseEnv });
    expect(listText.exitCode).toBe(0);
    expect(listText.stdout).toContain("alpha-app");
    expect(listText.stdout).toContain(alphaReal);
    expect(listText.stdout).toContain("beta");
    expect(listText.stdout).toContain(betaReal);
    expect(listText.stdout).toContain("profile=coding");
    expect(listText.stdout).toContain("harness=fake");

    const listJson = await runCli(["project", "list", "--json"], { env: env.baseEnv });
    expect(listJson.exitCode).toBe(0);
    expect(JSON.parse(listJson.stdout)).toEqual([
      {
        alias: "alpha-app",
        path: alphaReal,
        resolved_path: alphaReal,
      },
      {
        alias: "beta",
        path: betaReal,
        resolved_path: betaReal,
        default_profile: "coding",
        default_harness: "fake",
      },
    ]);

    // Verify neither project directory nor its contents were modified/deleted.
    expect((await stat(alphaDir)).isDirectory()).toBe(true);
    expect(await readFile(join(alphaDir, "sentinel.txt"), "utf8")).toBe("keep me\n");
    expect((await stat(betaDir)).isDirectory()).toBe(true);
    expect(await readFile(join(betaDir, "sentinel.txt"), "utf8")).toBe("keep me too\n");
  });

  test("project add rejects missing path, non-directory file, and duplicate alias without mutating projects.yaml", async () => {
    const env = await createBaseEnv();
    const projDir = join(env.root, "repo");
    const filePath = join(env.root, "not-a-dir.txt");
    await mkdir(projDir, { recursive: true });
    await writeFile(filePath, "hello\n");

    const missingRes = await runCli(["project", "add", join(env.root, "nope")], {
      env: env.baseEnv,
    });
    expect(missingRes.exitCode).toBe(1);
    expect(missingRes.stderr).toMatch(/exist/i);

    const fileRes = await runCli(["project", "add", filePath], { env: env.baseEnv });
    expect(fileRes.exitCode).toBe(1);
    expect(fileRes.stderr).toMatch(/directory/i);

    const projectsFile = join(env.configDir, "projects.yaml");
    await expect(stat(projectsFile)).rejects.toThrow();

    const firstAdd = await runCli(["project", "add", projDir, "--name", "repo"], {
      env: env.baseEnv,
    });
    expect(firstAdd.exitCode).toBe(0);
    const beforeYaml = await readFile(projectsFile, "utf8");

    const dupRes = await runCli(["project", "add", projDir, "--name", "repo"], {
      env: env.baseEnv,
    });
    expect(dupRes.exitCode).toBe(1);
    expect(dupRes.stderr).toMatch(/already registered/i);
    expect(await readFile(projectsFile, "utf8")).toBe(beforeYaml);
  });
});

describe("cosplay run <alias> and resolution precedence", () => {
  test("AC05: run <alias> launches with cwd equal to the alias's real path (including ~/ and symlinks)", async () => {
    const env = await createBaseEnv();
    await createProfile(env.configDir, "coding", { marker: "CODING_MARKER" });
    await writeFile(
      join(env.configDir, "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\ndefault_harness: fake\n",
    );

    const actualProjectDir = join(env.root, "actual-allsight");
    const linkDir = join(env.homeDir, "dev", "allsight-link");
    await mkdir(actualProjectDir, { recursive: true });
    await mkdir(join(env.homeDir, "dev"), { recursive: true });
    await symlink(actualProjectDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    const expectedRealPath = await realpath(actualProjectDir);

    await writeFile(
      join(env.configDir, "projects.yaml"),
      [
        "schema_version: 1",
        "projects:",
        "  allsight:",
        "    path: ~/dev/allsight-link",
      ].join("\n"),
    );

    const recordPath = join(env.homeDir, "alias-run.json");
    const result = await runCli(["run", "allsight"], {
      cwd: env.root,
      env: {
        ...env.baseEnv,
        COSPLAY_FAKE_HARNESS_RECORD: recordPath,
      },
    });

    expect(result.exitCode).toBe(0);
    const record = JSON.parse(await readFile(recordPath, "utf8")) as {
      cwd: string;
      instructionsFile: string;
    };
    expect(record.cwd).toBe(expectedRealPath);
    expect(await readFile(record.instructionsFile, "utf8")).toContain("CODING_MARKER");
  });

  test("enforces profile precedence (CLI > project > global) and harness precedence (CLI > project > profile > global)", async () => {
    const env = await createBaseEnv();
    await createProfile(env.configDir, "global-prof", { marker: "GLOBAL_PROF" });
    await createProfile(env.configDir, "proj-prof", {
      defaultHarness: "fake",
      marker: "PROJ_PROF",
    });
    await createProfile(env.configDir, "cli-prof", {
      defaultHarness: "unknown-cli-prof-harness",
      marker: "CLI_PROF",
    });
    await createProfile(env.configDir, "broken-harness-prof", {
      defaultHarness: "unknown-profile-harness",
      marker: "BROKEN_H_PROF",
    });

    const projectDir = join(env.root, "workspace");
    await mkdir(projectDir, { recursive: true });
    const projectRealPath = await realpath(projectDir);

    // 1. CLI profile > project default > global default; CLI harness > project default > profile default > global default
    await writeFile(
      join(env.configDir, "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: global-prof\ndefault_harness: unknown-global-harness\n",
    );
    await writeFile(
      join(env.configDir, "projects.yaml"),
      [
        "schema_version: 1",
        "projects:",
        "  app-with-all:",
        `    path: ${projectRealPath}`,
        "    default_profile: broken-harness-prof",
        "    default_harness: unknown-project-harness",
        "  app-proj-harness:",
        `    path: ${projectRealPath}`,
        "    default_profile: broken-harness-prof",
        "    default_harness: fake",
        "  app-prof-harness:",
        `    path: ${projectRealPath}`,
        "    default_profile: proj-prof",
        "  app-global-only:",
        `    path: ${projectRealPath}`,
      ].join("\n"),
    );

    // CLI wins over project and global for both profile and harness
    const recCli = join(env.homeDir, "rec-cli.json");
    const resCli = await runCli(["run", "app-with-all", "-p", "cli-prof", "-H", "fake"], {
      env: { ...env.baseEnv, COSPLAY_FAKE_HARNESS_RECORD: recCli },
    });
    expect(resCli.exitCode).toBe(0);
    const cliData = JSON.parse(await readFile(recCli, "utf8")) as { instructionsFile: string };
    expect(await readFile(cliData.instructionsFile, "utf8")).toContain("CLI_PROF");

    // Project default wins over profile default and global default for both profile and harness
    const recProj = join(env.homeDir, "rec-proj.json");
    const resProj = await runCli(["run", "app-proj-harness"], {
      env: { ...env.baseEnv, COSPLAY_FAKE_HARNESS_RECORD: recProj },
    });
    expect(resProj.exitCode).toBe(0);
    const projData = JSON.parse(await readFile(recProj, "utf8")) as { instructionsFile: string };
    expect(await readFile(projData.instructionsFile, "utf8")).toContain("BROKEN_H_PROF");

    // Profile default harness wins over global default harness when CLI and project default harness are omitted
    const recProf = join(env.homeDir, "rec-prof.json");
    const resProf = await runCli(["run", "app-prof-harness"], {
      env: { ...env.baseEnv, COSPLAY_FAKE_HARNESS_RECORD: recProf },
    });
    expect(resProf.exitCode).toBe(0);
    const profData = JSON.parse(await readFile(recProf, "utf8")) as { instructionsFile: string };
    expect(await readFile(profData.instructionsFile, "utf8")).toContain("PROJ_PROF");

    // Global defaults win when neither CLI, project, nor profile specify overrides
    await writeFile(
      join(env.configDir, "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: global-prof\ndefault_harness: fake\n",
    );
    const recGlobal = join(env.homeDir, "rec-global.json");
    const resGlobal = await runCli(["run", "app-global-only"], {
      env: { ...env.baseEnv, COSPLAY_FAKE_HARNESS_RECORD: recGlobal },
    });
    expect(resGlobal.exitCode).toBe(0);
    const globalData = JSON.parse(await readFile(recGlobal, "utf8")) as {
      instructionsFile: string;
    };
    expect(await readFile(globalData.instructionsFile, "utf8")).toContain("GLOBAL_PROF");
  });

  test("AC04: unknown aliases, ambiguous targets, unresolvable profile/harness, and invalid projects.yaml fail cleanly with no launch and no config mutation", async () => {
    const env = await createBaseEnv();
    await createProfile(env.configDir, "no-harness-prof", {});

    const otherDir = join(env.root, "other-allsight");
    const localAllsight = join(env.root, "allsight");
    const localOnly = join(env.root, "local-only");
    await mkdir(otherDir, { recursive: true });
    await mkdir(localAllsight, { recursive: true });
    await mkdir(localOnly, { recursive: true });

    const cosplayFile = join(env.configDir, "cosplay.yaml");
    const projectsFile = join(env.configDir, "projects.yaml");
    const initialCosplay = "schema_version: 1\n";
    const initialProjects = [
      "schema_version: 1",
      "projects:",
      "  allsight:",
      `    path: ${await realpath(otherDir)}`,
      "",
    ].join("\n");

    await writeFile(cosplayFile, initialCosplay);
    await writeFile(projectsFile, initialProjects);

    // 1. Unknown alias
    const unknownRes = await runCli(["run", "does-not-exist", "-p", "no-harness-prof", "-H", "fake"], {
      cwd: env.root,
      env: env.baseEnv,
    });
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toMatch(/unknown project alias/i);

    // 2. Ambiguous target (registered alias + different local directory)
    const ambigAliasRes = await runCli(["run", "allsight", "-p", "no-harness-prof", "-H", "fake"], {
      cwd: env.root,
      env: env.baseEnv,
    });
    expect(ambigAliasRes.exitCode).toBe(1);
    expect(ambigAliasRes.stderr).toMatch(/ambiguous/i);

    // 3. Ambiguous target (unregistered bare name matching local directory)
    const ambigLocalRes = await runCli(["run", "local-only", "-p", "no-harness-prof", "-H", "fake"], {
      cwd: env.root,
      env: env.baseEnv,
    });
    expect(ambigLocalRes.exitCode).toBe(1);
    expect(ambigLocalRes.stderr).toMatch(/ambiguous/i);

    // 4. Unresolvable profile
    const noProfileRes = await runCli(["run", "./local-only", "-H", "fake"], {
      cwd: env.root,
      env: env.baseEnv,
    });
    expect(noProfileRes.exitCode).toBe(1);
    expect(noProfileRes.stderr).toMatch(/profile/i);

    // 5. Unresolvable harness
    const noHarnessRes = await runCli(["run", "./local-only", "-p", "no-harness-prof"], {
      cwd: env.root,
      env: env.baseEnv,
    });
    expect(noHarnessRes.exitCode).toBe(1);
    expect(noHarnessRes.stderr).toMatch(/harness/i);

    // No sessions launched and no config mutated
    const sessionsDir = join(env.xdgDataHome, "cosplay", "sessions");
    expect(await readdir(sessionsDir).catch(() => [])).toEqual([]);
    expect(await readFile(cosplayFile, "utf8")).toBe(initialCosplay);
    expect(await readFile(projectsFile, "utf8")).toBe(initialProjects);

    // 6. Invalid projects.yaml fails cleanly with file path and no launch
    const brokenYaml = "schema_version: 99\nprojects: {}\n";
    await writeFile(projectsFile, brokenYaml);
    const badYamlRes = await runCli(["run", "./local-only", "-p", "no-harness-prof", "-H", "fake"], {
      cwd: env.root,
      env: env.baseEnv,
    });
    expect(badYamlRes.exitCode).toBe(1);
    expect(badYamlRes.stderr).toContain(projectsFile);
    expect(await readdir(sessionsDir).catch(() => [])).toEqual([]);
    expect(await readFile(projectsFile, "utf8")).toBe(brokenYaml);
  });
});
