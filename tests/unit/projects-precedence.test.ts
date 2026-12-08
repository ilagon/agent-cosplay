import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import {
  addProject,
  listProjects,
  loadProjectsConfig,
} from "../../src/projects/registry.ts";
import {
  isExplicitPath,
  resolveHarnessId,
  resolveProfileName,
  resolveProjectTarget,
} from "../../src/runtime/resolve.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-proj-test-"): Promise<string> {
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

describe("project registry (projects.yaml)", () => {
  test("resolveCosplayPaths exposes projectsFile inside configDir", () => {
    const posixPaths = resolveCosplayPaths({}, "/tmp/fake-home", "linux");
    expect(posixPaths.projectsFile).toBe("/tmp/fake-home/.cosplay/projects.yaml");

    const winPaths = resolveCosplayPaths({ USERPROFILE: "C:\\Users\\Alice" }, undefined, "win32");
    expect(winPaths.projectsFile).toBe("C:\\Users\\Alice\\.cosplay\\projects.yaml");
  });

  test("loadProjectsConfig returns empty registry when projects.yaml does not exist", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);

    const config = await loadProjectsConfig(paths.projectsFile);
    expect(config).toEqual({ schema_version: 1, projects: {} });
  });

  test("loadProjectsConfig loads valid projects.yaml with optional defaults", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(
      paths.projectsFile,
      [
        "schema_version: 1",
        "projects:",
        "  allsight:",
        "    path: ~/dev/allsight",
        "    default_profile: coding",
        "    default_harness: fake",
        "  plain:",
        "    path: /opt/plain",
      ].join("\n"),
    );

    const config = await loadProjectsConfig(paths.projectsFile);
    expect(config).toEqual({
      schema_version: 1,
      projects: {
        allsight: {
          path: "~/dev/allsight",
          default_profile: "coding",
          default_harness: "fake",
        },
        plain: {
          path: "/opt/plain",
        },
      },
    });
  });

  test("loadProjectsConfig rejects wrong schema_version, unknown keys, and traversal aliases with file path", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);
    await mkdir(paths.configDir, { recursive: true });

    await writeFile(paths.projectsFile, "schema_version: 2\nprojects: {}\n");
    await expect(loadProjectsConfig(paths.projectsFile)).rejects.toThrow(paths.projectsFile);
    await expect(loadProjectsConfig(paths.projectsFile)).rejects.toThrow("schema_version");

    await writeFile(
      paths.projectsFile,
      "schema_version: 1\nprojects:\n  app:\n    path: /tmp/app\n    extra_key: true\n",
    );
    await expect(loadProjectsConfig(paths.projectsFile)).rejects.toThrow(paths.projectsFile);
    await expect(loadProjectsConfig(paths.projectsFile)).rejects.toThrow("extra_key");

    await writeFile(
      paths.projectsFile,
      "schema_version: 1\nprojects:\n  ../escape:\n    path: /tmp/app\n",
    );
    await expect(loadProjectsConfig(paths.projectsFile)).rejects.toThrow(paths.projectsFile);

    await writeFile(
      paths.projectsFile,
      "schema_version: 1\nprojects:\n  app:\n    path: /tmp/app\n    default_profile: ../evil\n",
    );
    await expect(loadProjectsConfig(paths.projectsFile)).rejects.toThrow(paths.projectsFile);
    await expect(loadProjectsConfig(paths.projectsFile)).rejects.toThrow("default_profile");

    await writeFile(paths.projectsFile, "schema_version: [broken\n");
    await expect(loadProjectsConfig(paths.projectsFile)).rejects.toThrow(paths.projectsFile);
  });

  test("addProject validates directory exists, registers with derived or explicit alias, and writes atomically", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const projectDir = join(root, "allsight");
    const linkDir = join(root, "link-to-proj");
    const otherDir = join(root, "my project dir");
    await mkdir(home, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    await symlink(projectDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    const paths = resolveCosplayPaths({}, home);
    const realProjectDir = await realpath(projectDir);
    const realOtherDir = await realpath(otherDir);

    const added1 = await addProject({
      rawPath: linkDir,
      callerCwd: root,
      paths,
    });
    expect(added1.alias).toBe("allsight");
    expect(added1.path).toBe(realProjectDir);

    const added2 = await addProject({
      rawPath: otherDir,
      name: "custom-app",
      defaultProfile: "coding",
      defaultHarness: "fake",
      callerCwd: root,
      paths,
    });
    expect(added2.alias).toBe("custom-app");
    expect(added2.path).toBe(realOtherDir);
    expect(added2.default_profile).toBe("coding");
    expect(added2.default_harness).toBe("fake");

    const listed = await listProjects(paths);
    expect(listed).toEqual([
      {
        alias: "allsight",
        path: realProjectDir,
        resolved_path: realProjectDir,
      },
      {
        alias: "custom-app",
        path: realOtherDir,
        resolved_path: realOtherDir,
        default_profile: "coding",
        default_harness: "fake",
      },
    ]);

    // Project directories still exist untouched.
    expect((await stat(projectDir)).isDirectory()).toBe(true);
    expect((await stat(otherDir)).isDirectory()).toBe(true);
  });

  test("addProject allows valid alias names that collide with Object.prototype properties", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const projectDir = join(root, "proto-repo");
    await mkdir(home, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const paths = resolveCosplayPaths({}, home);
    const realProjectDir = await realpath(projectDir);

    const added = await addProject({
      rawPath: projectDir,
      name: "toString",
      callerCwd: root,
      paths,
    });
    expect(added).toEqual({
      alias: "toString",
      path: realProjectDir,
    });

    const listed = await listProjects(paths);
    expect(listed).toEqual([
      {
        alias: "toString",
        path: realProjectDir,
        resolved_path: realProjectDir,
      },
    ]);

    // Registering the same prototype-property alias a second time still rejects as duplicate.
    await expect(
      addProject({ rawPath: projectDir, name: "toString", callerCwd: root, paths }),
    ).rejects.toThrow(/already registered/i);
  });

  test("addProject rejects missing path, non-directory file, duplicate alias, and invalid alias without mutating projects.yaml", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const projectDir = join(root, "repo");
    const regularFile = join(root, "file.txt");
    await mkdir(home, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(regularFile, "not a dir\n");

    const paths = resolveCosplayPaths({}, home);

    await expect(
      addProject({ rawPath: join(root, "missing"), callerCwd: root, paths }),
    ).rejects.toThrow(/exist/i);

    await expect(
      addProject({ rawPath: regularFile, callerCwd: root, paths }),
    ).rejects.toThrow(/directory/i);

    // projects.yaml was not created on failed adds.
    await expect(stat(paths.projectsFile)).rejects.toThrow();

    await addProject({ rawPath: projectDir, name: "repo", callerCwd: root, paths });
    const before = await readFile(paths.projectsFile, "utf8");

    await expect(
      addProject({ rawPath: projectDir, name: "repo", callerCwd: root, paths }),
    ).rejects.toThrow(/already registered/i);

    await expect(
      addProject({ rawPath: projectDir, name: "../bad", callerCwd: root, paths }),
    ).rejects.toThrow(/alias/i);

    const after = await readFile(paths.projectsFile, "utf8");
    expect(after).toBe(before);

    // Corrupted existing projects.yaml must fail without overwriting.
    const corrupted = "schema_version: 99\nprojects: {}\n";
    await writeFile(paths.projectsFile, corrupted);
    await expect(
      addProject({ rawPath: projectDir, name: "another", callerCwd: root, paths }),
    ).rejects.toThrow(paths.projectsFile);
    expect(await readFile(paths.projectsFile, "utf8")).toBe(corrupted);
  });
});

describe("resolution precedence", () => {
  test("resolveProfileName follows CLI > project default > global default", () => {
    expect(
      resolveProfileName({
        cliProfile: "cli-profile",
        projectDefaultProfile: "project-profile",
        globalDefaultProfile: "global-profile",
      }),
    ).toEqual({ value: "cli-profile", source: "cli" });

    expect(
      resolveProfileName({
        cliProfile: undefined,
        projectDefaultProfile: "project-profile",
        globalDefaultProfile: "global-profile",
      }),
    ).toEqual({ value: "project-profile", source: "project" });

    expect(
      resolveProfileName({
        cliProfile: undefined,
        projectDefaultProfile: undefined,
        globalDefaultProfile: "global-profile",
      }),
    ).toEqual({ value: "global-profile", source: "global" });
  });

  test("resolveProfileName throws a clear non-interactive error when unresolvable", () => {
    expect(() =>
      resolveProfileName({
        cliProfile: undefined,
        projectDefaultProfile: undefined,
        globalDefaultProfile: undefined,
        cosplayFile: "/tmp/home/.cosplay/cosplay.yaml",
        projectsFile: "/tmp/home/.cosplay/projects.yaml",
      }),
    ).toThrow(/profile/i);
    expect(() =>
      resolveProfileName({
        cliProfile: "   ",
        projectDefaultProfile: "project-profile",
        globalDefaultProfile: "global-profile",
      }),
    ).toThrow(/empty/i);
  });

  test("resolveHarnessId follows CLI > project default > profile default > global default", () => {
    expect(
      resolveHarnessId({
        cliHarness: "cli-harness",
        projectDefaultHarness: "project-harness",
        profileDefaultHarness: "profile-harness",
        globalDefaultHarness: "global-harness",
      }),
    ).toEqual({ value: "cli-harness", source: "cli" });

    expect(
      resolveHarnessId({
        cliHarness: undefined,
        projectDefaultHarness: "project-harness",
        profileDefaultHarness: "profile-harness",
        globalDefaultHarness: "global-harness",
      }),
    ).toEqual({ value: "project-harness", source: "project" });

    expect(
      resolveHarnessId({
        cliHarness: undefined,
        projectDefaultHarness: undefined,
        profileDefaultHarness: "profile-harness",
        globalDefaultHarness: "global-harness",
      }),
    ).toEqual({ value: "profile-harness", source: "profile" });

    expect(
      resolveHarnessId({
        cliHarness: undefined,
        projectDefaultHarness: undefined,
        profileDefaultHarness: undefined,
        globalDefaultHarness: "global-harness",
      }),
    ).toEqual({ value: "global-harness", source: "global" });
  });

  test("resolveHarnessId throws a clear non-interactive error when unresolvable", () => {
    expect(() =>
      resolveHarnessId({
        cliHarness: undefined,
        projectDefaultHarness: undefined,
        profileDefaultHarness: undefined,
        globalDefaultHarness: undefined,
        cosplayFile: "/tmp/home/.cosplay/cosplay.yaml",
        profileFile: "/tmp/home/.cosplay/profiles/coding/profile.yaml",
        projectsFile: "/tmp/home/.cosplay/projects.yaml",
      }),
    ).toThrow(/harness/i);
    expect(() =>
      resolveHarnessId({
        cliHarness: "   ",
        projectDefaultHarness: "project-harness",
        profileDefaultHarness: "profile-harness",
        globalDefaultHarness: "global-harness",
      }),
    ).toThrow(/empty/i);
  });
});

describe("target resolution (explicit paths vs aliases vs ambiguity)", () => {
  test("isExplicitPath distinguishes explicit path syntax (POSIX and Windows) from bare aliases", () => {
    for (const pathTarget of [
      ".",
      "..",
      "~",
      "./app",
      "../app",
      ".\\app",
      "..\\app",
      "/tmp/app",
      "\\tmp\\app",
      "~/dev/app",
      "~\\dev\\app",
      "nested/app",
      "nested\\app",
      "C:\\Users\\alice\\app",
      "C:/Users/alice/app",
      "C:relative-app",
      "D:.",
      "\\\\server\\share\\app",
      "//server/share/app",
    ]) {
      expect(isExplicitPath(pathTarget)).toBe(true);
    }

    for (const aliasTarget of ["allsight", "my-saas", "app_1", "v1.0", "toString"]) {
      expect(isExplicitPath(aliasTarget)).toBe(false);
    }
  });

  test("resolves registered alias with ~/ path and symlink to real project path and returns project defaults", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const targetDir = join(root, "real-allsight");
    const symlinkInHome = join(home, "dev", "allsight-link");
    await mkdir(join(home, "dev"), { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await symlink(targetDir, symlinkInHome, process.platform === "win32" ? "junction" : "dir");

    const paths = resolveCosplayPaths({}, home);
    const expectedRealPath = await realpath(targetDir);

    const resolved = await resolveProjectTarget({
      target: "allsight",
      callerCwd: root,
      paths,
      projectsConfig: {
        schema_version: 1,
        projects: {
          allsight: {
            path: "~/dev/allsight-link",
            default_profile: "coding",
            default_harness: "fake",
          },
        },
      },
    });

    expect(resolved).toEqual({
      kind: "alias",
      alias: "allsight",
      realPath: expectedRealPath,
      project: {
        path: "~/dev/allsight-link",
        default_profile: "coding",
        default_harness: "fake",
      },
    });
  });

  test("explicit path syntax (./x, ., /x, ~/x) bypasses alias lookup even when a same-named alias exists", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const localDir = join(root, "allsight");
    const otherDir = join(root, "registered-elsewhere");
    await mkdir(home, { recursive: true });
    await mkdir(localDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });

    const paths = resolveCosplayPaths({}, home);
    const expectedLocalReal = await realpath(localDir);

    const resolved = await resolveProjectTarget({
      target: "./allsight",
      callerCwd: root,
      paths,
      projectsConfig: {
        schema_version: 1,
        projects: {
          allsight: {
            path: otherDir,
            default_profile: "coding",
          },
        },
      },
    });

    expect(resolved).toEqual({
      kind: "path",
      realPath: expectedLocalReal,
    });
  });

  test("projects.yaml accepts native Windows paths and resolveProjectTarget expands ~\\ paths", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const singleSegDir = join(home, "win-app");
    await mkdir(singleSegDir, { recursive: true });

    const paths = resolveCosplayPaths({}, home);
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(
      paths.projectsFile,
      [
        "schema_version: 1",
        "projects:",
        "  winapp:",
        '    path: "~\\\\win-app"',
        "    default_profile: coding",
        "  winabs:",
        '    path: "C:\\\\Work\\\\win-app"',
        "  winunc:",
        '    path: "\\\\\\\\server\\\\share\\\\repo"',
      ].join("\n"),
    );

    const loaded = await loadProjectsConfig(paths.projectsFile);
    expect(loaded.projects.winapp?.path).toBe("~\\win-app");
    expect(loaded.projects.winabs?.path).toBe("C:\\Work\\win-app");
    expect(loaded.projects.winunc?.path).toBe("\\\\server\\share\\repo");

    const resolved = await resolveProjectTarget({
      target: "winapp",
      callerCwd: root,
      paths,
      projectsConfig: loaded,
    });
    expect(resolved.kind).toBe("alias");
    expect(resolved.realPath).toBe(await realpath(singleSegDir));

    const directTildeBackslash = await resolveProjectTarget({
      target: "~\\win-app",
      callerCwd: root,
      paths,
      projectsConfig: { schema_version: 1, projects: {} },
    });
    expect(directTildeBackslash.kind).toBe("path");
    expect(directTildeBackslash.realPath).toBe(await realpath(singleSegDir));

    if (process.platform === "win32") {
      const nestedDir = join(home, "dev", "nested-win-app");
      await mkdir(nestedDir, { recursive: true });
      const nestedResolved = await resolveProjectTarget({
        target: "~\\dev\\nested-win-app",
        callerCwd: root,
        paths,
        projectsConfig: { schema_version: 1, projects: {} },
      });
      expect(nestedResolved.kind).toBe("path");
      expect(nestedResolved.realPath).toBe(await realpath(nestedDir));
    }
  });

  test("bare name resolves unambiguously when alias points to the same real directory as cwd/<name>", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const localDir = join(root, "allsight");
    await mkdir(home, { recursive: true });
    await mkdir(localDir, { recursive: true });

    const paths = resolveCosplayPaths({}, home);
    const expectedReal = await realpath(localDir);

    const resolved = await resolveProjectTarget({
      target: "allsight",
      callerCwd: root,
      paths,
      projectsConfig: {
        schema_version: 1,
        projects: {
          allsight: {
            path: localDir,
            default_profile: "coding",
          },
        },
      },
    });

    expect(resolved.kind).toBe("alias");
    expect(resolved.realPath).toBe(expectedReal);
    expect(resolved.project?.default_profile).toBe("coding");
  });

  test("rejects ambiguous target when bare name matches both an alias and a different local directory", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const localDir = join(root, "allsight");
    const otherDir = join(root, "other-allsight");
    await mkdir(home, { recursive: true });
    await mkdir(localDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });

    const paths = resolveCosplayPaths({}, home);

    await expect(
      resolveProjectTarget({
        target: "allsight",
        callerCwd: root,
        paths,
        projectsConfig: {
          schema_version: 1,
          projects: {
            allsight: {
              path: otherDir,
            },
          },
        },
      }),
    ).rejects.toThrow(/ambiguous/i);
  });

  test("rejects ambiguous target when unregistered bare name matches an existing local directory", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const localDir = join(root, "local-only");
    await mkdir(home, { recursive: true });
    await mkdir(localDir, { recursive: true });

    const paths = resolveCosplayPaths({}, home);

    await expect(
      resolveProjectTarget({
        target: "local-only",
        callerCwd: root,
        paths,
        projectsConfig: { schema_version: 1, projects: {} },
      }),
    ).rejects.toThrow(/ambiguous/i);
  });

  test("rejects unknown aliases (including prototype property names) and broken alias targets", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const paths = resolveCosplayPaths({}, home);

    await expect(
      resolveProjectTarget({
        target: "nonexistent",
        callerCwd: root,
        paths,
        projectsConfig: { schema_version: 1, projects: {} },
      }),
    ).rejects.toThrow(/unknown project alias/i);

    await expect(
      resolveProjectTarget({
        target: "toString",
        callerCwd: root,
        paths,
        projectsConfig: { schema_version: 1, projects: {} },
      }),
    ).rejects.toThrow(/unknown project alias/i);

    await expect(
      resolveProjectTarget({
        target: "broken",
        callerCwd: root,
        paths,
        projectsConfig: {
          schema_version: 1,
          projects: {
            broken: { path: join(root, "deleted-dir") },
          },
        },
      }),
    ).rejects.toThrow(/broken/i);
  });

  test("formats OS-appropriate remediation examples for unknown and ambiguous project targets", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const localDir = join(root, "demo");
    const otherDir = join(root, "other-demo");
    await mkdir(home, { recursive: true });
    await mkdir(localDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    const paths = resolveCosplayPaths({}, home);

    // Unknown alias — Windows vs POSIX examples
    await expect(
      resolveProjectTarget({
        target: "missing",
        callerCwd: root,
        paths,
        projectsConfig: { schema_version: 1, projects: {} },
        platform: "win32",
      }),
    ).rejects.toThrow('".\\missing", "C:\\path\\to\\project"');

    await expect(
      resolveProjectTarget({
        target: "missing",
        callerCwd: root,
        paths,
        projectsConfig: { schema_version: 1, projects: {} },
        platform: "linux",
      }),
    ).rejects.toThrow('"./missing", "/path/to/project"');

    // Ambiguous unregistered local directory — Windows vs POSIX examples
    await expect(
      resolveProjectTarget({
        target: "demo",
        callerCwd: root,
        paths,
        projectsConfig: { schema_version: 1, projects: {} },
        platform: "win32",
      }),
    ).rejects.toThrow('Use ".\\demo" to launch the local path explicitly, or register it with "cosplay project add .\\demo --name demo"');

    await expect(
      resolveProjectTarget({
        target: "demo",
        callerCwd: root,
        paths,
        projectsConfig: { schema_version: 1, projects: {} },
        platform: "darwin",
      }),
    ).rejects.toThrow('Use "./demo" to launch the local path explicitly, or register it with "cosplay project add ./demo --name demo"');

    // Ambiguous registered alias + local directory — Windows example
    await expect(
      resolveProjectTarget({
        target: "demo",
        callerCwd: root,
        paths,
        projectsConfig: {
          schema_version: 1,
          projects: { demo: { path: otherDir } },
        },
        platform: "win32",
      }),
    ).rejects.toThrow('Use ".\\demo" for the local path');
  });
});
