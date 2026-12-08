import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { isWindowsPlatform } from "./platform.ts";

const TRANSIENT_WINDOWS_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientWindowsLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return isWindowsPlatform() && code !== undefined && TRANSIENT_WINDOWS_LOCK_CODES.has(code);
}

export interface FileLockOptions {
  /** How long to wait for another holder before giving up. */
  readonly timeoutMs?: number;
  /** A lock older than this is treated as abandoned even if its owner PID looks alive. */
  readonly staleMs?: number;
  /** Delay between acquisition attempts. */
  readonly retryMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_MS = 120_000;
const DEFAULT_RETRY_MS = 25;

export class FileLockTimeoutError extends Error {
  readonly lockPath: string;

  constructor(lockPath: string, timeoutMs: number) {
    super(
      `Timed out after ${timeoutMs}ms waiting for lock ${lockPath}. Another cosplay command may be running; if none is, delete ${lockPath} and retry.`,
    );
    this.name = "FileLockTimeoutError";
    this.lockPath = lockPath;
  }
}

export function lockPathFor(targetPath: string): string {
  return `${targetPath}.lock`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isLockStale(lockPath: string, staleMs: number): Promise<boolean> {
  let mtimeMs: number;
  let raw: string;
  try {
    mtimeMs = (await stat(lockPath)).mtimeMs;
    raw = await readFile(lockPath, "utf8");
  } catch (err) {
    // Vanished between attempts (or transiently locked by another reader/writer on Windows): retry.
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || isTransientWindowsLockError(err)) {
      return false;
    }
    throw err;
  }

  if (Date.now() - mtimeMs > staleMs) {
    return true;
  }

  const pid = Number.parseInt(raw.split("\n", 1)[0] ?? "", 10);
  // A lock file that is still being written has no PID yet; give its owner time.
  if (Number.isNaN(pid)) {
    return false;
  }
  return !isProcessAlive(pid);
}

async function tryAcquire(lockPath: string, token: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(lockPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw err;
  }
  try {
    await handle.writeFile(`${process.pid}\n${token}\n`, "utf8");
  } finally {
    await handle.close();
  }
  return true;
}

async function breakStaleLock(lockPath: string): Promise<void> {
  // Move the stale lock aside first so two waiters cannot both delete a fresh lock.
  const aside = `${lockPath}.stale-${randomBytes(6).toString("hex")}`;
  try {
    await rename(lockPath, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || isTransientWindowsLockError(err)) {
      return;
    }
    throw err;
  }
  await rm(aside, { force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
}

/**
 * Runs `fn` while holding an exclusive advisory lock on `targetPath`
 * (a sibling `<targetPath>.lock` file). Use it around every read-modify-write
 * of a shared config file so concurrent cosplay commands cannot lose updates.
 * Keep `fn` short: never prompt or do network I/O while holding the lock.
 */
export async function withFileLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const lockPath = lockPathFor(targetPath);
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + timeoutMs;

  await mkdir(dirname(lockPath), { recursive: true });

  while (!(await tryAcquire(lockPath, token))) {
    if (await isLockStale(lockPath, staleMs)) {
      await breakStaleLock(lockPath);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(lockPath, timeoutMs);
    }
    await sleep(retryMs);
  }

  try {
    return await fn();
  } finally {
    // Only remove the lock if it is still ours (it may have been broken as stale).
    const current = await readFile(lockPath, "utf8").catch(() => "");
    if (current.includes(token)) {
      await rm(lockPath, { force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    }
  }
}
