import { chmod, copyFile, lstat, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isWindowsPlatform } from "../config/platform.ts";
import {
  isPathStrictlyInside,
  scanSkillEntries,
  type ScannedSkillEntry,
  SkillValidationError,
} from "./validate.ts";

export function isHardlinkedFileStat(
  srcStat: { readonly ino: number },
  destStat: { readonly ino: number; readonly nlink: number },
): boolean {
  const sameInode = destStat.ino !== 0 && srcStat.ino !== 0 && destStat.ino === srcStat.ino;
  return sameInode || destStat.nlink > 1;
}

/**
 * Copies scanned skill entries into `destDir` as independent regular files: normalized
 * POSIX modes (0755/0644 on non-Windows), never hardlinked to the source, never creating
 * OS symlinks (validated in-tree symlinks are already dereferenced by `scanSkillEntries`),
 * and never writing outside `destDir`.
 * Every registry, environment and harness copy of a skill goes through here.
 */
export async function materializeSkillEntries(
  entries: readonly ScannedSkillEntry[],
  destDir: string,
): Promise<void> {
  const destRoot = resolve(destDir);
  await mkdir(destRoot, { recursive: true });

  for (const entry of entries) {
    const destPath = resolve(destRoot, ...entry.relPath.split("/"));
    if (!isPathStrictlyInside(destRoot, destPath)) {
      throw new SkillValidationError(
        `Unsafe destination path "${entry.relPath}" escaped ${destRoot}`,
        entry.absPath,
      );
    }

    if (entry.kind === "dir") {
      await mkdir(destPath, { recursive: true });
      continue;
    }

    await mkdir(dirname(destPath), { recursive: true });
    await copyFile(entry.absPath, destPath);
    if (!isWindowsPlatform()) {
      await chmod(destPath, entry.executable ? 0o755 : 0o644);
    }

    const [srcStat, destStat] = await Promise.all([lstat(entry.absPath), lstat(destPath)]);
    if (isHardlinkedFileStat(srcStat, destStat)) {
      throw new Error(
        `Materialized file "${destPath}" appears hardlinked to "${entry.absPath}"; aborting.`,
      );
    }
  }
}

/** Validates `sourceDir` with the same rules as import, then materializes it into `destDir`. */
export async function materializeSkillDirectory(
  sourceDir: string,
  destDir: string,
): Promise<void> {
  const { entries } = await scanSkillEntries(sourceDir);
  await materializeSkillEntries(entries, destDir);
}
