import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HELPERS_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
export const REPO_ROOT = resolve(HELPERS_DIR, "../..");
export const CLI_ENTRY = resolve(REPO_ROOT, "src/cli/index.ts");

const WINDOWS_BASELINE_ENV_KEYS = [
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "PATHEXT",
] as const;

export interface IsolatedEnvOptions {
  readonly prependPath?: readonly string[];
  readonly disableBunTranspilerCache?: boolean;
}

/**
 * Builds a clean child-process environment that preserves baseline Windows system
 * variables (`SYSTEMROOT`, `COMSPEC`, `WINDIR`, `TEMP`, `TMP`, `PATHEXT`) so spawned
 * `cmd.exe`, `git`, Node, and Bun processes initialize reliably on Windows.
 */
export function buildIsolatedEnv(
  overrides: Readonly<Record<string, string | undefined>> = {},
  options: IsolatedEnvOptions = {},
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const key of WINDOWS_BASELINE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined && val.length > 0) {
      env[key] = val;
    }
  }

  const basePath = overrides.PATH ?? process.env.PATH ?? "/usr/bin:/bin";
  const prefix = (options.prependPath ?? []).filter((segment) => segment.length > 0);
  env.PATH = prefix.length > 0 ? [...prefix, basePath].join(delimiter) : basePath;

  const hasUserProfileOverride =
    Object.hasOwn(overrides, "USERPROFILE") && overrides.USERPROFILE !== undefined;
  const shouldDisableCache = options.disableBunTranspilerCache ?? hasUserProfileOverride;
  if (shouldDisableCache && !Object.hasOwn(overrides, "BUN_RUNTIME_TRANSPILER_CACHE_PATH")) {
    env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (key === "PATH") {
      continue;
    }
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  return env;
}

export interface CreateExecutableShimOptions {
  readonly dir: string;
  readonly name: string;
  readonly scriptContent: string;
  readonly runtimeExecutable?: string;
  readonly scriptExtension?: ".mjs" | ".ts" | ".js";
}

export interface CreatedExecutableShim {
  readonly dir: string;
  readonly name: string;
  readonly executablePath: string;
  readonly posixPath: string;
  readonly cmdPath: string;
  readonly scriptPath: string;
}

function quotePosixSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Creates a cross-platform runnable command shim in `dir` with both a POSIX executable
 * (`<name>`) and a Windows batch wrapper (`<name>.cmd`) invoking the same JS/TS script.
 */
export async function createExecutableShim(
  options: CreateExecutableShimOptions,
): Promise<CreatedExecutableShim> {
  await mkdir(options.dir, { recursive: true });

  const runtime = options.runtimeExecutable ?? process.execPath;
  const ext = options.scriptExtension ?? ".mjs";
  const scriptPath = join(options.dir, `${options.name}.impl${ext}`);
  const posixPath = join(options.dir, options.name);
  const cmdPath = join(options.dir, `${options.name}.cmd`);

  await writeFile(scriptPath, options.scriptContent, "utf8");

  const posixWrapper = `#!/bin/sh\nexec ${quotePosixSingle(runtime)} ${quotePosixSingle(scriptPath)} "$@"\n`;
  await writeFile(posixPath, posixWrapper, "utf8");
  if (process.platform !== "win32") {
    await chmod(posixPath, 0o755);
  }

  const cmdWrapper = `@echo off\r\n"${runtime}" "${scriptPath}" %*\r\n`;
  await writeFile(cmdPath, cmdWrapper, "utf8");

  return {
    dir: options.dir,
    name: options.name,
    executablePath: process.platform === "win32" ? cmdPath : posixPath,
    posixPath,
    cmdPath,
    scriptPath,
  };
}

/**
 * Creates a directory symlink on POSIX or a directory junction on Windows
 * (working without Administrator privileges or Developer Mode).
 */
export async function createDirectoryLink(targetDir: string, linkPath: string): Promise<void> {
  await symlink(targetDir, linkPath, process.platform === "win32" ? "junction" : "dir");
}

export async function makeTempDirWithCleanup(
  bucket: string[],
  prefix = "cosplay-test-",
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  bucket.push(dir);
  return dir;
}

async function makeTreeWritable(rootDir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await chmod(fullPath, 0o777).catch(() => {});
      await makeTreeWritable(fullPath);
    } else if (!entry.isSymbolicLink()) {
      await chmod(fullPath, 0o666).catch(() => {});
    }
  }
  await chmod(rootDir, 0o777).catch(() => {});
}

export async function cleanupTempDirs(bucket: string[]): Promise<void> {
  while (bucket.length > 0) {
    const dir = bucket.pop();
    if (dir) {
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
          await makeTreeWritable(dir);
          await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } else {
          throw err;
        }
      }
    }
  }
}

export interface SubprocessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export function runSubprocess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly stdin?: string;
  } = {},
): Promise<SubprocessResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const cleanEnv: Record<string, string> = {};
    const sourceEnv = options.env ?? process.env;
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (value !== undefined) {
        cleanEnv[key] = value;
      }
    }

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: cleanEnv,
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      shell: false,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });

    child.on("error", rejectPromise);
    child.on("close", (code) => {
      resolvePromise({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 1,
      });
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin, "utf8");
    }
  });
}

export function runCliSubprocess(
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly stdin?: string;
  } = {},
): Promise<SubprocessResult> {
  return runSubprocess(process.execPath, [CLI_ENTRY, ...args], options);
}
