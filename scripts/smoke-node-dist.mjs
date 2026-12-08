#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectRun } from "./script-utils.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPTS_DIR, "..");

const BUN_BINARY_NAMES = {
  win32: ["bun.exe", "bun.cmd", "bun.bat", "bun"],
  posix: ["bun"],
};

function dirContainsBun(dirPath, platform = process.platform) {
  const names = platform === "win32" ? BUN_BINARY_NAMES.win32 : BUN_BINARY_NAMES.posix;
  return names.some((name) => existsSync(join(dirPath, name)));
}

/**
 * Verifies that no segment of `pathValue` contains a `bun` executable.
 */
export function assertNoBunOnPath(pathValue, platform = process.platform) {
  const sep = platform === "win32" ? ";" : ":";
  const segments = pathValue
    .split(sep)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  for (const segment of segments) {
    if (dirContainsBun(segment, platform)) {
      throw new Error(`Runtime PATH must not contain Bun, but found bun executable in: ${segment}`);
    }
  }
}

/**
 * Verifies that the packed npm tarball contains the bundled CLI entrypoint and
 * whitelisted docs, and excludes source/test trees.
 */
export function validatePackedFiles(filePaths) {
  const normalized = new Set(filePaths.map((p) => p.replaceAll("\\", "/")));
  assert.ok(normalized.has("package.json"), "Packed tarball must include package.json");
  assert.ok(normalized.has("dist/cli.mjs"), "Packed tarball must include dist/cli.mjs");
  assert.ok(normalized.has("README.md"), "Packed tarball must include README.md");

  for (const filePath of normalized) {
    assert.ok(!filePath.startsWith("src/"), `Packed tarball must not include source file: ${filePath}`);
    assert.ok(!filePath.startsWith("tests/"), `Packed tarball must not include test file: ${filePath}`);
  }
}

function parseNpmPackJson(stdout) {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Failed to parse JSON array from npm pack output:\n${stdout}`);
  }
  return JSON.parse(stdout.slice(start, end + 1));
}

function runNpm(args, options = {}) {
  const nodeDir = dirname(process.execPath);
  const npmCliJs = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");

  let result;
  if (process.platform === "win32" && existsSync(npmCliJs)) {
    result = spawnSync(process.execPath, [npmCliJs, ...args], {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
      shell: false,
    });
  } else if (process.platform === "win32") {
    const comspec = process.env.COMSPEC || "cmd.exe";
    result = spawnSync(comspec, ["/d", "/s", "/c", "npm.cmd", ...args], {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
      shell: false,
    });
  } else {
    result = spawnSync("npm", args, {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
      shell: false,
    });
  }

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `npm ${args.join(" ")} failed with exit code ${result.status}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  return result;
}

function quoteCmdArg(arg) {
  return `"${arg.replaceAll('"', '""')}"`;
}

function runInstalledCosplay(cosplayBin, args, options) {
  let result;
  if (process.platform === "win32") {
    const comspec = options.env.COMSPEC || process.env.COMSPEC || "cmd.exe";
    const commandLine = `"${quoteCmdArg(cosplayBin)}${args.length > 0 ? ` ${args.map(quoteCmdArg).join(" ")}` : ""}"`;
    result = spawnSync(comspec, ["/d", "/s", "/c", commandLine], {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
      shell: false,
      windowsVerbatimArguments: true,
    });
  } else {
    result = spawnSync(cosplayBin, args, {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
      shell: false,
    });
  }

  if (result.error) {
    throw result.error;
  }
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exitCode: result.status ?? 1,
  };
}

function createNodeClaudeShim(binDir) {
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "claude.impl.mjs");
  const script = [
    'import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "const args = process.argv.slice(2);",
    'if (args.length === 1 && args[0] === "--version") {',
    '  process.stdout.write("2.1.337 (Claude Code)\\n");',
    "  process.exit(0);",
    "}",
    "const getFlagValue = (flag) => {",
    "  const idx = args.indexOf(flag);",
    "  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;",
    "};",
    'const pluginDir = getFlagValue("--plugin-dir");',
    'const promptFile = getFlagValue("--append-system-prompt-file");',
    'const pluginSkills = pluginDir && existsSync(join(pluginDir, "skills"))',
    '  ? readdirSync(join(pluginDir, "skills")).sort()',
    "  : [];",
    'const promptContent = promptFile && existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";',
    "const recordPath = process.env.SMOKE_CLAUDE_RECORD;",
    "if (recordPath) {",
    "  writeFileSync(",
    "    recordPath,",
    "    JSON.stringify(",
    "      {",
    "        args,",
    "        cwd: process.cwd(),",
    "        pluginDir,",
    "        pluginSkills,",
    "        promptContent,",
    "        hasBunRuntime: typeof process.versions?.bun === 'string',",
    "        nodeVersion: process.versions.node,",
    "      },",
    "      null,",
    "      2,",
    "    ),",
    "  );",
    "}",
    "process.exit(0);",
    "",
  ].join("\n");
  writeFileSync(scriptPath, script, "utf8");

  const nodeExe = process.execPath;
  const posixPath = join(binDir, "claude");
  const escapedNode = `'${nodeExe.replaceAll("'", "'\\''")}'`;
  const escapedScript = `'${scriptPath.replaceAll("'", "'\\''")}'`;
  writeFileSync(posixPath, `#!/bin/sh\nexec ${escapedNode} ${escapedScript} "$@"\n`, "utf8");
  if (process.platform !== "win32") {
    chmodSync(posixPath, 0o755);
  }

  const cmdPath = join(binDir, "claude.cmd");
  writeFileSync(cmdPath, `@echo off\r\n"${nodeExe}" "${scriptPath}" %*\r\n`, "utf8");

  return process.platform === "win32" ? cmdPath : posixPath;
}

function buildBunFreeRuntimePath(globalBinDir, shimBinDir, nodeOnlyBinDir) {
  const nodeDir = dirname(process.execPath);
  let nodePathSegment;

  if (!dirContainsBun(nodeDir, process.platform)) {
    nodePathSegment = nodeDir;
  } else {
    mkdirSync(nodeOnlyBinDir, { recursive: true });
    if (process.platform === "win32") {
      writeFileSync(
        join(nodeOnlyBinDir, "node.cmd"),
        `@echo off\r\n"${process.execPath}" %*\r\n`,
        "utf8",
      );
    } else {
      symlinkSync(process.execPath, join(nodeOnlyBinDir, "node"));
    }
    nodePathSegment = nodeOnlyBinDir;
  }

  const segments = [globalBinDir, shimBinDir, nodePathSegment];
  if (process.platform === "win32") {
    const systemRoot = process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows";
    for (const sysDir of [join(systemRoot, "System32"), systemRoot]) {
      if (existsSync(sysDir) && !dirContainsBun(sysDir, "win32")) {
        segments.push(sysDir);
      }
    }
  } else {
    for (const sysDir of ["/usr/bin", "/bin"]) {
      if (existsSync(sysDir) && !dirContainsBun(sysDir, process.platform)) {
        segments.push(sysDir);
      }
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const segment of segments) {
    const key = process.platform === "win32" ? segment.toLowerCase() : segment;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(segment);
    }
  }

  const runtimePath = deduped.join(delimiter);
  assertNoBunOnPath(runtimePath, process.platform);
  return runtimePath;
}

export function resolveRealPathSync(targetPath) {
  return typeof realpathSync.native === "function"
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath);
}

export function pathsMatch(a, b, platform = process.platform) {
  if (platform === "win32") {
    return a.replaceAll("/", "\\").toLowerCase() === b.replaceAll("/", "\\").toLowerCase();
  }
  return a === b;
}

function makeTreeWritableSync(rootDir) {
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      try {
        chmodSync(full, 0o777);
      } catch {}
      makeTreeWritableSync(full);
    } else if (!entry.isSymbolicLink()) {
      try {
        chmodSync(full, 0o666);
      } catch {}
    }
  }
  try {
    chmodSync(rootDir, 0o777);
  } catch {}
}

function cleanupTempRoot(rootDir) {
  try {
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (err) {
    if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
      makeTreeWritableSync(rootDir);
      rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } else {
      throw err;
    }
  }
}

export function runNodeDistributionSmoke() {
  assert.ok(
    typeof process.versions?.bun !== "string",
    "smoke-node-dist.mjs must be executed with Node.js (not Bun)",
  );
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  assert.ok(nodeMajor >= 20, `Node.js >= 20 is required; found ${process.versions.node}`);

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const existingRootTgz = new Set(
    readdirSync(REPO_ROOT).filter((name) => name.endsWith(".tgz")),
  );

  const tmpRoot = mkdtempSync(join(tmpdir(), "cosplay-node-smoke-"));

  try {
    const packDir = join(tmpRoot, "pack");
    const npmCacheDir = join(tmpRoot, "npm-cache");
    const prefixDir = join(tmpRoot, "global-prefix");
    const homeDir = join(tmpRoot, "home");
    const localAppData = join(tmpRoot, "local-app-data");
    const xdgDataHome = join(tmpRoot, "xdg-data");
    const shimBinDir = join(tmpRoot, "shim-bin");
    const nodeOnlyBinDir = join(tmpRoot, "node-only-bin");
    const projectDir = join(tmpRoot, "my-app");
    const skillSrcDir = join(tmpRoot, "src-skills", "smoke-skill");
    const recordPath = join(tmpRoot, "claude-record.json");

    mkdirSync(packDir, { recursive: true });
    mkdirSync(npmCacheDir, { recursive: true });
    mkdirSync(prefixDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(localAppData, { recursive: true });
    mkdirSync(xdgDataHome, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(skillSrcDir, { recursive: true });

    // 1. Pack npm tarball into temp directory (runs prepack -> build:node)
    const packRes = runNpm(["pack", "--json", "--pack-destination", packDir, "--cache", npmCacheDir], {
      cwd: REPO_ROOT,
      env: process.env,
    });
    const packInfo = parseNpmPackJson(packRes.stdout);
    assert.ok(Array.isArray(packInfo) && packInfo.length === 1, "Expected 1 packed tarball entry");
    const packedFiles = (packInfo[0].files ?? []).map((entry) => entry.path);
    validatePackedFiles(packedFiles);

    const tgzName = packInfo[0].filename;
    const tgzPath = join(packDir, tgzName);
    assert.ok(existsSync(tgzPath), `Packed tarball missing at ${tgzPath}`);

    // Confirm zero .tgz files leaked into repo root
    const afterRootTgz = readdirSync(REPO_ROOT).filter(
      (name) => name.endsWith(".tgz") && !existingRootTgz.has(name),
    );
    assert.deepEqual(afterRootTgz, [], `Unexpected .tgz leaked into repo root: ${afterRootTgz.join(", ")}`);

    // 2. Install packed tarball globally into temporary prefix under real Node.js
    runNpm(
      [
        "install",
        "-g",
        "--prefix",
        prefixDir,
        "--cache",
        npmCacheDir,
        "--no-audit",
        "--no-fund",
        tgzPath,
      ],
      {
        cwd: tmpRoot,
        env: process.env,
      },
    );

    const globalBinDir = process.platform === "win32" ? prefixDir : join(prefixDir, "bin");
    const cosplayBin = join(globalBinDir, process.platform === "win32" ? "cosplay.cmd" : "cosplay");
    assert.ok(existsSync(cosplayBin), `Installed cosplay CLI not found at ${cosplayBin}`);

    const installedCliEntry =
      process.platform === "win32"
        ? join(prefixDir, "node_modules", pkg.name, "dist", "cli.mjs")
        : join(prefixDir, "lib", "node_modules", pkg.name, "dist", "cli.mjs");
    assert.ok(existsSync(installedCliEntry), `Installed bundle missing at ${installedCliEntry}`);
    const firstLine = readFileSync(installedCliEntry, "utf8").split(/\r?\n/, 1)[0];
    assert.equal(firstLine, "#!/usr/bin/env node", "Installed bundle must start with #!/usr/bin/env node");

    // 3. Prepare fixture files and a Node-backed cross-platform claude shim
    writeFileSync(
      join(skillSrcDir, "SKILL.md"),
      "---\nname: smoke-skill\ndescription: Node distribution smoke skill\n---\n# Smoke Skill\n",
      "utf8",
    );
    writeFileSync(join(projectDir, "CLAUDE.md"), "# Smoke App\n", "utf8");
    const claudeShim = createNodeClaudeShim(shimBinDir);

    // 4. Construct Bun-free runtime environment
    const runtimePath = buildBunFreeRuntimePath(globalBinDir, shimBinDir, nodeOnlyBinDir);
    const runtimeEnv = {
      PATH: runtimePath,
      HOME: homeDir,
      USERPROFILE: homeDir,
      LOCALAPPDATA: localAppData,
      XDG_DATA_HOME: xdgDataHome,
      COSPLAY_CLAUDE_BIN: claudeShim,
      SMOKE_CLAUDE_RECORD: recordPath,
    };
    for (const key of ["SYSTEMROOT", "COMSPEC", "WINDIR", "TEMP", "TMP", "PATHEXT"]) {
      const value = process.env[key];
      if (value) {
        runtimeEnv[key] = value;
      }
    }

    // Confirm `bun` cannot be spawned on runtimeEnv.PATH
    const bunProbe = spawnSync(process.platform === "win32" ? "bun.exe" : "bun", ["--version"], {
      cwd: tmpRoot,
      env: runtimeEnv,
      encoding: "utf8",
      shell: false,
    });
    assert.ok(
      bunProbe.error?.code === "ENOENT" || bunProbe.status !== 0,
      "Expected bun to be unavailable on the runtime PATH",
    );

    const execCosplay = (args) => {
      const res = runInstalledCosplay(cosplayBin, args, { cwd: tmpRoot, env: runtimeEnv });
      assert.equal(
        res.exitCode,
        0,
        `cosplay ${args.join(" ")} failed (exit ${res.exitCode})\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
      );
      return res;
    };

    // 5. Execute full CLI workflow under real Node.js without Bun on PATH
    const versionRes = execCosplay(["--version"]);
    assert.equal(versionRes.stdout.trim(), pkg.version);

    execCosplay(["init"]);
    execCosplay(["profile", "create", "coding"]);
    writeFileSync(
      join(homeDir, ".cosplay", "profiles", "coding", "AGENTS.md"),
      "# Coding\nNODE_DIST_MARKER_42\n",
      "utf8",
    );

    execCosplay(["skill", "import", skillSrcDir]);
    execCosplay(["skill", "enable", "local/smoke-skill", "-p", "coding"]);
    execCosplay(["project", "add", projectDir, "--name", "app"]);

    const inspectRes = execCosplay(["inspect", "app", "-p", "coding", "-H", "claude", "--json"]);
    const inspected = JSON.parse(inspectRes.stdout);
    assert.equal(inspected.readyToLaunch, true);
    assert.deepEqual(
      inspected.skills.map((s) => s.id),
      ["local/smoke-skill"],
    );

    const doctorRes = execCosplay(["doctor", "--json"]);
    const doctor = JSON.parse(doctorRes.stdout);
    assert.equal(typeof doctor.ok, "boolean");
    assert.equal(doctor.ok, true);

    const harnessListRes = execCosplay(["harness", "list", "--json"]);
    const harnesses = JSON.parse(harnessListRes.stdout);
    const claudeEntry = harnesses.find((entry) => entry.id === "claude");
    assert.ok(claudeEntry, "harness list must include claude");
    assert.equal(claudeEntry.installed, true);
    assert.equal(claudeEntry.version, "2.1.337");

    execCosplay(["run", "app", "-p", "coding", "-H", "claude", "--", "--model", "sonnet"]);

    // 6. Verify shim execution & session manifest
    assert.ok(existsSync(recordPath), "Expected claude shim to write execution record");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    const projectReal = resolveRealPathSync(projectDir);
    assert.ok(
      pathsMatch(record.cwd, projectReal),
      `Expected cwd ${record.cwd} to match ${projectReal}`,
    );
    assert.ok(record.args.includes("--setting-sources"));
    assert.ok(record.args.includes("project,local"));
    assert.ok(record.args.includes("--model"));
    assert.ok(record.args.includes("sonnet"));
    assert.deepEqual(record.pluginSkills, ["smoke-skill"]);
    assert.ok(record.promptContent.includes("NODE_DIST_MARKER_42"));
    assert.equal(record.hasBunRuntime, false);

    const sessionsDir = join(xdgDataHome, "cosplay", "sessions");
    const sessionIds = readdirSync(sessionsDir);
    assert.equal(sessionIds.length, 1);
    const manifest = JSON.parse(readFileSync(join(sessionsDir, sessionIds[0], "manifest.json"), "utf8"));
    assert.equal(manifest.status, "completed");
    assert.equal(manifest.exit_code, 0);

    process.stdout.write(
      `PASS: Node.js (${process.versions.node}) npm pack + global install smoke test passed on ${process.platform} (${process.arch}) without Bun on runtime PATH.\n`,
    );
  } finally {
    cleanupTempRoot(tmpRoot);
  }
}

if (isDirectRun(import.meta.url)) {
  runNodeDistributionSmoke();
}
