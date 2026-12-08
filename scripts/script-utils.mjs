import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
  try {
    return realpathSync(entry) === realpathSync(scriptPath);
  } catch {
    return resolve(entry) === resolve(scriptPath);
  }
}
