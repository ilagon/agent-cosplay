import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { LoadedProfile } from "../../src/config/load.ts";
import { pathsEqual } from "../../src/config/platform.ts";
import type { DryRunValidationContext, LaunchContext } from "../../src/harnesses/adapter.ts";
import { ClaudeCodeAdapter } from "../../src/harnesses/claude.ts";
import {
  getHarnessAdapter,
  getSupportedHarnessIds,
  listHarnessAdapters,
} from "../../src/harnesses/registry.ts";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createDirectoryLink,
  createExecutableShim,
  makeTempDirWithCleanup,
} from "../helpers/process.ts";

const IS_WINDOWS = process.platform === "win32";
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-claude-unit-"): Promise<string> {
  return makeTempDirWithCleanup(tempDirs, prefix);
}

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function writeFakeClaudeShim(
  dir: string,
  options: { name?: string; versionOutput?: string; exitCode?: number } = {},
): Promise<string> {
  const versionOutput = options.versionOutput ?? "2.1.337 (Claude Code)";
  const exitCode = options.exitCode ?? 0;
  const scriptContent = [
    "const args = process.argv.slice(2);",
    'if (args[0] === "--version") {',
    `  process.stdout.write(${JSON.stringify(`${versionOutput}\n`)});`,
    `  process.exit(${exitCode});`,
    "}",
    "process.exit(0);",
    "",
  ].join("\n");
  const shim = await createExecutableShim({
    dir,
    name: options.name ?? "claude",
    scriptContent,
  });
  return shim.executablePath;
}

describe("harness registry", () => {
  test("lists supported adapters excluding fake by default and registers claude", () => {
    const defaultAdapters = listHarnessAdapters();
    const defaultIds = getSupportedHarnessIds();

    expect(defaultIds).toContain("claude");
    expect(defaultIds).not.toContain("fake");
    expect(defaultAdapters.map((a) => a.id)).toEqual(defaultIds);

    const allIds = getSupportedHarnessIds({ includeFake: true });
    expect(allIds).toContain("claude");
    expect(allIds).toContain("fake");
    expect(listHarnessAdapters({ includeFake: true }).map((a) => a.id)).toEqual(allIds);

    const claude = getHarnessAdapter("claude");
    expect(claude.id).toBe("claude");
    expect(claude.displayName).toBe("Claude Code");
  });
});

describe("ClaudeCodeAdapter detection and capabilities", () => {
  test("detects claude via COSPLAY_CLAUDE_BIN and parses version output", async () => {
    const dir = await makeTempDir();
    const binPath = await writeFakeClaudeShim(dir, {
      name: "custom-claude",
      versionOutput: "2.1.337 (Claude Code)",
    });

    const adapter = new ClaudeCodeAdapter();
    const env = buildIsolatedEnv({
      HOME: dir,
      USERPROFILE: dir,
      PATH: "",
      COSPLAY_CLAUDE_BIN: binPath,
    });
    const installation = await adapter.detect(env);

    expect(installation).toEqual({
      id: "claude",
      executable: binPath,
      version: "2.1.337",
    });

    const caps = await adapter.capabilities(installation!, env);
    expect(caps.strictIsolation).toBe(true);
    expect(caps.notes).toBeDefined();

    if (IS_WINDOWS) {
      // Extensionless Windows backslash override resolves .cmd via PATHEXT
      const withoutExt = binPath.replace(/\.cmd$/i, "");
      const resolvedNoExt = await adapter.detect(
        buildIsolatedEnv({
          HOME: dir,
          USERPROFILE: dir,
          PATH: "",
          COSPLAY_CLAUDE_BIN: withoutExt,
        }),
      );
      expect(resolvedNoExt).not.toBeNull();
      expect(resolvedNoExt?.id).toBe("claude");
      expect(resolvedNoExt?.version).toBe("2.1.337");
      expect(pathsEqual(resolvedNoExt!.executable, binPath)).toBe(true);
    }
  });

  test("detects claude on PATH when COSPLAY_CLAUDE_BIN is not set", async () => {
    const dir = await makeTempDir();
    const binDir = join(dir, "bin");
    await mkdir(binDir, { recursive: true });
    const binPath = await writeFakeClaudeShim(binDir, {
      versionOutput: "2.1.332 (Claude Code)",
    });

    const adapter = new ClaudeCodeAdapter();
    const installation = await adapter.detect(
      buildIsolatedEnv({
        HOME: dir,
        USERPROFILE: dir,
        PATH: binDir,
      }),
    );

    expect(installation).not.toBeNull();
    expect(installation?.id).toBe("claude");
    expect(installation?.version).toBe("2.1.332");
    expect(pathsEqual(installation!.executable, binPath)).toBe(true);
  });

  test("returns null when binary is missing, non-executable, or --version fails", async () => {
    const dir = await makeTempDir();
    const adapter = new ClaudeCodeAdapter();

    expect(
      await adapter.detect(buildIsolatedEnv({ HOME: dir, USERPROFILE: dir, PATH: dir })),
    ).toBeNull();
    expect(
      await adapter.detect(
        buildIsolatedEnv({
          HOME: dir,
          USERPROFILE: dir,
          PATH: "",
          COSPLAY_CLAUDE_BIN: join(dir, "does-not-exist"),
        }),
      ),
    ).toBeNull();

    const nonExec = join(dir, "claude-noexec");
    await writeFile(nonExec, "#!/bin/sh\necho 2.1.0\n", "utf8");
    if (!IS_WINDOWS) {
      await chmod(nonExec, 0o644);
    }
    expect(
      await adapter.detect(
        buildIsolatedEnv({
          HOME: dir,
          USERPROFILE: dir,
          PATH: "",
          COSPLAY_CLAUDE_BIN: nonExec,
        }),
      ),
    ).toBeNull();

    const failing = await writeFakeClaudeShim(dir, {
      name: "claude-fail",
      exitCode: 1,
    });
    expect(
      await adapter.detect(
        buildIsolatedEnv({
          HOME: dir,
          USERPROFILE: dir,
          PATH: "",
          COSPLAY_CLAUDE_BIN: failing,
        }),
      ),
    ).toBeNull();
  });
});

function makeFakeProfile(profileDir: string, overrides?: Partial<LoadedProfile>): LoadedProfile {
  return {
    name: "coding",
    profileDir,
    profileFile: join(profileDir, "profile.yaml"),
    skills: [],
    harnesses: {},
    ...overrides,
  };
}

async function createSkillDir(parentDir: string, skillName: string): Promise<string> {
  const dir = join(parentDir, skillName);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: Test skill ${skillName}\n---\nBody\n`,
    "utf8",
  );
  return dir;
}

describe("ClaudeCodeAdapter ambient enumeration and fail-closed Orca plugin checks", () => {
  test("enumerates user global, env plugins, project, auto-memory, and bundled/builtin ambient sources without leaking secrets", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const agentsSkillDir = join(homeDir, ".agents", "skills");
    const claudeDir = join(homeDir, ".claude");
    const orcaAgentViewDir = join(root, "orca-agent-view");
    const orcaHookPluginDir = join(root, "orca-status-hooks");

    await mkdir(join(claudeDir, "skills"), { recursive: true });
    await mkdir(join(claudeDir, "rules"), { recursive: true });
    await mkdir(join(projectDir, ".claude", "skills"), { recursive: true });
    await mkdir(join(orcaAgentViewDir, ".claude-plugin"), { recursive: true });
    await mkdir(join(orcaHookPluginDir, ".claude-plugin"), { recursive: true });

    // Real global skill + linked ~/.agents/skills entry
    await createSkillDir(join(claudeDir, "skills"), "direct-user-skill");
    const externalSkill = await createSkillDir(agentsSkillDir, "symlinked-agent-skill");
    await createDirectoryLink(externalSkill, join(claudeDir, "skills", "symlinked-agent-skill"));

    await writeFile(join(claudeDir, "CLAUDE.md"), "# Global user instructions\n", "utf8");
    await writeFile(join(claudeDir, "rules", "style.md"), "# Style rule\n", "utf8");
    const secretToken = "sk-ant-never-leak-from-settings-9999";
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        apiKeyHelper: secretToken,
        statusLine: { type: "command", command: "~/.orca/agent-hooks/claude-statusline.sh" },
      }),
      "utf8",
    );

    // Project skill + CLAUDE.md
    await createSkillDir(join(projectDir, ".claude", "skills"), "proj-skill");
    await writeFile(join(projectDir, "CLAUDE.md"), "# Project instructions\n", "utf8");

    // Hooks-only Orca plugin dirs (no skills/)
    await writeFile(
      join(orcaAgentViewDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "orca-agent-view", version: "1.0.0" }),
      "utf8",
    );
    await writeFile(
      join(orcaHookPluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "orca-status-hooks", version: "1.0.0" }),
      "utf8",
    );

    const adapter = new ClaudeCodeAdapter();
    const sources = await adapter.inspectAmbient(
      {
        HOME: homeDir,
        CLAUDE_CODE_PLUGIN_DIRS: orcaAgentViewDir,
        ORCA_CLAUDE_HOOK_PLUGIN_DIR: orcaHookPluginDir,
      },
      projectDir,
    );

    // Secret must never appear in any ambient source field
    expect(JSON.stringify(sources)).not.toContain(secretToken);

    const byCategory = (cat: string) => sources.filter((s) => s.category === cat);

    const userSkills = byCategory("user-skills")[0];
    expect(userSkills?.status).toBe("suppressed");
    expect(userSkills?.entries).toEqual(["direct-user-skill", "symlinked-agent-skill"]);

    expect(byCategory("user-instructions")[0]?.status).toBe("suppressed");
    expect(byCategory("user-rules")[0]?.status).toBe("suppressed");
    expect(byCategory("user-rules")[0]?.entries).toEqual(["style.md"]);
    expect(byCategory("user-settings")[0]?.status).toBe("suppressed");

    expect(byCategory("env-plugin-dirs")[0]?.status).toBe("allowed");
    expect(byCategory("env-plugin-dirs")[0]?.path).toBe(orcaAgentViewDir);
    expect(byCategory("orca-hook-plugin")[0]?.status).toBe("allowed");
    expect(byCategory("orca-hook-plugin")[0]?.path).toBe(orcaHookPluginDir);

    const projectSkills = byCategory("project-skills")[0];
    expect(projectSkills?.status).toBe("allowed");
    expect(projectSkills?.entries).toEqual(["proj-skill"]);
    expect(byCategory("project-instructions")[0]?.status).toBe("allowed");

    expect(byCategory("auto-memory")[0]?.status).toBe("suppressed");
    expect(byCategory("bundled-skills")[0]?.status).toBe("allowed");
    expect(byCategory("builtin-plugins")[0]?.status).toBe("allowed");
  });

  test("fails closed when ORCA_CLAUDE_HOOK_PLUGIN_DIR or CLAUDE_CODE_PLUGIN_DIRS contains skills/, nested child skills/, symlinked skills, or .zip", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const profileDir = join(root, "profile");
    await mkdir(homeDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });

    const adapter = new ClaudeCodeAdapter();
    const baseCtx = (env: Record<string, string | undefined>): DryRunValidationContext => ({
      installation: { id: "claude", executable: "/usr/local/bin/claude", version: "2.1.337" },
      profile: makeFakeProfile(profileDir),
      projectRealPath: projectDir,
      selectedSkillNames: [],
      nativeArgs: [],
      env: { HOME: homeDir, ...env },
    });

    // 1. Direct skills/ directory inside ORCA_CLAUDE_HOOK_PLUGIN_DIR
    const orcaWithSkills = join(root, "orca-with-skills");
    await createSkillDir(join(orcaWithSkills, "skills"), "leaked-orca-skill");
    const diags1 = await adapter.validateDryRun(
      baseCtx({ ORCA_CLAUDE_HOOK_PLUGIN_DIR: orcaWithSkills }),
    );
    expect(diags1.some((d) => d.severity === "error" && d.remediation)).toBe(true);
    expect(diags1.map((d) => d.message).join("\n")).toContain("ORCA_CLAUDE_HOOK_PLUGIN_DIR");

    // 2. Second entry in colon-separated CLAUDE_CODE_PLUGIN_DIRS has nested child plugin with skills/
    const cleanPlugin = join(root, "clean-plugin");
    await mkdir(cleanPlugin, { recursive: true });
    const folderOfPlugins = join(root, "folder-of-plugins");
    await createSkillDir(join(folderOfPlugins, "nested-plugin", "skills"), "nested-leak");
    const diags2 = await adapter.validateDryRun(
      baseCtx({ CLAUDE_CODE_PLUGIN_DIRS: `${cleanPlugin}${delimiter}${folderOfPlugins}` }),
    );
    expect(diags2.some((d) => d.severity === "error" && d.remediation)).toBe(true);
    expect(diags2.map((d) => d.message).join("\n")).toContain("CLAUDE_CODE_PLUGIN_DIRS");

    // 3. Linked skills entry inside env plugin dir
    const symlinkPlugin = join(root, "symlink-plugin");
    const externalSkills = join(root, "external-skills");
    await mkdir(symlinkPlugin, { recursive: true });
    await createSkillDir(externalSkills, "sym-leak");
    await createDirectoryLink(externalSkills, join(symlinkPlugin, "skills"));
    const diags3 = await adapter.validateDryRun(
      baseCtx({ CLAUDE_CODE_PLUGIN_DIRS: symlinkPlugin }),
    );
    expect(diags3.some((d) => d.severity === "error")).toBe(true);

    // 4. Zip plugin archive (direct or nested child) cannot be verified without extraction -> fail closed
    const zipPlugin = join(root, "plugin.zip");
    await writeFile(zipPlugin, "PK\x03\x04fakezip", "utf8");
    const diags4 = await adapter.validateDryRun(
      baseCtx({ CLAUDE_CODE_PLUGIN_DIRS: zipPlugin }),
    );
    expect(diags4.some((d) => d.severity === "error")).toBe(true);

    const folderWithZip = join(root, "folder-with-zip");
    await mkdir(folderWithZip, { recursive: true });
    await writeFile(join(folderWithZip, "child.zip"), "PK\x03\x04fakezip", "utf8");
    const diags4b = await adapter.validateDryRun(
      baseCtx({ ORCA_CLAUDE_HOOK_PLUGIN_DIR: folderWithZip }),
    );
    expect(diags4b.some((d) => d.severity === "error")).toBe(true);

    // 5. Missing installation in dry-run produces error diagnostic
    const diags5 = await adapter.validateDryRun({
      ...baseCtx({}),
      installation: null,
    });
    expect(diags5.some((d) => d.severity === "error" && d.code === "CLAUDE_NOT_INSTALLED")).toBe(
      true,
    );
  });
});

describe("ClaudeCodeAdapter reserved passthrough flags and profile config validation", () => {
  test("rejects every reserved flag including =value, short-flag, clustered short-flag, and cwd/home/config forms", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const profileDir = join(root, "profile");
    await mkdir(homeDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });

    const adapter = new ClaudeCodeAdapter();

    const reservedCases: string[][] = [
      ["--setting-sources", "user"],
      ["--setting-sources=user,project"],
      ["--plugin-dir", "/tmp/p"],
      ["--plugin-dir=/tmp/p"],
      ["--plugin-url", "https://example.com/p.zip"],
      ["--plugin-url=https://example.com/p.zip"],
      ["--append-system-prompt", "extra"],
      ["--append-system-prompt=extra"],
      ["--append-system-prompt-file", "/tmp/a.md"],
      ["--append-system-prompt-file=/tmp/a.md"],
      ["--system-prompt", "override"],
      ["--system-prompt=override"],
      ["--system-prompt-file", "/tmp/s.md"],
      ["--system-prompt-file=/tmp/s.md"],
      ["--settings", "{}"],
      ["--settings=/tmp/s.json"],
      ["--add-dir", "/tmp/d"],
      ["--add-dir=/tmp/d"],
      ["--bare"],
      ["--bare=true"],
      ["--resume", "sess-123"],
      ["--resume=sess-123"],
      ["-r", "sess-123"],
      ["-rsess-123"],
      ["-r=sess-123"],
      ["--continue"],
      ["--continue=true"],
      ["-c"],
      ["-c1"],
      ["-c=1"],
      ["-pc"],
      ["-pr"],
      ["--fork-session"],
      ["--from-pr", "123"],
      ["--teleport"],
      ["--safe-mode"],
      ["--restricted"],
      ["--disable-slash-commands"],
      ["--cwd", "/tmp"],
      ["--cwd=/tmp"],
      ["-C", "/tmp"],
      ["-C/tmp"],
      ["--chdir=/tmp"],
      ["--workdir=/tmp"],
      ["--working-dir", "/tmp"],
      ["--working-directory=/tmp"],
      ["--worktree", "feat"],
      ["-w", "feat"],
      ["-wfeat"],
      ["--home", "/tmp/h"],
      ["--config", "/tmp/c"],
      ["--config-dir", "/tmp/c"],
      ["--claude-config-dir=/tmp/c"],
    ];

    for (const nativeArgs of reservedCases) {
      const diags = await adapter.validateDryRun({
        installation: { id: "claude", executable: "/usr/local/bin/claude", version: "2.1.337" },
        profile: makeFakeProfile(profileDir),
        projectRealPath: projectDir,
        selectedSkillNames: [],
        nativeArgs,
        env: { HOME: homeDir },
      });
      const errors = diags.filter((d) => d.severity === "error" && d.code === "CLAUDE_RESERVED_FLAG");
      expect(errors.length, `expected rejection for ${JSON.stringify(nativeArgs)}`).toBeGreaterThan(0);
      expect(errors[0]?.remediation).toBeDefined();
    }
  });

  test("allows non-reserved native args and positional args after --", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const profileDir = join(root, "profile");
    await mkdir(homeDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });

    const adapter = new ClaudeCodeAdapter();
    const diags = await adapter.validateDryRun({
      installation: { id: "claude", executable: "/usr/local/bin/claude", version: "2.1.337" },
      profile: makeFakeProfile(profileDir),
      projectRealPath: projectDir,
      selectedSkillNames: [],
      nativeArgs: [
        "--model",
        "haiku",
        "--verbose",
        "-p",
        "explain --resume and -c",
        "--max-turns",
        "1",
        "--output-format=stream-json",
        "-d",
        "hooks",
        "-d=hooks,mcp",
        "--",
        "--resume",
      ],
      env: { HOME: homeDir },
    });

    expect(diags.filter((d) => d.severity === "error")).toEqual([]);
  });

  test("validates profile native config fragment and rejects missing, malformed, or isolation-bypassing keys", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const profileDir = join(root, "profile");
    await mkdir(homeDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });

    const adapter = new ClaudeCodeAdapter();
    const runWithConfig = async (configPath: string) =>
      adapter.validateDryRun({
        installation: { id: "claude", executable: "/usr/local/bin/claude", version: "2.1.337" },
        profile: makeFakeProfile(profileDir, {
          harnesses: { claude: { configPath } },
        }),
        projectRealPath: projectDir,
        selectedSkillNames: [],
        nativeArgs: [],
        env: { HOME: homeDir },
      });

    // Valid safe fragment
    const validPath = join(profileDir, "valid.json");
    await writeFile(validPath, JSON.stringify({ model: "claude-sonnet-4-6" }), "utf8");
    expect((await runWithConfig(validPath)).filter((d) => d.severity === "error")).toEqual([]);

    // Missing file
    const missingDiags = await runWithConfig(join(profileDir, "missing.json"));
    expect(missingDiags.some((d) => d.severity === "error")).toBe(true);

    // Invalid JSON
    const badJsonPath = join(profileDir, "bad.json");
    await writeFile(badJsonPath, "{ not valid json", "utf8");
    expect((await runWithConfig(badJsonPath)).some((d) => d.severity === "error")).toBe(true);

    // Forbidden keys that bypass isolation or leak env/credentials
    for (const badObj of [
      { autoMemoryEnabled: true },
      { enabledPlugins: { foo: true } },
      { settingSources: ["user"] },
      { apiKeyHelper: "echo sk-secret-1234567890" },
      { env: { CLAUDE_CONFIG_DIR: "/tmp/x" } },
      { hooks: {} },
    ]) {
      const unsafePath = join(profileDir, "unsafe.json");
      await writeFile(unsafePath, JSON.stringify(badObj), "utf8");
      const diags = await runWithConfig(unsafePath);
      expect(diags.some((d) => d.severity === "error" && d.code === "CLAUDE_UNSAFE_CONFIG_FRAGMENT")).toBe(
        true,
      );
      expect(JSON.stringify(diags)).not.toContain("sk-secret-1234567890");
    }
  });
});

describe("ClaudeCodeAdapter prepare() launch spec and runtime materialization", () => {
  test("materializes plugin dir, carries statusLine without mutating user settings, merges validated profile settings, and preserves Orca compatibility", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const profileDir = join(root, "profile");
    const envDir = join(root, "compiled-env");
    const skillsDir = join(envDir, "skills");
    const runtimeDir = join(root, "session-runtime");
    const orcaAgentViewDir = join(root, "orca-agent-view");
    const orcaHookPluginDir = join(root, "orca-status-hooks");

    await mkdir(join(homeDir, ".claude"), { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
    await mkdir(join(orcaAgentViewDir, ".claude-plugin"), { recursive: true });
    await mkdir(join(orcaHookPluginDir, ".claude-plugin"), { recursive: true });

    // Materialized skill inside compiled env
    const compiledSkillPath = await createSkillDir(skillsDir, "tdd");
    await mkdir(join(compiledSkillPath, "references"), { recursive: true });
    await writeFile(join(compiledSkillPath, "references", "guide.md"), "# Guide\n", "utf8");

    const instructionsFile = join(envDir, "AGENTS.md");
    await writeFile(instructionsFile, "# Profile instructions\nMARKER_123\n", "utf8");

    // User ~/.claude/settings.json with statusLine AND sensitive/dropped keys
    const userSettingsPath = join(homeDir, ".claude", "settings.json");
    const userSecret = "sk-ant-user-secret-must-never-be-copied-777";
    const originalUserSettings = JSON.stringify(
      {
        statusLine: { type: "command", command: "~/.orca/agent-hooks/claude-statusline.sh" },
        apiKeyHelper: `echo ${userSecret}`,
        enabledPlugins: { "some-plugin": true },
        autoMemoryEnabled: true,
      },
      null,
      2,
    );
    await writeFile(userSettingsPath, originalUserSettings, "utf8");

    // Valid profile settings fragment
    const profileSettingsPath = join(profileDir, "claude.json");
    await writeFile(
      profileSettingsPath,
      JSON.stringify({ model: "claude-sonnet-4-6", effortLevel: "high" }),
      "utf8",
    );

    const launchContext: LaunchContext = {
      sessionId: "sess-unit-1",
      installation: { id: "claude", executable: "/opt/bin/claude", version: "2.1.337" },
      profile: makeFakeProfile(profileDir, {
        name: "coding",
        harnesses: { claude: { configPath: profileSettingsPath } },
      }),
      projectRealPath: projectDir,
      runtimeDir,
      environment: {
        profileName: "coding",
        profileSnapshotHash: "sha256:" + "a".repeat(64),
        harnessId: "claude",
        harnessVersion: "2.1.337",
        adapterVersion: "0.1.0",
        cacheKey: "sha256:" + "b".repeat(64),
        contentHash: "b".repeat(64),
        environmentDir: envDir,
        metadataFile: join(envDir, "environment.json"),
        instructionsFile,
        instructionSources: [],
        skillsDir,
        skills: [
          {
            id: "mattpocock/skills/tdd",
            package: "mattpocock/skills",
            visibleName: "tdd",
            frontmatterName: "tdd",
            revision: "abc123",
            integrity: "sha256:" + "c".repeat(64),
            origin: "profile",
            path: compiledSkillPath,
          },
        ],
        cacheHit: false,
      },
      instructionsFile,
      skillsDir,
      skills: [
        {
          id: "mattpocock/skills/tdd",
          package: "mattpocock/skills",
          visibleName: "tdd",
          frontmatterName: "tdd",
          revision: "abc123",
          integrity: "sha256:" + "c".repeat(64),
          origin: "profile",
          path: compiledSkillPath,
        },
      ],
      nativeArgs: ["--model", "haiku", "-p", "hello world"],
      env: {
        HOME: homeDir,
        PATH: "/usr/bin:/bin",
        CLAUDE_CODE_PLUGIN_DIRS: orcaAgentViewDir,
        ORCA_CLAUDE_HOOK_PLUGIN_DIR: orcaHookPluginDir,
      },
    };

    const adapter = new ClaudeCodeAdapter();
    expect(await adapter.validate(launchContext)).toEqual([]);
    const spec = await adapter.prepare(launchContext);

    const expectedPluginDir = join(runtimeDir, "plugin");
    const expectedSettingsPath = join(runtimeDir, "settings.json");

    expect(spec.executable).toBe("/opt/bin/claude");
    expect(spec.cwd).toBe(projectDir);
    expect(spec.args).toEqual([
      "--setting-sources",
      "project,local",
      "--plugin-dir",
      expectedPluginDir,
      "--append-system-prompt-file",
      instructionsFile,
      "--settings",
      expectedSettingsPath,
      "--plugin-dir",
      orcaHookPluginDir,
      "--model",
      "haiku",
      "-p",
      "hello world",
    ]);

    // Env preserves $HOME and CLAUDE_CODE_PLUGIN_DIRS without setting CLAUDE_CONFIG_DIR
    expect(spec.env.HOME).toBe(homeDir);
    expect(spec.env.CLAUDE_CODE_PLUGIN_DIRS).toBe(orcaAgentViewDir);
    expect(spec.env.CLAUDE_CONFIG_DIR).toBeUndefined();

    // Plugin manifest and non-hardlinked copied skill files
    const pluginManifest = JSON.parse(
      await readFile(join(expectedPluginDir, ".claude-plugin", "plugin.json"), "utf8"),
    ) as { name: string; version: string };
    expect(pluginManifest).toEqual({
      name: "cosplay-profile-coding",
      version: adapter.version,
    });

    const copiedSkillMd = join(expectedPluginDir, "skills", "tdd", "SKILL.md");
    const [srcStat, dstStat] = await Promise.all([
      lstat(join(compiledSkillPath, "SKILL.md")),
      lstat(copiedSkillMd),
    ]);
    expect(dstStat.ino).not.toBe(srcStat.ino);
    expect(dstStat.nlink).toBe(1);
    expect(
      await readFile(join(expectedPluginDir, "skills", "tdd", "references", "guide.md"), "utf8"),
    ).toBe("# Guide\n");

    // Generated session settings: autoMemoryEnabled=false, profile settings + statusLine only; no secrets
    const sessionSettingsRaw = await readFile(expectedSettingsPath, "utf8");
    expect(sessionSettingsRaw).not.toContain(userSecret);
    expect(sessionSettingsRaw).not.toContain("apiKeyHelper");
    expect(sessionSettingsRaw).not.toContain("enabledPlugins");

    const sessionSettings = JSON.parse(sessionSettingsRaw) as Record<string, unknown>;
    expect(sessionSettings).toEqual({
      model: "claude-sonnet-4-6",
      effortLevel: "high",
      autoMemoryEnabled: false,
      statusLine: { type: "command", command: "~/.orca/agent-hooks/claude-statusline.sh" },
    });

    // User ~/.claude/settings.json must be byte-identical (never mutated)
    expect(await readFile(userSettingsPath, "utf8")).toBe(originalUserSettings);
  });

  test("omits --append-system-prompt-file and extra --plugin-dir when no instructions or Orca hook plugin are present", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const profileDir = join(root, "profile");
    const envDir = join(root, "compiled-env");
    const skillsDir = join(envDir, "skills");
    const runtimeDir = join(root, "session-runtime");

    await mkdir(homeDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });

    const adapter = new ClaudeCodeAdapter();
    const spec = await adapter.prepare({
      sessionId: "sess-unit-2",
      installation: { id: "claude", executable: "/opt/bin/claude", version: "2.1.337" },
      profile: makeFakeProfile(profileDir, { name: "minimal" }),
      projectRealPath: projectDir,
      runtimeDir,
      environment: {
        profileName: "minimal",
        profileSnapshotHash: "sha256:" + "a".repeat(64),
        harnessId: "claude",
        harnessVersion: "2.1.337",
        adapterVersion: "0.1.0",
        cacheKey: "sha256:" + "b".repeat(64),
        contentHash: "b".repeat(64),
        environmentDir: envDir,
        metadataFile: join(envDir, "environment.json"),
        instructionSources: [],
        skillsDir,
        skills: [],
        cacheHit: false,
      },
      skillsDir,
      skills: [],
      nativeArgs: [],
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
    });

    expect(spec.args).toEqual([
      "--setting-sources",
      "project,local",
      "--plugin-dir",
      join(runtimeDir, "plugin"),
      "--settings",
      join(runtimeDir, "settings.json"),
    ]);

    const settings = JSON.parse(await readFile(join(runtimeDir, "settings.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(settings).toEqual({ autoMemoryEnabled: false });
  });

  test("refuses prepare() fail-closed if called with blocking ambient plugin or reserved flag", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const profileDir = join(root, "profile");
    const envDir = join(root, "compiled-env");
    const skillsDir = join(envDir, "skills");
    const runtimeDir = join(root, "session-runtime");
    const badOrcaDir = join(root, "bad-orca");

    await mkdir(homeDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
    await createSkillDir(join(badOrcaDir, "skills"), "sneaky");

    const adapter = new ClaudeCodeAdapter();
    await expect(
      adapter.prepare({
        sessionId: "sess-unit-3",
        installation: { id: "claude", executable: "/opt/bin/claude", version: "2.1.337" },
        profile: makeFakeProfile(profileDir),
        projectRealPath: projectDir,
        runtimeDir,
        environment: {
          profileName: "coding",
          profileSnapshotHash: "sha256:" + "a".repeat(64),
          harnessId: "claude",
          harnessVersion: "2.1.337",
          adapterVersion: "0.1.0",
          cacheKey: "sha256:" + "b".repeat(64),
          contentHash: "b".repeat(64),
          environmentDir: envDir,
          metadataFile: join(envDir, "environment.json"),
          instructionSources: [],
          skillsDir,
          skills: [],
          cacheHit: false,
        },
        skillsDir,
        skills: [],
        nativeArgs: [],
        env: { HOME: homeDir, USERPROFILE: homeDir, ORCA_CLAUDE_HOOK_PLUGIN_DIR: badOrcaDir },
      }),
    ).rejects.toThrow(/ORCA_CLAUDE_HOOK_PLUGIN_DIR/);
  });

  test("resolves home via USERPROFILE precedence and case-insensitive plugin env vars on Windows", async () => {
    if (!IS_WINDOWS) {
      return;
    }
    const root = await makeTempDir();
    const userProfileHome = join(root, "userprofile-home");
    const gitBashHome = join(root, "gitbash-home");
    const projectDir = join(root, "project");
    const orcaDir = join(root, "orca-leaky");

    await createSkillDir(join(userProfileHome, ".claude", "skills"), "win-profile-skill");
    await createSkillDir(join(gitBashHome, ".claude", "skills"), "gitbash-only-skill");
    await createSkillDir(join(orcaDir, "skills"), "mixed-case-leak");
    await mkdir(projectDir, { recursive: true });

    const adapter = new ClaudeCodeAdapter();
    const sources = await adapter.inspectAmbient(
      {
        USERPROFILE: userProfileHome,
        HOME: gitBashHome,
        orca_claude_hook_plugin_dir: orcaDir,
      },
      projectDir,
    );

    const userSkills = sources.find((s) => s.category === "user-skills");
    expect(userSkills?.entries).toEqual(["win-profile-skill"]);
    const orcaSource = sources.find((s) => s.category === "orca-hook-plugin");
    expect(orcaSource?.status).toBe("blocking");
    expect(orcaSource?.entries).toEqual(["mixed-case-leak"]);
  });

  test("materializes plugin skills without creating symlinks (dereferencing internal relative file symlinks into regular files)", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const profileDir = join(root, "profile");
    const envDir = join(root, "compiled-env");
    const skillsDir = join(envDir, "skills");
    const runtimeDir = join(root, "session-runtime");

    await mkdir(homeDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });

    const compiledSkillPath = await createSkillDir(skillsDir, "portable-skill");
    await mkdir(join(compiledSkillPath, "references"), { recursive: true });
    await mkdir(join(compiledSkillPath, "scripts"), { recursive: true });
    await writeFile(join(compiledSkillPath, "references", "guide.md"), "# Portable Guide\n", "utf8");
    const scriptFile = join(compiledSkillPath, "scripts", "run.sh");
    await writeFile(scriptFile, "#!/bin/sh\necho ok\n", "utf8");
    if (!IS_WINDOWS) {
      await chmod(scriptFile, 0o755);
      await symlink("references/guide.md", join(compiledSkillPath, "guide-link.md"));
    }

    const adapter = new ClaudeCodeAdapter();
    await adapter.prepare({
      sessionId: "sess-no-symlink",
      installation: { id: "claude", executable: "/opt/bin/claude", version: "2.1.337" },
      profile: makeFakeProfile(profileDir, { name: "coding" }),
      projectRealPath: projectDir,
      runtimeDir,
      environment: {
        profileName: "coding",
        profileSnapshotHash: "sha256:" + "a".repeat(64),
        harnessId: "claude",
        harnessVersion: "2.1.337",
        adapterVersion: "0.1.0",
        cacheKey: "sha256:" + "b".repeat(64),
        contentHash: "b".repeat(64),
        environmentDir: envDir,
        metadataFile: join(envDir, "environment.json"),
        instructionSources: [],
        skillsDir,
        skills: [
          {
            id: "local/portable-skill",
            package: "local",
            visibleName: "portable-skill",
            frontmatterName: "portable-skill",
            revision: "rev1",
            integrity: "sha256:" + "c".repeat(64),
            origin: "profile",
            path: compiledSkillPath,
          },
        ],
        cacheHit: false,
      },
      skillsDir,
      skills: [
        {
          id: "local/portable-skill",
          package: "local",
          visibleName: "portable-skill",
          frontmatterName: "portable-skill",
          revision: "rev1",
          integrity: "sha256:" + "c".repeat(64),
          origin: "profile",
          path: compiledSkillPath,
        },
      ],
      nativeArgs: [],
      env: { HOME: homeDir, USERPROFILE: homeDir },
    });

    const destSkillDir = join(runtimeDir, "plugin", "skills", "portable-skill");
    const copiedGuide = join(destSkillDir, "references", "guide.md");
    expect((await lstat(copiedGuide)).isFile()).toBe(true);
    expect(await readFile(copiedGuide, "utf8")).toBe("# Portable Guide\n");

    if (!IS_WINDOWS) {
      const copiedLink = join(destSkillDir, "guide-link.md");
      const linkStat = await lstat(copiedLink);
      expect(linkStat.isSymbolicLink()).toBe(false);
      expect(linkStat.isFile()).toBe(true);
      expect(await readFile(copiedLink, "utf8")).toBe("# Portable Guide\n");

      const copiedScriptStat = await lstat(join(destSkillDir, "scripts", "run.sh"));
      expect((copiedScriptStat.mode & 0o111) !== 0).toBe(true);
    }
  });
});
