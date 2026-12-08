import { readFile, stat } from "node:fs/promises";
import { computeDigestForScannedEntries } from "./digest.ts";
import type { SkillLockEntry } from "./lockfile.ts";
import { resolveRegistryRevisionPath } from "./publish.ts";
import {
  scanSkillEntries,
  type ScannedSkillEntry,
  type SkillFrontmatter,
  validateSkillFrontmatter,
} from "./validate.ts";

export type RegistrySkillProblem =
  | { readonly kind: "not-found" }
  | { readonly kind: "inaccessible"; readonly detail: string }
  | { readonly kind: "not-directory" }
  | { readonly kind: "invalid-structure"; readonly detail: string }
  | { readonly kind: "missing-skill-md" }
  | { readonly kind: "invalid-frontmatter"; readonly detail: string }
  | { readonly kind: "digest-mismatch"; readonly actualDigest: string };

export type RegistrySkillCheck =
  | {
      readonly ok: true;
      readonly registryPath: string;
      readonly entries: readonly ScannedSkillEntry[];
      readonly frontmatter: SkillFrontmatter;
    }
  | { readonly ok: false; readonly registryPath: string; readonly problem: RegistrySkillProblem };

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Verifies a locked skill's immutable registry revision: present, a directory, structurally
 * valid, with a valid SKILL.md, and matching the locked digest. Launch resolution and doctor
 * both use this and only differ in how they word a problem.
 */
export async function checkRegistrySkill(
  qualifiedId: string,
  entry: SkillLockEntry,
  registryDir: string,
): Promise<RegistrySkillCheck> {
  const registryPath = resolveRegistryRevisionPath(registryDir, qualifiedId, entry.revision);
  const fail = (problem: RegistrySkillProblem): RegistrySkillCheck => ({
    ok: false,
    registryPath,
    problem,
  });

  let isDirectory: boolean;
  try {
    isDirectory = (await stat(registryPath)).isDirectory();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? fail({ kind: "not-found" })
      : fail({ kind: "inaccessible", detail: errorDetail(err) });
  }
  if (!isDirectory) {
    return fail({ kind: "not-directory" });
  }

  let entries: readonly ScannedSkillEntry[];
  try {
    entries = (await scanSkillEntries(registryPath)).entries;
  } catch (err) {
    return fail({ kind: "invalid-structure", detail: errorDetail(err) });
  }

  const skillMd = entries.find((e) => e.relPath === "SKILL.md");
  if (!skillMd || skillMd.kind !== "file") {
    return fail({ kind: "missing-skill-md" });
  }

  let frontmatter: SkillFrontmatter;
  try {
    frontmatter = validateSkillFrontmatter(await readFile(skillMd.absPath, "utf8"), skillMd.absPath);
  } catch (err) {
    return fail({ kind: "invalid-frontmatter", detail: errorDetail(err) });
  }

  const actualDigest = await computeDigestForScannedEntries(entries);
  if (actualDigest !== entry.integrity) {
    return fail({ kind: "digest-mismatch", actualDigest });
  }

  return { ok: true, registryPath, entries, frontmatter };
}
