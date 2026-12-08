import type { LoadedProfile } from "../config/load.ts";
import type { CompiledEnvironment, MaterializedSkill } from "../runtime/compiler.ts";
import type { EnvMap, SessionManifest } from "../types.ts";

export interface HarnessInstallation {
  readonly id: string;
  readonly executable: string;
  readonly version: string;
}

export type EmpiricalVerificationStatus = "verified" | "unverified";

export interface PlatformVerification {
  readonly platform: NodeJS.Platform;
  readonly status: EmpiricalVerificationStatus;
  readonly verifiedPlatforms: readonly NodeJS.Platform[];
  readonly warning?: string;
}

export interface Capabilities {
  readonly strictIsolation: boolean;
  readonly notes?: string;
  readonly verifiedPlatforms?: readonly NodeJS.Platform[];
}

export function formatPlatformDisplayName(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return platform;
  }
}

export function buildPlatformVerification(
  harnessId: string,
  verifiedPlatforms: readonly NodeJS.Platform[],
  platform: NodeJS.Platform = process.platform,
): PlatformVerification {
  const verified = verifiedPlatforms.includes(platform);
  if (verified) {
    return {
      platform,
      status: "verified",
      verifiedPlatforms: [...verifiedPlatforms],
    };
  }

  const osLabel = formatPlatformDisplayName(platform);
  const verifiedLabels =
    verifiedPlatforms.length > 0
      ? verifiedPlatforms.map((p) => formatPlatformDisplayName(p)).join(", ")
      : "none";
  return {
    platform,
    status: "unverified",
    verifiedPlatforms: [...verifiedPlatforms],
    warning: `Strict isolation for "${harnessId}" is unverified on ${osLabel} (empirically verified on: ${verifiedLabels}). Launch remains allowed with full fail-closed checks; see docs/harness-compatibility.md.`,
  };
}

export function resolvePlatformVerification(
  harnessId: string,
  capabilities: Capabilities | null,
  platform: NodeJS.Platform = process.platform,
): PlatformVerification | null {
  if (capabilities === null || !capabilities.strictIsolation) {
    return null;
  }

  if (capabilities.verifiedPlatforms !== undefined) {
    return buildPlatformVerification(harnessId, capabilities.verifiedPlatforms, platform);
  }

  return buildPlatformVerification(harnessId, [platform], platform);
}

export function formatPlatformUnverifiedSuffix(
  platformVerification: PlatformVerification | null | undefined,
): string {
  return platformVerification?.status === "unverified"
    ? ` (unverified on ${formatPlatformDisplayName(platformVerification.platform)})`
    : "";
}

export function buildPlatformUnverifiedDiagnostic(
  harnessId: string,
  platformVerification: PlatformVerification,
): Diagnostic {
  const osLabel = formatPlatformDisplayName(platformVerification.platform);
  return {
    severity: "warning",
    code: "HARNESS_PLATFORM_UNVERIFIED",
    message:
      platformVerification.warning ??
      `Strict isolation for "${harnessId}" is unverified on ${osLabel}.`,
    remediation: `Strict isolation checks remain active, but live "${harnessId}" behavior on ${osLabel} has not yet been empirically verified. See docs/harness-compatibility.md.`,
  };
}

export interface Diagnostic {
  readonly severity: "info" | "warning" | "error";
  readonly code: string;
  readonly message: string;
  readonly remediation?: string;
}

export type AmbientSourceStatus = "suppressed" | "allowed" | "blocking" | "unmanaged";

export interface AmbientSource {
  readonly category: string;
  readonly path: string;
  readonly status: AmbientSourceStatus;
  readonly entries?: readonly string[];
  readonly detail: string;
  readonly remediation?: string;
}

/** A skill the session will load, as ambient scans need it to detect same-name collisions. */
export interface SelectedSkillRef {
  readonly id: string;
  readonly visibleName: string;
  readonly frontmatterName: string;
  readonly integrity: string;
}

export interface DryRunValidationContext {
  readonly installation: HarnessInstallation | null;
  readonly profile: LoadedProfile;
  readonly projectRealPath: string;
  readonly selectedSkillNames: readonly string[];
  readonly selectedSkills?: readonly SelectedSkillRef[];
  readonly nativeArgs: readonly string[];
  readonly env: EnvMap;
}

export interface LaunchContext {
  readonly sessionId: string;
  readonly installation: HarnessInstallation;
  readonly profile: LoadedProfile;
  readonly projectRealPath: string;
  readonly runtimeDir: string;
  readonly environment: CompiledEnvironment;
  readonly instructionsFile?: string;
  readonly skillsDir: string;
  readonly skills: readonly MaterializedSkill[];
  readonly nativeArgs: readonly string[];
  readonly env: EnvMap;
}

export interface LaunchSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: EnvMap;
}

export interface HarnessAdapter {
  readonly id: string;
  readonly displayName?: string;
  readonly version: string;
  detect(env?: EnvMap): Promise<HarnessInstallation | null>;
  capabilities(installation: HarnessInstallation, env?: EnvMap): Promise<Capabilities>;
  validate(context: LaunchContext): Promise<Diagnostic[]>;
  validateDryRun?(context: DryRunValidationContext): Promise<Diagnostic[]>;
  inspectAmbient?(
    env: EnvMap,
    projectRealPath?: string,
    selectedSkills?: readonly SelectedSkillRef[],
  ): Promise<AmbientSource[]>;
  prepare(context: LaunchContext): Promise<LaunchSpec>;
  cleanup(session: SessionManifest): Promise<void>;
}
