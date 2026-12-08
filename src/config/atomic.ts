import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isWindowsPlatform } from "./platform.ts";

const POSIX_DIR_CONFLICT_CODES = new Set(["EEXIST", "ENOTEMPTY", "EISDIR"]);
const TRANSIENT_WINDOWS_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const DEFAULT_RENAME_MAX_ATTEMPTS = 5;
const DEFAULT_RENAME_BASE_DELAY_MS = 15;

export interface AtomicRetryOptions {
  readonly platform?: NodeJS.Platform;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

export type AtomicWriteOptions = AtomicRetryOptions;
export type PublishDirectoryAtomicallyOptions = AtomicRetryOptions;

interface NormalizedRetryConfig {
  readonly isWin: boolean;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly doRename: (oldPath: string, newPath: string) => Promise<void>;
  readonly doSleep: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeRetryConfig(options?: AtomicRetryOptions): NormalizedRetryConfig {
  const isWin = isWindowsPlatform(options?.platform ?? process.platform);
  return {
    isWin,
    maxAttempts: isWin ? Math.max(1, options?.maxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS) : 1,
    baseDelayMs: Math.max(0, options?.baseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS),
    doRename: options?.renameFn ?? rename,
    doSleep: options?.sleepFn ?? defaultSleep,
  };
}

export async function atomicWriteFile(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const retry = normalizeRetryConfig(options);

  try {
    await writeFile(tmpPath, content, "utf8");
    for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
      try {
        await retry.doRename(tmpPath, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          retry.isWin &&
          attempt < retry.maxAttempts &&
          code !== undefined &&
          TRANSIENT_WINDOWS_RENAME_CODES.has(code)
        ) {
          await retry.doSleep(retry.baseDelayMs * attempt);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function ensureDirRecursive(
  dirPath: string,
  retry: NormalizedRetryConfig,
): Promise<void> {
  for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
    try {
      await mkdir(dirPath, { recursive: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (retry.isWin && code !== undefined && TRANSIENT_WINDOWS_RENAME_CODES.has(code)) {
        const existing = await stat(dirPath).catch(() => null);
        if (existing?.isDirectory()) {
          return;
        }
        if (attempt < retry.maxAttempts) {
          await retry.doSleep(retry.baseDelayMs * attempt);
          continue;
        }
      }
      throw err;
    }
  }
}

export async function ensureDirectoryForPublish(
  dirPath: string,
  options?: Pick<AtomicRetryOptions, "platform" | "maxAttempts" | "baseDelayMs" | "sleepFn">,
): Promise<void> {
  await ensureDirRecursive(dirPath, normalizeRetryConfig(options));
}

/**
 * Atomically moves `stageDir` into `targetDir`.
 * Handles POSIX directory-rename conflicts (`EEXIST`/`ENOTEMPTY`/`EISDIR`) and
 * Windows concurrent-rename conflicts (`EPERM`/`EACCES`) by verifying the existing
 * target directory via `verifyExisting` before reusing it, and retries boundedly on
 * transient Windows `EPERM`/`EACCES`/`EBUSY` locks when `targetDir` does not yet exist.
 */
export async function publishDirectoryAtomically(
  stageDir: string,
  targetDir: string,
  verifyExisting: () => Promise<void>,
  options?: PublishDirectoryAtomicallyOptions,
): Promise<"published" | "reused"> {
  const retry = normalizeRetryConfig(options);

  await ensureDirRecursive(dirname(targetDir), retry);

  for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
    try {
      await retry.doRename(stageDir, targetDir);
      return "published";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;

      if (code !== undefined && POSIX_DIR_CONFLICT_CODES.has(code)) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        await verifyExisting();
        return "reused";
      }

      if (code !== undefined && TRANSIENT_WINDOWS_RENAME_CODES.has(code)) {
        const targetStat = await stat(targetDir).catch((statErr: NodeJS.ErrnoException) => {
          if (statErr.code === "ENOENT") {
            return null;
          }
          throw statErr;
        });

        if (targetStat !== null && targetStat.isDirectory()) {
          await rm(stageDir, { recursive: true, force: true }).catch(() => {});
          await verifyExisting();
          return "reused";
        }

        if (retry.isWin && attempt < retry.maxAttempts) {
          await retry.doSleep(retry.baseDelayMs * attempt);
          continue;
        }
      }

      throw err;
    }
  }

  throw new Error(`Failed to atomically publish directory to ${targetDir}`);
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

export interface RemoveDirectoryOptions {
  readonly maxRetries?: number;
  readonly retryDelay?: number;
  readonly bestEffort?: boolean;
  readonly platform?: NodeJS.Platform;
}

/**
 * Recursively removes `targetDir` with retry, falling back on Windows `EPERM`/`EACCES`
 * (e.g. read-only `.git` packfiles) by clearing read-only attributes across the tree
 * before retrying `rm`.
 */
export async function removeDirectoryWithRetry(
  targetDir: string,
  options: RemoveDirectoryOptions = {},
): Promise<void> {
  const maxRetries = options.maxRetries ?? 5;
  const retryDelay = options.retryDelay ?? 50;
  const isWin = isWindowsPlatform(options.platform ?? process.platform);
  const rmOptions = { recursive: true, force: true, maxRetries, retryDelay } as const;

  try {
    await rm(targetDir, rmOptions);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isWin && (code === "EPERM" || code === "EACCES")) {
      await makeTreeWritable(targetDir);
      try {
        await rm(targetDir, rmOptions);
        return;
      } catch (retryErr) {
        if (options.bestEffort) {
          return;
        }
        throw retryErr;
      }
    }
    if (!options.bestEffort) {
      throw err;
    }
  }
}
