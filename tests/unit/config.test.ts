import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCosplayConfig, loadProfile } from "../../src/config/load.ts";
import {
  expandUserPath,
  resolveCosplayPaths,
  resolveRelativeToFile,
} from "../../src/config/paths.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cosplay-config-test-"));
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

describe("resolveCosplayPaths", () => {
  test("POSIX: uses XDG_DATA_HOME when set and homeDir/.cosplay for config", () => {
    const paths = resolveCosplayPaths(
      { XDG_DATA_HOME: "/tmp/custom-xdg" },
      "/tmp/fake-home",
      "linux",
    );

    expect(paths.homeDir).toBe("/tmp/fake-home");
    expect(paths.configDir).toBe("/tmp/fake-home/.cosplay");
    expect(paths.cosplayFile).toBe("/tmp/fake-home/.cosplay/cosplay.yaml");
    expect(paths.commonInstructionsFile).toBe("/tmp/fake-home/.cosplay/AGENTS.md");
    expect(paths.profilesDir).toBe("/tmp/fake-home/.cosplay/profiles");
    expect(paths.dataDir).toBe("/tmp/custom-xdg/cosplay");
    expect(paths.registryDir).toBe("/tmp/custom-xdg/cosplay/registry");
    expect(paths.environmentsDir).toBe("/tmp/custom-xdg/cosplay/environments");
    expect(paths.sessionsDir).toBe("/tmp/custom-xdg/cosplay/sessions");
    expect(paths.tmpDir).toBe("/tmp/custom-xdg/cosplay/tmp");
  });

  test("POSIX: falls back to homeDir/.local/share/cosplay when XDG_DATA_HOME is unset, blank, or relative", () => {
    const fromUnset = resolveCosplayPaths({}, "/tmp/fake-home", "linux");
    const fromBlank = resolveCosplayPaths({ XDG_DATA_HOME: "   " }, "/tmp/fake-home", "darwin");
    const fromRelative = resolveCosplayPaths(
      { XDG_DATA_HOME: "relative/path" },
      "/tmp/fake-home",
      "linux",
    );

    expect(fromUnset.dataDir).toBe("/tmp/fake-home/.local/share/cosplay");
    expect(fromBlank.dataDir).toBe("/tmp/fake-home/.local/share/cosplay");
    expect(fromRelative.dataDir).toBe("/tmp/fake-home/.local/share/cosplay");
  });

  test("POSIX: COSPLAY_DATA_DIR overrides XDG_DATA_HOME and defaults (with ~ expansion)", () => {
    const direct = resolveCosplayPaths(
      {
        COSPLAY_DATA_DIR: "/var/lib/cosplay-data",
        XDG_DATA_HOME: "/tmp/ignored-xdg",
      },
      "/tmp/fake-home",
      "linux",
    );
    expect(direct.dataDir).toBe("/var/lib/cosplay-data");
    expect(direct.registryDir).toBe("/var/lib/cosplay-data/registry");

    const tilde = resolveCosplayPaths(
      {
        COSPLAY_DATA_DIR: "~/custom-data",
        XDG_DATA_HOME: "/tmp/ignored-xdg",
      },
      "/tmp/fake-home",
      "darwin",
    );
    expect(tilde.dataDir).toBe("/tmp/fake-home/custom-data");

    const blank = resolveCosplayPaths(
      {
        COSPLAY_DATA_DIR: "   ",
        XDG_DATA_HOME: "/tmp/custom-xdg",
      },
      "/tmp/fake-home",
      "linux",
    );
    expect(blank.dataDir).toBe("/tmp/custom-xdg/cosplay");
  });

  test("POSIX: uses COSPLAY_CONFIG_DIR when non-blank (expanding ~) and ignores blank values", () => {
    const custom = resolveCosplayPaths(
      { COSPLAY_CONFIG_DIR: "/tmp/custom-cosplay-cfg" },
      "/tmp/fake-home",
      "linux",
    );
    expect(custom.configDir).toBe("/tmp/custom-cosplay-cfg");
    expect(custom.cosplayFile).toBe("/tmp/custom-cosplay-cfg/cosplay.yaml");
    expect(custom.profilesDir).toBe("/tmp/custom-cosplay-cfg/profiles");

    const tildeCfg = resolveCosplayPaths(
      { COSPLAY_CONFIG_DIR: "~/custom-cosplay" },
      "/tmp/fake-home",
      "linux",
    );
    expect(tildeCfg.configDir).toBe("/tmp/fake-home/custom-cosplay");

    const blank = resolveCosplayPaths({ COSPLAY_CONFIG_DIR: "   " }, "/tmp/fake-home", "linux");
    expect(blank.configDir).toBe("/tmp/fake-home/.cosplay");
  });

  test("Windows: prefers USERPROFILE over HOME and resolves config to %USERPROFILE%\\.cosplay and data via precedence", () => {
    const fromLocalAppData = resolveCosplayPaths(
      {
        UserProfile: "C:\\Users\\Alice",
        HOME: "C:\\Users\\GitBashIgnored",
        LocalAppData: "C:\\Users\\Alice\\AppData\\Local",
      },
      undefined,
      "win32",
    );

    expect(fromLocalAppData.homeDir).toBe("C:\\Users\\Alice");
    expect(fromLocalAppData.configDir).toBe("C:\\Users\\Alice\\.cosplay");
    expect(fromLocalAppData.cosplayFile).toBe("C:\\Users\\Alice\\.cosplay\\cosplay.yaml");
    expect(fromLocalAppData.projectsFile).toBe("C:\\Users\\Alice\\.cosplay\\projects.yaml");
    expect(fromLocalAppData.dataDir).toBe("C:\\Users\\Alice\\AppData\\Local\\cosplay");
    expect(fromLocalAppData.registryDir).toBe("C:\\Users\\Alice\\AppData\\Local\\cosplay\\registry");

    const fallbackLocalAppData = resolveCosplayPaths(
      { USERPROFILE: "C:\\Users\\Alice" },
      undefined,
      "win32",
    );
    expect(fallbackLocalAppData.dataDir).toBe("C:\\Users\\Alice\\AppData\\Local\\cosplay");

    const relativeLocalAppData = resolveCosplayPaths(
      { USERPROFILE: "C:\\Users\\Alice", LOCALAPPDATA: "relative\\local" },
      undefined,
      "win32",
    );
    expect(relativeLocalAppData.dataDir).toBe("C:\\Users\\Alice\\AppData\\Local\\cosplay");

    const xdgOverridesLocalAppData = resolveCosplayPaths(
      {
        USERPROFILE: "C:\\Users\\Alice",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        XDG_DATA_HOME: "D:\\xdg-data",
      },
      undefined,
      "win32",
    );
    expect(xdgOverridesLocalAppData.dataDir).toBe("D:\\xdg-data\\cosplay");

    const relativeXdgIgnored = resolveCosplayPaths(
      {
        USERPROFILE: "C:\\Users\\Alice",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        XDG_DATA_HOME: "C:relative-xdg",
      },
      undefined,
      "win32",
    );
    expect(relativeXdgIgnored.dataDir).toBe("C:\\Users\\Alice\\AppData\\Local\\cosplay");

    const cosplayDataDirWins = resolveCosplayPaths(
      {
        USERPROFILE: "C:\\Users\\Alice",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        XDG_DATA_HOME: "D:\\xdg-data",
        COSPLAY_DATA_DIR: "~\\custom-data",
        COSPLAY_CONFIG_DIR: "~\\custom-cfg",
      },
      undefined,
      "win32",
    );
    expect(cosplayDataDirWins.dataDir).toBe("C:\\Users\\Alice\\custom-data");
    expect(cosplayDataDirWins.configDir).toBe("C:\\Users\\Alice\\custom-cfg");
  });

  test("Windows: ignores Git Bash/MSYS POSIX and drive-relative XDG_DATA_HOME, accepting only drive-letter or UNC roots", () => {
    const baseEnv = {
      USERPROFILE: "C:\\Users\\Alice",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
    };

    for (const nonRooted of [
      "/c/Users/Alice/.local/share",
      "/home/alice/.local/share",
      "\\Users\\Alice\\xdg",
      "C:relative\\xdg",
      "\\\\server",
    ]) {
      const paths = resolveCosplayPaths(
        { ...baseEnv, XDG_DATA_HOME: nonRooted },
        undefined,
        "win32",
      );
      expect(paths.dataDir).toBe("C:\\Users\\Alice\\AppData\\Local\\cosplay");
    }

    const forwardSlashDrive = resolveCosplayPaths(
      { ...baseEnv, XDG_DATA_HOME: "D:/xdg-data" },
      undefined,
      "win32",
    );
    expect(forwardSlashDrive.dataDir).toBe("D:\\xdg-data\\cosplay");

    const uncXdg = resolveCosplayPaths(
      { ...baseEnv, XDG_DATA_HOME: "\\\\fileserver\\share\\xdg" },
      undefined,
      "win32",
    );
    expect(uncXdg.dataDir).toBe("\\\\fileserver\\share\\xdg\\cosplay");

    const nonRootedLocalAppData = resolveCosplayPaths(
      { USERPROFILE: "C:\\Users\\Alice", LOCALAPPDATA: "/c/Users/Alice/AppData/Local" },
      undefined,
      "win32",
    );
    expect(nonRootedLocalAppData.dataDir).toBe("C:\\Users\\Alice\\AppData\\Local\\cosplay");
  });
});

describe("expandUserPath", () => {
  test("expands bare ~, leading ~/, and leading ~\\ against homeDir", () => {
    expect(expandUserPath("~", "/tmp/fake-home", "linux")).toBe("/tmp/fake-home");
    expect(expandUserPath("~/dev/my app/café", "/tmp/fake-home", "linux")).toBe(
      "/tmp/fake-home/dev/my app/café",
    );
    expect(expandUserPath("~\\dev\\app", "C:\\Users\\Alice", "win32")).toBe(
      "C:\\Users\\Alice\\dev\\app",
    );
    expect(expandUserPath("~/dev/app", "C:\\Users\\Alice", "win32")).toBe(
      "C:\\Users\\Alice\\dev\\app",
    );
  });

  test("does not perform shell expansion or expand ~otheruser", () => {
    expect(expandUserPath("$HOME/project", "/tmp/fake-home", "linux")).toBe("$HOME/project");
    expect(expandUserPath("$(whoami)/project", "/tmp/fake-home", "linux")).toBe(
      "$(whoami)/project",
    );
    expect(expandUserPath("`id`/project", "/tmp/fake-home", "linux")).toBe("`id`/project");
    expect(expandUserPath("~other/project", "/tmp/fake-home", "linux")).toBe("~other/project");
    expect(expandUserPath("/tmp/~/literal", "/tmp/fake-home", "linux")).toBe("/tmp/~/literal");
  });
});

describe("resolveRelativeToFile", () => {
  test("resolves relative paths against the declaring file's directory on POSIX and Windows", () => {
    expect(
      resolveRelativeToFile(
        "AGENTS.md",
        "/tmp/fake-home/.cosplay/profiles/coding/profile.yaml",
        "/tmp/fake-home",
        "linux",
      ),
    ).toBe("/tmp/fake-home/.cosplay/profiles/coding/AGENTS.md");

    expect(
      resolveRelativeToFile(
        "../../shared/base.md",
        "/tmp/fake-home/.cosplay/profiles/coding/profile.yaml",
        "/tmp/fake-home",
        "linux",
      ),
    ).toBe("/tmp/fake-home/.cosplay/shared/base.md");

    expect(
      resolveRelativeToFile(
        "prompts/AGENTS.md",
        "C:\\Users\\Alice\\.cosplay\\profiles\\coding\\profile.yaml",
        "C:\\Users\\Alice",
        "win32",
      ),
    ).toBe("C:\\Users\\Alice\\.cosplay\\profiles\\coding\\prompts\\AGENTS.md");
  });

  test("expands leading ~ / ~\\ and keeps absolute paths unchanged on POSIX and Windows", () => {
    expect(
      resolveRelativeToFile(
        "~/notes/instructions.md",
        "/tmp/fake-home/.cosplay/profiles/coding/profile.yaml",
        "/tmp/fake-home",
        "linux",
      ),
    ).toBe("/tmp/fake-home/notes/instructions.md");

    expect(
      resolveRelativeToFile(
        "/opt/shared/AGENTS.md",
        "/tmp/fake-home/.cosplay/profiles/coding/profile.yaml",
        "/tmp/fake-home",
        "linux",
      ),
    ).toBe("/opt/shared/AGENTS.md");

    expect(
      resolveRelativeToFile(
        "~\\dev\\allsight",
        "C:\\Users\\Alice\\.cosplay\\projects.yaml",
        "C:\\Users\\Alice",
        "win32",
      ),
    ).toBe("C:\\Users\\Alice\\dev\\allsight");

    expect(
      resolveRelativeToFile(
        "D:\\Work\\allsight",
        "C:\\Users\\Alice\\.cosplay\\projects.yaml",
        "C:\\Users\\Alice",
        "win32",
      ),
    ).toBe("D:\\Work\\allsight");
  });
});

describe("loadCosplayConfig", () => {
  test("loads a valid cosplay.yaml with schema_version 1", async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, "cosplay.yaml");
    await writeFile(
      configPath,
      [
        "schema_version: 1",
        "default_profile: coding",
        "default_harness: fake",
        "skills:",
        "  - mattpocock/skills/tdd",
      ].join("\n"),
    );

    const config = await loadCosplayConfig(configPath);
    expect(config).toEqual({
      schema_version: 1,
      default_profile: "coding",
      default_harness: "fake",
      skills: ["mattpocock/skills/tdd"],
    });
  });

  test("rejects wrong schema_version with file path and field name", async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, "cosplay.yaml");
    await writeFile(configPath, "schema_version: 2\n");

    await expect(loadCosplayConfig(configPath)).rejects.toThrow(configPath);
    await expect(loadCosplayConfig(configPath)).rejects.toThrow("schema_version");
  });

  test("rejects unknown keys with file path and field name", async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, "cosplay.yaml");
    await writeFile(configPath, "schema_version: 1\nunknown_flag: true\n");

    await expect(loadCosplayConfig(configPath)).rejects.toThrow(configPath);
    await expect(loadCosplayConfig(configPath)).rejects.toThrow("unknown_flag");
  });

  test("rejects path traversal in default_profile with file path and field name", async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, "cosplay.yaml");
    await writeFile(configPath, "schema_version: 1\ndefault_profile: ../evil\n");

    await expect(loadCosplayConfig(configPath)).rejects.toThrow(configPath);
    await expect(loadCosplayConfig(configPath)).rejects.toThrow("default_profile");
  });

  test("rejects path traversal in skills with file path and field name", async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, "cosplay.yaml");
    await writeFile(configPath, "schema_version: 1\nskills:\n  - owner/../escape\n");

    await expect(loadCosplayConfig(configPath)).rejects.toThrow(configPath);
    await expect(loadCosplayConfig(configPath)).rejects.toThrow("skills.0");
  });

  test("reports file path on invalid YAML syntax or missing file", async () => {
    const dir = await makeTempDir();
    const badPath = join(dir, "bad.yaml");
    await writeFile(badPath, "schema_version: [unterminated\n");

    await expect(loadCosplayConfig(badPath)).rejects.toThrow(badPath);

    const missingPath = join(dir, "missing.yaml");
    await expect(loadCosplayConfig(missingPath)).rejects.toThrow(missingPath);
  });
});

describe("loadProfile", () => {
  test("loads a valid profile and resolves relative instructions against profile.yaml", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);
    const profileDir = join(paths.profilesDir, "coding");
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "profile.yaml"),
      [
        "schema_version: 1",
        "name: coding",
        "description: General software engineering",
        "default_harness: fake",
        "instructions: AGENTS.md",
      ].join("\n"),
    );
    await writeFile(join(profileDir, "AGENTS.md"), "# Coding Profile\nWrite clean code.\n");

    const profile = await loadProfile("coding", paths);

    expect(profile.name).toBe("coding");
    expect(profile.description).toBe("General software engineering");
    expect(profile.defaultHarness).toBe("fake");
    expect(profile.profileFile).toBe(join(profileDir, "profile.yaml"));
    expect(profile.instructionsPath).toBe(join(profileDir, "AGENTS.md"));
    expect(profile.instructionsContent).toBe("# Coding Profile\nWrite clean code.\n");
  });

  test("rejects path traversal and invalid profile names", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);

    for (const bad of ["../escape", "a/b", "a\\b", "..", ".", ".hidden", ""]) {
      await expect(loadProfile(bad, paths)).rejects.toThrow(/profile/i);
    }
  });

  test("rejects invalid profile.yaml fields with file path and field name", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);
    const profileDir = join(paths.profilesDir, "coding");
    const profileFile = join(profileDir, "profile.yaml");
    await mkdir(profileDir, { recursive: true });
    await writeFile(profileFile, "schema_version: 1\nname: coding\nextra_field: 123\n");

    await expect(loadProfile("coding", paths)).rejects.toThrow(profileFile);
    await expect(loadProfile("coding", paths)).rejects.toThrow("extra_field");
  });

  test("rejects mismatched profile.yaml name with file path and field name", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);
    const profileDir = join(paths.profilesDir, "coding");
    const profileFile = join(profileDir, "profile.yaml");
    await mkdir(profileDir, { recursive: true });
    await writeFile(profileFile, "schema_version: 1\nname: marketing\n");

    await expect(loadProfile("coding", paths)).rejects.toThrow(profileFile);
    await expect(loadProfile("coding", paths)).rejects.toThrow("name");
  });

  test("errors when explicitly configured instructions file is missing", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);
    const profileDir = join(paths.profilesDir, "coding");
    const profileFile = join(profileDir, "profile.yaml");
    await mkdir(profileDir, { recursive: true });
    await writeFile(profileFile, "schema_version: 1\nname: coding\ninstructions: missing.md\n");

    await expect(loadProfile("coding", paths)).rejects.toThrow(profileFile);
    await expect(loadProfile("coding", paths)).rejects.toThrow("instructions");
  });

  test("rejects backslash separators in profile.yaml instructions and harness config paths with forward-slash remediation", async () => {
    const home = await makeTempDir();
    const paths = resolveCosplayPaths({}, home);
    const profileDir = join(paths.profilesDir, "coding");
    const profileFile = join(profileDir, "profile.yaml");
    await mkdir(join(profileDir, "prompts"), { recursive: true });
    await mkdir(join(profileDir, "harnesses"), { recursive: true });
    await writeFile(join(profileDir, "prompts", "AGENTS.md"), "# Prompt\n");
    await writeFile(join(profileDir, "harnesses", "claude.json"), "{}\n");

    await writeFile(
      profileFile,
      ["schema_version: 1", "name: coding", 'instructions: "prompts\\\\AGENTS.md"'].join("\n"),
    );
    await expect(loadProfile("coding", paths)).rejects.toThrow(profileFile);
    await expect(loadProfile("coding", paths)).rejects.toThrow(/instructions/);
    await expect(loadProfile("coding", paths)).rejects.toThrow(/\//);

    await writeFile(
      profileFile,
      [
        "schema_version: 1",
        "name: coding",
        "instructions: prompts/AGENTS.md",
        "harnesses:",
        "  claude:",
        '    config: "harnesses\\\\claude.json"',
      ].join("\n"),
    );
    await expect(loadProfile("coding", paths)).rejects.toThrow(profileFile);
    await expect(loadProfile("coding", paths)).rejects.toThrow(/harnesses\.claude\.config/);
    await expect(loadProfile("coding", paths)).rejects.toThrow(/\//);

    // Portable forward-slash paths succeed on every OS
    await writeFile(
      profileFile,
      [
        "schema_version: 1",
        "name: coding",
        "instructions: prompts/AGENTS.md",
        "harnesses:",
        "  claude:",
        "    config: harnesses/claude.json",
      ].join("\n"),
    );
    const loaded = await loadProfile("coding", paths);
    expect(loaded.instructionsPath).toBe(join(profileDir, "prompts", "AGENTS.md"));
    expect(loaded.harnesses.claude?.configPath).toBe(join(profileDir, "harnesses", "claude.json"));
  });
});
