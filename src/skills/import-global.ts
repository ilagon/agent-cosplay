import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CosplayPaths } from "../config/paths.ts";
import { isUncPath, isWindowsDrivePath } from "../config/platform.ts";
import type { LocalSkillPreImportInfo } from "./import.ts";
import { parseGitSkillSource } from "./install.ts";
import {
  getSkillPackageId,
  isValidSkillSegment,
  loadSkillsLock,
  QualifiedSkillIdSchema,
  updateSkillsLock,
  SkillNamespaceSchema,
  type SkillLockEntry,
} from "./lockfile.ts";
import {
  checkDuplicateVisibleName,
  publishImmutableRevision,
  resolveRegistryRevisionPath,
} from "./publish.ts";
import {
  inspectSkillDirectory,
  type SkillDirectoryInspection,
  SkillValidationError,
} from "./validate.ts";
import { compareStrings } from "../util/compare.ts";

export type GlobalImportWarningCode =
  | "SKILL_LOCK_MISSING"
  | "SKILL_LOCK_UNREADABLE"
  | "SKILL_LOCK_INVALID"
  | "SKILL_LOCK_SOURCE_FALLBACK"
  | "UNMANAGED_SKILLS_DIR_MISSING"
  | "NON_SKILL_ENTRY_SKIPPED";

export interface GlobalImportWarning {
  readonly code: GlobalImportWarningCode;
  readonly message: string;
  readonly path?: string;
}

export interface GlobalImportedSkillItem {
  readonly status: "imported" | "updated" | "skipped";
  readonly id: string;
  readonly package: string;
  readonly name: string;
  readonly description: string;
  readonly folder: string;
  readonly folderName: string;
  readonly source: string;
  readonly lockSource?: string;
  readonly revision: string;
  readonly integrity: string;
  readonly registryPath: string;
  readonly executableScripts: readonly string[];
}

export interface GlobalRemovalReportItem {
  readonly folder: string;
  readonly id: string;
  readonly package: string;
  readonly status: "imported" | "updated" | "skipped";
}

export interface ImportGlobalSkillsOptions {
  readonly onBeforeImport?: (items: readonly LocalSkillPreImportInfo[]) => void | Promise<void>;
  readonly onBeforeLockfileWrite?: () => void | Promise<void>;
}

export interface ImportGlobalSkillsResult {
  readonly agentsSkillsDir: string;
  readonly skillLockPath: string;
  readonly skillLockLoaded: boolean;
  readonly skills: readonly GlobalImportedSkillItem[];
  readonly removalReport: readonly GlobalRemovalReportItem[];
  readonly warnings: readonly GlobalImportWarning[];
  readonly summary: {
    readonly total: number;
    readonly imported: number;
    readonly updated: number;
    readonly skipped: number;
  };
}

const SCP_LIKE_GIT_PATTERN = /^([a-zA-Z0-9._-]+)@([a-zA-Z0-9._-]+):([^\s]+)$/;


function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isLocalFilesystemPath(raw: string): boolean {
  if (
    raw === "." ||
    raw === "~" ||
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    raw.startsWith("./") ||
    raw.startsWith(".\\") ||
    raw.startsWith("~/") ||
    raw.startsWith("~\\") ||
    isWindowsDrivePath(raw) ||
    isUncPath(raw)
  ) {
    return true;
  }
  return raw.includes("\\") && raw !== ".." && !raw.startsWith("..\\");
}

function tryMapShorthandPackage(raw: string): string | null {
  if (
    raw.length === 0 ||
    raw.includes("\\") ||
    raw.includes("\0") ||
    raw.startsWith("/") ||
    raw.endsWith("/")
  ) {
    return null;
  }

  const segments = raw.split("/");
  const lastIndex = segments.length - 1;
  const lastSegment = segments[lastIndex] ?? "";
  if (lastSegment.endsWith(".git") && lastSegment.length > 4) {
    segments[lastIndex] = lastSegment.slice(0, -4);
  }

  if (segments.some((seg) => seg.length === 0 || !isValidSkillSegment(seg))) {
    return null;
  }

  const candidate = segments.join("/");
  return SkillNamespaceSchema.safeParse(candidate).success ? candidate : null;
}

function mapSkillLockEntryToPackageId(
  entry: unknown,
  folderName: string,
  skillLockPath: string,
): {
  readonly packageId: string;
  readonly lockSource?: string;
  readonly warning?: GlobalImportWarning;
} {
  if (entry === undefined) {
    return { packageId: "local" };
  }

  if (!isPlainRecord(entry)) {
    return {
      packageId: "local",
      warning: {
        code: "SKILL_LOCK_SOURCE_FALLBACK",
        message: `Lock entry for "${folderName}" in ${skillLockPath} has an unexpected format; falling back to package "local".`,
        path: skillLockPath,
      },
    };
  }

  if (entry.sourceType === "local") {
    return { packageId: "local" };
  }

  const rawSource = typeof entry.source === "string" ? entry.source.trim() : "";
  const rawSourceUrl = typeof entry.sourceUrl === "string" ? entry.sourceUrl.trim() : "";

  if (rawSource.length > 0) {
    if (rawSource.includes("://") || SCP_LIKE_GIT_PATTERN.test(rawSource)) {
      try {
        const parsed = parseGitSkillSource(rawSource);
        return { packageId: parsed.packageId, lockSource: rawSource };
      } catch {
        // Fall through to sourceUrl or warning fallback
      }
    } else if (!isLocalFilesystemPath(rawSource)) {
      const shorthand = tryMapShorthandPackage(rawSource);
      if (shorthand !== null) {
        return { packageId: shorthand, lockSource: rawSource };
      }
    }
  }

  if (rawSourceUrl.length > 0) {
    try {
      const parsed = parseGitSkillSource(rawSourceUrl);
      return {
        packageId: parsed.packageId,
        lockSource: rawSource.length > 0 ? rawSource : rawSourceUrl,
      };
    } catch {
      // Fall through to warning fallback
    }
  }

  if (isLocalFilesystemPath(rawSource)) {
    return { packageId: "local", lockSource: rawSource };
  }

  if (rawSource.length === 0 && isLocalFilesystemPath(rawSourceUrl)) {
    return { packageId: "local", lockSource: rawSourceUrl };
  }

  if (rawSource.length > 0 || rawSourceUrl.length > 0) {
    return {
      packageId: "local",
      warning: {
        code: "SKILL_LOCK_SOURCE_FALLBACK",
        message: `Could not map source "${rawSource || rawSourceUrl}" for "${folderName}" in ${skillLockPath} to a safe package ID; falling back to package "local".`,
        path: skillLockPath,
      },
    };
  }

  return { packageId: "local" };
}

async function readNativeSkillLock(skillLockPath: string): Promise<{
  readonly loaded: boolean;
  readonly skills: Record<string, unknown>;
  readonly warnings: GlobalImportWarning[];
}> {
  let raw: string;
  try {
    raw = await readFile(skillLockPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        loaded: false,
        skills: {},
        warnings: [
          {
            code: "SKILL_LOCK_MISSING",
            message: `Native lock file not found at ${skillLockPath}; assigning imported skills without package metadata to "local".`,
            path: skillLockPath,
          },
        ],
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return {
      loaded: false,
      skills: {},
      warnings: [
        {
          code: "SKILL_LOCK_UNREADABLE",
          message: `Failed to read native lock file ${skillLockPath} (${detail}); falling back to package "local".`,
          path: skillLockPath,
        },
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      loaded: false,
      skills: {},
      warnings: [
        {
          code: "SKILL_LOCK_INVALID",
          message: `Invalid JSON in native lock file ${skillLockPath} (${detail}); falling back to package "local".`,
          path: skillLockPath,
        },
      ],
    };
  }

  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.skills)) {
    return {
      loaded: false,
      skills: {},
      warnings: [
        {
          code: "SKILL_LOCK_INVALID",
          message: `Invalid structure in native lock file ${skillLockPath} (expected an object with a "skills" mapping); falling back to package "local".`,
          path: skillLockPath,
        },
      ],
    };
  }

  return {
    loaded: true,
    skills: parsed.skills,
    warnings: [],
  };
}

interface DiscoveredUnmanagedSkill {
  readonly folderName: string;
  readonly folderPath: string;
}

async function discoverNativeSkillFolders(
  agentsSkillsDir: string,
): Promise<{
  readonly dirExists: boolean;
  readonly folders: readonly DiscoveredUnmanagedSkill[];
  readonly warnings: GlobalImportWarning[];
}> {
  let rootStat;
  try {
    rootStat = await stat(agentsSkillsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        dirExists: false,
        folders: [],
        warnings: [
          {
            code: "UNMANAGED_SKILLS_DIR_MISSING",
            message: `Unmanaged skills directory not found at ${agentsSkillsDir}; nothing to import.`,
            path: agentsSkillsDir,
          },
        ],
      };
    }
    throw err;
  }

  if (!rootStat.isDirectory()) {
    throw new SkillValidationError(
      `Unmanaged skills path is not a directory: ${agentsSkillsDir}`,
      agentsSkillsDir,
    );
  }

  const names = (await readdir(agentsSkillsDir)).sort(compareStrings);
  const folders: DiscoveredUnmanagedSkill[] = [];
  const warnings: GlobalImportWarning[] = [];

  for (const folderName of names) {
    if (folderName.startsWith(".")) {
      continue;
    }

    const folderPath = join(agentsSkillsDir, folderName);
    let entryStat;
    try {
      entryStat = await stat(folderPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
        warnings.push({
          code: "NON_SKILL_ENTRY_SKIPPED",
          message: `Skipped unreadable or broken symlink entry ${folderPath}.`,
          path: folderPath,
        });
        continue;
      }
      throw err;
    }

    if (!entryStat.isDirectory()) {
      warnings.push({
        code: "NON_SKILL_ENTRY_SKIPPED",
        message: `Skipped non-directory entry ${folderPath}.`,
        path: folderPath,
      });
      continue;
    }

    const skillMdPath = join(folderPath, "SKILL.md");
    const hasSkillMd = await lstat(skillMdPath)
      .then(() => true)
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          return false;
        }
        throw err;
      });

    if (!hasSkillMd) {
      warnings.push({
        code: "NON_SKILL_ENTRY_SKIPPED",
        message: `Skipped non-skill directory without SKILL.md: ${folderPath}.`,
        path: folderPath,
      });
      continue;
    }

    folders.push({ folderName, folderPath });
  }

  return { dirExists: true, folders, warnings };
}

interface PreparedGlobalSkill {
  readonly action: "import" | "update" | "skip";
  readonly qualifiedId: string;
  readonly packageId: string;
  readonly visibleName: string;
  readonly folderName: string;
  readonly folderPath: string;
  readonly source: string;
  readonly lockSource?: string;
  readonly revision: string;
  readonly registryPath: string;
  readonly inspection: SkillDirectoryInspection;
}

function buildGlobalImportSummaryAndItems(prepared: readonly PreparedGlobalSkill[]): {
  readonly skills: readonly GlobalImportedSkillItem[];
  readonly removalReport: readonly GlobalRemovalReportItem[];
  readonly summary: ImportGlobalSkillsResult["summary"];
} {
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const skills: GlobalImportedSkillItem[] = [];
  const removalReport: GlobalRemovalReportItem[] = [];

  for (const item of prepared) {
    const status: GlobalImportedSkillItem["status"] =
      item.action === "import"
        ? "imported"
        : item.action === "update"
          ? "updated"
          : "skipped";

    if (status === "imported") {
      imported += 1;
    } else if (status === "updated") {
      updated += 1;
    } else {
      skipped += 1;
    }

    skills.push({
      status,
      id: item.qualifiedId,
      package: item.packageId,
      name: item.visibleName,
      description: item.inspection.frontmatter.description,
      folder: item.folderPath,
      folderName: item.folderName,
      source: item.source,
      ...(item.lockSource !== undefined ? { lockSource: item.lockSource } : {}),
      revision: item.revision,
      integrity: item.inspection.integrity,
      registryPath: item.registryPath,
      executableScripts: item.inspection.executableScripts,
    });

    removalReport.push({
      folder: item.folderPath,
      id: item.qualifiedId,
      package: item.packageId,
      status,
    });
  }

  return {
    skills,
    removalReport,
    summary: {
      total: skills.length,
      imported,
      updated,
      skipped,
    },
  };
}

export async function importGlobalSkills(
  paths: CosplayPaths,
  options: ImportGlobalSkillsOptions = {},
): Promise<ImportGlobalSkillsResult> {
  const agentsSkillsDir = join(paths.homeDir, ".agents", "skills");
  const skillLockPath = join(paths.homeDir, ".agents", ".skill-lock.json");

  const discovery = await discoverNativeSkillFolders(agentsSkillsDir);
  if (!discovery.dirExists) {
    return {
      agentsSkillsDir,
      skillLockPath,
      skillLockLoaded: false,
      skills: [],
      removalReport: [],
      warnings: discovery.warnings,
      summary: { total: 0, imported: 0, updated: 0, skipped: 0 },
    };
  }

  const lockRead = await readNativeSkillLock(skillLockPath);
  const warnings: GlobalImportWarning[] = [...discovery.warnings, ...lockRead.warnings];

  if (discovery.folders.length === 0) {
    return {
      agentsSkillsDir,
      skillLockPath,
      skillLockLoaded: lockRead.loaded,
      skills: [],
      removalReport: [],
      warnings,
      summary: { total: 0, imported: 0, updated: 0, skipped: 0 },
    };
  }

  // Phase 1: purely read-only inspection and validation before any registry/lockfile write.
  const existingLock = await loadSkillsLock(paths.skillsLockFile);
  const seenVisibleInBatch = new Map<string, string>();
  const prepared: PreparedGlobalSkill[] = [];

  for (const folder of discovery.folders) {
    const inspection = await inspectSkillDirectory(folder.folderPath);
    const visibleName = inspection.frontmatter.name;

    const lowerVisible = visibleName.toLowerCase();
    const dupFolder = seenVisibleInBatch.get(lowerVisible);
    if (dupFolder !== undefined) {
      throw new SkillValidationError(
        `Duplicate visible skill name "${visibleName}" in ${agentsSkillsDir} (found in "${dupFolder}" and "${folder.folderName}")`,
        folder.folderPath,
      );
    }
    seenVisibleInBatch.set(lowerVisible, folder.folderName);

    const rawLockEntry = Object.hasOwn(lockRead.skills, folder.folderName)
      ? lockRead.skills[folder.folderName]
      : visibleName !== folder.folderName && Object.hasOwn(lockRead.skills, visibleName)
        ? lockRead.skills[visibleName]
        : undefined;

    const mapped = mapSkillLockEntryToPackageId(rawLockEntry, folder.folderName, skillLockPath);
    if (mapped.warning !== undefined) {
      warnings.push(mapped.warning);
    }

    const qualifiedId = `${mapped.packageId}/${visibleName}`;
    const idCheck = QualifiedSkillIdSchema.safeParse(qualifiedId);
    if (!idCheck.success) {
      throw new SkillValidationError(
        `Invalid qualified skill ID "${qualifiedId}": ${idCheck.error.issues[0]?.message ?? "invalid ID"}`,
        folder.folderPath,
      );
    }

    const packageId = getSkillPackageId(qualifiedId);
    const existingEntry = Object.hasOwn(existingLock.skills, qualifiedId)
      ? existingLock.skills[qualifiedId]
      : undefined;

    if (existingEntry !== undefined && existingEntry.integrity === inspection.integrity) {
      const existingRevisionDir = resolveRegistryRevisionPath(
        paths.registryDir,
        qualifiedId,
        existingEntry.revision,
      );

      prepared.push({
        action: "skip",
        qualifiedId,
        packageId,
        visibleName,
        folderName: folder.folderName,
        folderPath: folder.folderPath,
        source: existingEntry.source,
        ...(mapped.lockSource !== undefined ? { lockSource: mapped.lockSource } : {}),
        revision: existingEntry.revision,
        registryPath: existingRevisionDir,
        inspection,
      });
      continue;
    }

    checkDuplicateVisibleName(qualifiedId, visibleName, inspection.sourceRealRoot, existingLock);
    const revisionDir = resolveRegistryRevisionPath(
      paths.registryDir,
      qualifiedId,
      inspection.revision,
    );

    prepared.push({
      action: existingEntry !== undefined ? "update" : "import",
      qualifiedId,
      packageId,
      visibleName,
      folderName: folder.folderName,
      folderPath: folder.folderPath,
      source: inspection.sourceRealRoot,
      ...(mapped.lockSource !== undefined ? { lockSource: mapped.lockSource } : {}),
      revision: inspection.revision,
      registryPath: revisionDir,
      inspection,
    });
  }

  prepared.sort((a, b) => compareStrings(a.qualifiedId, b.qualifiedId));

  const pendingWrites = prepared.filter((item) => item.action !== "skip");
  if (options.onBeforeImport && pendingWrites.length > 0) {
    const preImportItems: LocalSkillPreImportInfo[] = pendingWrites.map((item) => ({
      id: item.qualifiedId,
      package: item.packageId,
      name: item.visibleName,
      description: item.inspection.frontmatter.description,
      source: item.source,
      revision: item.revision,
      integrity: item.inspection.integrity,
      executableScripts: item.inspection.executableScripts,
    }));
    await options.onBeforeImport(preImportItems);
  }

  // Phase 2: publish immutable registry revisions atomically (and verify integrity of skipped revisions).
  for (const item of prepared) {
    await publishImmutableRevision(
      item.inspection.entries,
      item.inspection.integrity,
      item.registryPath,
      paths.tmpDir,
      "global-skill-stage-",
    );
  }

  // Phase 3: update skills.lock.yaml atomically only if anything changed.
  // Merge into the lockfile as it is now (under the lock) so concurrent commands never lose entries.
  if (pendingWrites.length > 0) {
    await updateSkillsLock(paths.skillsLockFile, async (current) => {
      for (const item of pendingWrites) {
        checkDuplicateVisibleName(
          item.qualifiedId,
          item.visibleName,
          item.inspection.sourceRealRoot,
          current,
        );
      }
      if (options.onBeforeLockfileWrite) {
        await options.onBeforeLockfileWrite();
      }

      const nextSkills: Record<string, SkillLockEntry> = { ...current.skills };
      for (const item of pendingWrites) {
        nextSkills[item.qualifiedId] = {
          source: item.source,
          revision: item.revision,
          integrity: item.inspection.integrity,
        };
      }
      return { schema_version: 1, skills: nextSkills };
    });
  }

  const { skills, removalReport, summary } = buildGlobalImportSummaryAndItems(prepared);

  return {
    agentsSkillsDir,
    skillLockPath,
    skillLockLoaded: lockRead.loaded,
    skills,
    removalReport,
    warnings,
    summary,
  };
}
