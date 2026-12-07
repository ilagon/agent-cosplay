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
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeSkillDirectoryDigest } from "../../src/skills/digest.ts";
import { loadSkillsLock, saveSkillsLockAtomic } from "../../src/skills/lockfile.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-t07-int-"): Promise<string> {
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

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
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

async function createSkillDir(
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
      `description: ${opts?.description ?? `Fixture skill ${folderName}`}`,
      "---",
      "",
      opts?.body ?? `# ${opts?.name ?? folderName}\nUse this skill carefully.\n`,
    ].join("\n"),
  );
  await writeFile(join(skillDir, "references", "notes.md"), `Notes for ${folderName}\n`);
  if (opts?.withScript) {
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    const scriptPath = join(skillDir, "scripts", "check.sh");
    await writeFile(scriptPath, "#!/bin/sh\necho ok\n");
    await chmod(scriptPath, 0o755);
  }
  return skillDir;
}

async function createWorkspaceFixture() {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const projectDir = join(root, "project");
  const cosplayDir = join(homeDir, ".cosplay");
  const dataDir = join(xdgDataHome, "cosplay");

  await mkdir(join(cosplayDir, "profiles", "coding"), { recursive: true });
  await mkdir(join(cosplayDir, "profiles", "writing"), { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  await writeFile(
    join(cosplayDir, "cosplay.yaml"),
    "schema_version: 1\ndefault_profile: coding\ndefault_harness: fake\nskills: []\n",
  );
  await writeFile(
    join(cosplayDir, "AGENTS.md"),
    "# Common Rules\nCOMMON_GLOBAL_RULE_001\n",
  );

  await writeFile(
    join(cosplayDir, "profiles", "coding", "profile.yaml"),
    "schema_version: 1\nname: coding\ndescription: Software engineering\ninstructions: AGENTS.md\nskills: []\n",
  );
  await writeFile(
    join(cosplayDir, "profiles", "coding", "AGENTS.md"),
    "# Coding Rules\nCODING_PROFILE_RULE_101\n",
  );

  await writeFile(
    join(cosplayDir, "profiles", "writing", "profile.yaml"),
    "schema_version: 1\nname: writing\ndescription: Technical writing\ninstructions: AGENTS.md\nskills: []\n",
  );
  await writeFile(
    join(cosplayDir, "profiles", "writing", "AGENTS.md"),
    "# Writing Rules\nWRITING_PROFILE_RULE_202\n",
  );

  return {
    root,
    homeDir,
    xdgDataHome,
    projectDir,
    cosplayDir,
    dataDir,
    lockFile: join(cosplayDir, "skills.lock.yaml"),
    registryDir: join(dataDir, "registry"),
    environmentsDir: join(dataDir, "environments"),
    sessionsDir: join(dataDir, "sessions"),
    tmpDir: join(dataDir, "tmp"),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: homeDir,
      XDG_DATA_HOME: xdgDataHome,
    },
  };
}

interface FakeRecord {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  runtimeDir?: string;
  environmentDir?: string;
  instructionsFile?: string;
  instructionsContent?: string;
  skillsDir?: string;
  skills?: Array<{ visibleName: string; path: string; hasSkillMd: boolean }>;
}

describe("cosplay skill enable/disable and environment compiler CLI", () => {
  test("skill --help documents enable and disable subcommands", async () => {
    const res = await runCli(["skill", "--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("enable");
    expect(res.stdout).toContain("disable");
  });

  test("AC03: enable in two profiles and disable in one via CLI leaves other profile and registry unchanged", async () => {
    const fx = await createWorkspaceFixture();
    const alphaSrc = await createSkillDir(fx.root, "alpha", { withScript: true });
    expect((await runCli(["skill", "import", alphaSrc], { env: fx.env })).exitCode).toBe(0);

    const lockBefore = await readFile(fx.lockFile, "utf8");
    const lock = await loadSkillsLock(fx.lockFile);
    const alphaEntry = lock.skills["local/alpha"]!;
    const regDir = join(fx.registryDir, "local", "alpha", alphaEntry.revision);
    const regDigestBefore = await computeSkillDirectoryDigest(regDir);

    const enCoding = await runCli(["skill", "enable", "local/alpha", "-p", "coding", "--json"], {
      env: fx.env,
    });
    expect(enCoding.exitCode).toBe(0);
    expect(JSON.parse(enCoding.stdout)).toMatchObject({
      action: "enable",
      status: "enabled",
      profile: "coding",
      resolved_kind: "skill",
      added: ["local/alpha"],
      skills: ["local/alpha"],
    });

    const enWriting = await runCli(["skill", "enable", "alpha", "-p", "writing"], {
      env: fx.env,
    });
    expect(enWriting.exitCode).toBe(0);
    expect(enWriting.stdout).toContain("local/alpha");

    const writingYamlBefore = await readFile(
      join(fx.cosplayDir, "profiles", "writing", "profile.yaml"),
      "utf8",
    );

    const disCoding = await runCli(["skill", "disable", "local/alpha", "-p", "coding", "--json"], {
      env: fx.env,
    });
    expect(disCoding.exitCode).toBe(0);
    expect(JSON.parse(disCoding.stdout)).toMatchObject({
      action: "disable",
      status: "disabled",
      profile: "coding",
      removed: ["local/alpha"],
      skills: [],
    });

    // Writing profile byte-identical
    expect(
      await readFile(join(fx.cosplayDir, "profiles", "writing", "profile.yaml"), "utf8"),
    ).toBe(writingYamlBefore);

    // Registry and lockfile untouched
    expect(await readFile(fx.lockFile, "utf8")).toBe(lockBefore);
    expect(await computeSkillDirectoryDigest(regDir)).toBe(regDigestBefore);

    // skill list reflects exact usage
    const listCoding = await runCli(["skill", "list", "-p", "coding", "--json"], { env: fx.env });
    expect(JSON.parse(listCoding.stdout).skills).toEqual([]);
    const listWriting = await runCli(["skill", "list", "-p", "writing", "--json"], { env: fx.env });
    expect(JSON.parse(listWriting.stdout).skills.map((s: { id: string }) => s.id)).toEqual([
      "local/alpha",
    ]);
  });

  test("AC06: two profiles launched against fake harness receive different, correct instructions and skill sets, with verified non-hardlinked copies and full session manifest", async () => {
    const fx = await createWorkspaceFixture();
    const alphaSrc = await createSkillDir(fx.root, "alpha", { withScript: true });
    const betaSrc = await createSkillDir(fx.root, "beta");

    expect((await runCli(["skill", "import", alphaSrc], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["skill", "import", betaSrc], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["skill", "enable", "local/alpha", "-p", "coding"], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["skill", "enable", "local/beta", "-p", "writing"], { env: fx.env })).exitCode).toBe(0);

    const lock = await loadSkillsLock(fx.lockFile);
    const alphaEntry = lock.skills["local/alpha"]!;
    const betaEntry = lock.skills["local/beta"]!;

    const codingRecordPath = join(fx.root, "coding-record.json");
    const writingRecordPath = join(fx.root, "writing-record.json");

    const codingRun = await runCli(["run", fx.projectDir, "-p", "coding", "-H", "fake"], {
      env: { ...fx.env, COSPLAY_FAKE_HARNESS_RECORD: codingRecordPath },
    });
    expect(codingRun.exitCode).toBe(0);

    const writingRun = await runCli(["run", fx.projectDir, "-p", "writing", "-H", "fake"], {
      env: { ...fx.env, COSPLAY_FAKE_HARNESS_RECORD: writingRecordPath },
    });
    expect(writingRun.exitCode).toBe(0);

    const codingRec = JSON.parse(await readFile(codingRecordPath, "utf8")) as FakeRecord;
    const writingRec = JSON.parse(await readFile(writingRecordPath, "utf8")) as FakeRecord;

    // Distinct compiled environments
    expect(codingRec.environmentDir).toBeDefined();
    expect(writingRec.environmentDir).toBeDefined();
    expect(codingRec.environmentDir).not.toBe(writingRec.environmentDir);

    // Correct instruction ordering & provenance per profile
    expect(codingRec.instructionsContent).toBeDefined();
    const cCommonIdx = codingRec.instructionsContent!.indexOf("COMMON_GLOBAL_RULE_001");
    const cProfileIdx = codingRec.instructionsContent!.indexOf("CODING_PROFILE_RULE_101");
    expect(cCommonIdx).toBeGreaterThan(-1);
    expect(cProfileIdx).toBeGreaterThan(cCommonIdx);
    expect(codingRec.instructionsContent).not.toContain("WRITING_PROFILE_RULE_202");

    expect(writingRec.instructionsContent).toBeDefined();
    const wCommonIdx = writingRec.instructionsContent!.indexOf("COMMON_GLOBAL_RULE_001");
    const wProfileIdx = writingRec.instructionsContent!.indexOf("WRITING_PROFILE_RULE_202");
    expect(wCommonIdx).toBeGreaterThan(-1);
    expect(wProfileIdx).toBeGreaterThan(wCommonIdx);
    expect(writingRec.instructionsContent).not.toContain("CODING_PROFILE_RULE_101");

    // Distinct, isolated skill sets discovered on disk by fake harness
    expect(codingRec.skills?.map((s) => s.visibleName)).toEqual(["alpha"]);
    expect(codingRec.skills?.[0]?.hasSkillMd).toBe(true);
    expect(writingRec.skills?.map((s) => s.visibleName)).toEqual(["beta"]);
    expect(writingRec.skills?.[0]?.hasSkillMd).toBe(true);

    // Materialized copies match registry digests and are NOT hardlinked
    const matAlphaDir = codingRec.skills![0]!.path;
    const regAlphaDir = join(fx.registryDir, "local", "alpha", alphaEntry.revision);
    expect(await computeSkillDirectoryDigest(matAlphaDir)).toBe(alphaEntry.integrity);
    const matStat = await lstat(join(matAlphaDir, "SKILL.md"));
    const regStat = await lstat(join(regAlphaDir, "SKILL.md"));
    expect(matStat.ino).not.toBe(regStat.ino);
    expect(matStat.nlink).toBe(1);

    // Session manifests record skill IDs, revisions, digests, and profile snapshot hashes
    const codingManifest = JSON.parse(
      await readFile(join(fx.sessionsDir, codingRec.env.COSPLAY_SESSION_ID!, "manifest.json"), "utf8"),
    ) as {
      profile: string;
      profile_snapshot_hash: string;
      environment_path: string;
      environment_cache_key: string;
      skills: Array<{ id: string; revision: string; digest: string }>;
    };
    const writingManifest = JSON.parse(
      await readFile(join(fx.sessionsDir, writingRec.env.COSPLAY_SESSION_ID!, "manifest.json"), "utf8"),
    ) as {
      profile: string;
      profile_snapshot_hash: string;
      environment_path: string;
      environment_cache_key: string;
      skills: Array<{ id: string; revision: string; digest: string }>;
    };

    expect(codingManifest.profile).toBe("coding");
    expect(codingManifest.profile_snapshot_hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(codingManifest.environment_path).toBe(codingRec.environmentDir!);
    expect(codingManifest.environment_cache_key).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(codingManifest.skills).toEqual([
      {
        id: "local/alpha",
        revision: alphaEntry.revision,
        digest: alphaEntry.integrity,
      },
    ]);

    expect(writingManifest.profile).toBe("writing");
    expect(writingManifest.profile_snapshot_hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(writingManifest.profile_snapshot_hash).not.toBe(codingManifest.profile_snapshot_hash);
    expect(writingManifest.skills).toEqual([
      {
        id: "local/beta",
        revision: betaEntry.revision,
        digest: betaEntry.integrity,
      },
    ]);
  });

  test("AC04: missing lock entry, digest mismatch, and ambiguous short ID block launch with remediation command and zero mutation", async () => {
    const fx = await createWorkspaceFixture();
    const recordPath = join(fx.root, "must-not-exist.json");

    // 1. Missing lock entry
    const codingYamlPath = join(fx.cosplayDir, "profiles", "coding", "profile.yaml");
    await writeFile(
      codingYamlPath,
      "schema_version: 1\nname: coding\ninstructions: AGENTS.md\nskills:\n  - local/missing-skill\n",
    );
    const codingYamlBefore = await readFile(codingYamlPath, "utf8");

    const missingRes = await runCli(["run", fx.projectDir, "-p", "coding", "-H", "fake"], {
      env: { ...fx.env, COSPLAY_FAKE_HARNESS_RECORD: recordPath },
    });
    expect(missingRes.exitCode).toBe(1);
    expect(missingRes.stderr).toContain("local/missing-skill");
    expect(missingRes.stderr).toContain("cosplay skill disable local/missing-skill -p coding");
    expect(await stat(recordPath).then(() => true).catch(() => false)).toBe(false);
    expect(await readdir(fx.sessionsDir).catch(() => [])).toEqual([]);
    expect(await readdir(fx.environmentsDir).catch(() => [])).toEqual([]);
    expect(await readFile(codingYamlPath, "utf8")).toBe(codingYamlBefore);

    // Follow remediation -> launch now succeeds
    expect(
      (await runCli(["skill", "disable", "local/missing-skill", "-p", "coding"], { env: fx.env }))
        .exitCode,
    ).toBe(0);

    // 2. Digest mismatch (tampered registry)
    const alphaSrc = await createSkillDir(fx.root, "alpha");
    expect((await runCli(["skill", "import", alphaSrc], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["skill", "enable", "local/alpha", "-p", "coding"], { env: fx.env })).exitCode).toBe(0);

    const lock = await loadSkillsLock(fx.lockFile);
    const regDir = join(fx.registryDir, "local", "alpha", lock.skills["local/alpha"]!.revision);
    await writeFile(join(regDir, "references", "notes.md"), "TAMPERED_CONTENT\n");

    const tamperRes = await runCli(["run", fx.projectDir, "-p", "coding", "-H", "fake"], {
      env: { ...fx.env, COSPLAY_FAKE_HARNESS_RECORD: recordPath },
    });
    expect(tamperRes.exitCode).toBe(1);
    expect(tamperRes.stderr).toMatch(/digest mismatch/i);
    expect(tamperRes.stderr).toContain("cosplay skill import");
    expect(await stat(recordPath).then(() => true).catch(() => false)).toBe(false);
    expect(await readdir(fx.sessionsDir).catch(() => [])).toEqual([]);

    // 3. Ambiguous short ID
    await saveSkillsLockAtomic(fx.lockFile, {
      schema_version: 1,
      skills: {
        "pkg-a/shared": {
          source: "https://example.com/a.git",
          revision: "a".repeat(40),
          integrity: `sha256:${"1".repeat(64)}`,
        },
        "pkg-b/shared": {
          source: "https://example.com/b.git",
          revision: "b".repeat(40),
          integrity: `sha256:${"2".repeat(64)}`,
        },
      },
    });
    await writeFile(
      codingYamlPath,
      "schema_version: 1\nname: coding\ninstructions: AGENTS.md\nskills:\n  - shared\n",
    );

    const ambigRes = await runCli(["run", fx.projectDir, "-p", "coding", "-H", "fake"], {
      env: { ...fx.env, COSPLAY_FAKE_HARNESS_RECORD: recordPath },
    });
    expect(ambigRes.exitCode).toBe(1);
    expect(ambigRes.stderr).toMatch(/ambiguous/i);
    expect(ambigRes.stderr).toContain("pkg-a/shared");
    expect(ambigRes.stderr).toContain("pkg-b/shared");
    expect(ambigRes.stderr).toContain("cosplay skill enable pkg-a/shared -p coding");
    expect(await stat(recordPath).then(() => true).catch(() => false)).toBe(false);
    expect(await readdir(fx.sessionsDir).catch(() => [])).toEqual([]);
  });

  test("concurrent CLI launches atomically share the compiled environment with distinct session runtimes", async () => {
    const fx = await createWorkspaceFixture();
    const alphaSrc = await createSkillDir(fx.root, "alpha");
    expect((await runCli(["skill", "import", alphaSrc], { env: fx.env })).exitCode).toBe(0);
    expect((await runCli(["skill", "enable", "local/alpha", "-p", "coding"], { env: fx.env })).exitCode).toBe(0);

    const recordPaths = [0, 1, 2, 3].map((i) => join(fx.root, `concurrent-${i}.json`));
    const runs = await Promise.all(
      recordPaths.map((recordPath) =>
        runCli(["run", fx.projectDir, "-p", "coding", "-H", "fake"], {
          env: { ...fx.env, COSPLAY_FAKE_HARNESS_RECORD: recordPath },
        }),
      ),
    );

    for (const r of runs) {
      expect(r.exitCode).toBe(0);
    }

    const records = await Promise.all(
      recordPaths.map(async (p) => JSON.parse(await readFile(p, "utf8")) as FakeRecord),
    );

    const uniqueEnvDirs = new Set(records.map((r) => r.environmentDir));
    const uniqueRuntimeDirs = new Set(records.map((r) => r.runtimeDir));
    expect(uniqueEnvDirs.size).toBe(1);
    expect(uniqueRuntimeDirs.size).toBe(4);

    for (const rec of records) {
      expect(rec.skills?.map((s) => s.visibleName)).toEqual(["alpha"]);
    }

    expect(await readdir(fx.tmpDir).catch(() => [])).toEqual([]);
  });
});
