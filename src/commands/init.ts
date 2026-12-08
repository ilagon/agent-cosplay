import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Command } from "commander";
import { resolveCosplayPaths, type CosplayPaths } from "../config/paths.ts";

export interface InitResult {
  readonly configDir: string;
  readonly created: readonly string[];
  readonly skipped: readonly string[];
}

export interface InitCosplayOptions {
  readonly linkFn?: (existingPath: string, newPath: string) => Promise<void>;
}

const HARDLINK_UNSUPPORTED_CODES = new Set([
  "EPERM",
  "ENOSYS",
  "EXDEV",
  "ENOTSUP",
  "EOPNOTSUPP",
]);

const DEFAULT_COSPLAY_YAML = [
  "schema_version: 1",
  "# default_profile: coding",
  "# default_harness: claude",
  "skills: []",
  "",
].join("\n");

const DEFAULT_COMMON_AGENTS_MD = [
  "# Common Agent Instructions",
  "",
  "Instructions in this file are shared across all Cosplay profiles.",
  "",
].join("\n");

const DEFAULT_PROJECTS_EXAMPLE_YAML = [
  "schema_version: 1",
  "projects:",
  "  example-project:",
  "    path: ~/dev/example-project",
  "    default_profile: coding",
  "    default_harness: claude",
  "",
].join("\n");

const DEFAULT_GITIGNORE = [
  "# Machine-local project registry",
  "projects.yaml",
  "",
].join("\n");

async function ensureDirectory(dirPath: string): Promise<"created" | "skipped"> {
  try {
    const info = await stat(dirPath);
    if (!info.isDirectory()) {
      throw new Error(`Cannot initialize directory ${dirPath}: path exists and is not a directory.`);
    }
    return "skipped";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  await mkdir(dirPath, { recursive: true });
  return "created";
}

async function atomicCreateFileIfMissing(
  filePath: string,
  content: string,
  linkFn: (existingPath: string, newPath: string) => Promise<void> = link,
): Promise<"created" | "skipped"> {
  try {
    const info = await lstat(filePath);
    if (info.isDirectory()) {
      throw new Error(`Cannot initialize file ${filePath}: path exists and is a directory.`);
    }
    return "skipped";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);

  try {
    await writeFile(tmpPath, content, "utf8");
    try {
      await linkFn(tmpPath, filePath);
      return "created";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        const info = await lstat(filePath);
        if (info.isDirectory()) {
          throw new Error(`Cannot initialize file ${filePath}: path exists and is a directory.`);
        }
        return "skipped";
      }
      if (code !== undefined && HARDLINK_UNSUPPORTED_CODES.has(code)) {
        try {
          await writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
          return "created";
        } catch (wxErr) {
          const wxCode = (wxErr as NodeJS.ErrnoException).code;
          if (wxCode === "EEXIST" || wxCode === "EISDIR") {
            const info = await lstat(filePath);
            if (info.isDirectory()) {
              throw new Error(`Cannot initialize file ${filePath}: path exists and is a directory.`);
            }
            return "skipped";
          }
          throw wxErr;
        }
      }
      throw err;
    }
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

export async function initCosplayConfig(
  paths: CosplayPaths = resolveCosplayPaths(),
  options: InitCosplayOptions = {},
): Promise<InitResult> {
  const linkFn = options.linkFn ?? link;
  await ensureDirectory(paths.configDir);

  const created: string[] = [];
  const skipped: string[] = [];

  const record = (targetPath: string, status: "created" | "skipped"): void => {
    if (status === "created") {
      created.push(targetPath);
    } else {
      skipped.push(targetPath);
    }
  };

  record(
    paths.cosplayFile,
    await atomicCreateFileIfMissing(paths.cosplayFile, DEFAULT_COSPLAY_YAML, linkFn),
  );
  record(
    paths.commonInstructionsFile,
    await atomicCreateFileIfMissing(paths.commonInstructionsFile, DEFAULT_COMMON_AGENTS_MD, linkFn),
  );
  record(paths.profilesDir, await ensureDirectory(paths.profilesDir));

  const projectsExampleFile = join(paths.configDir, "projects.example.yaml");
  record(
    projectsExampleFile,
    await atomicCreateFileIfMissing(projectsExampleFile, DEFAULT_PROJECTS_EXAMPLE_YAML, linkFn),
  );

  const gitignoreFile = join(paths.configDir, ".gitignore");
  record(
    gitignoreFile,
    await atomicCreateFileIfMissing(gitignoreFile, DEFAULT_GITIGNORE, linkFn),
  );

  return {
    configDir: paths.configDir,
    created,
    skipped,
  };
}

export function formatInitOutput(result: InitResult): string {
  const lines: string[] = [`Initialized Cosplay configuration in ${result.configDir}`];
  for (const item of result.created) {
    lines.push(`  created  ${item}`);
  }
  for (const item of result.skipped) {
    lines.push(`  exists   ${item}`);
  }
  return `${lines.join("\n")}\n`;
}

export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .description("Initialize the Cosplay configuration directory without overwriting existing files")
    .action(async () => {
      const paths = resolveCosplayPaths();
      const result = await initCosplayConfig(paths);
      process.stdout.write(formatInitOutput(result));
    });
}
