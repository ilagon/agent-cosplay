import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_ENTRY = resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-as-int-"): Promise<string> {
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

async function createClaudeShim(binDir: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const shimPath = join(binDir, "claude");
  const script = [
    `#!${process.execPath}`,
    'import { writeFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'if (args.length === 1 && args[0] === "--version") {',
    '  process.stdout.write("2.1.337 (Claude Code)\\n");',
    "  process.exit(0);",
    "}",
    "const recordPath = process.env.TEST_CLAUDE_RECORD;",
    "if (recordPath) {",
    "  writeFileSync(recordPath, JSON.stringify({ args, cwd: process.cwd() }, null, 2));",
    "}",
    "process.exit(0);",
    "",
  ].join("\n");
  await writeFile(shimPath, script, "utf8");
  await chmod(shimPath, 0o755);
  return shimPath;
}

async function createAgyShim(binDir: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const shimPath = join(binDir, "agy");
  const script = [
    `#!${process.execPath}`,
    'import { writeFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'if (args.length === 1 && args[0] === "--version") {',
    '  process.stdout.write("agy 1.5.25\\n");',
    "  process.exit(0);",
    "}",
    "const recordPath = process.env.TEST_AGY_RECORD;",
    "if (recordPath) {",
    "  writeFileSync(recordPath, JSON.stringify({ args, cwd: process.cwd() }, null, 2));",
    "}",
    "process.exit(0);",
    "",
  ].join("\n");
  await writeFile(shimPath, script, "utf8");
  await chmod(shimPath, 0o755);
  return shimPath;
}

async function setupWorkspace() {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const binDir = join(root, "bin");
  const allsightDir = join(root, "allsight");
  const skillDir = join(root, "skills", "tdd-helper");

  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  await mkdir(allsightDir, { recursive: true });
  await mkdir(skillDir, { recursive: true });

  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: tdd-helper\ndescription: TDD helper\n---\n# TDD\n",
    "utf8",
  );

  const claudeBin = await createClaudeShim(binDir);
  const agyBin = await createAgyShim(binDir);

  const env: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: homeDir,
    XDG_DATA_HOME: xdgDataHome,
    COSPLAY_CLAUDE_BIN: claudeBin,
    COSPLAY_AGY_BIN: agyBin,
  };

  expect((await runCli(["init"], { env })).exitCode).toBe(0);
  expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);
  expect((await runCli(["skill", "import", skillDir], { env })).exitCode).toBe(0);
  expect((await runCli(["skill", "enable", "local/tdd-helper", "-p", "coding"], { env })).exitCode).toBe(0);
  expect((await runCli(["project", "add", allsightDir, "--name", "allsight"], { env })).exitCode).toBe(0);

  return {
    root,
    homeDir,
    xdgDataHome,
    allsightDir,
    allsightReal: await realpath(allsightDir),
    sessionsDir: join(xdgDataHome, "cosplay", "sessions"),
    env,
  };
}

function normalizeSessionPaths(args: readonly string[]): string[] {
  return args.map((arg) =>
    arg.replace(/\/sessions\/[^/]+\/runtime\//, "/sessions/<session>/runtime/"),
  );
}

describe("cosplay as CLI", () => {
  test("--help documents `as` syntax and examples", async () => {
    const rootHelp = await runCli(["--help"]);
    expect(rootHelp.exitCode).toBe(0);
    expect(rootHelp.stdout).toContain("as");

    const asHelp = await runCli(["as", "--help"]);
    expect(asHelp.exitCode).toBe(0);
    expect(asHelp.stdout).toContain("<profile> [-w <workspace>] -- <harness> [native args...]");
    expect(asHelp.stdout).toContain("-w, --workspace");
  });

  test("`as coding -w allsight -- claude ...` produces the exact same launch spec as `run allsight -p coding -H claude -- ...`", async () => {
    const fx = await setupWorkspace();
    const runRecord = join(fx.root, "run-record.json");
    const asRecord = join(fx.root, "as-record.json");

    const runRes = await runCli(
      ["run", "allsight", "-p", "coding", "-H", "claude", "--", "--model", "sonnet"],
      { cwd: fx.root, env: { ...fx.env, TEST_CLAUDE_RECORD: runRecord } },
    );
    expect(runRes.exitCode, runRes.stderr).toBe(0);

    const asRes = await runCli(
      ["as", "coding", "-w", "allsight", "--", "claude", "--model", "sonnet"],
      { cwd: fx.root, env: { ...fx.env, TEST_CLAUDE_RECORD: asRecord } },
    );
    expect(asRes.exitCode, asRes.stderr).toBe(0);

    const runSpec = JSON.parse(await readFile(runRecord, "utf8")) as { args: string[]; cwd: string };
    const asSpec = JSON.parse(await readFile(asRecord, "utf8")) as { args: string[]; cwd: string };

    expect(asSpec.cwd).toBe(fx.allsightReal);
    expect(asSpec.cwd).toBe(runSpec.cwd);
    expect(normalizeSessionPaths(asSpec.args)).toEqual(normalizeSessionPaths(runSpec.args));
  });

  test("omitting -w defaults workspace to caller cwd", async () => {
    const fx = await setupWorkspace();
    const asRecord = join(fx.root, "as-cwd-record.json");

    const res = await runCli(["as", "coding", "--", "claude"], {
      cwd: fx.allsightDir,
      env: { ...fx.env, TEST_CLAUDE_RECORD: asRecord },
    });
    expect(res.exitCode, res.stderr).toBe(0);

    const recorded = JSON.parse(await readFile(asRecord, "utf8")) as { cwd: string };
    expect(recorded.cwd).toBe(fx.allsightReal);
  });

  test("rejects non-harness tokens after '--' so arbitrary binaries never run", async () => {
    const fx = await setupWorkspace();
    const canary = join(fx.root, "canary.txt");
    const evilBin = join(fx.root, "evil-bin");
    await writeFile(evilBin, `#!/bin/sh\ntouch ${JSON.stringify(canary)}\n`, "utf8");
    await chmod(evilBin, 0o755);

    for (const token of ["bash", "/bin/sh", evilBin, "fake-unknown"]) {
      const res = await runCli(["as", "coding", "-w", "allsight", "--", token, "-c", "id"], {
        env: fx.env,
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toMatch(/unsupported harness/i);
    }

    const missingHarness = await runCli(["as", "coding", "-w", "allsight"], { env: fx.env });
    expect(missingHarness.exitCode).toBe(1);
    expect(missingHarness.stderr).toMatch(/missing harness/i);

    expect(await stat(canary).then(() => true).catch(() => false)).toBe(false);
    expect(await readdir(fx.sessionsDir).catch(() => [])).toEqual([]);
  });

  test("AC12: rejects reserved passthrough flags identically to `run` without creating a session", async () => {
    const fx = await setupWorkspace();
    const claudeRecord = join(fx.root, "blocked-claude.json");
    const agyRecord = join(fx.root, "blocked-agy.json");

    const claudeRes = await runCli(
      ["as", "coding", "-w", "allsight", "--", "claude", "--setting-sources", "user"],
      { env: { ...fx.env, TEST_CLAUDE_RECORD: claudeRecord } },
    );
    expect(claudeRes.exitCode).toBe(1);
    expect(claudeRes.stderr).toMatch(/reserved/i);
    expect(claudeRes.stderr).toContain("--setting-sources");
    expect(await stat(claudeRecord).then(() => true).catch(() => false)).toBe(false);

    const agyRes = await runCli(
      ["as", "coding", "-w", "allsight", "--", "agy", "--add-dir", "/tmp/bypass"],
      { env: { ...fx.env, TEST_AGY_RECORD: agyRecord } },
    );
    expect(agyRes.exitCode).toBe(1);
    expect(agyRes.stderr).toMatch(/reserved/i);
    expect(agyRes.stderr).toContain("--add-dir");
    expect(await stat(agyRecord).then(() => true).catch(() => false)).toBe(false);

    expect(await readdir(fx.sessionsDir).catch(() => [])).toEqual([]);
  });
});
