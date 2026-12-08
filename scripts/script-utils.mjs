import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function canonicalizeSync(targetPath) {
  try {
    return typeof realpathSync.native === "function"
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * Returns true when the ESM module at `metaUrl` is executed directly as the
 * main Node.js/Bun script (`process.argv[1]`).
 */
export function isDirectRun(metaUrl) {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const scriptPath = fileURLToPath(metaUrl);
  const resolvedEntry = canonicalizeSync(entry);
  const resolvedScript = canonicalizeSync(scriptPath);
  if (process.platform === "win32") {
    return resolvedEntry.toLowerCase() === resolvedScript.toLowerCase();
  }
  return resolvedEntry === resolvedScript;
}
