import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { EnvMap } from "../types.ts";

const WINDOWS_DRIVE_PATH_PATTERN = /^[a-zA-Z]:/;
const WINDOWS_ROOTED_DRIVE_PATH_PATTERN = /^[a-zA-Z]:[\\/]/;
const WINDOWS_DRIVE_ROOT_PATTERN = /^[a-zA-Z]:[\\/]?$/;
const UNC_PATH_PATTERN = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;

export function isWindowsPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}

export function getPathModule(platform: NodeJS.Platform = process.platform) {
  return isWindowsPlatform(platform) ? win32 : posix;
}

export function getEnvValue(
  env: EnvMap,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (Object.hasOwn(env, name) && env[name] !== undefined) {
    return env[name];
  }
  if (!isWindowsPlatform(platform)) {
    return undefined;
  }

  const targetLower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === targetLower && env[key] !== undefined) {
      return env[key];
    }
  }
  return undefined;
}

export function resolveHomeDir(
  env: EnvMap = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (isWindowsPlatform(platform)) {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile && userProfile.length > 0) {
      return userProfile;
    }
  }

  const home = getEnvValue(env, "HOME", platform)?.trim();
  if (home && home.length > 0) {
    return home;
  }

  return homedir();
}

export function isWindowsDrivePath(value: string): boolean {
  return WINDOWS_DRIVE_PATH_PATTERN.test(value);
}

export function isWindowsDriveRoot(value: string): boolean {
  return WINDOWS_DRIVE_ROOT_PATTERN.test(value);
}

export function isUncPath(value: string): boolean {
  return UNC_PATH_PATTERN.test(value);
}

/**
 * Returns true when `value` is a rooted absolute path for `platform`.
 * On Windows this requires an explicit drive-letter root (`C:\...` or `C:/...`)
 * or UNC share (`\\server\share...`), rejecting POSIX/MSYS paths like `/c/Users/...`
 * and drive-relative paths like `\foo` or `C:foo`.
 */
export function isPlatformAbsolutePath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (isWindowsPlatform(platform)) {
    return WINDOWS_ROOTED_DRIVE_PATH_PATTERN.test(value) || isUncPath(value);
  }
  return posix.isAbsolute(value);
}

export function normalizePathForComparison(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathMod = getPathModule(platform);
  const sep = pathMod.sep;
  let normalized = pathMod.normalize(filePath);
  const root = pathMod.parse(normalized).root;

  while (normalized.length > root.length && normalized.endsWith(sep)) {
    normalized = normalized.slice(0, -1);
  }

  return isWindowsPlatform(platform) ? normalized.toLowerCase() : normalized;
}

export function pathsEqual(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return normalizePathForComparison(a, platform) === normalizePathForComparison(b, platform);
}

export function shellQuoteForDisplay(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (isWindowsPlatform(platform)) {
    if (/^[a-zA-Z0-9._/:\\@=-]+$/.test(value)) {
      return value;
    }
    const escaped = value.replaceAll('"', '\\"').replace(/\\+$/, (m) => m + m);
    return `"${escaped}"`;
  }

  if (/^[a-zA-Z0-9._/:@=-]+$/.test(value)) {
    return value;
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
