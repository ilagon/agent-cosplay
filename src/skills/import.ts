import { resolve } from "node:path";
import { type CosplayPaths, expandUserPath } from "../config/paths.ts";
import {
  getSkillPackageId,
  loadSkillsLock,
  QualifiedSkillIdSchema,
  SkillNamespaceSchema,
  type SkillsLock,
  updateSkillsLock,
} from "./lockfile.ts";
import {
  checkDuplicateVisibleName,
  publishImmutableRevision,
  resolveRegistryRevisionPath,
  skillSourcesEqual,
} from "./publish.ts";
import {
  inspectSkillDirectory,
  SkillValidationError,
} from "./validate.ts";

export { resolveRegistryRevisionPath } from "./publish.ts";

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
  readonly platform?: NodeJS.Platform;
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

  const platform = options.platform ?? process.platform;
  const existingLock = await loadSkillsLock(paths.skillsLockFile);
  checkDuplicateVisibleName(
    qualifiedId,
    visibleName,
    inspection.sourceRealRoot,
    existingLock,
    platform,
  );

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
    skillSourcesEqual(existingEntry.source, inspection.sourceRealRoot, platform);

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

  // Phase 3: update skills.lock.yaml atomically, merging into the lockfile as it is now
  // so a concurrent import/install is never overwritten.
  let wasRegistered = existingEntry !== undefined;
  await updateSkillsLock(paths.skillsLockFile, async (current): Promise<SkillsLock> => {
    checkDuplicateVisibleName(qualifiedId, visibleName, inspection.sourceRealRoot, current);
    wasRegistered = Object.hasOwn(current.skills, qualifiedId);
    if (options.onBeforeLockfileWrite) {
      await options.onBeforeLockfileWrite();
    }
    return {
      schema_version: 1,
      skills: {
        ...current.skills,
        [qualifiedId]: {
          source: inspection.sourceRealRoot,
          revision: inspection.revision,
          integrity: inspection.integrity,
        },
      },
    };
  });

  return {
    status: wasRegistered ? "updated" : "imported",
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
