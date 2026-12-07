import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic.ts";
import type { CosplayPaths } from "../config/paths.ts";
import type { SessionManifest, SessionSkillRecord } from "../types.ts";
import type { CompiledEnvironment } from "./compiler.ts";

export type { SessionManifest, SessionSkillRecord, SessionStatus } from "../types.ts";

export interface SessionPaths {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly manifestPath: string;
  readonly runtimeDir: string;
}

export function allocateSessionPaths(paths: CosplayPaths): SessionPaths {
  const sessionId = randomUUID();
  const sessionDir = join(paths.sessionsDir, sessionId);
  const runtimeDir = join(sessionDir, "runtime");
  const manifestPath = join(sessionDir, "manifest.json");

  return {
    sessionId,
    sessionDir,
    manifestPath,
    runtimeDir,
  };
}

export async function ensureSessionRuntimeDir(session: SessionPaths): Promise<void> {
  await mkdir(session.runtimeDir, { recursive: true });
}

export function buildInitialSessionManifest(input: {
  readonly session: SessionPaths;
  readonly environment: CompiledEnvironment;
  readonly projectRealPath: string;
}): SessionManifest {
  const skills: SessionSkillRecord[] = input.environment.skills.map((skill) => ({
    id: skill.id,
    revision: skill.revision,
    digest: skill.integrity,
  }));

  return {
    schema_version: 1,
    session_id: input.session.sessionId,
    started_at: new Date().toISOString(),
    status: "running",
    profile: input.environment.profileName,
    profile_snapshot_hash: input.environment.profileSnapshotHash,
    project_real_path: input.projectRealPath,
    harness_id: input.environment.harnessId,
    harness_version: input.environment.harnessVersion,
    adapter_version: input.environment.adapterVersion,
    environment_path: input.environment.environmentDir,
    environment_cache_key: input.environment.cacheKey,
    skills,
    runtime_path: input.session.runtimeDir,
  };
}

export async function writeSessionManifest(
  manifestPath: string,
  manifest: SessionManifest,
): Promise<void> {
  await atomicWriteFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
