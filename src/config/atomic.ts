import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isWindowsPlatform } from "./platform.ts";

const POSIX_DIR_CONFLICT_CODES = new Set(["EEXIST", "ENOTEMPTY", "EISDIR"]);
const TRANSIENT_WINDOWS_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const DEFAULT_RENAME_MAX_ATTEMPTS = 5;
const DEFAULT_RENAME_BASE_DELAY_MS = 15;

export interface AtomicWriteOptions {
  readonly platform?: NodeJS.Platform;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function atomicWriteFile(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);

  const platform = options?.platform ?? process.platform;
  const isWin = isWindowsPlatform(platform);
  const maxAttempts = isWin ? Math.max(1, options?.maxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS) : 1;
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS);
  const doRename = options?.renameFn ?? rename;
  const doSleep = options?.sleepFn ?? defaultSleep;

  try {
    await writeFile(tmpPath, content, "utf8");
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await doRename(tmpPath, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          isWin &&
          attempt < maxAttempts &&
          code !== undefined &&
          TRANSIENT_WINDOWS_RENAME_CODES.has(code)
        ) {
          await doSleep(baseDelayMs * attempt);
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

export interface PublishDirectoryAtomicallyOptions {
  readonly platform?: NodeJS.Platform;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

async function ensureDirRecursive(
  dirPath: string,
  isWin: boolean,
  maxAttempts: number,
  baseDelayMs: number,
  doSleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await mkdir(dirPath, { recursive: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (isWin && code !== undefined && TRANSIENT_WINDOWS_RENAME_CODES.has(code)) {
        const existing = await stat(dirPath).catch(() => null);
        if (existing?.isDirectory()) {
          return;
        }
        if (attempt < maxAttempts) {
          await doSleep(baseDelayMs * attempt);
          continue;
        }
      }
      throw err;
    }
  }
}

export async function ensureDirectoryForPublish(
  dirPath: string,
  options?: Pick<PublishDirectoryAtomicallyOptions, "platform" | "maxAttempts" | "baseDelayMs" | "sleepFn">,
): Promise<void> {
  const isWin = isWindowsPlatform(options?.platform ?? process.platform);
  const maxAttempts = isWin ? Math.max(1, options?.maxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS) : 1;
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS);
  const doSleep = options?.sleepFn ?? defaultSleep;
  await ensureDirRecursive(dirPath, isWin, maxAttempts, baseDelayMs, doSleep);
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
  const platform = options?.platform ?? process.platform;
  const isWin = isWindowsPlatform(platform);
  const maxAttempts = isWin ? Math.max(1, options?.maxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS) : 1;
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS);
  const doRename = options?.renameFn ?? rename;
  const doSleep = options?.sleepFn ?? defaultSleep;

  await ensureDirRecursive(dirname(targetDir), isWin, maxAttempts, baseDelayMs, doSleep);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await doRename(stageDir, targetDir);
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

        if (isWin && attempt < maxAttempts) {
          await doSleep(baseDelayMs * attempt);
          continue;
        }
      }

      throw err;
    }
  }

  throw new Error(`Failed to atomically publish directory to ${targetDir}`);
}
