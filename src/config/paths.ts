import { isAbsolute, relative, resolve } from "node:path";
import type { EnvMap } from "../types.ts";
import {
  getEnvValue,
  getPathModule,
  isPlatformAbsolutePath,
  isWindowsPlatform,
  resolveHomeDir,
} from "./platform.ts";

export interface CosplayPaths {
  readonly homeDir: string;
  readonly configDir: string;
  readonly cosplayFile: string;
  readonly projectsFile: string;
  readonly commonInstructionsFile: string;
  readonly profilesDir: string;
  readonly skillsLockFile: string;
  readonly dataDir: string;
  readonly registryDir: string;
  readonly environmentsDir: string;
  readonly sessionsDir: string;
  readonly tmpDir: string;
}

export function resolveCosplayPaths(
  env: EnvMap = process.env,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): CosplayPaths {
  const pathMod = getPathModule(platform);
  const resolvedHomeDir =
    homeDir !== undefined && homeDir.trim().length > 0
      ? homeDir
      : resolveHomeDir(env, platform);

  const rawConfigDir = getEnvValue(env, "COSPLAY_CONFIG_DIR", platform)?.trim();
  const configDir = rawConfigDir
    ? pathMod.resolve(expandUserPath(rawConfigDir, resolvedHomeDir, platform))
    : pathMod.join(resolvedHomeDir, ".cosplay");

  const rawDataDir = getEnvValue(env, "COSPLAY_DATA_DIR", platform)?.trim();
  let dataDir: string;
  if (rawDataDir) {
    dataDir = pathMod.resolve(expandUserPath(rawDataDir, resolvedHomeDir, platform));
  } else {
    const xdgDataHome = getEnvValue(env, "XDG_DATA_HOME", platform)?.trim();
    if (xdgDataHome && isPlatformAbsolutePath(xdgDataHome, platform)) {
      dataDir = pathMod.join(xdgDataHome, "cosplay");
    } else if (isWindowsPlatform(platform)) {
      const localAppData = getEnvValue(env, "LOCALAPPDATA", platform)?.trim();
      const dataRoot =
        localAppData && isPlatformAbsolutePath(localAppData, platform)
          ? localAppData
          : pathMod.join(resolvedHomeDir, "AppData", "Local");
      dataDir = pathMod.join(dataRoot, "cosplay");
    } else {
      dataDir = pathMod.join(resolvedHomeDir, ".local", "share", "cosplay");
    }
  }

  return {
    homeDir: resolvedHomeDir,
    configDir,
    cosplayFile: pathMod.join(configDir, "cosplay.yaml"),
    projectsFile: pathMod.join(configDir, "projects.yaml"),
    commonInstructionsFile: pathMod.join(configDir, "AGENTS.md"),
    profilesDir: pathMod.join(configDir, "profiles"),
    skillsLockFile: pathMod.join(configDir, "skills.lock.yaml"),
    dataDir,
    registryDir: pathMod.join(dataDir, "registry"),
    environmentsDir: pathMod.join(dataDir, "environments"),
    sessionsDir: pathMod.join(dataDir, "sessions"),
    tmpDir: pathMod.join(dataDir, "tmp"),
  };
}

export function expandUserPath(
  rawPath: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathMod = getPathModule(platform);
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return pathMod.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function resolveRelativeToFile(
  rawPath: string,
  declaringFile: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathMod = getPathModule(platform);
  const expanded = expandUserPath(rawPath, homeDir, platform);
  if (pathMod.isAbsolute(expanded)) {
    return pathMod.resolve(expanded);
  }
  return pathMod.resolve(pathMod.dirname(declaringFile), expanded);
}

const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function resolveCompiledEnvironmentDir(
  paths: CosplayPaths,
  profileName: string,
  harnessId: string,
  contentHash: string,
): string {
  for (const [label, segment] of [
    ["profile name", profileName],
    ["harness ID", harnessId],
    ["content hash", contentHash],
  ] as const) {
    if (!SAFE_SEGMENT_PATTERN.test(segment) || segment.includes("..")) {
      throw new Error(`Invalid ${label} "${segment}" for compiled environment directory.`);
    }
  }

  const root = resolve(paths.environmentsDir);
  const target = resolve(root, profileName, harnessId, contentHash);
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    throw new Error(`Compiled environment path escaped environments root: ${target}`);
  }
  return target;
}
