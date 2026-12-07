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
  test("uses XDG_DATA_HOME when set and homeDir/.cosplay for config", () => {
    const paths = resolveCosplayPaths(
      { XDG_DATA_HOME: "/tmp/custom-xdg" },
      "/tmp/fake-home",
    );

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

  test("falls back to homeDir/.local/share/cosplay when XDG_DATA_HOME is unset, blank, or relative", () => {
    const fromUnset = resolveCosplayPaths({}, "/tmp/fake-home");
    const fromBlank = resolveCosplayPaths({ XDG_DATA_HOME: "   " }, "/tmp/fake-home");
    const fromRelative = resolveCosplayPaths({ XDG_DATA_HOME: "relative/path" }, "/tmp/fake-home");

    expect(fromUnset.dataDir).toBe("/tmp/fake-home/.local/share/cosplay");
    expect(fromBlank.dataDir).toBe("/tmp/fake-home/.local/share/cosplay");
    expect(fromRelative.dataDir).toBe("/tmp/fake-home/.local/share/cosplay");
  });

  test("uses COSPLAY_CONFIG_DIR when set and absolute, ignoring blank or relative values", () => {
    const custom = resolveCosplayPaths(
      { COSPLAY_CONFIG_DIR: "/tmp/custom-cosplay-cfg" },
      "/tmp/fake-home",
    );
    expect(custom.configDir).toBe("/tmp/custom-cosplay-cfg");
    expect(custom.cosplayFile).toBe("/tmp/custom-cosplay-cfg/cosplay.yaml");
    expect(custom.profilesDir).toBe("/tmp/custom-cosplay-cfg/profiles");

    const blank = resolveCosplayPaths({ COSPLAY_CONFIG_DIR: "   " }, "/tmp/fake-home");
    expect(blank.configDir).toBe("/tmp/fake-home/.cosplay");

    const relativeCfg = resolveCosplayPaths(
      { COSPLAY_CONFIG_DIR: "relative/cosplay" },
      "/tmp/fake-home",
    );
    expect(relativeCfg.configDir).toBe("/tmp/fake-home/.cosplay");
  });
});

describe("expandUserPath", () => {
  test("expands bare ~ and leading ~/ against homeDir", () => {
    expect(expandUserPath("~", "/tmp/fake-home")).toBe("/tmp/fake-home");
    expect(expandUserPath("~/dev/my app/café", "/tmp/fake-home")).toBe(
      "/tmp/fake-home/dev/my app/café",
    );
  });

  test("does not perform shell expansion or expand ~otheruser", () => {
    expect(expandUserPath("$HOME/project", "/tmp/fake-home")).toBe("$HOME/project");
    expect(expandUserPath("$(whoami)/project", "/tmp/fake-home")).toBe("$(whoami)/project");
    expect(expandUserPath("`id`/project", "/tmp/fake-home")).toBe("`id`/project");
    expect(expandUserPath("~other/project", "/tmp/fake-home")).toBe("~other/project");
    expect(expandUserPath("/tmp/~/literal", "/tmp/fake-home")).toBe("/tmp/~/literal");
  });
});

describe("resolveRelativeToFile", () => {
  test("resolves relative paths against the declaring file's directory", () => {
    expect(
      resolveRelativeToFile(
        "AGENTS.md",
        "/tmp/fake-home/.cosplay/profiles/coding/profile.yaml",
        "/tmp/fake-home",
      ),
    ).toBe("/tmp/fake-home/.cosplay/profiles/coding/AGENTS.md");

    expect(
      resolveRelativeToFile(
        "../../shared/base.md",
        "/tmp/fake-home/.cosplay/profiles/coding/profile.yaml",
        "/tmp/fake-home",
      ),
    ).toBe("/tmp/fake-home/.cosplay/shared/base.md");
  });

  test("expands leading ~ and keeps absolute paths unchanged", () => {
    expect(
      resolveRelativeToFile(
        "~/notes/instructions.md",
        "/tmp/fake-home/.cosplay/profiles/coding/profile.yaml",
        "/tmp/fake-home",
      ),
    ).toBe("/tmp/fake-home/notes/instructions.md");

    expect(
      resolveRelativeToFile(
        "/opt/shared/AGENTS.md",
        "/tmp/fake-home/.cosplay/profiles/coding/profile.yaml",
        "/tmp/fake-home",
      ),
    ).toBe("/opt/shared/AGENTS.md");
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
});
