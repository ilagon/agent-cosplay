import { chmod, copyFile, lstat, mkdir, realpath, stat, symlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  isPathStrictlyInside,
  scanSkillEntries,
  type ScannedSkillEntry,
  SkillValidationError,
} from "./validate.ts";

export interface MaterializeOptions {
  /**
   * preserve: recreate each (already validated, in-tree, relative) symlink as a symlink.
   * dereference: copy the symlink's target file instead, for harnesses that skip symlinks.
   */
  readonly symlinks?: "preserve" | "dereference";
}

/**
 * Copies scanned skill entries into `destDir` as independent files: normalized modes
 * (0755/0644), never hardlinked to the source, and never written outside `destDir`.
 * Every registry, environment and harness copy of a skill goes through here.
 */
export async function materializeSkillEntries(
  entries: readonly ScannedSkillEntry[],
  destDir: string,
  options: MaterializeOptions = {},
): Promise<void> {
  const symlinkMode = options.symlinks ?? "preserve";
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

    if (entry.kind === "symlink" && symlinkMode === "preserve") {
      await symlink(entry.linkTarget, destPath);
      continue;
    }

    const sourcePath = entry.kind === "file" ? entry.absPath : await realpath(entry.absPath);
    const executable =
      entry.kind === "file" ? entry.executable : ((await stat(sourcePath)).mode & 0o111) !== 0;
    await copyFile(sourcePath, destPath);
    await chmod(destPath, executable ? 0o755 : 0o644);

    const [srcStat, destStat] = await Promise.all([lstat(sourcePath), lstat(destPath)]);
    if (destStat.ino === srcStat.ino || destStat.nlink !== 1) {
      throw new Error(
        `Materialized file "${destPath}" appears hardlinked to "${sourcePath}"; aborting.`,
      );
    }
  }
}

/** Validates `sourceDir` with the same rules as import, then materializes it into `destDir`. */
export async function materializeSkillDirectory(
  sourceDir: string,
  destDir: string,
  options: MaterializeOptions = {},
): Promise<void> {
  const { entries } = await scanSkillEntries(sourceDir);
  await materializeSkillEntries(entries, destDir, options);
}
