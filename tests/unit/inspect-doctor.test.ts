import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  buildRedactedEnvSummary,
  REDACTED,
  redactArgs,
  redactEnv,
  redactText,
  redactValue,
} from "../../src/diagnostics/redaction.ts";
import {
  resolvePlatformVerification,
  type AmbientSource,
  type Capabilities,
  type Diagnostic,
  type DryRunValidationContext,
  type HarnessAdapter,
  type HarnessInstallation,
  type LaunchContext,
  type LaunchSpec,
} from "../../src/harnesses/adapter.ts";
import {
  getHarnessAdapter,
  getSupportedHarnessIds,
  listHarnessAdapters,
} from "../../src/harnesses/registry.ts";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import { formatDoctorHuman } from "../../src/commands/doctor.ts";
import { formatHarnessList, inspectHarnessAdapter } from "../../src/commands/harness.ts";
import { formatInspectHuman } from "../../src/commands/inspect.ts";
import { AntigravityAdapter } from "../../src/harnesses/agy.ts";
import { ClaudeCodeAdapter } from "../../src/harnesses/claude.ts";
import { FakeHarnessAdapter } from "../../src/harnesses/fake.ts";
import { addProject } from "../../src/projects/registry.ts";
import { runDoctor } from "../../src/runtime/doctor.ts";
import { inspectSession } from "../../src/runtime/inspect.ts";
import { importLocalSkill } from "../../src/skills/import.ts";
import type { EnvMap, SessionManifest } from "../../src/types.ts";

describe("harness registry helpers", () => {
  test("listHarnessAdapters and getSupportedHarnessIds exclude fake by default and include when requested", () => {
    const defaultAdapters = listHarnessAdapters();
    const defaultIds = getSupportedHarnessIds();
    expect(defaultIds).not.toContain("fake");
    expect(defaultAdapters.map((a) => a.id)).toEqual(defaultIds);

    const allAdapters = listHarnessAdapters({ includeFake: true });
    const allIds = getSupportedHarnessIds({ includeFake: true });
    expect(allIds).toContain("fake");
    expect(allAdapters.map((a) => a.id)).toEqual(allIds);
    expect(getHarnessAdapter("fake").id).toBe("fake");
  });
});

describe("secret and env redaction", () => {
  test("redactText strips inline tokens, URL credentials, key=value secrets, and sensitive env values", () => {
    const env = {
      HOME: "/tmp/cosplay-home",
      ANTHROPIC_API_KEY: "sk-ant-secret-key-999999",
      CUSTOM_PASSWORD: "hunter2-very-secret",
      PLAIN_VAR: "visible-non-secret",
    };

    const input = [
      "Using Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature12345",
      "and Basic dXNlcjpwYXNz",
      "and https://alice:superpass123@github.com/org/private-skills.git",
      "and gh token ghp_1234567890abcdef123456",
      "and inline MY_API_KEY=raw-inline-secret",
      "and env leak sk-ant-secret-key-999999 plus hunter2-very-secret",
      "while keeping /tmp/cosplay-home and visible-non-secret intact",
    ].join(" ");

    const redacted = redactText(input, env);

    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("dXNlcjpwYXNz");
    expect(redacted).not.toContain("superpass123");
    expect(redacted).not.toContain("ghp_1234567890abcdef123456");
    expect(redacted).not.toContain("raw-inline-secret");
    expect(redacted).not.toContain("sk-ant-secret-key-999999");
    expect(redacted).not.toContain("hunter2-very-secret");
    expect(redacted).toContain(`https://${REDACTED}@github.com/org/private-skills.git`);
    expect(redacted).toContain("/tmp/cosplay-home");
    expect(redacted).toContain("visible-non-secret");
  });

  test("redactValue recursively redacts strings across nested objects and arrays", () => {
    const env = {
      OPENAI_API_KEY: "sk-proj-secret-abcdef123456",
    };
    const payload = {
      message: "Failed with sk-proj-secret-abcdef123456",
      nested: {
        items: ["ok", "Bearer tok-xyz-99999", "https://tok:pass@example.com/repo.git"],
        count: 3,
      },
    };

    const redacted = redactValue(payload, env);
    expect(redacted.message).toBe(`Failed with ${REDACTED}`);
    expect(redacted.nested.items[0]).toBe("ok");
    expect(redacted.nested.items[1]).toBe(`Bearer ${REDACTED}`);
    expect(redacted.nested.items[2]).toBe(`https://${REDACTED}@example.com/repo.git`);
    expect(redacted.nested.count).toBe(3);

    const envRedacted = redactEnv(env);
    expect(envRedacted.OPENAI_API_KEY).toBe(REDACTED);
  });

  test("buildRedactedEnvSummary includes Windows USERPROFILE, LOCALAPPDATA, and APPDATA keys", () => {
    const summary = buildRedactedEnvSummary({
      USERPROFILE: "C:\\Users\\Alice",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
      UserProfile: undefined,
      UNRELATED_VAR: "ignored",
      ANTHROPIC_API_KEY: "sk-ant-secret-99999999",
    });

    expect(summary.variables.USERPROFILE).toBe("C:\\Users\\Alice");
    expect(summary.variables.LOCALAPPDATA).toBe("C:\\Users\\Alice\\AppData\\Local");
    expect(summary.variables.APPDATA).toBe("C:\\Users\\Alice\\AppData\\Roaming");
    expect(summary.variables.UNRELATED_VAR).toBeUndefined();
    expect(summary.variables.ANTHROPIC_API_KEY).toBe(REDACTED);
    expect(summary.redactedKeys).toContain("ANTHROPIC_API_KEY");

    const mixedCase = buildRedactedEnvSummary({
      UserProfile: "C:\\Users\\Bob",
      LocalAppData: "C:\\Users\\Bob\\AppData\\Local",
      AppData: "C:\\Users\\Bob\\AppData\\Roaming",
    });
    expect(mixedCase.variables.UserProfile).toBe("C:\\Users\\Bob");
    expect(mixedCase.variables.LocalAppData).toBe("C:\\Users\\Bob\\AppData\\Local");
    expect(mixedCase.variables.AppData).toBe("C:\\Users\\Bob\\AppData\\Roaming");
  });

  test("redaction protects Windows USERPROFILE, LOCALAPPDATA, APPDATA, TEMP, TMP, and drive roots from being treated as secrets", () => {
    const env = {
      UserProfile: "C:\\Users\\Alice",
      LocalAppData: "C:\\Users\\Alice\\AppData\\Local",
      AppData: "C:\\Users\\Alice\\AppData\\Roaming",
      Temp: "C:\\Users\\Alice\\AppData\\Local\\Temp",
      TMP: "C:\\Temp\\Work",
      // Sensitive-named env vars pointing at standard directories or drive roots must NOT cause path redaction
      AUTH_HOME: "C:\\Users\\Alice",
      TOKEN_LOCAL_DIR: "C:\\Users\\Alice\\AppData\\Local",
      SECRET_APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
      CREDENTIAL_TEMP: "C:\\Users\\Alice\\AppData\\Local\\Temp",
      PASS_TMP: "C:\\Temp\\Work",
      SECRET_DRIVE: "C:\\",
      TOKEN_DRIVE_SLASH: "D:/",
      REAL_API_KEY: "real-secret-value-123456",
    };

    const text = [
      "profile=C:\\Users\\Alice",
      "local=C:\\Users\\Alice\\AppData\\Local",
      "roaming=C:\\Users\\Alice\\AppData\\Roaming",
      "temp=C:\\Users\\Alice\\AppData\\Local\\Temp",
      "tmp=C:\\Temp\\Work",
      "roots=C:\\ and D:/",
      "leak=real-secret-value-123456",
    ].join(" | ");

    const redacted = redactText(text, env);
    expect(redacted).toContain("profile=C:\\Users\\Alice");
    expect(redacted).toContain("local=C:\\Users\\Alice\\AppData\\Local");
    expect(redacted).toContain("roaming=C:\\Users\\Alice\\AppData\\Roaming");
    expect(redacted).toContain("temp=C:\\Users\\Alice\\AppData\\Local\\Temp");
    expect(redacted).toContain("tmp=C:\\Temp\\Work");
    expect(redacted).toContain("roots=C:\\ and D:/");
    expect(redacted).not.toContain("real-secret-value-123456");
    expect(redacted).toContain(`leak=${REDACTED}`);
  });
});

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-inspect-doctor-"): Promise<string> {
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

async function createSkillSource(root: string, name: string, description = "A test skill"): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\nUse this skill.\n`,
    "utf8",
  );
  return dir;
}

function makeStubAdapter(config: {
  id: string;
  displayName?: string;
  version?: string;
  installation?: HarnessInstallation | null;
  capabilities?: Capabilities;
  ambientSources?: AmbientSource[];
  dryRunDiagnostics?: Diagnostic[];
  onDryRun?: (ctx: DryRunValidationContext) => void;
}): HarnessAdapter {
  const version = config.version ?? "1.0.0";
  return {
    id: config.id,
    displayName: config.displayName,
    version,
    async detect(_env?: EnvMap): Promise<HarnessInstallation | null> {
      return config.installation === undefined
        ? { id: config.id, executable: `/usr/local/bin/${config.id}`, version: "2.3.4" }
        : config.installation;
    },
    async capabilities(_installation: HarnessInstallation, _env?: EnvMap): Promise<Capabilities> {
      return config.capabilities ?? { strictIsolation: true, notes: "Verified strict isolation" };
    },
    async validate(_context: LaunchContext): Promise<Diagnostic[]> {
      throw new Error("inspect must not call launch validate()");
    },
    async validateDryRun(context: DryRunValidationContext): Promise<Diagnostic[]> {
      config.onDryRun?.(context);
      return config.dryRunDiagnostics ?? [];
    },
    async inspectAmbient(_env: EnvMap, _projectRealPath?: string): Promise<AmbientSource[]> {
      return config.ambientSources ?? [];
    },
    async prepare(_context: LaunchContext): Promise<LaunchSpec> {
      throw new Error("inspect must NEVER call adapter.prepare()");
    },
    async cleanup(_session: SessionManifest): Promise<void> {
      throw new Error("inspect must NEVER call adapter.cleanup()");
    },
  };
}

describe("inspectSession (read-only resolution and diagnostics)", () => {
  test("resolves project alias, profile/harness provenance, ordered instructions, skills with origins, ambient sources, and makes zero writes", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");
    const projectDir = join(root, "allsight");
    const skillSourcesDir = join(root, "skill-sources");

    await mkdir(join(homeDir, ".cosplay", "profiles", "coding"), { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const env: EnvMap = {
      HOME: homeDir,
      XDG_DATA_HOME: xdgDataHome,
      ANTHROPIC_API_KEY: "sk-ant-live-secret-987654321",
      MY_CUSTOM_TOKEN: "tok-super-secret-value-111",
    };
    const paths = resolveCosplayPaths(env);

    const globalSkillSrc = await createSkillSource(skillSourcesDir, "grilling", "Global grilling skill");
    const profileSkillSrc = await createSkillSource(skillSourcesDir, "tdd", "Profile TDD skill");
    await importLocalSkill(globalSkillSrc, paths);
    await importLocalSkill(profileSkillSrc, paths);

    await writeFile(join(homeDir, ".cosplay", "AGENTS.md"), "# Common rules\nBe concise.\n", "utf8");
    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      [
        "schema_version: 1",
        "default_profile: coding",
        "default_harness: stub-ok",
        "skills:",
        "  - local/grilling",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
      [
        "schema_version: 1",
        "name: coding",
        "description: Engineering profile",
        "default_harness: stub-ok",
        "instructions: AGENTS.md",
        "skills:",
        "  - local/tdd",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "AGENTS.md"),
      "# Coding rules\nWrite tests first.\n",
      "utf8",
    );
    await writeFile(join(projectDir, "AGENTS.md"), "# Project native instructions\n", "utf8");

    await addProject({
      rawPath: projectDir,
      name: "allsight",
      defaultProfile: "coding",
      callerCwd: root,
      paths,
    });

    const beforeSnapshot = await snapshotTree(root);

    let receivedDryRun: DryRunValidationContext | undefined;
    const adapter = makeStubAdapter({
      id: "stub-ok",
      displayName: "Stub Harness",
      ambientSources: [
        {
          category: "user-skills",
          path: join(homeDir, ".agents", "skills"),
          status: "suppressed",
          entries: ["ambient-skill"],
          detail: "Suppressed via adapter manifest",
        },
      ],
      dryRunDiagnostics: [
        {
          severity: "info",
          code: "STUB_READY",
          message: "Checked with token tok-super-secret-value-111",
        },
      ],
      onDryRun: (ctx) => {
        receivedDryRun = ctx;
      },
    });

    const result = await inspectSession({
      projectPath: "allsight",
      nativeArgs: ["--model", "sonnet"],
      cwd: root,
      env,
      getAdapter: () => adapter,
    });

    const afterSnapshot = await snapshotTree(root);
    expect(afterSnapshot).toEqual(beforeSnapshot);

    expect(result.readyToLaunch).toBe(true);
    expect(result.project.kind).toBe("alias");
    expect(result.project.alias).toBe("allsight");
    expect(result.project.realPath).toBe(await realpath(projectDir));

    expect(result.profile.name).toBe("coding");
    expect(result.profile.source).toBe("project");
    expect(result.profile.sourceFile).toBe(paths.projectsFile);

    expect(result.harness.id).toBe("stub-ok");
    expect(result.harness.displayName).toBe("Stub Harness");
    expect(result.harness.source).toBe("profile");
    expect(result.harness.sourceFile).toBe(join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"));
    expect(result.harness.installed).toBe(true);
    expect(result.harness.installation?.version).toBe("2.3.4");
    expect(result.harness.isolationStatus).toBe("supported");

    expect(result.instructions.map((s) => s.kind)).toEqual(["common", "profile", "project-native"]);
    expect(result.instructions[0]?.managedBy).toBe("cosplay");
    expect(result.instructions[1]?.managedBy).toBe("cosplay");
    expect(result.instructions[2]?.managedBy).toBe("harness");
    for (const src of result.instructions) {
      expect(src.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    }

    expect(result.skills.map((s) => ({ id: s.id, origin: s.origin }))).toEqual([
      { id: "local/grilling", origin: "global" },
      { id: "local/tdd", origin: "profile" },
    ]);
    expect(result.skills[0]?.revision).toBeTruthy();
    expect(result.skills[0]?.integrity).toMatch(/^sha256:[a-f0-9]{64}$/);

    expect(result.ambientSources).toHaveLength(1);
    expect(result.ambientSources[0]?.status).toBe("suppressed");
    expect(receivedDryRun?.nativeArgs).toEqual(["--model", "sonnet"]);
    expect(receivedDryRun?.selectedSkillNames).toEqual(["grilling", "tdd"]);

    // Verify zero secret leakage anywhere in serialized output
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sk-ant-live-secret-987654321");
    expect(serialized).not.toContain("tok-super-secret-value-111");
    expect(result.env.variables.ANTHROPIC_API_KEY).toBe(REDACTED);
    expect(result.env.redactedKeys).toContain("ANTHROPIC_API_KEY");
    expect(result.env.redactedKeys).toContain("MY_CUSTOM_TOKEN");
    expect(result.diagnostics[0]?.message).toContain(REDACTED);
  });

  test("explicitly reports unsupported/unverified isolation, missing harness binary, and blocking ambient sources", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");
    const projectDir = join(root, "proj");

    await mkdir(join(homeDir, ".cosplay", "profiles", "dev"), { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: dev\ndefault_harness: test-harness\nskills: []\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "dev", "profile.yaml"),
      "schema_version: 1\nname: dev\nskills: []\n",
      "utf8",
    );

    const env: EnvMap = { HOME: homeDir, XDG_DATA_HOME: xdgDataHome };

    // 1. Unverified isolation
    const unverified = await inspectSession({
      projectPath: projectDir,
      env,
      getAdapter: () =>
        makeStubAdapter({
          id: "test-harness",
          capabilities: { strictIsolation: false, notes: "Strict isolation is unverified on Linux" },
        }),
    });
    expect(unverified.readyToLaunch).toBe(false);
    expect(unverified.harness.isolationStatus).toBe("unverified");
    expect(unverified.diagnostics.some((d) => d.code === "STRICT_ISOLATION_UNVERIFIED" && d.severity === "error")).toBe(
      true,
    );

    // 2. Unsupported isolation
    const unsupported = await inspectSession({
      projectPath: projectDir,
      env,
      getAdapter: () =>
        makeStubAdapter({
          id: "test-harness",
          capabilities: { strictIsolation: false, notes: "Harness lacks skill suppression flags" },
        }),
    });
    expect(unsupported.readyToLaunch).toBe(false);
    expect(unsupported.harness.isolationStatus).toBe("unsupported");
    expect(
      unsupported.diagnostics.some((d) => d.code === "STRICT_ISOLATION_UNSUPPORTED" && d.severity === "error"),
    ).toBe(true);

    // 3. Missing installation
    const missing = await inspectSession({
      projectPath: projectDir,
      env,
      getAdapter: () =>
        makeStubAdapter({
          id: "test-harness",
          installation: null,
        }),
    });
    expect(missing.readyToLaunch).toBe(false);
    expect(missing.harness.installed).toBe(false);
    expect(missing.harness.isolationStatus).toBe("unavailable");
    expect(missing.diagnostics.some((d) => d.code === "HARNESS_NOT_INSTALLED" && d.severity === "error")).toBe(true);

    // 4. Blocking ambient source
    const blocking = await inspectSession({
      projectPath: projectDir,
      env,
      getAdapter: () =>
        makeStubAdapter({
          id: "test-harness",
          ambientSources: [
            {
              category: "unmanaged-global-skills",
              path: join(homeDir, ".gemini", "skills"),
              status: "blocking",
              entries: ["leaked-skill"],
              detail: "Cannot suppress ~/.gemini/skills in strict mode",
              remediation: "Import and remove ~/.gemini/skills/leaked-skill",
            },
          ],
        }),
    });
    expect(blocking.readyToLaunch).toBe(false);
    expect(blocking.diagnostics.some((d) => d.code === "AMBIENT_SOURCE_BLOCKING" && d.severity === "error")).toBe(
      true,
    );
  });
});

describe("runDoctor (config, lockfile/registry, harness, ambient, and isolation checks)", () => {
  test("returns ok=true and exitCode=0 for healthy config, verified skills, and strict-isolation harness", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");
    const projectDir = join(root, "proj");
    const skillSourcesDir = join(root, "skill-sources");

    await mkdir(join(homeDir, ".cosplay", "profiles", "coding"), { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const env: EnvMap = {
      HOME: homeDir,
      XDG_DATA_HOME: xdgDataHome,
      OPENAI_API_KEY: "sk-proj-doctor-secret-123456",
    };
    const paths = resolveCosplayPaths(env);

    const skillSrc = await createSkillSource(skillSourcesDir, "tdd");
    await importLocalSkill(skillSrc, paths);

    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\ndefault_harness: stub-ok\nskills: []\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
      "schema_version: 1\nname: coding\ninstructions: AGENTS.md\nskills:\n  - local/tdd\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "AGENTS.md"),
      "# Coding\n",
      "utf8",
    );
    await addProject({
      rawPath: projectDir,
      name: "proj",
      defaultProfile: "coding",
      callerCwd: root,
      paths,
    });

    const adapter = makeStubAdapter({
      id: "stub-ok",
      displayName: "Stub OK",
      ambientSources: [
        {
          category: "user-skills",
          path: join(homeDir, ".agents", "skills"),
          status: "suppressed",
          detail: "Suppressed in strict mode",
        },
      ],
    });

    const result = await runDoctor({ env, adapters: [adapter] });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.summary.errors).toBe(0);
    expect(result.config.valid).toBe(true);
    expect(result.projects.valid).toBe(true);
    expect(result.projects.entries).toHaveLength(1);
    expect(result.projects.entries[0]?.exists).toBe(true);
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0]?.valid).toBe(true);
    expect(result.skills.valid).toBe(true);
    expect(result.skills.locked).toHaveLength(1);
    expect(result.skills.locked[0]?.status).toBe("ok");
    expect(result.harnesses).toHaveLength(1);
    expect(result.harnesses[0]?.isolationStatus).toBe("supported");

    // Redaction check
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sk-proj-doctor-secret-123456");
    expect(result.env.variables.OPENAI_API_KEY).toBe(REDACTED);
  });

  test("matches locked registry paths case-insensitively on Windows without false unreferenced warnings", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const dataDir = join(root, "data-dir");
    const skillSourcesDir = join(root, "skill-sources");

    await mkdir(join(homeDir, ".cosplay", "profiles", "coding"), { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const importEnv: EnvMap = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      COSPLAY_DATA_DIR: dataDir,
    };
    const paths = resolveCosplayPaths(importEnv);
    const skillSrc = await createSkillSource(skillSourcesDir, "tdd");
    await importLocalSkill(skillSrc, paths);

    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\nskills: []\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
      "schema_version: 1\nname: coding\nskills:\n  - local/tdd\n",
      "utf8",
    );

    const flippedDataDir =
      process.platform === "win32" && /^[A-Z]:/.test(dataDir)
        ? `${dataDir[0]!.toLowerCase()}${dataDir.slice(1)}`
        : dataDir;

    const result = await runDoctor({
      env: { HOME: homeDir, USERPROFILE: homeDir, COSPLAY_DATA_DIR: flippedDataDir },
      adapters: [],
    });
    expect(result.ok).toBe(true);
    expect(result.skills.unreferencedRegistryPaths).toEqual([]);
  });

  test("exits nonzero on invalid config, corrupted lockfile/registry digest mismatch, and missing referenced skill", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");
    const skillSourcesDir = join(root, "skill-sources");

    await mkdir(join(homeDir, ".cosplay", "profiles", "coding"), { recursive: true });
    await mkdir(join(homeDir, ".cosplay", "profiles", "broken"), { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });

    const env: EnvMap = { HOME: homeDir, XDG_DATA_HOME: xdgDataHome };
    const paths = resolveCosplayPaths(env);

    const skillSrc = await createSkillSource(skillSourcesDir, "tdd");
    const imported = await importLocalSkill(skillSrc, paths);

    // Tamper with registry skill to trigger digest mismatch
    await writeFile(join(imported.registryPath, "SKILL.md"), "---\nname: tdd\ndescription: tampered\n---\n# Tampered\n", "utf8");

    // Add an unreferenced registry entry
    const orphanDir = join(paths.registryDir, "local", "orphan", "rev-orphan-1");
    await mkdir(orphanDir, { recursive: true });
    await writeFile(join(orphanDir, "SKILL.md"), "---\nname: orphan\ndescription: unused\n---\n", "utf8");

    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\nskills: []\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
      "schema_version: 1\nname: coding\nskills:\n  - local/tdd\n  - local/does-not-exist\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "broken", "profile.yaml"),
      "schema_version: 1\nname: broken\nunknown_field: true\n",
      "utf8",
    );

    const result = await runDoctor({ env, adapters: [] });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.summary.errors).toBeGreaterThan(0);

    const codes = new Set(result.diagnostics.map((d) => d.code));
    expect(codes.has("PROFILE_INVALID")).toBe(true);
    expect(codes.has("REGISTRY_DIGEST_MISMATCH")).toBe(true);
    expect(codes.has("MISSING_LOCK_ENTRY")).toBe(true);
    expect(codes.has("REGISTRY_UNREFERENCED_ENTRY")).toBe(true);
    expect(result.skills.unreferencedRegistryPaths).toContain(orphanDir);
  });

  test("distinguishes blocking vs warning exit codes for unsupported isolation and ambient sources", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");

    await mkdir(join(homeDir, ".cosplay", "profiles", "coding"), { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });

    const env: EnvMap = {
      HOME: homeDir,
      XDG_DATA_HOME: xdgDataHome,
      LEAKY_TOKEN: "secret-ambient-token-xyz",
    };

    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\ndefault_harness: supported-harness\nskills: []\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
      "schema_version: 1\nname: coding\nskills: []\n",
      "utf8",
    );

    // Case 1: Unsupported harness NOT configured as default + unmanaged (non-blocking) ambient source -> warning only, exit 0
    const supportedAdapter = makeStubAdapter({
      id: "supported-harness",
      ambientSources: [
        {
          category: "global-mcp",
          path: join(homeDir, ".gemini", "config", "mcp_config.json"),
          status: "unmanaged",
          detail: "MCP config is out of v0.1 scope; token secret-ambient-token-xyz",
        },
      ],
    });
    const unsupportedAdapter = makeStubAdapter({
      id: "other-harness",
      capabilities: { strictIsolation: false, notes: "Strict isolation is unverified" },
    });

    const warnOnly = await runDoctor({
      env,
      adapters: [supportedAdapter, unsupportedAdapter],
    });
    expect(warnOnly.ok).toBe(true);
    expect(warnOnly.exitCode).toBe(0);
    expect(warnOnly.summary.warnings).toBeGreaterThanOrEqual(2);
    expect(warnOnly.harnesses.find((h) => h.id === "other-harness")?.isolationStatus).toBe("unverified");
    expect(JSON.stringify(warnOnly)).not.toContain("secret-ambient-token-xyz");

    // Case 2: Blocking ambient source on an installed adapter -> exit 1
    const blockingAdapter = makeStubAdapter({
      id: "supported-harness",
      ambientSources: [
        {
          category: "unmanaged-skills",
          path: join(homeDir, ".gemini", "skills"),
          status: "blocking",
          entries: ["bad-skill"],
          detail: "Cannot suppress ~/.gemini/skills",
          remediation: "Import and remove ~/.gemini/skills/bad-skill",
        },
      ],
    });
    const withBlocking = await runDoctor({ env, adapters: [blockingAdapter] });
    expect(withBlocking.ok).toBe(false);
    expect(withBlocking.exitCode).toBe(1);
    expect(
      withBlocking.diagnostics.some((d) => d.code === "AMBIENT_SOURCE_BLOCKING" && d.severity === "error"),
    ).toBe(true);

    // Case 3: Unsupported isolation when configured as default_harness -> exit 1
    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\ndefault_harness: other-harness\nskills: []\n",
      "utf8",
    );
    const defaultUnsupported = await runDoctor({ env, adapters: [unsupportedAdapter] });
    expect(defaultUnsupported.ok).toBe(false);
    expect(defaultUnsupported.exitCode).toBe(1);
    expect(
      defaultUnsupported.diagnostics.some(
        (d) => d.code === "HARNESS_ISOLATION_UNVERIFIED" && d.severity === "error",
      ),
    ).toBe(true);
  });
});

describe("additional inspect & doctor edge cases", () => {
  test("redactArgs redacts sensitive flag values and redactText preserves normal prose", () => {
    expect(
      redactArgs(["--model", "sonnet", "--api-key", "arbitrary-secret", "--token=xyz123"], {}),
    ).toEqual(["--model", "sonnet", "--api-key", REDACTED, `--token=${REDACTED}`]);

    const prose = "Missing token: please authenticate before running";
    expect(redactText(prose, {})).toBe(prose);

    expect(redactText('{"api_key": "raw-val"} OPENAI_API_KEY: another-val', {})).toBe(
      `{"api_key": "${REDACTED}"} OPENAI_API_KEY: ${REDACTED}`,
    );
  });

  test("inspectSession handles CLI overrides, global+profile origin, skill diagnostics, missing harness config, and credential URL redaction", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");
    const projectDir = join(root, "proj");
    const skillSrcDir = join(root, "skill-sources");

    await mkdir(join(homeDir, ".cosplay", "profiles", "coding"), { recursive: true });
    await mkdir(join(homeDir, ".cosplay", "profiles", "marketing"), { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const env: EnvMap = { HOME: homeDir, XDG_DATA_HOME: xdgDataHome };
    const paths = resolveCosplayPaths(env);

    const sharedSrc = await createSkillSource(skillSrcDir, "shared-skill");
    const imported = await importLocalSkill(sharedSrc, paths);

    // Put a credential-bearing URL into lockfile source to verify redaction
    await writeFile(
      paths.skillsLockFile,
      [
        "schema_version: 1",
        "skills:",
        "  local/shared-skill:",
        "    source: https://user:topsecretpass@github.com/org/private-skills.git",
        `    revision: ${imported.revision}`,
        `    integrity: ${imported.integrity}`,
        "",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      [
        "schema_version: 1",
        "default_profile: coding",
        "default_harness: stub-a",
        "skills:",
        "  - local/shared-skill",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
      [
        "schema_version: 1",
        "name: coding",
        "skills:",
        "  - local/shared-skill",
        "harnesses:",
        "  stub-b:",
        "    config: harnesses/missing.json",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "marketing", "profile.yaml"),
      [
        "schema_version: 1",
        "name: marketing",
        "skills:",
        "  - local/missing-skill",
        "",
      ].join("\n"),
      "utf8",
    );

    const before = await snapshotTree(root);

    // Override harness via CLI (-H stub-b) on explicit path; verify global+profile origin, URL redaction, missing harness config
    const res1 = await inspectSession({
      projectPath: projectDir,
      harness: "stub-b",
      nativeArgs: ["--setting-sources", "user", "--api-key", "raw-cli-secret"],
      env,
      getAdapter: (id) =>
        makeStubAdapter({
          id,
          dryRunDiagnostics: [
            {
              severity: "error",
              code: "RESERVED_PASSTHROUGH_FLAG",
              message: 'Reserved flag "--setting-sources" cannot be passed through',
            },
          ],
        }),
    });

    expect(res1.readyToLaunch).toBe(false);
    expect(res1.project.kind).toBe("path");
    expect(res1.profile.source).toBe("global");
    expect(res1.harness.source).toBe("cli");
    expect(res1.skills).toHaveLength(1);
    expect(res1.skills[0]?.origin).toBe("global+profile");
    expect(res1.skills[0]?.source).toBe(`https://${REDACTED}@github.com/org/private-skills.git`);
    expect(res1.nativeArgs).toEqual(["--setting-sources", "user", "--api-key", REDACTED]);
    expect(res1.diagnostics.some((d) => d.code === "HARNESS_CONFIG_MISSING")).toBe(true);
    expect(res1.diagnostics.some((d) => d.code === "RESERVED_PASSTHROUGH_FLAG")).toBe(true);
    expect(JSON.stringify(res1)).not.toContain("topsecretpass");
    expect(JSON.stringify(res1)).not.toContain("raw-cli-secret");

    // Override profile via CLI (-p marketing) where a skill is missing -> diagnostic instead of crash
    const res2 = await inspectSession({
      projectPath: projectDir,
      profile: "marketing",
      env,
      getAdapter: (id) => makeStubAdapter({ id }),
    });
    expect(res2.readyToLaunch).toBe(false);
    expect(res2.profile.source).toBe("cli");
    expect(res2.harness.source).toBe("global");
    expect(res2.diagnostics.some((d) => d.code === "MISSING_LOCK_ENTRY" && d.severity === "error")).toBe(
      true,
    );

    const after = await snapshotTree(root);
    expect(after).toEqual(before);
  });

  test("runDoctor checks missing project paths, invalid projects/lockfile YAML, missing default_profile, unknown default_harness, and makes zero writes", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");

    await mkdir(join(homeDir, ".cosplay", "profiles", "coding"), { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });

    const env: EnvMap = { HOME: homeDir, XDG_DATA_HOME: xdgDataHome };

    // Case A: missing registered project path & uninstalled default harness -> warnings only, exit 0
    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\ndefault_harness: missing-bin\nskills: []\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
      "schema_version: 1\nname: coding\nskills: []\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "projects.yaml"),
      `schema_version: 1\nprojects:\n  ghost:\n    path: ${join(root, "does-not-exist")}\n`,
      "utf8",
    );

    const before = await snapshotTree(root);
    const missingBinAdapter = makeStubAdapter({ id: "missing-bin", installation: null });
    const warnRes = await runDoctor({ env, adapters: [missingBinAdapter] });
    const after = await snapshotTree(root);

    expect(after).toEqual(before);
    expect(warnRes.ok).toBe(true);
    expect(warnRes.exitCode).toBe(0);
    expect(warnRes.diagnostics.some((d) => d.code === "PROJECT_PATH_MISSING" && d.severity === "warning")).toBe(
      true,
    );
    expect(
      warnRes.diagnostics.some((d) => d.code === "DEFAULT_HARNESS_NOT_INSTALLED" && d.severity === "warning"),
    ).toBe(true);

    // Case B: missing default_profile, unknown default_harness, corrupted lockfile & projects.yaml -> exit 1
    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: nonexistent\ndefault_harness: unknown-harness\nskills: []\n",
      "utf8",
    );
    await writeFile(join(homeDir, ".cosplay", "projects.yaml"), "schema_version: 999\n", "utf8");
    await writeFile(join(homeDir, ".cosplay", "skills.lock.yaml"), "not: [valid: yaml\n", "utf8");

    const brokenRes = await runDoctor({ env, adapters: [] });
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.exitCode).toBe(1);
    const codes = new Set(brokenRes.diagnostics.map((d) => d.code));
    expect(codes.has("DEFAULT_PROFILE_MISSING")).toBe(true);
    expect(codes.has("DEFAULT_HARNESS_UNKNOWN")).toBe(true);
    expect(codes.has("PROJECTS_CONFIG_INVALID")).toBe(true);
    expect(codes.has("LOCKFILE_INVALID")).toBe(true);
  });
});

describe("per-OS empirical verification status and unverified-OS warnings", () => {
  test("claude and agy adapters report macOS and Windows verified (Linux unverified) while fake is verified on all OSes", async () => {
    const claude = new ClaudeCodeAdapter();
    const agy = new AntigravityAdapter();
    const fake = new FakeHarnessAdapter();

    const claudeCaps = await claude.capabilities({
      id: "claude",
      executable: "/bin/claude",
      version: "2.1.337",
    });
    const agyCaps = await agy.capabilities({
      id: "agy",
      executable: "/bin/agy",
      version: "1.5.25",
    });
    const fakeCaps = await fake.capabilities({
      id: "fake",
      executable: process.execPath,
      version: "0.1.0",
    });

    const expectedCurrentVerified =
      process.platform === "darwin" || process.platform === "win32";

    expect(claudeCaps.strictIsolation).toBe(true);
    expect(claudeCaps.verifiedPlatforms).toEqual(["darwin", "win32"]);
    expect(resolvePlatformVerification("claude", claudeCaps)?.platform).toBe(process.platform);
    expect(resolvePlatformVerification("claude", claudeCaps)?.status).toBe(
      expectedCurrentVerified ? "verified" : "unverified",
    );
    expect(resolvePlatformVerification("claude", claudeCaps, "darwin")?.status).toBe("verified");
    expect(resolvePlatformVerification("claude", claudeCaps, "win32")?.status).toBe("verified");
    expect(resolvePlatformVerification("claude", claudeCaps, "linux")?.status).toBe("unverified");
    expect(resolvePlatformVerification("claude", claudeCaps, "linux")?.warning).toContain(
      "unverified on Linux",
    );

    expect(agyCaps.strictIsolation).toBe(true);
    expect(agyCaps.verifiedPlatforms).toEqual(["darwin", "win32"]);
    expect(resolvePlatformVerification("agy", agyCaps)?.platform).toBe(process.platform);
    expect(resolvePlatformVerification("agy", agyCaps)?.status).toBe(
      expectedCurrentVerified ? "verified" : "unverified",
    );
    expect(resolvePlatformVerification("agy", agyCaps, "darwin")?.status).toBe("verified");
    expect(resolvePlatformVerification("agy", agyCaps, "win32")?.status).toBe("verified");
    expect(resolvePlatformVerification("agy", agyCaps, "linux")?.status).toBe("unverified");
    expect(resolvePlatformVerification("agy", agyCaps, "linux")?.warning).toContain(
      "unverified on Linux",
    );

    expect(fakeCaps.strictIsolation).toBe(true);
    expect(fakeCaps.verifiedPlatforms).toContain("darwin");
    expect(fakeCaps.verifiedPlatforms).toContain("linux");
    expect(fakeCaps.verifiedPlatforms).toContain("win32");
    expect(resolvePlatformVerification("fake", fakeCaps)?.status).toBe("verified");
  });

  test("harness list, inspect, and doctor emit unverified on <os> warnings on unverified OSes without blocking launch, and stay quiet on verified OSes", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    const projectDir = join(root, "proj");

    await mkdir(join(homeDir, ".cosplay", "profiles", "coding"), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\ndefault_harness: claude\nskills: []\n",
      "utf8",
    );
    await writeFile(
      join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
      "schema_version: 1\nname: coding\nskills: []\n",
      "utf8",
    );

    const env: EnvMap = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      COSPLAY_DATA_DIR: dataDir,
    };

    const macOnlyAdapter = makeStubAdapter({
      id: "claude",
      displayName: "Claude Code",
      capabilities: {
        strictIsolation: true,
        verifiedPlatforms: ["darwin"],
        notes: "Strict isolation via --setting-sources project,local.",
      },
    });

    // 1. harness list: verified on darwin, unverified on linux & win32
    const listedDarwin = await inspectHarnessAdapter(macOnlyAdapter, env, { platform: "darwin" });
    expect(listedDarwin.platformVerification?.status).toBe("verified");
    expect(listedDarwin.warning).toBeNull();
    expect(formatHarnessList([listedDarwin])).not.toContain("unverified on");

    const listedLinux = await inspectHarnessAdapter(macOnlyAdapter, env, { platform: "linux" });
    expect(listedLinux.platformVerification?.status).toBe("unverified");
    expect(listedLinux.platformVerification?.platform).toBe("linux");
    expect(listedLinux.warning).toContain("unverified on Linux");
    expect(formatHarnessList([listedLinux])).toContain("unverified on Linux");

    const listedWin = await inspectHarnessAdapter(macOnlyAdapter, env, { platform: "win32" });
    expect(listedWin.platformVerification?.status).toBe("unverified");
    expect(listedWin.platformVerification?.platform).toBe("win32");
    expect(listedWin.warning).toContain("unverified on Windows");
    expect(formatHarnessList([listedWin])).toContain("unverified on Windows");

    // 2. inspect: verified on darwin, warning-only (readyToLaunch=true) on linux & win32
    const inspectDarwin = await inspectSession({
      projectPath: projectDir,
      env,
      platform: "darwin",
      getAdapter: () => macOnlyAdapter,
    });
    expect(inspectDarwin.readyToLaunch).toBe(true);
    expect(inspectDarwin.harness.isolationStatus).toBe("supported");
    expect(inspectDarwin.harness.platformVerification?.status).toBe("verified");
    expect(
      inspectDarwin.diagnostics.some((d) => d.code === "HARNESS_PLATFORM_UNVERIFIED"),
    ).toBe(false);
    expect(formatInspectHuman(inspectDarwin)).not.toContain("unverified on");

    for (const [platform, label] of [
      ["linux", "Linux"],
      ["win32", "Windows"],
    ] as const) {
      const inspectUnverified = await inspectSession({
        projectPath: projectDir,
        env,
        platform,
        getAdapter: () => macOnlyAdapter,
      });
      expect(inspectUnverified.readyToLaunch).toBe(true);
      expect(inspectUnverified.harness.isolationStatus).toBe("supported");
      expect(inspectUnverified.harness.platformVerification?.status).toBe("unverified");
      expect(inspectUnverified.harness.platformVerification?.platform).toBe(platform);
      const warnDiag = inspectUnverified.diagnostics.find(
        (d) => d.code === "HARNESS_PLATFORM_UNVERIFIED",
      );
      expect(warnDiag?.severity).toBe("warning");
      expect(warnDiag?.message).toContain(`unverified on ${label}`);
      const human = formatInspectHuman(inspectUnverified);
      expect(human).toContain(`unverified on ${label}`);
      expect(human).toContain("Status: ready to launch");
    }

    // 3. inspect on unverified OS STILL fails closed on blocking ambient sources
    const blockingAdapter = makeStubAdapter({
      id: "claude",
      displayName: "Claude Code",
      capabilities: { strictIsolation: true, verifiedPlatforms: ["darwin"] },
      ambientSources: [
        {
          category: "orca-hook-plugin",
          path: join(root, "leaky"),
          status: "blocking",
          detail: "Plugin contains skills/",
        },
      ],
    });
    const inspectBlocked = await inspectSession({
      projectPath: projectDir,
      env,
      platform: "linux",
      getAdapter: () => blockingAdapter,
    });
    expect(inspectBlocked.readyToLaunch).toBe(false);
    expect(
      inspectBlocked.diagnostics.some(
        (d) => d.code === "HARNESS_PLATFORM_UNVERIFIED" && d.severity === "warning",
      ),
    ).toBe(true);
    expect(
      inspectBlocked.diagnostics.some(
        (d) => d.code === "AMBIENT_SOURCE_BLOCKING" && d.severity === "error",
      ),
    ).toBe(true);

    // 4. doctor: verified on darwin (0 platform warnings), warning-only (ok=true, exitCode=0) on linux & win32
    const doctorDarwin = await runDoctor({
      env,
      adapters: [macOnlyAdapter],
      platform: "darwin",
    });
    expect(doctorDarwin.ok).toBe(true);
    expect(doctorDarwin.exitCode).toBe(0);
    expect(doctorDarwin.harnesses[0]?.platformVerification?.status).toBe("verified");
    expect(
      doctorDarwin.diagnostics.some((d) => d.code === "HARNESS_PLATFORM_UNVERIFIED"),
    ).toBe(false);
    expect(formatDoctorHuman(doctorDarwin)).not.toContain("unverified on");

    for (const [platform, label] of [
      ["linux", "Linux"],
      ["win32", "Windows"],
    ] as const) {
      const doctorUnverified = await runDoctor({
        env,
        adapters: [macOnlyAdapter],
        platform,
      });
      expect(doctorUnverified.ok).toBe(true);
      expect(doctorUnverified.exitCode).toBe(0);
      expect(doctorUnverified.harnesses[0]?.platformVerification?.status).toBe("unverified");
      const warnDiag = doctorUnverified.diagnostics.find(
        (d) => d.code === "HARNESS_PLATFORM_UNVERIFIED",
      );
      expect(warnDiag?.severity).toBe("warning");
      expect(warnDiag?.scope).toBe("harnesses");
      expect(warnDiag?.subject).toBe("claude");
      expect(warnDiag?.message).toContain(`unverified on ${label}`);
      const human = formatDoctorHuman(doctorUnverified);
      expect(human).toContain(`unverified on ${label}`);
    }
  });
});
