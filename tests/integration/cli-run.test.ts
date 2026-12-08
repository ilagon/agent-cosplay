import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  buildIsolatedEnv,
  CLI_ENTRY,
  cleanupTempDirs,
  createDirectoryLink,
  makeTempDirWithCleanup,
  REPO_ROOT,
  runCliSubprocess,
  runSubprocess,
} from "../helpers/process.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-int-"): Promise<string> {
  return makeTempDirWithCleanup(tempDirs, prefix);
}

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function runCmd(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string } = {},
) {
  const [executable, ...args] = cmd;
  if (!executable) {
    throw new Error("Command cannot be empty");
  }
  return runSubprocess(executable, args, options);
}

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string } = {},
) {
  return runCliSubprocess(args, options);
}

interface TestFixture {
  homeDir: string;
  xdgDataHome: string;
  projectDir: string;
  projectRealPath: string;
  baseEnv: Record<string, string>;
}

async function createFixture(options?: {
  profileName?: string;
  profileInstructions?: string;
  initGit?: boolean;
}): Promise<TestFixture> {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const projectDir = join(root, "my project café");
  const profileName = options?.profileName ?? "coding";
  const profileDir = join(homeDir, ".cosplay", "profiles", profileName);

  await mkdir(profileDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  await writeFile(
    join(homeDir, ".cosplay", "cosplay.yaml"),
    ["schema_version: 1", `default_profile: ${profileName}`, "default_harness: fake"].join("\n"),
  );

  await writeFile(
    join(profileDir, "profile.yaml"),
    [
      "schema_version: 1",
      `name: ${profileName}`,
      "description: Test coding profile",
      "instructions: AGENTS.md",
    ].join("\n"),
  );
  await writeFile(
    join(profileDir, "AGENTS.md"),
    options?.profileInstructions ?? "# Coding Profile\nFollow TDD.\n",
  );

  await writeFile(join(projectDir, "README.md"), "# Fixture Project\n");

  if (options?.initGit !== false) {
    const gitEnv = buildIsolatedEnv({
      HOME: homeDir,
      USERPROFILE: homeDir,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    });
    const init = await runCmd(["git", "init", "-q"], { cwd: projectDir, env: gitEnv });
    expect(init.exitCode).toBe(0);
    const add = await runCmd(["git", "add", "README.md"], { cwd: projectDir, env: gitEnv });
    expect(add.exitCode).toBe(0);
    const commit = await runCmd(["git", "commit", "-q", "-m", "init"], {
      cwd: projectDir,
      env: gitEnv,
    });
    expect(commit.exitCode).toBe(0);
  }

  const projectRealPath = await realpath(projectDir);

  return {
    homeDir,
    xdgDataHome,
    projectDir,
    projectRealPath,
    baseEnv: buildIsolatedEnv({
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_DATA_HOME: xdgDataHome,
    }),
  };
}

describe("cosplay CLI basics", () => {
  test("--help prints usage including run command and exits 0", async () => {
    const result = await runCli(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("cosplay");
    expect(result.stdout).toContain("run");
  });

  test("--version prints package version and exits 0", async () => {
    const result = await runCli(["--version"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("0.1.0");
  });
});

describe("cosplay run with fake harness", () => {
  test("launches fake harness in real project cwd with compiled instructions, redacted env, no shell expansion, and clean git status", async () => {
    const fixture = await createFixture({
      profileInstructions: "# Coding\nPROFILE_MARKER_222\n",
    });
    const recordPath = join(fixture.homeDir, "fake-record.json");
    const secretValue = "sk-ant-super-secret-value-9999";

    const result = await runCli(
      [
        "run",
        fixture.projectDir,
        "-p",
        "coding",
        "-H",
        "fake",
        "--",
        "--flag",
        "literal; echo SHOULD_NOT_RUN",
        "$HOME",
      ],
      {
        env: {
          ...fixture.baseEnv,
          COSPLAY_FAKE_HARNESS_RECORD: recordPath,
          COSPLAY_FAKE_HARNESS_ECHO_STDIN: "1",
          ANTHROPIC_API_KEY: secretValue,
          SAFE_MARKER: "visible-value",
        },
        stdin: "hello from stdin\n",
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello from stdin\n");
    expect(result.stdout).not.toContain("SHOULD_NOT_RUN");

    const recordRaw = await readFile(recordPath, "utf8");
    expect(recordRaw).not.toContain(secretValue);

    const record = JSON.parse(recordRaw) as {
      args: string[];
      cwd: string;
      env: Record<string, string>;
      runtimeDir: string;
      instructionsFile: string;
    };

    expect(record.cwd).toBe(fixture.projectRealPath);
    expect(record.args).toEqual(["--flag", "literal; echo SHOULD_NOT_RUN", "$HOME"]);
    expect(record.env.ANTHROPIC_API_KEY).toBe("[REDACTED]");
    expect(record.env.SAFE_MARKER).toBe("visible-value");

    const compiledInstructions = await readFile(record.instructionsFile, "utf8");
    expect(compiledInstructions).toContain('<!-- cosplay:provenance source="profile" profile="coding"');
    expect(compiledInstructions).toContain("# Coding\nPROFILE_MARKER_222\n");

    const gitStatus = await runCmd(["git", "status", "--porcelain"], {
      cwd: fixture.projectDir,
      env: fixture.baseEnv,
    });
    expect(gitStatus.exitCode).toBe(0);
    expect(gitStatus.stdout).toBe("");
  });

  test("expands leading ~ and resolves symlinked project path to real cwd", async () => {
    const fixture = await createFixture({ initGit: false });
    const linkPath = join(fixture.homeDir, "proj-link");
    await createDirectoryLink(fixture.projectDir, linkPath);
    const recordPath = join(fixture.homeDir, "symlink-record.json");

    const result = await runCli(["run", "~/proj-link", "-p", "coding", "-H", "fake"], {
      env: {
        ...fixture.baseEnv,
        COSPLAY_FAKE_HARNESS_RECORD: recordPath,
      },
    });

    expect(result.exitCode).toBe(0);
    const record = JSON.parse(await readFile(recordPath, "utf8")) as { cwd: string };
    expect(record.cwd).toBe(fixture.projectRealPath);
  });

  test("resolves '.' relative to caller cwd", async () => {
    const fixture = await createFixture({ initGit: false });
    const recordPath = join(fixture.homeDir, "dot-record.json");

    const result = await runCli(["run", ".", "-p", "coding", "-H", "fake"], {
      cwd: fixture.projectDir,
      env: {
        ...fixture.baseEnv,
        COSPLAY_FAKE_HARNESS_RECORD: recordPath,
      },
    });

    expect(result.exitCode).toBe(0);
    const record = JSON.parse(await readFile(recordPath, "utf8")) as { cwd: string };
    expect(record.cwd).toBe(fixture.projectRealPath);
  });

  test("fails cleanly with actionable stderr on missing path, empty path, stray positional arg, or traversal profile without creating a session", async () => {
    const fixture = await createFixture({ initGit: false });

    const missingPathResult = await runCli(
      ["run", join(fixture.homeDir, "does-not-exist"), "-p", "coding", "-H", "fake"],
      { env: fixture.baseEnv },
    );
    expect(missingPathResult.exitCode).toBe(1);
    expect(missingPathResult.stderr).toContain("does-not-exist");

    const emptyPathResult = await runCli(["run", "", "-p", "coding", "-H", "fake"], {
      env: fixture.baseEnv,
    });
    expect(emptyPathResult.exitCode).toBe(1);
    expect(emptyPathResult.stderr).toMatch(/empty/i);

    const strayArgResult = await runCli(
      ["run", fixture.projectDir, "unexpected-extra", "-p", "coding", "-H", "fake"],
      { env: fixture.baseEnv },
    );
    expect(strayArgResult.exitCode).toBe(1);

    const traversalResult = await runCli(
      ["run", fixture.projectDir, "-p", "../escape", "-H", "fake"],
      { env: fixture.baseEnv },
    );
    expect(traversalResult.exitCode).toBe(1);
    expect(traversalResult.stderr).toMatch(/profile/i);

    const sessionsDir = join(fixture.xdgDataHome, "cosplay", "sessions");
    const entries = await readdir(sessionsDir).catch(() => []);
    expect(entries).toEqual([]);
  });
});

async function readSingleSessionManifest(xdgDataHome: string) {
  const sessionsDir = join(xdgDataHome, "cosplay", "sessions");
  const sessionIds = await readdir(sessionsDir);
  expect(sessionIds).toHaveLength(1);
  const sessionId = sessionIds[0]!;
  const manifestPath = join(sessionsDir, sessionId, "manifest.json");
  const raw = await readFile(manifestPath, "utf8");
  return {
    sessionId,
    sessionsDir,
    manifestPath,
    raw,
    manifest: JSON.parse(raw) as Record<string, unknown>,
  };
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(filePath, "utf8");
      if (content.length > 0) {
        return;
      }
    } catch {
      // File not yet created.
    }
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

describe("session manifest, exit codes, and signal forwarding", () => {
  test("writes session manifest with required fields and excludes secrets and raw env", async () => {
    const fixture = await createFixture({ initGit: false });
    const secretVal = "sk-ant-manifest-must-not-leak-8888";
    const plainVal = "plain-env-value-must-not-appear-in-manifest";

    const result = await runCli(["run", fixture.projectDir, "-p", "coding", "-H", "fake"], {
      env: {
        ...fixture.baseEnv,
        ANTHROPIC_API_KEY: secretVal,
        PLAIN_ENV_MARKER: plainVal,
      },
    });

    expect(result.exitCode).toBe(0);

    const { sessionId, sessionsDir, raw, manifest } = await readSingleSessionManifest(
      fixture.xdgDataHome,
    );

    expect(manifest.schema_version).toBe(1);
    expect(manifest.session_id).toBe(sessionId);
    expect(typeof manifest.started_at).toBe("string");
    expect(typeof manifest.ended_at).toBe("string");
    expect(Date.parse(String(manifest.started_at))).not.toBeNaN();
    expect(Date.parse(String(manifest.ended_at))).not.toBeNaN();
    expect(Date.parse(String(manifest.ended_at))).toBeGreaterThanOrEqual(
      Date.parse(String(manifest.started_at)),
    );
    expect(manifest.status).toBe("completed");
    expect(manifest.exit_code).toBe(0);
    expect(manifest.profile).toBe("coding");
    expect(typeof manifest.profile_snapshot_hash).toBe("string");
    expect(String(manifest.profile_snapshot_hash)).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(manifest.skills).toEqual([]);
    expect(typeof manifest.environment_path).toBe("string");
    expect(String(manifest.environment_cache_key)).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(manifest.project_real_path).toBe(fixture.projectRealPath);
    expect(manifest.harness_id).toBe("fake");
    expect(manifest.runtime_path).toBe(join(sessionsDir, sessionId, "runtime"));

    expect(manifest).not.toHaveProperty("env");
    expect(raw).not.toContain(secretVal);
    expect(raw).not.toContain("ANTHROPIC_API_KEY");
    expect(raw).not.toContain(plainVal);
    expect(raw).not.toContain("PLAIN_ENV_MARKER");
  });

  test("preserves nonzero child exit status and stderr and marks manifest failed", async () => {
    const fixture = await createFixture({ initGit: false });

    const result = await runCli(["run", fixture.projectDir, "-p", "coding", "-H", "fake"], {
      env: {
        ...fixture.baseEnv,
        COSPLAY_FAKE_HARNESS_EXIT_CODE: "42",
        COSPLAY_FAKE_HARNESS_STDERR: "child error output\n",
      },
    });

    expect(result.exitCode).toBe(42);
    expect(result.stderr).toBe("child error output\n");

    const { manifest } = await readSingleSessionManifest(fixture.xdgDataHome);
    expect(manifest.status).toBe("failed");
    expect(manifest.exit_code).toBe(42);
  });

  async function runSignalScenario(
    signal: "SIGINT" | "SIGTERM" | "SIGHUP",
    options: { initGit?: boolean; childExitCode?: string } = {},
  ) {
    const fixture = await createFixture({ initGit: options.initGit ?? false });
    const readyFile = join(fixture.homeDir, `ready-${signal}`);
    const recordPath = join(fixture.homeDir, `record-${signal}.json`);

    const proc = Bun.spawn(
      [process.execPath, CLI_ENTRY, "run", fixture.projectDir, "-p", "coding", "-H", "fake"],
      {
        env: {
          ...fixture.baseEnv,
          COSPLAY_FAKE_HARNESS_WAIT_FOR_SIGNAL: "1",
          COSPLAY_FAKE_HARNESS_READY_FILE: readyFile,
          COSPLAY_FAKE_HARNESS_RECORD: recordPath,
          ...(options.childExitCode !== undefined
            ? { COSPLAY_FAKE_HARNESS_EXIT_CODE: options.childExitCode }
            : {}),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    await waitForFile(readyFile);
    proc.kill(signal);
    const exitCode = await proc.exited;
    const record = JSON.parse(await readFile(recordPath, "utf8")) as {
      receivedSignal?: string;
    };
    const { manifest } = await readSingleSessionManifest(fixture.xdgDataHome);

    return { fixture, exitCode, record, manifest };
  }

  if (process.platform !== "win32") {
    test("forwards SIGINT, SIGTERM, and SIGHUP to child, marks manifest interrupted, and leaves git clean", async () => {
      const cases: Array<{ signal: "SIGINT" | "SIGTERM" | "SIGHUP"; expectedCode: number; initGit: boolean }> = [
        { signal: "SIGINT", expectedCode: 130, initGit: true },
        { signal: "SIGTERM", expectedCode: 143, initGit: false },
        { signal: "SIGHUP", expectedCode: 129, initGit: false },
      ];

      for (const { signal, expectedCode, initGit } of cases) {
        const { fixture, exitCode, record, manifest } = await runSignalScenario(signal, { initGit });
        expect(exitCode).toBe(expectedCode);
        expect(record.receivedSignal).toBe(signal);
        expect(manifest.status).toBe("interrupted");
        expect(manifest.signal).toBe(signal);
        expect(manifest.exit_code).toBe(expectedCode);
        expect(typeof manifest.ended_at).toBe("string");

        if (initGit) {
          const gitStatus = await runCmd(["git", "status", "--porcelain"], {
            cwd: fixture.projectDir,
            env: fixture.baseEnv,
          });
          expect(gitStatus.exitCode).toBe(0);
          expect(gitStatus.stdout).toBe("");
        }
      }
    });

    test("marks manifest completed when child catches SIGINT and exits cleanly with 0", async () => {
      const { exitCode, record, manifest } = await runSignalScenario("SIGINT", {
        childExitCode: "0",
      });

      expect(exitCode).toBe(0);
      expect(record.receivedSignal).toBe("SIGINT");
      expect(manifest.status).toBe("completed");
      expect(manifest.exit_code).toBe(0);
      expect(manifest.signal).toBeUndefined();
    });
  } else {
    async function runWindowsInterruptionScenario(options: {
      signal: "SIGINT" | "SIGBREAK" | "SIGTERM";
      initGit?: boolean;
      childExitCode?: string;
      releaseAfterSignal?: boolean;
    }) {
      const fixture = await createFixture({ initGit: options.initGit ?? false });
      const readyFile = join(fixture.homeDir, `win-ready-${options.signal}`);
      const continueFile = join(fixture.homeDir, `win-continue-${options.signal}`);
      const recordPath = join(fixture.homeDir, `win-record-${options.signal}.json`);
      const driverPath = join(fixture.homeDir, `driver-${options.signal}.ts`);
      const launchModuleUrl = JSON.stringify(resolve(REPO_ROOT, "src/runtime/launch.ts"));

      await writeFile(
        driverPath,
        [
          `import { readFile, writeFile } from "node:fs/promises";`,
          `import { runSession } from ${launchModuleUrl};`,
          `const readyFile = ${JSON.stringify(readyFile)};`,
          `const continueFile = ${JSON.stringify(continueFile)};`,
          `const signalName = ${JSON.stringify(options.signal)} as NodeJS.Signals;`,
          `const releaseAfterSignal = ${JSON.stringify(Boolean(options.releaseAfterSignal))};`,
          `const sessionPromise = runSession({`,
          `  projectPath: ${JSON.stringify(fixture.projectDir)},`,
          `  profile: "coding",`,
          `  harness: "fake",`,
          `  env: process.env,`,
          `});`,
          `const deadline = Date.now() + 5000;`,
          `while (Date.now() < deadline) {`,
          `  try {`,
          `    const content = await readFile(readyFile, "utf8");`,
          `    if (content.length > 0) break;`,
          `  } catch {}`,
          `  await new Promise((r) => setTimeout(r, 20));`,
          `}`,
          `process.emit(signalName);`,
          `if (releaseAfterSignal) {`,
          `  await new Promise((r) => setTimeout(r, 100));`,
          `  await writeFile(continueFile, "done", "utf8");`,
          `}`,
          `const result = await sessionPromise;`,
          `process.stdout.write(JSON.stringify({ exitCode: result.exitCode, status: result.manifest.status, signal: result.manifest.signal }));`,
        ].join("\n"),
        "utf8",
      );

      const res = await runCmd([process.execPath, driverPath], {
        env: {
          ...fixture.baseEnv,
          COSPLAY_FAKE_HARNESS_WAIT_FOR_SIGNAL: "1",
          COSPLAY_FAKE_HARNESS_READY_FILE: readyFile,
          COSPLAY_FAKE_HARNESS_RECORD: recordPath,
          ...(options.releaseAfterSignal
            ? { COSPLAY_FAKE_HARNESS_CONTINUE_FILE: continueFile }
            : {}),
          ...(options.childExitCode !== undefined
            ? { COSPLAY_FAKE_HARNESS_EXIT_CODE: options.childExitCode }
            : {}),
        },
      });
      expect(res.exitCode).toBe(0);

      const summary = JSON.parse(res.stdout) as {
        exitCode: number;
        status: string;
        signal?: string;
      };
      const { manifest } = await readSingleSessionManifest(fixture.xdgDataHome);
      return { fixture, summary, manifest };
    }

    test("on Windows, SIGINT lets child finish without force-killing, preserves native exit code, records interrupted on non-zero exit, and leaves git clean", async () => {
      const { fixture, summary, manifest } = await runWindowsInterruptionScenario({
        signal: "SIGINT",
        initGit: true,
        childExitCode: "42",
        releaseAfterSignal: true,
      });

      expect(summary).toEqual({ exitCode: 42, status: "interrupted", signal: "SIGINT" });
      expect(manifest.status).toBe("interrupted");
      expect(manifest.signal).toBe("SIGINT");
      expect(manifest.exit_code).toBe(42);
      expect(typeof manifest.ended_at).toBe("string");

      const gitStatus = await runCmd(["git", "status", "--porcelain"], {
        cwd: fixture.projectDir,
        env: fixture.baseEnv,
      });
      expect(gitStatus.exitCode).toBe(0);
      expect(gitStatus.stdout).toBe("");
    });

    test("on Windows, SIGINT marks manifest completed when child finishes cleanly with exit 0", async () => {
      const { summary, manifest } = await runWindowsInterruptionScenario({
        signal: "SIGINT",
        childExitCode: "0",
        releaseAfterSignal: true,
      });

      expect(summary).toEqual({ exitCode: 0, status: "completed" });
      expect(manifest.status).toBe("completed");
      expect(manifest.exit_code).toBe(0);
      expect(manifest.signal).toBeUndefined();
    });

    test("on Windows, SIGBREAK and SIGTERM terminate the child cleanly and record interrupted status", async () => {
      for (const signal of ["SIGBREAK", "SIGTERM"] as const) {
        const { summary, manifest } = await runWindowsInterruptionScenario({ signal });
        expect(summary).toEqual({ exitCode: 1, status: "interrupted", signal });
        expect(manifest.status).toBe("interrupted");
        expect(manifest.signal).toBe(signal);
        expect(manifest.exit_code).toBe(1);
      }
    });
  }
});
