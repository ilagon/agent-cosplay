import { chmod, copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  ensureDirectoryForPublish,
  publishDirectoryAtomically,
  type PublishDirectoryAtomicallyOptions,
} from "../config/atomic.ts";
import {
  isUncPath,
  isWindowsDrivePath,
  isWindowsPlatform,
  pathsEqual,
} from "../config/platform.ts";
import { computeSkillDirectoryDigest } from "./digest.ts";
import {
  getSkillVisibleName,
  isValidSkillSegment,
  QualifiedSkillIdSchema,
  type SkillsLock,
} from "./lockfile.ts";
import {
  isPathStrictlyInside,
  type ScannedSkillEntry,
  SkillValidationError,
} from "./validate.ts";

export function resolveRegistryRevisionPath(
  registryDir: string,
  qualifiedId: string,
  revision: string,
): string {
  const idCheck = QualifiedSkillIdSchema.safeParse(qualifiedId);
  if (!idCheck.success) {
    throw new SkillValidationError(`Invalid qualified skill ID "${qualifiedId}"`);
  }
  if (!isValidSkillSegment(revision)) {
    throw new SkillValidationError(
      `Invalid skill revision "${revision}": must be a single safe path segment without path traversal`,
    );
  }
  const registryRoot = resolve(registryDir);
  const candidate = resolve(registryRoot, ...qualifiedId.split("/"), revision);
  if (!isPathStrictlyInside(registryRoot, candidate)) {
    throw new SkillValidationError(
      `Unsafe registry path resolved outside registry root for "${qualifiedId}"`,
    );
  }
  return candidate;
}

function isLocalPathSource(source: string): boolean {
  if (source.includes("://")) {
    return false;
  }
  return (
    source.startsWith("/") ||
    source.startsWith("\\") ||
    isWindowsDrivePath(source) ||
    isUncPath(source)
  );
}

export function skillSourcesEqual(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (isLocalPathSource(a) && isLocalPathSource(b)) {
    return pathsEqual(a, b, platform);
  }
  return a === b;
}

export function checkDuplicateVisibleName(
  qualifiedId: string,
  visibleName: string,
  source: string,
  existingLock: SkillsLock,
  platform: NodeJS.Platform = process.platform,
): void {
  const targetLower = visibleName.toLowerCase();

  for (const [existingId, existingEntry] of Object.entries(existingLock.skills)) {
    const existingVisible = getSkillVisibleName(existingId);
    if (existingVisible.toLowerCase() !== targetLower) {
      continue;
    }

    if (existingId !== qualifiedId) {
      throw new SkillValidationError(
        `Duplicate visible skill name "${visibleName}": already registered as "${existingId}" (source: ${existingEntry.source})`,
      );
    }

    if (!skillSourcesEqual(existingEntry.source, source, platform)) {
      throw new SkillValidationError(
        `Duplicate visible skill name "${visibleName}": "${existingId}" is already registered from a different source (${existingEntry.source})`,
      );
    }
  }
}

export async function stageEntriesToDirectory(
  entries: readonly ScannedSkillEntry[],
  stageDir: string,
): Promise<void> {
  const stageRoot = resolve(stageDir);

  for (const entry of entries) {
    const destPath = resolve(stageRoot, ...entry.relPath.split("/"));
    if (!isPathStrictlyInside(stageRoot, destPath)) {
      throw new SkillValidationError(
        `Unsafe destination path "${entry.relPath}" escaped staging directory`,
        entry.absPath,
      );
    }

    if (entry.kind === "dir") {
      await mkdir(destPath, { recursive: true });
    } else {
      await mkdir(dirname(destPath), { recursive: true });
      await copyFile(entry.absPath, destPath);
      if (!isWindowsPlatform()) {
        const safeMode = entry.executable ? 0o755 : 0o644;
        await chmod(destPath, safeMode);
      }
    }
  }
}

export async function publishImmutableRevision(
  entries: readonly ScannedSkillEntry[],
  expectedIntegrity: string,
  revisionDir: string,
  tmpDir: string,
  stagePrefix = "skill-import-",
  publishOptions?: PublishDirectoryAtomicallyOptions,
): Promise<void> {
  // Check if revision already exists — never mutate an existing immutable revision in place.
  const existingStat = await stat(revisionDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") {
      return null;
    }
    throw err;
  });

  if (existingStat !== null) {
    if (!existingStat.isDirectory()) {
      throw new SkillValidationError(
        `Existing registry revision path is not a directory and will not be overwritten: ${revisionDir}`,
        revisionDir,
      );
    }
    const existingDigest = await computeSkillDirectoryDigest(revisionDir);
    if (existingDigest !== expectedIntegrity) {
      throw new SkillValidationError(
        `Existing immutable registry revision at ${revisionDir} failed integrity verification (expected ${expectedIntegrity}, got ${existingDigest}); refusing to mutate in place`,
        revisionDir,
      );
    }
    return;
  }

  await ensureDirectoryForPublish(tmpDir, publishOptions);
  const stageDir = await mkdtemp(join(tmpDir, stagePrefix));

  try {
    await stageEntriesToDirectory(entries, stageDir);
    const stagedDigest = await computeSkillDirectoryDigest(stageDir);
    if (stagedDigest !== expectedIntegrity) {
      throw new SkillValidationError(
        `Skill directory changed during staging (expected ${expectedIntegrity}, staged ${stagedDigest}); aborting without publishing`,
      );
    }

    await publishDirectoryAtomically(
      stageDir,
      revisionDir,
      async () => {
        const existingDigest = await computeSkillDirectoryDigest(revisionDir);
        if (existingDigest !== expectedIntegrity) {
          throw new SkillValidationError(
            `Existing immutable registry revision at ${revisionDir} failed integrity verification (expected ${expectedIntegrity}, got ${existingDigest}); refusing to mutate in place`,
            revisionDir,
          );
        }
      },
      publishOptions,
    );
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
