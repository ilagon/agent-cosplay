import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { initCosplayConfig } from "../../src/commands/init.ts";
import {
  createProfile,
  editProfile,
  formatProfileList,
  listProfiles,
  parseEditorCommand,
  requiresInteractiveTty,
} from "../../src/commands/profile.ts";
import { atomicWriteFile } from "../../src/config/atomic.ts";
import { loadCosplayConfig, loadProfile } from "../../src/config/load.ts";
import { resolveCosplayPaths } from "../../src/config/paths.ts";
import { buildIsolatedEnv, createExecutableShim } from "../helpers/process.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cosplay-init-profile-unit-"));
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

describe("initCosplayConfig", () => {
  test("creates the full config skeleton on first run with valid cosplay.yaml and .gitignore excluding projects.yaml", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);

    const result = await initCosplayConfig(paths);

    expect(result.configDir).toBe(paths.configDir);
    expect(result.skipped).toEqual([]);
    expect(result.created).toEqual([
      paths.cosplayFile,
      paths.commonInstructionsFile,
      paths.profilesDir,
      join(paths.configDir, "projects.example.yaml"),
      join(paths.configDir, ".gitignore"),
    ]);

    // cosplay.yaml parses and validates against CosplayConfigSchema
    const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
    expect(cosplayConfig).toEqual({
      schema_version: 1,
      skills: [],
    });

    // Common AGENTS.md exists and is non-empty
    const commonAgents = await readFile(paths.commonInstructionsFile, "utf8");
    expect(commonAgents.length).toBeGreaterThan(0);

    // profiles/ is a directory
    const profilesStat = await stat(paths.profilesDir);
    expect(profilesStat.isDirectory()).toBe(true);

    // projects.example.yaml is valid YAML with schema_version: 1 and projects map
    const exampleRaw = await readFile(join(paths.configDir, "projects.example.yaml"), "utf8");
    const exampleParsed = parseYaml(exampleRaw) as { schema_version: number; projects: Record<string, unknown> };
    expect(exampleParsed.schema_version).toBe(1);
    expect(typeof exampleParsed.projects).toBe("object");
    expect(Object.keys(exampleParsed.projects).length).toBeGreaterThan(0);

    // .gitignore excludes projects.yaml
    const gitignore = await readFile(join(paths.configDir, ".gitignore"), "utf8");
    expect(gitignore.split(/\r?\n/).map((line) => line.trim())).toContain("projects.yaml");

    // No leftover temp files in configDir
    const entries = await readdir(paths.configDir);
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("second run is idempotent: creates only missing files and leaves existing user files byte-identical", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);

    await initCosplayConfig(paths);

    // Customize existing user files with arbitrary bytes/whitespace/comments
    const customCosplayBytes = Buffer.from(
      "# user custom header\nschema_version: 1\ndefault_profile: coding\n# trailing comment\n",
      "utf8",
    );
    const customAgentsBytes = Buffer.from("# My custom instructions\r\nKeep CRLF\r\n", "utf8");
    const customGitignoreBytes = Buffer.from("projects.yaml\n*.secret\n", "utf8");

    await writeFile(paths.cosplayFile, customCosplayBytes);
    await writeFile(paths.commonInstructionsFile, customAgentsBytes);
    await writeFile(join(paths.configDir, ".gitignore"), customGitignoreBytes);

    // Delete one scaffolded file to verify init recreates missing files only
    const projectsExamplePath = join(paths.configDir, "projects.example.yaml");
    await rm(projectsExamplePath);

    const second = await initCosplayConfig(paths);

    expect(second.created).toEqual([projectsExamplePath]);
    expect(second.skipped).toEqual([
      paths.cosplayFile,
      paths.commonInstructionsFile,
      paths.profilesDir,
      join(paths.configDir, ".gitignore"),
    ]);

    expect(await readFile(paths.cosplayFile)).toEqual(customCosplayBytes);
    expect(await readFile(paths.commonInstructionsFile)).toEqual(customAgentsBytes);
    expect(await readFile(join(paths.configDir, ".gitignore"))).toEqual(customGitignoreBytes);
    expect((await readFile(projectsExamplePath, "utf8")).length).toBeGreaterThan(0);

    // Third run creates nothing at all
    const third = await initCosplayConfig(paths);
    expect(third.created).toEqual([]);
    expect(third.skipped).toHaveLength(5);
  });

  test("fails cleanly if a required file path is occupied by a directory or profiles path is a file", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.profilesDir, "not a directory\n");

    await expect(initCosplayConfig(paths)).rejects.toThrow(paths.profilesDir);

    const homeDir2 = await makeTempHome();
    const paths2 = resolveCosplayPaths({}, homeDir2);
    await mkdir(paths2.cosplayFile, { recursive: true });

    await expect(initCosplayConfig(paths2)).rejects.toThrow(paths2.cosplayFile);
  });

  test("falls back cleanly to exclusive file creation when hardlinks are unsupported (EPERM, ENOSYS, EXDEV)", async () => {
    for (const code of ["EPERM", "ENOSYS", "EXDEV"] as const) {
      const homeDir = await makeTempHome();
      const paths = resolveCosplayPaths({}, homeDir);

      let linkAttempts = 0;
      const failingLink = async (): Promise<void> => {
        linkAttempts += 1;
        const err = new Error(`hardlink unsupported: ${code}`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      };

      const first = await initCosplayConfig(paths, { linkFn: failingLink });
      expect(linkAttempts).toBe(4);
      expect(first.created).toHaveLength(5);
      expect(first.skipped).toEqual([]);
      expect((await loadCosplayConfig(paths.cosplayFile)).schema_version).toBe(1);

      // No leftover .tmp files
      const entries = await readdir(paths.configDir);
      expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);

      // Existing user files remain untouched on subsequent runs even with failing linkFn
      const customContent = "# user custom\nschema_version: 1\n";
      await writeFile(paths.cosplayFile, customContent, "utf8");
      const second = await initCosplayConfig(paths, { linkFn: failingLink });
      expect(second.created).toEqual([]);
      expect(second.skipped).toHaveLength(5);
      expect(await readFile(paths.cosplayFile, "utf8")).toBe(customContent);
    }
  });
});

describe("atomicWriteFile", () => {
  test("retries boundedly on transient Windows EPERM, EACCES, and EBUSY rename errors and succeeds once lock clears", async () => {
    const dir = await makeTempHome();
    const target = join(dir, "config.yaml");
    const transientCodes = ["EPERM", "EACCES", "EBUSY"] as const;

    let calls = 0;
    const delays: number[] = [];
    await atomicWriteFile(target, "schema_version: 1\n", {
      platform: "win32",
      maxAttempts: 5,
      baseDelayMs: 5,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
      renameFn: async (from, to) => {
        calls += 1;
        if (calls <= transientCodes.length) {
          const err = new Error(`transient ${transientCodes[calls - 1]}`) as NodeJS.ErrnoException;
          err.code = transientCodes[calls - 1];
          throw err;
        }
        await rename(from, to);
      },
    });

    expect(calls).toBe(4);
    expect(delays).toEqual([5, 10, 15]);
    expect(await readFile(target, "utf8")).toBe("schema_version: 1\n");
    expect((await readdir(dir)).filter((e) => e.endsWith(".tmp"))).toEqual([]);
  });

  test("stops after bounded attempts when transient error persists, cleans up temp file, and does not retry on POSIX or non-transient errors", async () => {
    const dir = await makeTempHome();
    const target = join(dir, "persisted-fail.yaml");

    let winAttempts = 0;
    await expect(
      atomicWriteFile(target, "data\n", {
        platform: "win32",
        maxAttempts: 3,
        baseDelayMs: 1,
        sleepFn: async () => {},
        renameFn: async () => {
          winAttempts += 1;
          const err = new Error("busy") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        },
      }),
    ).rejects.toThrow("busy");
    expect(winAttempts).toBe(3);
    expect((await readdir(dir)).filter((e) => e.endsWith(".tmp"))).toEqual([]);

    // Non-transient error fails immediately on Windows
    let nonTransientAttempts = 0;
    await expect(
      atomicWriteFile(target, "data\n", {
        platform: "win32",
        maxAttempts: 5,
        sleepFn: async () => {},
        renameFn: async () => {
          nonTransientAttempts += 1;
          const err = new Error("missing") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
      }),
    ).rejects.toThrow("missing");
    expect(nonTransientAttempts).toBe(1);

    // POSIX does not retry EPERM
    let posixAttempts = 0;
    await expect(
      atomicWriteFile(target, "data\n", {
        platform: "linux",
        maxAttempts: 5,
        sleepFn: async () => {},
        renameFn: async () => {
          posixAttempts += 1;
          const err = new Error("eperm") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
      }),
    ).rejects.toThrow("eperm");
    expect(posixAttempts).toBe(1);
    expect((await readdir(dir)).filter((e) => e.endsWith(".tmp"))).toEqual([]);
  });
});

describe("createProfile", () => {
  test("scaffolds profile.yaml and AGENTS.md atomically and loads cleanly via loadProfile", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await initCosplayConfig(paths);

    const created = await createProfile({
      name: "game-dev",
      description: "Game development: prototypes & shaders",
      defaultHarness: "fake",
      paths,
    });

    expect(created.name).toBe("game-dev");
    expect(created.profileDir).toBe(join(paths.profilesDir, "game-dev"));
    expect(created.profileFile).toBe(join(paths.profilesDir, "game-dev", "profile.yaml"));
    expect(created.instructionsFile).toBe(join(paths.profilesDir, "game-dev", "AGENTS.md"));

    const loaded = await loadProfile("game-dev", paths);
    expect(loaded.name).toBe("game-dev");
    expect(loaded.description).toBe("Game development: prototypes & shaders");
    expect(loaded.defaultHarness).toBe("fake");
    expect(loaded.instructionsPath).toBe(created.instructionsFile);
    expect(loaded.instructionsContent).toContain("game-dev");
    expect(loaded.skills).toEqual([]);

    // No leftover temporary files
    const entries = await readdir(created.profileDir);
    expect(entries.filter((e) => e.endsWith(".tmp"))).toEqual([]);
  });

  test("refuses existing profile names without modifying existing files", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await initCosplayConfig(paths);

    const created = await createProfile({ name: "coding", paths });
    const customYaml = Buffer.from("schema_version: 1\nname: coding\ndescription: keep-me\n", "utf8");
    const customAgents = Buffer.from("# Custom Coding\nDo not touch\n", "utf8");
    await writeFile(created.profileFile, customYaml);
    await writeFile(created.instructionsFile, customAgents);

    await expect(createProfile({ name: "coding", paths })).rejects.toThrow(/already exists/i);

    expect(await readFile(created.profileFile)).toEqual(customYaml);
    expect(await readFile(created.instructionsFile)).toEqual(customAgents);
  });

  test("refuses invalid and path traversal profile names without creating directories", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await initCosplayConfig(paths);

    const invalidNames = [
      "",
      ".",
      "..",
      "../escape",
      "../../etc",
      "a/b",
      "a\\b",
      "foo..bar",
      ".hidden",
      "-leading-dash",
      "has space",
      "bad\0null",
    ];

    for (const bad of invalidNames) {
      await expect(createProfile({ name: bad, paths })).rejects.toThrow(/invalid profile name/i);
    }

    expect(await readdir(paths.profilesDir)).toEqual([]);
  });
});

describe("listProfiles", () => {
  test("returns empty array when profiles directory does not exist or has no profiles", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);

    expect(await listProfiles(paths)).toEqual([]);

    await initCosplayConfig(paths);
    expect(await listProfiles(paths)).toEqual([]);
  });

  test("returns deterministically sorted profile summaries with default_profile marked", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await initCosplayConfig(paths);

    await writeFile(
      paths.cosplayFile,
      "schema_version: 1\ndefault_profile: coding\ndefault_harness: fake\nskills: []\n",
    );

    await createProfile({
      name: "marketing",
      description: "Campaign copy and SEO",
      paths,
    });
    await createProfile({
      name: "coding",
      description: "General software engineering",
      defaultHarness: "claude",
      paths,
    });
    await createProfile({
      name: "alpha",
      paths,
    });

    // Stray file and hidden directory should not break listing
    await writeFile(join(paths.profilesDir, ".DS_Store"), "junk");
    await mkdir(join(paths.profilesDir, ".hidden-dir"));

    const listed = await listProfiles(paths);
    expect(listed.map((p) => p.name)).toEqual(["alpha", "coding", "marketing"]);

    expect(listed[0]).toEqual({
      name: "alpha",
      instructions_path: join(paths.profilesDir, "alpha", "AGENTS.md"),
      skills: [],
      profile_file: join(paths.profilesDir, "alpha", "profile.yaml"),
      is_default: false,
    });

    expect(listed[1]).toEqual({
      name: "coding",
      description: "General software engineering",
      default_harness: "claude",
      instructions_path: join(paths.profilesDir, "coding", "AGENTS.md"),
      skills: [],
      profile_file: join(paths.profilesDir, "coding", "profile.yaml"),
      is_default: true,
    });

    expect(listed[2]).toEqual({
      name: "marketing",
      description: "Campaign copy and SEO",
      instructions_path: join(paths.profilesDir, "marketing", "AGENTS.md"),
      skills: [],
      profile_file: join(paths.profilesDir, "marketing", "profile.yaml"),
      is_default: false,
    });
  });

  test("reports a broken profile inline without hiding the others, and fails on invalid cosplay.yaml", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await initCosplayConfig(paths);
    const created = await createProfile({ name: "broken", paths });
    await createProfile({ name: "healthy", paths });
    await writeFile(created.profileFile, "schema_version: [unterminated\n");

    const listed = await listProfiles(paths);
    expect(listed.map((p) => p.name)).toEqual(["broken", "healthy"]);
    expect(listed[0]?.error).toContain(created.profileFile);
    expect(listed[1]?.error).toBeUndefined();
    expect(formatProfileList(listed)).toContain("broken [invalid: ");

    await writeFile(created.profileFile, "schema_version: 1\nname: broken\n");
    await writeFile(paths.cosplayFile, "schema_version: 99\n");

    await expect(listProfiles(paths)).rejects.toThrow(paths.cosplayFile);
  });
});

describe("parseEditorCommand", () => {
  test("splits command and arguments with quotes without shell expansion", () => {
    expect(parseEditorCommand("code --wait")).toEqual({
      command: "code",
      args: ["--wait"],
    });
    expect(parseEditorCommand('"/Applications/My Editor/bin/ed" --wait -n')).toEqual({
      command: "/Applications/My Editor/bin/ed",
      args: ["--wait", "-n"],
    });
    expect(parseEditorCommand("'/tmp/my editor' '$HOME'")).toEqual({
      command: "/tmp/my editor",
      args: ["$HOME"],
    });
  });

  test("rejects empty strings and unterminated quotes", () => {
    expect(() => parseEditorCommand("")).toThrow(/editor/i);
    expect(() => parseEditorCommand("   ")).toThrow(/editor/i);
    expect(() => parseEditorCommand('code "--wait')).toThrow(/unterminated/i);
    expect(() => parseEditorCommand("code '--wait")).toThrow(/unterminated/i);
  });

  test("preserves literal Windows path backslashes (unquoted, quoted with spaces, and UNC paths) while keeping POSIX escaping on Unix", () => {
    expect(
      parseEditorCommand('"C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd" --wait', "win32"),
    ).toEqual({
      command: "C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd",
      args: ["--wait"],
    });

    expect(parseEditorCommand("C:\\Tools\\Editor\\ed.exe --flag", "win32")).toEqual({
      command: "C:\\Tools\\Editor\\ed.exe",
      args: ["--flag"],
    });

    expect(
      parseEditorCommand('"\\\\server\\share\\tools\\editor.exe" --wait', "win32"),
    ).toEqual({
      command: "\\\\server\\share\\tools\\editor.exe",
      args: ["--wait"],
    });

    expect(
      parseEditorCommand("\\\\server\\share\\code.cmd --marker '$HOME;echo NO'", "win32"),
    ).toEqual({
      command: "\\\\server\\share\\code.cmd",
      args: ["--marker", "$HOME;echo NO"],
    });

    // Inside double quotes on Windows, escaped \" still unescapes to literal quote
    expect(parseEditorCommand('"C:\\Tools\\ed.exe" --title "hello \\"world\\""', "win32")).toEqual({
      command: "C:\\Tools\\ed.exe",
      args: ["--title", 'hello "world"'],
    });

    // On POSIX, backslash still escapes spaces outside quotes and \\ inside double quotes
    expect(parseEditorCommand("/opt/my\\ editor/bin/ed --wait", "linux")).toEqual({
      command: "/opt/my editor/bin/ed",
      args: ["--wait"],
    });

    // OS-appropriate hint text when empty
    expect(() => parseEditorCommand("", "win32")).toThrow(/notepad/i);
    expect(() => parseEditorCommand("", "win32")).toThrow(/code --wait/i);
    expect(() => parseEditorCommand("", "linux")).toThrow(/EDITOR=vi/);
  });

  test("requiresInteractiveTty strips .exe/.cmd/.bat suffixes when detecting TTY-only editors", () => {
    for (const cmd of [
      "vim.exe",
      "C:\\Tools\\nvim.exe",
      "C:\\Tools\\nano.cmd",
      "C:\\Tools\\vi.BAT",
      "hx.exe",
    ]) {
      expect(requiresInteractiveTty(cmd, [], "win32")).toBe(true);
    }

    expect(requiresInteractiveTty("C:\\Tools\\emacs.exe", ["-nw"], "win32")).toBe(true);
    expect(requiresInteractiveTty("C:\\Tools\\emacs.exe", [], "win32")).toBe(false);
    expect(requiresInteractiveTty("C:\\Tools\\code.cmd", ["--wait"], "win32")).toBe(false);
    expect(requiresInteractiveTty("notepad.exe", [], "win32")).toBe(false);
  });
});

describe("editProfile", () => {
  test("rejects invalid/traversal names, missing profiles, missing EDITOR, and terminal editors in non-TTY mode", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await initCosplayConfig(paths);
    await createProfile({ name: "coding", paths });

    await expect(
      editProfile({ name: "../escape", paths, env: { EDITOR: "true" } }),
    ).rejects.toThrow(/invalid profile name/i);

    await expect(
      editProfile({ name: "missing", paths, env: { EDITOR: "true" } }),
    ).rejects.toThrow(/does not exist/i);

    await expect(
      editProfile({ name: "coding", paths, env: {} }),
    ).rejects.toThrow(/EDITOR/);

    await expect(
      editProfile({ name: "coding", paths, env: { EDITOR: "", VISUAL: "vi" } }),
    ).rejects.toThrow(/EDITOR/);

    await expect(
      editProfile({ name: "coding", paths, env: { EDITOR: "vim" }, isTTY: false }),
    ).rejects.toThrow(/non-interactive|TTY/i);

    await expect(
      editProfile({
        name: "coding",
        paths,
        env: { PATH: process.env.PATH, EDITOR: "definitely-not-a-real-editor-binary-xyz" },
        isTTY: true,
      }),
    ).rejects.toThrow(/definitely-not-a-real-editor-binary-xyz/);
  });

  test("launches $EDITOR with the profile.yaml path, preserves edits, and propagates nonzero exit codes", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await initCosplayConfig(paths);
    const created = await createProfile({ name: "coding", paths });

    const editorScript = join(homeDir, "fake-editor.ts");
    await writeFile(
      editorScript,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "const target = process.argv[2];",
        'if (!target) process.exit(2);',
        'if (process.env.FAKE_EDITOR_EXIT) process.exit(Number(process.env.FAKE_EDITOR_EXIT));',
        'const content = readFileSync(target, "utf8");',
        'writeFileSync(target, `${content}description: Updated via editor\\n`, "utf8");',
      ].join("\n"),
    );

    const editorCmd = `"${process.execPath}" "${editorScript}"`;
    const ok = await editProfile({
      name: "coding",
      paths,
      env: { PATH: process.env.PATH, EDITOR: editorCmd },
      isTTY: false,
    });

    expect(ok.exitCode).toBe(0);
    expect(ok.targetFile).toBe(created.profileFile);
    const loaded = await loadProfile("coding", paths);
    expect(loaded.description).toBe("Updated via editor");

    const failed = await editProfile({
      name: "coding",
      paths,
      env: { PATH: process.env.PATH, EDITOR: editorCmd, FAKE_EDITOR_EXIT: "3" },
      isTTY: false,
    });
    expect(failed.exitCode).toBe(3);
  });

  test("launches cross-platform editor shim (.cmd on Windows, POSIX executable on Unix) via PATH and rejects .exe TTY editors in non-TTY mode", async () => {
    const homeDir = await makeTempHome();
    const paths = resolveCosplayPaths({}, homeDir);
    await initCosplayConfig(paths);
    await createProfile({ name: "coding", paths });

    // No silent notepad fallback when EDITOR and VISUAL are unset
    await expect(
      editProfile({ name: "coding", paths, env: {}, isTTY: true }),
    ).rejects.toThrow(process.platform === "win32" ? /notepad/i : /EDITOR=vi/);

    // Rejects vim.exe in non-TTY mode
    await expect(
      editProfile({ name: "coding", paths, env: { EDITOR: "vim.exe" }, isTTY: false }),
    ).rejects.toThrow(/non-interactive|TTY/i);

    // Cross-platform shim resolved via PATH (tests PATHEXT + safe .cmd spawn on Windows)
    const binDir = join(homeDir, "editor bin");
    const shim = await createExecutableShim({
      dir: binDir,
      name: "my-editor",
      scriptContent: [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        "const target = args[args.length - 1];",
        "if (!target) process.exit(2);",
        'const content = readFileSync(target, "utf8");',
        'writeFileSync(target, `${content}description: Edited via shim\\n`, "utf8");',
      ].join("\n"),
    });

    const res = await editProfile({
      name: "coding",
      paths,
      env: buildIsolatedEnv({ EDITOR: `${shim.name} --wait` }, { prependPath: [binDir] }),
      isTTY: false,
    });
    expect(res.exitCode).toBe(0);
    const loaded = await loadProfile("coding", paths);
    expect(loaded.description).toBe("Edited via shim");
  });
});
