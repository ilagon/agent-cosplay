import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  Capabilities,
  Diagnostic,
  HarnessAdapter,
  HarnessInstallation,
  LaunchContext,
  LaunchSpec,
} from "./adapter.ts";
import type { EnvMap, SessionManifest } from "../types.ts";

const FAKE_BIN_PATH = resolve(import.meta.dir, "./fake-bin.ts");

/**
 * The fake harness re-runs the current executable on fake-bin.ts, which only exists when
 * Cosplay runs from source (tests, `bun run dev`). A compiled binary does not embed it, so
 * the fake harness is not offered there at all.
 */
export function isFakeHarnessAvailable(): boolean {
  return existsSync(FAKE_BIN_PATH);
}

export class FakeHarnessAdapter implements HarnessAdapter {
  readonly id = "fake";
  readonly displayName = "Fake Harness";
  readonly version = "0.1.0";

  async detect(_env?: EnvMap): Promise<HarnessInstallation | null> {
    return {
      id: this.id,
      executable: process.execPath,
      version: this.version,
    };
  }

  async capabilities(_installation: HarnessInstallation, _env?: EnvMap): Promise<Capabilities> {
    return {
      strictIsolation: true,
      notes: "Inert fake harness for testing and walking-skeleton verification",
    };
  }

  async validate(_context: LaunchContext): Promise<Diagnostic[]> {
    return [];
  }

  async prepare(context: LaunchContext): Promise<LaunchSpec> {
    const env: Record<string, string | undefined> = {
      ...context.env,
      COSPLAY_SESSION_ID: context.sessionId,
      COSPLAY_PROFILE: context.profile.name,
      COSPLAY_PROFILE_SNAPSHOT_HASH: context.environment.profileSnapshotHash,
      COSPLAY_ENVIRONMENT_DIR: context.environment.environmentDir,
      COSPLAY_ENVIRONMENT_CACHE_KEY: context.environment.cacheKey,
      COSPLAY_RUNTIME_DIR: context.runtimeDir,
      COSPLAY_SKILLS_DIR: context.skillsDir,
      ...(context.instructionsFile !== undefined
        ? { COSPLAY_INSTRUCTIONS_FILE: context.instructionsFile }
        : {}),
    };

    return {
      executable: context.installation.executable,
      args: [FAKE_BIN_PATH, ...context.nativeArgs],
      cwd: context.projectRealPath,
      env,
    };
  }

  async cleanup(_session: SessionManifest): Promise<void> {
    // Session runtime and manifest are retained for inspection; no external state to clean up.
  }
}
