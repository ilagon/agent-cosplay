import type { LoadedProfile } from "../config/load.ts";
import { resolveCosplayPaths, type CosplayPaths } from "../config/paths.ts";
import type { CosplayConfig } from "../config/schemas.ts";
import type { HarnessAdapter, LaunchSpec } from "../harnesses/adapter.ts";
import { getHarnessAdapter } from "../harnesses/registry.ts";
import { resolveProfileSkills } from "../skills/resolve.ts";
import type { EnvMap, SessionManifest, SessionStatus } from "../types.ts";
import { compileEnvironment } from "./compiler.ts";
import { resolveSessionInputs } from "./resolve.ts";
import {
  allocateSessionPaths,
  buildInitialSessionManifest,
  ensureSessionRuntimeDir,
  writeSessionManifest,
} from "./session.ts";
import { spawnWithSignalForwarding } from "../util/spawn.ts";

export interface RunSessionOptions {
  readonly projectPath: string;
  readonly profile?: string;
  readonly harness?: string;
  readonly nativeArgs?: readonly string[];
  readonly cwd?: string;
  readonly env?: EnvMap;
}

export interface RunSessionResult {
  readonly exitCode: number;
  readonly manifest: SessionManifest;
}

async function resolveLaunchInputs(
  options: RunSessionOptions,
  paths: CosplayPaths,
  callerCwd: string,
): Promise<{
  projectRealPath: string;
  cosplayConfig: CosplayConfig;
  profile: LoadedProfile;
  adapter: HarnessAdapter;
}> {
  const resolved = await resolveSessionInputs({
    target: options.projectPath,
    callerCwd,
    paths,
    cliProfile: options.profile,
    cliHarness: options.harness,
  });

  return {
    projectRealPath: resolved.target.realPath,
    cosplayConfig: resolved.cosplayConfig,
    profile: resolved.profile,
    adapter: getHarnessAdapter(resolved.harnessId.value),
  };
}

interface ChildOutcome {
  readonly exitCode: number;
  readonly status: SessionStatus;
  readonly signal?: string;
}

async function spawnAndWait(spec: LaunchSpec): Promise<ChildOutcome> {
  const result = await spawnWithSignalForwarding([spec.executable, ...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
  });

  if (result.signal !== null) {
    return { exitCode: result.code, status: "interrupted", signal: result.signal };
  }

  // If a signal was forwarded and the child caught it and exited cleanly (0),
  // treat the session as completed rather than interrupted.
  if (result.forwardedSignal !== null && result.code !== 0) {
    return { exitCode: result.code, status: "interrupted", signal: result.forwardedSignal };
  }

  return {
    exitCode: result.code,
    status: result.code === 0 ? "completed" : "failed",
  };
}

export async function runSession(options: RunSessionOptions): Promise<RunSessionResult> {
  const env = options.env ?? process.env;
  const callerCwd = options.cwd ?? process.cwd();
  const paths = resolveCosplayPaths(env);

  const { projectRealPath, cosplayConfig, profile, adapter } = await resolveLaunchInputs(
    options,
    paths,
    callerCwd,
  );

  const installation = await adapter.detect(env);
  if (!installation) {
    throw new Error(`Harness "${adapter.id}" is not installed or could not be detected.`);
  }

  const capabilities = await adapter.capabilities(installation, env);
  if (!capabilities.strictIsolation) {
    const detail = capabilities.notes ? `: ${capabilities.notes}` : "";
    throw new Error(
      `Harness "${adapter.id}" cannot establish strict profile isolation${detail}. Launch blocked.`,
    );
  }

  // Pure read-only validation of all profile + global skill references against lockfile & registry.
  // Fails closed with concrete remediation before any environment or session state is created.
  const resolvedSkills = await resolveProfileSkills({
    profileName: profile.name,
    profileSkills: profile.skills,
    globalSkills: cosplayConfig.skills,
    paths,
  });

  // Compile content-addressed, immutable environment atomically.
  const compiledEnv = await compileEnvironment({
    paths,
    cosplayConfig,
    profile,
    skills: resolvedSkills,
    harnessId: adapter.id,
    harnessVersion: installation.version,
    adapterVersion: adapter.version,
  });

  const session = allocateSessionPaths(paths);

  const launchContext = {
    sessionId: session.sessionId,
    installation,
    profile,
    projectRealPath,
    runtimeDir: session.runtimeDir,
    environment: compiledEnv,
    instructionsFile: compiledEnv.instructionsFile,
    skillsDir: compiledEnv.skillsDir,
    skills: compiledEnv.skills,
    nativeArgs: options.nativeArgs ?? [],
    env,
  };

  const diagnostics = await adapter.validate(launchContext);
  const errors = diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    const details = errors
      .map((d) => (d.remediation ? `${d.message} (${d.remediation})` : d.message))
      .join("\n");
    throw new Error(`Harness "${adapter.id}" validation failed:\n${details}`);
  }

  await ensureSessionRuntimeDir(session);
  const spec = await adapter.prepare(launchContext);

  const initialManifest = buildInitialSessionManifest({
    session,
    environment: compiledEnv,
    projectRealPath,
  });
  await writeSessionManifest(session.manifestPath, initialManifest);

  let outcome: ChildOutcome;
  try {
    outcome = await spawnAndWait(spec);
  } catch (err) {
    const failedManifest: SessionManifest = {
      ...initialManifest,
      ended_at: new Date().toISOString(),
      status: "failed",
      exit_code: 1,
    };
    await writeSessionManifest(session.manifestPath, failedManifest);
    await adapter.cleanup(failedManifest);
    throw err;
  }

  const finalManifest: SessionManifest = {
    ...initialManifest,
    ended_at: new Date().toISOString(),
    status: outcome.status,
    exit_code: outcome.exitCode,
    ...(outcome.signal !== undefined ? { signal: outcome.signal } : {}),
  };

  await writeSessionManifest(session.manifestPath, finalManifest);
  await adapter.cleanup(finalManifest);

  return { exitCode: outcome.exitCode, manifest: finalManifest };
}
