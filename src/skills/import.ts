import { chmod, copyFile, mkdir, mkdtemp, rename, rm, stat, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type CosplayPaths, expandUserPath } from "../config/paths.ts";
import { computeSkillDirectoryDigest } from "./digest.ts";
import {
  getSkillPackageId,
  getSkillVisibleName,
  loadSkillsLock,
  QualifiedSkillIdSchema,
  saveSkillsLockAtomic,
  SkillNamespaceSchema,
  type SkillsLock,
} from "./lockfile.ts";
import {
  inspectSkillDirectory,
  isPathStrictlyInside,
  type ScannedSkillEntry,
  SkillValidationError,
} from "./validate.ts";

export interface LocalSkillPreImportInfo {
  readonly id: string;
  readonly package: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly revision: string;
  readonly integrity: string;
  readonly executableScripts: readonly string[];
}

export interface ImportLocalSkillOptions {
  readonly namespace?: string;
  readonly cwd?: string;
  readonly onBeforeImport?: (info: LocalSkillPreImportInfo) => void | Promise<void>;
  readonly onBeforeLockfileWrite?: () => void | Promise<void>;
}

export interface ImportLocalSkillResult {
  readonly status: "imported" | "updated" | "unchanged";
  readonly id: string;
  readonly package: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly revision: string;
  readonly integrity: string;
  readonly registryPath: string;
  readonly executableScripts: readonly string[];
}

export function resolveRegistryRevisionPath(
  registryDir: string,
  qualifiedId: string,
  revision: string,
): string {
  const idCheck = QualifiedSkillIdSchema.safeParse(qualifiedId);
  if (!idCheck.success) {
    throw new SkillValidationError(`Invalid qualified skill ID "${qualifiedId}"`);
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

function checkDuplicateVisibleName(
  qualifiedId: string,
  visibleName: string,
  sourceRealRoot: string,
  existingLock: SkillsLock,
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

    if (existingEntry.source !== sourceRealRoot) {
      throw new SkillValidationError(
        `Duplicate visible skill name "${visibleName}": "${existingId}" is already registered from a different source (${existingEntry.source})`,
      );
    }
  }
}

async function stageEntriesToDirectory(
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
    } else if (entry.kind === "file") {
      await mkdir(dirname(destPath), { recursive: true });
      await copyFile(entry.absPath, destPath);
      const safeMode = entry.executable ? 0o755 : 0o644;
      await chmod(destPath, safeMode);
    } else {
      await mkdir(dirname(destPath), { recursive: true });
      await symlink(entry.linkTarget, destPath);
    }
  }
}

async function publishImmutableRevision(
  entries: readonly ScannedSkillEntry[],
  expectedIntegrity: string,
  revisionDir: string,
  tmpDir: string,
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

  await mkdir(tmpDir, { recursive: true });
  const stageDir = await mkdtemp(join(tmpDir, "skill-import-"));

  try {
    await stageEntriesToDirectory(entries, stageDir);
    const stagedDigest = await computeSkillDirectoryDigest(stageDir);
    if (stagedDigest !== expectedIntegrity) {
      throw new SkillValidationError(
        `Skill directory changed during import (expected ${expectedIntegrity}, staged ${stagedDigest}); aborting without publishing`,
      );
    }

    await mkdir(dirname(revisionDir), { recursive: true });
    try {
      await rename(stageDir, revisionDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EISDIR") {
        // Another concurrent import published the same revision; verify integrity and clean up staging.
        const existingDigest = await computeSkillDirectoryDigest(revisionDir);
        if (existingDigest === expectedIntegrity) {
          await rm(stageDir, { recursive: true, force: true }).catch(() => {});
          return;
        }
      }
      throw err;
    }
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function importLocalSkill(
  rawSourcePath: string,
  paths: CosplayPaths,
  options: ImportLocalSkillOptions = {},
): Promise<ImportLocalSkillResult> {
  if (rawSourcePath.trim().length === 0 || rawSourcePath.includes("\0")) {
    throw new SkillValidationError(`Invalid skill source path "${rawSourcePath}"`);
  }

  const namespace = options.namespace ?? "local";
  const namespaceCheck = SkillNamespaceSchema.safeParse(namespace);
  if (!namespaceCheck.success) {
    throw new SkillValidationError(
      `Invalid skill namespace "${namespace}": ${namespaceCheck.error.issues[0]?.message ?? "invalid namespace"}`,
    );
  }

  const expanded = expandUserPath(rawSourcePath, paths.homeDir);
  const resolvedSource = resolve(options.cwd ?? process.cwd(), expanded);

  // Phase 1: purely read-only inspection, security validation, and digest calculation.
  const inspection = await inspectSkillDirectory(resolvedSource);
  const visibleName = inspection.frontmatter.name;
  const qualifiedId = `${namespace}/${visibleName}`;

  const idCheck = QualifiedSkillIdSchema.safeParse(qualifiedId);
  if (!idCheck.success) {
    throw new SkillValidationError(
      `Invalid qualified skill ID "${qualifiedId}": ${idCheck.error.issues[0]?.message ?? "invalid ID"}`,
    );
  }

  const revisionDir = resolveRegistryRevisionPath(
    paths.registryDir,
    qualifiedId,
    inspection.revision,
  );

  const existingLock = await loadSkillsLock(paths.skillsLockFile);
  checkDuplicateVisibleName(qualifiedId, visibleName, inspection.sourceRealRoot, existingLock);

  const preImportInfo: LocalSkillPreImportInfo = {
    id: qualifiedId,
    package: getSkillPackageId(qualifiedId),
    name: visibleName,
    description: inspection.frontmatter.description,
    source: inspection.sourceRealRoot,
    revision: inspection.revision,
    integrity: inspection.integrity,
    executableScripts: inspection.executableScripts,
  };

  // Report pre-import info (including executable scripts) strictly BEFORE any write.
  if (options.onBeforeImport) {
    await options.onBeforeImport(preImportInfo);
  }

  const existingEntry = existingLock.skills[qualifiedId];
  const isAlreadyPinnedSameDigest =
    existingEntry !== undefined &&
    existingEntry.revision === inspection.revision &&
    existingEntry.integrity === inspection.integrity &&
    existingEntry.source === inspection.sourceRealRoot;

  // Phase 2: publish immutable revision atomically (or verify existing immutable revision).
  await publishImmutableRevision(
    inspection.entries,
    inspection.integrity,
    revisionDir,
    paths.tmpDir,
  );

  if (isAlreadyPinnedSameDigest) {
    return {
      status: "unchanged",
      id: qualifiedId,
      package: preImportInfo.package,
      name: visibleName,
      description: inspection.frontmatter.description,
      source: inspection.sourceRealRoot,
      revision: inspection.revision,
      integrity: inspection.integrity,
      registryPath: revisionDir,
      executableScripts: inspection.executableScripts,
    };
  }

  // Phase 3: update skills.lock.yaml atomically.
  if (options.onBeforeLockfileWrite) {
    await options.onBeforeLockfileWrite();
  }

  const nextLock: SkillsLock = {
    schema_version: 1,
    skills: {
      ...existingLock.skills,
      [qualifiedId]: {
        source: inspection.sourceRealRoot,
        revision: inspection.revision,
        integrity: inspection.integrity,
      },
    },
  };

  await saveSkillsLockAtomic(paths.skillsLockFile, nextLock);

  return {
    status: existingEntry ? "updated" : "imported",
    id: qualifiedId,
    package: preImportInfo.package,
    name: visibleName,
    description: inspection.frontmatter.description,
    source: inspection.sourceRealRoot,
    revision: inspection.revision,
    integrity: inspection.integrity,
    registryPath: revisionDir,
    executableScripts: inspection.executableScripts,
  };
}
