import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { EnvMap } from "../types.ts";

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
  homeDir: string = env.HOME && env.HOME.trim().length > 0 ? env.HOME : homedir(),
): CosplayPaths {
  const rawConfigDir = env.COSPLAY_CONFIG_DIR?.trim();
  const configDir =
    rawConfigDir && isAbsolute(rawConfigDir)
      ? resolve(rawConfigDir)
      : join(homeDir, ".cosplay");
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  const dataRoot =
    xdgDataHome && isAbsolute(xdgDataHome)
      ? xdgDataHome
      : join(homeDir, ".local", "share");
  const dataDir = join(dataRoot, "cosplay");

  return {
    homeDir,
    configDir,
    cosplayFile: join(configDir, "cosplay.yaml"),
    projectsFile: join(configDir, "projects.yaml"),
    commonInstructionsFile: join(configDir, "AGENTS.md"),
    profilesDir: join(configDir, "profiles"),
    skillsLockFile: join(configDir, "skills.lock.yaml"),
    dataDir,
    registryDir: join(dataDir, "registry"),
    environmentsDir: join(dataDir, "environments"),
    sessionsDir: join(dataDir, "sessions"),
    tmpDir: join(dataDir, "tmp"),
  };
}

export function expandUserPath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/")) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function resolveRelativeToFile(
  rawPath: string,
  declaringFile: string,
  homeDir: string,
): string {
  const expanded = expandUserPath(rawPath, homeDir);
  if (isAbsolute(expanded)) {
    return resolve(expanded);
  }
  return resolve(dirname(declaringFile), expanded);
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
