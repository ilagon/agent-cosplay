import { stat } from "node:fs/promises";
import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { atomicWriteFile } from "../config/atomic.ts";
import { withFileLock } from "../config/file-lock.ts";
import { loadYamlWithSchema } from "../config/load.ts";
import { SKILL_VISIBLE_NAME_PATTERN } from "./validate.ts";
import { compareStrings } from "../util/compare.ts";

const REVISION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const INTEGRITY_PATTERN = /^sha256:[a-f0-9]{64}$/;

export function isValidSkillSegment(segment: string): boolean {
  return SKILL_VISIBLE_NAME_PATTERN.test(segment) && !segment.includes("..");
}

export const SkillNamespaceSchema = z
  .string()
  .min(1, "must not be empty")
  .refine((value) => {
    if (value.includes("\\") || value.startsWith("/") || value.endsWith("/")) {
      return false;
    }
    const segments = value.split("/");
    return segments.length >= 1 && segments.every(isValidSkillSegment);
  }, "must be a valid skill namespace without path traversal");

export const QualifiedSkillIdSchema = z
  .string()
  .min(1, "must not be empty")
  .refine((value) => {
    if (value.includes("\\") || value.startsWith("/") || value.endsWith("/")) {
      return false;
    }
    const segments = value.split("/");
    return segments.length >= 2 && segments.every(isValidSkillSegment);
  }, "must be a valid qualified skill ID (<namespace>/<skill>) without path traversal");

const SafeSubpathSchema = z
  .string()
  .min(1, "must not be empty")
  .refine((value) => {
    if (value.includes("\\") || value.startsWith("/") || value.endsWith("/") || value.includes("\0")) {
      return false;
    }
    const segments = value.split("/");
    return segments.every((s) => s.length > 0 && s !== "." && s !== "..");
  }, "must be a safe relative subpath without path traversal");

export const SkillLockEntrySchema = z.strictObject({
  source: z.string().min(1, "must not be empty"),
  subpath: SafeSubpathSchema.optional(),
  revision: z
    .string()
    .min(1, "must not be empty")
    .refine(
      (value) => REVISION_PATTERN.test(value) && !value.includes(".."),
      "must be a valid revision identifier without path traversal",
    ),
  integrity: z
    .string()
    .regex(INTEGRITY_PATTERN, "must be a sha256:<64-lowercase-hex> digest"),
});

export type SkillLockEntry = z.infer<typeof SkillLockEntrySchema>;

export const SkillsLockSchema = z.strictObject({
  schema_version: z.literal(1),
  skills: z.record(QualifiedSkillIdSchema, SkillLockEntrySchema).default({}),
});

export type SkillsLock = z.infer<typeof SkillsLockSchema>;

export function getSkillPackageId(qualifiedId: string): string {
  const lastSlash = qualifiedId.lastIndexOf("/");
  if (lastSlash <= 0) {
    throw new Error(`Expected qualified skill ID, got "${qualifiedId}"`);
  }
  return qualifiedId.slice(0, lastSlash);
}

export function getSkillVisibleName(qualifiedId: string): string {
  const lastSlash = qualifiedId.lastIndexOf("/");
  if (lastSlash === -1) {
    return qualifiedId;
  }
  return qualifiedId.slice(lastSlash + 1);
}

export async function loadSkillsLock(lockPath: string): Promise<SkillsLock> {
  try {
    await stat(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { schema_version: 1, skills: {} };
    }
    throw err;
  }

  return loadYamlWithSchema(lockPath, SkillsLockSchema);
}

export async function saveSkillsLockAtomic(lockPath: string, lock: SkillsLock): Promise<void> {
  const validated = SkillsLockSchema.parse(lock);
  const sortedSkills: Record<string, SkillLockEntry> = {};
  const sortedIds = Object.keys(validated.skills).sort(compareStrings);

  for (const id of sortedIds) {
    const entry = validated.skills[id];
    if (entry !== undefined) {
      sortedSkills[id] = entry;
    }
  }

  const normalized: SkillsLock = {
    schema_version: 1,
    skills: sortedSkills,
  };

  const yamlText = stringifyYaml(normalized);
  await atomicWriteFile(lockPath, yamlText);
}

/**
 * Locked read-modify-write of skills.lock.yaml. `mutate` receives the lockfile as it
 * is on disk *now* (not an earlier snapshot) and returns the next lockfile, or null to
 * leave it untouched. Concurrent cosplay commands therefore never drop each other's entries.
 */
export async function updateSkillsLock(
  lockPath: string,
  mutate: (current: SkillsLock) => SkillsLock | null | Promise<SkillsLock | null>,
): Promise<SkillsLock> {
  return withFileLock(lockPath, async () => {
    const current = await loadSkillsLock(lockPath);
    const next = await mutate(current);
    if (next === null) {
      return current;
    }
    await saveSkillsLockAtomic(lockPath, next);
    return next;
  });
}
