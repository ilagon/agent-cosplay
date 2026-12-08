import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveCosplayPaths, type CosplayPaths } from "../../src/config/paths.ts";
import { loadCosplayConfig, loadProfile } from "../../src/config/load.ts";
import { ProfileConfigSchema } from "../../src/config/schemas.ts";
import { AntigravityAdapter } from "../../src/harnesses/agy.ts";
import { createProfile } from "../../src/commands/profile.ts";
import { runDoctor } from "../../src/runtime/doctor.ts";
import { inspectSession } from "../../src/runtime/inspect.ts";
import { compileEnvironment } from "../../src/runtime/compiler.ts";
import { computeSkillDirectoryDigest } from "../../src/skills/digest.ts";
import { disableSkill, enableSkill } from "../../src/skills/enable.ts";
import { importGlobalSkills } from "../../src/skills/import-global.ts";
import { loadSkillsLock, saveSkillsLockAtomic } from "../../src/skills/lockfile.ts";
import { resolveProfileSkills, SkillResolutionError } from "../../src/skills/resolve.ts";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createExecutableShim,
  makeTempDirWithCleanup,
} from "../helpers/process.ts";

const IS_WINDOWS = process.platform === "win32";
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-t16-unit-"): Promise<string> {
  return makeTempDirWithCleanup(tempDirs, prefix);
}

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function makeEnv(): Promise<{ root: string; homeDir: string; paths: CosplayPaths }> {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  const paths = resolveCosplayPaths(
    { HOME: homeDir, USERPROFILE: homeDir, XDG_DATA_HOME: xdgDataHome },
    homeDir,
  );
  await mkdir(paths.profilesDir, { recursive: true });
  await writeFile(
    paths.cosplayFile,
    "schema_version: 1\ndefault_profile: coding\ndefault_harness: fake\nskills: []\n",
  );
  return { root, homeDir, paths };
}

async function writeSkillDir(
  parentDir: string,
  folderName: string,
  opts?: { name?: string; description?: string; body?: string; withScript?: boolean },
): Promise<string> {
  const dir = join(parentDir, folderName);
  await mkdir(join(dir, "references"), { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    [
      "---",
      `name: ${opts?.name ?? folderName}`,
      `description: ${opts?.description ?? `Skill ${folderName}`}`,
      "---",
      "",
      opts?.body ?? `# ${opts?.name ?? folderName}\n`,
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(dir, "references", "notes.md"), `Notes for ${folderName}\n`, "utf8");
  if (opts?.withScript) {
    await mkdir(join(dir, "scripts"), { recursive: true });
    const scriptPath = join(dir, "scripts", "check.sh");
    await writeFile(scriptPath, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(scriptPath, 0o755);
  }
  return dir;
}

async function snapshotDirBytes(rootDir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  async function walk(dir: string, relPrefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        files.set(rel, await readFile(full));
      }
    }
  }
  await walk(rootDir, "");
  return files;
}

describe("importGlobalSkills", () => {
  test("imports ~/.agents/skills using .skill-lock.json packages, falls back unindexed to local, leaves sources byte-identical, and builds removal report", async () => {
    const { homeDir, paths } = await makeEnv();
    const agentsDir = join(homeDir, ".agents");
    const agentsSkillsDir = join(agentsDir, "skills");
    await mkdir(agentsSkillsDir, { recursive: true });

    // Pre-create a profile to confirm import --global never enables skills
    const profileDir = join(paths.profilesDir, "coding");
    await mkdir(profileDir, { recursive: true });
    const profileYamlPath = join(profileDir, "profile.yaml");
    const originalProfileYaml = "schema_version: 1\nname: coding\nskills: []\n";
    await writeFile(profileYamlPath, originalProfileYaml, "utf8");

    const tddDir = await writeSkillDir(agentsSkillsDir, "tdd", { withScript: true });
    const orcaDir = await writeSkillDir(agentsSkillsDir, "orca-cli");
    const urlMappedDir = await writeSkillDir(agentsSkillsDir, "custom-url");
    const unindexedDir = await writeSkillDir(agentsSkillsDir, "my-helper");

    const skillLockPath = join(agentsDir, ".skill-lock.json");
    const skillLockJson = JSON.stringify(
      {
        version: 3,
        skills: {
          tdd: {
            source: "mattpocock/skills",
            sourceType: "github",
            sourceUrl: "https://github.com/mattpocock/skills.git",
          },
          "orca-cli": {
            source: "https://github.com/stablyai/orca.git",
            sourceType: "git",
          },
          "custom-url": {
            source: "/tmp/ignored-local-checkout",
            sourceType: "github",
            sourceUrl: "https://github.com/acme/toolkit.git",
          },
        },
      },
      null,
      2,
    );
    await writeFile(skillLockPath, skillLockJson, "utf8");

    const beforeTree = await snapshotDirBytes(agentsDir);

    const result = await importGlobalSkills(paths);

    expect(result.skillLockLoaded).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.summary).toEqual({
      total: 4,
      imported: 4,
      updated: 0,
      skipped: 0,
    });

    expect(result.skills.map((s) => ({ id: s.id, package: s.package, status: s.status }))).toEqual([
      { id: "acme/toolkit/custom-url", package: "acme/toolkit", status: "imported" },
      { id: "local/my-helper", package: "local", status: "imported" },
      { id: "mattpocock/skills/tdd", package: "mattpocock/skills", status: "imported" },
      { id: "stablyai/orca/orca-cli", package: "stablyai/orca", status: "imported" },
    ]);

    expect(result.removalReport).toEqual([
      { folder: urlMappedDir, id: "acme/toolkit/custom-url", package: "acme/toolkit", status: "imported" },
      { folder: unindexedDir, id: "local/my-helper", package: "local", status: "imported" },
      { folder: tddDir, id: "mattpocock/skills/tdd", package: "mattpocock/skills", status: "imported" },
      { folder: orcaDir, id: "stablyai/orca/orca-cli", package: "stablyai/orca", status: "imported" },
    ]);

    // Non-destructive: ~/.agents/skills and .skill-lock.json are byte-identical
    const afterTree = await snapshotDirBytes(agentsDir);
    expect(afterTree).toEqual(beforeTree);
    expect(await readFile(skillLockPath, "utf8")).toBe(skillLockJson);

    // Registry digests match sources and lockfile contains all 4 skills
    const lock = await loadSkillsLock(paths.skillsLockFile);
    expect(Object.keys(lock.skills).sort()).toEqual([
      "acme/toolkit/custom-url",
      "local/my-helper",
      "mattpocock/skills/tdd",
      "stablyai/orca/orca-cli",
    ]);
    expect(await computeSkillDirectoryDigest(result.skills.find((s) => s.id === "mattpocock/skills/tdd")!.registryPath)).toBe(
      await computeSkillDirectoryDigest(tddDir),
    );

    // Profiles untouched
    expect(await readFile(profileYamlPath, "utf8")).toBe(originalProfileYaml);
  });

  test("classifies Windows local paths (drive letters, backslashes, ~\\, UNC) in .skill-lock.json as local without fallback warnings", async () => {
    const { homeDir, paths } = await makeEnv();
    const agentsDir = join(homeDir, ".agents");
    const agentsSkillsDir = join(agentsDir, "skills");
    await mkdir(agentsSkillsDir, { recursive: true });

    await writeSkillDir(agentsSkillsDir, "win-drive");
    await writeSkillDir(agentsSkillsDir, "win-drive-rel");
    await writeSkillDir(agentsSkillsDir, "win-tilde");
    await writeSkillDir(agentsSkillsDir, "win-unc");
    await writeSkillDir(agentsSkillsDir, "win-rel-bs");
    await writeSkillDir(agentsSkillsDir, "win-dot-bs");

    await writeFile(
      join(agentsDir, ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: {
          "win-drive": { source: "C:\\Users\\alice\\skills\\win-drive" },
          "win-drive-rel": { source: "D:skills\\win-drive-rel" },
          "win-tilde": { source: "~\\skills\\win-tilde" },
          "win-unc": { source: "\\\\server\\share\\skills\\win-unc" },
          "win-rel-bs": { source: "local-dir\\win-rel-bs" },
          "win-dot-bs": { source: ".\\skills\\win-dot-bs" },
        },
      }),
      "utf8",
    );

    const result = await importGlobalSkills(paths);
    expect(result.skillLockLoaded).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.skills.map((s) => ({ id: s.id, package: s.package, lockSource: s.lockSource }))).toEqual([
      { id: "local/win-dot-bs", package: "local", lockSource: ".\\skills\\win-dot-bs" },
      { id: "local/win-drive", package: "local", lockSource: "C:\\Users\\alice\\skills\\win-drive" },
      { id: "local/win-drive-rel", package: "local", lockSource: "D:skills\\win-drive-rel" },
      { id: "local/win-rel-bs", package: "local", lockSource: "local-dir\\win-rel-bs" },
      { id: "local/win-tilde", package: "local", lockSource: "~\\skills\\win-tilde" },
      { id: "local/win-unc", package: "local", lockSource: "\\\\server\\share\\skills\\win-unc" },
    ]);
  });

  test("missing, unreadable, malformed, or unmappable .skill-lock.json falls back to local with a warning instead of failing", async () => {
    // 1. Missing .skill-lock.json
    const env1 = await makeEnv();
    const skillsDir1 = join(env1.homeDir, ".agents", "skills");
    await writeSkillDir(skillsDir1, "alpha");

    const resMissing = await importGlobalSkills(env1.paths);
    expect(resMissing.skillLockLoaded).toBe(false);
    expect(resMissing.warnings.some((w) => w.code === "SKILL_LOCK_MISSING")).toBe(true);
    expect(resMissing.skills.map((s) => ({ id: s.id, package: s.package }))).toEqual([
      { id: "local/alpha", package: "local" },
    ]);

    // 2. Unreadable .skill-lock.json (directory at lockfile path on all OSes; plus chmod 0o000 on POSIX)
    const env2 = await makeEnv();
    const agentsDir2 = join(env2.homeDir, ".agents");
    await writeSkillDir(join(agentsDir2, "skills"), "beta");
    const lockPath2 = join(agentsDir2, ".skill-lock.json");
    if (IS_WINDOWS) {
      await mkdir(lockPath2, { recursive: true });
      const resUnreadable = await importGlobalSkills(env2.paths);
      expect(resUnreadable.skillLockLoaded).toBe(false);
      expect(resUnreadable.warnings.some((w) => w.code === "SKILL_LOCK_UNREADABLE")).toBe(true);
      expect(resUnreadable.skills.map((s) => s.id)).toEqual(["local/beta"]);
    } else {
      await writeFile(lockPath2, '{"version":3,"skills":{}}', "utf8");
      await chmod(lockPath2, 0o000);
      try {
        const resUnreadable = await importGlobalSkills(env2.paths);
        expect(resUnreadable.skillLockLoaded).toBe(false);
        expect(resUnreadable.warnings.some((w) => w.code === "SKILL_LOCK_UNREADABLE")).toBe(true);
        expect(resUnreadable.skills.map((s) => s.id)).toEqual(["local/beta"]);
      } finally {
        await chmod(lockPath2, 0o644);
      }
    }

    // 3. Malformed JSON .skill-lock.json
    const env3 = await makeEnv();
    const agentsDir3 = join(env3.homeDir, ".agents");
    await writeSkillDir(join(agentsDir3, "skills"), "gamma");
    await writeFile(join(agentsDir3, ".skill-lock.json"), "{not-valid-json", "utf8");

    const resInvalid = await importGlobalSkills(env3.paths);
    expect(resInvalid.skillLockLoaded).toBe(false);
    expect(resInvalid.warnings.some((w) => w.code === "SKILL_LOCK_INVALID")).toBe(true);
    expect(resInvalid.skills.map((s) => s.id)).toEqual(["local/gamma"]);

    // 4. Traversal / unmappable source inside valid .skill-lock.json
    const env4 = await makeEnv();
    const agentsDir4 = join(env4.homeDir, ".agents");
    await writeSkillDir(join(agentsDir4, "skills"), "delta");
    await writeSkillDir(join(agentsDir4, "skills"), "clean");
    await writeFile(
      join(agentsDir4, ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: {
          delta: { source: "../evil/repo", sourceType: "github" },
          clean: { source: "mattpocock/skills", sourceType: "github" },
        },
      }),
      "utf8",
    );

    const resFallback = await importGlobalSkills(env4.paths);
    expect(resFallback.skillLockLoaded).toBe(true);
    expect(resFallback.warnings.some((w) => w.code === "SKILL_LOCK_SOURCE_FALLBACK")).toBe(true);
    expect(resFallback.skills.map((s) => ({ id: s.id, package: s.package }))).toEqual([
      { id: "local/delta", package: "local" },
      { id: "mattpocock/skills/clean", package: "mattpocock/skills" },
    ]);
  });

  test("re-running import is idempotent, skips matching-digest skills from other sources, updates changed skills, and fails closed on unsafe entries", async () => {
    const { root, homeDir, paths } = await makeEnv();
    const agentsDir = join(homeDir, ".agents");
    const agentsSkillsDir = join(agentsDir, "skills");
    const tddDir = await writeSkillDir(agentsSkillsDir, "tdd");
    const helperDir = await writeSkillDir(agentsSkillsDir, "helper");

    // Add a non-skill directory, a hidden entry, and a regular file to verify clean skipping
    await mkdir(join(agentsSkillsDir, "not-a-skill"), { recursive: true });
    await mkdir(join(agentsSkillsDir, ".hidden-dir"), { recursive: true });
    await writeFile(join(agentsSkillsDir, "README.txt"), "ignore me\n", "utf8");

    await writeFile(
      join(agentsDir, ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: {
          tdd: { source: "mattpocock/skills", sourceType: "github" },
        },
      }),
      "utf8",
    );

    // Pre-populate mattpocock/skills/tdd as if installed via git with matching digest
    const tddDigest = await computeSkillDirectoryDigest(tddDir);
    const gitRevision = "a".repeat(40);
    const preRegDir = join(paths.registryDir, "mattpocock", "skills", "tdd", gitRevision);
    await mkdir(join(preRegDir, "references"), { recursive: true });
    await writeFile(join(preRegDir, "SKILL.md"), await readFile(join(tddDir, "SKILL.md")));
    await writeFile(join(preRegDir, "references", "notes.md"), await readFile(join(tddDir, "references", "notes.md")));
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        "mattpocock/skills/tdd": {
          source: "https://github.com/mattpocock/skills.git",
          revision: gitRevision,
          integrity: tddDigest,
        },
      },
    });

    // First import: skips mattpocock/skills/tdd (same ID & digest), imports local/helper
    const first = await importGlobalSkills(paths);
    expect(first.summary).toEqual({ total: 2, imported: 1, updated: 0, skipped: 1 });
    expect(first.skills.find((s) => s.id === "mattpocock/skills/tdd")?.status).toBe("skipped");
    expect(first.skills.find((s) => s.id === "local/helper")?.status).toBe("imported");
    expect(first.warnings.filter((w) => w.code === "NON_SKILL_ENTRY_SKIPPED").length).toBe(2);
    expect(first.removalReport.map((r) => r.id)).toEqual([
      "local/helper",
      "mattpocock/skills/tdd",
    ]);

    // Re-run: both skipped, lockfile not rewritten
    const lockBeforeRerun = await readFile(paths.skillsLockFile, "utf8");
    let lockWrites = 0;
    const second = await importGlobalSkills(paths, {
      onBeforeLockfileWrite: () => {
        lockWrites += 1;
      },
    });
    expect(lockWrites).toBe(0);
    expect(second.summary).toEqual({ total: 2, imported: 0, updated: 0, skipped: 2 });
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBeforeRerun);

    // Update helper content -> status: "updated"
    await writeFile(
      join(helperDir, "SKILL.md"),
      "---\nname: helper\ndescription: Updated helper\n---\n# helper v2\n",
      "utf8",
    );
    const updated = await importGlobalSkills(paths);
    expect(updated.summary).toEqual({ total: 2, imported: 0, updated: 1, skipped: 1 });
    expect(updated.skills.find((s) => s.id === "local/helper")?.status).toBe("updated");

    // Unsafe entry (escaping symlink when OS supports symlinks, else invalid SKILL.md) fails closed before any write
    const lockBeforeUnsafe = await readFile(paths.skillsLockFile, "utf8");
    await writeFile(join(root, "outside.txt"), "secret\n", "utf8");
    const evilDir = await writeSkillDir(agentsSkillsDir, "evil");
    const createdEvilLink = await symlink(join(root, "outside.txt"), join(evilDir, "leak.txt"), "file")
      .then(() => true)
      .catch((err: NodeJS.ErrnoException) => {
        if (IS_WINDOWS && (err.code === "EPERM" || err.code === "EACCES")) {
          return false;
        }
        throw err;
      });
    if (createdEvilLink) {
      await expect(importGlobalSkills(paths)).rejects.toThrow(/symlink/i);
    } else {
      await writeFile(join(evilDir, "SKILL.md"), "---\nname: ../escape\ndescription: bad\n---\n");
      await expect(importGlobalSkills(paths)).rejects.toThrow(/name/i);
    }
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBeforeUnsafe);
    await rm(evilDir, { recursive: true, force: true });

    // Tampering with an already-registered skill's registry directory must fail integrity check rather than silently skipping
    const tddRegistryDir = first.skills.find((s) => s.id === "mattpocock/skills/tdd")!.registryPath;
    const originalTddSkillMd = await readFile(join(tddRegistryDir, "SKILL.md"), "utf8");
    await writeFile(
      join(tddRegistryDir, "SKILL.md"),
      "---\nname: tdd\ndescription: Tampered copy\n---\n# tampered\n",
      "utf8",
    );
    await expect(importGlobalSkills(paths)).rejects.toThrow(/integrity verification/i);
    await writeFile(join(tddRegistryDir, "SKILL.md"), originalTddSkillMd, "utf8");

    // Missing ~/.agents/skills returns clean empty result with warning
    const emptyEnv = await makeEnv();
    const missingDirRes = await importGlobalSkills(emptyEnv.paths);
    expect(missingDirRes.skills).toEqual([]);
    expect(missingDirRes.removalReport).toEqual([]);
    expect(missingDirRes.warnings.some((w) => w.code === "UNMANAGED_SKILLS_DIR_MISSING")).toBe(true);
    expect(await stat(emptyEnv.paths.skillsLockFile).then(() => true).catch(() => false)).toBe(false);
  });
});

describe("Cosplay global skills and post-import unmanaged skill behavior", () => {
  test("global skills in cosplay.yaml appear in every profile with origin, cannot be opted out, and fail AC04 when missing", async () => {
    const { root, homeDir, paths } = await makeEnv();
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const env = buildIsolatedEnv({
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_DATA_HOME: join(root, "xdg-data"),
    });

    const agentsSkillsDir = join(homeDir, ".agents", "skills");
    await writeSkillDir(agentsSkillsDir, "grilling");
    await writeSkillDir(agentsSkillsDir, "tdd");
    await writeSkillDir(agentsSkillsDir, "unused-native");
    await writeFile(
      join(homeDir, ".agents", ".skill-lock.json"),
      JSON.stringify({
        version: 3,
        skills: {
          grilling: { source: "mattpocock/skills", sourceType: "github" },
          tdd: { source: "mattpocock/skills", sourceType: "github" },
        },
      }),
      "utf8",
    );

    await importGlobalSkills(paths);

    // Create two profiles: one with tdd, one with empty skills
    await createProfile({ name: "coding", defaultHarness: "fake", paths });
    await createProfile({ name: "minimal", defaultHarness: "fake", paths });
    await enableSkill("mattpocock/skills/tdd", "coding", paths);

    // Configure global skill mattpocock/skills/grilling in cosplay.yaml
    await writeFile(
      paths.cosplayFile,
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

    const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
    const codingProfile = await loadProfile("coding", paths);
    const minimalProfile = await loadProfile("minimal", paths);

    // Both profiles resolve the global skill
    const codingResolved = await resolveProfileSkills({
      profileName: "coding",
      profileSkills: codingProfile.skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });
    expect(codingResolved.map((s) => ({ id: s.id, origin: s.origin }))).toEqual([
      { id: "mattpocock/skills/grilling", origin: "global" },
      { id: "mattpocock/skills/tdd", origin: "profile" },
    ]);

    const minimalResolved = await resolveProfileSkills({
      profileName: "minimal",
      profileSkills: minimalProfile.skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });
    expect(minimalResolved.map((s) => ({ id: s.id, origin: s.origin }))).toEqual([
      { id: "mattpocock/skills/grilling", origin: "global" },
    ]);

    // If profile also lists the global skill, origin is global+profile
    await enableSkill("mattpocock/skills/grilling", "coding", paths);
    const codingBoth = await resolveProfileSkills({
      profileName: "coding",
      profileSkills: (await loadProfile("coding", paths)).skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });
    expect(codingBoth.find((s) => s.id === "mattpocock/skills/grilling")?.origin).toBe(
      "global+profile",
    );

    // No per-profile opt-out: schema rejects opt-out fields and disabling from profile keeps global skill
    expect(
      ProfileConfigSchema.safeParse({
        schema_version: 1,
        name: "minimal",
        skills: [],
        exclude_global_skills: ["mattpocock/skills/grilling"],
      }).success,
    ).toBe(false);
    await disableSkill("mattpocock/skills/grilling", "coding", paths);
    const codingAfterDisable = await resolveProfileSkills({
      profileName: "coding",
      profileSkills: (await loadProfile("coding", paths)).skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });
    expect(codingAfterDisable.find((s) => s.id === "mattpocock/skills/grilling")?.origin).toBe(
      "global",
    );

    // inspectSession reports global skill with origin in both profiles
    const fakeStub = {
      id: "fake",
      displayName: "Fake",
      version: "0.1.0",
      async detect() {
        return { id: "fake", executable: "/usr/bin/true", version: "1.0.0" };
      },
      async capabilities() {
        return { strictIsolation: true };
      },
      async validate() {
        return [];
      },
      async prepare() {
        return { executable: "/usr/bin/true", args: [], cwd: projectDir, env };
      },
      async cleanup() {},
    };

    const inspectMinimal = await inspectSession({
      projectPath: projectDir,
      profile: "minimal",
      harness: "fake",
      env,
      getAdapter: () => fakeStub,
    });
    expect(inspectMinimal.readyToLaunch).toBe(true);
    expect(inspectMinimal.skills.map((s) => ({ id: s.id, origin: s.origin }))).toEqual([
      { id: "mattpocock/skills/grilling", origin: "global" },
    ]);

    // Missing global skill fails like any missing skill (AC04)
    await writeFile(
      paths.cosplayFile,
      [
        "schema_version: 1",
        "default_profile: coding",
        "default_harness: fake",
        "skills:",
        "  - mattpocock/skills/nonexistent",
        "",
      ].join("\n"),
      "utf8",
    );
    const badGlobalConfig = await loadCosplayConfig(paths.cosplayFile);
    await expect(
      resolveProfileSkills({
        profileName: "minimal",
        profileSkills: [],
        globalSkills: badGlobalConfig.skills,
        paths,
      }),
    ).rejects.toThrow(SkillResolutionError);

    const inspectMissing = await inspectSession({
      projectPath: projectDir,
      profile: "minimal",
      harness: "fake",
      env,
      getAdapter: () => fakeStub,
    });
    expect(inspectMissing.readyToLaunch).toBe(false);
    expect(inspectMissing.diagnostics.some((d) => d.code === "MISSING_LOCK_ENTRY")).toBe(true);

    const doctorMissing = await runDoctor({ env, adapters: [fakeStub] });
    expect(doctorMissing.ok).toBe(false);
    expect(doctorMissing.exitCode).toBe(1);
    expect(doctorMissing.diagnostics.some((d) => d.code === "MISSING_LOCK_ENTRY")).toBe(true);
  });

  test("native ~/.agents/skills folders remain unmanaged after import: reported by doctor/inspect and suppressed as leaks in strict mode", async () => {
    const { root, homeDir, paths } = await makeEnv();
    const projectDir = join(root, "project");
    const binDir = join(root, "bin");
    const runtimeDir = join(root, "runtime");
    await mkdir(projectDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });

    const agyShim = await createExecutableShim({
      dir: binDir,
      name: "agy",
      scriptContent: 'console.log("1.5.25");\n',
    });

    const env = buildIsolatedEnv(
      {
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_DATA_HOME: join(root, "xdg-data"),
      },
      { prependPath: [binDir] },
    );

    const agentsSkillsDir = join(homeDir, ".agents", "skills");
    await writeSkillDir(agentsSkillsDir, "grilling");
    await writeSkillDir(agentsSkillsDir, "unselected-native");

    await importGlobalSkills(paths);
    await createProfile({ name: "coding", defaultHarness: "agy", paths });
    await writeFile(
      paths.cosplayFile,
      [
        "schema_version: 1",
        "default_profile: coding",
        "default_harness: agy",
        "skills:",
        "  - local/grilling",
        "",
      ].join("\n"),
      "utf8",
    );

    const agyAdapter = new AntigravityAdapter();
    const doctorRes = await runDoctor({ env, adapters: [agyAdapter] });
    const agyDoctor = doctorRes.harnesses.find((h) => h.id === "agy");
    expect(agyDoctor?.ambientSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "unmanaged-skills",
          path: agentsSkillsDir,
          status: "suppressed",
          entries: ["grilling", "unselected-native"],
        }),
      ]),
    );

    const inspectRes = await inspectSession({
      projectPath: projectDir,
      profile: "coding",
      harness: "agy",
      env,
    });
    expect(inspectRes.skills.map((s) => ({ id: s.id, origin: s.origin }))).toEqual([
      { id: "local/grilling", origin: "global" },
    ]);
    // With the profile known, inspect separates the excluded entry from the one that is
    // shadowed by the selected skill of the same directory name.
    expect(inspectRes.ambientSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "unmanaged-skills",
          path: agentsSkillsDir,
          status: "suppressed",
          entries: ["unselected-native"],
        }),
        expect.objectContaining({
          category: "unmanaged-skills",
          path: agentsSkillsDir,
          status: "suppressed",
          entries: ["grilling"],
          detail: expect.stringContaining("Shadowed"),
        }),
      ]),
    );

    // Strict mode prepare excludes unselected-native so it cannot leak, while keeping Cosplay global skill grilling
    const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
    const profile = await loadProfile("coding", paths);
    const resolvedSkills = await resolveProfileSkills({
      profileName: profile.name,
      profileSkills: profile.skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });
    const compiled = await compileEnvironment({
      paths,
      cosplayConfig,
      profile,
      skills: resolvedSkills,
      harnessId: "agy",
      harnessVersion: "1.5.25",
      adapterVersion: agyAdapter.version,
    });
    await agyAdapter.prepare({
      sessionId: "test-session",
      installation: { id: "agy", executable: agyShim.executablePath, version: "1.5.25" },
      profile,
      projectRealPath: projectDir,
      runtimeDir,
      environment: compiled,
      instructionsFile: compiled.instructionsFile,
      skillsDir: compiled.skillsDir,
      skills: compiled.skills,
      nativeArgs: [],
      env,
    });

    const excludeJson = JSON.parse(
      await readFile(join(runtimeDir, "agy-env", ".agents", "skills.json"), "utf8"),
    ) as { exclude: string[] };
    expect(excludeJson.exclude).toContain("unselected-native");
    expect(excludeJson.exclude).not.toContain("grilling");
  });
});
