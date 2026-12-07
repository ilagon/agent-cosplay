import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import { computeSkillDirectoryDigest } from "../../src/skills/digest.ts";
import {
  type GitSkillPreInstallInfo,
  installGitSkill,
  parseGitSkillSource,
} from "../../src/skills/install.ts";
import { loadSkillsLock } from "../../src/skills/lockfile.ts";
import { resolveRegistryRevisionPath } from "../../src/skills/publish.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-git-install-test-"): Promise<string> {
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

async function runGit(args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Committer",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr}`);
  }
  return stdout.trim();
}

async function writeSkillDir(
  dir: string,
  opts: {
    name: string;
    description?: string;
    body?: string;
    scriptContent?: string;
  },
): Promise<void> {
  await mkdir(join(dir, "references"), { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    [
      "---",
      `name: ${opts.name}`,
      `description: ${opts.description ?? `Description for ${opts.name}`}`,
      "---",
      "",
      opts.body ?? `# ${opts.name}\nInstructions.\n`,
    ].join("\n"),
  );
  await writeFile(join(dir, "references", "guide.md"), `Guide for ${opts.name}\n`);
  if (opts.scriptContent !== undefined) {
    await mkdir(join(dir, "scripts"), { recursive: true });
    const scriptPath = join(dir, "scripts", "install.sh");
    await writeFile(scriptPath, opts.scriptContent);
    await chmod(scriptPath, 0o755);
  }
}

describe("parseGitSkillSource", () => {
  test("parses standard Git URLs and derives package IDs", () => {
    expect(parseGitSkillSource("https://github.com/owner/design.git")).toEqual({
      sourceUrl: "https://github.com/owner/design.git",
      packageId: "owner/design",
    });

    expect(parseGitSkillSource("https://github.com/mattpocock/skills")).toEqual({
      sourceUrl: "https://github.com/mattpocock/skills",
      packageId: "mattpocock/skills",
    });

    expect(parseGitSkillSource("https://gitlab.com/org/team/toolkit.git")).toEqual({
      sourceUrl: "https://gitlab.com/org/team/toolkit.git",
      packageId: "org/team/toolkit",
    });

    expect(parseGitSkillSource("ssh://git@github.com/owner/design.git")).toEqual({
      sourceUrl: "ssh://git@github.com/owner/design.git",
      packageId: "owner/design",
    });

    expect(parseGitSkillSource("git@github.com:owner/design.git")).toEqual({
      sourceUrl: "git@github.com:owner/design.git",
      packageId: "owner/design",
    });

    expect(parseGitSkillSource("git://example.com/owner/repo.git")).toEqual({
      sourceUrl: "git://example.com/owner/repo.git",
      packageId: "owner/repo",
    });

    expect(parseGitSkillSource("file:///tmp/acme/toolkit.git")).toEqual({
      sourceUrl: "file:///tmp/acme/toolkit.git",
      packageId: "acme/toolkit",
    });
  });

  test("rejects skills.sh-style shorthand specifiers with an actionable URL format error", () => {
    for (const shorthand of [
      "mattpocock/skills",
      "owner/repo@tdd",
      "github:owner/repo",
      "gh:owner/repo",
      "skills.sh/owner/repo",
      "tdd",
    ]) {
      expect(() => parseGitSkillSource(shorthand)).toThrow(/https:\/\/|ssh:\/\/|file:\/\//i);
    }
  });

  test("rejects option-injection flags, embedded credentials, and path traversal", () => {
    expect(() => parseGitSkillSource("--upload-pack=sh")).toThrow(/git url/i);
    expect(() => parseGitSkillSource("https://user:secret@github.com/owner/repo.git")).toThrow(
      /credential/i,
    );
    expect(() => parseGitSkillSource("https://ghp_token@github.com/owner/repo.git")).toThrow(
      /credential/i,
    );
    expect(() => parseGitSkillSource("https://github.com/owner/../evil.git")).toThrow(
      /traversal|invalid/i,
    );
    expect(() => parseGitSkillSource("git@github.com:../evil.git")).toThrow(/traversal|invalid/i);
  });
});

describe("resolveRegistryRevisionPath", () => {
  test("rejects traversal, multi-segment, and unsafe revision identifiers", () => {
    for (const badRev of ["", "..", "../escape", "a/b", "a\\b", ".hidden", "rev..1", "a b"]) {
      expect(() =>
        resolveRegistryRevisionPath("/tmp/registry", "acme/toolkit/alpha", badRev),
      ).toThrow(/revision/i);
    }

    expect(
      resolveRegistryRevisionPath("/tmp/registry", "acme/toolkit/alpha", "a".repeat(40)),
    ).toBe(`/tmp/registry/acme/toolkit/alpha/${"a".repeat(40)}`);
  });
});

describe("installGitSkill", () => {
  test("installs all skills in a multi-skill repo under the package ID, reports scripts before write, never runs scripts, and pins lockfile", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg");
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: xdgDataHome }, homeDir);

    // Pre-existing profile must remain untouched (AC02)
    const codingDir = join(paths.profilesDir, "coding");
    await mkdir(codingDir, { recursive: true });
    const profileYamlPath = join(codingDir, "profile.yaml");
    const initialProfileYaml = "schema_version: 1\nname: coding\nskills: []\n";
    await writeFile(profileYamlPath, initialProfileYaml);

    // Create a local fixture git repo at <root>/acme/toolkit.git
    const repoDir = join(root, "acme", "toolkit");
    await mkdir(repoDir, { recursive: true });
    await runGit(["init", "-b", "main"], repoDir);

    const canaryMarker = join(root, "script-was-executed.txt");
    await writeSkillDir(join(repoDir, "skills", "alpha"), {
      name: "alpha",
      scriptContent: `#!/usr/bin/env bash\necho pwned > ${JSON.stringify(canaryMarker)}\n`,
    });
    await writeSkillDir(join(repoDir, "skills", "beta"), {
      name: "beta",
    });
    // Also place a template SKILL.md inside alpha's references to prove we don't descend into skills
    await mkdir(join(repoDir, "skills", "alpha", "references", "example"), { recursive: true });
    await writeFile(
      join(repoDir, "skills", "alpha", "references", "example", "SKILL.md"),
      "---\nname: nested-template\ndescription: Template file only\n---\n",
    );

    await runGit(["add", "."], repoDir);
    await runGit(["commit", "-m", "initial skills"], repoDir);
    const commitSha = await runGit(["rev-parse", "HEAD"], repoDir);
    expect(commitSha).toMatch(/^[0-9a-f]{40}$/);

    const expectedAlphaDigest = await computeSkillDirectoryDigest(join(repoDir, "skills", "alpha"));
    const expectedBetaDigest = await computeSkillDirectoryDigest(join(repoDir, "skills", "beta"));
    const repoUrl = pathToFileURL(repoDir).href;

    let preInstallSeen: GitSkillPreInstallInfo | undefined;
    let registryExistedBeforeCallback = true;
    let lockExistedBeforeCallback = true;

    const result = await installGitSkill(repoUrl, paths, {
      onBeforeInstall: async (info) => {
        preInstallSeen = info;
        registryExistedBeforeCallback = await stat(paths.registryDir)
          .then(() => true)
          .catch(() => false);
        lockExistedBeforeCallback = await stat(paths.skillsLockFile)
          .then(() => true)
          .catch(() => false);
      },
    });

    expect(result.source).toBe(repoUrl);
    expect(result.package).toBe("acme/toolkit");
    expect(result.revision).toBe(commitSha);
    expect(result.hasExecutableScripts).toBe(true);
    expect(result.skills.map((s) => s.id)).toEqual(["acme/toolkit/alpha", "acme/toolkit/beta"]);
    expect(result.skills.map((s) => s.status)).toEqual(["installed", "installed"]);
    expect(result.skills[0]?.subpath).toBe("skills/alpha");
    expect(result.skills[0]?.integrity).toBe(expectedAlphaDigest);
    expect(result.skills[0]?.executableScripts).toEqual(["scripts/install.sh"]);
    expect(result.skills[1]?.subpath).toBe("skills/beta");
    expect(result.skills[1]?.integrity).toBe(expectedBetaDigest);
    expect(result.skills[1]?.executableScripts).toEqual([]);

    // Pre-install notice ran strictly BEFORE any registry or lockfile writes
    expect(preInstallSeen).toBeDefined();
    expect(preInstallSeen?.source).toBe(repoUrl);
    expect(preInstallSeen?.revision).toBe(commitSha);
    expect(preInstallSeen?.hasExecutableScripts).toBe(true);
    expect(preInstallSeen?.skills.map((s) => s.id)).toEqual([
      "acme/toolkit/alpha",
      "acme/toolkit/beta",
    ]);
    expect(registryExistedBeforeCallback).toBe(false);
    expect(lockExistedBeforeCallback).toBe(false);

    // Installation scripts must NEVER be executed
    expect(await stat(canaryMarker).then(() => true).catch(() => false)).toBe(false);

    // Registry holds immutable revisions matching exact digests
    const alphaRevDir = join(paths.registryDir, "acme", "toolkit", "alpha", commitSha);
    const betaRevDir = join(paths.registryDir, "acme", "toolkit", "beta", commitSha);
    expect(result.skills[0]?.registryPath).toBe(alphaRevDir);
    expect(result.skills[1]?.registryPath).toBe(betaRevDir);
    expect(await computeSkillDirectoryDigest(alphaRevDir)).toBe(expectedAlphaDigest);
    expect(await computeSkillDirectoryDigest(betaRevDir)).toBe(expectedBetaDigest);
    expect((await lstat(join(alphaRevDir, "scripts", "install.sh"))).mode & 0o111).not.toBe(0);

    // Lockfile records source URL, subpath, full commit SHA, and integrity digest
    const lock = await loadSkillsLock(paths.skillsLockFile);
    expect(lock.skills["acme/toolkit/alpha"]).toEqual({
      source: repoUrl,
      subpath: "skills/alpha",
      revision: commitSha,
      integrity: expectedAlphaDigest,
    });
    expect(lock.skills["acme/toolkit/beta"]).toEqual({
      source: repoUrl,
      subpath: "skills/beta",
      revision: commitSha,
      integrity: expectedBetaDigest,
    });

    // Profiles and cosplay.yaml remain untouched
    expect(await readFile(profileYamlPath, "utf8")).toBe(initialProfileYaml);
    expect(await stat(paths.cosplayFile).then(() => true).catch(() => false)).toBe(false);

    // Temp clone and staging directories cleaned up
    const tmpEntries = await readdir(paths.tmpDir).catch(() => []);
    expect(tmpEntries).toEqual([]);
  });

  test("supports --subpath to install only one skill, root-level single-skill repo, idempotency, and revision updates", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    // 1) Multi-skill repo installed with --subpath installs ONLY the targeted skill
    const multiRepo = join(root, "org", "bundle");
    await mkdir(multiRepo, { recursive: true });
    await runGit(["init", "-b", "main"], multiRepo);
    await writeSkillDir(join(multiRepo, "skills", "one"), { name: "one" });
    await writeSkillDir(join(multiRepo, "skills", "two"), { name: "two" });
    await runGit(["add", "."], multiRepo);
    await runGit(["commit", "-m", "v1"], multiRepo);
    const rev1 = await runGit(["rev-parse", "HEAD"], multiRepo);
    const multiUrl = pathToFileURL(multiRepo).href;

    const subInstall = await installGitSkill(multiUrl, paths, { subpath: "./skills/one/" });
    expect(subInstall.subpath).toBe("skills/one");
    expect(subInstall.skills.map((s) => s.id)).toEqual(["org/bundle/one"]);
    expect(subInstall.skills[0]?.subpath).toBe("skills/one");
    expect(subInstall.skills[0]?.status).toBe("installed");

    let lock = await loadSkillsLock(paths.skillsLockFile);
    expect(Object.keys(lock.skills)).toEqual(["org/bundle/one"]);
    expect(lock.skills["org/bundle/one"]?.subpath).toBe("skills/one");
    expect(lock.skills["org/bundle/one"]?.revision).toBe(rev1);

    // Re-install same commit + subpath -> unchanged
    const reInstall = await installGitSkill(multiUrl, paths, { subpath: "skills/one" });
    expect(reInstall.skills[0]?.status).toBe("unchanged");
    expect(reInstall.revision).toBe(rev1);

    // Commit v2 modifying skill "one" -> updated, old revision preserved immutably
    const rev1Dir = subInstall.skills[0]!.registryPath;
    const rev1Digest = subInstall.skills[0]!.integrity;
    await writeSkillDir(join(multiRepo, "skills", "one"), { name: "one", body: "# Version 2\n" });
    await runGit(["add", "."], multiRepo);
    await runGit(["commit", "-m", "v2"], multiRepo);
    const rev2 = await runGit(["rev-parse", "HEAD"], multiRepo);

    const updated = await installGitSkill(multiUrl, paths, { subpath: "skills/one" });
    expect(updated.revision).toBe(rev2);
    expect(updated.skills[0]?.status).toBe("updated");
    expect(await computeSkillDirectoryDigest(rev1Dir)).toBe(rev1Digest);
    expect(await readFile(join(rev1Dir, "SKILL.md"), "utf8")).not.toContain("# Version 2");
    expect(await readFile(join(updated.skills[0]!.registryPath, "SKILL.md"), "utf8")).toContain(
      "# Version 2",
    );

    // 2) Root-level single-skill repo omits subpath in lockfile
    const rootRepo = join(root, "solo", "root-skill");
    await mkdir(rootRepo, { recursive: true });
    await runGit(["init", "-b", "main"], rootRepo);
    await writeSkillDir(rootRepo, { name: "root-only" });
    await runGit(["add", "."], rootRepo);
    await runGit(["commit", "-m", "root skill"], rootRepo);
    const rootRev = await runGit(["rev-parse", "HEAD"], rootRepo);
    const rootUrl = pathToFileURL(rootRepo).href;

    const rootInstall = await installGitSkill(rootUrl, paths);
    expect(rootInstall.skills.map((s) => s.id)).toEqual(["solo/root-skill/root-only"]);
    expect(rootInstall.skills[0]?.subpath).toBeUndefined();

    lock = await loadSkillsLock(paths.skillsLockFile);
    expect(lock.skills["solo/root-skill/root-only"]).toEqual({
      source: rootUrl,
      revision: rootRev,
      integrity: rootInstall.skills[0]!.integrity,
    });
    expect("subpath" in (lock.skills["solo/root-skill/root-only"] ?? {})).toBe(false);
  });

  test("resolves --rev across branches, lightweight tags, annotated tags, short SHA, and full SHA to a 40-char commit SHA", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    const repoDir = join(root, "acme", "refs-repo");
    await mkdir(repoDir, { recursive: true });
    await runGit(["init", "-b", "main"], repoDir);

    await writeSkillDir(join(repoDir, "skills", "versioned"), {
      name: "versioned",
      body: "# v1\n",
    });
    await runGit(["add", "."], repoDir);
    await runGit(["commit", "-m", "v1"], repoDir);
    const shaV1 = await runGit(["rev-parse", "HEAD"], repoDir);
    await runGit(["tag", "v1-light"], repoDir);
    await runGit(["tag", "-a", "v1-annotated", "-m", "Annotated release v1"], repoDir);

    // Create a feature branch with v2
    await runGit(["checkout", "-b", "feature/v2"], repoDir);
    await writeSkillDir(join(repoDir, "skills", "versioned"), {
      name: "versioned",
      body: "# v2 branch\n",
    });
    await runGit(["add", "."], repoDir);
    await runGit(["commit", "-m", "v2 on branch"], repoDir);
    const shaBranch = await runGit(["rev-parse", "HEAD"], repoDir);

    // Switch back to main and make a v3 commit
    await runGit(["checkout", "main"], repoDir);
    await writeSkillDir(join(repoDir, "skills", "versioned"), {
      name: "versioned",
      body: "# v3 main\n",
    });
    await runGit(["add", "."], repoDir);
    await runGit(["commit", "-m", "v3 on main"], repoDir);

    const repoUrl = pathToFileURL(repoDir).href;

    // Annotated tag -> resolves to commit SHA (NOT tag object SHA!)
    const fromAnnotated = await installGitSkill(repoUrl, paths, { rev: "v1-annotated" });
    expect(fromAnnotated.revision).toBe(shaV1);
    expect(await readFile(join(fromAnnotated.skills[0]!.registryPath, "SKILL.md"), "utf8")).toContain(
      "# v1",
    );

    // Lightweight tag -> same commit SHA
    const fromLight = await installGitSkill(repoUrl, paths, { rev: "v1-light" });
    expect(fromLight.revision).toBe(shaV1);
    expect(fromLight.skills[0]?.status).toBe("unchanged");

    // Non-default branch
    const fromBranch = await installGitSkill(repoUrl, paths, { rev: "feature/v2" });
    expect(fromBranch.revision).toBe(shaBranch);
    expect(await readFile(join(fromBranch.skills[0]!.registryPath, "SKILL.md"), "utf8")).toContain(
      "# v2 branch",
    );

    // Short SHA (7 chars) -> resolves to full 40-char SHA
    const fromShortSha = await installGitSkill(repoUrl, paths, { rev: shaV1.slice(0, 7) });
    expect(fromShortSha.revision).toBe(shaV1);

    // Full 40-char SHA
    const fromFullSha = await installGitSkill(repoUrl, paths, { rev: shaBranch });
    expect(fromFullSha.revision).toBe(shaBranch);
  });

  test("failed download, invalid rev, missing/traversal subpath, empty repo, invalid skill, or duplicate name leaves lockfile untouched and cleans temp dirs", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    // First install a valid skill so we have an existing lockfile to protect
    const goodRepo = join(root, "good", "pkg");
    await mkdir(goodRepo, { recursive: true });
    await runGit(["init", "-b", "main"], goodRepo);
    await writeSkillDir(join(goodRepo, "skills", "stable"), { name: "stable" });
    await runGit(["add", "."], goodRepo);
    await runGit(["commit", "-m", "stable"], goodRepo);
    const goodUrl = pathToFileURL(goodRepo).href;

    await installGitSkill(goodUrl, paths);
    const lockBefore = await readFile(paths.skillsLockFile, "utf8");

    // 1) Failed download (nonexistent repo)
    const missingUrl = pathToFileURL(join(root, "does-not-exist.git")).href;
    await expect(installGitSkill(missingUrl, paths)).rejects.toThrow(/clone/i);
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(paths.tmpDir)).toEqual([]);

    // 2) Invalid --rev
    await expect(installGitSkill(goodUrl, paths, { rev: "nonexistent-ref-xyz" })).rejects.toThrow(
      /revision/i,
    );
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(paths.tmpDir)).toEqual([]);

    // 3) Missing --subpath & traversal --subpath
    await expect(installGitSkill(goodUrl, paths, { subpath: "skills/missing" })).rejects.toThrow(
      /subpath/i,
    );
    await expect(installGitSkill(goodUrl, paths, { subpath: "../escape" })).rejects.toThrow(
      /subpath/i,
    );
    await expect(installGitSkill(goodUrl, paths, { subpath: "/etc/passwd" })).rejects.toThrow(
      /subpath/i,
    );
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(paths.tmpDir)).toEqual([]);

    // 4) Repo with no SKILL.md
    const emptySkillsRepo = join(root, "empty", "noskills");
    await mkdir(emptySkillsRepo, { recursive: true });
    await runGit(["init", "-b", "main"], emptySkillsRepo);
    await writeFile(join(emptySkillsRepo, "README.md"), "# No skills here\n");
    await runGit(["add", "."], emptySkillsRepo);
    await runGit(["commit", "-m", "readme only"], emptySkillsRepo);
    await expect(installGitSkill(pathToFileURL(emptySkillsRepo).href, paths)).rejects.toThrow(
      /no skills/i,
    );
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(paths.tmpDir)).toEqual([]);

    // 5) Multi-skill repo where one skill has an escaping symlink -> ZERO skills published
    const mixedRepo = join(root, "mixed", "bad-pkg");
    await mkdir(mixedRepo, { recursive: true });
    await runGit(["init", "-b", "main"], mixedRepo);
    await writeSkillDir(join(mixedRepo, "skills", "innocent"), { name: "innocent" });
    await writeSkillDir(join(mixedRepo, "skills", "malicious"), { name: "malicious" });
    await symlink("../../../outside.txt", join(mixedRepo, "skills", "malicious", "leak.txt"));
    await runGit(["add", "."], mixedRepo);
    await runGit(["commit", "-m", "mixed"], mixedRepo);

    await expect(installGitSkill(pathToFileURL(mixedRepo).href, paths)).rejects.toThrow(
      /symlink/i,
    );
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    // "innocent" must NOT have been published because Phase 1 rejected the whole repo first
    expect(
      await stat(join(paths.registryDir, "mixed", "bad-pkg", "innocent"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    expect(await readdir(paths.tmpDir)).toEqual([]);

    // 6) Duplicate visible name colliding with existing lockfile entry
    const dupRepo = join(root, "other", "dup-pkg");
    await mkdir(dupRepo, { recursive: true });
    await runGit(["init", "-b", "main"], dupRepo);
    await writeSkillDir(join(dupRepo, "skills", "stable"), { name: "stable" });
    await runGit(["add", "."], dupRepo);
    await runGit(["commit", "-m", "dup"], dupRepo);

    await expect(installGitSkill(pathToFileURL(dupRepo).href, paths)).rejects.toThrow(
      /duplicate visible/i,
    );
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(paths.tmpDir)).toEqual([]);

    // 7) Duplicate visible names within the same repository
    const internalDupRepo = join(root, "internal", "dup-pkg");
    await mkdir(internalDupRepo, { recursive: true });
    await runGit(["init", "-b", "main"], internalDupRepo);
    await writeSkillDir(join(internalDupRepo, "skills", "a"), { name: "same-name" });
    await writeSkillDir(join(internalDupRepo, "skills", "b"), { name: "Same-Name" });
    await runGit(["add", "."], internalDupRepo);
    await runGit(["commit", "-m", "internal dup"], internalDupRepo);

    await expect(installGitSkill(pathToFileURL(internalDupRepo).href, paths)).rejects.toThrow(
      /duplicate visible/i,
    );
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(paths.tmpDir)).toEqual([]);

    // 8) Interrupted lockfile commit leaves previous lockfile byte-identical
    const interruptedRepo = join(root, "interrupted", "pkg");
    await mkdir(interruptedRepo, { recursive: true });
    await runGit(["init", "-b", "main"], interruptedRepo);
    await writeSkillDir(join(interruptedRepo, "skills", "new-skill"), { name: "new-skill" });
    await runGit(["add", "."], interruptedRepo);
    await runGit(["commit", "-m", "new"], interruptedRepo);

    await expect(
      installGitSkill(pathToFileURL(interruptedRepo).href, paths, {
        onBeforeLockfileWrite: async () => {
          throw new Error("Simulated interruption before lockfile write");
        },
      }),
    ).rejects.toThrow("Simulated interruption");
    expect(await readFile(paths.skillsLockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(paths.tmpDir)).toEqual([]);
  });

  test("handles spaces and Unicode in file:// fixture repo paths", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    const repoDir = join(root, "my org café", "my skills");
    await mkdir(repoDir, { recursive: true });
    await runGit(["init", "-b", "main"], repoDir);
    await writeSkillDir(join(repoDir, "skills", "unicode-tool"), { name: "unicode-tool" });
    await runGit(["add", "."], repoDir);
    await runGit(["commit", "-m", "unicode path repo"], repoDir);
    const sha = await runGit(["rev-parse", "HEAD"], repoDir);

    const result = await installGitSkill(pathToFileURL(repoDir).href, paths);
    expect(result.revision).toBe(sha);
    expect(result.skills.length).toBe(1);
    expect(result.skills[0]?.name).toBe("unicode-tool");
    expect(result.skills[0]?.status).toBe("installed");
    expect(await readdir(paths.tmpDir)).toEqual([]);
  });
});
