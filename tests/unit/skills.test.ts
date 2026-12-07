import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import { computeSkillDirectoryDigest } from "../../src/skills/digest.ts";
import { importLocalSkill, type LocalSkillPreImportInfo } from "../../src/skills/import.ts";
import { listSkills } from "../../src/skills/list.ts";
import { loadSkillsLock, saveSkillsLockAtomic } from "../../src/skills/lockfile.ts";
import { inspectSkillDirectory, validateSkillFrontmatter } from "../../src/skills/validate.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-skills-test-"): Promise<string> {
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

describe("resolveCosplayPaths skillsLockFile", () => {
  test("places skills.lock.yaml under ~/.cosplay", () => {
    const paths = resolveCosplayPaths({}, "/tmp/fake-home");
    expect(paths.skillsLockFile).toBe("/tmp/fake-home/.cosplay/skills.lock.yaml");
  });
});

describe("validateSkillFrontmatter", () => {
  test("parses valid frontmatter with required name and description plus extra fields", () => {
    const raw = [
      "---",
      "name: code-review",
      "description: Review pull requests carefully.",
      "license: MIT",
      "metadata:",
      "  author: team",
      "---",
      "",
      "# Code Review",
      "Instructions here.",
    ].join("\n");

    const parsed = validateSkillFrontmatter(raw, "/tmp/code-review/SKILL.md");
    expect(parsed.name).toBe("code-review");
    expect(parsed.description).toBe("Review pull requests carefully.");
  });

  test("supports CRLF line endings and body containing horizontal rules", () => {
    const raw =
      "---\r\nname: my_skill.v1\r\ndescription: Handles CRLF\r\n---\r\n\r\n# Heading\r\n---\r\nMore text\r\n";
    const parsed = validateSkillFrontmatter(raw, "/tmp/SKILL.md");
    expect(parsed.name).toBe("my_skill.v1");
    expect(parsed.description).toBe("Handles CRLF");
  });

  test("rejects missing, unclosed, or malformed frontmatter with file path", () => {
    expect(() => validateSkillFrontmatter("# No frontmatter\n", "/tmp/a/SKILL.md")).toThrow(
      "/tmp/a/SKILL.md",
    );
    expect(() =>
      validateSkillFrontmatter("---\nname: foo\ndescription: bar\n", "/tmp/b/SKILL.md"),
    ).toThrow("/tmp/b/SKILL.md");
    expect(() =>
      validateSkillFrontmatter("---\nname: [unterminated\n---\n", "/tmp/c/SKILL.md"),
    ).toThrow("/tmp/c/SKILL.md");
    expect(() => validateSkillFrontmatter("---\n- not-an-object\n---\n", "/tmp/d/SKILL.md")).toThrow(
      "/tmp/d/SKILL.md",
    );
  });

  test("rejects missing or invalid name and description, including path traversal names", () => {
    expect(() =>
      validateSkillFrontmatter("---\ndescription: only desc\n---\n", "/tmp/SKILL.md"),
    ).toThrow("name");
    expect(() =>
      validateSkillFrontmatter("---\nname: valid-name\n---\n", "/tmp/SKILL.md"),
    ).toThrow("description");
    expect(() =>
      validateSkillFrontmatter("---\nname: valid-name\ndescription: '   '\n---\n", "/tmp/SKILL.md"),
    ).toThrow("description");

    for (const badName of ["../escape", "a/b", "a\\b", ".hidden", "has spaces", "..", ""]) {
      const content = `---\nname: ${JSON.stringify(badName)}\ndescription: test\n---\n`;
      expect(() => validateSkillFrontmatter(content, "/tmp/SKILL.md")).toThrow("name");
    }
  });
});

describe("inspectSkillDirectory and computeSkillDirectoryDigest", () => {
  test("inspects a full skill directory, detects executable scripts, and computes deterministic digest", async () => {
    const root = await makeTempDir();
    const dirA = join(root, "skill-a");
    const dirB = join(root, "nested", "skill-b-copy");

    for (const dir of [dirA, dirB]) {
      await mkdir(join(dir, "references"), { recursive: true });
      await mkdir(join(dir, "scripts"), { recursive: true });
      await mkdir(join(dir, "assets"), { recursive: true });
      await mkdir(join(dir, "empty-dir"), { recursive: true });
    }

    const skillMd = "---\nname: alpha-tool\ndescription: Helpful tool.\n---\n# Alpha\n";
    const refMd = "Reference guide.\n";
    const scriptSh = "#!/usr/bin/env bash\necho hi\n";
    const helperPy = "print('helper')\n";
    const binaryAsset = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);

    // Write files in different order across dirA and dirB
    await writeFile(join(dirA, "SKILL.md"), skillMd);
    await writeFile(join(dirA, "references", "guide.md"), refMd);
    await writeFile(join(dirA, "scripts", "run.sh"), scriptSh);
    await chmod(join(dirA, "scripts", "run.sh"), 0o755);
    await writeFile(join(dirA, "scripts", "helper.py"), helperPy);
    await writeFile(join(dirA, "assets", "icon.bin"), binaryAsset);

    await writeFile(join(dirB, "assets", "icon.bin"), binaryAsset);
    await writeFile(join(dirB, "scripts", "helper.py"), helperPy);
    await writeFile(join(dirB, "scripts", "run.sh"), scriptSh);
    await chmod(join(dirB, "scripts", "run.sh"), 0o755);
    await writeFile(join(dirB, "references", "guide.md"), refMd);
    await writeFile(join(dirB, "SKILL.md"), skillMd);

    const inspectionA = await inspectSkillDirectory(dirA);
    const inspectionB = await inspectSkillDirectory(dirB);

    expect(inspectionA.frontmatter.name).toBe("alpha-tool");
    expect(inspectionA.frontmatter.description).toBe("Helpful tool.");
    expect(inspectionA.executableScripts).toEqual(["scripts/helper.py", "scripts/run.sh"]);
    expect(inspectionA.integrity).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(inspectionA.integrity).toBe(inspectionB.integrity);
    expect(await computeSkillDirectoryDigest(dirA)).toBe(inspectionA.integrity);

    // Changing executable bit changes the digest
    await chmod(join(dirB, "scripts", "run.sh"), 0o644);
    const digestAfterChmod = await computeSkillDirectoryDigest(dirB);
    expect(digestAfterChmod).not.toBe(inspectionA.integrity);

    // Changing content changes the digest
    await chmod(join(dirB, "scripts", "run.sh"), 0o755);
    await writeFile(join(dirB, "references", "guide.md"), "Modified guide.\n");
    const digestAfterEdit = await computeSkillDirectoryDigest(dirB);
    expect(digestAfterEdit).not.toBe(inspectionA.integrity);
  });

  test("reports zero executable scripts for a pure markdown and asset skill", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "references"), { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: docs-only\ndescription: Pure documentation skill.\n---\n# Docs\n",
    );
    await writeFile(join(dir, "references", "notes.md"), "Some notes.\n");

    const inspection = await inspectSkillDirectory(dir);
    expect(inspection.executableScripts).toEqual([]);
  });

  test("detects extensionless non-executable shebang files as executable scripts", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "tools"), { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: shebang-skill\ndescription: Has a shebang tool.\n---\n# Shebang\n",
    );
    await writeFile(join(dir, "tools", "runner"), "#!/usr/bin/env python3\nprint('hi')\n");

    const inspection = await inspectSkillDirectory(dir);
    expect(inspection.executableScripts).toEqual(["tools/runner"]);
  });

  test("rejects missing SKILL.md", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "README.md"), "# Not a skill\n");
    await expect(inspectSkillDirectory(dir)).rejects.toThrow(/SKILL\.md/);
  });

  test("rejects relative, absolute, chained, dangling, and cyclic escaping symlinks", async () => {
    const root = await makeTempDir();
    const outsideFile = join(root, "secret.txt");
    await writeFile(outsideFile, "TOP_SECRET\n");

    async function makeBaseSkill(name: string): Promise<string> {
      const dir = join(root, name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: Test skill\n---\n# Test\n`,
      );
      return dir;
    }

    // Relative escaping symlink
    const relSkill = await makeBaseSkill("rel-escape");
    await symlink("../secret.txt", join(relSkill, "leak.txt"));
    await expect(inspectSkillDirectory(relSkill)).rejects.toThrow(/symlink/i);

    // Absolute symlink
    const absSkill = await makeBaseSkill("abs-escape");
    await symlink(outsideFile, join(absSkill, "abs-leak.txt"));
    await expect(inspectSkillDirectory(absSkill)).rejects.toThrow(/symlink/i);

    // Chained symlink escaping root
    const chainSkill = await makeBaseSkill("chain-escape");
    await symlink("../secret.txt", join(chainSkill, "hop1"));
    await symlink("./hop1", join(chainSkill, "hop2"));
    await expect(inspectSkillDirectory(chainSkill)).rejects.toThrow(/symlink/i);

    // Dangling symlink
    const danglingSkill = await makeBaseSkill("dangling-link");
    await symlink("./does-not-exist.txt", join(danglingSkill, "broken.txt"));
    await expect(inspectSkillDirectory(danglingSkill)).rejects.toThrow(/symlink/i);

    // Cyclic symlink
    const cycleSkill = await makeBaseSkill("cycle-link");
    await symlink("b", join(cycleSkill, "a"));
    await symlink("a", join(cycleSkill, "b"));
    await expect(inspectSkillDirectory(cycleSkill)).rejects.toThrow(/symlink/i);
  });

  test("accepts safe internal relative symlink inside skill directory", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "references"), { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: internal-link\ndescription: Skill with safe internal symlink.\n---\n# Internal\n",
    );
    await writeFile(join(dir, "references", "canonical.md"), "Canonical content\n");
    await symlink("canonical.md", join(dir, "references", "alias.md"));

    const inspection = await inspectSkillDirectory(dir);
    expect(inspection.frontmatter.name).toBe("internal-link");
    expect(inspection.entries.some((e) => e.relPath === "references/alias.md" && e.kind === "symlink")).toBe(
      true,
    );
  });

  test("rejects transient root-escaping symlink like ../<dir-name>/SKILL.md", async () => {
    const root = await makeTempDir();
    const skillDir = join(root, "bounce-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: bounce-skill\ndescription: Bounces outside root.\n---\n# Bounce\n",
    );
    await symlink(`../${basename(skillDir)}/SKILL.md`, join(skillDir, "bounce.md"));

    await expect(inspectSkillDirectory(skillDir)).rejects.toThrow(/symlink/i);
  });
});

describe("skills lockfile schema and atomic IO", () => {
  test("returns empty lockfile when file does not exist and round-trips deterministically", async () => {
    const dir = await makeTempDir();
    const lockPath = join(dir, "skills.lock.yaml");

    const empty = await loadSkillsLock(lockPath);
    expect(empty).toEqual({ schema_version: 1, skills: {} });

    const digestA = "a".repeat(64);
    const digestB = "b".repeat(64);
    await saveSkillsLockAtomic(lockPath, {
      schema_version: 1,
      skills: {
        "local/zeta": {
          source: "/tmp/zeta",
          revision: digestB,
          integrity: `sha256:${digestB}`,
        },
        "local/alpha": {
          source: "/tmp/alpha",
          revision: digestA,
          integrity: `sha256:${digestA}`,
        },
      },
    });

    const raw = await readFile(lockPath, "utf8");
    expect(raw.indexOf("local/alpha")).toBeLessThan(raw.indexOf("local/zeta"));

    const loaded = await loadSkillsLock(lockPath);
    expect(loaded.skills["local/alpha"]?.integrity).toBe(`sha256:${digestA}`);
    expect(loaded.skills["local/zeta"]?.source).toBe("/tmp/zeta");
  });

  test("rejects invalid lockfile schema, unqualified IDs, and path traversal fields", async () => {
    const dir = await makeTempDir();

    const badCases: Array<{ name: string; yaml: string; match: RegExp }> = [
      {
        name: "bad-version.yaml",
        yaml: "schema_version: 2\nskills: {}\n",
        match: /schema_version/,
      },
      {
        name: "unqualified-id.yaml",
        yaml: `schema_version: 1\nskills:\n  shortonly:\n    source: /tmp/x\n    revision: ${"a".repeat(64)}\n    integrity: sha256:${"a".repeat(64)}\n`,
        match: /qualified|skills/,
      },
      {
        name: "traversal-id.yaml",
        yaml: `schema_version: 1\nskills:\n  ../evil/skill:\n    source: /tmp/x\n    revision: ${"a".repeat(64)}\n    integrity: sha256:${"a".repeat(64)}\n`,
        match: /skills/,
      },
      {
        name: "traversal-rev.yaml",
        yaml: `schema_version: 1\nskills:\n  local/x:\n    source: /tmp/x\n    revision: ../bad\n    integrity: sha256:${"a".repeat(64)}\n`,
        match: /revision/,
      },
      {
        name: "bad-integrity.yaml",
        yaml: "schema_version: 1\nskills:\n  local/x:\n    source: /tmp/x\n    revision: abc123\n    integrity: md5:1234\n",
        match: /integrity/,
      },
    ];

    for (const c of badCases) {
      const p = join(dir, c.name);
      await writeFile(p, c.yaml);
      await expect(loadSkillsLock(p)).rejects.toThrow(c.match);
    }
  });
});

describe("importLocalSkill", () => {
  async function createSampleSkill(
    parentDir: string,
    folderName: string,
    opts?: { name?: string; description?: string; body?: string; withScript?: boolean },
  ): Promise<string> {
    const skillDir = join(parentDir, folderName);
    await mkdir(join(skillDir, "references"), { recursive: true });
    await mkdir(join(skillDir, "assets"), { recursive: true });
    await mkdir(join(skillDir, "empty-notes"), { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        `name: ${opts?.name ?? folderName}`,
        `description: ${opts?.description ?? "Sample skill description"}`,
        "---",
        "",
        opts?.body ?? "# Sample Skill\nFollow these steps.\n",
      ].join("\n"),
    );
    await writeFile(join(skillDir, "references", "checklist.md"), "- Step 1\n- Step 2\n");
    await writeFile(join(skillDir, "assets", "blob.bin"), new Uint8Array([1, 2, 3, 255, 0, 42]));

    if (opts?.withScript !== false) {
      await mkdir(join(skillDir, "scripts"), { recursive: true });
      const scriptPath = join(skillDir, "scripts", "check.sh");
      await writeFile(scriptPath, "#!/usr/bin/env bash\necho ok\n");
      await chmod(scriptPath, 0o755);
    }
    return skillDir;
  }

  test("imports whole skill directory atomically, reports scripts before write, leaves source untouched, and never enables profiles", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: xdgDataHome }, homeDir);

    // Existing profile must stay completely untouched (AC02)
    const codingProfileDir = join(paths.profilesDir, "coding");
    await mkdir(codingProfileDir, { recursive: true });
    const profileYamlPath = join(codingProfileDir, "profile.yaml");
    const initialProfileYaml = "schema_version: 1\nname: coding\nskills: []\n";
    await writeFile(profileYamlPath, initialProfileYaml);

    const sourceDir = await createSampleSkill(root, "tdd-helper");
    const sourceReal = await realpath(sourceDir);
    const sourceDigestBefore = await computeSkillDirectoryDigest(sourceDir);

    let preImportSeen: LocalSkillPreImportInfo | undefined;
    let registryExistedBeforeCallback = true;
    let lockExistedBeforeCallback = true;

    const result = await importLocalSkill(sourceDir, paths, {
      onBeforeImport: async (info) => {
        preImportSeen = info;
        registryExistedBeforeCallback = await stat(paths.registryDir)
          .then(() => true)
          .catch(() => false);
        lockExistedBeforeCallback = await stat(paths.skillsLockFile)
          .then(() => true)
          .catch(() => false);
      },
    });

    expect(result.status).toBe("imported");
    expect(result.id).toBe("local/tdd-helper");
    expect(result.package).toBe("local");
    expect(result.name).toBe("tdd-helper");
    expect(result.source).toBe(sourceReal);
    expect(result.integrity).toBe(sourceDigestBefore);
    expect(result.executableScripts).toEqual(["scripts/check.sh"]);

    // Pre-import callback ran BEFORE any writes to registry or lockfile
    expect(preImportSeen).toBeDefined();
    expect(preImportSeen?.executableScripts).toEqual(["scripts/check.sh"]);
    expect(preImportSeen?.id).toBe("local/tdd-helper");
    expect(registryExistedBeforeCallback).toBe(false);
    expect(lockExistedBeforeCallback).toBe(false);

    // Whole directory preserved in immutable registry revision
    const revDir = join(paths.registryDir, "local", "tdd-helper", result.revision);
    expect(result.registryPath).toBe(revDir);
    expect(await computeSkillDirectoryDigest(revDir)).toBe(result.integrity);
    expect(await readFile(join(revDir, "references", "checklist.md"), "utf8")).toBe(
      "- Step 1\n- Step 2\n",
    );
    expect(new Uint8Array(await readFile(join(revDir, "assets", "blob.bin")))).toEqual(
      new Uint8Array([1, 2, 3, 255, 0, 42]),
    );
    expect((await stat(join(revDir, "empty-notes"))).isDirectory()).toBe(true);
    const regScriptStat = await lstat(join(revDir, "scripts", "check.sh"));
    expect((regScriptStat.mode & 0o111) !== 0).toBe(true);
    // Must not hardlink to source
    const srcScriptStat = await lstat(join(sourceDir, "scripts", "check.sh"));
    expect(regScriptStat.ino).not.toBe(srcScriptStat.ino);

    // Source directory untouched
    expect(await computeSkillDirectoryDigest(sourceDir)).toBe(sourceDigestBefore);

    // Lockfile pinned accurately
    const lock = await loadSkillsLock(paths.skillsLockFile);
    expect(lock.skills["local/tdd-helper"]).toEqual({
      source: sourceReal,
      revision: result.revision,
      integrity: result.integrity,
    });

    // No profile enabled implicitly and no cosplay.yaml created (AC02)
    expect(await readFile(profileYamlPath, "utf8")).toBe(initialProfileYaml);
    const cosplayYamlExists = await stat(paths.cosplayFile)
      .then(() => true)
      .catch(() => false);
    expect(cosplayYamlExists).toBe(false);

    // No leftover temp staging dirs
    const tmpEntries = await readdir(paths.tmpDir).catch(() => []);
    expect(tmpEntries).toEqual([]);
  });

  test("is idempotent on identical re-import and publishes a new immutable revision on source update without mutating previous revision", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));
    const sourceDir = await createSampleSkill(root, "evolving", { body: "# Version 1\n" });

    const first = await importLocalSkill(sourceDir, paths);
    expect(first.status).toBe("imported");
    const firstSkillMdIno = (await lstat(join(first.registryPath, "SKILL.md"))).ino;

    // Re-import unchanged -> idempotent, stored once, existing revision untouched
    const second = await importLocalSkill(sourceDir, paths);
    expect(second.status).toBe("unchanged");
    expect(second.revision).toBe(first.revision);
    expect(second.integrity).toBe(first.integrity);
    expect((await lstat(join(first.registryPath, "SKILL.md"))).ino).toBe(firstSkillMdIno);

    // Update source -> new immutable revision published, old revision untouched!
    await writeFile(
      join(sourceDir, "SKILL.md"),
      "---\nname: evolving\ndescription: Sample skill description\n---\n\n# Version 2\n",
    );
    const third = await importLocalSkill(sourceDir, paths);
    expect(third.status).toBe("updated");
    expect(third.revision).not.toBe(first.revision);
    expect(third.registryPath).not.toBe(first.registryPath);

    // Previous revision is still intact and unchanged
    expect(await readFile(join(first.registryPath, "SKILL.md"), "utf8")).toContain("# Version 1");
    expect(await computeSkillDirectoryDigest(first.registryPath)).toBe(first.integrity);
    // New revision has Version 2
    expect(await readFile(join(third.registryPath, "SKILL.md"), "utf8")).toContain("# Version 2");
    expect(await computeSkillDirectoryDigest(third.registryPath)).toBe(third.integrity);

    // Lockfile points to new revision
    const lock = await loadSkillsLock(paths.skillsLockFile);
    expect(lock.skills["local/evolving"]?.revision).toBe(third.revision);
  });

  test("rejects duplicate visible names from different sources or packages with zero writes", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    const sourceA = await createSampleSkill(root, "dir-a", { name: "shared-name" });
    const sourceB = await createSampleSkill(root, "dir-b", { name: "shared-name" });
    const sourceCase = await createSampleSkill(root, "dir-c", { name: "Shared-Name" });

    const first = await importLocalSkill(sourceA, paths);
    const lockBefore = await readFile(paths.skillsLockFile, "utf8");

    // Different source with exact same visible name -> rejected
    await expect(importLocalSkill(sourceB, paths)).rejects.toThrow(/duplicate visible/i);
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);

    // Different source with case-colliding visible name -> rejected
    await expect(importLocalSkill(sourceCase, paths)).rejects.toThrow(/duplicate visible/i);
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);

    // Existing skill from another package in lockfile -> rejected
    const fakeDigest = "c".repeat(64);
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        ...(await loadSkillsLock(paths.skillsLockFile)).skills,
        "acme/toolkit/external-skill": {
          source: "https://example.com/acme/toolkit.git",
          revision: fakeDigest,
          integrity: `sha256:${fakeDigest}`,
        },
      },
    });
    const lockWithExternal = await readFile(paths.skillsLockFile, "utf8");
    const conflictingLocal = await createSampleSkill(root, "ext-local", {
      name: "external-skill",
    });

    await expect(importLocalSkill(conflictingLocal, paths)).rejects.toThrow(/duplicate visible/i);
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockWithExternal);
    const registryNamespaces = await readdir(join(paths.registryDir, "local"));
    expect(registryNamespaces).toEqual(["shared-name"]);
    expect(await computeSkillDirectoryDigest(first.registryPath)).toBe(first.integrity);
  });

  test("rejects escaping symlink and unsafe namespace with zero writes outside or inside registry", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));
    const outsideTarget = join(root, "outside-secret.txt");
    await writeFile(outsideTarget, "DO_NOT_COPY\n");

    const badSkill = await createSampleSkill(root, "malicious");
    await symlink("../outside-secret.txt", join(badSkill, "escape.txt"));

    await expect(importLocalSkill(badSkill, paths)).rejects.toThrow(/symlink/i);
    expect(await stat(paths.registryDir).then(() => true).catch(() => false)).toBe(false);
    expect(await stat(paths.skillsLockFile).then(() => true).catch(() => false)).toBe(false);

    const goodSkill = await createSampleSkill(root, "clean-skill");
    await expect(
      importLocalSkill(goodSkill, paths, { namespace: "../escape" }),
    ).rejects.toThrow(/namespace/i);
    expect(await stat(paths.registryDir).then(() => true).catch(() => false)).toBe(false);
    expect(await stat(paths.skillsLockFile).then(() => true).catch(() => false)).toBe(false);
  });

  test("interrupted import before lockfile commit leaves previous lockfile byte-identical and valid", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    const skill1 = await createSampleSkill(root, "stable-skill");
    const first = await importLocalSkill(skill1, paths);
    const lockBefore = await readFile(paths.skillsLockFile, "utf8");

    const skill2 = await createSampleSkill(root, "interrupted-skill");
    await expect(
      importLocalSkill(skill2, paths, {
        onBeforeLockfileWrite: async () => {
          throw new Error("Simulated SIGINT interruption before lockfile write");
        },
      }),
    ).rejects.toThrow("Simulated SIGINT interruption");

    // Previous lockfile is byte-identical and still loads cleanly
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    const lockAfter = await loadSkillsLock(paths.skillsLockFile);
    expect(Object.keys(lockAfter.skills)).toEqual(["local/stable-skill"]);
    expect(lockAfter.skills["local/stable-skill"]?.revision).toBe(first.revision);
    expect(await computeSkillDirectoryDigest(first.registryPath)).toBe(first.integrity);
  });
});

describe("listSkills", () => {
  test("returns empty list when lockfile and profiles directory do not exist", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    const result = await listSkills(paths);
    expect(result).toEqual({ skills: [] });
  });

  test("lists registry entries with package and profile usage and filters by profile", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    const revA = "1".repeat(64);
    const revB = "2".repeat(64);
    const revC = "3".repeat(64);
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        "local/alpha": {
          source: "/tmp/alpha",
          revision: revA,
          integrity: `sha256:${revA}`,
        },
        "local/beta": {
          source: "/tmp/beta",
          revision: revB,
          integrity: `sha256:${revB}`,
        },
        "acme/kit/gamma": {
          source: "https://example.com/acme/kit.git",
          subpath: "skills/gamma",
          revision: revC,
          integrity: `sha256:${revC}`,
        },
      },
    });

    const codingDir = join(paths.profilesDir, "coding");
    const marketingDir = join(paths.profilesDir, "marketing");
    await mkdir(codingDir, { recursive: true });
    await mkdir(marketingDir, { recursive: true });

    await writeFile(
      join(codingDir, "profile.yaml"),
      [
        "schema_version: 1",
        "name: coding",
        "skills:",
        "  - local/alpha",
        "  - gamma", // unambiguous short name
      ].join("\n"),
    );
    await writeFile(
      join(marketingDir, "profile.yaml"),
      [
        "schema_version: 1",
        "name: marketing",
        "skills:",
        "  - local/alpha",
      ].join("\n"),
    );

    const all = await listSkills(paths);
    expect(all.profile).toBeUndefined();
    expect(all.skills).toEqual([
      {
        id: "acme/kit/gamma",
        package: "acme/kit",
        name: "gamma",
        source: "https://example.com/acme/kit.git",
        subpath: "skills/gamma",
        revision: revC,
        integrity: `sha256:${revC}`,
        profiles: ["coding"],
      },
      {
        id: "local/alpha",
        package: "local",
        name: "alpha",
        source: "/tmp/alpha",
        revision: revA,
        integrity: `sha256:${revA}`,
        profiles: ["coding", "marketing"],
      },
      {
        id: "local/beta",
        package: "local",
        name: "beta",
        source: "/tmp/beta",
        revision: revB,
        integrity: `sha256:${revB}`,
        profiles: [],
      },
    ]);

    const codingOnly = await listSkills(paths, { profile: "coding" });
    expect(codingOnly.profile).toBe("coding");
    expect(codingOnly.skills.map((s) => s.id)).toEqual(["acme/kit/gamma", "local/alpha"]);

    const marketingOnly = await listSkills(paths, { profile: "marketing" });
    expect(marketingOnly.skills.map((s) => s.id)).toEqual(["local/alpha"]);

    await expect(listSkills(paths, { profile: "nonexistent" })).rejects.toThrow(/nonexistent/);
    await expect(listSkills(paths, { profile: "../escape" })).rejects.toThrow(/profile/i);
  });

  test("handles empty profile filter cleanly and does not attribute ambiguous short names", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    const rev1 = "4".repeat(64);
    const rev2 = "5".repeat(64);
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        "org-a/pkg/tool": {
          source: "https://example.com/a.git",
          revision: rev1,
          integrity: `sha256:${rev1}`,
        },
        "org-b/pkg/tool": {
          source: "https://example.com/b.git",
          revision: rev2,
          integrity: `sha256:${rev2}`,
        },
      },
    });

    const emptyProfileDir = join(paths.profilesDir, "empty");
    const ambigProfileDir = join(paths.profilesDir, "ambig");
    await mkdir(emptyProfileDir, { recursive: true });
    await mkdir(ambigProfileDir, { recursive: true });
    await writeFile(
      join(emptyProfileDir, "profile.yaml"),
      "schema_version: 1\nname: empty\nskills: []\n",
    );
    await writeFile(
      join(ambigProfileDir, "profile.yaml"),
      "schema_version: 1\nname: ambig\nskills:\n  - tool\n",
    );

    const emptyResult = await listSkills(paths, { profile: "empty" });
    expect(emptyResult).toEqual({ profile: "empty", skills: [] });

    const allResult = await listSkills(paths);
    expect(allResult.skills.map((s) => s.profiles)).toEqual([[], []]);
  });
});
