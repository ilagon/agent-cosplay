import { access, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { listHarnesses, type ListedHarness } from "../commands/harness.ts";
import { listProfiles } from "../commands/profile.ts";
import { loadCosplayConfig } from "../config/load.ts";
import { resolveCosplayPaths } from "../config/paths.ts";
import { redactText } from "../diagnostics/redaction.ts";
import { getHarnessAdapter, isRegisteredHarnessId } from "../harnesses/registry.ts";
import { listProjects, loadProjectsConfig, type ListedProject } from "../projects/registry.ts";
import { inspectSession, type InspectSessionResult } from "../runtime/inspect.ts";
import { runSession, type RunSessionOptions, type RunSessionResult } from "../runtime/launch.ts";
import type { EnvMap } from "../types.ts";
import {
  createClackPromptAdapter,
  isInteractiveTty,
  type PromptAdapter,
  type PromptOption,
} from "./prompts.ts";

export interface InteractiveLauncherOptions {
  readonly cwd?: string;
  readonly env?: EnvMap;
  readonly isTTY?: boolean;
  readonly prompts?: PromptAdapter;
  readonly onLaunch?: (opts: RunSessionOptions) => Promise<RunSessionResult>;
  readonly inspectFn?: typeof inspectSession;
  readonly listHarnessesFn?: typeof listHarnesses;
}

export type InteractiveLauncherResult =
  | { readonly outcome: "non-tty"; readonly exitCode: 1 }
  | { readonly outcome: "cancelled"; readonly exitCode: 0 }
  | { readonly outcome: "blocked"; readonly exitCode: 1; readonly reason: string }
  | {
      readonly outcome: "launched";
      readonly exitCode: number;
      readonly launchOptions: RunSessionOptions;
    };

export function formatLaunchPreview(inspection: InspectSessionResult): string {
  const lines: string[] = [];

  const projectLabel =
    inspection.project.kind === "alias" && inspection.project.alias
      ? `${inspection.project.alias} (${inspection.project.realPath})`
      : inspection.project.realPath;
  lines.push(`Project: ${projectLabel}`);
  lines.push(`Profile: ${inspection.profile.name}`);

  const versionLabel = inspection.harness.installation?.version ?? "not installed";
  lines.push(
    `Harness: ${inspection.harness.id} (${versionLabel}, isolation: ${inspection.harness.isolationStatus})`,
  );

  lines.push(`Skills (${inspection.skills.length}):`);
  if (inspection.skills.length === 0) {
    lines.push("  (none)");
  } else {
    for (const skill of inspection.skills) {
      lines.push(`  - ${skill.id} (${skill.origin})`);
    }
  }

  const warnings = inspection.diagnostics.filter((d) => d.severity === "warning");
  if (warnings.length > 0) {
    lines.push(`Warnings (${warnings.length}):`);
    for (const warning of warnings) {
      lines.push(`  ! [${warning.code}] ${warning.message}`);
      if (warning.remediation) {
        lines.push(`      remediation: ${warning.remediation}`);
      }
    }
  }

  const errors = inspection.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    lines.push(`Errors (${errors.length}):`);
    for (const err of errors) {
      lines.push(`  x [${err.code}] ${err.message}`);
      if (err.remediation) {
        lines.push(`      remediation: ${err.remediation}`);
      }
    }
  }

  return lines.join("\n");
}

async function resolveAvailableHarnesses(
  env: EnvMap,
  listHarnessesFn: typeof listHarnesses,
  configuredDefaultIds: readonly (string | undefined)[],
): Promise<ListedHarness[]> {
  const base = await listHarnessesFn(env);
  const seen = new Set(base.map((h) => h.id));
  const extra: ListedHarness[] = [];

  for (const id of configuredDefaultIds) {
    if (!id || seen.has(id) || !isRegisteredHarnessId(id)) {
      continue;
    }
    seen.add(id);
    const adapter = getHarnessAdapter(id);
    const installation = await adapter.detect(env);
    if (!installation) {
      extra.push({
        id: adapter.id,
        displayName: adapter.displayName ?? adapter.id,
        adapterVersion: adapter.version,
        installed: false,
        version: null,
        executable: null,
        strictIsolation: false,
        notes: "Not installed or not found on PATH.",
      });
    } else {
      const caps = await adapter.capabilities(installation, env);
      extra.push({
        id: adapter.id,
        displayName: adapter.displayName ?? adapter.id,
        adapterVersion: adapter.version,
        installed: true,
        version: installation.version,
        executable: installation.executable,
        strictIsolation: caps.strictIsolation,
        notes: caps.notes ?? null,
      });
    }
  }

  return [...base, ...extra];
}

function pickInitialProfile(
  profiles: readonly { readonly name: string }[],
  preferred: string | undefined,
): string {
  if (preferred && profiles.some((p) => p.name === preferred)) {
    return preferred;
  }
  return profiles[0]!.name;
}

function pickInitialHarness(
  harnesses: readonly ListedHarness[],
  preferred: string | undefined,
): string {
  if (preferred && harnesses.some((h) => h.id === preferred)) {
    return preferred;
  }
  const firstReady = harnesses.find((h) => h.installed && h.strictIsolation);
  if (firstReady) {
    return firstReady.id;
  }
  return harnesses[0]!.id;
}

export async function runInteractiveLauncher(
  options: InteractiveLauncherOptions = {},
): Promise<InteractiveLauncherResult> {
  const env = options.env ?? process.env;
  const callerCwd = options.cwd ?? process.cwd();
  const isTTY = options.isTTY ?? isInteractiveTty();

  if (!isTTY) {
    return { outcome: "non-tty", exitCode: 1 };
  }

  const prompts = options.prompts ?? createClackPromptAdapter();
  const inspectFn = options.inspectFn ?? inspectSession;
  const listHarnessesFn = options.listHarnessesFn ?? listHarnesses;
  const onLaunch = options.onLaunch ?? runSession;
  const paths = resolveCosplayPaths(env);

  try {
    await access(paths.cosplayFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `Cosplay is not initialized in ${paths.configDir}. Run "cosplay init" first.`,
      );
    }
    throw err;
  }

  const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);
  const listedProjects = await listProjects(paths);
  const projectsConfig = await loadProjectsConfig(paths.projectsFile);
  const profiles = await listProfiles(paths);

  if (profiles.length === 0) {
    throw new Error('No profiles found. Create one with "cosplay profile create <name>".');
  }

  const harnesses = await resolveAvailableHarnesses(env, listHarnessesFn, [
    cosplayConfig.default_harness,
    ...listedProjects.map((p) => p.default_harness),
    ...profiles.map((p) => p.default_harness),
  ]);

  if (harnesses.length === 0) {
    throw new Error("No harnesses are registered.");
  }

  prompts.intro("cosplay — Same agent. Different character.");

  // 1. Project selection (registered or current directory)
  const callerCwdReal = await realpath(callerCwd).catch(() => resolve(callerCwd));
  let matchedProjectAlias: string | undefined;
  const projectOptions: PromptOption<string>[] = [
    {
      value: "__cwd__",
      label: `Current directory (${callerCwd})`,
      hint: callerCwdReal !== callerCwd ? callerCwdReal : "unregistered path",
    },
  ];

  for (const proj of listedProjects) {
    const projReal = await realpath(proj.resolved_path).catch(() => resolve(proj.resolved_path));
    if (matchedProjectAlias === undefined && projReal === callerCwdReal) {
      matchedProjectAlias = proj.alias;
    }
    const defaults: string[] = [];
    if (proj.default_profile) {
      defaults.push(`profile=${proj.default_profile}`);
    }
    if (proj.default_harness) {
      defaults.push(`harness=${proj.default_harness}`);
    }
    const meta = defaults.length > 0 ? ` (${defaults.join(", ")})` : "";
    projectOptions.push({
      value: `alias:${proj.alias}`,
      label: proj.alias,
      hint: `${proj.path}${meta}`,
    });
  }

  const initialProjectValue =
    matchedProjectAlias !== undefined ? `alias:${matchedProjectAlias}` : "__cwd__";

  const projectChoice = await prompts.select({
    message: "Select project",
    options: projectOptions,
    initialValue: initialProjectValue,
  });

  if (prompts.isCancel(projectChoice)) {
    prompts.cancel("Launch cancelled.");
    return { outcome: "cancelled", exitCode: 0 };
  }

  let selectedProjectTarget = ".";
  let selectedProjectEntry: ListedProject | undefined;
  if (projectChoice.startsWith("alias:")) {
    const alias = projectChoice.slice("alias:".length);
    selectedProjectTarget = alias;
    selectedProjectEntry = listedProjects.find((p) => p.alias === alias);
  }

  const projectDefaults =
    selectedProjectEntry !== undefined
      ? projectsConfig.projects[selectedProjectEntry.alias]
      : undefined;

  // 2. Profile selection (normal precedence: project default > global default)
  const preferredProfile = projectDefaults?.default_profile ?? cosplayConfig.default_profile;
  const initialProfile = pickInitialProfile(profiles, preferredProfile);
  const profileOptions: PromptOption<string>[] = profiles.map((p) => ({
    value: p.name,
    label: p.is_default ? `${p.name} (default)` : p.name,
    ...(p.description ? { hint: p.description } : {}),
  }));

  const selectedProfile = await prompts.select({
    message: "Select profile",
    options: profileOptions,
    initialValue: initialProfile,
  });

  if (prompts.isCancel(selectedProfile)) {
    prompts.cancel("Launch cancelled.");
    return { outcome: "cancelled", exitCode: 0 };
  }

  const chosenProfile = profiles.find((p) => p.name === selectedProfile);

  // 3. Harness selection (normal precedence: project default > profile default > global default)
  const preferredHarness =
    projectDefaults?.default_harness ??
    chosenProfile?.default_harness ??
    cosplayConfig.default_harness;
  const initialHarness = pickInitialHarness(harnesses, preferredHarness);
  const harnessOptions: PromptOption<string>[] = harnesses.map((h) => {
    const statusParts = [
      h.installed ? (h.version ?? "installed") : "not installed",
      h.installed ? (h.strictIsolation ? "strict:yes" : "strict:no") : "strict:-",
    ];
    return {
      value: h.id,
      label: h.displayName !== h.id ? `${h.id} (${h.displayName})` : h.id,
      hint: statusParts.join(", "),
    };
  });

  const selectedHarness = await prompts.select({
    message: "Select harness",
    options: harnessOptions,
    initialValue: initialHarness,
  });

  if (prompts.isCancel(selectedHarness)) {
    prompts.cancel("Launch cancelled.");
    return { outcome: "cancelled", exitCode: 0 };
  }

  // 4. Read-only inspection preview BEFORE confirmation
  let inspection: InspectSessionResult;
  try {
    inspection = await inspectFn({
      projectPath: selectedProjectTarget,
      profile: selectedProfile,
      harness: selectedHarness,
      nativeArgs: [],
      cwd: callerCwd,
      env,
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const reason = redactText(raw, env);
    prompts.note(reason, "Resolution error");
    prompts.logError("Launch blocked due to resolution error above.");
    return { outcome: "blocked", exitCode: 1, reason };
  }

  prompts.note(formatLaunchPreview(inspection), "Launch preview");

  if (!inspection.readyToLaunch) {
    const reason = "Launch blocked due to resolution or isolation errors above.";
    prompts.logError(reason);
    return { outcome: "blocked", exitCode: 1, reason };
  }

  // 5. Confirm and launch
  const confirmed = await prompts.confirm({
    message: `Launch ${selectedHarness} with profile "${selectedProfile}" in ${inspection.project.realPath}?`,
    initialValue: true,
  });

  if (prompts.isCancel(confirmed) || !confirmed) {
    prompts.cancel("Launch cancelled.");
    return { outcome: "cancelled", exitCode: 0 };
  }

  const launchOptions: RunSessionOptions = {
    projectPath: selectedProjectTarget,
    profile: selectedProfile,
    harness: selectedHarness,
    nativeArgs: [],
    cwd: callerCwd,
    env,
  };

  const result = await onLaunch(launchOptions);
  return {
    outcome: "launched",
    exitCode: result.exitCode,
    launchOptions,
  };
}
