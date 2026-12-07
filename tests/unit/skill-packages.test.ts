import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptAdapter, PromptOption } from "../../src/cli/prompts.ts";
import { createProfile, createProfileInteractive } from "../../src/commands/profile.ts";
import { loadProfile } from "../../src/config/load.ts";
import { resolveCosplayPaths, type CosplayPaths } from "../../src/config/paths.ts";
import { disableSkill, enableSkill } from "../../src/skills/enable.ts";
import { importLocalSkill } from "../../src/skills/import.ts";
import { listSkills } from "../../src/skills/list.ts";
import { getSkillPackageId, saveSkillsLockAtomic, type SkillsLock } from "../../src/skills/lockfile.ts";
import { groupSkillsByPackage, pickSkillsForProfile } from "../../src/skills/picker.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-pkg-unit-"): Promise<string> {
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

async function createSkillSource(parentDir: string, folderName: string): Promise<string> {
  const skillDir = join(parentDir, folderName);
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    `---\nname: ${folderName}\ndescription: Skill ${folderName}\n---\n# ${folderName}\n`,
    "utf8",
  );
  return skillDir;
}

const CANCEL = Symbol("cancel");

function createScriptedPrompts(steps: {
  selects?: Array<string | symbol>;
  multiselects?: Array<string[] | symbol>;
  confirms?: Array<boolean | symbol>;
}): { prompts: PromptAdapter; calls: string[] } {
  const selects = [...(steps.selects ?? [])];
  const multiselects = [...(steps.multiselects ?? [])];
  const confirms = [...(steps.confirms ?? [])];
  const calls: string[] = [];

  const prompts: PromptAdapter = {
    intro(title) {
      calls.push(`intro:${title}`);
    },
    outro(msg) {
      calls.push(`outro:${msg}`);
    },
    note(_msg, title) {
      calls.push(`note:${title ?? ""}`);
    },
    cancel(msg) {
      calls.push(`cancel:${msg}`);
    },
    logInfo(msg) {
      calls.push(`info:${msg}`);
    },
    logWarn(msg) {
      calls.push(`warn:${msg}`);
    },
    logError(msg) {
      calls.push(`error:${msg}`);
    },
    async select<T extends string>(opts: {
      message: string;
      options: readonly PromptOption<T>[];
      initialValue?: T;
    }) {
      calls.push(`select:${opts.message}`);
      if (selects.length === 0) {
        throw new Error(`Unexpected select prompt: ${opts.message}`);
      }
      return selects.shift()! as T | symbol;
    },
    async multiselect<T extends string>(opts: {
      message: string;
      options: readonly PromptOption<T>[];
      initialValues?: readonly T[];
      required?: boolean;
    }) {
      calls.push(`multiselect:${opts.message}`);
      if (multiselects.length === 0) {
        throw new Error(`Unexpected multiselect prompt: ${opts.message}`);
      }
      return multiselects.shift()! as T[] | symbol;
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

  return { prompts, calls };
}

describe("skill packages: derivation, grouping, and enable/disable precedence", () => {
  test("getSkillPackageId strips last segment and uses 'local' for local imports", () => {
    expect(getSkillPackageId("mattpocock/skills/tdd")).toBe("mattpocock/skills");
    expect(getSkillPackageId("local/alpha")).toBe("local");
    expect(() => getSkillPackageId("short")).toThrow();
  });

  test("groupSkillsByPackage groups lockfile entries deterministically by package", async () => {
    const { root, paths } = await makeEnv();
    const s1 = await createSkillSource(root, "alpha");
    const s2 = await createSkillSource(root, "tdd");
    const s3 = await createSkillSource(root, "grilling");

    await importLocalSkill(s1, paths);
    await importLocalSkill(s2, paths, { namespace: "mattpocock/skills" });
    await importLocalSkill(s3, paths, { namespace: "mattpocock/skills" });

    const listed = await listSkills(paths);
    expect(listed.skills.map((s) => ({ id: s.id, package: s.package }))).toEqual([
      { id: "local/alpha", package: "local" },
      { id: "mattpocock/skills/grilling", package: "mattpocock/skills" },
      { id: "mattpocock/skills/tdd", package: "mattpocock/skills" },
    ]);

    const lock: SkillsLock = {
      schema_version: 1,
      skills: {
        "mattpocock/skills/tdd": {
          source: "https://github.com/mattpocock/skills.git",
          revision: "a".repeat(40),
          integrity: `sha256:${"1".repeat(64)}`,
        },
        "local/alpha": {
          source: s1,
          revision: "b".repeat(40),
          integrity: `sha256:${"2".repeat(64)}`,
        },
        "mattpocock/skills/grilling": {
          source: "https://github.com/mattpocock/skills.git",
          revision: "a".repeat(40),
          integrity: `sha256:${"3".repeat(64)}`,
        },
      },
    };

    expect(groupSkillsByPackage(lock)).toEqual([
      {
        packageId: "local",
        skills: [{ id: "local/alpha", name: "alpha" }],
      },
      {
        packageId: "mattpocock/skills",
        skills: [
          { id: "mattpocock/skills/grilling", name: "grilling" },
          { id: "mattpocock/skills/tdd", name: "tdd" },
        ],
      },
    ]);
  });

  test("resolves exact skill ID > exact package ID > unambiguous short name, and writes member IDs only", async () => {
    const { root, paths } = await makeEnv();
    await createProfile({ name: "coding", paths });

    // Create a local skill whose visible name is "local" under acme/tools AND a skill under package "local"
    const sLocalPkg = await createSkillSource(root, "alpha");
    const sNamedLocal = await createSkillSource(root, "local");
    const sTdd = await createSkillSource(root, "tdd");
    const sGrilling = await createSkillSource(root, "grilling");

    await importLocalSkill(sLocalPkg, paths); // -> local/alpha (package "local")
    await importLocalSkill(sNamedLocal, paths, { namespace: "acme/tools" }); // -> acme/tools/local
    await importLocalSkill(sTdd, paths, { namespace: "mattpocock/skills" });
    await importLocalSkill(sGrilling, paths, { namespace: "mattpocock/skills" });

    // Exact package ID "local" takes precedence over short name "local" (acme/tools/local)
    const pkgRes = await enableSkill("local", "coding", paths);
    expect(pkgRes.resolvedKind).toBe("package");
    expect(pkgRes.resolvedIds).toEqual(["local/alpha"]);

    // Enable whole mattpocock/skills package -> writes member IDs, never package ref
    const mpRes = await enableSkill("mattpocock/skills", "coding", paths);
    expect(mpRes.resolvedKind).toBe("package");
    expect(mpRes.added).toEqual(["mattpocock/skills/grilling", "mattpocock/skills/tdd"]);

    // Re-enabling package when already enabled is a no-op
    const mpAgain = await enableSkill("mattpocock/skills", "coding", paths);
    expect(mpAgain.status).toBe("unchanged");
    expect(mpAgain.added).toEqual([]);

    // Disable one member ("grilling") leaves the rest enabled
    const disOne = await disableSkill("grilling", "coding", paths);
    expect(disOne.resolvedKind).toBe("short_name");
    expect(disOne.removed).toEqual(["mattpocock/skills/grilling"]);
    expect((await loadProfile("coding", paths)).skills).toEqual([
      "local/alpha",
      "mattpocock/skills/tdd",
    ]);

    // Disable entire package removes remaining member(s)
    const disPkg = await disableSkill("mattpocock/skills", "coding", paths);
    expect(disPkg.resolvedKind).toBe("package");
    expect(disPkg.removed).toEqual(["mattpocock/skills/tdd"]);
    expect((await loadProfile("coding", paths)).skills).toEqual(["local/alpha"]);

    // Profile YAML never stores a package reference
    const profileYaml = await readFile(join(paths.profilesDir, "coding", "profile.yaml"), "utf8");
    expect(profileYaml).not.toContain("mattpocock/skills\n");
    expect(profileYaml).not.toContain("- local\n");
  });

  test("ambiguous short name fails listing candidates with zero writes on both enable and disable", async () => {
    const { paths } = await makeEnv();
    await createProfile({ name: "coding", paths });
    const fakeDigest = `sha256:${"a".repeat(64)}`;
    await saveSkillsLockAtomic(paths.skillsLockFile, {
      schema_version: 1,
      skills: {
        "pkg-a/review": { source: "https://example.com/a.git", revision: "a".repeat(40), integrity: fakeDigest },
        "pkg-b/review": { source: "https://example.com/b.git", revision: "b".repeat(40), integrity: fakeDigest },
      },
    });
    await enableSkill("pkg-a/review", "coding", paths);
    const profilePath = join(paths.profilesDir, "coding", "profile.yaml");
    const beforeYaml = await readFile(profilePath, "utf8");

    await expect(enableSkill("review", "coding", paths)).rejects.toThrow(/pkg-a\/review.*pkg-b\/review/);
    await expect(disableSkill("review", "coding", paths)).rejects.toThrow(/pkg-a\/review.*pkg-b\/review/);
    expect(await readFile(profilePath, "utf8")).toBe(beforeYaml);
  });
});

describe("profile create interactive skill package picker", () => {
  test("TTY picker supports ticking a whole package and opening another to pick individual skills, producing identical profile.yaml to enableSkill", async () => {
    const { root, paths } = await makeEnv();
    const sAlpha = await createSkillSource(root, "alpha");
    const sTdd = await createSkillSource(root, "tdd");
    const sGrill = await createSkillSource(root, "grilling");

    await importLocalSkill(sAlpha, paths);
    await importLocalSkill(sTdd, paths, { namespace: "mattpocock/skills" });
    await importLocalSkill(sGrill, paths, { namespace: "mattpocock/skills" });

    // Script:
    // 1. Select package "local" -> "select_all" (adds local/alpha)
    // 2. Select package "mattpocock/skills" -> "pick_individual" -> ["mattpocock/skills/tdd"]
    // 3. Select "__done__"
    const { prompts } = createScriptedPrompts({
      selects: [
        "local",
        "select_all",
        "mattpocock/skills",
        "pick_individual",
        "__done__",
      ],
      multiselects: [["mattpocock/skills/tdd"]],
    });

    const interactiveRes = await createProfileInteractive({
      name: "picked",
      description: "Picked skills",
      defaultHarness: "claude",
      paths,
      isTTY: true,
      prompts,
    });

    expect(interactiveRes.status).toBe("created");
    if (interactiveRes.status === "created") {
      expect(interactiveRes.skills).toEqual(["local/alpha", "mattpocock/skills/tdd"]);
    }

    // Compare byte-for-byte against createProfile + enableSkill
    await createProfile({
      name: "equivalent",
      description: "Picked skills",
      defaultHarness: "claude",
      paths,
    });
    await enableSkill("local", "equivalent", paths);
    await enableSkill("mattpocock/skills/tdd", "equivalent", paths);

    const pickedYaml = await readFile(join(paths.profilesDir, "picked", "profile.yaml"), "utf8");
    const equivYaml = await readFile(
      join(paths.profilesDir, "equivalent", "profile.yaml"),
      "utf8",
    ).then((text) => text.replace("name: equivalent", "name: picked"));

    expect(pickedYaml).toBe(equivYaml);
  });

  test("cancelling at package menu, package action, or multiselect writes nothing", async () => {
    const { root, paths } = await makeEnv();
    const sAlpha = await createSkillSource(root, "alpha");
    await importLocalSkill(sAlpha, paths);

    const cancelScripts = [
      { selects: [CANCEL] },
      { selects: ["local", CANCEL] },
      { selects: ["local", "pick_individual"], multiselects: [CANCEL] },
    ];

    for (let i = 0; i < cancelScripts.length; i += 1) {
      const name = `cancelled-${i}`;
      const { prompts } = createScriptedPrompts(cancelScripts[i]!);
      const res = await createProfileInteractive({
        name,
        paths,
        isTTY: true,
        prompts,
      });
      expect(res.status).toBe("cancelled");
      const exists = await stat(join(paths.profilesDir, name))
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    }
  });

  test("non-TTY createProfileInteractive never prompts even with packages installed", async () => {
    const { root, paths } = await makeEnv();
    const sAlpha = await createSkillSource(root, "alpha");
    await importLocalSkill(sAlpha, paths);

    const { prompts, calls } = createScriptedPrompts({});
    const res = await createProfileInteractive({
      name: "scripted",
      paths,
      isTTY: false,
      prompts,
    });

    expect(res.status).toBe("created");
    expect(calls).toEqual([]);
    expect((await loadProfile("scripted", paths)).skills).toEqual([]);
  });

  test("existing or invalid profile fails before prompting", async () => {
    const { root, paths } = await makeEnv();
    const sAlpha = await createSkillSource(root, "alpha");
    await importLocalSkill(sAlpha, paths);
    await createProfile({ name: "coding", paths });

    const { prompts, calls } = createScriptedPrompts({});
    await expect(
      createProfileInteractive({ name: "coding", paths, isTTY: true, prompts }),
    ).rejects.toThrow(/already exists/i);
    await expect(
      createProfileInteractive({ name: "../escape", paths, isTTY: true, prompts }),
    ).rejects.toThrow(/invalid profile name/i);
    expect(calls).toEqual([]);
  });

  test("pickSkillsForProfile returns empty immediately when no skills are installed", async () => {
    const { prompts, calls } = createScriptedPrompts({});
    const picked = await pickSkillsForProfile({
      profileName: "coding",
      packages: [],
      prompts,
    });
    expect(picked).toEqual([]);
    expect(calls).toEqual([]);
  });
});
