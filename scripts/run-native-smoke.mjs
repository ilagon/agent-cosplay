#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bunExe =
  typeof process.versions?.bun === "string"
    ? process.execPath
    : process.platform === "win32"
      ? "bun.exe"
      : "bun";

const userArgs = process.argv.slice(2);
const testArgs = userArgs.length > 0 ? userArgs : ["tests/smoke"];

const result = spawnSync(bunExe, ["test", ...testArgs], {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    COSPLAY_NATIVE_SMOKE: "1",
  },
  stdio: "inherit",
  shell: false,
});

if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);
