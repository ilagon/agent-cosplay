#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPTS_DIR, "..");
const CLI_ENTRY = resolve(REPO_ROOT, "src/cli/index.ts");
const NODE_SHEBANG = "#!/usr/bin/env node";

/**
 * Returns the platform-appropriate standalone binary filename (`cosplay.exe` on Windows,
 * `cosplay` on Linux/macOS).
 */
export function resolveNativeBinaryFilename(platform = process.platform) {
  return platform === "win32" ? "cosplay.exe" : "cosplay";
}

/**
 * Returns the default standalone binary output path under `<rootDir>/dist/`.
 */
export function resolveNativeBinaryOutfile(rootDir = REPO_ROOT, platform = process.platform) {
  return join(rootDir, "dist", resolveNativeBinaryFilename(platform));
}

/**
 * Ensures the bundled Node ESM CLI starts with exactly one `#!/usr/bin/env node` shebang.
 */
export function normalizeNodeShebang(source) {
  let body = source;
  while (body.startsWith("#!")) {
    const newlineIdx = body.indexOf("\n");
    if (newlineIdx === -1) {
      body = "";
      break;
    }
    body = body.slice(newlineIdx + 1);
  }
  return `${NODE_SHEBANG}\n${body}`;
}

function resolveBunExecutable() {
  if (typeof process.versions?.bun === "string") {
    return process.execPath;
  }
  return process.platform === "win32" ? "bun.exe" : "bun";
}

function parseArgs(argv) {
  const mode = argv[0];
  let outfile;
  let target;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--outfile" && i + 1 < argv.length) {
      outfile = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--outfile=")) {
      outfile = arg.slice("--outfile=".length);
    } else if (arg === "--target" && i + 1 < argv.length) {
      target = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { mode, outfile, target };
}

function runBunBuild(args) {
  const bunExe = resolveBunExecutable();
  const result = spawnSync(bunExe, ["build", ...args], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    shell: false,
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

export function buildNodeBundle(outfile = resolve(REPO_ROOT, "dist/cli.mjs")) {
  const absOutfile = resolve(REPO_ROOT, outfile);
  mkdirSync(dirname(absOutfile), { recursive: true });

  runBunBuild([
    CLI_ENTRY,
    "--target=node",
    "--format=esm",
    `--outfile=${absOutfile}`,
  ]);

  const raw = readFileSync(absOutfile, "utf8");
  const normalized = normalizeNodeShebang(raw);
  if (normalized !== raw) {
    writeFileSync(absOutfile, normalized, "utf8");
  }

  if (process.platform !== "win32") {
    chmodSync(absOutfile, 0o755);
  }

  return absOutfile;
}

export function buildStandaloneBinary(options = {}) {
  const absOutfile = resolve(
    REPO_ROOT,
    options.outfile ?? resolveNativeBinaryOutfile(REPO_ROOT, process.platform),
  );
  mkdirSync(dirname(absOutfile), { recursive: true });

  const args = ["--compile"];
  if (options.target) {
    args.push(`--target=${options.target}`);
  }
  args.push(CLI_ENTRY, "--outfile", absOutfile);
  runBunBuild(args);

  return absOutfile;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectRun()) {
  const { mode, outfile, target } = parseArgs(process.argv.slice(2));
  if (mode === "node") {
    buildNodeBundle(outfile);
  } else if (mode === "compile") {
    buildStandaloneBinary({ outfile, target });
  } else {
    process.stderr.write("Usage: bun scripts/build.mjs <node|compile> [--outfile <path>] [--target <target>]\n");
    process.exit(1);
  }
}
