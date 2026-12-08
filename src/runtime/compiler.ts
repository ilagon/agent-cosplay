import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  ensureDirectoryForPublish,
  publishDirectoryAtomically,
  type PublishDirectoryAtomicallyOptions,
} from "../config/atomic.ts";
import { ConfigError, type LoadedProfile } from "../config/load.ts";
import { resolveCompiledEnvironmentDir, type CosplayPaths } from "../config/paths.ts";
import { isWindowsPlatform } from "../config/platform.ts";
import type { CosplayConfig } from "../config/schemas.ts";
import { computeSkillDirectoryDigest } from "../skills/digest.ts";
import type { ResolvedSkill, ResolvedSkillOrigin } from "../skills/resolve.ts";
import {
  isPathStrictlyInside,
  scanSkillEntries,
  type ScannedSkillEntry,
} from "../skills/validate.ts";

const COMPILER_FORMAT_VERSION = 1;

export interface InstructionSource {
  readonly kind: "common" | "profile";
  readonly path: string;
  readonly digest: string;
}

export interface MaterializedSkill {
  readonly id: string;
  readonly package: string;
  readonly visibleName: string;
  readonly frontmatterName: string;
  readonly revision: string;
  readonly integrity: string;
  readonly origin: ResolvedSkillOrigin;
  readonly path: string;
}

export interface CompiledEnvironment {
  readonly profileName: string;
  readonly profileSnapshotHash: string;
  readonly harnessId: string;
  readonly harnessVersion: string;
  readonly adapterVersion: string;
  readonly cacheKey: string;
  readonly contentHash: string;
  readonly environmentDir: string;
  readonly metadataFile: string;
  readonly instructionsFile?: string;
  readonly instructionSources: readonly InstructionSource[];
  readonly skillsDir: string;
  readonly skills: readonly MaterializedSkill[];
  readonly cacheHit: boolean;
}

export interface CompileEnvironmentInput {
  readonly paths: CosplayPaths;
  readonly cosplayConfig: CosplayConfig;
  readonly profile: LoadedProfile;
  readonly skills: readonly ResolvedSkill[];
  readonly harnessId: string;
  readonly harnessVersion: string;
  readonly adapterVersion: string;
  readonly publishOptions?: PublishDirectoryAtomicallyOptions;
}

interface LoadedInstructionBlock {
  readonly kind: "common" | "profile";
  readonly path: string;
  readonly content: string;
  readonly digest: string;
}

interface EnvironmentMetadata {
  readonly schema_version: 1;
  readonly compiler_version: number;
  readonly cache_key: string;
  readonly profile_snapshot_hash: string;
  readonly profile: string;
  readonly harness_id: string;
  readonly harness_version: string;
  readonly adapter_version: string;
  readonly instructions_digest: string | null;
  readonly instruction_sources: readonly InstructionSource[];
  readonly skills: readonly {
    readonly id: string;
    readonly visible_name: string;
    readonly frontmatter_name: string;
    readonly revision: string;
    readonly integrity: string;
    readonly origin: ResolvedSkillOrigin;
  }[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Text(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function sha256Buffer(buf: Buffer): string {
  return `sha256:${createHash("sha256").update(buf).digest("hex")}`;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort(compareStrings);
    for (const key of keys) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeValue(v);
      }
    }
    return out;
  }
  return value;
}

function hashCanonical(value: unknown): string {
  return sha256Text(JSON.stringify(canonicalizeValue(value)));
}

function escapeProvenanceAttr(value: string): string {
  return value.replaceAll('"', '\\"').replaceAll("-->", "--\\>");
}

async function loadInstructionBlocks(
  paths: CosplayPaths,
  profile: LoadedProfile,
): Promise<readonly LoadedInstructionBlock[]> {
  const blocks: LoadedInstructionBlock[] = [];

  try {
    const commonRaw = await readFile(paths.commonInstructionsFile, "utf8");
    if (commonRaw.trim().length > 0) {
      const normalized = `${commonRaw.trimEnd()}\n`;
      blocks.push({
        kind: "common",
        path: paths.commonInstructionsFile,
        content: normalized,
        digest: sha256Text(normalized),
      });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ConfigError(
        `Failed to read common instructions ${paths.commonInstructionsFile}: ${detail}`,
        paths.commonInstructionsFile,
      );
    }
  }

  if (
    profile.instructionsContent !== undefined &&
    profile.instructionsContent.trim().length > 0 &&
    profile.instructionsPath !== undefined
  ) {
    const normalized = `${profile.instructionsContent.trimEnd()}\n`;
    blocks.push({
      kind: "profile",
      path: profile.instructionsPath,
      content: normalized,
      digest: sha256Text(normalized),
    });
  }

  return blocks;
}

function renderCompiledInstructions(
  blocks: readonly LoadedInstructionBlock[],
  profileName: string,
): string | undefined {
  if (blocks.length === 0) {
    return undefined;
  }

  const sections = blocks.map((block) => {
    const escapedPath = escapeProvenanceAttr(block.path);
    const header =
      block.kind === "common"
        ? `<!-- cosplay:provenance source="common" path="${escapedPath}" -->`
        : `<!-- cosplay:provenance source="profile" profile="${escapeProvenanceAttr(profileName)}" path="${escapedPath}" -->`;
    return `${header}\n${block.content.trimEnd()}`;
  });

  return `${sections.join("\n\n")}\n`;
}

async function buildCanonicalHarnessesSnapshot(
  profile: LoadedProfile,
): Promise<Record<string, { config_path: string | null; config_digest: string | null }>> {
  const out: Record<string, { config_path: string | null; config_digest: string | null }> = {};
  const harnessIds = Object.keys(profile.harnesses).sort(compareStrings);

  for (const id of harnessIds) {
    const configPath = profile.harnesses[id]?.configPath ?? null;
    let configDigest: string | null = null;
    if (configPath !== null) {
      try {
        const bytes = await readFile(configPath);
        configDigest = sha256Buffer(bytes);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
    }
    out[id] = { config_path: configPath, config_digest: configDigest };
  }

  return out;
}

export function isHardlinkedFileStat(
  srcStat: { readonly ino: number },
  destStat: { readonly ino: number; readonly nlink: number },
): boolean {
  const sameInode = destStat.ino !== 0 && srcStat.ino !== 0 && destStat.ino === srcStat.ino;
  return sameInode || destStat.nlink > 1;
}

export async function copySkillEntriesWithoutHardlinks(
  entries: readonly ScannedSkillEntry[],
  destSkillDir: string,
): Promise<void> {
  const destRoot = resolve(destSkillDir);
  await mkdir(destRoot, { recursive: true });

  for (const entry of entries) {
    const destPath = resolve(destRoot, ...entry.relPath.split("/"));
    if (!isPathStrictlyInside(destRoot, destPath)) {
      throw new Error(
        `Unsafe materialized destination path "${entry.relPath}" escaped skill directory ${destRoot}`,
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

      const [srcStat, destStat] = await Promise.all([lstat(entry.absPath), lstat(destPath)]);
      if (isHardlinkedFileStat(srcStat, destStat)) {
        throw new Error(
          `Materialized file "${destPath}" appears hardlinked to source file "${entry.absPath}"; aborting`,
        );
      }
    }
  }
}

export async function copySkillDirectoryWithoutHardlinks(
  sourceDir: string,
  destDir: string,
): Promise<void> {
  const { entries } = await scanSkillEntries(sourceDir);
  await copySkillEntriesWithoutHardlinks(entries, destDir);
}

async function verifyPublishedEnvironment(
  environmentDir: string,
  expectedMetadata: EnvironmentMetadata,
  expectedInstructionsContent: string | undefined,
  skills: readonly ResolvedSkill[],
): Promise<void> {
  const metadataPath = join(environmentDir, "environment.json");
  let parsedMeta: unknown;
  try {
    parsedMeta = JSON.parse(await readFile(metadataPath, "utf8"));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cached compiled environment at ${environmentDir} is corrupted (invalid environment.json): ${detail}`,
    );
  }

  if (
    parsedMeta === null ||
    typeof parsedMeta !== "object" ||
    (parsedMeta as Record<string, unknown>).cache_key !== expectedMetadata.cache_key ||
    (parsedMeta as Record<string, unknown>).profile_snapshot_hash !==
      expectedMetadata.profile_snapshot_hash
  ) {
    throw new Error(
      `Cached compiled environment at ${environmentDir} failed metadata integrity check (cache key or snapshot mismatch).`,
    );
  }

  const instructionsPath = join(environmentDir, "AGENTS.md");
  if (expectedInstructionsContent !== undefined) {
    let actualInstructions: string;
    try {
      actualInstructions = await readFile(instructionsPath, "utf8");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Cached compiled environment at ${environmentDir} is missing compiled AGENTS.md: ${detail}`,
      );
    }
    if (sha256Text(actualInstructions) !== expectedMetadata.instructions_digest) {
      throw new Error(
        `Cached compiled environment at ${environmentDir} failed AGENTS.md integrity verification.`,
      );
    }
  } else {
    const exists = await stat(instructionsPath)
      .then(() => true)
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          return false;
        }
        throw err;
      });
    if (exists) {
      throw new Error(
        `Cached compiled environment at ${environmentDir} contains unexpected AGENTS.md file.`,
      );
    }
  }

  const skillsDir = join(environmentDir, "skills");
  let actualSkillNames: string[];
  try {
    actualSkillNames = (await readdir(skillsDir)).sort(compareStrings);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cached compiled environment at ${environmentDir} is missing skills directory: ${detail}`,
    );
  }

  const expectedSkillNames = skills.map((s) => s.visibleName).sort(compareStrings);
  if (
    actualSkillNames.length !== expectedSkillNames.length ||
    actualSkillNames.some((name, idx) => name !== expectedSkillNames[idx])
  ) {
    throw new Error(
      `Cached compiled environment at ${environmentDir} has mismatched skill directory entries (expected [${expectedSkillNames.join(", ")}], found [${actualSkillNames.join(", ")}]).`,
    );
  }

  for (const skill of skills) {
    const matDir = join(skillsDir, skill.visibleName);
    const actualDigest = await computeSkillDirectoryDigest(matDir);
    if (actualDigest !== skill.integrity) {
      throw new Error(
        `Cached compiled environment at ${environmentDir} failed integrity verification for skill "${skill.id}" (expected ${skill.integrity}, got ${actualDigest}).`,
      );
    }
  }
}

export async function compileEnvironment(
  input: CompileEnvironmentInput,
): Promise<CompiledEnvironment> {
  const sortedSkills = [...input.skills].sort((a, b) => compareStrings(a.id, b.id));
  const instructionBlocks = await loadInstructionBlocks(input.paths, input.profile);
  const instructionSources: InstructionSource[] = instructionBlocks.map((b) => ({
    kind: b.kind,
    path: b.path,
    digest: b.digest,
  }));

  const compiledInstructions = renderCompiledInstructions(instructionBlocks, input.profile.name);
  const compiledInstructionsDigest =
    compiledInstructions !== undefined ? sha256Text(compiledInstructions) : null;

  const canonicalHarnesses = await buildCanonicalHarnessesSnapshot(input.profile);

  const profileSnapshotHash = hashCanonical({
    schema_version: 1,
    profile: {
      name: input.profile.name,
      description: input.profile.description ?? null,
      default_harness: input.profile.defaultHarness ?? null,
      instructions_path: input.profile.instructionsPath ?? null,
      skills: [...input.profile.skills],
      harnesses: canonicalHarnesses,
    },
    global_skills: [...input.cosplayConfig.skills],
    instructions: instructionSources,
    skills: sortedSkills.map((s) => ({
      id: s.id,
      revision: s.revision,
      integrity: s.integrity,
      origin: s.origin,
    })),
  });

  const cacheKey = hashCanonical({
    compiler_version: COMPILER_FORMAT_VERSION,
    cosplay_config: {
      schema_version: input.cosplayConfig.schema_version,
      default_profile: input.cosplayConfig.default_profile ?? null,
      default_harness: input.cosplayConfig.default_harness ?? null,
      skills: [...input.cosplayConfig.skills],
    },
    profile: {
      name: input.profile.name,
      description: input.profile.description ?? null,
      default_harness: input.profile.defaultHarness ?? null,
      instructions_path: input.profile.instructionsPath ?? null,
      skills: [...input.profile.skills],
      harnesses: canonicalHarnesses,
    },
    profile_snapshot_hash: profileSnapshotHash,
    instructions: instructionSources,
    compiled_instructions_digest: compiledInstructionsDigest,
    skills: sortedSkills.map((s) => ({
      id: s.id,
      visible_name: s.visibleName,
      frontmatter_name: s.frontmatterName,
      revision: s.revision,
      integrity: s.integrity,
      origin: s.origin,
    })),
    harness_id: input.harnessId,
    harness_version: input.harnessVersion,
    adapter_version: input.adapterVersion,
  });

  const contentHash = cacheKey.slice("sha256:".length);
  const environmentDir = resolveCompiledEnvironmentDir(
    input.paths,
    input.profile.name,
    input.harnessId,
    contentHash,
  );
  const metadataFile = join(environmentDir, "environment.json");
  const skillsDir = join(environmentDir, "skills");
  const instructionsFile =
    compiledInstructions !== undefined ? join(environmentDir, "AGENTS.md") : undefined;

  const metadata: EnvironmentMetadata = {
    schema_version: 1,
    compiler_version: COMPILER_FORMAT_VERSION,
    cache_key: cacheKey,
    profile_snapshot_hash: profileSnapshotHash,
    profile: input.profile.name,
    harness_id: input.harnessId,
    harness_version: input.harnessVersion,
    adapter_version: input.adapterVersion,
    instructions_digest: compiledInstructionsDigest,
    instruction_sources: instructionSources,
    skills: sortedSkills.map((s) => ({
      id: s.id,
      visible_name: s.visibleName,
      frontmatter_name: s.frontmatterName,
      revision: s.revision,
      integrity: s.integrity,
      origin: s.origin,
    })),
  };

  const materializedSkills: MaterializedSkill[] = sortedSkills.map((s) => ({
    id: s.id,
    package: s.package,
    visibleName: s.visibleName,
    frontmatterName: s.frontmatterName,
    revision: s.revision,
    integrity: s.integrity,
    origin: s.origin,
    path: join(skillsDir, s.visibleName),
  }));

  const buildResult = (cacheHit: boolean): CompiledEnvironment => ({
    profileName: input.profile.name,
    profileSnapshotHash,
    harnessId: input.harnessId,
    harnessVersion: input.harnessVersion,
    adapterVersion: input.adapterVersion,
    cacheKey,
    contentHash,
    environmentDir,
    metadataFile,
    instructionsFile,
    instructionSources,
    skillsDir,
    skills: materializedSkills,
    cacheHit,
  });

  // Fast path: if already published, verify integrity and reuse without mutating.
  const existingStat = await stat(environmentDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") {
      return null;
    }
    throw err;
  });

  if (existingStat !== null) {
    if (!existingStat.isDirectory()) {
      throw new Error(
        `Compiled environment path exists and is not a directory: ${environmentDir}`,
      );
    }
    await verifyPublishedEnvironment(environmentDir, metadata, compiledInstructions, sortedSkills);
    return buildResult(true);
  }

  // Stage in tmpDir, verify all materialized skill digests, and publish atomically.
  await ensureDirectoryForPublish(input.paths.tmpDir, input.publishOptions);
  const stageDir = await mkdtemp(join(input.paths.tmpDir, "env-compile-"));

  try {
    const stageSkillsDir = join(stageDir, "skills");
    await mkdir(stageSkillsDir, { recursive: true });

    if (compiledInstructions !== undefined) {
      await writeFile(join(stageDir, "AGENTS.md"), compiledInstructions, "utf8");
    }

    for (const skill of sortedSkills) {
      const destSkillDir = join(stageSkillsDir, skill.visibleName);
      if (!isPathStrictlyInside(stageSkillsDir, destSkillDir)) {
        throw new Error(
          `Unsafe visible skill name "${skill.visibleName}" escaped compiled skills directory`,
        );
      }

      await copySkillEntriesWithoutHardlinks(skill.entries, destSkillDir);
      const materializedDigest = await computeSkillDirectoryDigest(destSkillDir);
      if (materializedDigest !== skill.integrity) {
        throw new Error(
          `Materialized copy of skill "${skill.id}" failed digest verification (expected ${skill.integrity}, got ${materializedDigest}); aborting without publishing.`,
        );
      }
    }

    await writeFile(
      join(stageDir, "environment.json"),
      `${JSON.stringify(metadata, null, 2)}\n`,
      "utf8",
    );

    const outcome = await publishDirectoryAtomically(
      stageDir,
      environmentDir,
      () =>
        verifyPublishedEnvironment(
          environmentDir,
          metadata,
          compiledInstructions,
          sortedSkills,
        ),
      input.publishOptions,
    );
    return buildResult(outcome === "reused");
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
