import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmod, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDirectExecution } from "../../src/cli/index.ts";
import { AntigravityAdapter } from "../../src/harnesses/agy.ts";
import { ClaudeCodeAdapter } from "../../src/harnesses/claude.ts";
import {
  formatWindowsCmdCommandLine,
  isWindowsBatchFile,
  resolveExecutable,
  resolveProcessOutcome,
  runCapturedProcess,
  runInteractiveProcess,
} from "../../src/runtime/process.ts";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createExecutableShim,
  getWindowsShortPath,
  makeTempDirWithCleanup,
} from "../helpers/process.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

describe("resolveExecutable", () => {
  test("resolves commands on Windows PATH honoring PATHEXT defaults and custom order while skipping extensionless files and directories", async () => {
    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-proc-");
    const binDir = join(dir, "bin");
    await mkdir(binDir, { recursive: true });

    // Place a POSIX extensionless script AND a directory with .exe name alongside a .cmd shim
    await writeFile(join(binDir, "tool"), "#!/bin/sh\necho posix\n", "utf8");
    await mkdir(join(binDir, "tool.exe"), { recursive: true });
    const cmdFile = join(binDir, "tool.cmd");
    await writeFile(cmdFile, "@echo off\r\necho cmd\r\n", "utf8");

    // Default PATHEXT (.COM;.EXE;.BAT;.CMD) skips directory tool.exe and extensionless tool, finds tool.cmd
    const resolvedDefault = await resolveExecutable("tool", {
      env: { Path: binDir },
      platform: "win32",
    });
    expect(resolvedDefault?.toLowerCase()).toBe(cmdFile.toLowerCase());

    // When both .exe and .cmd regular files exist, PATHEXT order determines winner
    const exeFile = join(binDir, "dual.exe");
    const dualCmd = join(binDir, "dual.cmd");
    await writeFile(exeFile, "fake-exe", "utf8");
    await writeFile(dualCmd, "@echo off\r\n", "utf8");

    const exeFirst = await resolveExecutable("dual", {
      env: { Path: binDir },
      platform: "win32",
    });
    expect(exeFirst?.toLowerCase()).toBe(exeFile.toLowerCase());

    const cmdFirst = await resolveExecutable("dual", {
      env: { Path: binDir, PathExt: ".CMD;.EXE" },
      platform: "win32",
    });
    expect(cmdFirst?.toLowerCase()).toBe(dualCmd.toLowerCase());
  });

  test("resolves Windows override paths with either forward slashes or backslashes and ignores POSIX X_OK", async () => {
    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-proc-");
    const subDir = join(dir, "nested");
    await mkdir(subDir, { recursive: true });

    const cmdPath = join(subDir, "custom-harness.cmd");
    await writeFile(cmdPath, "@echo off\r\n", "utf8");

    const slashPath = cmdPath.replaceAll("\\", "/");
    const backslashPath = cmdPath.replaceAll("/", "\\");

    expect(
      (await resolveExecutable(slashPath, { env: {}, platform: "win32" }))?.toLowerCase(),
    ).toBe(cmdPath.toLowerCase());

    expect(
      (await resolveExecutable(backslashPath, { env: {}, platform: "win32" }))?.toLowerCase(),
    ).toBe(cmdPath.toLowerCase());

    // Override without extension still resolves via PATHEXT
    const withoutExt = join(subDir, "custom-harness");
    expect(
      (await resolveExecutable(withoutExt, { env: {}, platform: "win32" }))?.toLowerCase(),
    ).toBe(cmdPath.toLowerCase());

    // Explicit .exe/.cmd path still resolves even when PATHEXT excludes that extension
    expect(
      (
        await resolveExecutable(cmdPath, {
          env: { PATHEXT: ".EXE" },
          platform: "win32",
        })
      )?.toLowerCase(),
    ).toBe(cmdPath.toLowerCase());

    // Missing file or directory returns null
    expect(await resolveExecutable(subDir, { env: {}, platform: "win32" })).toBeNull();
    expect(
      await resolveExecutable(join(subDir, "missing.cmd"), { env: {}, platform: "win32" }),
    ).toBeNull();
  });

  test("resolves cross-platform shim created by createExecutableShim on the host platform", async () => {
    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-proc-");
    const shim = await createExecutableShim({
      dir,
      name: "demo-tool",
      scriptContent: 'console.log("ok");\n',
    });

    const resolved = await resolveExecutable("demo-tool", {
      env: { PATH: dir },
    });
    expect(resolved?.toLowerCase()).toBe(shim.executablePath.toLowerCase());
  });

  if (process.platform !== "win32") {
    test("enforces POSIX executable bit (X_OK) on non-Windows platforms", async () => {
      const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-proc-");
      const nonExec = join(dir, "not-exec");
      const execFile = join(dir, "is-exec");
      await writeFile(nonExec, "#!/bin/sh\necho no\n", "utf8");
      await chmod(nonExec, 0o644);
      await writeFile(execFile, "#!/bin/sh\necho yes\n", "utf8");
      await chmod(execFile, 0o755);

      expect(await resolveExecutable("not-exec", { env: { PATH: dir } })).toBeNull();
      expect(await resolveExecutable("is-exec", { env: { PATH: dir } })).toBe(execFile);
    });
  }
});

describe("Windows batch file detection and safe cmd.exe quoting", () => {
  test("detects .cmd and .bat targets only on Windows", () => {
    expect(isWindowsBatchFile("C:\\Tools\\claude.cmd", "win32")).toBe(true);
    expect(isWindowsBatchFile("C:\\Tools\\CLAUDE.BAT", "win32")).toBe(true);
    expect(isWindowsBatchFile("C:\\Tools\\claude.exe", "win32")).toBe(false);
    expect(isWindowsBatchFile("/usr/local/bin/claude.cmd", "linux")).toBe(false);
    expect(isWindowsBatchFile("/usr/local/bin/claude.bat", "darwin")).toBe(false);
  });

  test("quotes arguments for cmd.exe /d /s /c and rejects unsafe injection characters fail-closed", () => {
    const cmdLine = formatWindowsCmdCommandLine("C:\\Program Files\\tool.cmd", [
      "a & echo NO",
      "C:\\dir\\trailing\\",
      "",
    ]);
    expect(cmdLine).toBe(
      '""C:\\Program Files\\tool.cmd" "a & echo NO" "C:\\dir\\trailing\\\\" """',
    );

    const unsafeArgs = [
      'bad" & echo PWN & "x',
      "line1\necho PWN",
      "line1\recho PWN",
      "null\0byte",
      "%COMSPEC%",
    ];
    for (const bad of unsafeArgs) {
      expect(() => formatWindowsCmdCommandLine("C:\\tool.cmd", [bad])).toThrow(
        /cmd|bat|unsafe|character/i,
      );
    }

    expect(() => formatWindowsCmdCommandLine('C:\\bad"tool.cmd', [])).toThrow(
      /cmd|bat|unsafe|character/i,
    );
  });
});

describe("runCapturedProcess", () => {
  test("spawns native executables directly without a shell, preserving all characters verbatim", async () => {
    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-proc-");
    const echoScript = join(dir, "echo.mjs");
    await writeFile(
      echoScript,
      [
        'import { readFileSync } from "node:fs";',
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        'const stdin = Buffer.concat(chunks).toString("utf8");',
        "console.log(JSON.stringify({ args: process.argv.slice(2), stdin }));",
        'process.stderr.write("stderr-line\\n");',
      ].join("\n"),
      "utf8",
    );

    const weirdArgs = [
      "a & echo NO",
      "%OS%",
      'quoted "value"',
      "$HOME",
      "line1\nline2",
    ];
    const result = await runCapturedProcess(process.execPath, [echoScript, ...weirdArgs], {
      cwd: dir,
      env: buildIsolatedEnv(),
      stdin: "hello-stdin",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("stderr-line\n");
    expect(JSON.parse(result.stdout)).toEqual({
      args: weirdArgs,
      stdin: "hello-stdin",
    });
  });

  test("spawns cross-platform shim (.cmd on Windows, POSIX executable on Unix) safely without shell metacharacter injection", async () => {
    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-proc-");
    const binDir = join(dir, "bin with spaces");
    const shim = await createExecutableShim({
      dir: binDir,
      name: "echo-shim",
      scriptContent: [
        "const args = process.argv.slice(2);",
        "console.log(JSON.stringify(args));",
        'if (process.env.SHIM_EXIT) process.exit(Number(process.env.SHIM_EXIT));',
      ].join("\n"),
    });

    const pwnFile = join(dir, "pwn.txt");
    const trickyArgs = [
      "a & echo INJECTED",
      "b | echo INJECTED",
      `c > ${pwnFile}`,
      "d < in",
      "(sub)",
      "caret^arg",
      "$HOME;echo INJECTED",
      "'single-quoted'",
      "",
      "trailing\\",
      "café value",
    ];

    // Invoke via bare command name on PATH (tests PATHEXT resolution + .cmd execution together!)
    const env = buildIsolatedEnv({ SHIM_EXIT: "7" }, { prependPath: [binDir] });
    const res = await runCapturedProcess(shim.name, trickyArgs, { cwd: dir, env });

    expect(res.exitCode).toBe(7);
    expect(res.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(res.stdout)).toEqual(trickyArgs);

    let pwnExists = true;
    try {
      await stat(pwnFile);
    } catch {
      pwnExists = false;
    }
    expect(pwnExists).toBe(false);

    // On Windows, unsafe characters targeting a .cmd wrapper fail closed without executing
    if (process.platform === "win32") {
      await expect(
        runCapturedProcess(shim.cmdPath, [`a" & echo PWN > ${pwnFile} & "b`], { cwd: dir, env }),
      ).rejects.toThrow(/cmd|bat|unsafe|character/i);

      await expect(
        runCapturedProcess(shim.cmdPath, ["%COMSPEC%"], { cwd: dir, env }),
      ).rejects.toThrow(/cmd|bat|unsafe|character/i);
    }
  });

  test("rejects with ENOENT when executable does not exist", async () => {
    await expect(
      runCapturedProcess("definitely-missing-cosplay-binary-xyz-999", [], {
        env: buildIsolatedEnv({ PATH: "" }),
      }),
    ).rejects.toThrow(/ENOENT|not found|spawn/i);
  });
});

describe("resolveProcessOutcome", () => {
  test("preserves POSIX 128 + signum exit codes and interrupted/completed semantics on Linux and macOS", () => {
    expect(
      resolveProcessOutcome({
        exitCode: null,
        childSignal: "SIGINT",
        interruptedSignal: "SIGINT",
        platform: "linux",
      }),
    ).toEqual({ exitCode: 130, status: "interrupted", signal: "SIGINT" });

    expect(
      resolveProcessOutcome({
        exitCode: null,
        childSignal: "SIGTERM",
        interruptedSignal: "SIGTERM",
        platform: "darwin",
      }),
    ).toEqual({ exitCode: 143, status: "interrupted", signal: "SIGTERM" });

    expect(
      resolveProcessOutcome({
        exitCode: null,
        childSignal: "SIGHUP",
        interruptedSignal: "SIGHUP",
        platform: "linux",
      }),
    ).toEqual({ exitCode: 129, status: "interrupted", signal: "SIGHUP" });

    // Child caught SIGINT and exited cleanly -> completed
    expect(
      resolveProcessOutcome({
        exitCode: 0,
        childSignal: null,
        interruptedSignal: "SIGINT",
        platform: "linux",
      }),
    ).toEqual({ exitCode: 0, status: "completed" });

    // Child caught SIGINT and exited non-zero -> interrupted
    expect(
      resolveProcessOutcome({
        exitCode: 130,
        childSignal: null,
        interruptedSignal: "SIGINT",
        platform: "darwin",
      }),
    ).toEqual({ exitCode: 130, status: "interrupted", signal: "SIGINT" });

    expect(
      resolveProcessOutcome({
        exitCode: 42,
        childSignal: null,
        interruptedSignal: null,
        platform: "linux",
      }),
    ).toEqual({ exitCode: 42, status: "failed" });
  });

  test("preserves native Windows exit codes without fabricating POSIX 128 + signum values", () => {
    // Native Windows Ctrl-C exit code (0xC000013A = 3221225786) preserved verbatim
    expect(
      resolveProcessOutcome({
        exitCode: 3221225786,
        childSignal: null,
        interruptedSignal: "SIGINT",
        platform: "win32",
      }),
    ).toEqual({ exitCode: 3221225786, status: "interrupted", signal: "SIGINT" });

    // Custom non-zero exit code after Windows SIGINT -> interrupted, native code preserved
    expect(
      resolveProcessOutcome({
        exitCode: 42,
        childSignal: null,
        interruptedSignal: "SIGINT",
        platform: "win32",
      }),
    ).toEqual({ exitCode: 42, status: "interrupted", signal: "SIGINT" });

    // Clean exit 0 after Windows SIGINT -> completed without signal
    expect(
      resolveProcessOutcome({
        exitCode: 0,
        childSignal: null,
        interruptedSignal: "SIGINT",
        platform: "win32",
      }),
    ).toEqual({ exitCode: 0, status: "completed" });

    // SIGBREAK / SIGTERM termination where Windows reports code: null -> exitCode 1, not 143
    expect(
      resolveProcessOutcome({
        exitCode: null,
        childSignal: "SIGTERM",
        interruptedSignal: "SIGBREAK",
        platform: "win32",
      }),
    ).toEqual({ exitCode: 1, status: "interrupted", signal: "SIGBREAK" });

    expect(
      resolveProcessOutcome({
        exitCode: null,
        childSignal: "SIGTERM",
        interruptedSignal: "SIGTERM",
        platform: "win32",
      }),
    ).toEqual({ exitCode: 1, status: "interrupted", signal: "SIGTERM" });
  });
});

async function waitForMarkerFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(filePath, "utf8");
      if (content.length > 0) {
        return;
      }
    } catch {
      // Not created yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

describe("runInteractiveProcess signal and interruption handling", () => {
  if (process.platform === "win32") {
    test("on Windows, SIGINT does not force-kill child and records interrupted on non-zero exit or completed on exit 0", async () => {
      const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-win-sig-");
      const childScript = join(dir, "child.mjs");
      await writeFile(
        childScript,
        [
          'import { existsSync, writeFileSync } from "node:fs";',
          'writeFileSync(process.env.READY_FILE, "ready", "utf8");',
          "const deadline = Date.now() + 5000;",
          "while (!existsSync(process.env.CONTINUE_FILE) && Date.now() < deadline) {",
          "  await new Promise((r) => setTimeout(r, 20));",
          "}",
          'writeFileSync(process.env.DONE_FILE, "finished-gracefully", "utf8");',
          "process.exit(Number(process.env.EXIT_CODE ?? 0));",
        ].join("\n"),
        "utf8",
      );

      // Case 1: SIGINT followed by child exiting non-zero (42) -> interrupted, native exit code 42, NOT force-killed
      const ready1 = join(dir, "ready-1");
      const cont1 = join(dir, "cont-1");
      const done1 = join(dir, "done-1");
      const signals1 = new EventEmitter();

      const run1 = runInteractiveProcess(process.execPath, [childScript], {
        cwd: dir,
        env: buildIsolatedEnv({
          READY_FILE: ready1,
          CONTINUE_FILE: cont1,
          DONE_FILE: done1,
          EXIT_CODE: "42",
        }),
        signalTarget: signals1,
      });

      await waitForMarkerFile(ready1);
      signals1.emit("SIGINT");
      // Give event loop a moment to prove child was NOT force-killed on SIGINT
      await new Promise((r) => setTimeout(r, 100));
      await writeFile(cont1, "go", "utf8");

      const outcome1 = await run1;
      expect(outcome1).toEqual({ exitCode: 42, status: "interrupted", signal: "SIGINT" });
      expect(await readFile(done1, "utf8")).toBe("finished-gracefully");

      // Case 2: SIGINT followed by child exiting 0 -> completed, no signal
      const ready2 = join(dir, "ready-2");
      const cont2 = join(dir, "cont-2");
      const done2 = join(dir, "done-2");
      const signals2 = new EventEmitter();

      const run2 = runInteractiveProcess(process.execPath, [childScript], {
        cwd: dir,
        env: buildIsolatedEnv({
          READY_FILE: ready2,
          CONTINUE_FILE: cont2,
          DONE_FILE: done2,
          EXIT_CODE: "0",
        }),
        signalTarget: signals2,
      });

      await waitForMarkerFile(ready2);
      signals2.emit("SIGINT");
      await new Promise((r) => setTimeout(r, 100));
      await writeFile(cont2, "go", "utf8");

      const outcome2 = await run2;
      expect(outcome2).toEqual({ exitCode: 0, status: "completed" });
      expect(await readFile(done2, "utf8")).toBe("finished-gracefully");
    });

    test("on Windows, SIGBREAK and SIGTERM terminate the child cleanly and record interrupted status", async () => {
      const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-win-term-");
      const childScript = join(dir, "wait.mjs");
      await writeFile(
        childScript,
        [
          'import { writeFileSync } from "node:fs";',
          'writeFileSync(process.env.READY_FILE, "ready", "utf8");',
          "await new Promise((r) => setTimeout(r, 30000));",
        ].join("\n"),
        "utf8",
      );

      for (const sig of ["SIGBREAK", "SIGTERM"] as const) {
        const readyFile = join(dir, `ready-${sig}`);
        const signals = new EventEmitter();
        const runPromise = runInteractiveProcess(process.execPath, [childScript], {
          cwd: dir,
          env: buildIsolatedEnv({ READY_FILE: readyFile }),
          signalTarget: signals,
        });

        await waitForMarkerFile(readyFile);
        signals.emit(sig);

        const outcome = await runPromise;
        expect(outcome.status).toBe("interrupted");
        expect(outcome.signal).toBe(sig);
        expect(outcome.exitCode).toBe(1);
      }
    });
  }
});

describe("isDirectExecution", () => {
  test("matches direct script paths, bun build --compile virtual paths ($bunfs / ~BUN), and returns false for library imports", async () => {
    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-main-");
    const scriptPath = join(dir, "cli.mjs");
    await writeFile(scriptPath, "export {};\n", "utf8");
    const moduleUrl = pathToFileURL(scriptPath).href;

    expect(isDirectExecution(moduleUrl, ["node", scriptPath, "--help"])).toBe(true);
    expect(isDirectExecution(moduleUrl, ["node", join(dir, "other.mjs")])).toBe(false);
    expect(isDirectExecution(moduleUrl, ["node"])).toBe(false);

    // Windows case-insensitivity and slash differences
    expect(
      isDirectExecution(
        "file:///C:/Users/Alice/dist/cli.mjs",
        ["node", "c:\\users\\alice\\dist\\cli.mjs"],
        "win32",
      ),
    ).toBe(true);

    // bun build --compile virtual paths must not crash realpathSync
    expect(
      isDirectExecution(
        "file:///B:/%7EBUN/root/cosplay.exe",
        ["bun", "B:/~BUN/root/cosplay.exe", "--version"],
        "win32",
      ),
    ).toBe(true);

    expect(
      isDirectExecution(
        "file:///$bunfs/root/cosplay",
        ["bun", "/$bunfs/root/cosplay", "--version"],
        "linux",
      ),
    ).toBe(true);

    // POSIX symlinked global bin resolves to the same target file
    if (process.platform !== "win32") {
      const binLink = join(dir, "cosplay-bin");
      await symlink(scriptPath, binLink);
      expect(isDirectExecution(moduleUrl, ["node", binLink])).toBe(true);
    }

    // Windows 8.3 short paths (e.g. RUNNER~1 vs runneradmin) must match long paths
    if (process.platform === "win32") {
      const longDir = join(dir, "longusernamefolder");
      await mkdir(longDir, { recursive: true });
      const longScript = join(longDir, "cli.mjs");
      await writeFile(longScript, "export {};\n", "utf8");
      const shortDir = getWindowsShortPath(longDir);
      if (shortDir && shortDir.toLowerCase() !== longDir.toLowerCase()) {
        const shortScript = join(shortDir, "cli.mjs");
        expect(isDirectExecution(pathToFileURL(longScript).href, ["node", shortScript])).toBe(true);
        expect(isDirectExecution(pathToFileURL(shortScript).href, ["node", longScript])).toBe(true);
      }
    }
  });
});

describe("harness adapter cross-platform detection via shared resolver and process runner", () => {
  test("ClaudeCodeAdapter and AntigravityAdapter detect cross-platform .cmd/POSIX shims on PATH and via override", async () => {
    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-detect-");
    const binDir = join(dir, "bin");

    const claudeShim = await createExecutableShim({
      dir: binDir,
      name: "claude",
      scriptContent: 'if (process.argv[2] === "--version") { console.log("2.1.339 (Claude Code)"); process.exit(0); } process.exit(1);\n',
    });
    const agyShim = await createExecutableShim({
      dir: binDir,
      name: "agy",
      scriptContent: 'if (process.argv[2] === "--version") { console.log("1.5.26"); process.exit(0); } process.exit(1);\n',
    });

    const claude = new ClaudeCodeAdapter();
    const agy = new AntigravityAdapter();

    const envOnPath = buildIsolatedEnv({ HOME: dir, USERPROFILE: dir, PATH: binDir });
    const detectedClaude = await claude.detect(envOnPath);
    expect(detectedClaude?.id).toBe("claude");
    expect(detectedClaude?.version).toBe("2.1.339");
    expect(detectedClaude?.executable.toLowerCase()).toBe(claudeShim.executablePath.toLowerCase());

    const detectedAgy = await agy.detect(envOnPath);
    expect(detectedAgy?.id).toBe("agy");
    expect(detectedAgy?.version).toBe("1.5.26");
    expect(detectedAgy?.executable.toLowerCase()).toBe(agyShim.executablePath.toLowerCase());

    // Override paths with forward slashes and backslashes (on Windows) both work
    const claudeOverride = await claude.detect(
      buildIsolatedEnv({
        HOME: dir,
        USERPROFILE: dir,
        PATH: "",
        COSPLAY_CLAUDE_BIN: claudeShim.executablePath.replaceAll("\\", "/"),
      }),
    );
    expect(claudeOverride?.version).toBe("2.1.339");

    const agyOverride = await agy.detect(
      buildIsolatedEnv({
        HOME: dir,
        USERPROFILE: dir,
        PATH: "",
        COSPLAY_AGY_BIN: agyShim.executablePath,
      }),
    );
    expect(agyOverride?.version).toBe("1.5.26");
  });
});
