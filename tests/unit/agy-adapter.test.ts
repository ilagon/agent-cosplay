import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LoadedProfile } from "../../src/config/load.ts";
import { pathsEqual } from "../../src/config/platform.ts";
import type {
  DryRunValidationContext,
  HarnessInstallation,
  LaunchContext,
} from "../../src/harnesses/adapter.ts";
import { AntigravityAdapter } from "../../src/harnesses/agy.ts";
import {
  getHarnessAdapter,
  getSupportedHarnessIds,
  listHarnessAdapters,
} from "../../src/harnesses/registry.ts";
import type { CompiledEnvironment } from "../../src/runtime/compiler.ts";
import { computeSkillDirectoryDigest } from "../../src/skills/digest.ts";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createDirectoryLink,
  createExecutableShim,
  makeTempDirWithCleanup,
} from "../helpers/process.ts";

const IS_WINDOWS = process.platform === "win32";
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-agy-unit-"): Promise<string> {
  return makeTempDirWithCleanup(tempDirs, prefix);
}

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function makeFakeAgyBinary(
  dir: string,
  options: { name?: string; versionOutput?: string; exitCode?: number } = {},
): Promise<string> {
  const versionOutput = options.versionOutput ?? "1.5.25";
  const exitCode = options.exitCode ?? 0;
  const scriptContent = [
    "const args = process.argv.slice(2);",
    'if (args[0] === "--version") {',
    `  process.stdout.write(${JSON.stringify(`${versionOutput}\n`)});`,
    `  process.exit(${exitCode});`,
    "}",
    "process.exit(1);",
    "",
  ].join("\n");
  const shim = await createExecutableShim({
    dir,
    name: options.name ?? "agy",
    scriptContent,
  });
  return shim.executablePath;
}

describe("harness registry", () => {
  test("registers agy alongside fake and excludes fake from default listings", () => {
    const agy = getHarnessAdapter("agy");
    expect(agy.id).toBe("agy");
    expect(agy.displayName).toBe("Antigravity CLI");

    const defaultIds = getSupportedHarnessIds();
    expect(defaultIds).toContain("agy");
    expect(defaultIds).not.toContain("fake");

    const allIds = getSupportedHarnessIds({ includeFake: true });
    expect(allIds).toContain("agy");
    expect(allIds).toContain("fake");

    const defaultAdapters = listHarnessAdapters();
    expect(defaultAdapters.map((a) => a.id)).toEqual(defaultIds);

    const allAdapters = listHarnessAdapters({ includeFake: true });
    expect(allAdapters.map((a) => a.id)).toEqual(allIds);
  });
});

describe("AntigravityAdapter detection and capabilities", () => {
  test("detects binary via COSPLAY_AGY_BIN override and parses --version", async () => {
    const root = await makeTempDir();
    const binPath = await makeFakeAgyBinary(root, {
      name: "custom-agy",
      versionOutput: "1.5.25",
    });

    const adapter = new AntigravityAdapter();
    const env = buildIsolatedEnv({
      HOME: root,
      USERPROFILE: root,
      PATH: "",
      COSPLAY_AGY_BIN: binPath,
    });
    const installation = await adapter.detect(env);

    expect(installation).toEqual({
      id: "agy",
      executable: binPath,
      version: "1.5.25",
    });

    const caps = await adapter.capabilities(installation!, env);
    expect(caps.strictIsolation).toBe(true);
    expect(caps.notes).toBeTruthy();

    if (IS_WINDOWS) {
      const withoutExt = binPath.replace(/\.cmd$/i, "");
      const resolvedNoExt = await adapter.detect(
        buildIsolatedEnv({
          HOME: root,
          USERPROFILE: root,
          PATH: "",
          COSPLAY_AGY_BIN: withoutExt,
        }),
      );
      expect(resolvedNoExt).not.toBeNull();
      expect(resolvedNoExt?.id).toBe("agy");
      expect(resolvedNoExt?.version).toBe("1.5.25");
      expect(pathsEqual(resolvedNoExt!.executable, binPath)).toBe(true);
    }
  });

  test("detects binary on PATH and returns null when missing or broken", async () => {
    const root = await makeTempDir();
    const binDir = join(root, "bin");
    const binPath = await makeFakeAgyBinary(binDir, {
      versionOutput: "agy 1.6.0-beta.1",
    });

    const adapter = new AntigravityAdapter();
    const found = await adapter.detect(
      buildIsolatedEnv({
        HOME: root,
        USERPROFILE: root,
        PATH: binDir,
      }),
    );
    expect(found).not.toBeNull();
    expect(found?.id).toBe("agy");
    expect(found?.version).toBe("1.6.0-beta.1");
    expect(pathsEqual(found!.executable, binPath)).toBe(true);

    const missing = await adapter.detect(
      buildIsolatedEnv({
        HOME: root,
        USERPROFILE: root,
        PATH: join(root, "empty-bin"),
      }),
    );
    expect(missing).toBeNull();

    const missingOverride = await adapter.detect(
      buildIsolatedEnv({
        HOME: root,
        USERPROFILE: root,
        PATH: binDir,
        COSPLAY_AGY_BIN: join(root, "does-not-exist"),
      }),
    );
    expect(missingOverride).toBeNull();

    const brokenBin = await makeFakeAgyBinary(root, {
      name: "broken-agy",
      exitCode: 1,
    });
    const broken = await adapter.detect(
      buildIsolatedEnv({
        HOME: root,
        USERPROFILE: root,
        PATH: "",
        COSPLAY_AGY_BIN: brokenBin,
      }),
    );
    expect(broken).toBeNull();
  });
});

async function writeSkillDir(baseDir: string, folderName: string, frontmatterName = folderName): Promise<string> {
  const dir = join(baseDir, folderName);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${frontmatterName}\ndescription: Test skill ${frontmatterName}\n---\n# ${frontmatterName}\n`,
    "utf8",
  );
  return dir;
}

function makeDummyProfile(root: string, harnesses: LoadedProfile["harnesses"] = {}): LoadedProfile {
  return {
    name: "coding",
    profileDir: join(root, ".cosplay", "profiles", "coding"),
    profileFile: join(root, ".cosplay", "profiles", "coding", "profile.yaml"),
    skills: [],
    harnesses,
  };
}

function makeDummyInstallation(executable = "/usr/local/bin/agy"): HarnessInstallation {
  return { id: "agy", executable, version: "1.5.25" };
}

function makeLaunchContext(overrides: {
  homeDir: string;
  projectRealPath: string;
  runtimeDir?: string;
  profile?: LoadedProfile;
  nativeArgs?: readonly string[];
  instructionsFile?: string;
  skills?: LaunchContext["skills"];
}): LaunchContext {
  const runtimeDir = overrides.runtimeDir ?? join(overrides.homeDir, "runtime");
  const envDir = join(overrides.homeDir, "compiled-env");
  const environment: CompiledEnvironment = {
    profileName: overrides.profile?.name ?? "coding",
    profileSnapshotHash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    harnessId: "agy",
    harnessVersion: "1.5.25",
    adapterVersion: "0.1.0",
    cacheKey: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    contentHash: "1111111111111111111111111111111111111111111111111111111111111111",
    environmentDir: envDir,
    metadataFile: join(envDir, "environment.json"),
    instructionsFile: overrides.instructionsFile,
    instructionSources: [],
    skillsDir: join(envDir, "skills"),
    skills: overrides.skills ?? [],
    cacheHit: false,
  };

  return {
    sessionId: "sess-1",
    installation: makeDummyInstallation(),
    profile: overrides.profile ?? makeDummyProfile(overrides.homeDir),
    projectRealPath: overrides.projectRealPath,
    runtimeDir,
    environment,
    instructionsFile: overrides.instructionsFile,
    skillsDir: environment.skillsDir,
    skills: overrides.skills ?? [],
    nativeArgs: overrides.nativeArgs ?? [],
    env: { HOME: overrides.homeDir, PATH: "/usr/bin:/bin" },
  };
}

describe("AntigravityAdapter ambient scanning and fail-closed validation", () => {
  test("passes cleanly when HOME has no blocking ambient files", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });

    const adapter = new AntigravityAdapter();
    const ambient = await adapter.inspectAmbient({ HOME: root }, projectDir);
    expect(ambient.filter((s) => s.status === "blocking")).toEqual([]);

    const ctx = makeLaunchContext({ homeDir: root, projectRealPath: projectDir });
    const diags = await adapter.validate(ctx);
    expect(diags.filter((d) => d.severity === "error")).toEqual([]);

    const dryRunDiags = await adapter.validateDryRun({
      installation: makeDummyInstallation(),
      profile: ctx.profile,
      projectRealPath: projectDir,
      selectedSkillNames: [],
      nativeArgs: [],
      env: ctx.env,
    });
    expect(dryRunDiags.filter((d) => d.severity === "error")).toEqual([]);
  });

  test("fails closed when ~/.gemini/skills or ~/.gemini/antigravity-cli/skills contains any */SKILL.md (including symlinks)", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });

    // Real skill in ~/.gemini/skills
    await writeSkillDir(join(root, ".gemini", "skills"), "leaky-gemini-skill");
    // Linked skill in ~/.gemini/skills
    const externalSkill = await writeSkillDir(join(root, "external"), "linked-skill");
    await createDirectoryLink(externalSkill, join(root, ".gemini", "skills", "symlinked-gemini-skill"));
    // Non-skill folder without SKILL.md should be ignored
    await mkdir(join(root, ".gemini", "skills", "not-a-skill"), { recursive: true });
    // Real skill in ~/.gemini/antigravity-cli/skills
    await writeSkillDir(join(root, ".gemini", "antigravity-cli", "skills"), "leaky-cli-skill");

    const adapter = new AntigravityAdapter();
    const env = { HOME: root };
    const ambient = await adapter.inspectAmbient(env, projectDir);
    const blocking = ambient.filter((s) => s.status === "blocking");
    expect(blocking).toHaveLength(2);

    const geminiSource = blocking.find((s) => s.path === join(root, ".gemini", "skills"));
    expect(geminiSource).toBeDefined();
    expect(geminiSource?.entries).toEqual(["leaky-gemini-skill", "symlinked-gemini-skill"]);
    expect(geminiSource?.remediation).toMatch(/import|remove/i);

    const cliSource = blocking.find(
      (s) => s.path === join(root, ".gemini", "antigravity-cli", "skills"),
    );
    expect(cliSource).toBeDefined();
    expect(cliSource?.entries).toEqual(["leaky-cli-skill"]);
    expect(cliSource?.remediation).toMatch(/import|remove/i);

    const ctx = makeLaunchContext({ homeDir: root, projectRealPath: projectDir });
    const errors = (await adapter.validate(ctx)).filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors.some((e) => e.message.includes("leaky-gemini-skill") && e.message.includes("symlinked-gemini-skill"))).toBe(true);
    expect(errors.some((e) => e.message.includes("leaky-cli-skill"))).toBe(true);
    expect(errors.every((e) => Boolean(e.remediation))).toBe(true);

    const dryRunErrors = (
      await adapter.validateDryRun({
        installation: makeDummyInstallation(),
        profile: ctx.profile,
        projectRealPath: projectDir,
        selectedSkillNames: [],
        nativeArgs: [],
        env,
      })
    ).filter((d) => d.severity === "error");
    expect(dryRunErrors).toEqual(errors);
  });

  test("fails closed on non-empty standalone global AGENTS.md/GEMINI.md and allows 0-byte or whitespace-only files", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await mkdir(join(root, ".gemini", "config"), { recursive: true });

    // 0-byte and whitespace-only files must be allowed
    await writeFile(join(root, ".gemini", "AGENTS.md"), "", "utf8");
    await writeFile(join(root, ".gemini", "GEMINI.md"), "   \n\t\r\n  ", "utf8");
    await writeFile(join(root, ".gemini", "config", "AGENTS.md"), "", "utf8");
    await writeFile(join(root, ".gemini", "config", "GEMINI.md"), "\n", "utf8");

    const adapter = new AntigravityAdapter();
    const env = { HOME: root };
    const ctx = makeLaunchContext({ homeDir: root, projectRealPath: projectDir });

    const allowedAmbient = await adapter.inspectAmbient(env, projectDir);
    expect(allowedAmbient.filter((s) => s.status === "blocking")).toEqual([]);
    expect((await adapter.validate(ctx)).filter((d) => d.severity === "error")).toEqual([]);

    // Now make two global rule files non-empty -> must fail closed
    await writeFile(join(root, ".gemini", "GEMINI.md"), "# Global rule\nAlways do X.\n", "utf8");
    await writeFile(join(root, ".gemini", "config", "AGENTS.md"), "Shared rule\n", "utf8");

    const blockingAmbient = (await adapter.inspectAmbient(env, projectDir)).filter(
      (s) => s.status === "blocking",
    );
    expect(blockingAmbient.map((s) => s.path).sort()).toEqual(
      [join(root, ".gemini", "GEMINI.md"), join(root, ".gemini", "config", "AGENTS.md")].sort(),
    );

    const errors = (await adapter.validate(ctx)).filter((d) => d.severity === "error");
    expect(errors).toHaveLength(2);
    expect(errors.some((e) => e.message.includes(join(root, ".gemini", "GEMINI.md")))).toBe(true);
    expect(
      errors.some((e) => e.message.includes(join(root, ".gemini", "config", "AGENTS.md"))),
    ).toBe(true);
    expect(errors.every((e) => Boolean(e.remediation))).toBe(true);
  });

  test("enumerates suppressible sources, allowed project/bundled skills, and unmanaged hooks/MCP without blocking", async () => {
    const root = await makeTempDir();
    const repoRoot = join(root, "repo");
    const subProject = join(repoRoot, "packages", "app");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await mkdir(subProject, { recursive: true });

    // Suppressible sources
    await writeSkillDir(join(root, ".agents", "skills"), "unmanaged-agents-skill");
    await writeSkillDir(join(root, ".gemini", "config", "skills"), "unmanaged-config-skill");
    await mkdir(join(root, ".gemini", "config", "plugins", "plugin-alpha"), { recursive: true });
    await mkdir(join(root, ".gemini", "config", "rules"), { recursive: true });
    await writeFile(join(root, ".gemini", "config", "rules", "style.md"), "# Style\n", "utf8");

    // Unmanaged hooks & MCP (non-blocking)
    await writeFile(
      join(root, ".gemini", "config", "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [] } }),
      "utf8",
    );
    await writeFile(
      join(root, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { github: { command: "mcp-gh" } } }),
      "utf8",
    );

    // Bundled skills (allowed)
    await writeSkillDir(
      join(root, ".gemini", "antigravity-cli", "builtin", "skills"),
      "agy-customizations",
    );
    await writeSkillDir(
      join(root, ".gemini", "antigravity-cli", "builtin", "contrib", "skills"),
      "contrib-helper",
    );

    // Project skills (both cwd and ancestor up to .git)
    await writeSkillDir(join(subProject, ".agents", "skills"), "sub-proj-skill");
    await writeSkillDir(join(repoRoot, "_agent", "skills"), "root-proj-skill");

    const adapter = new AntigravityAdapter();
    const env = { HOME: root };
    const ambient = await adapter.inspectAmbient(env, subProject);

    const byStatus = (status: string) => ambient.filter((s) => s.status === status);
    expect(byStatus("blocking")).toEqual([]);

    const suppressed = byStatus("suppressed");
    expect(suppressed.find((s) => s.path === join(root, ".agents", "skills"))?.entries).toEqual([
      "unmanaged-agents-skill",
    ]);
    expect(
      suppressed.find((s) => s.path === join(root, ".gemini", "config", "skills"))?.entries,
    ).toEqual(["unmanaged-config-skill"]);
    expect(
      suppressed.find((s) => s.path === join(root, ".gemini", "config", "plugins"))?.entries,
    ).toEqual(["plugin-alpha"]);
    expect(
      suppressed.find((s) => s.path === join(root, ".gemini", "config", "rules"))?.entries,
    ).toEqual(["style.md"]);

    const unmanaged = byStatus("unmanaged");
    expect(unmanaged.map((s) => s.path).sort()).toEqual(
      [
        join(root, ".gemini", "config", "hooks.json"),
        join(root, ".gemini", "config", "mcp_config.json"),
      ].sort(),
    );

    const allowed = byStatus("allowed");
    expect(
      allowed.some(
        (s) =>
          s.category === "bundled-skills" &&
          s.entries?.includes("agy-customizations"),
      ),
    ).toBe(true);
    expect(
      allowed.some(
        (s) =>
          s.category === "project-skills" &&
          s.entries?.includes("sub-proj-skill"),
      ),
    ).toBe(true);
    expect(
      allowed.some(
        (s) =>
          s.category === "project-skills" &&
          s.entries?.includes("root-proj-skill"),
      ),
    ).toBe(true);

    // Validate should NOT block, and should emit non-error diagnostics for unmanaged hooks/MCP
    const ctx = makeLaunchContext({ homeDir: root, projectRealPath: subProject });
    const diags = await adapter.validate(ctx);
    expect(diags.filter((d) => d.severity === "error")).toEqual([]);
    expect(diags.some((d) => d.severity !== "error" && d.message.includes("hooks.json"))).toBe(true);
    expect(diags.some((d) => d.severity !== "error" && d.message.includes("mcp_config.json"))).toBe(
      true,
    );
  });

  test("validateDryRun reports an error when installation is null", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });

    const adapter = new AntigravityAdapter();
    const dryCtx: DryRunValidationContext = {
      installation: null,
      profile: makeDummyProfile(root),
      projectRealPath: projectDir,
      selectedSkillNames: [],
      nativeArgs: [],
      env: { HOME: root },
    };
    const diags = await adapter.validateDryRun(dryCtx);
    expect(diags.some((d) => d.severity === "error" && d.code === "AGY_NOT_INSTALLED")).toBe(true);
  });

  test("fails closed when blocking or suppressible ambient directories or global rules are unreadable (EACCES/EPERM)", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });

    const geminiSkillChild = join(root, ".gemini", "skills", "unreadable-skill");
    const globalRuleFile = join(root, ".gemini", "AGENTS.md");
    const agentsSkillsDir = join(root, ".agents", "skills");
    const configSkillsDir = join(root, ".gemini", "config", "skills");
    const pluginsDir = join(root, ".gemini", "config", "plugins");
    const rulesDir = join(root, ".gemini", "config", "rules");

    await writeSkillDir(join(root, ".gemini", "skills"), "unreadable-skill");
    await writeFile(globalRuleFile, "", "utf8");
    await mkdir(agentsSkillsDir, { recursive: true });
    await mkdir(configSkillsDir, { recursive: true });
    await mkdir(pluginsDir, { recursive: true });
    await mkdir(rulesDir, { recursive: true });

    // 1. Portable check (runs on Windows, Linux, and macOS) using injected unreadable fs errors
    const makePermError = (code: "EACCES" | "EPERM", target: string): NodeJS.ErrnoException => {
      const err = new Error(`${code}: permission denied, open '${target}'`) as NodeJS.ErrnoException;
      err.code = code;
      return err;
    };

    const unreadableDirs = new Set([agentsSkillsDir, configSkillsDir, pluginsDir, rulesDir]);
    const portableAdapter = new AntigravityAdapter({
      ambientFs: {
        readdir: async (targetPath: string) => {
          for (const locked of unreadableDirs) {
            if (pathsEqual(targetPath, locked)) {
              throw makePermError(IS_WINDOWS ? "EPERM" : "EACCES", targetPath);
            }
          }
          return readdir(targetPath);
        },
        stat: async (targetPath: string) => {
          if (pathsEqual(targetPath, join(geminiSkillChild, "SKILL.md"))) {
            throw makePermError(IS_WINDOWS ? "EPERM" : "EACCES", targetPath);
          }
          return stat(targetPath);
        },
        readFile: async (targetPath: string, encoding: BufferEncoding) => {
          if (pathsEqual(targetPath, globalRuleFile)) {
            throw makePermError(IS_WINDOWS ? "EPERM" : "EACCES", targetPath);
          }
          return readFile(targetPath, encoding);
        },
      },
    });

    const env = { HOME: root, USERPROFILE: root };
    const portableAmbient = await portableAdapter.inspectAmbient(env, projectDir);
    const portableBlockingPaths = portableAmbient
      .filter((s) => s.status === "blocking")
      .map((s) => s.path);

    expect(portableBlockingPaths).toContain(join(root, ".gemini", "skills"));
    expect(portableBlockingPaths).toContain(globalRuleFile);
    expect(portableBlockingPaths).toContain(agentsSkillsDir);
    expect(portableBlockingPaths).toContain(configSkillsDir);
    expect(portableBlockingPaths).toContain(pluginsDir);
    expect(portableBlockingPaths).toContain(rulesDir);

    const ctx = makeLaunchContext({ homeDir: root, projectRealPath: projectDir });
    const portableErrors = (await portableAdapter.validate(ctx)).filter(
      (d) => d.severity === "error",
    );
    expect(portableErrors.length).toBeGreaterThanOrEqual(6);
    expect(portableErrors.some((e) => e.message.includes(join(root, ".gemini", "skills")))).toBe(true);
    expect(portableErrors.some((e) => e.message.includes(globalRuleFile))).toBe(true);
    expect(portableErrors.some((e) => e.message.includes(agentsSkillsDir))).toBe(true);
    expect(portableErrors.some((e) => e.message.includes(configSkillsDir))).toBe(true);
    expect(portableErrors.some((e) => e.message.includes(pluginsDir))).toBe(true);
    expect(portableErrors.some((e) => e.message.includes(rulesDir))).toBe(true);

    // 2. Real OS chmod 0o000 verification on POSIX (skipped on Windows and when running as root)
    if (!IS_WINDOWS && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
      const lockedPaths = [
        geminiSkillChild,
        agentsSkillsDir,
        configSkillsDir,
        pluginsDir,
        rulesDir,
      ];
      try {
        for (const dirPath of lockedPaths) {
          await chmod(dirPath, 0o000);
        }
        const realAdapter = new AntigravityAdapter();
        const realAmbient = await realAdapter.inspectAmbient(env, projectDir);
        const realBlockingPaths = realAmbient
          .filter((s) => s.status === "blocking")
          .map((s) => s.path);
        expect(realBlockingPaths).toContain(join(root, ".gemini", "skills"));
        expect(realBlockingPaths).toContain(agentsSkillsDir);
        expect(realBlockingPaths).toContain(configSkillsDir);
        expect(realBlockingPaths).toContain(pluginsDir);
        expect(realBlockingPaths).toContain(rulesDir);
      } finally {
        for (const dirPath of lockedPaths) {
          await chmod(dirPath, 0o755).catch(() => {});
        }
      }
    }
  });

  test("excludes ~/.agents/skills from project roots case-insensitively on Windows and resolves USERPROFILE over HOME", async () => {
    const root = await makeTempDir();
    const userHome = join(root, "UserHome");
    const otherHome = join(root, "OtherHome");
    await mkdir(join(userHome, ".git"), { recursive: true });
    const subProject = join(userHome, "repo-sub");
    await mkdir(subProject, { recursive: true });
    await mkdir(otherHome, { recursive: true });

    await writeSkillDir(join(userHome, ".agents", "skills"), "global-unmanaged");
    await writeSkillDir(join(subProject, ".agents", "skills"), "local-project-skill");

    const env = IS_WINDOWS ? { USERPROFILE: userHome, HOME: otherHome } : { HOME: userHome };
    // Flip drive/path casing on Windows to verify case-insensitive exclusion of ~/.agents/skills
    const projectPath = IS_WINDOWS ? subProject.toLowerCase() : subProject;

    const adapter = new AntigravityAdapter();
    const ambient = await adapter.inspectAmbient(env, projectPath);
    const projectSources = ambient.filter((s) => s.category === "project-skills");
    expect(projectSources.flatMap((s) => s.entries ?? [])).toEqual(["local-project-skill"]);
    expect(projectSources.flatMap((s) => s.entries ?? [])).not.toContain("global-unmanaged");

    const suppressed = ambient.find(
      (s) => s.category === "unmanaged-skills" && pathsEqual(s.path, join(userHome, ".agents", "skills")),
    );
    expect(suppressed?.status).toBe("suppressed");
    expect(suppressed?.entries).toEqual(["global-unmanaged"]);
  });
});

describe("AntigravityAdapter same-name collisions between unmanaged and selected skills", () => {
  test("reports shadowed and identical collisions accurately and fails closed on unverified ones", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const agentsSkills = join(root, ".agents", "skills");

    // Pinned (selected) copies, used for their digests.
    const pinnedRoot = join(root, "pinned");
    const grilling = await writeSkillDir(pinnedRoot, "grilling");
    const tdd = await writeSkillDir(pinnedRoot, "tdd");
    const codeReview = await writeSkillDir(pinnedRoot, "code-review", "review");
    const grillingDigest = await computeSkillDirectoryDigest(grilling);
    const tddDigest = await computeSkillDirectoryDigest(tdd);
    const codeReviewDigest = await computeSkillDirectoryDigest(codeReview);

    // 1. Exactly the selected directory name: shadowed by --add-dir even though content differs.
    await writeSkillDir(agentsSkills, "grilling");
    await writeFile(join(agentsSkills, "grilling", "extra.md"), "drifted\n", "utf8");
    // 2. Case-only directory collision, byte-identical content: harmless.
    await writeSkillDir(agentsSkills, "TDD", "tdd");
    // 3. Directory named after the selected skill's frontmatter name, different content: unverified.
    await writeSkillDir(agentsSkills, "review", "review");
    await writeFile(join(agentsSkills, "review", "extra.md"), "older copy\n", "utf8");
    // 4. Frontmatter-only collision: its directory name is excluded, so it stays suppressed.
    await writeSkillDir(agentsSkills, "review-old", "review");
    // 5. No collision at all.
    await writeSkillDir(agentsSkills, "unrelated");

    const selectedSkills = [
      { id: "local/grilling", visibleName: "grilling", frontmatterName: "grilling", integrity: grillingDigest },
      { id: "local/tdd", visibleName: "tdd", frontmatterName: "tdd", integrity: tddDigest },
      { id: "local/code-review", visibleName: "code-review", frontmatterName: "review", integrity: codeReviewDigest },
    ];

    const adapter = new AntigravityAdapter();
    const ambient = await adapter.inspectAmbient({ HOME: root }, projectDir, selectedSkills);
    const unmanaged = ambient.filter((s) => s.category === "unmanaged-skills");

    expect(unmanaged).toEqual([
      expect.objectContaining({ status: "suppressed", entries: ["review-old", "unrelated"] }),
      expect.objectContaining({
        status: "suppressed",
        entries: ["grilling"],
        detail: expect.stringContaining("Shadowed"),
      }),
      expect.objectContaining({ status: "allowed", entries: ["TDD"] }),
      expect.objectContaining({ status: "blocking", path: join(agentsSkills, "review") }),
    ]);

    const dryRun = await adapter.validateDryRun({
      installation: makeDummyInstallation(),
      profile: makeDummyProfile(root),
      projectRealPath: projectDir,
      selectedSkillNames: ["grilling", "tdd", "code-review", "review"],
      selectedSkills,
      nativeArgs: [],
      env: { HOME: root },
    });
    const collisionErrors = dryRun.filter((d) => d.code === "AGY_UNMANAGED_SKILL_COLLISION");
    expect(collisionErrors).toHaveLength(1);
    expect(collisionErrors[0]?.message).toContain(join(agentsSkills, "review"));

    // Without profile context (doctor), nothing is reported as blocking.
    const doctorView = await adapter.inspectAmbient({ HOME: root }, projectDir);
    expect(doctorView.filter((s) => s.status === "blocking")).toEqual([]);

    // prepare() fails closed on its own, even when called without validate().
    const ctx = makeLaunchContext({
      homeDir: root,
      projectRealPath: projectDir,
      skills: [
        {
          id: "local/code-review",
          package: "local",
          visibleName: "code-review",
          frontmatterName: "review",
          revision: codeReviewDigest.slice("sha256:".length),
          integrity: codeReviewDigest,
          origin: "profile",
          path: codeReview,
        },
      ],
    });
    await expect(adapter.prepare(ctx)).rejects.toThrow("refused strict launch");
  });
});

describe("AntigravityAdapter reserved passthrough flags and profile config validation", () => {
  test("rejects reserved passthrough flags in space, equals, short, and single-dash forms", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const adapter = new AntigravityAdapter();

    const reservedCases: readonly (readonly string[])[] = [
      ["--add-dir", "/tmp/extra"],
      ["--add-dir=/tmp/extra"],
      ["-add-dir", "/tmp/extra"],
      ["--settings", "/tmp/s.json"],
      ["--settings={}"],
      ["-settings={}"],
      ["--remote-agent"],
      ["--remote-agent=true"],
      ["--gemini-dir", "/tmp/g"],
      ["--gemini-dir=/tmp/g"],
      ["--app-data-dir", "/tmp/a"],
      ["--app-data-dir=/tmp/a"],
      ["--include-default-customizations"],
      ["--include-default-customizations=true"],
      ["-c"],
      ["--c"],
      ["--c=true"],
      ["--continue"],
      ["-continue"],
      ["-r", "conv-123"],
      ["-r=conv-123"],
      ["--r", "conv-123"],
      ["--r=conv-123"],
      ["--conversation", "conv-123"],
      ["--conversation=conv-123"],
      ["-conversation=conv-123"],
      ["--resume", "conv-123"],
      ["--resume=conv-123"],
      ["--cwd", "/tmp/other"],
      ["--cwd=/tmp/other"],
      ["--project", "other-proj"],
      ["--project=other-proj"],
      ["--new-project"],
    ];

    for (const nativeArgs of reservedCases) {
      const ctx = makeLaunchContext({
        homeDir: root,
        projectRealPath: projectDir,
        nativeArgs,
      });
      const diags = await adapter.validate(ctx);
      const reservedErrors = diags.filter(
        (d) => d.severity === "error" && d.code === "AGY_RESERVED_FLAG",
      );
      expect(reservedErrors.length, `expected rejection for ${nativeArgs.join(" ")}`).toBe(1);
      expect(reservedErrors[0]?.remediation).toBeTruthy();
    }
  });

  test("allows non-reserved passthrough flags and positional tokens after -- terminator", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const adapter = new AntigravityAdapter();

    const ctx = makeLaunchContext({
      homeDir: root,
      projectRealPath: projectDir,
      nativeArgs: [
        "--model",
        "gemini-2.5-pro",
        "--effort=high",
        "--mode",
        "plan",
        "-p",
        "/skills",
        "--output-format",
        "json",
        "--",
        "--add-dir",
      ],
    });
    const diags = await adapter.validate(ctx);
    expect(diags.filter((d) => d.severity === "error")).toEqual([]);
  });

  test("validates optional harnesses.agy.config JSON object fail-closed", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const adapter = new AntigravityAdapter();

    // Missing config file
    const missingCtx = makeLaunchContext({
      homeDir: root,
      projectRealPath: projectDir,
      profile: makeDummyProfile(root, {
        agy: { configPath: join(root, "missing-agy.json") },
      }),
    });
    const missingDiags = await adapter.validate(missingCtx);
    expect(
      missingDiags.some((d) => d.severity === "error" && d.code === "AGY_INVALID_CONFIG"),
    ).toBe(true);

    // Invalid JSON
    const badJsonPath = join(root, "bad-agy.json");
    await writeFile(badJsonPath, "{ not valid json", "utf8");
    const badJsonCtx = makeLaunchContext({
      homeDir: root,
      projectRealPath: projectDir,
      profile: makeDummyProfile(root, { agy: { configPath: badJsonPath } }),
    });
    expect(
      (await adapter.validate(badJsonCtx)).some(
        (d) => d.severity === "error" && d.code === "AGY_INVALID_CONFIG",
      ),
    ).toBe(true);

    // Non-object JSON (array)
    const arrayJsonPath = join(root, "array-agy.json");
    await writeFile(arrayJsonPath, '["not", "an", "object"]', "utf8");
    const arrayJsonCtx = makeLaunchContext({
      homeDir: root,
      projectRealPath: projectDir,
      profile: makeDummyProfile(root, { agy: { configPath: arrayJsonPath } }),
    });
    expect(
      (await adapter.validate(arrayJsonCtx)).some(
        (d) => d.severity === "error" && d.code === "AGY_INVALID_CONFIG",
      ),
    ).toBe(true);

    // Valid JSON object
    const validJsonPath = join(root, "valid-agy.json");
    await writeFile(validJsonPath, JSON.stringify({ effort: "high", mode: "plan" }), "utf8");
    const validJsonCtx = makeLaunchContext({
      homeDir: root,
      projectRealPath: projectDir,
      profile: makeDummyProfile(root, { agy: { configPath: validJsonPath } }),
    });
    expect((await adapter.validate(validJsonCtx)).filter((d) => d.severity === "error")).toEqual(
      [],
    );
  });
});

describe("AntigravityAdapter prepare, exclusion formula, and immutable retention", () => {
  test("materializes agy-env with copied skills, AGENTS.md, exact skills/plugins/rules exclusions, and retains env after cleanup", async () => {
    const root = await makeTempDir();
    const repoRoot = join(root, "repo");
    const subProject = join(repoRoot, "apps", "web");
    const runtimeDir = join(root, "session-runtime");
    const compiledSkillsRoot = join(root, "compiled-env", "skills");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await mkdir(subProject, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });

    // Compiled instructions
    const instructionsFile = join(root, "compiled-env", "AGENTS.md");
    await mkdir(join(root, "compiled-env"), { recursive: true });
    await writeFile(instructionsFile, "# Profile Coding\nMARKER_CODING_101\n", "utf8");

    // Selected Profile + Global skills materialized in compiled-env
    const tddSkillPath = await writeSkillDir(compiledSkillsRoot, "tdd", "tdd");
    await mkdir(join(tddSkillPath, "references"), { recursive: true });
    await writeFile(join(tddSkillPath, "references", "guide.md"), "Guide content\n", "utf8");
    if (!IS_WINDOWS) {
      await symlink("references/guide.md", join(tddSkillPath, "guide-link.md"));
    }

    const customSkillPath = await writeSkillDir(
      compiledSkillsRoot,
      "my-profile-skill",
      "profile-fm-alias",
    );

    // Host unmanaged skills in ~/.agents/skills and ~/.gemini/config/skills
    // 1. Same-name shadowed by profile skill `tdd` -> must NOT be in exclude
    await writeSkillDir(join(root, ".agents", "skills"), "tdd", "tdd");
    // 2. Same-name shadowed by profile frontmatter name `profile-fm-alias` -> `profile-fm-alias` must NOT be excluded, dir `legacy-dir` IS excluded
    await writeSkillDir(join(root, ".agents", "skills"), "legacy-dir", "profile-fm-alias");
    // 3. Unrelated unmanaged skill with distinct dir & frontmatter name -> BOTH excluded
    await writeSkillDir(join(root, ".agents", "skills"), "caveman-dir", "caveman-fm");
    // 4. Linked unmanaged skill in ~/.gemini/config/skills -> excluded
    const externalUnmanaged = await writeSkillDir(join(root, "external-skills"), "ext-skill", "ext-skill");
    await mkdir(join(root, ".gemini", "config", "skills"), { recursive: true });
    await createDirectoryLink(
      externalUnmanaged,
      join(root, ".gemini", "config", "skills", "config-linked-skill"),
    );
    // 5. Same-name shadowed by project skill in cwd and ancestor -> must NOT be excluded
    await writeSkillDir(join(root, ".agents", "skills"), "proj-local-skill", "proj-local-skill");
    await writeSkillDir(join(root, ".gemini", "config", "skills"), "proj-ancestor-skill", "proj-ancestor-fm");

    // Project skills (cwd and ancestor up to .git)
    await writeSkillDir(join(subProject, ".agent", "skills"), "proj-local-skill", "proj-local-skill");
    await writeSkillDir(join(repoRoot, "_agents", "skills"), "proj-ancestor-skill", "proj-ancestor-fm");

    // Installed global plugins & modular rules
    await mkdir(join(root, ".gemini", "config", "plugins", "plugin-one"), { recursive: true });
    await mkdir(join(root, ".gemini", "config", "plugins", "plugin-two"), { recursive: true });
    await mkdir(join(root, ".gemini", "config", "rules"), { recursive: true });
    await writeFile(join(root, ".gemini", "config", "rules", "rule-a.md"), "# A\n", "utf8");
    await writeFile(join(root, ".gemini", "config", "rules", "rule-b.md"), "# B\n", "utf8");
    await writeFile(join(root, ".gemini", "config", "rules", "ignore.txt"), "not md\n", "utf8");

    const ctx = makeLaunchContext({
      homeDir: root,
      projectRealPath: subProject,
      runtimeDir,
      instructionsFile,
      nativeArgs: ["-p", "hello", "--output-format", "json"],
      skills: [
        {
          id: "owner/pkg/tdd",
          package: "owner/pkg",
          visibleName: "tdd",
          frontmatterName: "tdd",
          revision: "rev1",
          integrity: "sha256:aaa",
          origin: "profile",
          path: tddSkillPath,
        },
        {
          id: "owner/pkg/my-profile-skill",
          package: "owner/pkg",
          visibleName: "my-profile-skill",
          frontmatterName: "profile-fm-alias",
          revision: "rev2",
          integrity: "sha256:bbb",
          origin: "global",
          path: customSkillPath,
        },
      ],
    });

    const adapter = new AntigravityAdapter();
    const spec = await adapter.prepare(ctx);

    const expectedAgyEnvDir = join(runtimeDir, "agy-env");
    expect(spec.executable).toBe(ctx.installation.executable);
    expect(spec.cwd).toBe(subProject);
    expect(spec.env.HOME).toBe(root);
    expect(spec.args).toEqual([
      "--add-dir",
      expectedAgyEnvDir,
      "-p",
      "hello",
      "--output-format",
      "json",
    ]);

    // AGENTS.md copied
    expect(await readFile(join(expectedAgyEnvDir, "AGENTS.md"), "utf8")).toBe(
      "# Profile Coding\nMARKER_CODING_101\n",
    );

    // Skills copied directly (no symlinks pointing outside, no hardlinks)
    const copiedSkillMd = join(expectedAgyEnvDir, ".agents", "skills", "tdd", "SKILL.md");
    const [srcStat, dstStat] = await Promise.all([
      lstat(join(tddSkillPath, "SKILL.md")),
      lstat(copiedSkillMd),
    ]);
    expect(dstStat.isFile()).toBe(true);
    expect(dstStat.isSymbolicLink()).toBe(false);
    expect(dstStat.ino).not.toBe(srcStat.ino);
    expect(dstStat.nlink).toBe(1);

    // Internal symlink materialized cleanly as a file inside agy-env (on POSIX where file symlinks are unprivileged)
    if (!IS_WINDOWS) {
      const copiedLink = join(expectedAgyEnvDir, ".agents", "skills", "tdd", "guide-link.md");
      expect((await lstat(copiedLink)).isSymbolicLink()).toBe(false);
      expect(await readFile(copiedLink, "utf8")).toBe("Guide content\n");
    }

    // Verify exact skills.json exclude formula
    const skillsJson = JSON.parse(
      await readFile(join(expectedAgyEnvDir, ".agents", "skills.json"), "utf8"),
    ) as { exclude: string[] };
    expect(skillsJson.exclude).toEqual([
      "caveman-dir",
      "caveman-fm",
      "config-linked-skill",
      "ext-skill",
      "legacy-dir",
    ]);
    // Shadowed profile + project skills must NOT be excluded
    expect(skillsJson.exclude).not.toContain("tdd");
    expect(skillsJson.exclude).not.toContain("profile-fm-alias");
    expect(skillsJson.exclude).not.toContain("proj-local-skill");
    expect(skillsJson.exclude).not.toContain("proj-ancestor-skill");
    expect(skillsJson.exclude).not.toContain("proj-ancestor-fm");

    // Verify plugins.json
    const pluginsJson = JSON.parse(
      await readFile(join(expectedAgyEnvDir, ".agents", "plugins.json"), "utf8"),
    ) as { exclude: string[] };
    expect(pluginsJson.exclude).toEqual(["plugin-one", "plugin-two"]);

    // Verify rules.json
    const rulesJson = JSON.parse(
      await readFile(join(expectedAgyEnvDir, ".agents", "rules.json"), "utf8"),
    ) as { exclude: string[] };
    expect(rulesJson.exclude).toEqual(["rule-a.md", "rule-b.md"]);

    // cleanup() MUST retain agy-env for --conversation resume safety
    await adapter.cleanup({
      schema_version: 1,
      session_id: "sess-1",
      started_at: new Date().toISOString(),
      status: "completed",
      profile: "coding",
      profile_snapshot_hash: ctx.environment.profileSnapshotHash,
      project_real_path: subProject,
      harness_id: "agy",
      harness_version: "1.5.25",
      adapter_version: adapter.version,
      environment_path: ctx.environment.environmentDir,
      environment_cache_key: ctx.environment.cacheKey,
      skills: [],
      runtime_path: runtimeDir,
    });

    expect((await stat(join(expectedAgyEnvDir, ".agents", "skills.json"))).isFile()).toBe(true);
    expect((await stat(join(expectedAgyEnvDir, "AGENTS.md"))).isFile()).toBe(true);
  });

  test("passes immutable --settings snapshot when profile configures harnesses.agy.config and omits AGENTS.md when no instructionsFile", async () => {
    const root = await makeTempDir();
    const projectDir = join(root, "project");
    const runtimeDir = join(root, "runtime");
    await mkdir(projectDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });

    const agyConfigPath = join(root, "agy.json");
    await writeFile(agyConfigPath, JSON.stringify({ effort: "high", mode: "auto" }), "utf8");

    const ctx = makeLaunchContext({
      homeDir: root,
      projectRealPath: projectDir,
      runtimeDir,
      profile: makeDummyProfile(root, { agy: { configPath: agyConfigPath } }),
      nativeArgs: ["--model", "gemini-2.5-pro"],
    });

    const adapter = new AntigravityAdapter();
    const spec = await adapter.prepare(ctx);

    const expectedAgyEnvDir = join(runtimeDir, "agy-env");
    const expectedSettingsSnapshot = join(runtimeDir, "agy-settings.json");

    expect(spec.args).toEqual([
      "--add-dir",
      expectedAgyEnvDir,
      "--settings",
      expectedSettingsSnapshot,
      "--model",
      "gemini-2.5-pro",
    ]);

    expect(JSON.parse(await readFile(expectedSettingsSnapshot, "utf8"))).toEqual({
      effort: "high",
      mode: "auto",
    });

    // No AGENTS.md when instructionsFile is undefined
    const agentsExists = await stat(join(expectedAgyEnvDir, "AGENTS.md"))
      .then(() => true)
      .catch(() => false);
    expect(agentsExists).toBe(false);
  });
});
