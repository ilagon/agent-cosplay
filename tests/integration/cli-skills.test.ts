import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { computeSkillDirectoryDigest } from "../../src/skills/digest.ts";
import { loadSkillsLock } from "../../src/skills/lockfile.ts";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  makeTempDirWithCleanup,
  runCliSubprocess,
  runSubprocess,
} from "../helpers/process.ts";

const IS_WINDOWS = process.platform === "win32";
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-cli-skills-"): Promise<string> {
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
    lockFile: join(homeDir, ".cosplay", "skills.lock.yaml"),
    registryDir: join(xdgDataHome, "cosplay", "registry"),
    env: buildIsolatedEnv({
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_DATA_HOME: xdgDataHome,
    }),
  };
}

async function createSkillFixture(
  parentDir: string,
  folderName: string,
  opts?: {
    name?: string;
    description?: string;
    body?: string;
    withScript?: boolean;
    initGit?: boolean;
    env?: Record<string, string>;
  },
): Promise<string> {
  const skillDir = join(parentDir, folderName);
  await mkdir(join(skillDir, "references"), { recursive: true });
  await mkdir(join(skillDir, "assets"), { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    [
      "---",
      `name: ${opts?.name ?? folderName}`,
      `description: ${opts?.description ?? "Fixture skill for CLI integration tests."}`,
      "---",
      "",
      opts?.body ?? "# Fixture Skill\nDo great work.\n",
    ].join("\n"),
  );
  await writeFile(join(skillDir, "references", "guide.md"), "Reference details.\n");
  await writeFile(join(skillDir, "assets", "data.bin"), new Uint8Array([0x00, 0xde, 0xad, 0xbe, 0xef]));

  if (opts?.withScript) {
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    const scriptPath = join(skillDir, "scripts", "lint.sh");
    await writeFile(scriptPath, "#!/usr/bin/env bash\necho lint\n");
    await chmod(scriptPath, 0o755);
  }

  if (opts?.initGit) {
    const gitEnv = {
      ...(opts.env ?? { PATH: process.env.PATH ?? "/usr/bin:/bin" }),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    expect((await runCmd(["git", "init", "-q"], { cwd: skillDir, env: gitEnv })).exitCode).toBe(0);
    expect((await runCmd(["git", "add", "."], { cwd: skillDir, env: gitEnv })).exitCode).toBe(0);
    expect(
      (await runCmd(["git", "commit", "-q", "-m", "init"], { cwd: skillDir, env: gitEnv }))
        .exitCode,
    ).toBe(0);
  }

  return skillDir;
}

describe("cosplay skill CLI", () => {
  test("skill --help documents import and list subcommands", async () => {
    const result = await runCli(["skill", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("import");
    expect(result.stdout).toContain("list");
  });

  test("skill import shows executable scripts before import, preserves full directory, leaves source clean, and never enables profiles", async () => {
    const fx = await makeHomeEnv();

    // Pre-create a profile to prove AC02 (import never enables skills)
    const codingDir = join(fx.cosplayDir, "profiles", "coding");
    await mkdir(codingDir, { recursive: true });
    const profileYamlPath = join(codingDir, "profile.yaml");
    const originalProfileYaml = "schema_version: 1\nname: coding\nskills: []\n";
    await writeFile(profileYamlPath, originalProfileYaml);

    // Path with spaces and Unicode under HOME so we also exercise ~/ expansion
    const skillDir = await createSkillFixture(fx.homeDir, "my skill café", {
      name: "code-linter",
      withScript: true,
      initGit: true,
      env: fx.env,
    });
    const sourceReal = await realpath(skillDir);
    const sourceDigest = await computeSkillDirectoryDigest(skillDir);

    const imported = await runCli(["skill", "import", "~/my skill café"], { env: fx.env });
    expect(imported.exitCode).toBe(0);

    // Executable scripts presence must appear BEFORE the Imported confirmation
    const scriptsIdx = imported.stdout.indexOf("scripts/lint.sh");
    const importedIdx = imported.stdout.indexOf("Imported local/code-linter");
    expect(scriptsIdx).toBeGreaterThan(-1);
    expect(importedIdx).toBeGreaterThan(scriptsIdx);

    // Lockfile + immutable registry verification
    const lock = await loadSkillsLock(fx.lockFile);
    const entry = lock.skills["local/code-linter"];
    expect(entry).toBeDefined();
    expect(entry?.source).toBe(sourceReal);
    expect(entry?.integrity).toBe(sourceDigest);

    const revDir = join(fx.registryDir, "local", "code-linter", entry!.revision);
    expect(await computeSkillDirectoryDigest(revDir)).toBe(sourceDigest);
    if (!IS_WINDOWS) {
      expect((await lstat(join(revDir, "scripts", "lint.sh"))).mode & 0o111).not.toBe(0);
    }

    // Source git repository completely untouched
    const gitStatus = await runCmd(["git", "status", "--porcelain"], {
      cwd: skillDir,
      env: fx.env,
    });
    expect(gitStatus.exitCode).toBe(0);
    expect(gitStatus.stdout).toBe("");

    // Profile completely untouched (AC02)
    expect(await readFile(profileYamlPath, "utf8")).toBe(originalProfileYaml);

    // Re-import unchanged -> idempotent
    const second = await runCli(["skill", "import", skillDir], { env: fx.env });
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain("Already up to date: local/code-linter");

    // Modify source and re-import -> new immutable revision, old revision preserved
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: code-linter\ndescription: Updated description.\n---\n# Updated\n",
    );
    const updated = await runCli(["skill", "import", skillDir, "--json"], { env: fx.env });
    expect(updated.exitCode).toBe(0);
    const updatedJson = JSON.parse(updated.stdout) as {
      status: string;
      id: string;
      revision: string;
      has_executable_scripts: boolean;
      executable_scripts: string[];
    };
    expect(updatedJson.status).toBe("updated");
    expect(updatedJson.id).toBe("local/code-linter");
    expect(updatedJson.revision).not.toBe(entry!.revision);
    expect(updatedJson.has_executable_scripts).toBe(true);
    expect(updatedJson.executable_scripts).toEqual(["scripts/lint.sh"]);

    // Old revision still intact on disk
    expect(await computeSkillDirectoryDigest(revDir)).toBe(sourceDigest);
  });

  test("skill import rejects escaping symlinks, bad frontmatter, and duplicate visible names with nonzero exit and zero writes", async () => {
    const fx = await makeHomeEnv();
    const secretFile = join(fx.root, "outside-secret.txt");
    await writeFile(secretFile, "SECRET_DATA\n");

    // Escaping symlink (OS file symlink when permitted, or junction fallback on Windows)
    const escapeSkill = await createSkillFixture(fx.root, "escape-skill");
    const createdEscapeLink = await symlink("../outside-secret.txt", join(escapeSkill, "leak.txt"), "file")
      .then(() => true)
      .catch(async (err: NodeJS.ErrnoException) => {
        if (IS_WINDOWS && (err.code === "EPERM" || err.code === "EACCES")) {
          return symlink(fx.root, join(escapeSkill, "escape-dir"), "junction")
            .then(() => true)
            .catch((jErr: NodeJS.ErrnoException) => {
              if (jErr.code === "EPERM" || jErr.code === "EACCES") {
                return false;
              }
              throw jErr;
            });
        }
        throw err;
      });
    if (createdEscapeLink) {
      const escapeRes = await runCli(["skill", "import", escapeSkill], { env: fx.env });
      expect(escapeRes.exitCode).toBe(1);
      expect(escapeRes.stderr).toMatch(/symlink/i);
      expect(await stat(fx.registryDir).then(() => true).catch(() => false)).toBe(false);
      expect(await stat(fx.lockFile).then(() => true).catch(() => false)).toBe(false);
    }

    // Traversal skill name in frontmatter
    const badNameSkill = await createSkillFixture(fx.root, "bad-name-skill", {
      name: "../evil",
    });
    const badNameRes = await runCli(["skill", "import", badNameSkill], { env: fx.env });
    expect(badNameRes.exitCode).toBe(1);
    expect(badNameRes.stderr).toMatch(/name/i);
    expect(await stat(fx.registryDir).then(() => true).catch(() => false)).toBe(false);

    // Duplicate visible name from another source
    const firstSkill = await createSkillFixture(fx.root, "first-dir", { name: "dup-skill" });
    const secondSkill = await createSkillFixture(fx.root, "second-dir", { name: "dup-skill" });
    expect((await runCli(["skill", "import", firstSkill], { env: fx.env })).exitCode).toBe(0);
    const lockBefore = await readFile(fx.lockFile, "utf8");

    const dupRes = await runCli(["skill", "import", secondSkill], { env: fx.env });
    expect(dupRes.exitCode).toBe(1);
    expect(dupRes.stderr).toMatch(/duplicate visible/i);
    expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
  });

  test("skill list shows empty state, package grouping, profile usage, --json, and --profile filter", async () => {
    const fx = await makeHomeEnv();

    // Empty state
    const emptyHuman = await runCli(["skill", "list"], { env: fx.env });
    expect(emptyHuman.exitCode).toBe(0);
    expect(emptyHuman.stdout).toMatch(/no skills/i);

    const emptyJson = await runCli(["skill", "list", "--json"], { env: fx.env });
    expect(emptyJson.exitCode).toBe(0);
    expect(JSON.parse(emptyJson.stdout)).toEqual({ skills: [] });

    // Import two skills
    const alphaDir = await createSkillFixture(fx.root, "alpha");
    const betaDir = await createSkillFixture(fx.root, "beta");
    expect((await runCli(["skill", "import", alphaDir], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["skill", "import", betaDir], { env: fx.env })).exitCode).toBe(0);

    // Create two profiles using different subsets
    const codingDir = join(fx.cosplayDir, "profiles", "coding");
    const writingDir = join(fx.cosplayDir, "profiles", "writing");
    await mkdir(codingDir, { recursive: true });
    await mkdir(writingDir, { recursive: true });
    await writeFile(
      join(codingDir, "profile.yaml"),
      "schema_version: 1\nname: coding\nskills:\n  - local/alpha\n",
    );
    await writeFile(
      join(writingDir, "profile.yaml"),
      "schema_version: 1\nname: writing\nskills:\n  - alpha\n  - local/beta\n",
    );

    // Human list
    const listHuman = await runCli(["skill", "list"], { env: fx.env });
    expect(listHuman.exitCode).toBe(0);
    expect(listHuman.stdout).toContain("local/alpha");
    expect(listHuman.stdout).toContain("local/beta");
    expect(listHuman.stdout).toContain("coding, writing");

    // JSON list
    const listJson = await runCli(["skill", "list", "--json"], { env: fx.env });
    expect(listJson.exitCode).toBe(0);
    const parsedAll = JSON.parse(listJson.stdout) as {
      skills: Array<{ id: string; package: string; name: string; profiles: string[] }>;
    };
    expect(parsedAll.skills.map((s) => s.id)).toEqual(["local/alpha", "local/beta"]);
    expect(parsedAll.skills[0]?.package).toBe("local");
    expect(parsedAll.skills[0]?.profiles).toEqual(["coding", "writing"]);
    expect(parsedAll.skills[1]?.profiles).toEqual(["writing"]);

    // Filtered by profile (--profile & --json)
    const filteredJson = await runCli(["skill", "list", "--profile", "coding", "--json"], {
      env: fx.env,
    });
    expect(filteredJson.exitCode).toBe(0);
    const parsedFiltered = JSON.parse(filteredJson.stdout) as {
      profile: string;
      skills: Array<{ id: string }>;
    };
    expect(parsedFiltered.profile).toBe("coding");
    expect(parsedFiltered.skills.map((s) => s.id)).toEqual(["local/alpha"]);

    const filteredHuman = await runCli(["skill", "list", "-p", "coding"], { env: fx.env });
    expect(filteredHuman.exitCode).toBe(0);
    expect(filteredHuman.stdout).toContain("local/alpha");
    expect(filteredHuman.stdout).not.toContain("local/beta");

    // Unknown or traversal profile filter fails cleanly
    const unknownProfile = await runCli(["skill", "list", "--profile", "missing"], { env: fx.env });
    expect(unknownProfile.exitCode).toBe(1);
    expect(unknownProfile.stderr).toContain("missing");

    const badProfile = await runCli(["skill", "list", "--profile", "../escape"], { env: fx.env });
    expect(badProfile.exitCode).toBe(1);
    expect(badProfile.stderr).toMatch(/profile/i);
  });

  test("failed lockfile write leaves previous skills.lock.yaml untouched and valid with no leftover tmp files", async () => {
    const fx = await makeHomeEnv();
    const skill1 = await createSkillFixture(fx.root, "first-good");
    const skill2 = await createSkillFixture(fx.root, "second-blocked");

    expect((await runCli(["skill", "import", skill1], { env: fx.env })).exitCode).toBe(0);
    const lockBefore = await readFile(fx.lockFile, "utf8");

    // Block lockfile overwrite (read-only ~/.cosplay on POSIX; read-only skills.lock.yaml on Windows)
    if (IS_WINDOWS) {
      await chmod(fx.lockFile, 0o444);
    } else {
      await chmod(fx.cosplayDir, 0o555);
    }
    try {
      const failed = await runCli(["skill", "import", skill2], { env: fx.env });
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain("Error:");
    } finally {
      if (IS_WINDOWS) {
        await chmod(fx.lockFile, 0o644);
      } else {
        await chmod(fx.cosplayDir, 0o755);
      }
    }

    expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
    const lockAfter = await loadSkillsLock(fx.lockFile);
    expect(Object.keys(lockAfter.skills)).toEqual(["local/first-good"]);

    const cosplayEntries = await readdir(fx.cosplayDir);
    expect(cosplayEntries.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
