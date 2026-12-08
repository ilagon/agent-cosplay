import { afterEach, describe, expect, test } from "bun:test";
import { chmod, cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createDirectoryLink,
  createExecutableShim,
  makeTempDirWithCleanup,
  runCliSubprocess,
} from "../helpers/process.ts";

const IS_WINDOWS = process.platform === "win32";
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-cli-t16-"): Promise<string> {
  return makeTempDirWithCleanup(tempDirs, prefix);
}

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return runCliSubprocess(args, options);
}

async function makeHomeEnv() {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });

  return {
    root,
    homeDir,
    xdgDataHome,
    cosplayDir: join(homeDir, ".cosplay"),
    env: buildIsolatedEnv({
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_DATA_HOME: xdgDataHome,
    }),
  };
}

async function createSkillDir(
  parentDir: string,
  folderName: string,
  opts?: { name?: string; description?: string; withScript?: boolean },
): Promise<string> {
  const dir = join(parentDir, folderName);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    [
      "---",
      `name: ${opts?.name ?? folderName}`,
      `description: ${opts?.description ?? `Skill ${folderName}`}`,
      "---",
      "",
      `# ${opts?.name ?? folderName}\n`,
    ].join("\n"),
    "utf8",
  );
  if (opts?.withScript) {
    await mkdir(join(dir, "scripts"), { recursive: true });
    const scriptPath = join(dir, "scripts", "run.sh");
    await writeFile(scriptPath, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(scriptPath, 0o755);
  }
  return dir;
}

describe("cosplay skill import --global CLI", () => {
  test("skill import --help documents --global and rejects invalid argument combinations", async () => {
    const helpRes = await runCli(["skill", "import", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("--global");
    expect(helpRes.stdout).toContain("--json");

    const fx = await makeHomeEnv();
    const neitherRes = await runCli(["skill", "import"], { env: fx.env });
    expect(neitherRes.exitCode).toBe(1);
    expect(neitherRes.stderr).toContain("--global");

    const bothRes = await runCli(["skill", "import", "/tmp/some-path", "--global"], {
      env: fx.env,
    });
    expect(bothRes.exitCode).toBe(1);
    expect(bothRes.stderr).toContain("--global");
  });

  test("imports ~/.agents/skills with package grouping, prints removal report (--json and human), warns on missing lockfile, and preserves source files byte-for-byte", async () => {
    const fx = await makeHomeEnv();
    const agentsDir = join(fx.homeDir, ".agents");
    const agentsSkillsDir = join(agentsDir, "skills");
    const tddDir = await createSkillDir(agentsSkillsDir, "tdd", { withScript: true });
    const orcaDir = await createSkillDir(agentsSkillsDir, "orca-cli");
    const localDir = await createSkillDir(agentsSkillsDir, "my-notes");

    const lockPath = join(agentsDir, ".skill-lock.json");
    const lockContent = JSON.stringify(
      {
        version: 3,
        skills: {
          tdd: { source: "mattpocock/skills", sourceType: "github" },
          "orca-cli": { source: "stablyai/orca", sourceType: "github" },
        },
      },
      null,
      2,
    );
    await writeFile(lockPath, lockContent, "utf8");

    // Human run
    const humanRes = await runCli(["skill", "import", "--global"], { env: fx.env });
    expect(humanRes.exitCode).toBe(0);
    expect(humanRes.stderr).toBe("");
    expect(humanRes.stdout).toContain("scripts/run.sh");
    expect(humanRes.stdout).toContain("mattpocock/skills/tdd");
    expect(humanRes.stdout).toContain("stablyai/orca/orca-cli");
    expect(humanRes.stdout).toContain("local/my-notes");
    expect(humanRes.stdout).toContain(tddDir);
    expect(humanRes.stdout).toContain(orcaDir);
    expect(humanRes.stdout).toContain(localDir);
    expect(humanRes.stdout).toMatch(/safe to remove|never deletes/i);

    // Non-destructive verification
    expect(await readFile(lockPath, "utf8")).toBe(lockContent);
    expect(await readFile(join(tddDir, "SKILL.md"), "utf8")).toContain("name: tdd");

    // Idempotent re-run with --json
    const rerunJson = await runCli(["skill", "import", "--global", "--json"], { env: fx.env });
    expect(rerunJson.exitCode).toBe(0);
    expect(rerunJson.stderr).toBe("");
    const parsedRerun = JSON.parse(rerunJson.stdout) as {
      skill_lock_loaded: boolean;
      summary: { total: number; imported: number; updated: number; skipped: number };
      removal_report: Array<{ folder: string; id: string; package: string; status: string }>;
    };
    expect(parsedRerun.skill_lock_loaded).toBe(true);
    expect(parsedRerun.summary).toEqual({ total: 3, imported: 0, updated: 0, skipped: 3 });
    expect(parsedRerun.removal_report).toEqual([
      { folder: localDir, id: "local/my-notes", package: "local", status: "skipped" },
      { folder: tddDir, id: "mattpocock/skills/tdd", package: "mattpocock/skills", status: "skipped" },
      { folder: orcaDir, id: "stablyai/orca/orca-cli", package: "stablyai/orca", status: "skipped" },
    ]);

    // skill list --json shows recovered packages
    const listRes = await runCli(["skill", "list", "--json"], { env: fx.env });
    expect(listRes.exitCode).toBe(0);
    const listed = JSON.parse(listRes.stdout) as {
      skills: Array<{ id: string; package: string }>;
    };
    expect(listed.skills.map((s) => ({ id: s.id, package: s.package }))).toEqual([
      { id: "local/my-notes", package: "local" },
      { id: "mattpocock/skills/tdd", package: "mattpocock/skills" },
      { id: "stablyai/orca/orca-cli", package: "stablyai/orca" },
    ]);

    // Missing .skill-lock.json in a fresh HOME falls back to local with warning
    const fxNoLock = await makeHomeEnv();
    const soloDir = await createSkillDir(join(fxNoLock.homeDir, ".agents", "skills"), "solo");
    const noLockHuman = await runCli(["skill", "import", "--global"], { env: fxNoLock.env });
    expect(noLockHuman.exitCode).toBe(0);
    expect(noLockHuman.stderr).toContain("Warning:");
    expect(noLockHuman.stdout).toContain("local/solo");
    expect(noLockHuman.stdout).toContain(soloDir);

    const noLockJson = await runCli(["skill", "import", "--global", "--json"], {
      env: fxNoLock.env,
    });
    expect(noLockJson.exitCode).toBe(0);
    expect(noLockJson.stderr).toBe("");
    const parsedNoLock = JSON.parse(noLockJson.stdout) as {
      skill_lock_loaded: boolean;
      warnings: Array<{ code: string }>;
      removal_report: Array<{ folder: string; id: string; package: string; status: string }>;
    };
    expect(parsedNoLock.skill_lock_loaded).toBe(false);
    expect(parsedNoLock.warnings.some((w) => w.code === "SKILL_LOCK_MISSING")).toBe(true);
    expect(parsedNoLock.removal_report).toEqual([{ folder: soloDir, id: "local/solo", package: "local", status: "skipped" }]);
  }, 20_000);
});

describe("Cosplay global skills and post-import unmanaged skills CLI", () => {
  test("cosplay.yaml global skills appear in every profile's inspect & run with origin, and missing global skill fails AC04", async () => {
    const fx = await makeHomeEnv();
    const projectDir = join(fx.root, "app");
    await mkdir(projectDir, { recursive: true });

    const agentsDir = join(fx.homeDir, ".agents");
    const agentsSkillsDir = join(agentsDir, "skills");
    await createSkillDir(agentsSkillsDir, "grilling");
    await createSkillDir(agentsSkillsDir, "tdd");
    await writeFile(
      join(agentsDir, ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: {
          grilling: { source: "mattpocock/skills", sourceType: "github" },
          tdd: { source: "mattpocock/skills", sourceType: "github" },
        },
      }),
      "utf8",
    );

    expect((await runCli(["init"], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["skill", "import", "--global"], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "coding", "-H", "fake"], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "empty", "-H", "fake"], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["skill", "enable", "mattpocock/skills/tdd", "-p", "coding"], { env: fx.env })).exitCode).toBe(0);

    // Add global skill mattpocock/skills/grilling to cosplay.yaml
    await writeFile(
      join(fx.cosplayDir, "cosplay.yaml"),
      [
        "schema_version: 1",
        "default_profile: coding",
        "default_harness: fake",
        "skills:",
        "  - mattpocock/skills/grilling",
        "",
      ].join("\n"),
      "utf8",
    );

    // Inspect both profiles
    const inspectCodingHuman = await runCli(["inspect", projectDir, "-p", "coding"], { env: fx.env });
    expect(inspectCodingHuman.exitCode).toBe(0);
    expect(inspectCodingHuman.stdout).toContain("mattpocock/skills/grilling");
    expect(inspectCodingHuman.stdout).toContain("origin=global");

    const inspectEmptyJson = await runCli(["inspect", projectDir, "-p", "empty", "--json"], {
      env: fx.env,
    });
    expect(inspectEmptyJson.exitCode).toBe(0);
    const parsedEmpty = JSON.parse(inspectEmptyJson.stdout) as {
      readyToLaunch: boolean;
      skills: Array<{ id: string; origin: string }>;
    };
    expect(parsedEmpty.readyToLaunch).toBe(true);
    expect(parsedEmpty.skills).toHaveLength(1);
    expect(parsedEmpty.skills[0]).toMatchObject({
      id: "mattpocock/skills/grilling",
      origin: "global",
    });

    // Run fake harness in both profiles and verify materialized skills
    const codingRecordPath = join(fx.root, "fake-coding.json");
    const runCoding = await runCli(
      ["run", projectDir, "-p", "coding", "-H", "fake", "--", "--verify"],
      { env: { ...fx.env, COSPLAY_FAKE_HARNESS_RECORD: codingRecordPath } },
    );
    expect(runCoding.exitCode).toBe(0);
    const codingOut = JSON.parse(await readFile(codingRecordPath, "utf8")) as {
      skills: Array<{ visibleName: string; hasSkillMd: boolean }>;
    };
    expect(codingOut.skills.map((s) => s.visibleName)).toEqual(["grilling", "tdd"]);

    const emptyRecordPath = join(fx.root, "fake-empty.json");
    const runEmpty = await runCli(
      ["run", projectDir, "-p", "empty", "-H", "fake", "--", "--verify"],
      { env: { ...fx.env, COSPLAY_FAKE_HARNESS_RECORD: emptyRecordPath } },
    );
    expect(runEmpty.exitCode).toBe(0);
    const emptyOut = JSON.parse(await readFile(emptyRecordPath, "utf8")) as {
      skills: Array<{ visibleName: string; hasSkillMd: boolean }>;
    };
    expect(emptyOut.skills.map((s) => s.visibleName)).toEqual(["grilling"]);

    // Missing global skill fails AC04 across run, inspect, and doctor with no new session
    const sessionsDir = join(fx.xdgDataHome, "cosplay", "sessions");
    const sessionsBefore = await readdir(sessionsDir);
    await writeFile(
      join(fx.cosplayDir, "cosplay.yaml"),
      [
        "schema_version: 1",
        "default_profile: coding",
        "default_harness: fake",
        "skills:",
        "  - mattpocock/skills/missing-global",
        "",
      ].join("\n"),
      "utf8",
    );

    const runMissing = await runCli(["run", projectDir, "-p", "empty", "-H", "fake"], {
      env: fx.env,
    });
    expect(runMissing.exitCode).toBe(1);
    expect(runMissing.stderr).toContain("missing-global");
    expect(runMissing.stderr).toContain("Remediation:");
    expect(await readdir(sessionsDir)).toEqual(sessionsBefore);

    const inspectMissing = await runCli(["inspect", projectDir, "-p", "empty", "--json"], {
      env: fx.env,
    });
    expect(inspectMissing.exitCode).toBe(0);
    const parsedInspectMissing = JSON.parse(inspectMissing.stdout) as {
      readyToLaunch: boolean;
      diagnostics: Array<{ code: string }>;
    };
    expect(parsedInspectMissing.readyToLaunch).toBe(false);
    expect(parsedInspectMissing.diagnostics.some((d) => d.code === "MISSING_LOCK_ENTRY")).toBe(true);

    const doctorMissing = await runCli(["doctor", "--json"], { env: fx.env });
    expect(doctorMissing.exitCode).toBe(1);
    const parsedDoctorMissing = JSON.parse(doctorMissing.stdout) as {
      ok: boolean;
      diagnostics: Array<{ code: string }>;
    };
    expect(parsedDoctorMissing.ok).toBe(false);
    expect(parsedDoctorMissing.diagnostics.some((d) => d.code === "MISSING_LOCK_ENTRY")).toBe(true);
  }, 20_000);

  test("post-import native global folders remain unmanaged in doctor/inspect and are excluded in strict mode for agy and claude", async () => {
    const fx = await makeHomeEnv();
    const projectDir = join(fx.root, "app");
    const binDir = join(fx.root, "bin");
    const captureDir = join(fx.root, "captures");
    await mkdir(projectDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(captureDir, { recursive: true });

    await createExecutableShim({
      dir: binDir,
      name: "agy",
      scriptContent: [
        'import { writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        'if (args[0] === "--version") { console.log("1.5.25"); process.exit(0); }',
        `writeFileSync(${JSON.stringify(join(captureDir, "agy-args.txt"))}, JSON.stringify(args), "utf8");`,
        "process.exit(0);",
      ].join("\n"),
    });

    await createExecutableShim({
      dir: binDir,
      name: "claude",
      scriptContent: [
        'import { writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        'if (args[0] === "--version") { console.log("2.1.337 (Claude Code)"); process.exit(0); }',
        `writeFileSync(${JSON.stringify(join(captureDir, "claude-args.txt"))}, JSON.stringify(args), "utf8");`,
        "process.exit(0);",
      ].join("\n"),
    });

    const env = buildIsolatedEnv(
      {
        HOME: fx.homeDir,
        USERPROFILE: fx.homeDir,
        XDG_DATA_HOME: fx.xdgDataHome,
      },
      { prependPath: [binDir] },
    );

    // Populate ~/.agents/skills and ~/.claude/skills link/copy (skills.sh style)
    const agentsSkillsDir = join(fx.homeDir, ".agents", "skills");
    const selectedNative = await createSkillDir(agentsSkillsDir, "selected-skill");
    const leakNative = await createSkillDir(agentsSkillsDir, "leak-skill");
    const claudeSkillsDir = join(fx.homeDir, ".claude", "skills");
    await mkdir(claudeSkillsDir, { recursive: true });
    for (const [src, name] of [
      [selectedNative, "selected-skill"],
      [leakNative, "leak-skill"],
    ] as const) {
      const dest = join(claudeSkillsDir, name);
      try {
        await createDirectoryLink(src, dest);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (IS_WINDOWS && (code === "EPERM" || code === "EACCES")) {
          await cp(src, dest, { recursive: true });
        } else {
          throw err;
        }
      }
    }

    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    const importRes = await runCli(["skill", "import", "--global", "--json"], { env });
    expect(importRes.exitCode).toBe(0);

    // Source folders still exist (non-destructive)
    expect(await stat(leakNative).then((s) => s.isDirectory())).toBe(true);

    expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);
    expect((await runCli(["skill", "enable", "local/selected-skill", "-p", "coding"], { env })).exitCode).toBe(0);

    // doctor reports native global folders as unmanaged ambient sources for both agy and claude
    const doctorRes = await runCli(["doctor", "--json"], { env });
    expect(doctorRes.exitCode).toBe(0);
    const doctorJson = JSON.parse(doctorRes.stdout) as {
      harnesses: Array<{
        id: string;
        ambientSources: Array<{ category: string; entries?: string[]; status: string }>;
      }>;
    };
    const agyDoc = doctorJson.harnesses.find((h) => h.id === "agy");
    expect(
      agyDoc?.ambientSources.some(
        (s) =>
          s.category === "unmanaged-skills" &&
          s.entries?.includes("leak-skill") &&
          s.entries?.includes("selected-skill"),
      ),
    ).toBe(true);
    const claudeDoc = doctorJson.harnesses.find((h) => h.id === "claude");
    expect(
      claudeDoc?.ambientSources.some(
        (s) =>
          s.category === "user-skills" &&
          s.entries?.includes("leak-skill") &&
          s.entries?.includes("selected-skill"),
      ),
    ).toBe(true);

    // Strict-mode agy run excludes leak-skill via .agents/skills.json
    const agyRun = await runCli(["run", projectDir, "-p", "coding", "-H", "agy"], { env });
    expect(agyRun.exitCode).toBe(0);
    const agyArgs = JSON.parse(
      await readFile(join(captureDir, "agy-args.txt"), "utf8"),
    ) as string[];
    const addDirIdx = agyArgs.indexOf("--add-dir");
    expect(addDirIdx).toBeGreaterThan(-1);
    const agyEnvDir = agyArgs[addDirIdx + 1]!;
    const excludeJson = JSON.parse(
      await readFile(join(agyEnvDir, ".agents", "skills.json"), "utf8"),
    ) as { exclude: string[] };
    expect(excludeJson.exclude).toContain("leak-skill");
    expect(excludeJson.exclude).not.toContain("selected-skill");
    expect(await readdir(join(agyEnvDir, ".agents", "skills"))).toEqual(["selected-skill"]);

    // Strict-mode claude run omits user scope and only exposes selected-skill in --plugin-dir
    const claudeRun = await runCli(["run", projectDir, "-p", "coding", "-H", "claude"], { env });
    expect(claudeRun.exitCode).toBe(0);
    const claudeArgs = JSON.parse(
      await readFile(join(captureDir, "claude-args.txt"), "utf8"),
    ) as string[];
    const sourcesIdx = claudeArgs.indexOf("--setting-sources");
    expect(sourcesIdx).toBeGreaterThan(-1);
    expect(claudeArgs[sourcesIdx + 1]).toBe("project,local");
    const pluginIdx = claudeArgs.indexOf("--plugin-dir");
    expect(pluginIdx).toBeGreaterThan(-1);
    const pluginDir = claudeArgs[pluginIdx + 1]!;
    expect(await readdir(join(pluginDir, "skills"))).toEqual(["selected-skill"]);
  }, 20_000);
});
