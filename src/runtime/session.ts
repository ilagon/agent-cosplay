import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic.ts";
import type { LoadedProfile } from "../config/load.ts";
import type { CosplayPaths } from "../config/paths.ts";
import type { SessionManifest } from "../types.ts";

export type { SessionManifest, SessionStatus } from "../types.ts";

export interface CompiledSessionRuntime {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly manifestPath: string;
  readonly runtimeDir: string;
  readonly instructionsFile?: string;
}

export async function compileSessionRuntime(
  paths: CosplayPaths,
  profile: LoadedProfile,
): Promise<CompiledSessionRuntime> {
  const sessionId = randomUUID();
  const sessionDir = join(paths.sessionsDir, sessionId);
  const runtimeDir = join(sessionDir, "runtime");
  const manifestPath = join(sessionDir, "manifest.json");

  await mkdir(runtimeDir, { recursive: true });

  let instructionsFile: string | undefined;
  if (profile.instructionsContent !== undefined && profile.instructionsContent.length > 0) {
    instructionsFile = join(runtimeDir, "AGENTS.md");
    await atomicWriteFile(instructionsFile, `${profile.instructionsContent.trimEnd()}\n`);
  }

  return {
    sessionId,
    sessionDir,
    manifestPath,
    runtimeDir,
    instructionsFile,
  };
}

export async function writeSessionManifest(
  manifestPath: string,
  manifest: SessionManifest,
): Promise<void> {
  await atomicWriteFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
