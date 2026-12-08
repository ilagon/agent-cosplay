import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileLockTimeoutError, lockPathFor, withFileLock } from "../../src/config/file-lock.ts";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import { importLocalSkill } from "../../src/skills/import.ts";
import { loadSkillsLock, updateSkillsLock } from "../../src/skills/lockfile.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cosplay-file-lock-"));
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

const DIGEST = `sha256:${"a".repeat(64)}`;

describe("withFileLock", () => {
  test("serializes critical sections and removes the lock afterwards", async () => {
    const root = await makeTempDir();
    const target = join(root, "state.yaml");
    let active = 0;
    let maxActive = 0;

    await Promise.all(
      Array.from({ length: 8 }, () =>
        withFileLock(target, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await Bun.sleep(5);
          active -= 1;
        }),
      ),
    );

    expect(maxActive).toBe(1);
    expect(await readdir(root)).toEqual([]);
  });

  test("releases the lock when the critical section throws", async () => {
    const root = await makeTempDir();
    const target = join(root, "state.yaml");
    await expect(
      withFileLock(target, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await readdir(root)).toEqual([]);
  });

  test("breaks a lock left behind by a dead process", async () => {
    const root = await makeTempDir();
    const target = join(root, "state.yaml");
    // PID 2^22+ is above Linux's pid_max default and never alive in practice.
    await writeFile(lockPathFor(target), "4194999\ndeadbeef\n", "utf8");

    const result = await withFileLock(target, async () => "ran", { timeoutMs: 1_000 });
    expect(result).toBe("ran");
    expect(await readdir(root)).toEqual([]);
  });

  test("breaks a lock older than staleMs even if its PID is alive", async () => {
    const root = await makeTempDir();
    const target = join(root, "state.yaml");
    const lockPath = lockPathFor(target);
    await writeFile(lockPath, `${process.pid}\nours\n`, "utf8");
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(lockPath, old, old);

    expect(await withFileLock(target, async () => "ran", { timeoutMs: 1_000 })).toBe("ran");
  });

  test("times out with remediation while a live holder keeps the lock", async () => {
    const root = await makeTempDir();
    const target = join(root, "state.yaml");
    await writeFile(lockPathFor(target), `${process.pid}\nheld\n`, "utf8");

    const attempt = withFileLock(target, async () => "never", { timeoutMs: 100 });
    await expect(attempt).rejects.toBeInstanceOf(FileLockTimeoutError);
    await expect(attempt).rejects.toThrow(`delete ${lockPathFor(target)}`);
  });
});

describe("updateSkillsLock", () => {
  test("concurrent updates never drop each other's entries", async () => {
    const root = await makeTempDir();
    const lockFile = join(root, "skills.lock.yaml");

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        updateSkillsLock(lockFile, async (current) => {
          await Bun.sleep(2);
          return {
            schema_version: 1,
            skills: {
              ...current.skills,
              [`local/skill-${i}`]: { source: `/src/${i}`, revision: `r${i}`, integrity: DIGEST },
            },
          };
        }),
      ),
    );

    const lock = await loadSkillsLock(lockFile);
    expect(Object.keys(lock.skills)).toHaveLength(10);
  });

  test("returning null leaves the lockfile untouched", async () => {
    const root = await makeTempDir();
    const lockFile = join(root, "skills.lock.yaml");
    await updateSkillsLock(lockFile, () => null);
    expect(await readdir(root)).toEqual([]);
  });
});

describe("concurrent skill imports", () => {
  test("two overlapping imports both land in skills.lock.yaml", async () => {
    const root = await makeTempDir();
    const paths = resolveCosplayPaths({ XDG_DATA_HOME: join(root, "xdg") }, join(root, "home"));

    const sources: string[] = [];
    for (const name of ["alpha", "beta", "gamma"]) {
      const dir = join(root, "src", name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`,
        "utf8",
      );
      sources.push(dir);
    }

    // Every import reads the lockfile before any of them writes it: the pre-fix code lost entries here.
    let reachedPrompt = 0;
    let release!: () => void;
    const allRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    await Promise.all(
      sources.map((src) =>
        importLocalSkill(src, paths, {
          onBeforeImport: async () => {
            reachedPrompt += 1;
            if (reachedPrompt === sources.length) {
              release();
            }
            await allRead;
          },
        }),
      ),
    );

    const lock = await loadSkillsLock(paths.skillsLockFile);
    expect(Object.keys(lock.skills).sort()).toEqual(["local/alpha", "local/beta", "local/gamma"]);
  });
});
