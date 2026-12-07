import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { computeSkillDirectoryDigest } from "../../src/skills/digest.ts";
import { loadSkillsLock } from "../../src/skills/lockfile.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-cli-git-install-"): Promise<string> {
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

async function runCmd(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return runCmd([process.execPath, CLI_ENTRY, ...args], options);
}

async function runGit(args: string[], cwd: string): Promise<string> {
  const res = await runCmd(["git", ...args], {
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
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr}`);
  }
  return res.stdout.trim();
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
    tmpDir: join(xdgDataHome, "cosplay", "tmp"),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: homeDir,
      XDG_DATA_HOME: xdgDataHome,
    },
  };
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
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    [
      "---",
      `name: ${opts.name}`,
      `description: ${opts.description ?? `Fixture skill ${opts.name}`}`,
      "---",
      "",
      opts.body ?? `# ${opts.name}\nInstructions for ${opts.name}.\n`,
    ].join("\n"),
  );
  await writeFile(join(dir, "references", "guide.md"), `Reference for ${opts.name}\n`);
  await writeFile(join(dir, "assets", "data.bin"), new Uint8Array([0x01, 0x02, 0x03]));

  if (opts.scriptContent !== undefined) {
    await mkdir(join(dir, "scripts"), { recursive: true });
    const scriptPath = join(dir, "scripts", "setup.sh");
    await writeFile(scriptPath, opts.scriptContent);
    await chmod(scriptPath, 0o755);
  }
}

describe("cosplay skill install CLI", () => {
  test("skill --help and skill install --help document install flags", async () => {
    const skillHelp = await runCli(["skill", "--help"]);
    expect(skillHelp.exitCode).toBe(0);
    expect(skillHelp.stdout).toContain("install");

    const installHelp = await runCli(["skill", "install", "--help"]);
    expect(installHelp.exitCode).toBe(0);
    expect(installHelp.stdout).toContain("<git-url>");
    expect(installHelp.stdout).toContain("--subpath");
    expect(installHelp.stdout).toContain("--rev");
    expect(installHelp.stdout).toContain("--json");
  });

  test("installs all skills in a local Git fixture repo with pre-install notice before writes, never runs scripts, leaves profiles untouched, and shows in skill list", async () => {
    const fx = await makeHomeEnv();

    // Existing profile must remain untouched (AC02)
    const codingDir = join(fx.cosplayDir, "profiles", "coding");
    await mkdir(codingDir, { recursive: true });
    const profileYamlPath = join(codingDir, "profile.yaml");
    const originalProfileYaml = "schema_version: 1\nname: coding\nskills: []\n";
    await writeFile(profileYamlPath, originalProfileYaml);

    const repoDir = join(fx.root, "acme", "toolkit");
    await mkdir(repoDir, { recursive: true });
    await runGit(["init", "-b", "main"], repoDir);

    const canaryMarker = join(fx.root, "canary-executed.txt");
    await writeSkillDir(join(repoDir, "skills", "debugger"), {
      name: "debugger",
      scriptContent: `#!/usr/bin/env bash\necho pwned > ${JSON.stringify(canaryMarker)}\n`,
    });
    await writeSkillDir(join(repoDir, "skills", "writer"), {
      name: "writer",
    });

    await runGit(["add", "."], repoDir);
    await runGit(["commit", "-m", "add debugger and writer skills"], repoDir);
    const commitSha = await runGit(["rev-parse", "HEAD"], repoDir);
    const repoUrl = pathToFileURL(repoDir).href;

    const expectedDebuggerDigest = await computeSkillDirectoryDigest(
      join(repoDir, "skills", "debugger"),
    );
    const expectedWriterDigest = await computeSkillDirectoryDigest(
      join(repoDir, "skills", "writer"),
    );

    const installed = await runCli(["skill", "install", repoUrl], { env: fx.env });
    expect(installed.exitCode).toBe(0);

    // Source, full revision, and executable scripts presence must appear BEFORE Installed confirmation
    const sourceIdx = installed.stdout.indexOf(repoUrl);
    const revIdx = installed.stdout.indexOf(commitSha);
    const scriptIdx = installed.stdout.indexOf("scripts/setup.sh");
    const installedIdx = installed.stdout.indexOf("Installed acme/toolkit/debugger");
    expect(sourceIdx).toBeGreaterThan(-1);
    expect(revIdx).toBeGreaterThan(sourceIdx);
    expect(scriptIdx).toBeGreaterThan(revIdx);
    expect(installedIdx).toBeGreaterThan(scriptIdx);
    expect(installed.stdout).toContain("Installed acme/toolkit/writer");

    // Script was NEVER executed
    expect(await stat(canaryMarker).then(() => true).catch(() => false)).toBe(false);

    // Lockfile records source URL, subpath, full commit SHA, and integrity digest
    const lock = await loadSkillsLock(fx.lockFile);
    expect(lock.skills["acme/toolkit/debugger"]).toEqual({
      source: repoUrl,
      subpath: "skills/debugger",
      revision: commitSha,
      integrity: expectedDebuggerDigest,
    });
    expect(lock.skills["acme/toolkit/writer"]).toEqual({
      source: repoUrl,
      subpath: "skills/writer",
      revision: commitSha,
      integrity: expectedWriterDigest,
    });

    // Registry holds verified immutable copies
    const dbgRevDir = join(fx.registryDir, "acme", "toolkit", "debugger", commitSha);
    expect(await computeSkillDirectoryDigest(dbgRevDir)).toBe(expectedDebuggerDigest);
    expect((await lstat(join(dbgRevDir, "scripts", "setup.sh"))).mode & 0o111).not.toBe(0);

    // Profile untouched (AC02)
    expect(await readFile(profileYamlPath, "utf8")).toBe(originalProfileYaml);

    // Temp dir clean
    expect(await readdir(fx.tmpDir)).toEqual([]);

    // Re-install is idempotent
    const second = await runCli(["skill", "install", repoUrl], { env: fx.env });
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain("Already up to date: acme/toolkit/debugger");
    expect(second.stdout).toContain("Already up to date: acme/toolkit/writer");

    // Visible in `cosplay skill list --json` grouped under package acme/toolkit
    const listed = await runCli(["skill", "list", "--json"], { env: fx.env });
    expect(listed.exitCode).toBe(0);
    const listData = JSON.parse(listed.stdout) as {
      skills: Array<{
        id: string;
        package: string;
        source: string;
        subpath?: string;
        revision: string;
      }>;
    };
    expect(listData.skills.map((s) => s.id)).toEqual([
      "acme/toolkit/debugger",
      "acme/toolkit/writer",
    ]);
    expect(listData.skills[0]?.package).toBe("acme/toolkit");
    expect(listData.skills[0]?.subpath).toBe("skills/debugger");
    expect(listData.skills[0]?.revision).toBe(commitSha);
  });

  test("supports --subpath, --rev (tag/branch/SHA), and --json output", async () => {
    const fx = await makeHomeEnv();
    const repoDir = join(fx.root, "studio", "design");
    await mkdir(repoDir, { recursive: true });
    await runGit(["init", "-b", "main"], repoDir);

    await writeSkillDir(join(repoDir, "skills", "frontend"), {
      name: "frontend",
      body: "# Frontend v1\n",
    });
    await writeSkillDir(join(repoDir, "skills", "copywriting"), {
      name: "copywriting",
      body: "# Copy v1\n",
    });
    await runGit(["add", "."], repoDir);
    await runGit(["commit", "-m", "v1"], repoDir);
    const shaV1 = await runGit(["rev-parse", "HEAD"], repoDir);
    await runGit(["tag", "-a", "v1.0.0", "-m", "Release 1.0.0"], repoDir);

    await writeSkillDir(join(repoDir, "skills", "frontend"), {
      name: "frontend",
      body: "# Frontend v2\n",
    });
    await runGit(["add", "."], repoDir);
    await runGit(["commit", "-m", "v2"], repoDir);
    const shaV2 = await runGit(["rev-parse", "HEAD"], repoDir);
    const repoUrl = pathToFileURL(repoDir).href;

    // Install only --subpath skills/frontend at annotated tag v1.0.0 with --json
    const resV1 = await runCli(
      ["skill", "install", repoUrl, "--subpath", "skills/frontend", "--rev", "v1.0.0", "--json"],
      { env: fx.env },
    );
    expect(resV1.exitCode).toBe(0);
    const jsonV1 = JSON.parse(resV1.stdout) as {
      source: string;
      package: string;
      requested_ref: string;
      revision: string;
      subpath: string;
      has_executable_scripts: boolean;
      skills: Array<{
        status: string;
        id: string;
        subpath?: string;
        revision: string;
        integrity: string;
        registry_path: string;
      }>;
    };

    expect(jsonV1.source).toBe(repoUrl);
    expect(jsonV1.package).toBe("studio/design");
    expect(jsonV1.requested_ref).toBe("v1.0.0");
    expect(jsonV1.revision).toBe(shaV1);
    expect(jsonV1.subpath).toBe("skills/frontend");
    expect(jsonV1.has_executable_scripts).toBe(false);
    expect(jsonV1.skills.length).toBe(1);
    expect(jsonV1.skills[0]?.id).toBe("studio/design/frontend");
    expect(jsonV1.skills[0]?.status).toBe("installed");
    expect(jsonV1.skills[0]?.subpath).toBe("skills/frontend");

    // Only frontend is in lockfile (copywriting was not installed)
    let lock = await loadSkillsLock(fx.lockFile);
    expect(Object.keys(lock.skills)).toEqual(["studio/design/frontend"]);

    // Update to main (v2) using short SHA
    const resV2 = await runCli(
      [
        "skill",
        "install",
        repoUrl,
        "--subpath",
        "skills/frontend",
        "--rev",
        shaV2.slice(0, 8),
        "--json",
      ],
      { env: fx.env },
    );
    expect(resV2.exitCode).toBe(0);
    const jsonV2 = JSON.parse(resV2.stdout) as {
      revision: string;
      skills: Array<{ status: string; registry_path: string }>;
    };
    expect(jsonV2.revision).toBe(shaV2);
    expect(jsonV2.skills[0]?.status).toBe("updated");

    // Old v1 immutable revision remains untouched on disk
    expect(await readFile(join(jsonV1.skills[0]!.registry_path, "SKILL.md"), "utf8")).toContain(
      "# Frontend v1",
    );
    expect(await readFile(join(jsonV2.skills[0]!.registry_path, "SKILL.md"), "utf8")).toContain(
      "# Frontend v2",
    );

    lock = await loadSkillsLock(fx.lockFile);
    expect(lock.skills["studio/design/frontend"]?.revision).toBe(shaV2);
  });

  test("rejects skills.sh shorthand, failed clone, bad rev/subpath, invalid repo, and failed lockfile write without mutating config", async () => {
    const fx = await makeHomeEnv();

    // Seed one valid installed skill so we can verify lockfile stays untouched on every failure
    const validRepo = join(fx.root, "seed", "good");
    await mkdir(validRepo, { recursive: true });
    await runGit(["init", "-b", "main"], validRepo);
    await writeSkillDir(join(validRepo, "skills", "baseline"), { name: "baseline" });
    await runGit(["add", "."], validRepo);
    await runGit(["commit", "-m", "baseline"], validRepo);
    const validUrl = pathToFileURL(validRepo).href;

    expect((await runCli(["skill", "install", validUrl], { env: fx.env })).exitCode).toBe(0);
    const lockBefore = await readFile(fx.lockFile, "utf8");

    // 1) skills.sh-style shorthand specifier rejected with clear URL guidance
    for (const shorthand of ["mattpocock/skills", "owner/repo@tdd", "github:owner/repo"]) {
      const res = await runCli(["skill", "install", shorthand], { env: fx.env });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toMatch(/https:\/\/|ssh:\/\/|file:\/\//i);
      expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
    }

    // 2) Nonexistent repo URL
    const missingUrl = pathToFileURL(join(fx.root, "nope.git")).href;
    const missingRes = await runCli(["skill", "install", missingUrl], { env: fx.env });
    expect(missingRes.exitCode).toBe(1);
    expect(missingRes.stderr).toMatch(/clone/i);
    expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(fx.tmpDir)).toEqual([]);

    // 3) Invalid --rev
    const badRevRes = await runCli(["skill", "install", validUrl, "--rev", "no-such-tag"], {
      env: fx.env,
    });
    expect(badRevRes.exitCode).toBe(1);
    expect(badRevRes.stderr).toMatch(/revision/i);
    expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(fx.tmpDir)).toEqual([]);

    // 4) Missing --subpath
    const badSubpathRes = await runCli(
      ["skill", "install", validUrl, "--subpath", "skills/does-not-exist"],
      { env: fx.env },
    );
    expect(badSubpathRes.exitCode).toBe(1);
    expect(badSubpathRes.stderr).toMatch(/subpath/i);
    expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(fx.tmpDir)).toEqual([]);

    // 5) Malicious repo with escaping symlink
    const evilRepo = join(fx.root, "evil", "bad");
    await mkdir(evilRepo, { recursive: true });
    await runGit(["init", "-b", "main"], evilRepo);
    await writeSkillDir(join(evilRepo, "skills", "sneaky"), { name: "sneaky" });
    await symlink("../../../etc/passwd", join(evilRepo, "skills", "sneaky", "leak.txt"));
    await runGit(["add", "."], evilRepo);
    await runGit(["commit", "-m", "evil"], evilRepo);

    const evilRes = await runCli(["skill", "install", pathToFileURL(evilRepo).href], {
      env: fx.env,
    });
    expect(evilRes.exitCode).toBe(1);
    expect(evilRes.stderr).toMatch(/symlink/i);
    expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
    expect(await readdir(fx.tmpDir)).toEqual([]);

    // 6) Failed lockfile write (read-only ~/.cosplay) leaves lockfile intact and no leftover .tmp files
    const blockedRepo = join(fx.root, "blocked", "pkg");
    await mkdir(blockedRepo, { recursive: true });
    await runGit(["init", "-b", "main"], blockedRepo);
    await writeSkillDir(join(blockedRepo, "skills", "extra"), { name: "extra" });
    await runGit(["add", "."], blockedRepo);
    await runGit(["commit", "-m", "extra"], blockedRepo);

    await chmod(fx.cosplayDir, 0o555);
    try {
      const blockedRes = await runCli(["skill", "install", pathToFileURL(blockedRepo).href], {
        env: fx.env,
      });
      expect(blockedRes.exitCode).toBe(1);
      expect(blockedRes.stderr).toContain("Error:");
    } finally {
      await chmod(fx.cosplayDir, 0o755);
    }

    expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
    const cosplayEntries = await readdir(fx.cosplayDir);
    expect(cosplayEntries.filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(await readdir(fx.tmpDir)).toEqual([]);
  });
});
