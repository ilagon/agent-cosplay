import type { LoadedProfile } from "../config/load.ts";
import type { CompiledEnvironment, MaterializedSkill } from "../runtime/compiler.ts";
import type { EnvMap, SessionManifest } from "../types.ts";

export interface HarnessInstallation {
  readonly id: string;
  readonly executable: string;
  readonly version: string;
}

export interface Capabilities {
  readonly strictIsolation: boolean;
  readonly notes?: string;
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
