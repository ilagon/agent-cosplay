import { homedir } from "node:os";
import type { EnvMap } from "../types.ts";

/** Drops unset variables so the map can be handed to a child process. */
export function filterDefinedEnv(env: EnvMap): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

/** `$HOME` from the given environment when set, otherwise the OS home directory. */
export function resolveHomeDir(env: EnvMap): string {
  return env.HOME && env.HOME.trim().length > 0 ? env.HOME : homedir();
}
