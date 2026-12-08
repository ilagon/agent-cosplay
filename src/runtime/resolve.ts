import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  expandUserPath,
  resolveRelativeToFile,
  type CosplayPaths,
} from "../config/paths.ts";
import { loadCosplayConfig, loadProfile, type LoadedProfile } from "../config/load.ts";
import type { CosplayConfig } from "../config/schemas.ts";
import {
  isUncPath,
  isWindowsDrivePath,
  isWindowsPlatform,
  pathsEqual,
} from "../config/platform.ts";
import {
  loadProjectsConfig,
  validateDirectoryRealPath,
  type ProjectEntry,
  type ProjectsConfig,
} from "../projects/registry.ts";

export type ProfileResolutionSource = "cli" | "project" | "global";
export type HarnessResolutionSource = "cli" | "project" | "profile" | "global";

export interface ResolvedValue<TSource extends string> {
  readonly value: string;
  readonly source: TSource;
}

export interface ResolveProfileInput {
  readonly cliProfile?: string;
  readonly projectDefaultProfile?: string;
  readonly globalDefaultProfile?: string;
  readonly cosplayFile?: string;
  readonly projectsFile?: string;
}

export interface ResolveHarnessInput {
  readonly cliHarness?: string;
  readonly projectDefaultHarness?: string;
  readonly profileDefaultHarness?: string;
  readonly globalDefaultHarness?: string;
  readonly cosplayFile?: string;
  readonly profileFile?: string;
  readonly projectsFile?: string;
}

export interface ResolveProjectTargetInput {
  readonly target: string;
  readonly callerCwd: string;
  readonly paths: CosplayPaths;
  readonly projectsConfig: ProjectsConfig;
  readonly platform?: NodeJS.Platform;
}

export interface ResolvedProjectTarget {
  readonly kind: "path" | "alias";
  readonly realPath: string;
  readonly alias?: string;
  readonly project?: ProjectEntry;
}

export function isExplicitPath(target: string): boolean {
  return (
    target === "." ||
    target === ".." ||
    target === "~" ||
    target.startsWith("./") ||
    target.startsWith("../") ||
    target.startsWith(".\\") ||
    target.startsWith("..\\") ||
    target.startsWith("/") ||
    target.startsWith("\\") ||
    target.startsWith("~/") ||
    target.startsWith("~\\") ||
    isWindowsDrivePath(target) ||
    isUncPath(target) ||
    target.includes("/") ||
    target.includes("\\")
  );
}

async function statIfExists(filePath: string) {
  try {
    return await stat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

export async function resolveProjectTarget(
  input: ResolveProjectTargetInput,
): Promise<ResolvedProjectTarget> {
  const { target, callerCwd, paths, projectsConfig } = input;
  const platform = input.platform ?? process.platform;
  const isWin = isWindowsPlatform(platform);
  const localExample = isWin ? `.\\${target}` : `./${target}`;
  const absoluteExample = isWin ? "C:\\path\\to\\project" : "/path/to/project";

  if (target.trim().length === 0) {
    throw new Error("Project target must not be empty.");
  }

  if (isExplicitPath(target)) {
    const expanded = expandUserPath(target, paths.homeDir);
    const absolute = resolve(callerCwd, expanded);
    const realPath = await validateDirectoryRealPath(absolute, "Project path");
    return {
      kind: "path",
      realPath,
    };
  }

  const registered = Object.hasOwn(projectsConfig.projects, target)
    ? projectsConfig.projects[target]
    : undefined;
  const localCandidate = resolve(callerCwd, target);
  const localInfo = await statIfExists(localCandidate);

  if (registered) {
    const resolvedRegisteredPath = resolveRelativeToFile(
      registered.path,
      paths.projectsFile,
      paths.homeDir,
    );
    const aliasRealPath = await validateDirectoryRealPath(
      resolvedRegisteredPath,
      `Registered project "${target}" path`,
    );

    if (localInfo !== null) {
      let localRealPath: string | null = null;
      if (localInfo.isDirectory()) {
        localRealPath = await realpath(localCandidate).catch(() => null);
      }

      if (localRealPath === null || !pathsEqual(localRealPath, aliasRealPath)) {
        throw new Error(
          `Ambiguous target "${target}": matches both registered project alias "${target}" (${aliasRealPath}) and local path "${localCandidate}". Use "${localExample}" for the local path, or pass the explicit path "${aliasRealPath}".`,
        );
      }
    }

    return {
      kind: "alias",
      alias: target,
      realPath: aliasRealPath,
      project: registered,
    };
  }

  if (localInfo !== null) {
    throw new Error(
      `Ambiguous target "${target}": not a registered project alias, but a local path exists at "${localCandidate}". Use "${localExample}" to launch the local path explicitly, or register it with "cosplay project add ${localExample} --name ${target}".`,
    );
  }

  throw new Error(
    `Unknown project alias "${target}". Register it with "cosplay project add <path> --name ${target}" or pass an explicit path (e.g. "${localExample}", "${absoluteExample}").`,
  );
}

export interface ResolveSessionInputsInput {
  readonly target: string;
  readonly callerCwd: string;
  readonly paths: CosplayPaths;
  readonly cliProfile?: string;
  readonly cliHarness?: string;
}

export interface ResolvedSessionInputs {
  readonly target: ResolvedProjectTarget;
  readonly cosplayConfig: CosplayConfig;
  readonly profileName: ResolvedValue<ProfileResolutionSource>;
  readonly profile: LoadedProfile;
  readonly harnessId: ResolvedValue<HarnessResolutionSource>;
}

/**
 * The single read-only resolution of project, config, profile and harness shared by
 * `run`/`as` (launch) and `inspect`, so inspect always explains what a launch would do.
 */
export async function resolveSessionInputs(
  input: ResolveSessionInputsInput,
): Promise<ResolvedSessionInputs> {
  const { paths } = input;
  const projectsConfig = await loadProjectsConfig(paths.projectsFile);
  const target = await resolveProjectTarget({
    target: input.target,
    callerCwd: input.callerCwd,
    paths,
    projectsConfig,
  });

  const cosplayConfig = await loadCosplayConfig(paths.cosplayFile);

  const profileName = resolveProfileName({
    cliProfile: input.cliProfile,
    projectDefaultProfile: target.project?.default_profile,
    globalDefaultProfile: cosplayConfig.default_profile,
    cosplayFile: paths.cosplayFile,
    projectsFile: paths.projectsFile,
  });

  const profile = await loadProfile(profileName.value, paths);

  const harnessId = resolveHarnessId({
    cliHarness: input.cliHarness,
    projectDefaultHarness: target.project?.default_harness,
    profileDefaultHarness: profile.defaultHarness,
    globalDefaultHarness: cosplayConfig.default_harness,
    cosplayFile: paths.cosplayFile,
    profileFile: profile.profileFile,
    projectsFile: paths.projectsFile,
  });

  return { target, cosplayConfig, profileName, profile, harnessId };
}

export function resolveProfileName(
  input: ResolveProfileInput,
): ResolvedValue<ProfileResolutionSource> {
  if (input.cliProfile !== undefined) {
    if (input.cliProfile.trim().length === 0) {
      throw new Error("Profile name passed via -p/--profile must not be empty.");
    }
    return { value: input.cliProfile, source: "cli" };
  }

  if (input.projectDefaultProfile !== undefined) {
    return { value: input.projectDefaultProfile, source: "project" };
  }

  if (input.globalDefaultProfile !== undefined) {
    return { value: input.globalDefaultProfile, source: "global" };
  }

  const hints: string[] = ["Pass -p <profile>"];
  if (input.projectsFile) {
    hints.push(`set default_profile in ${input.projectsFile}`);
  }
  if (input.cosplayFile) {
    hints.push(`set default_profile in ${input.cosplayFile}`);
  }
  throw new Error(`No profile could be resolved. ${hints.join(", or ")}.`);
}

export function resolveHarnessId(
  input: ResolveHarnessInput,
): ResolvedValue<HarnessResolutionSource> {
  if (input.cliHarness !== undefined) {
    if (input.cliHarness.trim().length === 0) {
      throw new Error("Harness ID passed via -H/--harness must not be empty.");
    }
    return { value: input.cliHarness, source: "cli" };
  }

  if (input.projectDefaultHarness !== undefined) {
    return { value: input.projectDefaultHarness, source: "project" };
  }

  if (input.profileDefaultHarness !== undefined) {
    return { value: input.profileDefaultHarness, source: "profile" };
  }

  if (input.globalDefaultHarness !== undefined) {
    return { value: input.globalDefaultHarness, source: "global" };
  }

  const hints: string[] = ["Pass -H <harness>"];
  if (input.projectsFile) {
    hints.push(`set default_harness in ${input.projectsFile}`);
  }
  if (input.profileFile) {
    hints.push(`set default_harness in ${input.profileFile}`);
  }
  if (input.cosplayFile) {
    hints.push(`set default_harness in ${input.cosplayFile}`);
  }
  throw new Error(`No harness could be resolved. ${hints.join(", or ")}.`);
}
