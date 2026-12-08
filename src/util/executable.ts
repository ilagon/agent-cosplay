import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { EnvMap } from "../types.ts";

export async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    const info = await stat(candidatePath);
    if (!info.isFile()) {
      return false;
    }
    await access(candidatePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First executable named `commandName` in the environment's `PATH`, or null. */
export async function findOnPath(commandName: string, env: EnvMap): Promise<string | null> {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = join(dir, commandName);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}
