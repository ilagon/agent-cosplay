import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { z } from "zod";
import { type CosplayPaths, resolveRelativeToFile } from "./paths.ts";
import {
  CosplayConfigSchema,
  ProfileConfigSchema,
  ProfileNameSchema,
  type CosplayConfig,
} from "./schemas.ts";

export class ConfigError extends Error {
  readonly filePath: string;
  readonly field?: string;

  constructor(message: string, filePath: string, field?: string) {
    super(message);
    this.name = "ConfigError";
    this.filePath = filePath;
    this.field = field;
  }
}

function formatZodIssues(error: z.ZodError): { message: string; firstField?: string } {
  const parts: string[] = [];
  let firstField: string | undefined;

  for (const issue of error.issues) {
    const basePath = issue.path.map(String).join(".");
    if (issue.code === "unrecognized_keys" && "keys" in issue && Array.isArray(issue.keys)) {
      for (const key of issue.keys) {
        const field = basePath ? `${basePath}.${String(key)}` : String(key);
        firstField ??= field;
        parts.push(`field "${field}": unrecognized key`);
      }
    } else {
      const field = basePath || "<root>";
      firstField ??= field;
      parts.push(`field "${field}": ${issue.message}`);
    }
  }

  return { message: parts.join("; "), firstField };
}

export async function loadYamlWithSchema<T>(
  filePath: string,
  schema: z.ZodType<T>,
): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Failed to read ${filePath}: ${detail}`, filePath);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Invalid YAML in ${filePath}: ${detail}`, filePath);
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    const { message, firstField } = formatZodIssues(result.error);
    throw new ConfigError(`Invalid configuration in ${filePath}: ${message}`, filePath, firstField);
  }

  return result.data;
}

export async function loadCosplayConfig(configPath: string): Promise<CosplayConfig> {
  return loadYamlWithSchema(configPath, CosplayConfigSchema);
}

export interface LoadedProfile {
  readonly name: string;
  readonly description?: string;
  readonly defaultHarness?: string;
  readonly profileDir: string;
  readonly profileFile: string;
  readonly instructionsPath?: string;
  readonly instructionsContent?: string;
  readonly skills: readonly string[];
  readonly harnesses: Readonly<Record<string, { readonly configPath?: string }>>;
}

export async function loadProfile(
  profileName: string,
  paths: CosplayPaths,
): Promise<LoadedProfile> {
  const nameCheck = ProfileNameSchema.safeParse(profileName);
  if (!nameCheck.success) {
    throw new ConfigError(
      `Invalid profile name "${profileName}": ${nameCheck.error.issues[0]?.message ?? "invalid name"}`,
      paths.profilesDir,
      "profile",
    );
  }

  const profileDir = join(paths.profilesDir, profileName);
  const profileFile = join(profileDir, "profile.yaml");
  const parsed = await loadYamlWithSchema(profileFile, ProfileConfigSchema);

  if (parsed.name !== profileName) {
    throw new ConfigError(
      `Invalid configuration in ${profileFile}: field "name" ("${parsed.name}") does not match profile directory "${profileName}"`,
      profileFile,
      "name",
    );
  }

  let instructionsPath: string | undefined;
  let instructionsContent: string | undefined;

  if (parsed.instructions !== undefined) {
    instructionsPath = resolveRelativeToFile(parsed.instructions, profileFile, paths.homeDir);
    try {
      instructionsContent = await readFile(instructionsPath, "utf8");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ConfigError(
        `Invalid configuration in ${profileFile}: field "instructions" (${instructionsPath}) could not be read: ${detail}`,
        profileFile,
        "instructions",
      );
    }
  } else {
    const defaultInstructions = join(profileDir, "AGENTS.md");
    try {
      instructionsContent = await readFile(defaultInstructions, "utf8");
      instructionsPath = defaultInstructions;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        const detail = err instanceof Error ? err.message : String(err);
        throw new ConfigError(
          `Failed to read default profile instructions ${defaultInstructions}: ${detail}`,
          defaultInstructions,
        );
      }
    }
  }

  const harnesses: Record<string, { readonly configPath?: string }> = {};
  if (parsed.harnesses) {
    for (const [harnessId, fragment] of Object.entries(parsed.harnesses)) {
      harnesses[harnessId] = {
        configPath: fragment.config
          ? resolveRelativeToFile(fragment.config, profileFile, paths.homeDir)
          : undefined,
      };
    }
  }

  return {
    name: parsed.name,
    description: parsed.description,
    defaultHarness: parsed.default_harness,
    profileDir,
    profileFile,
    instructionsPath,
    instructionsContent,
    skills: parsed.skills,
    harnesses,
  };
}
