import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError, loadYamlWithSchema } from "../config/load.ts";
import type { CosplayPaths } from "../config/paths.ts";
import {
  type ProfileConfig,
  ProfileConfigSchema,
  ProfileNameSchema,
} from "../config/schemas.ts";
import { getSkillPackageId, getSkillVisibleName, loadSkillsLock } from "./lockfile.ts";

export interface SkillListItem {
  readonly id: string;
  readonly package: string;
  readonly name: string;
  readonly source: string;
  readonly subpath?: string;
  readonly revision: string;
  readonly integrity: string;
  readonly profiles: readonly string[];
}

export interface ListSkillsOptions {
  readonly profile?: string;
}

export interface ListSkillsResult {
  readonly profile?: string;
  readonly skills: readonly SkillListItem[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function loadAllProfileConfigs(paths: CosplayPaths): Promise<Map<string, ProfileConfig>> {
  const result = new Map<string, ProfileConfig>();

  let entries;
  try {
    entries = await readdir(paths.profilesDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return result;
    }
    throw err;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const nameCheck = ProfileNameSchema.safeParse(entry.name);
    if (!nameCheck.success) {
      continue;
    }

    const profileFile = join(paths.profilesDir, entry.name, "profile.yaml");
    const fileExists = await stat(profileFile)
      .then((st) => st.isFile())
      .catch(() => false);
    if (!fileExists) {
      continue;
    }

    const parsed = await loadYamlWithSchema(profileFile, ProfileConfigSchema);
    if (parsed.name !== entry.name) {
      throw new ConfigError(
        `Invalid configuration in ${profileFile}: field "name" ("${parsed.name}") does not match profile directory "${entry.name}"`,
        profileFile,
        "name",
      );
    }
    result.set(parsed.name, parsed);
  }

  return result;
}

function buildShortNameLookup(qualifiedIds: readonly string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const id of qualifiedIds) {
    const shortName = getSkillVisibleName(id);
    const list = map.get(shortName);
    if (list) {
      list.push(id);
    } else {
      map.set(shortName, [id]);
    }
  }
  return map;
}

function resolveRefToSkillId(
  ref: string,
  allIds: ReadonlySet<string>,
  shortNameLookup: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  if (allIds.has(ref)) {
    return ref;
  }
  if (!ref.includes("/")) {
    const candidates = shortNameLookup.get(ref);
    if (candidates && candidates.length === 1) {
      return candidates[0];
    }
  }
  return undefined;
}

export async function listSkills(
  paths: CosplayPaths,
  options: ListSkillsOptions = {},
): Promise<ListSkillsResult> {
  if (options.profile !== undefined) {
    const check = ProfileNameSchema.safeParse(options.profile);
    if (!check.success) {
      throw new ConfigError(
        `Invalid profile name "${options.profile}": ${check.error.issues[0]?.message ?? "invalid profile name"}`,
        paths.profilesDir,
        "profile",
      );
    }
  }

  const lock = await loadSkillsLock(paths.skillsLockFile);
  const profiles = await loadAllProfileConfigs(paths);

  if (options.profile !== undefined && !profiles.has(options.profile)) {
    throw new ConfigError(
      `Profile "${options.profile}" not found in ${paths.profilesDir}`,
      join(paths.profilesDir, options.profile, "profile.yaml"),
      "profile",
    );
  }

  const qualifiedIds = Object.keys(lock.skills).sort(compareStrings);
  const idSet = new Set(qualifiedIds);
  const shortNameLookup = buildShortNameLookup(qualifiedIds);

  const usageBySkill = new Map<string, Set<string>>();
  for (const id of qualifiedIds) {
    usageBySkill.set(id, new Set());
  }

  for (const [profileName, profileConfig] of profiles.entries()) {
    for (const ref of profileConfig.skills) {
      const matchedId = resolveRefToSkillId(ref, idSet, shortNameLookup);
      if (matchedId !== undefined) {
        usageBySkill.get(matchedId)?.add(profileName);
      }
    }
  }

  const items: SkillListItem[] = [];
  for (const id of qualifiedIds) {
    const entry = lock.skills[id];
    if (!entry) {
      continue;
    }
    const usedBy = Array.from(usageBySkill.get(id) ?? []).sort(compareStrings);
    if (options.profile !== undefined && !usedBy.includes(options.profile)) {
      continue;
    }

    const item: SkillListItem = {
      id,
      package: getSkillPackageId(id),
      name: getSkillVisibleName(id),
      source: entry.source,
      ...(entry.subpath !== undefined ? { subpath: entry.subpath } : {}),
      revision: entry.revision,
      integrity: entry.integrity,
      profiles: usedBy,
    };
    items.push(item);
  }

  return options.profile !== undefined
    ? { profile: options.profile, skills: items }
    : { skills: items };
}
