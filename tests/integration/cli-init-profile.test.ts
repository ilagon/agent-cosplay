import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createExecutableShim,
  makeTempDirWithCleanup,
  runCliSubprocess,
} from "../helpers/process.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-init-profile-int-"): Promise<string> {
  return makeTempDirWithCleanup(tempDirs, prefix);
}

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string } = {},
) {
  return runCliSubprocess(args, options);
}

async function makeEnv(homeSubdir = "home") {
  const root = await makeTempDir();
  const homeDir = join(root, homeSubdir);
  const xdgDataHome = join(root, "xdg-data");
  const localAppData = join(root, "local-app-data");
  return {
    root,
    homeDir,
    xdgDataHome,
    localAppData,
    env: buildIsolatedEnv({
      HOME: homeDir,
      USERPROFILE: homeDir,
      LOCALAPPDATA: localAppData,
      XDG_DATA_HOME: xdgDataHome,
    }),
  };
}

describe("cosplay init CLI", () => {
  test("--help lists init and profile commands", async () => {
    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("init");
    expect(help.stdout).toContain("profile");
  });

  test("scaffolds config skeleton and running init twice preserves existing user files byte-for-byte", async () => {
    const { homeDir, env } = await makeEnv();

    const first = await runCli(["init"], { env });
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain(join(homeDir, ".cosplay"));

    const configDir = join(homeDir, ".cosplay");
    const cosplayPath = join(configDir, "cosplay.yaml");
    const agentsPath = join(configDir, "AGENTS.md");
    const profilesDir = join(configDir, "profiles");
    const projectsExamplePath = join(configDir, "projects.example.yaml");
    const gitignorePath = join(configDir, ".gitignore");

    expect((await stat(profilesDir)).isDirectory()).toBe(true);
    expect(await readFile(gitignorePath, "utf8")).toContain("projects.yaml");

    // Modify user files and delete projects.example.yaml
    const customCosplay = Buffer.from("# custom\nschema_version: 1\n", "utf8");
    const customAgents = Buffer.from("Custom common instructions\n", "utf8");
    await writeFile(cosplayPath, customCosplay);
    await writeFile(agentsPath, customAgents);
    await rm(projectsExamplePath);

    const second = await runCli(["init"], { env });
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe("");

    expect(await readFile(cosplayPath)).toEqual(customCosplay);
    expect(await readFile(agentsPath)).toEqual(customAgents);
    expect((await readFile(projectsExamplePath, "utf8")).length).toBeGreaterThan(0);

    // No leftover atomic temp files
    const entries = await readdir(configDir);
    expect(entries.filter((e) => e.endsWith(".tmp"))).toEqual([]);
  });

  test("exits nonzero with actionable stderr when ~/.cosplay/profiles is a file", async () => {
    const { homeDir, env } = await makeEnv();
    const configDir = join(homeDir, ".cosplay");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "profiles"), "conflict\n");

    const result = await runCli(["init"], { env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("profiles");
  });
});

describe("cosplay profile create & list CLI", () => {
  test("creates profiles, lists them in text and --json, and works end-to-end with cosplay run", async () => {
    const { root, homeDir, env } = await makeEnv();

    expect((await runCli(["init"], { env })).exitCode).toBe(0);

    // Empty list before creating any profiles
    const emptyJson = await runCli(["profile", "list", "--json"], { env });
    expect(emptyJson.exitCode).toBe(0);
    expect(JSON.parse(emptyJson.stdout)).toEqual([]);

    const emptyText = await runCli(["profile", "list"], { env });
    expect(emptyText.exitCode).toBe(0);
    expect(emptyText.stdout).toMatch(/no profiles/i);

    // Create two profiles
    const createMarketing = await runCli(
      ["profile", "create", "marketing", "-d", "Marketing workflows"],
      { env },
    );
    expect(createMarketing.exitCode).toBe(0);
    expect(createMarketing.stderr).toBe("");

    const createCoding = await runCli(
      ["profile", "create", "coding", "-d", "Software engineering", "-H", "fake"],
      { env },
    );
    expect(createCoding.exitCode).toBe(0);
    expect(createCoding.stderr).toBe("");

    // Mark coding as default_profile in cosplay.yaml
    await writeFile(
      join(homeDir, ".cosplay", "cosplay.yaml"),
      "schema_version: 1\ndefault_profile: coding\nskills: []\n",
    );

    // Text listing
    const textList = await runCli(["profile", "list"], { env });
    expect(textList.exitCode).toBe(0);
    expect(textList.stdout).toContain("coding (default)");
    expect(textList.stdout).toContain("marketing");

    // JSON listing
    const jsonList = await runCli(["profile", "list", "--json"], { env });
    expect(jsonList.exitCode).toBe(0);
    expect(jsonList.stderr).toBe("");
    const parsed = JSON.parse(jsonList.stdout) as Array<Record<string, unknown>>;
    expect(parsed).toEqual([
      {
        name: "coding",
        description: "Software engineering",
        default_harness: "fake",
        instructions_path: join(homeDir, ".cosplay", "profiles", "coding", "AGENTS.md"),
        skills: [],
        profile_file: join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml"),
        is_default: true,
      },
      {
        name: "marketing",
        description: "Marketing workflows",
        instructions_path: join(homeDir, ".cosplay", "profiles", "marketing", "AGENTS.md"),
        skills: [],
        profile_file: join(homeDir, ".cosplay", "profiles", "marketing", "profile.yaml"),
        is_default: false,
      },
    ]);

    // Created profile works seamlessly with cosplay run
    const projectDir = join(root, "sample-project");
    await mkdir(projectDir, { recursive: true });
    const recordPath = join(root, "run-record.json");
    const runResult = await runCli(["run", projectDir, "-p", "coding"], {
      env: { ...env, COSPLAY_FAKE_HARNESS_RECORD: recordPath },
    });
    expect(runResult.exitCode).toBe(0);
    const record = JSON.parse(await readFile(recordPath, "utf8")) as { instructionsFile: string };
    const compiled = await readFile(record.instructionsFile, "utf8");
    expect(compiled).toContain("# coding");
  });

  test("refuses existing, invalid, traversal, and missing profile names with nonzero exit and actionable stderr", async () => {
    const { homeDir, env } = await makeEnv();
    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);

    const profileFile = join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml");
    const beforeBytes = await readFile(profileFile);

    const duplicate = await runCli(["profile", "create", "coding"], { env });
    expect(duplicate.exitCode).toBe(1);
    expect(duplicate.stderr).toMatch(/already exists/i);
    expect(await readFile(profileFile)).toEqual(beforeBytes);

    for (const badName of ["../escape", "a/b", ".hidden", "foo..bar", ""]) {
      const res = await runCli(["profile", "create", badName], { env });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toMatch(/invalid profile name/i);
    }

    const missingArg = await runCli(["profile", "create"], { env });
    expect(missingArg.exitCode).toBe(1);
    expect(missingArg.stderr.length).toBeGreaterThan(0);

    // Ensure no bogus directories were created
    expect(await readdir(join(homeDir, ".cosplay", "profiles"))).toEqual(["coding"]);
  });

  test("profile list exits nonzero with actionable stderr when a profile.yaml is corrupted", async () => {
    const { homeDir, env } = await makeEnv();
    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);

    const brokenPath = join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml");
    await writeFile(brokenPath, "schema_version: 1\nname: coding\nunknown_key: true\n");

    const res = await runCli(["profile", "list", "--json"], { env });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain(brokenPath);
    expect(res.stderr).toContain("unknown_key");
  });

  test("profile list rejects backslash separators in profile.yaml instructions with actionable forward-slash error", async () => {
    const { homeDir, env } = await makeEnv();
    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);

    const profilePath = join(homeDir, ".cosplay", "profiles", "coding", "profile.yaml");
    await writeFile(
      profilePath,
      ['schema_version: 1', 'name: coding', 'instructions: "prompts\\\\AGENTS.md"', ""].join("\n"),
    );

    const res = await runCli(["profile", "list", "--json"], { env });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain(profilePath);
    expect(res.stderr).toContain("instructions");
    expect(res.stderr).toContain("/");
  });

  test("CLI honors COSPLAY_DATA_DIR override and OS-native home/data directories via doctor --json", async () => {
    const root = await makeTempDir();
    const userProfileDir = join(root, "user-profile");
    const ignoredHomeDir = join(root, "git-bash-home");
    const localAppData = join(root, "local-app-data");
    const explicitDataDir = join(root, "explicit-data-dir");
    await mkdir(userProfileDir, { recursive: true });
    await mkdir(ignoredHomeDir, { recursive: true });
    await mkdir(localAppData, { recursive: true });

    const baseWinSys = {
      ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
      ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
      ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
      ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
      ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };

    const envDefault = {
      ...baseWinSys,
      USERPROFILE: userProfileDir,
      HOME: process.platform === "win32" ? ignoredHomeDir : userProfileDir,
      LOCALAPPDATA: localAppData,
    };

    expect((await runCli(["init"], { env: envDefault })).exitCode).toBe(0);
    const defaultDoctor = await runCli(["doctor", "--json"], { env: envDefault });
    expect(defaultDoctor.exitCode).toBe(0);
    const parsedDefault = JSON.parse(defaultDoctor.stdout) as {
      paths: { configDir: string; dataDir: string };
      env: { variables: Record<string, string> };
    };
    expect(parsedDefault.paths.configDir).toBe(join(userProfileDir, ".cosplay"));
    expect(parsedDefault.paths.dataDir).toBe(
      process.platform === "win32"
        ? join(localAppData, "cosplay")
        : join(userProfileDir, ".local", "share", "cosplay"),
    );
    expect(parsedDefault.env.variables.USERPROFILE).toBe(userProfileDir);
    expect(parsedDefault.env.variables.LOCALAPPDATA).toBe(localAppData);

    const envOverride = {
      ...envDefault,
      XDG_DATA_HOME: join(root, "ignored-xdg"),
      COSPLAY_DATA_DIR: explicitDataDir,
    };
    const overrideDoctor = await runCli(["doctor", "--json"], { env: envOverride });
    expect(overrideDoctor.exitCode).toBe(0);
    const parsedOverride = JSON.parse(overrideDoctor.stdout) as {
      paths: { dataDir: string };
    };
    expect(parsedOverride.paths.dataDir).toBe(explicitDataDir);
  });
});

describe("cosplay profile edit CLI", () => {
  test("opens profile.yaml and AGENTS.md in $EDITOR (including spaces & Unicode paths) without shell interpolation", async () => {
    const { root, homeDir, env } = await makeEnv("home café");
    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);

    const editorScript = join(root, "fake editor.ts");
    await writeFile(
      editorScript,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        "const target = args[args.length - 1];",
        'if (!target) process.exit(2);',
        'const mode = process.env.EDITOR_MODE ?? "yaml";',
        'const existing = readFileSync(target, "utf8");',
        'if (mode === "yaml") {',
        '  writeFileSync(target, `${existing}description: Edited via CLI\\n`, "utf8");',
        '} else if (mode === "invalid") {',
        '  writeFileSync(target, "schema_version: 2\\nname: coding\\n", "utf8");',
        '} else if (mode === "md") {',
        '  writeFileSync(target, `${existing}Added instruction line.\\n`, "utf8");',
        "}",
      ].join("\n"),
    );

    const editorCmd = `"${process.execPath}" "${editorScript}" --marker '$HOME;echo NO'`;

    // Edit profile.yaml
    const editYaml = await runCli(["profile", "edit", "coding"], {
      env: { ...env, EDITOR: editorCmd, EDITOR_MODE: "yaml" },
    });
    expect(editYaml.exitCode).toBe(0);
    expect(editYaml.stderr).toBe("");

    const listed = JSON.parse((await runCli(["profile", "list", "--json"], { env })).stdout) as Array<{
      name: string;
      description?: string;
    }>;
    expect(listed[0]?.description).toBe("Edited via CLI");

    // Edit AGENTS.md with --instructions
    const editMd = await runCli(["profile", "edit", "coding", "--instructions"], {
      env: { ...env, EDITOR: editorCmd, EDITOR_MODE: "md" },
    });
    expect(editMd.exitCode).toBe(0);
    const agentsContent = await readFile(
      join(homeDir, ".cosplay", "profiles", "coding", "AGENTS.md"),
      "utf8",
    );
    expect(agentsContent).toContain("Added instruction line.");

    // If edit produces invalid profile.yaml, CLI exits nonzero with actionable error
    const editInvalid = await runCli(["profile", "edit", "coding"], {
      env: { ...env, EDITOR: editorCmd, EDITOR_MODE: "invalid" },
    });
    expect(editInvalid.exitCode).toBe(1);
    expect(editInvalid.stderr).toContain("schema_version");
  });

  test("fails cleanly with nonzero exit and actionable stderr on missing EDITOR, non-TTY terminal editor, missing binary, nonzero editor exit, missing profile, or invalid name", async () => {
    const { root, env } = await makeEnv();
    expect((await runCli(["init"], { env })).exitCode).toBe(0);
    expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);

    // Missing EDITOR (OS-appropriate hint, no silent fallback)
    const noEditor = await runCli(["profile", "edit", "coding"], { env });
    expect(noEditor.exitCode).toBe(1);
    expect(noEditor.stderr).toContain("EDITOR");
    expect(noEditor.stderr).toMatch(process.platform === "win32" ? /notepad/i : /EDITOR=vi/);

    // Terminal-only editor in non-TTY subprocess (including .exe suffix)
    const ttyEditor = await runCli(["profile", "edit", "coding"], {
      env: { ...env, EDITOR: "vim" },
    });
    expect(ttyEditor.exitCode).toBe(1);
    expect(ttyEditor.stderr).toMatch(/non-interactive|TTY/i);

    const ttyExeEditor = await runCli(["profile", "edit", "coding"], {
      env: { ...env, EDITOR: "nvim.exe" },
    });
    expect(ttyExeEditor.exitCode).toBe(1);
    expect(ttyExeEditor.stderr).toMatch(/non-interactive|TTY/i);

    // Cross-platform .cmd / POSIX shim editor resolved via PATH
    const shimBinDir = join(root, "editor shims");
    const editorShim = await createExecutableShim({
      dir: shimBinDir,
      name: "shim-editor",
      scriptContent: [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "const target = process.argv[process.argv.length - 1];",
        'if (!target) process.exit(2);',
        'const existing = readFileSync(target, "utf8");',
        'writeFileSync(target, `${existing}description: Edited via PATH shim\\n`, "utf8");',
      ].join("\n"),
    });
    const shimEdit = await runCli(["profile", "edit", "coding"], {
      env: buildIsolatedEnv(
        {
          ...env,
          EDITOR: `${editorShim.name} --wait --marker '$HOME;echo NO'`,
        },
        { prependPath: [shimBinDir] },
      ),
    });
    expect(shimEdit.exitCode).toBe(0);
    const listedAfterShim = JSON.parse(
      (await runCli(["profile", "list", "--json"], { env })).stdout,
    ) as Array<{ description?: string }>;
    expect(listedAfterShim[0]?.description).toBe("Edited via PATH shim");

    // Missing editor executable
    const missingBin = await runCli(["profile", "edit", "coding"], {
      env: { ...env, EDITOR: "nonexistent-editor-binary-999" },
    });
    expect(missingBin.exitCode).toBe(1);
    expect(missingBin.stderr).toContain("nonexistent-editor-binary-999");

    // Editor exits nonzero -> preserves exit code and writes actionable stderr
    const failScript = join(root, "fail-editor.ts");
    await writeFile(failScript, "process.exit(7);\n");
    const editorFails = await runCli(["profile", "edit", "coding"], {
      env: { ...env, EDITOR: `"${process.execPath}" "${failScript}"` },
    });
    expect(editorFails.exitCode).toBe(7);
    expect(editorFails.stderr).toContain("status 7");

    // Nonexistent profile
    const missingProfile = await runCli(["profile", "edit", "does-not-exist"], {
      env: { ...env, EDITOR: "true" },
    });
    expect(missingProfile.exitCode).toBe(1);
    expect(missingProfile.stderr).toMatch(/does not exist/i);

    // Traversal profile name
    const traversal = await runCli(["profile", "edit", "../escape"], {
      env: { ...env, EDITOR: "true" },
    });
    expect(traversal.exitCode).toBe(1);
    expect(traversal.stderr).toMatch(/invalid profile name/i);

    // Missing <name> argument
    const missingArg = await runCli(["profile", "edit"], {
      env: { ...env, EDITOR: "true" },
    });
    expect(missingArg.exitCode).toBe(1);
    expect(missingArg.stderr.length).toBeGreaterThan(0);
  });
});
