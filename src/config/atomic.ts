import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isWindowsPlatform } from "./platform.ts";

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
