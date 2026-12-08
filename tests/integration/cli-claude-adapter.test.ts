import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathsEqual } from "../../src/config/platform.ts";
import { formatPlatformDisplayName } from "../../src/harnesses/adapter.ts";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createExecutableShim,
  makeTempDirWithCleanup,
  runCliSubprocess,
  runSubprocess,
} from "../helpers/process.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-claude-int-"): Promise<string> {
  return makeTempDirWithCleanup(tempDirs, prefix);
}

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function runCmd(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return runSubprocess(cmd[0]!, cmd.slice(1), options);
}

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return runCliSubprocess(args, options);
}

async function createFakeClaudeShim(
  binDir: string,
  options: { versionOutput?: string } = {},
): Promise<string> {
  const versionOutput = options.versionOutput ?? "2.1.337 (Claude Code)";
  const shim = await createExecutableShim({
    dir: binDir,
    name: "claude",
    scriptContent: [
      'import { writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      'if (args.length === 1 && args[0] === "--version") {',
      `  process.stdout.write(${JSON.stringify(`${versionOutput}\n`)});`,
      "  process.exit(0);",
      "}",
      "const recordPath = process.env.TEST_CLAUDE_RECORD;",
      "if (recordPath) {",
      "  writeFileSync(",
      "    recordPath,",
      "    JSON.stringify({",
      "      args,",
      "      cwd: process.cwd(),",
      "      home: process.env.USERPROFILE ?? process.env.HOME ?? null,",
      "      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,",
      "      claudeCodePluginDirs: process.env.CLAUDE_CODE_PLUGIN_DIRS ?? null,",
      "      orcaHookPluginDir: process.env.ORCA_CLAUDE_HOOK_PLUGIN_DIR ?? null,",
      "    }, null, 2),",
      '    "utf8",',
      "  );",
      "}",
      "process.exit(0);",
      "",
    ].join("\n"),
  });
  return shim.executablePath;
}

async function createSkillSource(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Integration test skill ${name}\n---\nInstructions for ${name}.\n`,
    "utf8",
  );
  return dir;
}

async function setupWorkspace() {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const binDir = join(root, "bin");
  const projectDir = join(root, "demo-project");
  const skillSrcDir = join(root, "src-skills", "alpha-skill");

  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "README.md"), "# Demo\n", "utf8");
  await writeFile(join(projectDir, "CLAUDE.md"), "# Project Native\n", "utf8");

  const gitEnv = buildIsolatedEnv({
    HOME: homeDir,
    USERPROFILE: homeDir,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
  expect((await runCmd(["git", "init", "-q"], { cwd: projectDir, env: gitEnv })).exitCode).toBe(0);
  expect((await runCmd(["git", "add", "."], { cwd: projectDir, env: gitEnv })).exitCode).toBe(0);
  expect(
    (await runCmd(["git", "commit", "-q", "-m", "init"], { cwd: projectDir, env: gitEnv }))
      .exitCode,
  ).toBe(0);

  const shimPath = await createFakeClaudeShim(binDir);
  const env = buildIsolatedEnv(
    {
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_DATA_HOME: xdgDataHome,
    },
    { prependPath: [binDir] },
  );

  expect((await runCli(["init"], { env })).exitCode).toBe(0);
  expect(
    (await runCli(["profile", "create", "coding", "--description", "Coding"], { env })).exitCode,
  ).toBe(0);
  await writeFile(
    join(homeDir, ".cosplay", "profiles", "coding", "AGENTS.md"),
    "# Coding Profile\nCLAUDE_PROFILE_MARKER_555\n",
    "utf8",
  );

  await createSkillSource(skillSrcDir, "alpha-skill");
  expect((await runCli(["skill", "import", skillSrcDir], { env })).exitCode).toBe(0);
  expect((await runCli(["skill", "enable", "alpha-skill", "-p", "coding"], { env })).exitCode).toBe(
    0,
  );

  const projectRealPath = await realpath(projectDir);
  return { root, homeDir, xdgDataHome, binDir, shimPath, projectDir, projectRealPath, env };
}

describe("cosplay harness list CLI", () => {
  test("reports installed claude harness in human and --json formats and excludes fake", async () => {
    const root = await makeTempDir();
    const binDir = join(root, "bin");
    const shimPath = await createFakeClaudeShim(binDir, {
      versionOutput: "2.1.337 (Claude Code)",
    });

    const env = buildIsolatedEnv({
      HOME: root,
      USERPROFILE: root,
      PATH: binDir,
    });

    const helpResult = await runCli(["harness", "--help"], { env });
    expect(helpResult.exitCode).toBe(0);
    expect(helpResult.stdout).toContain("list");

    const jsonResult = await runCli(["harness", "list", "--json"], { env });
    expect(jsonResult.exitCode).toBe(0);
    const parsed = JSON.parse(jsonResult.stdout) as Array<{
      id: string;
      displayName: string;
      adapterVersion: string;
      installed: boolean;
      version: string | null;
      executable: string | null;
      strictIsolation: boolean;
      platformVerification: { platform: string; status: string; warning?: string } | null;
      warning: string | null;
      notes: string | null;
    }>;

    expect(parsed.map((h) => h.id)).toContain("claude");
    expect(parsed.map((h) => h.id)).not.toContain("fake");

    const claude = parsed.find((h) => h.id === "claude");
    expect(claude).toBeDefined();
    expect(claude?.displayName).toBe("Claude Code");
    expect(claude?.adapterVersion).toBe("0.1.0");
    expect(claude?.installed).toBe(true);
    expect(claude?.version).toBe("2.1.337");
    expect(pathsEqual(claude!.executable!, shimPath)).toBe(true);
    expect(claude?.strictIsolation).toBe(true);
    expect(claude?.notes).toEqual(expect.any(String));

    const expectedVerified = process.platform === "darwin" || process.platform === "win32";
    expect(claude?.platformVerification?.status).toBe(expectedVerified ? "verified" : "unverified");
    if (expectedVerified) {
      expect(claude?.warning).toBeNull();
    } else {
      expect(claude?.warning).toContain(`unverified on ${formatPlatformDisplayName()}`);
    }

    const textResult = await runCli(["harness", "list"], { env });
    expect(textResult.exitCode).toBe(0);
    expect(textResult.stdout).toContain("claude");
    expect(textResult.stdout).toContain("Claude Code");
    expect(textResult.stdout).toContain("installed");
    expect(textResult.stdout).toContain("2.1.337");
    expect(textResult.stdout).not.toContain("fake");
    if (!expectedVerified) {
      expect(textResult.stdout).toContain(`unverified on ${formatPlatformDisplayName()}`);
    } else {
      expect(textResult.stdout).not.toContain("unverified on");
    }
  });

  test("reports claude as missing when not found on PATH", async () => {
    const root = await makeTempDir();
    const emptyBin = join(root, "empty-bin");
    await mkdir(emptyBin, { recursive: true });

    const env = buildIsolatedEnv({
      HOME: root,
      USERPROFILE: root,
      PATH: emptyBin,
    });

    const jsonResult = await runCli(["harness", "list", "--json"], { env });
    expect(jsonResult.exitCode).toBe(0);
    const parsed = JSON.parse(jsonResult.stdout) as Array<{
      id: string;
      installed: boolean;
      version: string | null;
      executable: string | null;
      strictIsolation: boolean;
    }>;

    const claude = parsed.find((h) => h.id === "claude");
    expect(claude).toBeDefined();
    expect(claude?.installed).toBe(false);
    expect(claude?.version).toBeNull();
    expect(claude?.executable).toBeNull();
    expect(claude?.strictIsolation).toBe(false);

    const textResult = await runCli(["harness", "list"], { env });
    expect(textResult.exitCode).toBe(0);
    expect(textResult.stdout).toContain("claude");
    expect(textResult.stdout).toContain("missing");
  });
});

describe("cosplay run -H claude CLI integration", () => {
  test("launches claude shim with verified isolation flags, compiled plugin skills, carried statusLine, Orca hook plugin, clean git tree, and redacted manifest", async () => {
    const ws = await setupWorkspace();
    const recordPath = join(ws.root, "claude-record.json");
    const orcaAgentView = join(ws.root, "orca-agent-view");
    const orcaHookPlugin = join(ws.root, "orca-status-hooks");
    await mkdir(join(orcaAgentView, ".claude-plugin"), { recursive: true });
    await mkdir(join(orcaHookPlugin, ".claude-plugin"), { recursive: true });

    // Create ambient user ~/.claude/skills + ~/.claude/settings.json
    const userClaudeDir = join(ws.homeDir, ".claude");
    await createSkillSource(join(userClaudeDir, "skills", "ambient-user-skill"), "ambient-user-skill");
    const userSettingsPath = join(userClaudeDir, "settings.json");
    const userSecret = "sk-ant-do-not-leak-in-cli-9999";
    const userSettingsRaw = JSON.stringify(
      {
        statusLine: { type: "command", command: "~/.orca/agent-hooks/claude-statusline.sh" },
        apiKeyHelper: `echo ${userSecret}`,
      },
      null,
      2,
    );
    await writeFile(userSettingsPath, userSettingsRaw, "utf8");

    const result = await runCli(
      ["run", ws.projectDir, "-p", "coding", "-H", "claude", "--", "--model", "haiku", "-p", "hi"],
      {
        env: {
          ...ws.env,
          TEST_CLAUDE_RECORD: recordPath,
          CLAUDE_CODE_PLUGIN_DIRS: orcaAgentView,
          ORCA_CLAUDE_HOOK_PLUGIN_DIR: orcaHookPlugin,
          ANTHROPIC_API_KEY: userSecret,
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");

    const record = JSON.parse(await readFile(recordPath, "utf8")) as {
      args: string[];
      cwd: string;
      home: string;
      claudeConfigDir: string | null;
      claudeCodePluginDirs: string | null;
      orcaHookPluginDir: string | null;
    };

    expect(record.cwd).toBe(ws.projectRealPath);
    expect(record.home).toBe(ws.homeDir);
    expect(record.claudeConfigDir).toBeNull();
    expect(record.claudeCodePluginDirs).toBe(orcaAgentView);

    const settingSourcesIdx = record.args.indexOf("--setting-sources");
    expect(settingSourcesIdx).toBeGreaterThanOrEqual(0);
    expect(record.args[settingSourcesIdx + 1]).toBe("project,local");

    const pluginDirIdx = record.args.indexOf("--plugin-dir");
    expect(pluginDirIdx).toBeGreaterThanOrEqual(0);
    const compiledPluginDir = record.args[pluginDirIdx + 1]!;
    expect(
      await readFile(join(compiledPluginDir, "skills", "alpha-skill", "SKILL.md"), "utf8"),
    ).toContain("alpha-skill");
    const pluginSkills = await readdir(join(compiledPluginDir, "skills"));
    expect(pluginSkills).toEqual(["alpha-skill"]);

    const promptFileIdx = record.args.indexOf("--append-system-prompt-file");
    expect(promptFileIdx).toBeGreaterThanOrEqual(0);
    const promptContent = await readFile(record.args[promptFileIdx + 1]!, "utf8");
    expect(promptContent).toContain("CLAUDE_PROFILE_MARKER_555");

    const settingsIdx = record.args.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    const sessionSettingsRaw = await readFile(record.args[settingsIdx + 1]!, "utf8");
    expect(sessionSettingsRaw).not.toContain(userSecret);
    expect(JSON.parse(sessionSettingsRaw)).toEqual({
      autoMemoryEnabled: false,
      statusLine: { type: "command", command: "~/.orca/agent-hooks/claude-statusline.sh" },
    });

    // Second --plugin-dir is the verified Orca hook plugin
    const secondPluginDirIdx = record.args.indexOf("--plugin-dir", pluginDirIdx + 1);
    expect(secondPluginDirIdx).toBeGreaterThan(pluginDirIdx);
    expect(record.args[secondPluginDirIdx + 1]).toBe(orcaHookPlugin);

    // Trailing passthrough args untouched
    expect(record.args.slice(-4)).toEqual(["--model", "haiku", "-p", "hi"]);

    // User settings.json never mutated
    expect(await readFile(userSettingsPath, "utf8")).toBe(userSettingsRaw);

    // Project git working tree clean (AC11)
    const gitStatus = await runCmd(["git", "status", "--porcelain"], {
      cwd: ws.projectDir,
      env: ws.env,
    });
    expect(gitStatus.exitCode).toBe(0);
    expect(gitStatus.stdout).toBe("");

    // Session manifest records claude version and never leaks secrets
    const sessionsDir = join(ws.xdgDataHome, "cosplay", "sessions");
    const sessionIds = await readdir(sessionsDir);
    expect(sessionIds).toHaveLength(1);
    const manifestRaw = await readFile(join(sessionsDir, sessionIds[0]!, "manifest.json"), "utf8");
    expect(manifestRaw).not.toContain(userSecret);
    const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
    expect(manifest.harness_id).toBe("claude");
    expect(manifest.harness_version).toBe("2.1.337");
    expect(manifest.status).toBe("completed");
    expect(manifest.exit_code).toBe(0);
  }, 20_000);

  test("refuses launch fail-closed on reserved flags and env-injected plugins containing skills/ without invoking claude or creating sessions", async () => {
    const ws = await setupWorkspace();
    const recordPath = join(ws.root, "should-not-exist.json");

    // 1. Reserved passthrough flags
    for (const badArgs of [
      ["--setting-sources", "user"],
      ["--resume=abc"],
      ["-c"],
      ["--cwd=/tmp"],
    ]) {
      const res = await runCli(
        ["run", ws.projectDir, "-p", "coding", "-H", "claude", "--", ...badArgs],
        {
          env: {
            ...ws.env,
            TEST_CLAUDE_RECORD: recordPath,
          },
        },
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toMatch(/reserved/i);
    }

    // 2. Orca plugin dir containing skills/
    const leakyOrcaDir = join(ws.root, "leaky-orca");
    await createSkillSource(join(leakyOrcaDir, "skills", "leaky-skill"), "leaky-skill");
    const resOrca = await runCli(["run", ws.projectDir, "-p", "coding", "-H", "claude"], {
      env: {
        ...ws.env,
        TEST_CLAUDE_RECORD: recordPath,
        ORCA_CLAUDE_HOOK_PLUGIN_DIR: leakyOrcaDir,
      },
    });
    expect(resOrca.exitCode).toBe(1);
    expect(resOrca.stderr).toContain("ORCA_CLAUDE_HOOK_PLUGIN_DIR");
    expect(resOrca.stderr).toMatch(/skills\//i);

    // 3. CLAUDE_CODE_PLUGIN_DIRS containing skills/
    const leakyEnvDir = join(ws.root, "leaky-env-plugin");
    await createSkillSource(join(leakyEnvDir, "skills", "leaky-skill-2"), "leaky-skill-2");
    const resEnv = await runCli(["run", ws.projectDir, "-p", "coding", "-H", "claude"], {
      env: {
        ...ws.env,
        TEST_CLAUDE_RECORD: recordPath,
        CLAUDE_CODE_PLUGIN_DIRS: leakyEnvDir,
      },
    });
    expect(resEnv.exitCode).toBe(1);
    expect(resEnv.stderr).toContain("CLAUDE_CODE_PLUGIN_DIRS");

    // Claude shim was never executed and no session directory was written
    expect(await readFile(recordPath, "utf8").catch(() => null)).toBeNull();
    const sessions = await readdir(join(ws.xdgDataHome, "cosplay", "sessions")).catch(() => []);
    expect(sessions).toEqual([]);
  }, 20_000);
});
