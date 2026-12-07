import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { loadCosplayConfig, loadProfile, type LoadedProfile } from "../config/load.ts";
import { expandUserPath, resolveCosplayPaths, type CosplayPaths } from "../config/paths.ts";
import type { HarnessAdapter, LaunchSpec } from "../harnesses/adapter.ts";
import { getHarnessAdapter } from "../harnesses/registry.ts";
import {
  signalToExitCode,
  type EnvMap,
  type SessionManifest,
  type SessionStatus,
} from "../types.ts";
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

async function resolveProjectRealPath(
  rawPath: string,
  callerCwd: string,
  homeDir: string,
): Promise<string> {
  if (rawPath.trim().length === 0) {
    throw new Error("Project path must not be empty.");
  }

  const expanded = expandUserPath(rawPath, homeDir);
  const absolute = resolve(callerCwd, expanded);

  let info;
  try {
    info = await stat(absolute);
  } catch {
    throw new Error(`Project path does not exist: ${absolute}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Project path is not a directory: ${absolute}`);
  }
  return realpath(absolute);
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
  const projectRealPath = await resolveProjectRealPath(
    options.projectPath,
    callerCwd,
    paths.homeDir,
  );

  const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);

  const profileName = options.profile ?? cosplayConfig.default_profile;
  if (!profileName) {
    throw new Error(
      `No profile specified. Pass -p <profile> or set default_profile in ${paths.cosplayFile}`,
    );
  }

  const profile = await loadProfile(profileName, paths);

  const harnessId = options.harness ?? profile.defaultHarness ?? cosplayConfig.default_harness;
  if (!harnessId) {
    throw new Error(
      `No harness specified. Pass -H <harness> or set default_harness in ${profile.profileFile} or ${paths.cosplayFile}`,
    );
  }

  return {
    projectRealPath,
    profile,
    adapter: getHarnessAdapter(harnessId),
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
