import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CosplayPaths } from "../config/paths.ts";
import { SkillRefSchema } from "../config/schemas.ts";
import { computeDigestForScannedEntries } from "./digest.ts";
import { resolveRegistryRevisionPath } from "./import.ts";
import {
  getSkillPackageId,
  getSkillVisibleName,
  loadSkillsLock,
  type SkillLockEntry,
  type SkillsLock,
} from "./lockfile.ts";
import {
  scanSkillEntries,
  SkillValidationError,
  validateSkillFrontmatter,
  type ScannedSkillEntry,
} from "./validate.ts";

export type SkillResolutionErrorCode =
  | "INVALID_SKILL_REF"
  | "MISSING_LOCK_ENTRY"
  | "AMBIGUOUS_SHORT_ID"
  | "MISSING_REGISTRY_SKILL"
  | "INVALID_SKILL_ENTRY"
  | "DIGEST_MISMATCH"
  | "VISIBLE_NAME_COLLISION";

export class SkillResolutionError extends Error {
  readonly code: SkillResolutionErrorCode;
  readonly remediation: string;
  readonly skillRef?: string;

  constructor(
    code: SkillResolutionErrorCode,
    message: string,
    remediation: string,
    skillRef?: string,
  ) {
    super(`${message} Remediation: ${remediation}`);
    this.name = "SkillResolutionError";
    this.code = code;
    this.remediation = remediation;
    this.skillRef = skillRef;
  }
}

export type ResolvedSkillOrigin = "profile" | "global" | "global+profile";

export interface ResolvedSkill {
  readonly id: string;
  readonly package: string;
  readonly visibleName: string;
  readonly frontmatterName: string;
  readonly description: string;
  readonly source: string;
  readonly subpath?: string;
  readonly revision: string;
  readonly integrity: string;
  readonly registryPath: string;
  readonly origin: ResolvedSkillOrigin;
  readonly entries: readonly ScannedSkillEntry[];
}

export interface ResolveProfileSkillsInput {
  readonly profileName: string;
  readonly profileSkills: readonly string[];
  readonly globalSkills?: readonly string[];
  readonly paths: CosplayPaths;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function looksLikeGitSource(source: string): boolean {
  return (
    source.startsWith("https://") ||
    source.startsWith("http://") ||
    source.startsWith("ssh://") ||
    source.startsWith("git://") ||
    source.startsWith("file://") ||
    source.startsWith("git@") ||
    source.endsWith(".git")
  );
}

function shellQuoteIfNeeded(value: string): string {
  if (/^[a-zA-Z0-9._/:@=-]+$/.test(value)) {
    return value;
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function buildReinstallCommand(entry: SkillLockEntry): string {
  if (looksLikeGitSource(entry.source)) {
    const parts = ["cosplay skill install", shellQuoteIfNeeded(entry.source)];
    if (entry.subpath) {
      parts.push("--subpath", shellQuoteIfNeeded(entry.subpath));
    }
    parts.push("--rev", entry.revision);
    return parts.join(" ");
  }
  return `cosplay skill import ${shellQuoteIfNeeded(entry.source)}`;
}

function resolveRefAgainstLock(
  ref: string,
  sourceKind: "profile" | "global",
  profileName: string,
  lock: SkillsLock,
  paths: CosplayPaths,
): { readonly qualifiedId: string; readonly entry: SkillLockEntry } {
  const refCheck = SkillRefSchema.safeParse(ref);
  if (!refCheck.success) {
    const remediation =
      sourceKind === "profile"
        ? `remove the invalid reference with "cosplay skill disable ${ref} -p ${profileName}" or edit ${join(paths.profilesDir, profileName, "profile.yaml")}.`
        : `fix or remove the invalid skill reference "${ref}" in ${paths.cosplayFile}.`;
    throw new SkillResolutionError(
      "INVALID_SKILL_REF",
      `Invalid skill reference "${ref}" in ${sourceKind === "profile" ? `profile "${profileName}"` : paths.cosplayFile}.`,
      remediation,
      ref,
    );
  }

  // 1. Exact qualified skill ID
  if (Object.hasOwn(lock.skills, ref)) {
    const entry = lock.skills[ref]!;
    return { qualifiedId: ref, entry };
  }

  // 2. Short ID (single segment) accepted ONLY when unambiguous
  if (!ref.includes("/")) {
    const allIds = Object.keys(lock.skills).sort(compareStrings);
    const exactMatches = allIds.filter((id) => getSkillVisibleName(id) === ref);
    const ciMatches = allIds.filter(
      (id) => getSkillVisibleName(id).toLowerCase() === ref.toLowerCase(),
    );

    if (exactMatches.length > 1 || ciMatches.length > 1) {
      const candidates = exactMatches.length > 1 ? exactMatches : ciMatches;
      const remediation =
        sourceKind === "profile"
          ? `disable the ambiguous short ID ("cosplay skill disable ${ref} -p ${profileName}") and enable a qualified ID (e.g. "cosplay skill enable ${candidates[0]} -p ${profileName}").`
          : `replace "${ref}" in ${paths.cosplayFile} with a qualified skill ID (e.g. "${candidates[0]}").`;
      throw new SkillResolutionError(
        "AMBIGUOUS_SHORT_ID",
        `Ambiguous short skill ID "${ref}" in ${sourceKind === "profile" ? `profile "${profileName}"` : "global cosplay.yaml"}: matches ${candidates.join(", ")}.`,
        remediation,
        ref,
      );
    }

    if (exactMatches.length === 1) {
      const qualifiedId = exactMatches[0]!;
      return { qualifiedId, entry: lock.skills[qualifiedId]! };
    }
  }

  const locationLabel =
    sourceKind === "profile" ? `profile "${profileName}"` : `global config (${paths.cosplayFile})`;
  const remediation =
    sourceKind === "profile"
      ? `install/import the skill ("cosplay skill import <path>" or "cosplay skill install <git-url>"), or remove it with "cosplay skill disable ${ref} -p ${profileName}".`
      : `install/import the skill ("cosplay skill import <path>" or "cosplay skill install <git-url>"), or remove "${ref}" from ${paths.cosplayFile}.`;

  throw new SkillResolutionError(
    "MISSING_LOCK_ENTRY",
    `Skill "${ref}" referenced by ${locationLabel} is missing from ${paths.skillsLockFile}.`,
    remediation,
    ref,
  );
}

async function verifyLockedRegistrySkill(
  qualifiedId: string,
  entry: SkillLockEntry,
  origin: ResolvedSkillOrigin,
  profileName: string,
  paths: CosplayPaths,
): Promise<ResolvedSkill> {
  const reinstallCmd = buildReinstallCommand(entry);
  const registryPath = resolveRegistryRevisionPath(paths.registryDir, qualifiedId, entry.revision);

  let dirStat;
  try {
    dirStat = await stat(registryPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const removeHint =
        origin === "global"
          ? `remove "${qualifiedId}" from ${paths.cosplayFile}`
          : `remove it with "cosplay skill disable ${qualifiedId} -p ${profileName}"`;
      throw new SkillResolutionError(
        "MISSING_REGISTRY_SKILL",
        `Locked skill "${qualifiedId}" (revision ${entry.revision}) is missing from the registry at ${registryPath}.`,
        `reinstall it with "${reinstallCmd}" or ${removeHint}.`,
        qualifiedId,
      );
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new SkillResolutionError(
      "MISSING_REGISTRY_SKILL",
      `Locked skill "${qualifiedId}" at ${registryPath} is not accessible: ${detail}.`,
      `reinstall it with "${reinstallCmd}".`,
      qualifiedId,
    );
  }

  if (!dirStat.isDirectory()) {
    throw new SkillResolutionError(
      "MISSING_REGISTRY_SKILL",
      `Locked skill "${qualifiedId}" registry path is not a directory: ${registryPath}.`,
      `reinstall it with "${reinstallCmd}".`,
      qualifiedId,
    );
  }

  let entries: readonly ScannedSkillEntry[];
  try {
    const scanned = await scanSkillEntries(registryPath);
    entries = scanned.entries;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SkillResolutionError(
      "INVALID_SKILL_ENTRY",
      `Locked skill "${qualifiedId}" at ${registryPath} failed structure validation: ${detail}.`,
      `reinstall it with "${reinstallCmd}".`,
      qualifiedId,
    );
  }

  const skillMdEntry = entries.find((e) => e.relPath === "SKILL.md");
  if (!skillMdEntry || skillMdEntry.kind !== "file") {
    throw new SkillResolutionError(
      "INVALID_SKILL_ENTRY",
      `Locked skill "${qualifiedId}" at ${registryPath} is missing required entry file SKILL.md.`,
      `reinstall it with "${reinstallCmd}".`,
      qualifiedId,
    );
  }

  let frontmatter;
  try {
    const skillMdContent = await readFile(skillMdEntry.absPath, "utf8");
    frontmatter = validateSkillFrontmatter(skillMdContent, skillMdEntry.absPath);
  } catch (err) {
    const detail = err instanceof SkillValidationError || err instanceof Error ? err.message : String(err);
    throw new SkillResolutionError(
      "INVALID_SKILL_ENTRY",
      `Locked skill "${qualifiedId}" has invalid SKILL.md entry file: ${detail}.`,
      `reinstall it with "${reinstallCmd}".`,
      qualifiedId,
    );
  }

  const actualDigest = await computeDigestForScannedEntries(entries);
  if (actualDigest !== entry.integrity) {
    throw new SkillResolutionError(
      "DIGEST_MISMATCH",
      `Integrity digest mismatch for skill "${qualifiedId}" (revision ${entry.revision}) at ${registryPath}: expected ${entry.integrity}, got ${actualDigest}.`,
      `restore an untampered revision with "${reinstallCmd}".`,
      qualifiedId,
    );
  }

  return {
    id: qualifiedId,
    package: getSkillPackageId(qualifiedId),
    visibleName: getSkillVisibleName(qualifiedId),
    frontmatterName: frontmatter.name,
    description: frontmatter.description,
    source: entry.source,
    ...(entry.subpath !== undefined ? { subpath: entry.subpath } : {}),
    revision: entry.revision,
    integrity: entry.integrity,
    registryPath,
    origin,
    entries,
  };
}

export async function resolveProfileSkills(
  input: ResolveProfileSkillsInput,
): Promise<readonly ResolvedSkill[]> {
  const globalRefs = input.globalSkills ?? [];
  const profileRefs = input.profileSkills;

  if (globalRefs.length === 0 && profileRefs.length === 0) {
    return [];
  }

  const lock = await loadSkillsLock(input.paths.skillsLockFile);

  const selected = new Map<
    string,
    { readonly entry: SkillLockEntry; origin: ResolvedSkillOrigin }
  >();

  for (const ref of globalRefs) {
    const { qualifiedId, entry } = resolveRefAgainstLock(
      ref,
      "global",
      input.profileName,
      lock,
      input.paths,
    );
    if (!selected.has(qualifiedId)) {
      selected.set(qualifiedId, { entry, origin: "global" });
    }
  }

  for (const ref of profileRefs) {
    const { qualifiedId, entry } = resolveRefAgainstLock(
      ref,
      "profile",
      input.profileName,
      lock,
      input.paths,
    );
    const existing = selected.get(qualifiedId);
    if (existing) {
      if (existing.origin === "global") {
        existing.origin = "global+profile";
      }
    } else {
      selected.set(qualifiedId, { entry, origin: "profile" });
    }
  }

  const sortedIds = Array.from(selected.keys()).sort(compareStrings);
  const resolvedSkills: ResolvedSkill[] = [];

  for (const id of sortedIds) {
    const item = selected.get(id)!;
    const verified = await verifyLockedRegistrySkill(
      id,
      item.entry,
      item.origin,
      input.profileName,
      input.paths,
    );
    resolvedSkills.push(verified);
  }

  // Check for visible-name collisions (case-insensitive) across both directory visible names
  // and SKILL.md frontmatter names so no two selected skills collide when materialized or discovered.
  const seenVisibleNames = new Map<string, ResolvedSkill>();
  const seenFrontmatterNames = new Map<string, ResolvedSkill>();

  for (const skill of resolvedSkills) {
    const visibleKey = skill.visibleName.toLowerCase();
    const existingVisible = seenVisibleNames.get(visibleKey);
    if (existingVisible && existingVisible.id !== skill.id) {
      const remediation =
        skill.origin === "global"
          ? `remove one of "${existingVisible.id}" or "${skill.id}" from ${input.paths.cosplayFile} or disable "${existingVisible.id}" with "cosplay skill disable ${existingVisible.id} -p ${input.profileName}".`
          : `disable one of the conflicting skills (e.g. "cosplay skill disable ${skill.id} -p ${input.profileName}").`;
      throw new SkillResolutionError(
        "VISIBLE_NAME_COLLISION",
        `Visible skill name collision on "${skill.visibleName}" between "${existingVisible.id}" and "${skill.id}" in profile "${input.profileName}".`,
        remediation,
        skill.id,
      );
    }
    seenVisibleNames.set(visibleKey, skill);

    const fmKey = skill.frontmatterName.toLowerCase();
    const existingFm = seenFrontmatterNames.get(fmKey);
    if (existingFm && existingFm.id !== skill.id) {
      const remediation =
        skill.origin === "global"
          ? `remove one of "${existingFm.id}" or "${skill.id}" from ${input.paths.cosplayFile} or disable "${existingFm.id}" with "cosplay skill disable ${existingFm.id} -p ${input.profileName}".`
          : `disable one of the conflicting skills (e.g. "cosplay skill disable ${skill.id} -p ${input.profileName}").`;
      throw new SkillResolutionError(
        "VISIBLE_NAME_COLLISION",
        `Visible skill name collision on frontmatter name "${skill.frontmatterName}" between "${existingFm.id}" and "${skill.id}" in profile "${input.profileName}".`,
        remediation,
        skill.id,
      );
    }
    seenFrontmatterNames.set(fmKey, skill);
  }

  return resolvedSkills;
}
