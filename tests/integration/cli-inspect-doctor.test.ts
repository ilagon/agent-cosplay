import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const CLI_ENTRY = resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-cli-inspect-doctor-"): Promise<string> {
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

async function snapshotTree(rootDir: string): Promise<string[]> {
  const entries: string[] = [];
  async function walk(dir: string): Promise<void> {
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw err;
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const fullPath = join(dir, item.name);
      const info = await lstat(fullPath);
      const rel = relative(rootDir, fullPath);
      entries.push(`${rel}|${info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f"}|${info.size}|${info.mtimeMs}`);
      if (item.isDirectory()) {
        await walk(fullPath);
      }
    }
  }
  await walk(rootDir);
  return entries;
}

async function createSkillSource(root: string, name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Integration test skill ${name}\n---\n\n# ${name}\n`,
    "utf8",
  );
  return dir;
}

describe("cosplay inspect & doctor CLI", () => {
  test("cosplay inspect supports human and --json output, makes zero writes, and redacts secrets end-to-end", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg-data");
    const projectDir = join(root, "my-app");
    const skillSrcRoot = join(root, "skill-sources");

    await mkdir(homeDir, { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "AGENTS.md"), "# Native project instructions\n", "utf8");

    const localAppData = join(root, "local-app-data");
    await mkdir(localAppData, { recursive: true });
    const secretApiKey = "sk-ant-cli-e2e-secret-99887766";
    const secretToken = "ghp_cliE2eSecretToken1234567890";
    const env = {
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
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ANTHROPIC_API_KEY: secretApiKey,
      GITHUB_TOKEN: secretToken,
    };

    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "coding", "-H", "fake"], { env })).exitCode).toBe(0);
    expect(
      (await runCli(["project", "add", projectDir, "--name", "myapp", "-p", "coding"], { env })).exitCode,
    ).toBe(0);

    const skillDir = await createSkillSource(skillSrcRoot, "tdd");
    expect((await runCli(["skill", "import", skillDir], { env })).exitCode).toBe(0);
    expect((await runCli(["skill", "enable", "local/tdd", "-p", "coding"], { env })).exitCode).toBe(0);

    const snapshotBefore = await snapshotTree(root);

    // Human output
    const humanRes = await runCli(["inspect", "myapp", "--", "--flag-example", "value"], { env });
    expect(humanRes.exitCode).toBe(0);
    expect(humanRes.stderr).toBe("");
    expect(humanRes.stdout).toContain("myapp");
    expect(humanRes.stdout).toContain("coding");
    expect(humanRes.stdout).toContain("fake");
    expect(humanRes.stdout).toContain("local/tdd");
    expect(humanRes.stdout).toContain("[REDACTED]");
    expect(humanRes.stdout).not.toContain(secretApiKey);
    expect(humanRes.stdout).not.toContain(secretToken);

    // JSON output
    const jsonRes = await runCli(["inspect", "myapp", "--json", "--", "--token", secretToken], {
      env,
    });
    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(jsonRes.stdout).not.toContain(secretApiKey);
    expect(jsonRes.stdout).not.toContain(secretToken);

    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.readyToLaunch).toBe(true);
    expect(parsed.project.alias).toBe("myapp");
    expect(parsed.project.realPath).toBe(await realpath(projectDir));
    expect(parsed.profile.name).toBe("coding");
    expect(parsed.profile.source).toBe("project");
    expect(parsed.harness.id).toBe("fake");
    expect(parsed.harness.source).toBe("profile");
    expect(parsed.instructions.map((i: { kind: string }) => i.kind)).toEqual([
      "common",
      "profile",
      "project-native",
    ]);
    expect(parsed.skills).toHaveLength(1);
    expect(parsed.skills[0].id).toBe("local/tdd");
    expect(parsed.skills[0].origin).toBe("profile");
    expect(parsed.nativeArgs).toEqual(["--token", "[REDACTED]"]);

    // Verify zero writes/modifications anywhere in HOME, XDG_DATA_HOME, or projectDir
    const snapshotAfter = await snapshotTree(root);
    expect(snapshotAfter).toEqual(snapshotBefore);
  });

  test("cosplay doctor exits 0 when healthy and exits nonzero on blocking config/lockfile/registry errors, redacting secrets", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg-data");
    const skillSrcRoot = join(root, "skill-sources");

    await mkdir(homeDir, { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });

    const localAppData = join(root, "local-app-data");
    await mkdir(localAppData, { recursive: true });
    const secretPass = "super-secret-doctor-password-555";
    const env = {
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
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      DB_PASSWORD: secretPass,
      OPENAI_API_KEY: "sk-proj-doctor-cli-secret-123456",
    };

    // Uninitialized HOME -> missing cosplay.yaml -> blocking error (exit 1)
    const missingConfig = await runCli(["doctor", "--json"], { env });
    expect(missingConfig.exitCode).toBe(1);
    expect(missingConfig.stdout).not.toContain(secretPass);
    expect(missingConfig.stdout).not.toContain("sk-proj-doctor-cli-secret-123456");
    const missingParsed = JSON.parse(missingConfig.stdout);
    expect(missingParsed.ok).toBe(false);
    expect(missingParsed.diagnostics.some((d: { code: string }) => d.code === "CONFIG_MISSING")).toBe(
      true,
    );

    // Initialize + valid profile + valid skill -> healthy (exit 0)
    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);
    const skillDir = await createSkillSource(skillSrcRoot, "debugging");
    const imported = await runCli(["skill", "import", skillDir, "--json"], { env });
    expect(imported.exitCode).toBe(0);
    const importedInfo = JSON.parse(imported.stdout);
    expect((await runCli(["skill", "enable", "local/debugging", "-p", "coding"], { env })).exitCode).toBe(
      0,
    );

    const healthyHuman = await runCli(["doctor"], { env });
    expect(healthyHuman.exitCode).toBe(0);
    expect(healthyHuman.stdout).not.toContain(secretPass);
    expect(healthyHuman.stdout).not.toContain("sk-proj-doctor-cli-secret-123456");

    const healthyJson = await runCli(["doctor", "--json"], { env });
    expect(healthyJson.exitCode).toBe(0);
    const healthyParsed = JSON.parse(healthyJson.stdout);
    expect(healthyParsed.ok).toBe(true);
    expect(healthyParsed.summary.errors).toBe(0);
    expect(healthyParsed.skills.valid).toBe(true);

    // Tamper with registry skill -> blocking digest mismatch -> exit 1
    await writeFile(
      join(importedInfo.registry_path, "SKILL.md"),
      "---\nname: debugging\ndescription: tampered\n---\n# Tampered\n",
      "utf8",
    );

    const tamperedRes = await runCli(["doctor", "--json"], { env });
    expect(tamperedRes.exitCode).toBe(1);
    const tamperedParsed = JSON.parse(tamperedRes.stdout);
    expect(tamperedParsed.ok).toBe(false);
    expect(
      tamperedParsed.diagnostics.some(
        (d: { code: string; severity: string }) =>
          d.code === "REGISTRY_DIGEST_MISMATCH" && d.severity === "error",
      ),
    ).toBe(true);
  });
});

describe("cosplay inspect & doctor CLI help and error handling", () => {
  test("--help documents inspect and doctor commands", async () => {
    const rootHelp = await runCli(["--help"]);
    expect(rootHelp.exitCode).toBe(0);
    expect(rootHelp.stdout).toContain("inspect");
    expect(rootHelp.stdout).toContain("doctor");

    const inspectHelp = await runCli(["inspect", "--help"]);
    expect(inspectHelp.exitCode).toBe(0);
    expect(inspectHelp.stdout).toContain("--profile");
    expect(inspectHelp.stdout).toContain("--harness");
    expect(inspectHelp.stdout).toContain("--json");

    const doctorHelp = await runCli(["doctor", "--help"]);
    expect(doctorHelp.exitCode).toBe(0);
    expect(doctorHelp.stdout).toContain("--json");
  });

  test("cosplay inspect redacts --api-key args and handles explicit '.' path with CLI overrides", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg-data");
    const projectDir = join(root, "workspace");

    await mkdir(homeDir, { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const localAppData = join(root, "local-app-data");
    await mkdir(localAppData, { recursive: true });
    const env = {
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
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    };

    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "exp"], { env })).exitCode).toBe(0);

    const before = await snapshotTree(root);
    const res = await runCli(
      ["inspect", ".", "-p", "exp", "-H", "fake", "--json", "--", "--api-key", "arbitrary-unprefixed-key"],
      { cwd: projectDir, env },
    );
    const after = await snapshotTree(root);

    expect(after).toEqual(before);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain("arbitrary-unprefixed-key");
    const parsed = JSON.parse(res.stdout);
    expect(parsed.project.kind).toBe("path");
    expect(parsed.project.realPath).toBe(await realpath(projectDir));
    expect(parsed.profile.source).toBe("cli");
    expect(parsed.harness.source).toBe("cli");
    expect(parsed.nativeArgs).toEqual(["--api-key", "[REDACTED]"]);
  });
});
