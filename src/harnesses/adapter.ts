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
  readonly version: string;
  detect(): Promise<HarnessInstallation | null>;
  capabilities(installation: HarnessInstallation): Promise<Capabilities>;
  validate(context: LaunchContext): Promise<Diagnostic[]>;
  prepare(context: LaunchContext): Promise<LaunchSpec>;
  cleanup(session: SessionManifest): Promise<void>;
}
