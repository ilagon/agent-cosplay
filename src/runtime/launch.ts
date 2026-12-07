import { loadCosplayConfig, loadProfile, type LoadedProfile } from "../config/load.ts";
import { resolveCosplayPaths, type CosplayPaths } from "../config/paths.ts";
import type { HarnessAdapter, LaunchSpec } from "../harnesses/adapter.ts";
import { getHarnessAdapter } from "../harnesses/registry.ts";
import { loadProjectsConfig } from "../projects/registry.ts";
import {
  signalToExitCode,
  type EnvMap,
  type SessionManifest,
  type SessionStatus,
} from "../types.ts";
import {
  resolveHarnessId,
  resolveProfileName,
  resolveProjectTarget,
} from "./resolve.ts";
import { compileSessionRuntime, writeSessionManifest } from "./session.ts";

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

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

function filterDefinedEnv(env: EnvMap): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

async function resolveLaunchInputs(
  options: RunSessionOptions,
  paths: CosplayPaths,
  callerCwd: string,
): Promise<{
  projectRealPath: string;
  profile: LoadedProfile;
  adapter: HarnessAdapter;
}> {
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

  return {
    projectRealPath: resolvedTarget.realPath,
    profile,
    adapter: getHarnessAdapter(resolvedHarness.value),
  };
}

interface ChildOutcome {
  readonly exitCode: number;
  readonly status: SessionStatus;
  readonly signal?: string;
}

async function spawnAndWait(spec: LaunchSpec): Promise<ChildOutcome> {
  const child = Bun.spawn([spec.executable, ...spec.args], {
    cwd: spec.cwd,
    env: filterDefinedEnv(spec.env),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  let forwardedSignal: NodeJS.Signals | null = null;
  const listeners = new Map<NodeJS.Signals, () => void>();

  for (const sig of FORWARDED_SIGNALS) {
    const handler = () => {
      forwardedSignal ??= sig;
      try {
        child.kill(sig);
      } catch {
        // Child may already have exited.
      }
    };
    listeners.set(sig, handler);
    process.on(sig, handler);
  }

  try {
    await child.exited;
  } finally {
    for (const [sig, handler] of listeners) {
      process.off(sig, handler);
    }
  }

  const childSignal =
    child.signalCode === null
      ? undefined
      : typeof child.signalCode === "number"
        ? String(child.signalCode)
        : child.signalCode;

  if (childSignal !== undefined) {
    const exitCode = signalToExitCode(child.signalCode ?? childSignal);
    return { exitCode, status: "interrupted", signal: childSignal };
  }

  const exitCode =
    child.exitCode !== null
      ? child.exitCode
      : forwardedSignal !== null
        ? signalToExitCode(forwardedSignal)
        : 1;

  // If a signal was forwarded and the child caught it and exited cleanly (0),
  // treat the session as completed rather than interrupted.
  if (forwardedSignal !== null && exitCode !== 0) {
    return { exitCode, status: "interrupted", signal: forwardedSignal };
  }

  return {
    exitCode,
    status: exitCode === 0 ? "completed" : "failed",
  };
}

export async function runSession(options: RunSessionOptions): Promise<RunSessionResult> {
  const env = options.env ?? process.env;
  const callerCwd = options.cwd ?? process.cwd();
  const paths = resolveCosplayPaths(env);

  const { projectRealPath, profile, adapter } = await resolveLaunchInputs(
    options,
    paths,
    callerCwd,
  );

  const installation = await adapter.detect();
  if (!installation) {
    throw new Error(`Harness "${adapter.id}" is not installed or could not be detected.`);
  }

  const capabilities = await adapter.capabilities(installation);
  if (!capabilities.strictIsolation) {
    const detail = capabilities.notes ? `: ${capabilities.notes}` : "";
    throw new Error(
      `Harness "${adapter.id}" cannot establish strict profile isolation${detail}. Launch blocked.`,
    );
  }

  const compiled = await compileSessionRuntime(paths, profile);

  const launchContext = {
    sessionId: compiled.sessionId,
    installation,
    profile,
    projectRealPath,
    runtimeDir: compiled.runtimeDir,
    instructionsFile: compiled.instructionsFile,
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

  const spec = await adapter.prepare(launchContext);

  const initialManifest: SessionManifest = {
    schema_version: 1,
    session_id: compiled.sessionId,
    started_at: new Date().toISOString(),
    status: "running",
    profile: profile.name,
    project_real_path: projectRealPath,
    harness_id: adapter.id,
    harness_version: installation.version,
    adapter_version: adapter.version,
    runtime_path: compiled.runtimeDir,
  };
  await writeSessionManifest(compiled.manifestPath, initialManifest);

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
    await writeSessionManifest(compiled.manifestPath, failedManifest);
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

  await writeSessionManifest(compiled.manifestPath, finalManifest);
  await adapter.cleanup(finalManifest);

  return { exitCode: outcome.exitCode, manifest: finalManifest };
}
