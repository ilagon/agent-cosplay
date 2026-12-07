import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  stat,
  symlink,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { atomicWriteFile } from "../config/atomic.ts";
import { isPathStrictlyInside } from "../skills/validate.ts";
import type {
  AmbientSource,
  Capabilities,
  Diagnostic,
  DryRunValidationContext,
  HarnessAdapter,
  HarnessInstallation,
  LaunchContext,
  LaunchSpec,
} from "./adapter.ts";
import type { EnvMap, SessionManifest } from "../types.ts";

const RESERVED_LONG_FLAGS: ReadonlySet<string> = new Set([
  "--setting-sources",
  "--plugin-dir",
  "--plugin-url",
  "--append-system-prompt",
  "--append-system-prompt-file",
  "--system-prompt",
  "--system-prompt-file",
  "--settings",
  "--add-dir",
  "--bare",
  "--resume",
  "--continue",
  "--fork-session",
  "--from-pr",
  "--teleport",
  "--safe-mode",
  "--restricted",
  "--disable-slash-commands",
  "--cwd",
  "--chdir",
  "--dir",
  "--directory",
  "--workdir",
  "--working-dir",
  "--working-directory",
  "--project-dir",
  "--worktree",
  "--home",
  "--config",
  "--config-dir",
  "--claude-config-dir",
]);

const RESERVED_SHORT_FLAGS: ReadonlySet<string> = new Set(["r", "c", "w", "C"]);
const BOOLEAN_SHORT_FLAGS: ReadonlySet<string> = new Set(["p", "v", "h"]);

const FORBIDDEN_PROFILE_SETTING_KEYS: ReadonlySet<string> = new Set([
  "autoMemoryEnabled",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "plugins",
  "pluginDirs",
  "settingSources",
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
  "env",
  "hooks",
]);

function matchReservedFlag(arg: string): string | null {
  if (!arg.startsWith("-") || arg === "-") {
    return null;
  }

  if (arg.startsWith("--")) {
    const eqIndex = arg.indexOf("=");
    const flagName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    return RESERVED_LONG_FLAGS.has(flagName) ? flagName : null;
  }

  const eqIndex = arg.indexOf("=");
  const flagPart = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
  if (flagPart.length < 2) {
    return null;
  }

  const firstChar = flagPart[1]!;
  if (RESERVED_SHORT_FLAGS.has(firstChar)) {
    return `-${firstChar}`;
  }

  if (/^-[a-zA-Z]+$/.test(flagPart) && BOOLEAN_SHORT_FLAGS.has(firstChar)) {
    for (let i = 2; i < flagPart.length; i += 1) {
      const ch = flagPart[i]!;
      if (RESERVED_SHORT_FLAGS.has(ch)) {
        return `-${ch}`;
      }
      if (!BOOLEAN_SHORT_FLAGS.has(ch)) {
        break;
      }
    }
  }

  return null;
}

function validateReservedPassthroughArgs(nativeArgs: readonly string[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const arg of nativeArgs) {
    if (arg === "--") {
      break;
    }
    const matched = matchReservedFlag(arg);
    if (matched !== null) {
      diagnostics.push({
        severity: "error",
        code: "CLAUDE_RESERVED_FLAG",
        message: `Reserved Claude Code passthrough flag "${arg}" (${matched}) is owned by Cosplay and cannot be passed through.`,
        remediation:
          "Remove the reserved flag from arguments after `--`. Cosplay manages isolation, instructions, plugins, settings, working directory, and session resume.",
      });
    }
  }
  return diagnostics;
}

async function loadAndValidateProfileSettings(configPath: string): Promise<{
  settings: Record<string, unknown> | null;
  diagnostics: Diagnostic[];
}> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    return {
      settings: null,
      diagnostics: [
        {
          severity: "error",
          code: "CLAUDE_INVALID_CONFIG_FRAGMENT",
          message: `Failed to read Claude config fragment "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
          remediation: `Ensure "${configPath}" exists and is readable, or remove harnesses.claude.config from profile.yaml.`,
        },
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      settings: null,
      diagnostics: [
        {
          severity: "error",
          code: "CLAUDE_INVALID_CONFIG_FRAGMENT",
          message: `Invalid JSON in Claude config fragment "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
          remediation: `Fix the JSON syntax in "${configPath}".`,
        },
      ],
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      settings: null,
      diagnostics: [
        {
          severity: "error",
          code: "CLAUDE_INVALID_CONFIG_FRAGMENT",
          message: `Claude config fragment "${configPath}" must be a JSON object.`,
          remediation: `Update "${configPath}" to contain a top-level JSON object.`,
        },
      ],
    };
  }

  const record = parsed as Record<string, unknown>;
  const diagnostics: Diagnostic[] = [];
  for (const key of Object.keys(record).sort(compareStrings)) {
    if (FORBIDDEN_PROFILE_SETTING_KEYS.has(key)) {
      diagnostics.push({
        severity: "error",
        code: "CLAUDE_UNSAFE_CONFIG_FRAGMENT",
        message: `Claude config fragment "${configPath}" sets forbidden key "${key}", which undermines strict isolation or security.`,
        remediation: `Remove "${key}" from "${configPath}".`,
      });
    }
  }

  return {
    settings: diagnostics.length === 0 ? record : null,
    diagnostics,
  };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function filterDefinedEnv(env: EnvMap): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

function resolveHomeDir(env: EnvMap): string {
  return env.HOME && env.HOME.trim().length > 0 ? env.HOME : homedir();
}

function resolveClaudeUserDir(env: EnvMap): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  if (configured && configured.length > 0) {
    return configured;
  }
  return join(resolveHomeDir(env), ".claude");
}

function parseDelimitedEnvPaths(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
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

async function resolveClaudeBinary(env: EnvMap): Promise<string | null> {
  const override = env.COSPLAY_CLAUDE_BIN?.trim();
  if (override !== undefined && override.length > 0) {
    const candidate = isAbsolute(override) ? override : resolve(override);
    return (await isExecutableFile(candidate)) ? candidate : null;
  }

  const pathValue = env.PATH ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = join(dir, "claude");
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

function parseClaudeVersion(rawOutput: string): string | null {
  const firstLine = rawOutput.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!firstLine) {
    return null;
  }
  const semverMatch = firstLine.match(/\b(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)\b/);
  if (semverMatch?.[1]) {
    return semverMatch[1];
  }
  return firstLine;
}

async function listSkillDirEntries(skillsDir: string): Promise<string[] | null> {
  let rawEntries: string[];
  try {
    rawEntries = await readdir(skillsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }

  const skills: string[] = [];
  for (const entry of rawEntries) {
    if (entry.startsWith(".")) {
      continue;
    }
    const fullPath = join(skillsDir, entry);
    try {
      const targetStat = await stat(fullPath);
      if (targetStat.isDirectory()) {
        skills.push(entry);
      }
    } catch {
      // Broken symlink or unreadable entry: ignore during benign directory enumeration.
    }
  }
  return skills.sort(compareStrings);
}

async function listNonHiddenEntries(dirPath: string): Promise<string[] | null> {
  try {
    const entries = await readdir(dirPath);
    return entries.filter((e) => !e.startsWith(".")).sort(compareStrings);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function pathExistsLstat(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

async function readUserStatusLine(settingsPath: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(settingsPath, "utf8");
  } catch {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const statusLine = (parsed as Record<string, unknown>).statusLine;
      if (statusLine !== null && typeof statusLine === "object" && !Array.isArray(statusLine)) {
        return structuredClone(statusLine) as Record<string, unknown>;
      }
    }
  } catch {
    return undefined;
  }

  return undefined;
}

async function copyDirectoryWithoutHardlinks(
  srcDir: string,
  destDir: string,
  destRoot: string = resolve(destDir),
): Promise<void> {
  const srcRoot = resolve(srcDir);
  const currentDest = resolve(destDir);
  await mkdir(currentDest, { recursive: true });

  const entries = (await readdir(srcRoot)).sort(compareStrings);
  for (const name of entries) {
    const srcEntry = join(srcRoot, name);
    const destEntry = resolve(currentDest, name);
    if (!isPathStrictlyInside(destRoot, destEntry)) {
      throw new Error(`Unsafe skill path "${name}" escaped destination directory "${destRoot}".`);
    }

    const info = await lstat(srcEntry);
    if (info.isDirectory()) {
      await copyDirectoryWithoutHardlinks(srcEntry, destEntry, destRoot);
    } else if (info.isFile()) {
      await mkdir(dirname(destEntry), { recursive: true });
      await copyFile(srcEntry, destEntry);
      const isExecutable = (info.mode & 0o111) !== 0;
      await chmod(destEntry, isExecutable ? 0o755 : 0o644);

      const destInfo = await lstat(destEntry);
      if (destInfo.ino === info.ino || destInfo.nlink !== 1) {
        throw new Error(
          `Materialized plugin skill file "${destEntry}" appears hardlinked to "${srcEntry}"; aborting.`,
        );
      }
    } else if (info.isSymbolicLink()) {
      const linkTarget = await readlink(srcEntry);
      if (isAbsolute(linkTarget)) {
        throw new Error(
          `Absolute symlink "${linkTarget}" inside skill directory "${srcRoot}" is not allowed.`,
        );
      }
      const resolvedTarget = resolve(dirname(destEntry), linkTarget);
      if (!isPathStrictlyInside(destRoot, resolvedTarget)) {
        throw new Error(
          `Symlink "${name}" -> "${linkTarget}" escapes plugin skill directory "${destRoot}".`,
        );
      }
      await mkdir(dirname(destEntry), { recursive: true });
      await symlink(linkTarget, destEntry);
    }
  }
}

async function inspectUserSettingsSummary(
  settingsPath: string,
): Promise<{ exists: boolean; hasStatusLine: boolean; parseError: boolean }> {
  let raw: string;
  try {
    raw = await readFile(settingsPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, hasStatusLine: false, parseError: false };
    }
    return { exists: true, hasStatusLine: false, parseError: true };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const statusLine = (parsed as Record<string, unknown>).statusLine;
      const hasStatusLine =
        statusLine !== null && typeof statusLine === "object" && !Array.isArray(statusLine);
      return { exists: true, hasStatusLine, parseError: false };
    }
    return { exists: true, hasStatusLine: false, parseError: true };
  } catch {
    return { exists: true, hasStatusLine: false, parseError: true };
  }
}

async function inspectEnvPluginSource(
  pluginPath: string,
  envVarName: "CLAUDE_CODE_PLUGIN_DIRS" | "ORCA_CLAUDE_HOOK_PLUGIN_DIR",
  category: "env-plugin-dirs" | "orca-hook-plugin",
): Promise<AmbientSource> {
  const remediation = `Unset ${envVarName} or remove skills/ from "${pluginPath}" before launching Claude Code in strict mode.`;

  let targetStat;
  try {
    targetStat = await stat(pluginPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        category,
        path: pluginPath,
        status: "unmanaged",
        detail: `${envVarName} path does not exist; skipped.`,
      };
    }
    return {
      category,
      path: pluginPath,
      status: "blocking",
      detail: `${envVarName} path "${pluginPath}" could not be inspected (${err instanceof Error ? err.message : String(err)}); refusing strict launch fail-closed.`,
      remediation,
    };
  }

  if (!targetStat.isDirectory()) {
    return {
      category,
      path: pluginPath,
      status: "blocking",
      detail: `${envVarName} entry "${pluginPath}" is not a directory (e.g. a .zip plugin archive) and cannot be verified to exclude skills/ in strict mode.`,
      remediation,
    };
  }

  try {
    const directSkillsPath = join(pluginPath, "skills");
    if (await pathExistsLstat(directSkillsPath)) {
      const foundSkills = await listSkillDirEntries(directSkillsPath).catch(() => null);
      return {
        category,
        path: pluginPath,
        status: "blocking",
        ...(foundSkills && foundSkills.length > 0 ? { entries: foundSkills } : {}),
        detail: `${envVarName} directory "${pluginPath}" contains a skills/ directory, which would inject unmanaged skills into Claude Code.`,
        remediation,
      };
    }

    // Claude Code's --plugin-dir / CLAUDE_CODE_PLUGIN_DIRS also loads each child directory
    // or .zip when pointed at a folder of plugins; inspect immediate children too.
    const children = await readdir(pluginPath);
    const blockingChildren: string[] = [];
    for (const child of children.sort(compareStrings)) {
      if (child.startsWith(".")) {
        continue;
      }
      const childPath = join(pluginPath, child);
      let childStat;
      try {
        childStat = await stat(childPath);
      } catch {
        continue;
      }
      if (childStat.isFile() && child.toLowerCase().endsWith(".zip")) {
        blockingChildren.push(child);
        continue;
      }
      if (!childStat.isDirectory()) {
        continue;
      }
      if (await pathExistsLstat(join(childPath, "skills"))) {
        blockingChildren.push(child);
      }
    }

    if (blockingChildren.length > 0) {
      return {
        category,
        path: pluginPath,
        status: "blocking",
        entries: blockingChildren,
        detail: `${envVarName} directory "${pluginPath}" contains child plugin(s) with skills/ (${blockingChildren.join(", ")}), which would inject unmanaged skills into Claude Code.`,
        remediation,
      };
    }
  } catch (err) {
    return {
      category,
      path: pluginPath,
      status: "blocking",
      detail: `Failed to verify ${envVarName} directory "${pluginPath}" for skills/: ${err instanceof Error ? err.message : String(err)}`,
      remediation,
    };
  }

  return {
    category,
    path: pluginPath,
    status: "allowed",
    detail:
      envVarName === "ORCA_CLAUDE_HOOK_PLUGIN_DIR"
        ? "Verified Orca hook plugin directory (no skills/ directory); passed through via --plugin-dir."
        : "Verified hooks-only env-injected plugin directory (no skills/ directory); preserved for Orca compatibility.",
  };
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = "claude";
  readonly displayName = "Claude Code";
  readonly version = "0.1.0";

  async detect(env: EnvMap = process.env): Promise<HarnessInstallation | null> {
    const executable = await resolveClaudeBinary(env);
    if (!executable) {
      return null;
    }

    try {
      const proc = Bun.spawn([executable, "--version"], {
        env: filterDefinedEnv(env),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });

      const [stdout, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);

      if (exitCode !== 0) {
        return null;
      }

      const version = parseClaudeVersion(stdout);
      if (!version) {
        return null;
      }

      return {
        id: this.id,
        executable,
        version,
      };
    } catch {
      return null;
    }
  }

  async capabilities(
    _installation: HarnessInstallation,
    _env: EnvMap = process.env,
  ): Promise<Capabilities> {
    return {
      strictIsolation: true,
      notes:
        "Strict isolation via --setting-sources project,local, compiled --plugin-dir, --append-system-prompt-file, and --settings (autoMemoryEnabled: false). Shared native auth; no $HOME or config mutation.",
    };
  }

  async inspectAmbient(env: EnvMap, projectRealPath?: string): Promise<AmbientSource[]> {
    const homeDir = resolveHomeDir(env);
    const claudeUserDir = resolveClaudeUserDir(env);
    const sources: AmbientSource[] = [];

    // 1. User global skills (~/.claude/skills, including symlinks into ~/.agents/skills)
    const userSkillsPath = join(claudeUserDir, "skills");
    const userSkills = await listSkillDirEntries(userSkillsPath).catch(() => null);
    sources.push({
      category: "user-skills",
      path: userSkillsPath,
      status: "suppressed",
      ...(userSkills && userSkills.length > 0 ? { entries: userSkills } : {}),
      detail:
        userSkills && userSkills.length > 0
          ? `Suppressed ${userSkills.length} user global skill(s) via --setting-sources project,local (omits user scope).`
          : "User global skills suppressed via --setting-sources project,local (omits user scope).",
    });

    // 2. User global CLAUDE.md
    const userClaudeMdPath = join(claudeUserDir, "CLAUDE.md");
    const userClaudeMdContent = await readFile(userClaudeMdPath, "utf8").catch(() => null);
    sources.push({
      category: "user-instructions",
      path: userClaudeMdPath,
      status: "suppressed",
      detail:
        userClaudeMdContent !== null && userClaudeMdContent.trim().length > 0
          ? "User global CLAUDE.md present; suppressed via --setting-sources project,local."
          : "User global CLAUDE.md suppressed via --setting-sources project,local (not present or empty).",
    });

    // 3. User global rules (~/.claude/rules)
    const userRulesPath = join(claudeUserDir, "rules");
    const userRules = await listNonHiddenEntries(userRulesPath).catch(() => null);
    sources.push({
      category: "user-rules",
      path: userRulesPath,
      status: "suppressed",
      ...(userRules && userRules.length > 0 ? { entries: userRules } : {}),
      detail:
        userRules && userRules.length > 0
          ? `Suppressed ${userRules.length} user global rule file(s) via --setting-sources project,local.`
          : "User global rules suppressed via --setting-sources project,local.",
    });

    // 4. User settings.json (dropped except optional statusLine carry-over; never log credentials)
    const userSettingsPath = join(claudeUserDir, "settings.json");
    const settingsSummary = await inspectUserSettingsSummary(userSettingsPath);
    sources.push({
      category: "user-settings",
      path: userSettingsPath,
      status: "suppressed",
      detail: settingsSummary.exists
        ? settingsSummary.hasStatusLine
          ? "User settings.json dropped via --setting-sources project,local; statusLine object carried into session --settings without mutating user config."
          : "User settings.json dropped via --setting-sources project,local."
        : "User settings.json not present (dropped via --setting-sources project,local).",
    });

    // 5. Env-injected plugin dirs (CLAUDE_CODE_PLUGIN_DIRS)
    for (const pluginDir of parseDelimitedEnvPaths(env.CLAUDE_CODE_PLUGIN_DIRS)) {
      sources.push(
        await inspectEnvPluginSource(pluginDir, "CLAUDE_CODE_PLUGIN_DIRS", "env-plugin-dirs"),
      );
    }

    // 6. Orca hook plugin dir (ORCA_CLAUDE_HOOK_PLUGIN_DIR)
    const orcaHookDir = env.ORCA_CLAUDE_HOOK_PLUGIN_DIR?.trim();
    if (orcaHookDir && orcaHookDir.length > 0) {
      sources.push(
        await inspectEnvPluginSource(
          orcaHookDir,
          "ORCA_CLAUDE_HOOK_PLUGIN_DIR",
          "orca-hook-plugin",
        ),
      );
    }

    // 7. Project sources (kept by design via --setting-sources project,local)
    if (projectRealPath) {
      const projectSkillsPath = join(projectRealPath, ".claude", "skills");
      const projectSkills = await listSkillDirEntries(projectSkillsPath).catch(() => null);
      sources.push({
        category: "project-skills",
        path: projectSkillsPath,
        status: "allowed",
        ...(projectSkills && projectSkills.length > 0 ? { entries: projectSkills } : {}),
        detail:
          projectSkills && projectSkills.length > 0
            ? `Allowed ${projectSkills.length} project skill(s) via --setting-sources project,local.`
            : "Project skills allowed by design via --setting-sources project,local (none found).",
      });

      const projectClaudeMdPath = join(projectRealPath, "CLAUDE.md");
      const projectLocalMdPath = join(projectRealPath, "CLAUDE.local.md");
      const hasProjectMd = await pathExistsLstat(projectClaudeMdPath).catch(() => false);
      const hasLocalMd = await pathExistsLstat(projectLocalMdPath).catch(() => false);
      const presentFiles = [
        ...(hasProjectMd ? ["CLAUDE.md"] : []),
        ...(hasLocalMd ? ["CLAUDE.local.md"] : []),
      ];
      sources.push({
        category: "project-instructions",
        path: projectClaudeMdPath,
        status: "allowed",
        ...(presentFiles.length > 0 ? { entries: presentFiles } : {}),
        detail:
          presentFiles.length > 0
            ? `Allowed project instructions (${presentFiles.join(", ")}) via --setting-sources project,local.`
            : "Project instructions allowed by design via --setting-sources project,local (none found).",
      });
    }

    // 8. Auto memory (suppressed via autoMemoryEnabled: false in --settings)
    sources.push({
      category: "auto-memory",
      path: join(claudeUserDir, "projects"),
      status: "suppressed",
      detail: "Auto memory disabled per session via --settings (autoMemoryEnabled: false).",
    });

    // 9. Non-suppressible native bundled skills and built-in plugins
    sources.push({
      category: "bundled-skills",
      path: "<claude-bundled>",
      status: "allowed",
      detail:
        "Claude Code bundled skills (e.g. batch, code-review, simplify, loop, debug, verify) are native and non-suppressible.",
    });

    sources.push({
      category: "builtin-plugins",
      path: "<claude-builtin>",
      status: "allowed",
      detail:
        "Claude Code @builtin plugins (e.g. cc-plugin-agents-md, plugin-authoring, privacy, telemetry) are native and non-suppressible.",
    });

    // 10. ~/.claude.json (user account / trust / MCP — read regardless of --setting-sources; never read/modified by Cosplay)
    sources.push({
      category: "user-account-state",
      path: join(homeDir, ".claude.json"),
      status: "unmanaged",
      detail:
        "Read natively by Claude Code for existing login/trust/MCP regardless of --setting-sources; never read, copied, or modified by Cosplay.",
    });

    return sources;
  }

  private async runSharedValidation(context: DryRunValidationContext): Promise<Diagnostic[]> {
    const diagnostics: Diagnostic[] = [];

    if (context.installation === null) {
      diagnostics.push({
        severity: "error",
        code: "CLAUDE_NOT_INSTALLED",
        message: 'Claude Code executable ("claude") was not found on PATH.',
        remediation:
          "Install Claude Code and ensure `claude` is on PATH, or set COSPLAY_CLAUDE_BIN.",
      });
    }

    diagnostics.push(...validateReservedPassthroughArgs(context.nativeArgs));

    const configPath = context.profile.harnesses.claude?.configPath;
    if (configPath !== undefined) {
      const fragmentResult = await loadAndValidateProfileSettings(configPath);
      diagnostics.push(...fragmentResult.diagnostics);
    }

    const ambientSources = await this.inspectAmbient(context.env, context.projectRealPath);
    for (const source of ambientSources) {
      if (source.status === "blocking") {
        diagnostics.push({
          severity: "error",
          code: "CLAUDE_AMBIENT_BLOCKING",
          message: source.detail,
          remediation: source.remediation,
        });
      }
    }

    if (
      context.projectRealPath.startsWith("/private/tmp/claude-") ||
      context.projectRealPath.startsWith("/tmp/claude-")
    ) {
      diagnostics.push({
        severity: "warning",
        code: "CLAUDE_TMP_CLAUDE_MD_QUIRK",
        message: `Project path "${context.projectRealPath}" is under /private/tmp/claude-*, where Claude Code skips loading project CLAUDE.md.`,
        remediation: "Place the project outside /private/tmp/claude-* (e.g. under $HOME) if project CLAUDE.md is needed.",
      });
    }

    return diagnostics;
  }

  async validateDryRun(context: DryRunValidationContext): Promise<Diagnostic[]> {
    return this.runSharedValidation(context);
  }

  async validate(context: LaunchContext): Promise<Diagnostic[]> {
    return this.runSharedValidation({
      installation: context.installation,
      profile: context.profile,
      projectRealPath: context.projectRealPath,
      selectedSkillNames: context.skills.map((s) => s.visibleName),
      nativeArgs: context.nativeArgs,
      env: context.env,
    });
  }

  async prepare(context: LaunchContext): Promise<LaunchSpec> {
    // Defense-in-depth: fail closed even if caller invoked prepare() directly.
    const diagnostics = await this.validate(context);
    const errors = diagnostics.filter((d) => d.severity === "error");
    if (errors.length > 0) {
      const details = errors
        .map((d) => (d.remediation ? `${d.message} (${d.remediation})` : d.message))
        .join("\n");
      throw new Error(`Claude Code adapter refused strict launch:\n${details}`);
    }

    // 1. Materialize self-contained session plugin directory inside runtimeDir
    //    without mutating the immutable compiled environment or user/project config.
    const pluginDir = join(context.runtimeDir, "plugin");
    const pluginMetaDir = join(pluginDir, ".claude-plugin");
    await mkdir(pluginMetaDir, { recursive: true });

    const pluginManifest = {
      name: `cosplay-profile-${context.profile.name}`,
      version: this.version,
    };
    await atomicWriteFile(
      join(pluginMetaDir, "plugin.json"),
      `${JSON.stringify(pluginManifest, null, 2)}\n`,
    );

    if (context.skills.length > 0) {
      const pluginSkillsDir = resolve(join(pluginDir, "skills"));
      await mkdir(pluginSkillsDir, { recursive: true });

      for (const skill of context.skills) {
        const destSkillDir = resolve(pluginSkillsDir, skill.visibleName);
        if (!isPathStrictlyInside(pluginSkillsDir, destSkillDir)) {
          throw new Error(
            `Unsafe visible skill name "${skill.visibleName}" escaped plugin skills directory.`,
          );
        }
        await copyDirectoryWithoutHardlinks(skill.path, destSkillDir, destSkillDir);
      }
    }

    // 2. Build session-scoped --settings JSON:
    //    validated profile settings + autoMemoryEnabled: false + optional user statusLine carry-over.
    const sessionSettings: Record<string, unknown> = {};
    const configPath = context.profile.harnesses.claude?.configPath;
    if (configPath !== undefined) {
      const fragmentResult = await loadAndValidateProfileSettings(configPath);
      if (fragmentResult.settings) {
        Object.assign(sessionSettings, fragmentResult.settings);
      }
    }

    sessionSettings.autoMemoryEnabled = false;

    if (!Object.hasOwn(sessionSettings, "statusLine")) {
      const userSettingsPath = join(resolveClaudeUserDir(context.env), "settings.json");
      const userStatusLine = await readUserStatusLine(userSettingsPath);
      if (userStatusLine !== undefined) {
        sessionSettings.statusLine = userStatusLine;
      }
    }

    const settingsPath = join(context.runtimeDir, "settings.json");
    await atomicWriteFile(settingsPath, `${JSON.stringify(sessionSettings, null, 2)}\n`);

    // 3. Assemble verified Claude Code CLI arguments (mechanism 1).
    const args: string[] = [
      "--setting-sources",
      "project,local",
      "--plugin-dir",
      pluginDir,
    ];

    if (context.instructionsFile !== undefined) {
      args.push("--append-system-prompt-file", context.instructionsFile);
    }

    args.push("--settings", settingsPath);

    // Orca compatibility: pass verified hooks-only ORCA_CLAUDE_HOOK_PLUGIN_DIR when present on disk.
    const orcaHookDir = context.env.ORCA_CLAUDE_HOOK_PLUGIN_DIR?.trim();
    if (orcaHookDir && orcaHookDir.length > 0) {
      const orcaStat = await stat(orcaHookDir).catch(() => null);
      if (orcaStat?.isDirectory()) {
        args.push("--plugin-dir", orcaHookDir);
      }
    }

    args.push(...context.nativeArgs);

    // Never change $HOME or set CLAUDE_CONFIG_DIR; preserve existing env including verified CLAUDE_CODE_PLUGIN_DIRS.
    return {
      executable: context.installation.executable,
      args,
      cwd: context.projectRealPath,
      env: { ...context.env },
    };
  }

  async cleanup(_session: SessionManifest): Promise<void> {
    // Session runtime and manifest are retained for inspection; no external state to clean up.
  }
}
