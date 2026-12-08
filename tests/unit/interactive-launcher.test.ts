import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInteractiveLauncher, formatLaunchPreview } from "../../src/cli/interactive.ts";
import type { PromptAdapter, PromptOption } from "../../src/cli/prompts.ts";
import { initCosplayConfig } from "../../src/commands/init.ts";
import { createProfile } from "../../src/commands/profile.ts";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import { addProject } from "../../src/projects/registry.ts";
import { runSession, type RunSessionOptions } from "../../src/runtime/launch.ts";
import { enableSkill } from "../../src/skills/enable.ts";
import { importLocalSkill } from "../../src/skills/import.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-launcher-unit-"): Promise<string> {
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

const CANCEL = Symbol("cancel");

interface RecordedSelect {
  message: string;
  initialValue?: string;
  options: readonly PromptOption<string>[];
}

function createScriptedPrompts(steps: {
  selects?: Array<string | symbol>;
  confirms?: Array<boolean | symbol>;
}) {
  const selects = [...(steps.selects ?? [])];
  const confirms = [...(steps.confirms ?? [])];
  const calls: string[] = [];
  const notes: Array<{ title?: string; message: string }> = [];
  const recordedSelects: RecordedSelect[] = [];
  const errors: string[] = [];

  const prompts: PromptAdapter = {
    intro(title) {
      calls.push(`intro:${title}`);
    },
    note(message, title) {
      calls.push(`note:${title ?? ""}`);
      notes.push({ title, message });
    },
    cancel(msg) {
      calls.push(`cancel:${msg}`);
    },
    logError(msg) {
      calls.push(`error:${msg}`);
      errors.push(msg);
    },
    async select<T extends string>(opts: {
      message: string;
      options: readonly PromptOption<T>[];
      initialValue?: T;
    }) {
      calls.push(`select:${opts.message}`);
      recordedSelects.push({
        message: opts.message,
        initialValue: opts.initialValue,
        options: opts.options,
      });
      if (selects.length === 0) {
        throw new Error(`Unexpected select prompt: ${opts.message}`);
      }
      return selects.shift()! as T | symbol;
    },
    async multiselect<T extends string>(_opts: {
      message: string;
      options: readonly PromptOption<T>[];
      initialValues?: readonly T[];
      required?: boolean;
    }): Promise<T[] | symbol> {
      throw new Error("Unexpected multiselect in launcher");
    },
    async confirm(opts) {
      calls.push(`confirm:${opts.message}`);
      if (confirms.length === 0) {
        throw new Error(`Unexpected confirm prompt: ${opts.message}`);
      }
      return confirms.shift()!;
    },
    isCancel(val: unknown): val is symbol {
      return val === CANCEL;
    },
  };

  return { prompts, calls, notes, recordedSelects, errors };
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

async function setupFixture() {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const binDir = join(root, "bin");
  const projectA = join(root, "proj-a");
  const projectB = join(root, "proj-b");
  const skillSrc = join(root, "skill-src", "tdd");

  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  await mkdir(projectA, { recursive: true });
  await mkdir(projectB, { recursive: true });
  await mkdir(skillSrc, { recursive: true });
  await writeFile(
    join(skillSrc, "SKILL.md"),
    "---\nname: tdd\ndescription: TDD workflow\n---\n# TDD\n",
    "utf8",
  );

  const claudeBin = await createClaudeShim(binDir);
  const env: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: homeDir,
    XDG_DATA_HOME: xdgDataHome,
    COSPLAY_CLAUDE_BIN: claudeBin,
  };

  const paths = resolveCosplayPaths(env, homeDir);
  await initCosplayConfig(paths);
  await writeFile(
    paths.cosplayFile,
    "schema_version: 1\ndefault_profile: coding\ndefault_harness: agy\nskills: []\n",
    "utf8",
  );

  await createProfile({ name: "coding", defaultHarness: "claude", paths });
  await createProfile({ name: "marketing", paths });
  await importLocalSkill(skillSrc, paths);
  await enableSkill("local/tdd", "coding", paths);

  await addProject({
    rawPath: projectA,
    name: "proj-a",
    defaultProfile: "marketing",
    defaultHarness: "claude",
    callerCwd: root,
    paths,
  });

  return {
    root,
    homeDir,
    xdgDataHome,
    projectA,
    projectAReal: await realpath(projectA),
    projectB,
    projectBReal: await realpath(projectB),
    paths,
    env,
  };
}

function normalizeSessionPaths(args: readonly string[]): string[] {
  return args.map((arg) =>
    arg.replace(/\/sessions\/[^/]+\/runtime\//, "/sessions/<session>/runtime/"),
  );
}

describe("interactive launcher", () => {
  test("non-TTY returns non-tty exitCode 1 and never prompts or writes", async () => {
    const fx = await setupFixture();
    const { prompts, calls } = createScriptedPrompts({});

    const res = await runInteractiveLauncher({
      cwd: fx.projectA,
      env: fx.env,
      isTTY: false,
      prompts,
    });

    expect(res).toEqual({ outcome: "non-tty", exitCode: 1 });
    expect(calls).toEqual([]);
    expect(await readdir(fx.paths.sessionsDir).catch(() => [])).toEqual([]);
  });

  test("preselects project, profile, and harness using normal precedence and launches identical spec to `run`", async () => {
    const fx = await setupFixture();
    const interactiveRecord = join(fx.root, "interactive-claude.json");
    const runRecord = join(fx.root, "run-claude.json");

    // In proj-a (registered as alias "proj-a" with default_profile: marketing, default_harness: claude):
    // Select preselected alias "alias:proj-a", override profile to "coding", keep "claude", confirm true.
    const { prompts, recordedSelects, notes } = createScriptedPrompts({
      selects: ["alias:proj-a", "coding", "claude"],
      confirms: [true],
    });

    let capturedLaunchOpts: RunSessionOptions | undefined;
    const launcherRes = await runInteractiveLauncher({
      cwd: fx.projectA,
      env: { ...fx.env, TEST_CLAUDE_RECORD: interactiveRecord },
      isTTY: true,
      prompts,
      onLaunch: async (opts) => {
        capturedLaunchOpts = opts;
        return runSession(opts);
      },
    });

    expect(launcherRes.outcome).toBe("launched");
    expect(launcherRes.exitCode).toBe(0);
    expect(capturedLaunchOpts).toMatchObject({
      projectPath: "proj-a",
      profile: "coding",
      harness: "claude",
      nativeArgs: [],
    });

    // Verify preselection precedence on the 3 select prompts
    expect(recordedSelects[0]?.initialValue).toBe("alias:proj-a");
    expect(recordedSelects[1]?.initialValue).toBe("marketing"); // project default > global default
    expect(recordedSelects[2]?.initialValue).toBe("claude"); // project default > profile/global

    // Preview note shown before launch includes resolved skills
    expect(notes.length).toBe(1);
    expect(notes[0]?.message).toContain("local/tdd");

    // Compare launch spec recorded by claude shim against equivalent `runSession`
    await runSession({
      projectPath: "proj-a",
      profile: "coding",
      harness: "claude",
      cwd: fx.projectA,
      env: { ...fx.env, TEST_CLAUDE_RECORD: runRecord },
    });

    const interactiveSpec = JSON.parse(await readFile(interactiveRecord, "utf8")) as {
      args: string[];
      cwd: string;
    };
    const runSpec = JSON.parse(await readFile(runRecord, "utf8")) as {
      args: string[];
      cwd: string;
    };

    expect(interactiveSpec.cwd).toBe(fx.projectAReal);
    expect(interactiveSpec.cwd).toBe(runSpec.cwd);
    expect(normalizeSessionPaths(interactiveSpec.args)).toEqual(normalizeSessionPaths(runSpec.args));
  });

  test("uses profile default_harness and global default_profile when launching cwd (unregistered project)", async () => {
    const fx = await setupFixture();
    // In unregistered projectB: cwd is preselected ("__cwd__"), global default_profile is "coding",
    // and profile "coding" has default_harness "claude" (overrides global "agy").
    const { prompts, recordedSelects } = createScriptedPrompts({
      selects: ["__cwd__", "coding", "claude"],
      confirms: [false],
    });

    const res = await runInteractiveLauncher({
      cwd: fx.projectB,
      env: fx.env,
      isTTY: true,
      prompts,
    });

    expect(res).toEqual({ outcome: "cancelled", exitCode: 0 });
    expect(recordedSelects[0]?.initialValue).toBe("__cwd__");
    expect(recordedSelects[1]?.initialValue).toBe("coding");
    expect(recordedSelects[2]?.initialValue).toBe("claude");
  });

  test("skips an invalid profile with a note instead of refusing to start", async () => {
    const fx = await setupFixture();
    await createProfile({ name: "broken", paths: fx.paths });
    await writeFile(join(fx.paths.profilesDir, "broken", "profile.yaml"), "schema_version: [\n", "utf8");

    const { prompts, notes, recordedSelects } = createScriptedPrompts({
      selects: ["__cwd__", "coding", "claude"],
      confirms: [false],
    });
    const res = await runInteractiveLauncher({ cwd: fx.projectB, env: fx.env, isTTY: true, prompts });

    expect(res).toEqual({ outcome: "cancelled", exitCode: 0 });
    expect(notes[0]?.title).toBe("Skipped 1 invalid profile(s)");
    expect(notes[0]?.message).toContain("broken:");
    expect(recordedSelects[1]?.options.map((o) => o.value)).toEqual(["coding", "marketing"]);
  });

  test("cancelling at any prompt exits cleanly (exitCode 0) with zero writes", async () => {
    const fx = await setupFixture();
    const cancelScripts = [
      { selects: [CANCEL] },
      { selects: ["__cwd__", CANCEL] },
      { selects: ["__cwd__", "coding", CANCEL] },
      { selects: ["__cwd__", "coding", "claude"], confirms: [CANCEL] },
      { selects: ["__cwd__", "coding", "claude"], confirms: [false] },
    ];

    for (const script of cancelScripts) {
      const { prompts } = createScriptedPrompts(script);
      const res = await runInteractiveLauncher({
        cwd: fx.projectB,
        env: fx.env,
        isTTY: true,
        prompts,
      });
      expect(res).toEqual({ outcome: "cancelled", exitCode: 0 });
    }

    expect(await readdir(fx.paths.sessionsDir).catch(() => [])).toEqual([]);
    expect(await readdir(fx.paths.environmentsDir).catch(() => [])).toEqual([]);
  });

  test("shows warnings before confirm step and still allows launch on confirmation", async () => {
    const fx = await setupFixture();
    // Claude Code warns when projectRealPath is under /tmp/claude-* or /private/tmp/claude-*,
    // and always includes unmanaged ~/.claude.json as unmanaged ambient source.
    // Let's trigger a real warning by using a project path under /tmp/claude-test-launcher or an env warning.
    const warnProject = join(fx.root, "claude-warn-proj");
    await mkdir(warnProject, { recursive: true });
    // Trigger CLAUDE_TMPDIR / /tmp/claude-* warning via inspectFn or real path; using a fake warning in inspectFn
    // also tests formatting, and let's verify formatLaunchPreview directly + real inspectSession warnings.
    const preview = formatLaunchPreview({
      readyToLaunch: true,
      project: { target: ".", kind: "path", realPath: fx.projectBReal },
      profile: {
        name: "coding",
        source: "cli",
        reason: "selected",
        profileFile: join(fx.paths.profilesDir, "coding", "profile.yaml"),
      },
      harness: {
        id: "claude",
        displayName: "Claude Code",
        adapterVersion: "0.1.0",
        source: "cli",
        reason: "selected",
        installed: true,
        installation: { id: "claude", executable: "/bin/claude", version: "2.1.337" },
        capabilities: { strictIsolation: true },
        isolationStatus: "supported",
      },
      instructions: [],
      skills: [
        {
          id: "local/tdd",
          package: "local",
          visibleName: "tdd",
          frontmatterName: "tdd",
          revision: "abc123def456",
          integrity: "sha256:0000",
          origin: "profile",
          source: "/tmp/tdd",
          registryPath: "/tmp/reg/tdd",
        },
      ],
      ambientSources: [],
      nativeArgs: [],
      diagnostics: [
        {
          severity: "warning",
          code: "TEST_WARN",
          message: "Unmanaged ambient warning before launch.",
          remediation: "Review ambient setting.",
        },
      ],
      env: { variables: {}, redactedKeys: [] },
    });
    expect(preview).toContain("local/tdd");
    expect(preview).toContain("TEST_WARN");
    expect(preview).toContain("Unmanaged ambient warning before launch.");

    const { prompts, calls, notes } = createScriptedPrompts({
      selects: ["__cwd__", "coding", "claude"],
      confirms: [true],
    });

    const res = await runInteractiveLauncher({
      cwd: warnProject,
      env: fx.env,
      isTTY: true,
      prompts,
      inspectFn: async () => ({
        readyToLaunch: true,
        project: { target: ".", kind: "path", realPath: warnProject },
        profile: {
          name: "coding",
          source: "cli",
          reason: "selected",
          profileFile: join(fx.paths.profilesDir, "coding", "profile.yaml"),
        },
        harness: {
          id: "claude",
          displayName: "Claude Code",
          adapterVersion: "0.1.0",
          source: "cli",
          reason: "selected",
          installed: true,
          installation: { id: "claude", executable: "/bin/claude", version: "2.1.337" },
          capabilities: { strictIsolation: true },
          isolationStatus: "supported",
        },
        instructions: [],
        skills: [],
        ambientSources: [],
        nativeArgs: [],
        diagnostics: [
          {
            severity: "warning",
            code: "TEST_WARN",
            message: "Warning shown before confirm.",
          },
        ],
        env: { variables: {}, redactedKeys: [] },
      }),
      onLaunch: async (opts) => ({
        exitCode: 0,
        manifest: {
          schema_version: 1,
          session_id: "s1",
          started_at: new Date().toISOString(),
          status: "completed",
          exit_code: 0,
          profile: opts.profile ?? "coding",
          profile_snapshot_hash: "sha256:0",
          project_real_path: warnProject,
          harness_id: opts.harness ?? "claude",
          harness_version: "2.1.337",
          adapter_version: "0.1.0",
          environment_path: "/tmp/env",
          environment_cache_key: "sha256:0",
          skills: [],
          runtime_path: "/tmp/rt",
        },
      }),
    });

    expect(res.outcome).toBe("launched");
    const noteIdx = calls.findIndex((c) => c.startsWith("note:"));
    const confirmIdx = calls.findIndex((c) => c.startsWith("confirm:"));
    expect(noteIdx).toBeGreaterThan(-1);
    expect(confirmIdx).toBeGreaterThan(noteIdx);
    expect(notes[0]?.message).toContain("Warning shown before confirm.");
  });

  test("resolution errors are shown before confirm, block launch, and make zero writes", async () => {
    const fx = await setupFixture();
    // Break profile by adding a missing skill
    await writeFile(
      join(fx.paths.profilesDir, "coding", "profile.yaml"),
      "schema_version: 1\nname: coding\ndefault_harness: claude\ninstructions: AGENTS.md\nskills:\n  - local/missing-skill\n",
      "utf8",
    );

    // Notice confirms: [] — confirm MUST NOT even be called when readyToLaunch is false
    const { prompts, notes, errors } = createScriptedPrompts({
      selects: ["__cwd__", "coding", "claude"],
      confirms: [],
    });

    const res = await runInteractiveLauncher({
      cwd: fx.projectB,
      env: fx.env,
      isTTY: true,
      prompts,
    });

    expect(res.outcome).toBe("blocked");
    expect(res.exitCode).toBe(1);
    expect(notes.length).toBe(1);
    expect(notes[0]?.message).toContain("local/missing-skill");
    expect(notes[0]?.message).toContain("MISSING_LOCK_ENTRY");
    expect(errors.length).toBeGreaterThan(0);
    expect(await readdir(fx.paths.sessionsDir).catch(() => [])).toEqual([]);
    expect(await readdir(fx.paths.environmentsDir).catch(() => [])).toEqual([]);
  });
});
