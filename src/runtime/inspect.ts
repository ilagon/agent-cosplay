import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError, loadCosplayConfig, loadProfile, type LoadedProfile } from "../config/load.ts";
import { resolveCosplayPaths, type CosplayPaths } from "../config/paths.ts";
import {
  buildRedactedEnvSummary,
  redactArgs,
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
import { getHarnessAdapter } from "../harnesses/registry.ts";
import { loadProjectsConfig } from "../projects/registry.ts";
import {
  resolveProfileSkills,
  SkillResolutionError,
  type ResolvedSkill,
  type ResolvedSkillOrigin,
} from "../skills/resolve.ts";
import type { EnvMap } from "../types.ts";
import {
  resolveHarnessId,
  resolveProfileName,
  resolveProjectTarget,
  type HarnessResolutionSource,
  type ProfileResolutionSource,
} from "./resolve.ts";

export type IsolationStatus = "supported" | "unsupported" | "unverified" | "unavailable";

export interface InspectInstructionSource {
  readonly kind: "common" | "profile" | "project-native";
  readonly managedBy: "cosplay" | "harness";
  readonly path: string;
  readonly digest: string;
}

export interface InspectSkillItem {
  readonly id: string;
  readonly package: string;
  readonly visibleName: string;
  readonly frontmatterName: string;
  readonly revision: string;
  readonly integrity: string;
  readonly origin: ResolvedSkillOrigin;
  readonly source: string;
  readonly subpath?: string;
  readonly registryPath: string;
}

export interface InspectProjectSummary {
  readonly target: string;
  readonly kind: "alias" | "path";
  readonly alias?: string;
  readonly realPath: string;
  readonly sourceFile?: string;
}

export interface InspectProfileSummary {
  readonly name: string;
  readonly description?: string;
  readonly source: ProfileResolutionSource;
  readonly reason: string;
  readonly sourceFile?: string;
  readonly profileFile: string;
}

export interface InspectHarnessSummary {
  readonly id: string;
  readonly displayName: string;
  readonly adapterVersion: string;
  readonly source: HarnessResolutionSource;
  readonly reason: string;
  readonly sourceFile?: string;
  readonly installed: boolean;
  readonly installation: HarnessInstallation | null;
  readonly capabilities: Capabilities | null;
  readonly isolationStatus: IsolationStatus;
  readonly platformVerification: PlatformVerification | null;
}

export interface InspectSessionResult {
  readonly readyToLaunch: boolean;
  readonly project: InspectProjectSummary;
  readonly profile: InspectProfileSummary;
  readonly harness: InspectHarnessSummary;
  readonly instructions: readonly InspectInstructionSource[];
  readonly skills: readonly InspectSkillItem[];
  readonly ambientSources: readonly AmbientSource[];
  readonly nativeArgs: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly env: RedactedEnvSummary;
}

export interface InspectSessionOptions {
  readonly projectPath: string;
  readonly profile?: string;
  readonly harness?: string;
  readonly nativeArgs?: readonly string[];
  readonly cwd?: string;
  readonly env?: EnvMap;
  readonly platform?: NodeJS.Platform;
  readonly getAdapter?: (harnessId: string) => HarnessAdapter;
}

const PROJECT_NATIVE_INSTRUCTION_FILES = [
  "AGENTS.md",
  "GEMINI.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
] as const;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Text(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function classifyIsolationStatus(
  installation: HarnessInstallation | null,
  capabilities: Capabilities | null,
): IsolationStatus {
  if (installation === null) {
    return "unavailable";
  }
  if (capabilities === null) {
    return "unverified";
  }
  if (capabilities.strictIsolation) {
    return "supported";
  }
  if (capabilities.notes && /\bunverified\b/i.test(capabilities.notes)) {
    return "unverified";
  }
  return "unsupported";
}

function describeProfileResolution(
  source: ProfileResolutionSource,
  alias: string | undefined,
  paths: CosplayPaths,
): { readonly reason: string; readonly sourceFile?: string } {
  switch (source) {
    case "cli":
      return { reason: "CLI flag (-p/--profile)" };
    case "project":
      return {
        reason: alias
          ? `Project "${alias}" default_profile in ${paths.projectsFile}`
          : `Project default_profile in ${paths.projectsFile}`,
        sourceFile: paths.projectsFile,
      };
    case "global":
      return {
        reason: `Global default_profile in ${paths.cosplayFile}`,
        sourceFile: paths.cosplayFile,
      };
  }
}

function describeHarnessResolution(
  source: HarnessResolutionSource,
  alias: string | undefined,
  profile: LoadedProfile,
  paths: CosplayPaths,
): { readonly reason: string; readonly sourceFile?: string } {
  switch (source) {
    case "cli":
      return { reason: "CLI flag (-H/--harness)" };
    case "project":
      return {
        reason: alias
          ? `Project "${alias}" default_harness in ${paths.projectsFile}`
          : `Project default_harness in ${paths.projectsFile}`,
        sourceFile: paths.projectsFile,
      };
    case "profile":
      return {
        reason: `Profile "${profile.name}" default_harness in ${profile.profileFile}`,
        sourceFile: profile.profileFile,
      };
    case "global":
      return {
        reason: `Global default_harness in ${paths.cosplayFile}`,
        sourceFile: paths.cosplayFile,
      };
  }
}

async function readInstructionSourcesReadOnly(
  paths: CosplayPaths,
  profile: LoadedProfile,
  projectRealPath: string,
): Promise<InspectInstructionSource[]> {
  const sources: InspectInstructionSource[] = [];

  // 1. Common instructions (~/.cosplay/AGENTS.md)
  try {
    const raw = await readFile(paths.commonInstructionsFile, "utf8");
    if (raw.trim().length > 0) {
      const normalized = `${raw.trimEnd()}\n`;
      sources.push({
        kind: "common",
        managedBy: "cosplay",
        path: paths.commonInstructionsFile,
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

  // 2. Profile instructions
  if (
    profile.instructionsContent !== undefined &&
    profile.instructionsContent.trim().length > 0 &&
    profile.instructionsPath !== undefined
  ) {
    const normalized = `${profile.instructionsContent.trimEnd()}\n`;
    sources.push({
      kind: "profile",
      managedBy: "cosplay",
      path: profile.instructionsPath,
      digest: sha256Text(normalized),
    });
  }

  // 3. Project-native instructions noticed in projectRealPath (handled by the harness)
  for (const filename of PROJECT_NATIVE_INSTRUCTION_FILES) {
    const filePath = join(projectRealPath, filename);
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        continue;
      }
      const raw = await readFile(filePath, "utf8");
      if (raw.trim().length > 0) {
        const normalized = `${raw.trimEnd()}\n`;
        sources.push({
          kind: "project-native",
          managedBy: "harness",
          path: filePath,
          digest: sha256Text(normalized),
        });
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") {
        continue;
      }
      throw err;
    }
  }

  return sources;
}

export async function inspectSession(
  options: InspectSessionOptions,
): Promise<InspectSessionResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const callerCwd = options.cwd ?? process.cwd();
  const paths = resolveCosplayPaths(env);
  const getAdapter = options.getAdapter ?? getHarnessAdapter;
  const nativeArgs = [...(options.nativeArgs ?? [])];

  // Read-only resolution of project, config, profile, and harness.
  const projectsConfig = await loadProjectsConfig(paths.projectsFile);
  const resolvedTarget = await resolveProjectTarget({
    target: options.projectPath,
    callerCwd,
    paths,
    projectsConfig,
  });

  const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);

  const resolvedProfile = resolveProfileName({
    cliProfile: options.profile,
    projectDefaultProfile: resolvedTarget.project?.default_profile,
    globalDefaultProfile: cosplayConfig.default_profile,
    cosplayFile: paths.cosplayFile,
    projectsFile: paths.projectsFile,
  });

  const profile = await loadProfile(resolvedProfile.value, paths);

  const resolvedHarness = resolveHarnessId({
    cliHarness: options.harness,
    projectDefaultHarness: resolvedTarget.project?.default_harness,
    profileDefaultHarness: profile.defaultHarness,
    globalDefaultHarness: cosplayConfig.default_harness,
    cosplayFile: paths.cosplayFile,
    profileFile: profile.profileFile,
    projectsFile: paths.projectsFile,
  });

  const adapter = getAdapter(resolvedHarness.value);
  const diagnostics: Diagnostic[] = [];

  // Read-only instruction inspection
  const instructions = await readInstructionSourcesReadOnly(
    paths,
    profile,
    resolvedTarget.realPath,
  );

  // Read-only skill resolution against lockfile & registry
  let resolvedSkills: readonly ResolvedSkill[] = [];
  try {
    resolvedSkills = await resolveProfileSkills({
      profileName: profile.name,
      profileSkills: profile.skills,
      globalSkills: cosplayConfig.skills,
      paths,
    });
  } catch (err) {
    if (err instanceof SkillResolutionError) {
      diagnostics.push({
        severity: "error",
        code: err.code,
        message: err.message,
        remediation: err.remediation,
      });
    } else if (err instanceof ConfigError) {
      diagnostics.push({
        severity: "error",
        code: "LOCKFILE_INVALID",
        message: err.message,
      });
    } else {
      throw err;
    }
  }

  // Check optional profile harness config fragment file existence (read-only)
  const harnessFragmentPath = profile.harnesses[adapter.id]?.configPath;
  if (harnessFragmentPath !== undefined) {
    try {
      const st = await stat(harnessFragmentPath);
      if (!st.isFile()) {
        diagnostics.push({
          severity: "error",
          code: "HARNESS_CONFIG_INVALID",
          message: `Harness config path for "${adapter.id}" in profile "${profile.name}" is not a file: ${harnessFragmentPath}.`,
          remediation: `Point harnesses.${adapter.id}.config in ${profile.profileFile} to a readable file.`,
        });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      diagnostics.push({
        severity: "error",
        code: "HARNESS_CONFIG_MISSING",
        message: `Harness config file for "${adapter.id}" in profile "${profile.name}" could not be read (${harnessFragmentPath}): ${detail}`,
        remediation: `Create ${harnessFragmentPath} or update harnesses.${adapter.id}.config in ${profile.profileFile}.`,
      });
    }
  }

  // Read-only harness detection & capabilities
  let installation: HarnessInstallation | null = null;
  let capabilities: Capabilities | null = null;
  try {
    installation = await adapter.detect(env);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    diagnostics.push({
      severity: "error",
      code: "HARNESS_DETECT_FAILED",
      message: `Failed to detect harness "${adapter.id}": ${detail}`,
    });
  }

  if (installation === null) {
    if (!diagnostics.some((d) => d.code === "HARNESS_DETECT_FAILED")) {
      diagnostics.push({
        severity: "error",
        code: "HARNESS_NOT_INSTALLED",
        message: `Harness "${adapter.id}" is not installed or could not be detected on PATH.`,
        remediation: `Install "${adapter.id}" or select another harness with -H <harness>.`,
      });
    }
  } else {
    try {
      capabilities = await adapter.capabilities(installation, env);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      diagnostics.push({
        severity: "error",
        code: "HARNESS_CAPABILITIES_FAILED",
        message: `Failed to evaluate capabilities for harness "${adapter.id}": ${detail}`,
      });
    }
  }

  const isolationStatus = classifyIsolationStatus(installation, capabilities);
  const platformVerification = resolvePlatformVerification(adapter.id, capabilities, platform);
  if (installation !== null && (isolationStatus === "unsupported" || isolationStatus === "unverified")) {
    const notesSuffix = capabilities?.notes ? `: ${capabilities.notes}` : "";
    diagnostics.push({
      severity: "error",
      code:
        isolationStatus === "unverified"
          ? "STRICT_ISOLATION_UNVERIFIED"
          : "STRICT_ISOLATION_UNSUPPORTED",
      message: `Harness "${adapter.id}" (${installation.version}) has ${isolationStatus} strict profile isolation${notesSuffix}.`,
      remediation: `Strict launches are blocked for "${adapter.id}". Switch to a verified harness with -H <harness> or check docs/harness-compatibility.md.`,
    });
  } else if (platformVerification?.status === "unverified") {
    const osLabel = formatPlatformDisplayName(platformVerification.platform);
    diagnostics.push({
      severity: "warning",
      code: "HARNESS_PLATFORM_UNVERIFIED",
      message:
        platformVerification.warning ??
        `Strict isolation for "${adapter.id}" is unverified on ${osLabel}.`,
      remediation: `Strict isolation checks remain active, but live "${adapter.id}" behavior on ${osLabel} has not yet been empirically verified. See docs/harness-compatibility.md.`,
    });
  }

  // Read-only ambient source inspection
  let ambientSources: AmbientSource[] = [];
  if (adapter.inspectAmbient) {
    try {
      ambientSources = await adapter.inspectAmbient(env, resolvedTarget.realPath);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      diagnostics.push({
        severity: "warning",
        code: "AMBIENT_INSPECT_FAILED",
        message: `Failed to inspect ambient sources for "${adapter.id}": ${detail}`,
      });
    }
  }

  // Read-only adapter dry-run validation (never calls prepare/compile/spawn)
  const selectedSkillNames = Array.from(
    new Set(resolvedSkills.flatMap((s) => [s.visibleName, s.frontmatterName])),
  ).sort(compareStrings);

  if (adapter.validateDryRun) {
    try {
      const dryRunDiagnostics = await adapter.validateDryRun({
        installation,
        profile,
        projectRealPath: resolvedTarget.realPath,
        selectedSkillNames,
        nativeArgs,
        env,
      });
      diagnostics.push(...dryRunDiagnostics);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      diagnostics.push({
        severity: "error",
        code: "DRY_RUN_VALIDATION_FAILED",
        message: `Harness "${adapter.id}" dry-run validation failed: ${detail}`,
      });
    }
  }

  // Ensure any blocking or unmanaged ambient sources surface as explicit diagnostics
  for (const source of ambientSources) {
    const alreadyCovered = diagnostics.some(
      (d) =>
        d.message.includes(source.path) &&
        ((source.status === "blocking" && d.severity === "error") ||
          (source.status === "unmanaged" && d.severity !== "info")),
    );
    if (alreadyCovered) {
      continue;
    }

    if (source.status === "blocking") {
      const entriesSuffix =
        source.entries && source.entries.length > 0 ? ` (${source.entries.join(", ")})` : "";
      diagnostics.push({
        severity: "error",
        code: "AMBIENT_SOURCE_BLOCKING",
        message: `Blocking ambient source [${source.category}] at ${source.path}${entriesSuffix}: ${source.detail}`,
        ...(source.remediation !== undefined ? { remediation: source.remediation } : {}),
      });
    } else if (source.status === "unmanaged") {
      const entriesSuffix =
        source.entries && source.entries.length > 0 ? ` (${source.entries.join(", ")})` : "";
      diagnostics.push({
        severity: "warning",
        code: "AMBIENT_SOURCE_UNMANAGED",
        message: `Unmanaged ambient source [${source.category}] at ${source.path}${entriesSuffix}: ${source.detail}`,
        ...(source.remediation !== undefined ? { remediation: source.remediation } : {}),
      });
    }
  }

  const profileExplain = describeProfileResolution(
    resolvedProfile.source,
    resolvedTarget.alias,
    paths,
  );
  const harnessExplain = describeHarnessResolution(
    resolvedHarness.source,
    resolvedTarget.alias,
    profile,
    paths,
  );

  const skillItems: InspectSkillItem[] = resolvedSkills.map((s) => ({
    id: s.id,
    package: s.package,
    visibleName: s.visibleName,
    frontmatterName: s.frontmatterName,
    revision: s.revision,
    integrity: s.integrity,
    origin: s.origin,
    source: s.source,
    ...(s.subpath !== undefined ? { subpath: s.subpath } : {}),
    registryPath: s.registryPath,
  }));

  const rawResult: InspectSessionResult = {
    readyToLaunch: diagnostics.every((d) => d.severity !== "error"),
    project: {
      target: options.projectPath,
      kind: resolvedTarget.kind,
      ...(resolvedTarget.alias !== undefined ? { alias: resolvedTarget.alias } : {}),
      realPath: resolvedTarget.realPath,
      ...(resolvedTarget.kind === "alias" ? { sourceFile: paths.projectsFile } : {}),
    },
    profile: {
      name: profile.name,
      ...(profile.description !== undefined ? { description: profile.description } : {}),
      source: resolvedProfile.source,
      reason: profileExplain.reason,
      ...(profileExplain.sourceFile !== undefined ? { sourceFile: profileExplain.sourceFile } : {}),
      profileFile: profile.profileFile,
    },
    harness: {
      id: adapter.id,
      displayName: adapter.displayName ?? adapter.id,
      adapterVersion: adapter.version,
      source: resolvedHarness.source,
      reason: harnessExplain.reason,
      ...(harnessExplain.sourceFile !== undefined ? { sourceFile: harnessExplain.sourceFile } : {}),
      installed: installation !== null,
      installation,
      capabilities,
      isolationStatus,
      platformVerification,
    },
    instructions,
    skills: skillItems,
    ambientSources,
    nativeArgs: redactArgs(nativeArgs, env),
    diagnostics,
    env: buildRedactedEnvSummary(env),
  };

  return redactValue(rawResult, env);
}
