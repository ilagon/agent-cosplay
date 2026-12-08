import { access, realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { atomicWriteFile } from "../config/atomic.ts";
import { withFileLock } from "../config/file-lock.ts";
import { ConfigError, loadYamlWithSchema } from "../config/load.ts";
import {
  expandUserPath,
  resolveRelativeToFile,
  type CosplayPaths,
} from "../config/paths.ts";
import { ProfileNameSchema } from "../config/schemas.ts";
import { compareStrings } from "../util/compare.ts";

export const PROJECT_ALIAS_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export const ProjectAliasSchema = z
  .string()
  .min(1, "must not be empty")
  .refine(
    (value) => PROJECT_ALIAS_PATTERN.test(value) && !value.includes(".."),
    "must be a valid project alias without path traversal or path separators",
  );

const NonBlankStringSchema = z
  .string()
  .min(1, "must not be empty")
  .refine((value) => value.trim().length > 0, "must not be blank");

export const ProjectEntrySchema = z.strictObject({
  path: NonBlankStringSchema,
  default_profile: ProfileNameSchema.optional(),
  default_harness: NonBlankStringSchema.optional(),
});

export type ProjectEntry = z.infer<typeof ProjectEntrySchema>;

export const ProjectsConfigSchema = z.strictObject({
  schema_version: z.literal(1),
  projects: z.record(ProjectAliasSchema, ProjectEntrySchema).default({}),
});

export type ProjectsConfig = z.infer<typeof ProjectsConfigSchema>;

export interface ListedProject {
  readonly alias: string;
  readonly path: string;
  readonly resolved_path: string;
  readonly default_profile?: string;
  readonly default_harness?: string;
}

export interface AddProjectOptions {
  readonly rawPath: string;
  readonly name?: string;
  readonly defaultProfile?: string;
  readonly defaultHarness?: string;
  readonly callerCwd: string;
  readonly paths: CosplayPaths;
}

export interface AddedProject {
  readonly alias: string;
  readonly path: string;
  readonly default_profile?: string;
  readonly default_harness?: string;
}

export async function loadProjectsConfig(projectsFile: string): Promise<ProjectsConfig> {
  try {
    await access(projectsFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { schema_version: 1, projects: {} };
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Failed to read ${projectsFile}: ${detail}`, projectsFile);
  }

  return loadYamlWithSchema(projectsFile, ProjectsConfigSchema);
}

export async function saveProjectsConfig(
  projectsFile: string,
  config: ProjectsConfig,
): Promise<void> {
  const validated = ProjectsConfigSchema.parse(config);
  const sortedProjects: Record<string, ProjectEntry> = {};
  const aliases = Object.keys(validated.projects).sort(compareStrings);
  for (const alias of aliases) {
    const entry = validated.projects[alias];
    if (entry) {
      sortedProjects[alias] = {
        path: entry.path,
        ...(entry.default_profile !== undefined
          ? { default_profile: entry.default_profile }
          : {}),
        ...(entry.default_harness !== undefined
          ? { default_harness: entry.default_harness }
          : {}),
      };
    }
  }

  const serialized = stringifyYaml({
    schema_version: 1,
    projects: sortedProjects,
  });
  await atomicWriteFile(projectsFile, serialized);
}

export async function validateDirectoryRealPath(
  absolutePath: string,
  subject: string,
): Promise<string> {
  let info;
  try {
    info = await stat(absolutePath);
  } catch {
    throw new Error(`${subject} does not exist: ${absolutePath}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`${subject} is not a directory: ${absolutePath}`);
  }
  return realpath(absolutePath);
}

export async function addProject(options: AddProjectOptions): Promise<AddedProject> {
  if (options.rawPath.trim().length === 0) {
    throw new Error("Project path must not be empty.");
  }

  const expanded = expandUserPath(options.rawPath, options.paths.homeDir);
  const absolute = resolve(options.callerCwd, expanded);
  const realProjectPath = await validateDirectoryRealPath(absolute, "Project path");

  const alias = options.name !== undefined ? options.name : basename(realProjectPath);
  const aliasCheck = ProjectAliasSchema.safeParse(alias);
  if (!aliasCheck.success) {
    const detail = aliasCheck.error.issues[0]?.message ?? "invalid project alias";
    if (options.name === undefined) {
      throw new Error(
        `Cannot derive a valid project alias from "${alias}" (${detail}). Pass --name <alias>.`,
      );
    }
    throw new Error(`Invalid project alias "${alias}": ${detail}`);
  }

  if (options.defaultProfile !== undefined) {
    const profileCheck = ProfileNameSchema.safeParse(options.defaultProfile);
    if (!profileCheck.success) {
      const detail = profileCheck.error.issues[0]?.message ?? "invalid profile name";
      throw new Error(`Invalid default profile "${options.defaultProfile}": ${detail}`);
    }
  }

  if (options.defaultHarness !== undefined && options.defaultHarness.trim().length === 0) {
    throw new Error("Default harness must not be empty.");
  }

  const entry: ProjectEntry = {
    path: realProjectPath,
    ...(options.defaultProfile !== undefined ? { default_profile: options.defaultProfile } : {}),
    ...(options.defaultHarness !== undefined ? { default_harness: options.defaultHarness } : {}),
  };

  // Locked read-modify-write so concurrent `project add` calls never drop each other's aliases.
  const projectsFile = options.paths.projectsFile;
  await withFileLock(projectsFile, async () => {
    const existing = await loadProjectsConfig(projectsFile);
    const existingEntry = Object.hasOwn(existing.projects, alias)
      ? existing.projects[alias]
      : undefined;
    if (existingEntry) {
      throw new Error(
        `Project alias "${alias}" is already registered (points to ${existingEntry.path}).`,
      );
    }

    await saveProjectsConfig(projectsFile, {
      schema_version: 1,
      projects: {
        ...existing.projects,
        [alias]: entry,
      },
    });
  });

  return {
    alias,
    path: realProjectPath,
    ...(entry.default_profile !== undefined ? { default_profile: entry.default_profile } : {}),
    ...(entry.default_harness !== undefined ? { default_harness: entry.default_harness } : {}),
  };
}

export async function listProjects(paths: CosplayPaths): Promise<ListedProject[]> {
  const config = await loadProjectsConfig(paths.projectsFile);
  const aliases = Object.keys(config.projects).sort(compareStrings);

  return aliases.map((alias) => {
    const entry = config.projects[alias]!;
    const resolvedPath = resolveRelativeToFile(entry.path, paths.projectsFile, paths.homeDir);
    return {
      alias,
      path: entry.path,
      resolved_path: resolvedPath,
      ...(entry.default_profile !== undefined ? { default_profile: entry.default_profile } : {}),
      ...(entry.default_harness !== undefined ? { default_harness: entry.default_harness } : {}),
    };
  });
}
