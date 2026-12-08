import { stat } from "node:fs/promises";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { atomicWriteFile } from "../config/atomic.ts";
import { withFileLock } from "../config/file-lock.ts";
import { ConfigError, loadYamlWithSchema } from "../config/load.ts";
import type { CosplayPaths } from "../config/paths.ts";
import {
  type ProfileConfig,
  ProfileConfigSchema,
  ProfileNameSchema,
  SkillRefSchema,
} from "../config/schemas.ts";
import {
  getSkillPackageId,
  getSkillVisibleName,
  loadSkillsLock,
  type SkillsLock,
} from "./lockfile.ts";
import { compareStrings } from "../util/compare.ts";

export type SkillTargetResolutionKind = "skill" | "package" | "short_name" | "literal";

export interface EnableSkillResult {
  readonly action: "enable";
  readonly status: "enabled" | "unchanged";
  readonly profile: string;
  readonly profileFile: string;
  readonly target: string;
  readonly resolvedKind: Exclude<SkillTargetResolutionKind, "literal">;
  readonly resolvedIds: readonly string[];
  readonly added: readonly string[];
  readonly skills: readonly string[];
}

export interface DisableSkillResult {
  readonly action: "disable";
  readonly status: "disabled" | "unchanged";
  readonly profile: string;
  readonly profileFile: string;
  readonly target: string;
  readonly resolvedKind: SkillTargetResolutionKind;
  readonly resolvedIds: readonly string[];
  readonly removed: readonly string[];
  readonly skills: readonly string[];
}

export class SkillSelectionError extends Error {
  readonly code: string;
  readonly remediation?: string;

  constructor(code: string, message: string, remediation?: string) {
    super(remediation ? `${message} Remediation: ${remediation}` : message);
    this.name = "SkillSelectionError";
    this.code = code;
    this.remediation = remediation;
  }
}


function validateSkillTarget(target: string): void {
  const check = SkillRefSchema.safeParse(target);
  if (!check.success) {
    throw new SkillSelectionError(
      "INVALID_SKILL_REF",
      `Invalid skill identifier "${target}": ${check.error.issues[0]?.message ?? "invalid identifier"}.`,
    );
  }
}

async function loadEditableProfile(
  profileName: string,
  paths: CosplayPaths,
): Promise<{ readonly profileFile: string; readonly config: ProfileConfig }> {
  const nameCheck = ProfileNameSchema.safeParse(profileName);
  if (!nameCheck.success) {
    throw new ConfigError(
      `Invalid profile name "${profileName}": ${nameCheck.error.issues[0]?.message ?? "invalid profile name"}`,
      paths.profilesDir,
      "profile",
    );
  }

  const profileFile = join(paths.profilesDir, profileName, "profile.yaml");
  try {
    const info = await stat(profileFile);
    if (!info.isFile()) {
      throw new ConfigError(
        `Profile configuration path is not a file: ${profileFile}`,
        profileFile,
        "profile",
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SkillSelectionError(
        "PROFILE_NOT_FOUND",
        `Profile "${profileName}" does not exist.`,
        `create it first with "cosplay profile create ${profileName}".`,
      );
    }
    throw err;
  }

  const config = await loadYamlWithSchema(profileFile, ProfileConfigSchema);
  if (config.name !== profileName) {
    throw new ConfigError(
      `Invalid configuration in ${profileFile}: field "name" ("${config.name}") does not match profile directory "${profileName}"`,
      profileFile,
      "name",
    );
  }

  return { profileFile, config };
}

function serializeProfileConfig(config: ProfileConfig): string {
  const doc: Record<string, unknown> = {
    schema_version: 1,
    name: config.name,
  };
  if (config.description !== undefined) {
    doc.description = config.description;
  }
  if (config.default_harness !== undefined) {
    doc.default_harness = config.default_harness;
  }
  if (config.instructions !== undefined) {
    doc.instructions = config.instructions;
  }
  doc.skills = [...config.skills];
  if (config.harnesses !== undefined) {
    doc.harnesses = config.harnesses;
  }
  return stringifyYaml(doc);
}

interface ResolvedLockTarget {
  readonly kind: "skill" | "package" | "short_name";
  readonly ids: readonly string[];
}

function resolveTargetInLock(
  target: string,
  lock: SkillsLock,
  action: "enable" | "disable",
  profileName: string,
): ResolvedLockTarget | null {
  const allIds = Object.keys(lock.skills).sort(compareStrings);

  // 1. Exact qualified skill ID
  if (Object.hasOwn(lock.skills, target)) {
    return { kind: "skill", ids: [target] };
  }

  // 2. Exact skill package ID (all qualified IDs whose package equals target)
  const packageMembers = allIds.filter((id) => getSkillPackageId(id) === target);
  if (packageMembers.length > 0) {
    return { kind: "package", ids: packageMembers };
  }

  // 3. Unambiguous short name (single-segment visible name)
  if (!target.includes("/")) {
    const exactShortMatches = allIds.filter((id) => getSkillVisibleName(id) === target);
    const ciShortMatches = allIds.filter(
      (id) => getSkillVisibleName(id).toLowerCase() === target.toLowerCase(),
    );

    if (exactShortMatches.length > 1) {
      throw new SkillSelectionError(
        "AMBIGUOUS_SHORT_ID",
        `Ambiguous short skill ID "${target}": matches ${exactShortMatches.join(", ")}.`,
        `specify a qualified skill ID, e.g. "cosplay skill ${action} ${exactShortMatches[0]} -p ${profileName}".`,
      );
    }

    if (exactShortMatches.length === 1) {
      if (ciShortMatches.length > 1) {
        throw new SkillSelectionError(
          "AMBIGUOUS_SHORT_ID",
          `Ambiguous short skill ID "${target}": matches ${ciShortMatches.join(", ")} (case-insensitive collision).`,
          `specify a qualified skill ID, e.g. "cosplay skill ${action} ${exactShortMatches[0]} -p ${profileName}".`,
        );
      }
      return { kind: "short_name", ids: [exactShortMatches[0]!] };
    }

    if (ciShortMatches.length > 1) {
      throw new SkillSelectionError(
        "AMBIGUOUS_SHORT_ID",
        `Ambiguous short skill ID "${target}": matches ${ciShortMatches.join(", ")}.`,
        `specify a qualified skill ID, e.g. "cosplay skill ${action} ${ciShortMatches[0]} -p ${profileName}".`,
      );
    }
  }

  return null;
}

function buildShortNameLookup(lock: SkillsLock): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const id of Object.keys(lock.skills).sort(compareStrings)) {
    const visible = getSkillVisibleName(id);
    const list = map.get(visible);
    if (list) {
      list.push(id);
    } else {
      map.set(visible, [id]);
    }
  }
  return map;
}

function resolveExistingEntryToQualifiedId(
  ref: string,
  lock: SkillsLock,
  shortLookup: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  if (Object.hasOwn(lock.skills, ref)) {
    return ref;
  }
  if (!ref.includes("/")) {
    const candidates = shortLookup.get(ref);
    if (candidates && candidates.length === 1) {
      return candidates[0];
    }
  }
  return undefined;
}

export async function enableSkill(
  skillRef: string,
  profileName: string,
  paths: CosplayPaths,
): Promise<EnableSkillResult> {
  validateSkillTarget(skillRef);
  // Validate the name and existence before locking so a bad name never creates a directory.
  const { profileFile: lockedFile } = await loadEditableProfile(profileName, paths);
  return withFileLock(lockedFile, () => enableSkillLocked(skillRef, profileName, paths));
}

async function enableSkillLocked(
  skillRef: string,
  profileName: string,
  paths: CosplayPaths,
): Promise<EnableSkillResult> {
  const { profileFile, config } = await loadEditableProfile(profileName, paths);
  const lock = await loadSkillsLock(paths.skillsLockFile);

  const resolved = resolveTargetInLock(skillRef, lock, "enable", profileName);
  if (!resolved) {
    throw new SkillSelectionError(
      "SKILL_NOT_INSTALLED",
      `Skill or package "${skillRef}" is not installed in ${paths.skillsLockFile}.`,
      `import or install it first (e.g. "cosplay skill import <path>" or "cosplay skill install <git-url>").`,
    );
  }

  const shortLookup = buildShortNameLookup(lock);
  const existingQualified = new Set<string>();
  for (const ref of config.skills) {
    const q = resolveExistingEntryToQualifiedId(ref, lock, shortLookup);
    if (q !== undefined) {
      existingQualified.add(q);
    }
  }

  const added: string[] = [];
  const nextSkills = [...config.skills];
  for (const id of resolved.ids) {
    if (!existingQualified.has(id) && !nextSkills.includes(id)) {
      nextSkills.push(id);
      added.push(id);
    }
  }

  if (added.length > 0) {
    const nextConfig: ProfileConfig = {
      ...config,
      skills: nextSkills,
    };
    await atomicWriteFile(profileFile, serializeProfileConfig(nextConfig));
  }

  return {
    action: "enable",
    status: added.length > 0 ? "enabled" : "unchanged",
    profile: profileName,
    profileFile,
    target: skillRef,
    resolvedKind: resolved.kind,
    resolvedIds: resolved.ids,
    added,
    skills: nextSkills,
  };
}

export async function disableSkill(
  skillRef: string,
  profileName: string,
  paths: CosplayPaths,
): Promise<DisableSkillResult> {
  validateSkillTarget(skillRef);
  const { profileFile: lockedFile } = await loadEditableProfile(profileName, paths);
  return withFileLock(lockedFile, () => disableSkillLocked(skillRef, profileName, paths));
}

async function disableSkillLocked(
  skillRef: string,
  profileName: string,
  paths: CosplayPaths,
): Promise<DisableSkillResult> {
  const { profileFile, config } = await loadEditableProfile(profileName, paths);
  const lock = await loadSkillsLock(paths.skillsLockFile);

  // If the literal reference is present in profile.yaml and cannot be unambiguously resolved
  // (e.g. missing from lockfile or now ambiguous), allow removing that literal ref directly
  // so remediation commands always work cleanly.
  let resolved: ResolvedLockTarget | null = null;
  let resolutionError: unknown = null;
  try {
    resolved = resolveTargetInLock(skillRef, lock, "disable", profileName);
  } catch (err) {
    resolutionError = err;
  }

  if (resolved === null) {
    if (config.skills.includes(skillRef)) {
      const nextSkills = config.skills.filter((ref) => ref !== skillRef);
      const nextConfig: ProfileConfig = {
        ...config,
        skills: nextSkills,
      };
      await atomicWriteFile(profileFile, serializeProfileConfig(nextConfig));
      return {
        action: "disable",
        status: "disabled",
        profile: profileName,
        profileFile,
        target: skillRef,
        resolvedKind: "literal",
        resolvedIds: [skillRef],
        removed: [skillRef],
        skills: nextSkills,
      };
    }

    if (resolutionError !== null) {
      throw resolutionError;
    }

    throw new SkillSelectionError(
      "SKILL_NOT_FOUND",
      `Skill or package "${skillRef}" is not installed in ${paths.skillsLockFile} and not listed in profile "${profileName}".`,
      `run "cosplay skill list --profile ${profileName}" to see enabled skills.`,
    );
  }

  const targetIds = new Set(resolved.ids);
  const shortLookup = buildShortNameLookup(lock);
  const removed: string[] = [];
  const nextSkills: string[] = [];

  for (const ref of config.skills) {
    const mapped = resolveExistingEntryToQualifiedId(ref, lock, shortLookup);
    if (targetIds.has(ref) || (mapped !== undefined && targetIds.has(mapped))) {
      removed.push(mapped ?? ref);
    } else {
      nextSkills.push(ref);
    }
  }

  const uniqueRemoved = Array.from(new Set(removed)).sort(compareStrings);

  if (uniqueRemoved.length > 0) {
    const nextConfig: ProfileConfig = {
      ...config,
      skills: nextSkills,
    };
    await atomicWriteFile(profileFile, serializeProfileConfig(nextConfig));
  }

  return {
    action: "disable",
    status: uniqueRemoved.length > 0 ? "disabled" : "unchanged",
    profile: profileName,
    profileFile,
    target: skillRef,
    resolvedKind: resolved.kind,
    resolvedIds: resolved.ids,
    removed: uniqueRemoved,
    skills: nextSkills,
  };
}
