import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ConfigError, loadCosplayConfig, loadProfile, type LoadedProfile } from "../config/load.ts";
import { resolveCosplayPaths, resolveRelativeToFile, type CosplayPaths } from "../config/paths.ts";
import { normalizePathForComparison, pathsEqual } from "../config/platform.ts";
import { ProfileNameSchema, SkillRefSchema, type CosplayConfig } from "../config/schemas.ts";
import {
  buildRedactedEnvSummary,
  redactValue,
  type RedactedEnvSummary,
} from "../diagnostics/redaction.ts";
import {
  formatPlatformDisplayName,
  resolvePlatformVerification,
  type AmbientSource,
  type Capabilities,
  type Diagnostic,
  type HarnessAdapter,
  type HarnessInstallation,
  type PlatformVerification,
} from "../harnesses/adapter.ts";
import { getSupportedHarnessIds, listHarnessAdapters } from "../harnesses/registry.ts";
import { loadProjectsConfig, type ProjectsConfig } from "../projects/registry.ts";
import { computeDigestForScannedEntries } from "../skills/digest.ts";
import { resolveRegistryRevisionPath } from "../skills/import.ts";
import {
  getSkillVisibleName,
  loadSkillsLock,
  type SkillLockEntry,
  type SkillsLock,
} from "../skills/lockfile.ts";
import { resolveProfileSkills, SkillResolutionError } from "../skills/resolve.ts";
import { scanSkillEntries, validateSkillFrontmatter } from "../skills/validate.ts";
import type { EnvMap } from "../types.ts";
import { classifyIsolationStatus, type IsolationStatus } from "./inspect.ts";

export type DoctorScope = "config" | "projects" | "profiles" | "skills" | "harnesses";

export interface DoctorDiagnostic extends Diagnostic {
  readonly scope: DoctorScope;
  readonly subject?: string;
}

export interface DoctorProjectCheck {
  readonly alias: string;
  readonly path: string;
  readonly resolvedPath: string;
  readonly exists: boolean;
  readonly defaultProfile?: string;
  readonly defaultHarness?: string;
}

export interface DoctorProfileCheck {
  readonly name: string;
  readonly profileFile: string;
  readonly valid: boolean;
  readonly instructionsPath?: string;
  readonly defaultHarness?: string;
  readonly skillCount: number;
  readonly error?: string;
}

export interface DoctorSkillCheck {
  readonly id: string;
  readonly revision: string;
  readonly integrity: string;
  readonly source: string;
  readonly registryPath: string;
  readonly status: "ok" | "missing" | "invalid" | "digest-mismatch";
  readonly detail?: string;
}

export interface DoctorHarnessCheck {
  readonly id: string;
  readonly displayName: string;
  readonly adapterVersion: string;
  readonly installed: boolean;
  readonly installation: HarnessInstallation | null;
  readonly capabilities: Capabilities | null;
  readonly isolationStatus: IsolationStatus;
  readonly platformVerification: PlatformVerification | null;
  readonly ambientSources: readonly AmbientSource[];
}

export interface DoctorResult {
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly paths: {
    readonly configDir: string;
    readonly dataDir: string;
  };
  readonly summary: {
    readonly errors: number;
    readonly warnings: number;
    readonly info: number;
  };
  readonly config: {
    readonly cosplayFile: string;
    readonly valid: boolean;
    readonly defaultProfile?: string;
    readonly defaultHarness?: string;
    readonly globalSkills: readonly string[];
  };
  readonly projects: {
    readonly projectsFile: string;
    readonly valid: boolean;
    readonly entries: readonly DoctorProjectCheck[];
  };
  readonly profiles: readonly DoctorProfileCheck[];
  readonly skills: {
    readonly lockFile: string;
    readonly valid: boolean;
    readonly locked: readonly DoctorSkillCheck[];
    readonly unreferencedRegistryPaths: readonly string[];
  };
  readonly harnesses: readonly DoctorHarnessCheck[];
  readonly diagnostics: readonly DoctorDiagnostic[];
  readonly env: RedactedEnvSummary;
}

export interface RunDoctorOptions {
  readonly env?: EnvMap;
  readonly platform?: NodeJS.Platform;
  readonly adapters?: readonly HarnessAdapter[];
  readonly includeFake?: boolean;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function pathStatOrNull(targetPath: string) {
  try {
    return await stat(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

async function verifyLockedSkill(
  id: string,
  entry: SkillLockEntry,
  paths: CosplayPaths,
): Promise<{ readonly check: DoctorSkillCheck; readonly diagnostic?: DoctorDiagnostic }> {
  const registryPath = resolveRegistryRevisionPath(paths.registryDir, id, entry.revision);
  const info = await pathStatOrNull(registryPath);

  if (info === null) {
    return {
      check: {
        id,
        revision: entry.revision,
        integrity: entry.integrity,
        source: entry.source,
        registryPath,
        status: "missing",
        detail: "Registry directory does not exist",
      },
      diagnostic: {
        scope: "skills",
        subject: id,
        severity: "error",
        code: "REGISTRY_SKILL_MISSING",
        message: `Locked skill "${id}" (revision ${entry.revision}) is missing from the registry at ${registryPath}.`,
        remediation: `Reinstall or re-import "${id}" from ${entry.source}.`,
      },
    };
  }

  if (!info.isDirectory()) {
    return {
      check: {
        id,
        revision: entry.revision,
        integrity: entry.integrity,
        source: entry.source,
        registryPath,
        status: "invalid",
        detail: "Registry path is not a directory",
      },
      diagnostic: {
        scope: "skills",
        subject: id,
        severity: "error",
        code: "REGISTRY_SKILL_INVALID",
        message: `Locked skill "${id}" registry path is not a directory: ${registryPath}.`,
        remediation: `Remove the invalid path and reinstall "${id}".`,
      },
    };
  }

  try {
    const scanned = await scanSkillEntries(registryPath);
    const skillMd = scanned.entries.find((e) => e.relPath === "SKILL.md");
    if (!skillMd || skillMd.kind !== "file") {
      return {
        check: {
          id,
          revision: entry.revision,
          integrity: entry.integrity,
          source: entry.source,
          registryPath,
          status: "invalid",
          detail: "Missing SKILL.md",
        },
        diagnostic: {
          scope: "skills",
          subject: id,
          severity: "error",
          code: "REGISTRY_SKILL_INVALID",
          message: `Locked skill "${id}" at ${registryPath} is missing required SKILL.md.`,
          remediation: `Reinstall or re-import "${id}" from ${entry.source}.`,
        },
      };
    }

    const skillMdContent = await readFile(skillMd.absPath, "utf8");
    validateSkillFrontmatter(skillMdContent, skillMd.absPath);

    const actualDigest = await computeDigestForScannedEntries(scanned.entries);
    if (actualDigest !== entry.integrity) {
      return {
        check: {
          id,
          revision: entry.revision,
          integrity: entry.integrity,
          source: entry.source,
          registryPath,
          status: "digest-mismatch",
          detail: `Expected ${entry.integrity}, got ${actualDigest}`,
        },
        diagnostic: {
          scope: "skills",
          subject: id,
          severity: "error",
          code: "REGISTRY_DIGEST_MISMATCH",
          message: `Integrity digest mismatch for locked skill "${id}" (revision ${entry.revision}) at ${registryPath}: expected ${entry.integrity}, got ${actualDigest}.`,
          remediation: `Restore an untampered revision of "${id}" from ${entry.source}.`,
        },
      };
    }

    return {
      check: {
        id,
        revision: entry.revision,
        integrity: entry.integrity,
        source: entry.source,
        registryPath,
        status: "ok",
      },
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      check: {
        id,
        revision: entry.revision,
        integrity: entry.integrity,
        source: entry.source,
        registryPath,
        status: "invalid",
        detail,
      },
      diagnostic: {
        scope: "skills",
        subject: id,
        severity: "error",
        code: "REGISTRY_SKILL_INVALID",
        message: `Locked skill "${id}" at ${registryPath} failed validation: ${detail}`,
        remediation: `Reinstall or re-import "${id}" from ${entry.source}.`,
      },
    };
  }
}

async function findUnreferencedRegistryPaths(
  registryDir: string,
  lockedRegistryPaths: ReadonlySet<string>,
): Promise<string[]> {
  const root = resolve(registryDir);
  const rootStat = await pathStatOrNull(root);
  if (!rootStat || !rootStat.isDirectory()) {
    return [];
  }

  const unreferenced: string[] = [];

  async function walk(dir: string): Promise<void> {
    const absDir = resolve(dir);
    if (lockedRegistryPaths.has(normalizePathForComparison(absDir))) {
      return;
    }

    const entries = await readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => compareStrings(a.name, b.name));

    const hasSkillMd = entries.some((e) => e.name === "SKILL.md");
    if (hasSkillMd && !pathsEqual(absDir, root)) {
      unreferenced.push(absDir);
      return;
    }

    const subdirs = entries.filter((e) => e.isDirectory());
    const files = entries.filter((e) => !e.isDirectory() && !e.name.startsWith("."));

    if (subdirs.length === 0) {
      if (!pathsEqual(absDir, root) && (files.length > 0 || entries.length === 0)) {
        unreferenced.push(absDir);
      }
      return;
    }

    for (const sub of subdirs) {
      await walk(join(absDir, sub.name));
    }
  }

  await walk(root);
  return unreferenced.sort(compareStrings);
}

function checkSkillReferencesAgainstLock(
  refs: readonly string[],
  sourceKind: "global" | "profile",
  ownerName: string,
  lock: SkillsLock,
  paths: CosplayPaths,
): DoctorDiagnostic[] {
  const issues: DoctorDiagnostic[] = [];
  const allIds = Object.keys(lock.skills).sort(compareStrings);

  for (const ref of refs) {
    const check = SkillRefSchema.safeParse(ref);
    if (!check.success) {
      issues.push({
        scope: "skills",
        subject: ownerName,
        severity: "error",
        code: "INVALID_SKILL_REF",
        message: `Invalid skill reference "${ref}" in ${sourceKind === "profile" ? `profile "${ownerName}"` : paths.cosplayFile}.`,
        remediation:
          sourceKind === "profile"
            ? `Remove or fix "${ref}" in ${join(paths.profilesDir, ownerName, "profile.yaml")}.`
            : `Remove or fix "${ref}" in ${paths.cosplayFile}.`,
      });
      continue;
    }

    if (Object.hasOwn(lock.skills, ref)) {
      continue;
    }

    if (!ref.includes("/")) {
      const exactMatches = allIds.filter((id) => getSkillVisibleName(id) === ref);
      const ciMatches = allIds.filter(
        (id) => getSkillVisibleName(id).toLowerCase() === ref.toLowerCase(),
      );
      if (exactMatches.length > 1 || ciMatches.length > 1) {
        const candidates = exactMatches.length > 1 ? exactMatches : ciMatches;
        issues.push({
          scope: "skills",
          subject: ownerName,
          severity: "error",
          code: "AMBIGUOUS_SHORT_ID",
          message: `Ambiguous short skill ID "${ref}" in ${sourceKind === "profile" ? `profile "${ownerName}"` : paths.cosplayFile}: matches ${candidates.join(", ")}.`,
          remediation:
            sourceKind === "profile"
              ? `Replace "${ref}" with a qualified ID (e.g. "cosplay skill disable ${ref} -p ${ownerName}" then "cosplay skill enable ${candidates[0]} -p ${ownerName}").`
              : `Replace "${ref}" in ${paths.cosplayFile} with a qualified skill ID (e.g. "${candidates[0]}").`,
        });
        continue;
      }
      if (exactMatches.length === 1) {
        continue;
      }
    }

    issues.push({
      scope: "skills",
      subject: ownerName,
      severity: "error",
      code: "MISSING_LOCK_ENTRY",
      message: `Skill "${ref}" referenced by ${sourceKind === "profile" ? `profile "${ownerName}"` : paths.cosplayFile} is missing from ${paths.skillsLockFile}.`,
      remediation:
        sourceKind === "profile"
          ? `Install/import the skill or run "cosplay skill disable ${ref} -p ${ownerName}".`
          : `Install/import the skill or remove "${ref}" from ${paths.cosplayFile}.`,
    });
  }

  return issues;
}

export async function runDoctor(options: RunDoctorOptions = {}): Promise<DoctorResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const paths = resolveCosplayPaths(env);
  const adapters =
    options.adapters ?? listHarnessAdapters({ includeFake: options.includeFake ?? false });
  const diagnostics: DoctorDiagnostic[] = [];

  // 1. Validate cosplay.yaml
  let cosplayConfig: CosplayConfig | null = null;
  let configValid = false;
  const cosplayStat = await pathStatOrNull(paths.cosplayFile);
  if (cosplayStat === null) {
    diagnostics.push({
      scope: "config",
      subject: paths.cosplayFile,
      severity: "error",
      code: "CONFIG_MISSING",
      message: `Missing Cosplay configuration file: ${paths.cosplayFile}.`,
      remediation: 'Run "cosplay init" to create the configuration skeleton.',
    });
  } else {
    try {
      cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
      configValid = true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      diagnostics.push({
        scope: "config",
        subject: paths.cosplayFile,
        severity: "error",
        code: "CONFIG_INVALID",
        message: detail,
        remediation: `Fix the YAML/schema errors in ${paths.cosplayFile}.`,
      });
    }
  }

  // Validate optional common instructions file if present
  const commonInstStat = await pathStatOrNull(paths.commonInstructionsFile);
  if (commonInstStat !== null) {
    if (!commonInstStat.isFile()) {
      diagnostics.push({
        scope: "config",
        subject: paths.commonInstructionsFile,
        severity: "error",
        code: "COMMON_INSTRUCTIONS_INVALID",
        message: `Common instructions path exists and is not a file: ${paths.commonInstructionsFile}.`,
      });
    } else {
      try {
        await readFile(paths.commonInstructionsFile, "utf8");
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        diagnostics.push({
          scope: "config",
          subject: paths.commonInstructionsFile,
          severity: "error",
          code: "COMMON_INSTRUCTIONS_INVALID",
          message: `Common instructions file is not readable (${paths.commonInstructionsFile}): ${detail}`,
        });
      }
    }
  }

  // 2. Validate projects.yaml & project paths
  let projectsConfig: ProjectsConfig | null = null;
  let projectsValid = false;
  const projectChecks: DoctorProjectCheck[] = [];
  try {
    projectsConfig = await loadProjectsConfig(paths.projectsFile);
    projectsValid = true;
    const aliases = Object.keys(projectsConfig.projects).sort(compareStrings);
    for (const alias of aliases) {
      const entry = projectsConfig.projects[alias]!;
      const resolvedPath = resolveRelativeToFile(entry.path, paths.projectsFile, paths.homeDir);
      const info = await pathStatOrNull(resolvedPath);
      const exists = info !== null && info.isDirectory();
      projectChecks.push({
        alias,
        path: entry.path,
        resolvedPath,
        exists,
        ...(entry.default_profile !== undefined ? { defaultProfile: entry.default_profile } : {}),
        ...(entry.default_harness !== undefined ? { defaultHarness: entry.default_harness } : {}),
      });
      if (!exists) {
        diagnostics.push({
          scope: "projects",
          subject: alias,
          severity: "warning",
          code: "PROJECT_PATH_MISSING",
          message: `Registered project "${alias}" path does not exist or is not a directory: ${resolvedPath}.`,
          remediation: `Update or remove "${alias}" in ${paths.projectsFile}.`,
        });
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    diagnostics.push({
      scope: "projects",
      subject: paths.projectsFile,
      severity: "error",
      code: "PROJECTS_CONFIG_INVALID",
      message: detail,
      remediation: `Fix the YAML/schema errors in ${paths.projectsFile}.`,
    });
  }

  // 3. Validate all profiles under profiles/
  const profileChecks: DoctorProfileCheck[] = [];
  const loadedProfiles = new Map<string, LoadedProfile>();
  const profilesDirStat = await pathStatOrNull(paths.profilesDir);

  if (profilesDirStat !== null && !profilesDirStat.isDirectory()) {
    diagnostics.push({
      scope: "profiles",
      subject: paths.profilesDir,
      severity: "error",
      code: "PROFILES_DIR_INVALID",
      message: `Profiles path exists and is not a directory: ${paths.profilesDir}.`,
    });
  } else if (profilesDirStat !== null) {
    const entries = await readdir(paths.profilesDir, { withFileTypes: true });
    entries.sort((a, b) => compareStrings(a.name, b.name));

    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }

      const fullEntryPath = join(paths.profilesDir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        const targetInfo = await pathStatOrNull(fullEntryPath);
        if (targetInfo === null) {
          profileChecks.push({
            name: entry.name,
            profileFile: join(fullEntryPath, "profile.yaml"),
            valid: false,
            skillCount: 0,
            error: "Dangling symlink",
          });
          diagnostics.push({
            scope: "profiles",
            subject: entry.name,
            severity: "error",
            code: "PROFILE_INVALID",
            message: `Profile entry "${entry.name}" in ${paths.profilesDir} is a dangling symlink.`,
          });
          continue;
        }
        isDir = targetInfo.isDirectory();
      }
      if (!isDir) {
        continue;
      }

      const profileFile = join(fullEntryPath, "profile.yaml");
      const nameCheck = ProfileNameSchema.safeParse(entry.name);
      if (!nameCheck.success) {
        const reason = nameCheck.error.issues[0]?.message ?? "invalid profile name";
        profileChecks.push({
          name: entry.name,
          profileFile,
          valid: false,
          skillCount: 0,
          error: reason,
        });
        diagnostics.push({
          scope: "profiles",
          subject: entry.name,
          severity: "error",
          code: "PROFILE_NAME_INVALID",
          message: `Invalid profile directory name "${entry.name}" in ${paths.profilesDir}: ${reason}.`,
        });
        continue;
      }

      try {
        const loaded = await loadProfile(entry.name, paths);
        loadedProfiles.set(loaded.name, loaded);
        let profileValid = true;
        let profileError: string | undefined;

        for (const [harnessId, fragment] of Object.entries(loaded.harnesses)) {
          if (fragment.configPath !== undefined) {
            const fragStat = await pathStatOrNull(fragment.configPath);
            if (!fragStat || !fragStat.isFile()) {
              profileValid = false;
              profileError = `Missing harness config file for "${harnessId}": ${fragment.configPath}`;
              diagnostics.push({
                scope: "profiles",
                subject: loaded.name,
                severity: "error",
                code: "PROFILE_HARNESS_CONFIG_MISSING",
                message: `Profile "${loaded.name}" references unreadable harness config for "${harnessId}": ${fragment.configPath}.`,
                remediation: `Create ${fragment.configPath} or update harnesses.${harnessId}.config in ${loaded.profileFile}.`,
              });
            }
          }
        }

        profileChecks.push({
          name: loaded.name,
          profileFile: loaded.profileFile,
          valid: profileValid,
          ...(loaded.instructionsPath !== undefined
            ? { instructionsPath: loaded.instructionsPath }
            : {}),
          ...(loaded.defaultHarness !== undefined
            ? { defaultHarness: loaded.defaultHarness }
            : {}),
          skillCount: loaded.skills.length,
          ...(profileError !== undefined ? { error: profileError } : {}),
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        profileChecks.push({
          name: entry.name,
          profileFile,
          valid: false,
          skillCount: 0,
          error: detail,
        });
        diagnostics.push({
          scope: "profiles",
          subject: entry.name,
          severity: "error",
          code: "PROFILE_INVALID",
          message: detail,
          remediation: `Fix ${profileFile} or run "cosplay profile edit ${entry.name}".`,
        });
      }
    }
  }

  // Cross-check default_profile references
  if (cosplayConfig?.default_profile && !loadedProfiles.has(cosplayConfig.default_profile)) {
    diagnostics.push({
      scope: "config",
      subject: cosplayConfig.default_profile,
      severity: "error",
      code: "DEFAULT_PROFILE_MISSING",
      message: `Global default_profile "${cosplayConfig.default_profile}" in ${paths.cosplayFile} does not match any valid profile under ${paths.profilesDir}.`,
      remediation: `Create it with "cosplay profile create ${cosplayConfig.default_profile}" or update default_profile in ${paths.cosplayFile}.`,
    });
  }

  for (const project of projectChecks) {
    if (project.defaultProfile && !loadedProfiles.has(project.defaultProfile)) {
      diagnostics.push({
        scope: "projects",
        subject: project.alias,
        severity: "warning",
        code: "PROJECT_DEFAULT_PROFILE_MISSING",
        message: `Project "${project.alias}" default_profile "${project.defaultProfile}" does not match any valid profile.`,
        remediation: `Create profile "${project.defaultProfile}" or update ${paths.projectsFile}.`,
      });
    }
  }

  // 4. Validate skills.lock.yaml, registry integrity, unreferenced registry dirs, and profile/global skill refs
  let lock: SkillsLock | null = null;
  let lockValid = false;
  const lockedChecks: DoctorSkillCheck[] = [];
  const lockedRegistryPaths = new Set<string>();

  try {
    lock = await loadSkillsLock(paths.skillsLockFile);
    lockValid = true;
    const lockedIds = Object.keys(lock.skills).sort(compareStrings);
    for (const id of lockedIds) {
      const entry = lock.skills[id]!;
      const { check, diagnostic } = await verifyLockedSkill(id, entry, paths);
      lockedChecks.push(check);
      lockedRegistryPaths.add(normalizePathForComparison(resolve(check.registryPath)));
      if (diagnostic) {
        diagnostics.push(diagnostic);
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    diagnostics.push({
      scope: "skills",
      subject: paths.skillsLockFile,
      severity: "error",
      code: "LOCKFILE_INVALID",
      message: detail,
      remediation: `Fix or regenerate ${paths.skillsLockFile}.`,
    });
  }

  const unreferencedRegistryPaths = await findUnreferencedRegistryPaths(
    paths.registryDir,
    lockedRegistryPaths,
  );
  for (const unrefPath of unreferencedRegistryPaths) {
    diagnostics.push({
      scope: "skills",
      subject: unrefPath,
      severity: "warning",
      code: "REGISTRY_UNREFERENCED_ENTRY",
      message: `Unreferenced or orphaned registry directory not present in ${paths.skillsLockFile}: ${unrefPath}.`,
      remediation: "Review or prune unreferenced registry entries when no active sessions depend on them.",
    });
  }

  if (lock !== null) {
    const globalSkills = cosplayConfig?.skills ?? [];
    const globalRefIssues = checkSkillReferencesAgainstLock(
      globalSkills,
      "global",
      "cosplay.yaml",
      lock,
      paths,
    );
    diagnostics.push(...globalRefIssues);

    for (const profile of loadedProfiles.values()) {
      const profileRefIssues = checkSkillReferencesAgainstLock(
        profile.skills,
        "profile",
        profile.name,
        lock,
        paths,
      );
      diagnostics.push(...profileRefIssues);

      // If all refs exist in lockfile and all locked skills are ok, also check for visible-name collisions
      if (
        profileRefIssues.length === 0 &&
        globalRefIssues.length === 0 &&
        (profile.skills.length > 0 || globalSkills.length > 0)
      ) {
        try {
          await resolveProfileSkills({
            profileName: profile.name,
            profileSkills: profile.skills,
            globalSkills,
            paths,
          });
        } catch (err) {
          if (err instanceof SkillResolutionError) {
            // Avoid duplicating registry-level errors already reported per locked skill
            const isRegistryAlreadyReported =
              (err.code === "DIGEST_MISMATCH" ||
                err.code === "MISSING_REGISTRY_SKILL" ||
                err.code === "INVALID_SKILL_ENTRY") &&
              err.skillRef !== undefined &&
              lockedChecks.some((c) => c.id === err.skillRef && c.status !== "ok");
            if (!isRegistryAlreadyReported) {
              diagnostics.push({
                scope: "skills",
                subject: profile.name,
                severity: "error",
                code: err.code,
                message: err.message,
                remediation: err.remediation,
              });
            }
          } else if (err instanceof ConfigError) {
            diagnostics.push({
              scope: "skills",
              subject: profile.name,
              severity: "error",
              code: "LOCKFILE_INVALID",
              message: err.message,
            });
          } else {
            throw err;
          }
        }
      }
    }
  }

  // 5. Validate configured default harnesses & inspect adapters, isolation, and ambient sources
  const knownHarnessIds = new Set<string>([
    ...getSupportedHarnessIds({ includeFake: true }),
    ...adapters.map((a) => a.id),
  ]);

  const configuredDefaultHarnesses = new Set<string>();
  if (cosplayConfig?.default_harness) {
    configuredDefaultHarnesses.add(cosplayConfig.default_harness);
    if (!knownHarnessIds.has(cosplayConfig.default_harness)) {
      diagnostics.push({
        scope: "harnesses",
        subject: cosplayConfig.default_harness,
        severity: "error",
        code: "DEFAULT_HARNESS_UNKNOWN",
        message: `Global default_harness "${cosplayConfig.default_harness}" in ${paths.cosplayFile} is not a supported harness adapter.`,
        remediation: `Set default_harness to a supported harness ID in ${paths.cosplayFile}.`,
      });
    }
  }

  for (const profile of loadedProfiles.values()) {
    if (profile.defaultHarness) {
      configuredDefaultHarnesses.add(profile.defaultHarness);
      if (!knownHarnessIds.has(profile.defaultHarness)) {
        diagnostics.push({
          scope: "harnesses",
          subject: profile.name,
          severity: "warning",
          code: "PROFILE_DEFAULT_HARNESS_UNKNOWN",
          message: `Profile "${profile.name}" default_harness "${profile.defaultHarness}" is not a supported harness adapter.`,
          remediation: `Update default_harness in ${profile.profileFile}.`,
        });
      }
    }
  }

  for (const project of projectChecks) {
    if (project.defaultHarness) {
      configuredDefaultHarnesses.add(project.defaultHarness);
      if (!knownHarnessIds.has(project.defaultHarness)) {
        diagnostics.push({
          scope: "harnesses",
          subject: project.alias,
          severity: "warning",
          code: "PROJECT_DEFAULT_HARNESS_UNKNOWN",
          message: `Project "${project.alias}" default_harness "${project.defaultHarness}" is not a supported harness adapter.`,
          remediation: `Update default_harness for "${project.alias}" in ${paths.projectsFile}.`,
        });
      }
    }
  }

  const harnessChecks: DoctorHarnessCheck[] = [];

  for (const adapter of adapters) {
    let installation: HarnessInstallation | null = null;
    let capabilities: Capabilities | null = null;
    let ambientSources: AmbientSource[] = [];

    try {
      installation = await adapter.detect(env);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      diagnostics.push({
        scope: "harnesses",
        subject: adapter.id,
        severity: "error",
        code: "HARNESS_DETECT_FAILED",
        message: `Failed to detect harness "${adapter.id}": ${detail}`,
      });
    }

    if (installation !== null) {
      try {
        capabilities = await adapter.capabilities(installation, env);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        diagnostics.push({
          scope: "harnesses",
          subject: adapter.id,
          severity: "error",
          code: "HARNESS_CAPABILITIES_FAILED",
          message: `Failed to inspect capabilities for harness "${adapter.id}": ${detail}`,
        });
      }

      const isolationStatus = classifyIsolationStatus(installation, capabilities);
      const platformVerification = resolvePlatformVerification(adapter.id, capabilities, platform);
      if (isolationStatus === "unsupported" || isolationStatus === "unverified") {
        const isDefault = configuredDefaultHarnesses.has(adapter.id);
        const notesSuffix = capabilities?.notes ? `: ${capabilities.notes}` : "";
        diagnostics.push({
          scope: "harnesses",
          subject: adapter.id,
          severity: isDefault ? "error" : "warning",
          code:
            isolationStatus === "unverified"
              ? "HARNESS_ISOLATION_UNVERIFIED"
              : "HARNESS_ISOLATION_UNSUPPORTED",
          message: `Harness "${adapter.id}" (${installation.version}) has ${isolationStatus} strict profile isolation${notesSuffix}.`,
          remediation: isDefault
            ? `Configured as a default harness, but strict launches will be blocked. Switch default_harness to a verified harness.`
            : `Strict launches are blocked for "${adapter.id}". See docs/harness-compatibility.md.`,
        });
      } else if (platformVerification?.status === "unverified") {
        const osLabel = formatPlatformDisplayName(platformVerification.platform);
        diagnostics.push({
          scope: "harnesses",
          subject: adapter.id,
          severity: "warning",
          code: "HARNESS_PLATFORM_UNVERIFIED",
          message:
            platformVerification.warning ??
            `Strict isolation for "${adapter.id}" is unverified on ${osLabel}.`,
          remediation: `Strict isolation checks remain active, but live "${adapter.id}" behavior on ${osLabel} has not yet been empirically verified. See docs/harness-compatibility.md.`,
        });
      }

      if (adapter.inspectAmbient) {
        try {
          ambientSources = await adapter.inspectAmbient(env);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          diagnostics.push({
            scope: "harnesses",
            subject: adapter.id,
            severity: "warning",
            code: "AMBIENT_INSPECT_FAILED",
            message: `Failed to inspect ambient sources for "${adapter.id}": ${detail}`,
          });
        }
      }

      for (const source of ambientSources) {
        const entriesSuffix =
          source.entries && source.entries.length > 0 ? ` (${source.entries.join(", ")})` : "";
        if (source.status === "blocking") {
          diagnostics.push({
            scope: "harnesses",
            subject: adapter.id,
            severity: "error",
            code: "AMBIENT_SOURCE_BLOCKING",
            message: `Harness "${adapter.id}" has a blocking ambient source [${source.category}] at ${source.path}${entriesSuffix}: ${source.detail}`,
            ...(source.remediation !== undefined ? { remediation: source.remediation } : {}),
          });
        } else if (source.status === "unmanaged") {
          diagnostics.push({
            scope: "harnesses",
            subject: adapter.id,
            severity: "warning",
            code: "AMBIENT_SOURCE_UNMANAGED",
            message: `Harness "${adapter.id}" sees unmanaged ambient source [${source.category}] at ${source.path}${entriesSuffix}: ${source.detail}`,
            ...(source.remediation !== undefined ? { remediation: source.remediation } : {}),
          });
        }
      }

      harnessChecks.push({
        id: adapter.id,
        displayName: adapter.displayName ?? adapter.id,
        adapterVersion: adapter.version,
        installed: true,
        installation,
        capabilities,
        isolationStatus,
        platformVerification,
        ambientSources,
      });
    } else {
      if (cosplayConfig?.default_harness === adapter.id) {
        diagnostics.push({
          scope: "harnesses",
          subject: adapter.id,
          severity: "warning",
          code: "DEFAULT_HARNESS_NOT_INSTALLED",
          message: `Configured default_harness "${adapter.id}" is not installed or not found on PATH.`,
          remediation: `Install "${adapter.id}" or change default_harness in ${paths.cosplayFile}.`,
        });
      }

      harnessChecks.push({
        id: adapter.id,
        displayName: adapter.displayName ?? adapter.id,
        adapterVersion: adapter.version,
        installed: false,
        installation: null,
        capabilities: null,
        isolationStatus: "unavailable",
        platformVerification: null,
        ambientSources: [],
      });
    }
  }

  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const d of diagnostics) {
    if (d.severity === "error") {
      errors += 1;
    } else if (d.severity === "warning") {
      warnings += 1;
    } else {
      info += 1;
    }
  }

  const ok = errors === 0;

  const rawResult: DoctorResult = {
    ok,
    exitCode: ok ? 0 : 1,
    paths: {
      configDir: paths.configDir,
      dataDir: paths.dataDir,
    },
    summary: { errors, warnings, info },
    config: {
      cosplayFile: paths.cosplayFile,
      valid: configValid,
      ...(cosplayConfig?.default_profile !== undefined
        ? { defaultProfile: cosplayConfig.default_profile }
        : {}),
      ...(cosplayConfig?.default_harness !== undefined
        ? { defaultHarness: cosplayConfig.default_harness }
        : {}),
      globalSkills: cosplayConfig ? [...cosplayConfig.skills] : [],
    },
    projects: {
      projectsFile: paths.projectsFile,
      valid: projectsValid,
      entries: projectChecks,
    },
    profiles: profileChecks,
    skills: {
      lockFile: paths.skillsLockFile,
      valid: lockValid && lockedChecks.every((c) => c.status === "ok"),
      locked: lockedChecks,
      unreferencedRegistryPaths,
    },
    harnesses: harnessChecks,
    diagnostics,
    env: buildRedactedEnvSummary(env),
  };

  return redactValue(rawResult, env);
}
