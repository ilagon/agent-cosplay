import { lstat, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import { stringify as stringifyYaml } from "yaml";
import { atomicWriteFile } from "../config/atomic.ts";
import { loadCosplayConfig, loadProfile } from "../config/load.ts";
import { resolveCosplayPaths, type CosplayPaths } from "../config/paths.ts";
import {
  getEnvValue,
  getPathModule,
  isWindowsPlatform,
  pathsEqual,
} from "../config/platform.ts";
import { ProfileNameSchema } from "../config/schemas.ts";
import {
  createClackPromptAdapter,
  isInteractiveTty,
  type PromptAdapter,
} from "../cli/prompts.ts";
import { runInteractiveProcess } from "../runtime/process.ts";
import { enableSkill } from "../skills/enable.ts";
import { loadSkillsLock } from "../skills/lockfile.ts";
import { groupSkillsByPackage, pickSkillsForProfile } from "../skills/picker.ts";
import type { EnvMap } from "../types.ts";
import { compareStrings } from "../util/compare.ts";

export interface ProfileListItem {
  readonly name: string;
  readonly description?: string;
  readonly default_harness?: string;
  readonly instructions_path?: string;
  readonly skills: readonly string[];
  readonly profile_file: string;
  readonly is_default: boolean;
  /** Set when this profile could not be loaded; the other fields are then best-effort. */
  readonly error?: string;
}

export interface CreateProfileOptions {
  readonly name: string;
  readonly description?: string;
  readonly defaultHarness?: string;
  readonly paths?: CosplayPaths;
}

export interface CreatedProfile {
  readonly name: string;
  readonly profileDir: string;
  readonly profileFile: string;
  readonly instructionsFile: string;
}

export function assertValidProfileName(name: string, profilesDir: string): string {
  const parsed = ProfileNameSchema.safeParse(name);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "invalid profile name";
    throw new Error(`Invalid profile name "${name}": ${reason}.`);
  }

  const root = resolve(profilesDir);
  const target = resolve(root, name);
  if (!pathsEqual(dirname(target), root)) {
    throw new Error(`Invalid profile name "${name}": resolved path escapes ${root}.`);
  }

  return target;
}

function renderProfileAgentsMd(name: string): string {
  return [
    `# ${name}`,
    "",
    `Instructions for the \`${name}\` Cosplay profile.`,
    "",
  ].join("\n");
}

function validateCreateProfileInputs(
  options: CreateProfileOptions,
  paths: CosplayPaths,
): string {
  const profileDir = assertValidProfileName(options.name, paths.profilesDir);
  if (options.defaultHarness !== undefined && options.defaultHarness.trim().length === 0) {
    throw new Error("Default harness must not be empty.");
  }
  return profileDir;
}

export async function createProfile(options: CreateProfileOptions): Promise<CreatedProfile> {
  const paths = options.paths ?? resolveCosplayPaths();
  const profileDir = validateCreateProfileInputs(options, paths);

  await mkdir(paths.profilesDir, { recursive: true });

  try {
    await mkdir(profileDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Profile "${options.name}" already exists at ${profileDir}. Choose another name or run "cosplay profile edit ${options.name}".`,
      );
    }
    throw err;
  }

  const profileFile = join(profileDir, "profile.yaml");
  const instructionsFile = join(profileDir, "AGENTS.md");

  const profileConfig: Record<string, unknown> = {
    schema_version: 1,
    name: options.name,
  };
  if (options.description !== undefined) {
    profileConfig.description = options.description;
  }
  if (options.defaultHarness !== undefined) {
    profileConfig.default_harness = options.defaultHarness.trim();
  }
  profileConfig.instructions = "AGENTS.md";
  profileConfig.skills = [];

  try {
    await atomicWriteFile(profileFile, stringifyYaml(profileConfig));
    await atomicWriteFile(instructionsFile, renderProfileAgentsMd(options.name));
  } catch (err) {
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  return {
    name: options.name,
    profileDir,
    profileFile,
    instructionsFile,
  };
}

export interface CreateProfileInteractiveOptions extends CreateProfileOptions {
  readonly isTTY?: boolean;
  readonly prompts?: PromptAdapter;
}

export type CreateProfileInteractiveResult =
  | {
      readonly status: "created";
      readonly profile: CreatedProfile;
      readonly skills: readonly string[];
    }
  | {
      readonly status: "cancelled";
    };

export async function createProfileInteractive(
  options: CreateProfileInteractiveOptions,
): Promise<CreateProfileInteractiveResult> {
  const paths = options.paths ?? resolveCosplayPaths();
  const profileDir = validateCreateProfileInputs(options, paths);

  // Fail before prompting if the profile already exists.
  try {
    await lstat(profileDir);
    throw new Error(
      `Profile "${options.name}" already exists at ${profileDir}. Choose another name or run "cosplay profile edit ${options.name}".`,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const isTTY = options.isTTY ?? isInteractiveTty();
  let selectedSkills: string[] = [];

  if (isTTY) {
    const lock = await loadSkillsLock(paths.skillsLockFile);
    const packages = groupSkillsByPackage(lock);
    if (packages.length > 0) {
      const prompts = options.prompts ?? createClackPromptAdapter();
      const picked = await pickSkillsForProfile({
        profileName: options.name,
        packages,
        prompts,
      });
      if (picked === null) {
        return { status: "cancelled" };
      }
      selectedSkills = picked;
    }
  }

  const profile = await createProfile({
    name: options.name,
    description: options.description,
    defaultHarness: options.defaultHarness,
    paths,
  });

  if (selectedSkills.length > 0) {
    try {
      for (const skillId of selectedSkills) {
        await enableSkill(skillId, profile.name, paths);
      }
    } catch (err) {
      await rm(profile.profileDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  return {
    status: "created",
    profile,
    skills: selectedSkills,
  };
}

async function resolveDefaultProfileName(paths: CosplayPaths): Promise<string | undefined> {
  try {
    await lstat(paths.cosplayFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
  const config = await loadCosplayConfig(paths.cosplayFile);
  return config.default_profile;
}

export async function listProfiles(
  paths: CosplayPaths = resolveCosplayPaths(),
): Promise<ProfileListItem[]> {
  const defaultProfile = await resolveDefaultProfileName(paths);

  let entries;
  try {
    entries = await readdir(paths.profilesDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read profiles directory ${paths.profilesDir}: ${detail}`);
  }

  const profileNames: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    if (entry.isDirectory()) {
      profileNames.push(entry.name);
      continue;
    }
    if (entry.isSymbolicLink()) {
      try {
        const targetInfo = await stat(join(paths.profilesDir, entry.name));
        if (targetInfo.isDirectory()) {
          profileNames.push(entry.name);
        }
      } catch {
        // Ignore dangling symlinks when listing directory entries.
      }
    }
  }

  profileNames.sort(compareStrings);

  const items: ProfileListItem[] = [];
  for (const name of profileNames) {
    let loaded;
    try {
      loaded = await loadProfile(name, paths);
    } catch (err) {
      // One broken profile must not hide the others (or break the interactive launcher).
      items.push({
        name,
        skills: [],
        profile_file: join(paths.profilesDir, name, "profile.yaml"),
        is_default: name === defaultProfile,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    items.push({
      name: loaded.name,
      ...(loaded.description !== undefined ? { description: loaded.description } : {}),
      ...(loaded.defaultHarness !== undefined ? { default_harness: loaded.defaultHarness } : {}),
      ...(loaded.instructionsPath !== undefined
        ? { instructions_path: loaded.instructionsPath }
        : {}),
      skills: [...loaded.skills],
      profile_file: loaded.profileFile,
      is_default: loaded.name === defaultProfile,
    });
  }

  return items;
}

export function formatProfileList(profiles: readonly ProfileListItem[]): string {
  if (profiles.length === 0) {
    return "No profiles found. Create one with: cosplay profile create <name>\n";
  }

  const lines = profiles.map((p) => {
    const header = p.is_default ? `${p.name} (default)` : p.name;
    if (p.error !== undefined) {
      return `${header} [invalid: ${p.error}]`;
    }
    const meta: string[] = [];
    if (p.default_harness) {
      meta.push(`harness: ${p.default_harness}`);
    }
    meta.push(`skills: ${p.skills.length}`);
    const desc = p.description ? ` — ${p.description}` : "";
    return `${header}${desc} [${meta.join(", ")}]`;
  });

  return `${lines.join("\n")}\n`;
}

export interface ParsedEditorCommand {
  readonly command: string;
  readonly args: readonly string[];
}

function noEditorConfiguredMessage(platform: NodeJS.Platform = process.platform): string {
  if (isWindowsPlatform(platform)) {
    return 'No editor configured. Set the EDITOR environment variable (for example: EDITOR="code --wait" or EDITOR=notepad).';
  }
  return 'No editor configured. Set the EDITOR environment variable (for example: EDITOR="code --wait" or EDITOR=vi).';
}

export function parseEditorCommand(
  rawEditor: string,
  platform: NodeJS.Platform = process.platform,
): ParsedEditorCommand {
  const trimmed = rawEditor.trim();
  if (trimmed.length === 0) {
    throw new Error(noEditorConfiguredMessage(platform));
  }

  const windows = isWindowsPlatform(platform);
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]!;
        if (next === '"' || (!windows && next === "\\")) {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (!windows && ch === "\\" && i + 1 < trimmed.length) {
      current += trimmed[i + 1]!;
      inToken = true;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    throw new Error(`Invalid EDITOR value (${rawEditor}): unterminated ${quote} quote.`);
  }

  if (inToken) {
    tokens.push(current);
  }

  const [command, ...args] = tokens;
  if (!command) {
    throw new Error(noEditorConfiguredMessage(platform));
  }

  return { command, args };
}

const TTY_ONLY_EDITORS = new Set([
  "vi",
  "vim",
  "nvim",
  "view",
  "vimdiff",
  "nano",
  "pico",
  "micro",
  "hx",
  "helix",
  "joe",
  "ed",
]);

const WINDOWS_EDITOR_SUFFIX_PATTERN = /\.(?:exe|cmd|bat|com)$/i;

export function requiresInteractiveTty(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathMod = getPathModule(platform);
  const name = pathMod.basename(command).toLowerCase().replace(WINDOWS_EDITOR_SUFFIX_PATTERN, "");
  if (TTY_ONLY_EDITORS.has(name)) {
    return true;
  }
  if (name === "emacs" && (args.includes("-nw") || args.includes("--no-window-system"))) {
    return true;
  }
  return false;
}

export interface EditProfileOptions {
  readonly name: string;
  readonly instructions?: boolean;
  readonly paths?: CosplayPaths;
  readonly env?: EnvMap;
  readonly isTTY?: boolean;
}

export interface EditProfileResult {
  readonly name: string;
  readonly targetFile: string;
  readonly exitCode: number;
  readonly editorCommand: string;
}

export async function editProfile(options: EditProfileOptions): Promise<EditProfileResult> {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveCosplayPaths(env);
  const profileDir = assertValidProfileName(options.name, paths.profilesDir);
  const profileFile = join(profileDir, "profile.yaml");

  try {
    const info = await stat(profileFile);
    if (!info.isFile()) {
      throw new Error(`Profile configuration is not a file: ${profileFile}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `Profile "${options.name}" does not exist. Create it first with: cosplay profile create ${options.name}`,
      );
    }
    throw err;
  }

  let targetFile = profileFile;
  if (options.instructions) {
    let resolvedInstructions = join(profileDir, "AGENTS.md");
    try {
      const loaded = await loadProfile(options.name, paths);
      if (loaded.instructionsPath) {
        resolvedInstructions = loaded.instructionsPath;
      }
    } catch {
      // Fall back to default AGENTS.md if profile.yaml is currently broken.
    }
    try {
      const info = await stat(resolvedInstructions);
      if (!info.isFile()) {
        throw new Error(`Profile instructions path is not a file: ${resolvedInstructions}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `Profile "${options.name}" instructions file does not exist: ${resolvedInstructions}`,
        );
      }
      throw err;
    }
    targetFile = resolvedInstructions;
  }

  const configuredEditor = getEnvValue(env, "EDITOR");
  const rawEditor = (
    configuredEditor !== undefined ? configuredEditor : getEnvValue(env, "VISUAL")
  )?.trim();
  if (!rawEditor) {
    throw new Error(noEditorConfiguredMessage());
  }

  const { command, args } = parseEditorCommand(rawEditor);
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTTY && requiresInteractiveTty(command, args)) {
    throw new Error(
      `Cannot open interactive terminal editor "${command}" in a non-interactive environment (no TTY). Run in an interactive terminal or set EDITOR to a non-interactive command.`,
    );
  }

  let exitCode: number;
  try {
    const outcome = await runInteractiveProcess(command, [...args, targetFile], { env });
    exitCode = outcome.exitCode;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to launch editor "${command}": ${detail}. Check your EDITOR environment variable.`,
    );
  }

  if (exitCode === 0 && !options.instructions) {
    await loadProfile(options.name, paths);
  }

  return {
    name: options.name,
    targetFile,
    exitCode,
    editorCommand: rawEditor,
  };
}

export function registerProfileCommand(program: Command): void {
  const profile = program.command("profile").description("Manage Cosplay profiles");

  profile
    .command("list")
    .description("List available profiles")
    .option("--json", "Output profiles as machine-readable JSON")
    .action(async (options: { json?: boolean }) => {
      const profiles = await listProfiles();
      if (options.json) {
        process.stdout.write(`${JSON.stringify(profiles, null, 2)}\n`);
      } else {
        process.stdout.write(formatProfileList(profiles));
      }
      // The list still prints, but the failure is reported on stderr and in the exit code.
      for (const broken of profiles.filter((p) => p.error !== undefined)) {
        process.stderr.write(`Error: Invalid profile "${broken.name}": ${broken.error}\n`);
        process.exitCode = 1;
      }
    });

  profile
    .command("create")
    .description("Create a new profile with profile.yaml and AGENTS.md")
    .argument("<name>", "Profile name")
    .option("-d, --description <text>", "Profile description")
    .option("-H, --harness <harness>", "Default harness ID for this profile")
    .action(async (name: string, options: { description?: string; harness?: string }) => {
      const result = await createProfileInteractive({
        name,
        description: options.description,
        defaultHarness: options.harness,
      });
      if (result.status === "cancelled") {
        return;
      }
      const { profile, skills } = result;
      const lines = [
        `Created profile "${profile.name}" at ${profile.profileDir}`,
        `  ${profile.profileFile}`,
        `  ${profile.instructionsFile}`,
      ];
      if (skills.length > 0) {
        lines.push(`  enabled ${skills.length} skill(s): ${skills.join(", ")}`);
      }
      process.stdout.write(`${lines.join("\n")}\n`);
    });

  profile
    .command("edit")
    .description("Open a profile in $EDITOR")
    .argument("<name>", "Profile name")
    .option("--instructions", "Edit the profile's AGENTS.md instructions instead of profile.yaml")
    .action(async (name: string, options: { instructions?: boolean }) => {
      const result = await editProfile({
        name,
        instructions: options.instructions,
      });
      if (result.exitCode !== 0) {
        process.stderr.write(
          `Error: Editor "${result.editorCommand}" exited with status ${result.exitCode} while editing ${result.targetFile}\n`,
        );
        process.exitCode = result.exitCode;
      }
    });
}
