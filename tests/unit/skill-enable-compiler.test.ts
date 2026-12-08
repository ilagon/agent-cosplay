import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCosplayConfig, loadProfile } from "../../src/config/load.ts";
import { resolveCosplayPaths, type CosplayPaths } from "../../src/config/paths.ts";
import { compileEnvironment, isHardlinkedFileStat } from "../../src/runtime/compiler.ts";
import { computeSkillDirectoryDigest } from "../../src/skills/digest.ts";
import { disableSkill, enableSkill } from "../../src/skills/enable.ts";
import { importLocalSkill } from "../../src/skills/import.ts";
import { loadSkillsLock, saveSkillsLockAtomic, type SkillsLock } from "../../src/skills/lockfile.ts";
import { publishImmutableRevision } from "../../src/skills/publish.ts";
import { resolveProfileSkills, SkillResolutionError } from "../../src/skills/resolve.ts";
import { inspectSkillDirectory } from "../../src/skills/validate.ts";

const IS_WINDOWS = process.platform === "win32";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-t07-unit-"): Promise<string> {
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

async function makeEnv(): Promise<{ root: string; paths: CosplayPaths }> {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  const paths = resolveCosplayPaths({ HOME: homeDir, XDG_DATA_HOME: xdgDataHome }, homeDir);
  await mkdir(paths.profilesDir, { recursive: true });
  await writeFile(
    paths.cosplayFile,
    "schema_version: 1\ndefault_profile: coding\ndefault_harness: fake\nskills: []\n",
  );
  return { root, paths };
}

async function writeProfile(
  paths: CosplayPaths,
  name: string,
  opts?: {
    description?: string;
    defaultHarness?: string;
    instructions?: string;
    skills?: string[];
  },
): Promise<{ profileDir: string; profileFile: string; agentsFile: string }> {
  const profileDir = join(paths.profilesDir, name);
  await mkdir(profileDir, { recursive: true });
  const profileFile = join(profileDir, "profile.yaml");
  const agentsFile = join(profileDir, "AGENTS.md");
  const lines = ["schema_version: 1", `name: ${name}`];
  if (opts?.description) {
    lines.push(`description: ${opts.description}`);
  }
  if (opts?.defaultHarness) {
    lines.push(`default_harness: ${opts.defaultHarness}`);
  }
  lines.push("instructions: AGENTS.md");
  if (opts?.skills && opts.skills.length > 0) {
    lines.push("skills:");
    for (const s of opts.skills) {
      lines.push(`  - ${s}`);
    }
  } else {
    lines.push("skills: []");
  }
  await writeFile(profileFile, `${lines.join("\n")}\n`);
  await writeFile(agentsFile, opts?.instructions ?? `# ${name}\nInstructions for ${name}.\n`);
  return { profileDir, profileFile, agentsFile };
}

async function createSkillSource(
  parentDir: string,
  folderName: string,
  opts?: { name?: string; description?: string; body?: string; withScript?: boolean },
): Promise<string> {
  const skillDir = join(parentDir, folderName);
  await mkdir(join(skillDir, "references"), { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    [
      "---",
      `name: ${opts?.name ?? folderName}`,
      `description: ${opts?.description ?? `Skill ${folderName}`}`,
      "---",
      "",
      opts?.body ?? `# ${opts?.name ?? folderName}\nBody.\n`,
    ].join("\n"),
  );
  await writeFile(join(skillDir, "references", "ref.md"), `Reference for ${folderName}\n`);
  if (opts?.withScript) {
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    const scriptPath = join(skillDir, "scripts", "run.sh");
    await writeFile(scriptPath, "#!/bin/sh\necho hi\n");
    await chmod(scriptPath, 0o755);
  }
  return skillDir;
}

describe("enableSkill and disableSkill", () => {
  test("AC03: enable in two profiles and disable in one leaves other profile and registry content unchanged", async () => {
    const { root, paths } = await makeEnv();
    const coding = await writeProfile(paths, "coding", { description: "Coding profile" });
    const writing = await writeProfile(paths, "writing", { description: "Writing profile" });

    const alphaSrc = await createSkillSource(root, "alpha", { withScript: true });
    const imported = await importLocalSkill(alphaSrc, paths);
    const registryDigestBefore = await computeSkillDirectoryDigest(imported.registryPath);
    const lockBefore = await readFile(paths.skillsLockFile, "utf8");

    const en1 = await enableSkill("local/alpha", "coding", paths);
    expect(en1.status).toBe("enabled");
    expect(en1.resolvedKind).toBe("skill");
    expect(en1.added).toEqual(["local/alpha"]);
    expect(en1.skills).toEqual(["local/alpha"]);

    // Idempotent second enable
    const en1Again = await enableSkill("local/alpha", "coding", paths);
    expect(en1Again.status).toBe("unchanged");
    expect(en1Again.added).toEqual([]);

    const en2 = await enableSkill("alpha", "writing", paths);
    expect(en2.status).toBe("enabled");
    expect(en2.resolvedKind).toBe("short_name");
    expect(en2.added).toEqual(["local/alpha"]);

    const writingYamlBeforeDisable = await readFile(writing.profileFile, "utf8");

    const dis1 = await disableSkill("local/alpha", "coding", paths);
    expect(dis1.status).toBe("disabled");
    expect(dis1.removed).toEqual(["local/alpha"]);
    expect(dis1.skills).toEqual([]);

    // Coding profile has no skills, metadata preserved
    const loadedCoding = await loadProfile("coding", paths);
    expect(loadedCoding.skills).toEqual([]);
    expect(loadedCoding.description).toBe("Coding profile");

    // Writing profile byte-identical and still has local/alpha
    expect(await readFile(writing.profileFile, "utf8")).toBe(writingYamlBeforeDisable);
    expect((await loadProfile("writing", paths)).skills).toEqual(["local/alpha"]);

    // Registry and lockfile completely untouched
    expect(await computeSkillDirectoryDigest(imported.registryPath)).toBe(registryDigestBefore);
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    expect(Object.keys((await loadSkillsLock(paths.skillsLockFile)).skills)).toEqual([
      "local/alpha",
    ]);
  });

  test("resolves package ID to member skill IDs and supports all-but-one disabling", async () => {
    const { root, paths } = await makeEnv();
    await writeProfile(paths, "coding");

    const aSrc = await createSkillSource(root, "alpha");
    const bSrc = await createSkillSource(root, "beta");
    await importLocalSkill(aSrc, paths, { namespace: "acme/tools" });
    await importLocalSkill(bSrc, paths, { namespace: "acme/tools" });

    const enabledPkg = await enableSkill("acme/tools", "coding", paths);
    expect(enabledPkg.status).toBe("enabled");
    expect(enabledPkg.resolvedKind).toBe("package");
    expect(enabledPkg.resolvedIds).toEqual(["acme/tools/alpha", "acme/tools/beta"]);
    expect(enabledPkg.added).toEqual(["acme/tools/alpha", "acme/tools/beta"]);

    const disabledOne = await disableSkill("beta", "coding", paths);
    expect(disabledOne.status).toBe("disabled");
    expect(disabledOne.removed).toEqual(["acme/tools/beta"]);
    expect(disabledOne.skills).toEqual(["acme/tools/alpha"]);
  });

  test("rejects ambiguous short names, unknown skills, and missing/invalid profiles without mutating config", async () => {
    const { paths } = await makeEnv();
    const coding = await writeProfile(paths, "coding");
    const fakeDigest = `sha256:${"a".repeat(64)}`;
    const lock: SkillsLock = {
      schema_version: 1,
      skills: {
        "pkg-a/review": { source: "https://example.com/a.git", revision: "a".repeat(40), integrity: fakeDigest },
        "pkg-b/review": { source: "https://example.com/b.git", revision: "b".repeat(40), integrity: fakeDigest },
      },
    };
    await saveSkillsLockAtomic(paths.skillsLockFile, lock);

    const yamlBefore = await readFile(coding.profileFile, "utf8");

    await expect(enableSkill("review", "coding", paths)).rejects.toThrow(/ambiguous.*pkg-a\/review.*pkg-b\/review/is);
    await expect(enableSkill("local/missing", "coding", paths)).rejects.toThrow(/not installed/i);
    await expect(enableSkill("pkg-a/review", "nonexistent", paths)).rejects.toThrow(/cosplay profile create nonexistent/);
    await expect(enableSkill("pkg-a/review", "../escape", paths)).rejects.toThrow(/profile/i);

    expect(await readFile(coding.profileFile, "utf8")).toBe(yamlBefore);
  });

  test("disableSkill can remove a stale literal skill ref that is missing from skills.lock.yaml", async () => {
    const { paths } = await makeEnv();
    await writeProfile(paths, "coding", { skills: ["local/ghost"] });

    const result = await disableSkill("local/ghost", "coding", paths);
    expect(result.status).toBe("disabled");
    expect(result.resolvedKind).toBe("literal");
    expect(result.removed).toEqual(["local/ghost"]);
    expect(result.skills).toEqual([]);
  });
});

describe("resolveProfileSkills (launch-time resolver)", () => {
  test("resolves qualified IDs, unambiguous short IDs, and merges global + profile skills deterministically", async () => {
    const { root, paths } = await makeEnv();
    const alphaSrc = await createSkillSource(root, "alpha");
    const betaSrc = await createSkillSource(root, "beta");
    const impAlpha = await importLocalSkill(alphaSrc, paths);
    const impBeta = await importLocalSkill(betaSrc, paths);

    const resolved = await resolveProfileSkills({
      profileName: "coding",
      profileSkills: ["beta", "local/alpha"],
      globalSkills: ["local/alpha"],
      paths,
    });

    expect(resolved.map((s) => s.id)).toEqual(["local/alpha", "local/beta"]);
    expect(resolved[0]?.origin).toBe("global+profile");
    expect(resolved[0]?.revision).toBe(impAlpha.revision);
    expect(resolved[0]?.integrity).toBe(impAlpha.integrity);
    expect(resolved[1]?.origin).toBe("profile");
    expect(resolved[1]?.revision).toBe(impBeta.revision);
    expect(resolved[1]?.integrity).toBe(impBeta.integrity);
  });

  test("AC04: missing lock entry fails with concrete remediation command", async () => {
    const { paths } = await makeEnv();

    let caught: unknown;
    try {
      await resolveProfileSkills({
        profileName: "coding",
        profileSkills: ["local/missing"],
        paths,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SkillResolutionError);
    const err = caught as SkillResolutionError;
    expect(err.code).toBe("MISSING_LOCK_ENTRY");
    expect(err.message).toContain("local/missing");
    expect(err.message).toContain("cosplay skill disable local/missing -p coding");
  });

  test("AC04: ambiguous short ID fails listing candidates and remediation command", async () => {
    const { paths } = await makeEnv();
    const digest = `sha256:${"c".repeat(64)}`;
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        "pkg-a/review": { source: "https://example.com/a.git", revision: "a".repeat(40), integrity: digest },
        "pkg-b/review": { source: "https://example.com/b.git", revision: "b".repeat(40), integrity: digest },
      },
    });

    let caught: unknown;
    try {
      await resolveProfileSkills({
        profileName: "coding",
        profileSkills: ["review"],
        paths,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SkillResolutionError);
    const err = caught as SkillResolutionError;
    expect(err.code).toBe("AMBIGUOUS_SHORT_ID");
    expect(err.message).toContain("pkg-a/review");
    expect(err.message).toContain("pkg-b/review");
    expect(err.message).toContain("cosplay skill enable pkg-a/review -p coding");
  });

  test("AC04: visible-name collision between two selected skills fails with remediation command", async () => {
    const { root, paths } = await makeEnv();
    const s1 = await createSkillSource(root, "review-a", { name: "review" });
    const s2 = await createSkillSource(root, "review-b", { name: "review" });
    // Import s1 under pkg-a, then manually add a second colliding registry entry + lock entry under pkg-b
    const imp1 = await importLocalSkill(s1, paths, { namespace: "pkg-a" });
    const imp2Dir = join(paths.registryDir, "pkg-b", "review", imp1.revision);
    await mkdir(join(imp2Dir, "references"), { recursive: true });
    await writeFile(join(imp2Dir, "SKILL.md"), await readFile(join(s2, "SKILL.md"), "utf8"));
    await writeFile(join(imp2Dir, "references", "ref.md"), await readFile(join(s2, "references", "ref.md"), "utf8"));
    const imp2Digest = await computeSkillDirectoryDigest(imp2Dir);

    const lock = await loadSkillsLock(paths.skillsLockFile);
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        ...lock.skills,
        "pkg-b/review": {
          source: s2,
          revision: imp1.revision,
          integrity: imp2Digest,
        },
      },
    });

    let caught: unknown;
    try {
      await resolveProfileSkills({
        profileName: "coding",
        profileSkills: ["pkg-a/review", "pkg-b/review"],
        paths,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SkillResolutionError);
    const err = caught as SkillResolutionError;
    expect(err.code).toBe("VISIBLE_NAME_COLLISION");
    expect(err.message).toContain("pkg-a/review");
    expect(err.message).toContain("pkg-b/review");
    expect(err.message).toContain("cosplay skill disable");
  });

  test("AC04: missing registry dir, missing SKILL.md, and digest mismatch each fail with remediation command", async () => {
    const { root, paths } = await makeEnv();

    // 1. Missing registry dir (git source)
    const missingGitDir = await makeTempDir("cosplay-git-miss-");
    const paths1 = resolveCosplayPaths({ HOME: join(missingGitDir, "home"), XDG_DATA_HOME: join(missingGitDir, "xdg") }, join(missingGitDir, "home"));
    await mkdir(paths1.configDir, { recursive: true });
    await saveSkillsLockAtomic(paths1.skillsLockFile, {
      schema_version: 1,
      skills: {
        "acme/tools/lint": {
          source: "https://github.com/acme/tools.git",
          subpath: "skills/lint",
          revision: "1".repeat(40),
          integrity: `sha256:${"2".repeat(64)}`,
        },
      },
    });

    await expect(
      resolveProfileSkills({
        profileName: "coding",
        profileSkills: ["acme/tools/lint"],
        paths: paths1,
      }),
    ).rejects.toThrow(/cosplay skill install https:\/\/github\.com\/acme\/tools\.git --subpath skills\/lint --rev 1{40}/);

    // 2. Digest mismatch (tampered file in registry)
    const alphaSrc = await createSkillSource(root, "alpha");
    const imp = await importLocalSkill(alphaSrc, paths);
    await writeFile(join(imp.registryPath, "references", "ref.md"), "TAMPERED!\n");

    let digestErr: unknown;
    try {
      await resolveProfileSkills({
        profileName: "coding",
        profileSkills: ["local/alpha"],
        paths,
      });
    } catch (err) {
      digestErr = err;
    }
    expect(digestErr).toBeInstanceOf(SkillResolutionError);
    expect((digestErr as SkillResolutionError).code).toBe("DIGEST_MISMATCH");
    expect((digestErr as SkillResolutionError).message).toContain("cosplay skill import");

    // 3. Missing entry file (SKILL.md removed from registry)
    await rm(join(imp.registryPath, "SKILL.md"));
    let entryErr: unknown;
    try {
      await resolveProfileSkills({
        profileName: "coding",
        profileSkills: ["local/alpha"],
        paths,
      });
    } catch (err) {
      entryErr = err;
    }
    expect(entryErr).toBeInstanceOf(SkillResolutionError);
    expect((entryErr as SkillResolutionError).code).toBe("INVALID_SKILL_ENTRY");
    expect((entryErr as SkillResolutionError).message).toContain("SKILL.md");
    expect((entryErr as SkillResolutionError).message).toContain("cosplay skill import");

    // 4. Windows local path remediation hint does not double backslashes
    const winSource = "C:\\Users\\alice\\My Skills\\alpha";
    const winLock = await loadSkillsLock(paths.skillsLockFile);
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        ...winLock.skills,
        "local/win-missing": {
          source: winSource,
          revision: "3".repeat(64),
          integrity: `sha256:${"3".repeat(64)}`,
        },
      },
    });
    let winErr: unknown;
    try {
      await resolveProfileSkills({
        profileName: "coding",
        profileSkills: ["local/win-missing"],
        paths,
      });
    } catch (err) {
      winErr = err;
    }
    expect(winErr).toBeInstanceOf(SkillResolutionError);
    if (IS_WINDOWS) {
      expect((winErr as SkillResolutionError).remediation).toContain(`cosplay skill import "${winSource}"`);
      expect((winErr as SkillResolutionError).remediation).not.toContain("\\\\");
    }
  });
});

describe("compileEnvironment (content-addressed immutable environment compiler)", () => {
  test("compiles common + profile instructions in order with provenance and materializes verified non-hardlinked skill copies", async () => {
    const { root, paths } = await makeEnv();
    await writeFile(paths.commonInstructionsFile, "# Common\nCOMMON_MARKER_111\n");
    await writeProfile(paths, "coding", {
      instructions: "# Coding\nPROFILE_MARKER_222\n",
      skills: ["local/alpha"],
    });

    const alphaSrc = await createSkillSource(root, "alpha", { withScript: true });
    const imp = await importLocalSkill(alphaSrc, paths);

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
      harnessId: "fake",
      harnessVersion: "0.1.0",
      adapterVersion: "0.1.0",
    });

    expect(compiled.cacheHit).toBe(false);
    expect(compiled.environmentDir).toBe(
      join(paths.environmentsDir, "coding", "fake", compiled.contentHash),
    );
    expect(compiled.instructionsFile).toBe(join(compiled.environmentDir, "AGENTS.md"));
    expect(compiled.instructionSources.map((s) => s.kind)).toEqual(["common", "profile"]);

    // Verify order & provenance of compiled instructions
    const agentsContent = await readFile(compiled.instructionsFile!, "utf8");
    const commonIdx = agentsContent.indexOf("COMMON_MARKER_111");
    const profileIdx = agentsContent.indexOf("PROFILE_MARKER_222");
    expect(commonIdx).toBeGreaterThan(-1);
    expect(profileIdx).toBeGreaterThan(commonIdx);
    expect(agentsContent).toContain(`source="common"`);
    expect(agentsContent).toContain(paths.commonInstructionsFile);
    expect(agentsContent).toContain(`source="profile"`);
    expect(agentsContent).toContain(profile.instructionsPath!);

    // Verify materialized skill copy matches digest and is NOT hardlinked to the registry
    expect(compiled.skills).toHaveLength(1);
    const matSkill = compiled.skills[0]!;
    expect(matSkill.path).toBe(join(compiled.skillsDir, "alpha"));
    expect(await computeSkillDirectoryDigest(matSkill.path)).toBe(imp.integrity);

    const regSkillMdStat = await lstat(join(imp.registryPath, "SKILL.md"));
    const matSkillMdStat = await lstat(join(matSkill.path, "SKILL.md"));
    if (matSkillMdStat.ino !== 0 && regSkillMdStat.ino !== 0) {
      expect(matSkillMdStat.ino).not.toBe(regSkillMdStat.ino);
    }
    expect(matSkillMdStat.nlink).toBe(1);
    expect(regSkillMdStat.nlink).toBe(1);

    const matScriptStat = await lstat(join(matSkill.path, "scripts", "run.sh"));
    if (!IS_WINDOWS) {
      expect(matScriptStat.mode & 0o111).not.toBe(0);
    }

    // Second compile with identical inputs is a verified cache hit
    const compiledAgain = await compileEnvironment({
      paths,
      cosplayConfig,
      profile,
      skills: resolvedSkills,
      harnessId: "fake",
      harnessVersion: "0.1.0",
      adapterVersion: "0.1.0",
    });
    expect(compiledAgain.cacheHit).toBe(true);
    expect(compiledAgain.cacheKey).toBe(compiled.cacheKey);
    expect(compiledAgain.environmentDir).toBe(compiled.environmentDir);
  });

  test("cache key changes when resolved config, instruction contents, skill digests, adapter version, or harness version changes", async () => {
    const { root, paths } = await makeEnv();
    await writeFile(paths.commonInstructionsFile, "# Common v1\n");
    const coding = await writeProfile(paths, "coding", {
      description: "v1",
      instructions: "# Profile v1\n",
      skills: ["local/alpha"],
    });
    const alphaSrc = await createSkillSource(root, "alpha", { body: "# Alpha v1\n" });
    await importLocalSkill(alphaSrc, paths);

    const runCompile = async (overrides?: { harnessVersion?: string; adapterVersion?: string }) => {
      const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
      const profile = await loadProfile("coding", paths);
      const skills = await resolveProfileSkills({
        profileName: profile.name,
        profileSkills: profile.skills,
        globalSkills: cosplayConfig.skills,
        paths,
      });
      return compileEnvironment({
        paths,
        cosplayConfig,
        profile,
        skills,
        harnessId: "fake",
        harnessVersion: overrides?.harnessVersion ?? "0.1.0",
        adapterVersion: overrides?.adapterVersion ?? "0.1.0",
      });
    };

    const base = await runCompile();

    // 1. Harness version change
    const diffHarness = await runCompile({ harnessVersion: "0.2.0" });
    expect(diffHarness.cacheKey).not.toBe(base.cacheKey);
    expect(diffHarness.profileSnapshotHash).toBe(base.profileSnapshotHash);

    // 2. Adapter version change
    const diffAdapter = await runCompile({ adapterVersion: "0.2.0" });
    expect(diffAdapter.cacheKey).not.toBe(base.cacheKey);
    expect(diffAdapter.profileSnapshotHash).toBe(base.profileSnapshotHash);

    // 3. Common instruction content change
    await writeFile(paths.commonInstructionsFile, "# Common v2\n");
    const diffCommonInstr = await runCompile();
    expect(diffCommonInstr.cacheKey).not.toBe(base.cacheKey);
    expect(diffCommonInstr.profileSnapshotHash).not.toBe(base.profileSnapshotHash);

    // 4. Profile instruction content change
    await writeFile(coding.agentsFile, "# Profile v2\n");
    const diffProfileInstr = await runCompile();
    expect(diffProfileInstr.cacheKey).not.toBe(diffCommonInstr.cacheKey);

    // 5. Resolved config change (profile description)
    await writeFile(
      coding.profileFile,
      (await readFile(coding.profileFile, "utf8")).replace("description: v1", "description: v2"),
    );
    const diffConfig = await runCompile();
    expect(diffConfig.cacheKey).not.toBe(diffProfileInstr.cacheKey);

    // 6. Skill digest change (re-import updated skill)
    await writeFile(
      join(alphaSrc, "SKILL.md"),
      "---\nname: alpha\ndescription: Skill alpha v2\n---\n\n# Alpha v2\n",
    );
    await importLocalSkill(alphaSrc, paths);
    const diffSkillDigest = await runCompile();
    expect(diffSkillDigest.cacheKey).not.toBe(diffConfig.cacheKey);
    expect(diffSkillDigest.profileSnapshotHash).not.toBe(diffConfig.profileSnapshotHash);

    // Original immutable environment directory is still intact
    expect(await readFile(base.instructionsFile!, "utf8")).toContain("# Common v1");
  });

  test("atomic publication under concurrent launches succeeds cleanly with no leftover tmp dirs", async () => {
    const { root, paths } = await makeEnv();
    await writeFile(paths.commonInstructionsFile, "# Common\n");
    await writeProfile(paths, "coding", { skills: ["local/alpha", "local/beta"] });

    const alphaSrc = await createSkillSource(root, "alpha");
    const betaSrc = await createSkillSource(root, "beta");
    await importLocalSkill(alphaSrc, paths);
    await importLocalSkill(betaSrc, paths);

    const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
    const profile = await loadProfile("coding", paths);
    const skills = await resolveProfileSkills({
      profileName: profile.name,
      profileSkills: profile.skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        compileEnvironment({
          paths,
          cosplayConfig,
          profile,
          skills,
          harnessId: "fake",
          harnessVersion: "0.1.0",
          adapterVersion: "0.1.0",
        }),
      ),
    );

    const uniqueKeys = new Set(results.map((r) => r.cacheKey));
    expect(uniqueKeys.size).toBe(1);
    expect(results.filter((r) => !r.cacheHit).length).toBeGreaterThanOrEqual(1);

    // Verify published skills match digests and tmpDir has no leftover staging dirs
    for (const skill of skills) {
      const matDir = join(results[0]!.skillsDir, skill.visibleName);
      expect(await computeSkillDirectoryDigest(matDir)).toBe(skill.integrity);
    }

    const tmpEntries = await readdir(paths.tmpDir).catch(() => []);
    expect(tmpEntries).toEqual([]);
  });

  test("rejects corrupted cached environment instead of silently using or mutating it", async () => {
    const { root, paths } = await makeEnv();
    await writeProfile(paths, "coding", { skills: ["local/alpha"] });
    const alphaSrc = await createSkillSource(root, "alpha");
    await importLocalSkill(alphaSrc, paths);

    const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
    const profile = await loadProfile("coding", paths);
    const skills = await resolveProfileSkills({
      profileName: profile.name,
      profileSkills: profile.skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });

    const compiled = await compileEnvironment({
      paths,
      cosplayConfig,
      profile,
      skills,
      harnessId: "fake",
      harnessVersion: "0.1.0",
      adapterVersion: "0.1.0",
    });

    // Tamper with a materialized skill inside the cached environment
    await writeFile(join(compiled.skillsDir, "alpha", "references", "ref.md"), "CORRUPTED\n");

    await expect(
      compileEnvironment({
        paths,
        cosplayConfig,
        profile,
        skills,
        harnessId: "fake",
        harnessVersion: "0.1.0",
        adapterVersion: "0.1.0",
      }),
    ).rejects.toThrow(/integrity|corrupt/i);
  });

  test("hardlink verification guards against filesystems reporting ino === 0 while still catching nlink > 1 or matching non-zero inodes", () => {
    expect(isHardlinkedFileStat({ ino: 0 }, { ino: 0, nlink: 1 })).toBe(false);
    expect(isHardlinkedFileStat({ ino: 0 }, { ino: 0, nlink: 2 })).toBe(true);
    expect(isHardlinkedFileStat({ ino: 12345 }, { ino: 12345, nlink: 1 })).toBe(true);
    expect(isHardlinkedFileStat({ ino: 12345 }, { ino: 67890, nlink: 1 })).toBe(false);
    expect(isHardlinkedFileStat({ ino: 12345 }, { ino: 67890, nlink: 2 })).toBe(true);
  });

  test("publishImmutableRevision handles Windows EPERM/EACCES directory-rename conflicts (verifying target integrity) and transient lock retries", async () => {
    const { root, paths } = await makeEnv();
    const alphaSrc = await createSkillSource(root, "alpha");
    const inspection = await inspectSkillDirectory(alphaSrc);
    const revDir = join(paths.registryDir, "local", "alpha", inspection.revision);

    // 1. Concurrent publish wins right before rename -> Windows throws EPERM/EACCES -> verifies integrity & reuses cleanly
    for (const conflictCode of ["EPERM", "EACCES"] as const) {
      const targetDir = join(paths.registryDir, "local", `alpha-${conflictCode}`, inspection.revision);
      await publishImmutableRevision(
        inspection.entries,
        inspection.integrity,
        targetDir,
        paths.tmpDir,
        "test-stage-",
        {
          platform: "win32",
          renameFn: async (_stage, dest) => {
            // Simulate concurrent winner already moving a valid copy into dest before throwing EPERM/EACCES
            await publishImmutableRevision(inspection.entries, inspection.integrity, dest, paths.tmpDir);
            const err = new Error(`simulated ${conflictCode}`) as NodeJS.ErrnoException;
            err.code = conflictCode;
            throw err;
          },
          sleepFn: async () => {},
        },
      );
      expect(await computeSkillDirectoryDigest(targetDir)).toBe(inspection.integrity);
    }

    // 2. Concurrent target is corrupted when EPERM occurs -> MUST reject (fail closed)
    const corruptTarget = join(paths.registryDir, "local", "alpha-corrupt", inspection.revision);
    await expect(
      publishImmutableRevision(
        inspection.entries,
        inspection.integrity,
        corruptTarget,
        paths.tmpDir,
        "test-stage-",
        {
          platform: "win32",
          renameFn: async (_stage, dest) => {
            await mkdir(dest, { recursive: true });
            await writeFile(join(dest, "SKILL.md"), "---\nname: alpha\ndescription: bad\n---\ncorrupt\n");
            const err = new Error("simulated EPERM") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          },
          sleepFn: async () => {},
        },
      ),
    ).rejects.toThrow(/integrity|mismatch|EPERM/i);

    // 3. Transient EPERM when target does NOT exist yet retries and succeeds
    let attempts = 0;
    const { rename } = await import("node:fs/promises");
    await publishImmutableRevision(
      inspection.entries,
      inspection.integrity,
      revDir,
      paths.tmpDir,
      "test-stage-",
      {
        platform: "win32",
        renameFn: async (src, dest) => {
          attempts += 1;
          if (attempts < 2) {
            const err = new Error("transient EPERM") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          }
          await rename(src, dest);
        },
        sleepFn: async () => {},
      },
    );
    expect(attempts).toBe(2);
    expect(await computeSkillDirectoryDigest(revDir)).toBe(inspection.integrity);
    expect(await readdir(paths.tmpDir)).toEqual([]);
  });

  test("compileEnvironment handles Windows EPERM/EACCES directory-rename conflict by verifying existing environment before reusing", async () => {
    const { root, paths } = await makeEnv();
    await writeProfile(paths, "coding", { skills: ["local/alpha"] });
    const alphaSrc = await createSkillSource(root, "alpha");
    await importLocalSkill(alphaSrc, paths);

    const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
    const profile = await loadProfile("coding", paths);
    const skills = await resolveProfileSkills({
      profileName: profile.name,
      profileSkills: profile.skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });

    const compiled = await compileEnvironment({
      paths,
      cosplayConfig,
      profile,
      skills,
      harnessId: "fake",
      harnessVersion: "0.1.0",
      adapterVersion: "0.1.0",
      publishOptions: {
        platform: "win32",
        renameFn: async (_stage, dest) => {
          // Simulate a concurrent winner publishing the exact same environment right before rename fails with EACCES
          await compileEnvironment({
            paths,
            cosplayConfig,
            profile,
            skills,
            harnessId: "fake",
            harnessVersion: "0.1.0",
            adapterVersion: "0.1.0",
          });
          expect(dest).toBeTruthy();
          const err = new Error("simulated EACCES") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        },
        sleepFn: async () => {},
      },
    });
    expect(compiled.cacheHit).toBe(true);
    expect(await readdir(paths.tmpDir)).toEqual([]);
  });
});
