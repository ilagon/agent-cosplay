import type { Stats } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  getEnvValue,
  isWindowsPlatform,
  normalizePathForComparison,
  pathsEqual,
  resolveHomeDir,
} from "../config/platform.ts";
import { isHardlinkedFileStat } from "../runtime/compiler.ts";
import { resolveExecutable, runCapturedProcess } from "../runtime/process.ts";
import {
  buildPlatformVerification,
  type AmbientSource,
  type Capabilities,
  type Diagnostic,
  type DryRunValidationContext,
  type HarnessAdapter,
  type HarnessInstallation,
  type LaunchContext,
  type LaunchSpec,
} from "./adapter.ts";

export const AGY_VERIFIED_PLATFORMS: readonly NodeJS.Platform[] = ["darwin", "win32"];
import { isPathStrictlyInside, scanSkillEntries } from "../skills/validate.ts";
import type { EnvMap, SessionManifest } from "../types.ts";

const PROJECT_SKILL_SUBDIRS = [
  join(".agents", "skills"),
  join(".agent", "skills"),
  join("_agents", "skills"),
  join("_agent", "skills"),
] as const;

const RESERVED_LONG_FLAGS = new Set([
  "add-dir",
  "settings",
  "remote-agent",
  "gemini-dir",
  "app-data-dir",
  "include-default-customizations",
  "continue",
  "conversation",
  "resume",
  "cwd",
  "project",
  "new-project",
]);

const RESERVED_SHORT_FLAGS = new Set(["c", "r"]);

function matchReservedFlag(arg: string): string | null {
  if (!arg.startsWith("-") || arg === "-" || arg === "--") {
    return null;
  }
  const eqIndex = arg.indexOf("=");
  const flagToken = eqIndex === -1 ? arg : arg.slice(0, eqIndex);

  if (flagToken.startsWith("--")) {
    const name = flagToken.slice(2);
    if (RESERVED_LONG_FLAGS.has(name) || RESERVED_SHORT_FLAGS.has(name)) {
      return flagToken;
    }
    return null;
  }

  const name = flagToken.slice(1);
  if (RESERVED_SHORT_FLAGS.has(name) || RESERVED_LONG_FLAGS.has(name)) {
    return flagToken;
  }
  return null;
}

function validateReservedFlags(nativeArgs: readonly string[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const arg of nativeArgs) {
    if (arg === "--") {
      break;
    }
    const matched = matchReservedFlag(arg);
    if (matched !== null) {
      diagnostics.push({
        severity: "error",
        code: "AGY_RESERVED_FLAG",
        message: `Reserved passthrough flag "${matched}" is not allowed with "agy" because it can bypass or break Cosplay profile isolation.`,
        remediation: `Remove "${matched}" from the native arguments passed after "--".`,
      });
    }
  }
  return diagnostics;
}

async function loadValidatedProfileSettings(
  configPath: string,
): Promise<
  | { readonly ok: true; readonly settings: Record<string, unknown> }
  | { readonly ok: false; readonly diagnostic: Diagnostic }
> {
  let raw: string;
  try {
    const st = await stat(configPath);
    if (!st.isFile()) {
      return {
        ok: false,
        diagnostic: {
          severity: "error",
          code: "AGY_INVALID_CONFIG",
          message: `Antigravity harness config path is not a regular file: ${configPath}.`,
          remediation: `Point harnesses.agy.config to a valid JSON object file or remove it from profile.yaml.`,
        },
      };
    }
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      diagnostic: {
        severity: "error",
        code: "AGY_INVALID_CONFIG",
        message: `Failed to read Antigravity harness config ${configPath}: ${detail}.`,
        remediation: `Create a valid JSON object file at ${configPath} or remove harnesses.agy.config from profile.yaml.`,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      diagnostic: {
        severity: "error",
        code: "AGY_INVALID_CONFIG",
        message: `Invalid JSON in Antigravity harness config ${configPath}: ${detail}.`,
        remediation: `Fix the JSON syntax in ${configPath}.`,
      },
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      diagnostic: {
        severity: "error",
        code: "AGY_INVALID_CONFIG",
        message: `Antigravity harness config ${configPath} must be a JSON object of settings.json keys.`,
        remediation: `Replace the top-level value in ${configPath} with a JSON object (e.g. {}).`,
      },
    };
  }

  return { ok: true, settings: parsed as Record<string, unknown> };
}

interface DiscoveredSkillEntry {
  readonly dirName: string;
  readonly frontmatterName?: string;
  readonly skillMdPath: string;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function resolveAgyExecutable(env: EnvMap): Promise<string | null> {
  const override = getEnvValue(env, "COSPLAY_AGY_BIN")?.trim();
  if (override && override.length > 0) {
    return resolveExecutable(override, { env });
  }
  return resolveExecutable("agy", { env });
}

function parseVersionOutput(rawOutput: string): string {
  const firstLine =
    rawOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (firstLine.length === 0) {
    return "unknown";
  }
  const semverMatch = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/.exec(firstLine);
  return semverMatch?.[1] ?? firstLine;
}

async function queryAgyVersion(executable: string, env: EnvMap): Promise<string | null> {
  try {
    const { stdout, stderr, exitCode } = await runCapturedProcess(executable, ["--version"], {
      env,
    });
    if (exitCode !== 0) {
      return null;
    }
    const combined = stdout.trim().length > 0 ? stdout : stderr;
    return parseVersionOutput(combined);
  } catch {
    return null;
  }
}

function extractFrontmatterName(content: string): string | undefined {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) {
    return undefined;
  }
  try {
    const parsed = parseYaml(match[1] ?? "");
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).name === "string"
    ) {
      const name = ((parsed as Record<string, unknown>).name as string).trim();
      return name.length > 0 ? name : undefined;
    }
  } catch {
    // Unmanaged skills may contain malformed YAML; fall back to directory name.
  }
  return undefined;
}

export interface AgyAmbientFs {
  readonly readdir: (targetPath: string) => Promise<string[]>;
  readonly stat: (targetPath: string) => Promise<Stats>;
  readonly readFile: (targetPath: string, encoding: BufferEncoding) => Promise<string>;
}

export interface AntigravityAdapterOptions {
  readonly ambientFs?: Partial<AgyAmbientFs>;
}

const DEFAULT_AMBIENT_FS: AgyAmbientFs = {
  readdir: (targetPath) => readdir(targetPath),
  stat: (targetPath) => stat(targetPath),
  readFile: (targetPath, encoding) => readFile(targetPath, encoding),
};

function isBenignMissingError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

async function scanSkillDirectories(
  rootDir: string,
  options: { failOnReadError?: boolean; fs?: AgyAmbientFs } = {},
): Promise<{ readonly entries: readonly DiscoveredSkillEntry[]; readonly readError?: string }> {
  const fsApi = options.fs ?? DEFAULT_AMBIENT_FS;
  let names: string[];
  try {
    names = await fsApi.readdir(rootDir);
  } catch (err) {
    if (isBenignMissingError(err)) {
      return { entries: [] };
    }
    if (options.failOnReadError) {
      const detail = err instanceof Error ? err.message : String(err);
      return { entries: [], readError: detail };
    }
    return { entries: [] };
  }

  names.sort(compareCodePoints);
  const discovered: DiscoveredSkillEntry[] = [];

  for (const name of names) {
    if (name.startsWith(".")) {
      continue;
    }
    const entryDir = join(rootDir, name);
    let entryStat;
    try {
      entryStat = await fsApi.stat(entryDir);
    } catch (err) {
      if (isBenignMissingError(err)) {
        continue;
      }
      if (options.failOnReadError) {
        const detail = err instanceof Error ? err.message : String(err);
        return { entries: discovered, readError: `${entryDir}: ${detail}` };
      }
      continue;
    }
    if (!entryStat.isDirectory()) {
      continue;
    }

    const skillMdPath = join(entryDir, "SKILL.md");
    let skillMdStat;
    try {
      skillMdStat = await fsApi.stat(skillMdPath);
    } catch (err) {
      if (isBenignMissingError(err)) {
        continue;
      }
      if (options.failOnReadError) {
        const detail = err instanceof Error ? err.message : String(err);
        return { entries: discovered, readError: `${skillMdPath}: ${detail}` };
      }
      continue;
    }
    if (!skillMdStat.isFile()) {
      continue;
    }

    let frontmatterName: string | undefined;
    try {
      const raw = await fsApi.readFile(skillMdPath, "utf8");
      frontmatterName = extractFrontmatterName(raw);
    } catch (err) {
      if (!isBenignMissingError(err) && options.failOnReadError) {
        const detail = err instanceof Error ? err.message : String(err);
        return { entries: discovered, readError: `${skillMdPath}: ${detail}` };
      }
      // Directory name is still captured if SKILL.md is benignly absent/unparseable.
    }

    discovered.push({
      dirName: name,
      frontmatterName,
      skillMdPath,
    });
  }

  return { entries: discovered };
}

async function scanPluginDirectories(
  rootDir: string,
  options: { failOnReadError?: boolean; fs?: AgyAmbientFs } = {},
): Promise<{ readonly entries: readonly string[]; readonly readError?: string }> {
  const fsApi = options.fs ?? DEFAULT_AMBIENT_FS;
  let names: string[];
  try {
    names = await fsApi.readdir(rootDir);
  } catch (err) {
    if (isBenignMissingError(err)) {
      return { entries: [] };
    }
    if (options.failOnReadError) {
      const detail = err instanceof Error ? err.message : String(err);
      return { entries: [], readError: detail };
    }
    return { entries: [] };
  }

  names.sort(compareCodePoints);
  const plugins: string[] = [];

  for (const name of names) {
    if (name.startsWith(".")) {
      continue;
    }
    const pluginPath = join(rootDir, name);
    try {
      const st = await fsApi.stat(pluginPath);
      if (st.isDirectory()) {
        plugins.push(name);
      }
    } catch (err) {
      if (isBenignMissingError(err)) {
        continue;
      }
      if (options.failOnReadError) {
        const detail = err instanceof Error ? err.message : String(err);
        return { entries: plugins, readError: `${pluginPath}: ${detail}` };
      }
      continue;
    }
  }

  return { entries: plugins };
}

async function scanModularRules(
  rootDir: string,
  options: { failOnReadError?: boolean; fs?: AgyAmbientFs } = {},
): Promise<{ readonly entries: readonly string[]; readonly readError?: string }> {
  const fsApi = options.fs ?? DEFAULT_AMBIENT_FS;
  let names: string[];
  try {
    names = await fsApi.readdir(rootDir);
  } catch (err) {
    if (isBenignMissingError(err)) {
      return { entries: [] };
    }
    if (options.failOnReadError) {
      const detail = err instanceof Error ? err.message : String(err);
      return { entries: [], readError: detail };
    }
    return { entries: [] };
  }

  names.sort(compareCodePoints);
  const rules: string[] = [];

  for (const name of names) {
    if (name.startsWith(".") || !name.toLowerCase().endsWith(".md")) {
      continue;
    }
    const rulePath = join(rootDir, name);
    try {
      const st = await fsApi.stat(rulePath);
      if (st.isFile()) {
        rules.push(name);
      }
    } catch (err) {
      if (isBenignMissingError(err)) {
        continue;
      }
      if (options.failOnReadError) {
        const detail = err instanceof Error ? err.message : String(err);
        return { entries: rules, readError: `${rulePath}: ${detail}` };
      }
      continue;
    }
  }

  return { entries: rules };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveSafeRealPath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

async function findGitRoot(startDir: string): Promise<string | null> {
  let current = resolve(startDir);
  while (true) {
    if (await pathExists(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (pathsEqual(parent, current)) {
      return null;
    }
    current = parent;
  }
}

async function discoverProjectSkillRoots(
  projectRealPath: string,
  homeDir: string,
): Promise<readonly string[]> {
  const startDir = resolve(projectRealPath);
  const gitRoot = await findGitRoot(startDir);
  const homeReal = await resolveSafeRealPath(homeDir);
  const homeAgentsSkillsReal = await resolveSafeRealPath(join(homeReal, ".agents", "skills"));

  const ancestorDirs: string[] = [];
  if (gitRoot !== null) {
    let current = startDir;
    while (true) {
      ancestorDirs.push(current);
      if (pathsEqual(current, gitRoot)) {
        break;
      }
      const parent = dirname(current);
      if (pathsEqual(parent, current)) {
        break;
      }
      current = parent;
    }
  } else {
    ancestorDirs.push(startDir);
  }

  const skillRoots: string[] = [];
  const seen = new Set<string>();

  for (const dir of ancestorDirs) {
    for (const relSubdir of PROJECT_SKILL_SUBDIRS) {
      const candidate = join(dir, relSubdir);
      const candidateReal = await resolveSafeRealPath(candidate);
      // Never misclassify ~/.agents/skills as a project skill root.
      if (pathsEqual(candidateReal, homeAgentsSkillsReal)) {
        continue;
      }
      const candidateKey = normalizePathForComparison(candidateReal);
      if (!seen.has(candidateKey)) {
        seen.add(candidateKey);
        skillRoots.push(candidate);
      }
    }
  }

  return skillRoots;
}

type GlobalRuleScanResult =
  | { readonly state: "absent" }
  | { readonly state: "empty" }
  | { readonly state: "non-empty"; readonly bytes: number }
  | { readonly state: "unreadable"; readonly detail: string };

async function scanGlobalStandaloneRule(
  filePath: string,
  fsApi: AgyAmbientFs = DEFAULT_AMBIENT_FS,
): Promise<GlobalRuleScanResult> {
  let st;
  try {
    st = await fsApi.stat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { state: "absent" };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { state: "unreadable", detail };
  }

  if (!st.isFile()) {
    return { state: "absent" };
  }

  try {
    const content = await fsApi.readFile(filePath, "utf8");
    const trimmedLength = Buffer.byteLength(content.trim(), "utf8");
    if (trimmedLength === 0) {
      return { state: "empty" };
    }
    return { state: "non-empty", bytes: trimmedLength };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { state: "unreadable", detail };
  }
}

async function scanUnmanagedConfigFile(
  filePath: string,
  topLevelKey: "hooks" | "mcpServers",
  fsApi: AgyAmbientFs = DEFAULT_AMBIENT_FS,
): Promise<{ readonly present: boolean; readonly entries?: readonly string[] }> {
  let content: string;
  try {
    const st = await fsApi.stat(filePath);
    if (!st.isFile()) {
      return { present: false };
    }
    content = await fsApi.readFile(filePath, "utf8");
  } catch {
    return { present: false };
  }

  if (content.trim().length === 0) {
    return { present: false };
  }

  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const section = (parsed as Record<string, unknown>)[topLevelKey];
      if (section !== null && typeof section === "object" && !Array.isArray(section)) {
        const names = Object.keys(section as Record<string, unknown>).sort(compareCodePoints);
        if (names.length > 0) {
          return { present: true, entries: names };
        }
      }
    }
  } catch {
    // Non-JSON or unexpected shape is still reported as unmanaged if non-empty.
  }

  return { present: true };
}

interface AmbientScanBundle {
  readonly sources: readonly AmbientSource[];
  readonly diagnostics: readonly Diagnostic[];
}

async function performAmbientScan(
  env: EnvMap,
  projectRealPath?: string,
  fsApi: AgyAmbientFs = DEFAULT_AMBIENT_FS,
): Promise<AmbientScanBundle> {
  const homeDir = resolveHomeDir(env);
  const sources: AmbientSource[] = [];
  const diagnostics: Diagnostic[] = [];

  // 1. Blocking (fail-closed) unsuppressible skill directories
  const blockingSkillDirs = [
    {
      category: "unmanaged-skills-gemini",
      code: "AGY_UNSUPPRESSIBLE_GEMINI_SKILLS",
      path: join(homeDir, ".gemini", "skills"),
      label: "~/.gemini/skills",
    },
    {
      category: "unmanaged-skills-cli",
      code: "AGY_UNSUPPRESSIBLE_CLI_SKILLS",
      path: join(homeDir, ".gemini", "antigravity-cli", "skills"),
      label: "~/.gemini/antigravity-cli/skills",
    },
  ] as const;

  for (const dirSpec of blockingSkillDirs) {
    const scanned = await scanSkillDirectories(dirSpec.path, { failOnReadError: true, fs: fsApi });
    if (scanned.readError !== undefined) {
      const remediation = `Fix permissions on ${dirSpec.path} so Cosplay can verify strict isolation before launching.`;
      sources.push({
        category: dirSpec.category,
        path: dirSpec.path,
        status: "blocking",
        detail: `Cannot inspect ${dirSpec.label} (${scanned.readError}); strict mode fails closed.`,
        remediation,
      });
      diagnostics.push({
        severity: "error",
        code: dirSpec.code,
        message: `Cannot inspect unsuppressible skill directory ${dirSpec.path}: ${scanned.readError}.`,
        remediation,
      });
      continue;
    }

    if (scanned.entries.length > 0) {
      const dirNames = scanned.entries.map((e) => e.dirName);
      const skillPaths = scanned.entries.map((e) => e.skillMdPath);
      const remediation = `Import desired skills with "cosplay skill import <path>" and remove unmanaged skill directories from ${dirSpec.path} before launching in strict mode.`;
      sources.push({
        category: dirSpec.category,
        path: dirSpec.path,
        status: "blocking",
        entries: dirNames,
        detail: `${dirNames.length} unsuppressible skill(s) in ${dirSpec.label} bypass .agents/skills.json exclude in live agy turns.`,
        remediation,
      });
      diagnostics.push({
        severity: "error",
        code: dirSpec.code,
        message: `Strict mode blocked: unsuppressible unmanaged skill(s) found in ${dirSpec.path}: ${skillPaths.join(", ")}.`,
        remediation,
      });
    }
  }

  // 2. Blocking (fail-closed) non-empty standalone global rule files
  const globalRuleFiles = [
    join(homeDir, ".gemini", "AGENTS.md"),
    join(homeDir, ".gemini", "GEMINI.md"),
    join(homeDir, ".gemini", "config", "AGENTS.md"),
    join(homeDir, ".gemini", "config", "GEMINI.md"),
  ] as const;

  for (const rulePath of globalRuleFiles) {
    const ruleScan = await scanGlobalStandaloneRule(rulePath, fsApi);
    if (ruleScan.state === "non-empty") {
      const remediation = `Move shared instructions into ~/.cosplay/AGENTS.md (or a profile AGENTS.md), then empty or remove ${rulePath}.`;
      sources.push({
        category: "global-rules",
        path: rulePath,
        status: "blocking",
        detail: `Non-empty standalone global rule file (${ruleScan.bytes} bytes after trim) cannot be excluded via .agents/rules.json.`,
        remediation,
      });
      diagnostics.push({
        severity: "error",
        code: "AGY_BLOCKING_GLOBAL_RULE",
        message: `Strict mode blocked: non-empty standalone global rule file exists at ${rulePath} (${ruleScan.bytes} bytes after trim) and cannot be suppressed by agy.`,
        remediation,
      });
    } else if (ruleScan.state === "unreadable") {
      const remediation = `Fix permissions on ${rulePath} so Cosplay can verify it is empty before launching.`;
      sources.push({
        category: "global-rules",
        path: rulePath,
        status: "blocking",
        detail: `Cannot read standalone global rule file (${ruleScan.detail}); strict mode fails closed.`,
        remediation,
      });
      diagnostics.push({
        severity: "error",
        code: "AGY_BLOCKING_GLOBAL_RULE",
        message: `Strict mode blocked: cannot read standalone global rule file ${rulePath}: ${ruleScan.detail}.`,
        remediation,
      });
    }
  }

  // 3. Suppressible ambient sources (fail closed if unreadable, since unenumerated entries cannot be suppressed)
  const recordUnreadableSuppressible = (category: string, dirPath: string, readError: string) => {
    const remediation = `Fix permissions on ${dirPath} so Cosplay can enumerate and suppress unmanaged entries in strict mode.`;
    sources.push({
      category,
      path: dirPath,
      status: "blocking",
      detail: `Cannot inspect ${dirPath} (${readError}); strict mode fails closed when unmanaged entries cannot be enumerated for suppression.`,
      remediation,
    });
    diagnostics.push({
      severity: "error",
      code: "AGY_UNREADABLE_AMBIENT_SOURCE",
      message: `Strict mode blocked: cannot inspect ambient directory ${dirPath} (${readError}) to build suppression manifests.`,
      remediation,
    });
  };

  const agentsSkillsDir = join(homeDir, ".agents", "skills");
  const agentsSkills = await scanSkillDirectories(agentsSkillsDir, { failOnReadError: true, fs: fsApi });
  if (agentsSkills.readError !== undefined) {
    recordUnreadableSuppressible("unmanaged-skills", agentsSkillsDir, agentsSkills.readError);
  } else if (agentsSkills.entries.length > 0) {
    sources.push({
      category: "unmanaged-skills",
      path: agentsSkillsDir,
      status: "suppressed",
      entries: agentsSkills.entries.map((e) => e.dirName),
      detail: "Suppressed per-session via generated .agents/skills.json exclude (except selected profile/project skills).",
    });
  }

  const configSkillsDir = join(homeDir, ".gemini", "config", "skills");
  const configSkills = await scanSkillDirectories(configSkillsDir, { failOnReadError: true, fs: fsApi });
  if (configSkills.readError !== undefined) {
    recordUnreadableSuppressible("unmanaged-skills", configSkillsDir, configSkills.readError);
  } else if (configSkills.entries.length > 0) {
    sources.push({
      category: "unmanaged-skills",
      path: configSkillsDir,
      status: "suppressed",
      entries: configSkills.entries.map((e) => e.dirName),
      detail: "Suppressed per-session via generated .agents/skills.json exclude (except selected profile/project skills).",
    });
  }

  const pluginsDir = join(homeDir, ".gemini", "config", "plugins");
  const pluginsScan = await scanPluginDirectories(pluginsDir, { failOnReadError: true, fs: fsApi });
  if (pluginsScan.readError !== undefined) {
    recordUnreadableSuppressible("global-plugins", pluginsDir, pluginsScan.readError);
  } else if (pluginsScan.entries.length > 0) {
    sources.push({
      category: "global-plugins",
      path: pluginsDir,
      status: "suppressed",
      entries: pluginsScan.entries,
      detail: "Suppressed per-session via generated .agents/plugins.json exclude.",
    });
  }

  const rulesDir = join(homeDir, ".gemini", "config", "rules");
  const modularRulesScan = await scanModularRules(rulesDir, { failOnReadError: true, fs: fsApi });
  if (modularRulesScan.readError !== undefined) {
    recordUnreadableSuppressible("global-modular-rules", rulesDir, modularRulesScan.readError);
  } else if (modularRulesScan.entries.length > 0) {
    sources.push({
      category: "global-modular-rules",
      path: rulesDir,
      status: "suppressed",
      entries: modularRulesScan.entries,
      detail: "Suppressed per-session via generated .agents/rules.json exclude.",
    });
  }

  // 4. Allowed sources: bundled skills and project skills
  const bundledSkillDirs = [
    join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills"),
    join(homeDir, ".gemini", "antigravity-cli", "builtin", "contrib", "skills"),
  ] as const;

  for (const builtinDir of bundledSkillDirs) {
    const bundled = await scanSkillDirectories(builtinDir, { fs: fsApi });
    if (bundled.entries.length > 0) {
      sources.push({
        category: "bundled-skills",
        path: builtinDir,
        status: "allowed",
        entries: bundled.entries.map((e) => e.dirName),
        detail: "Antigravity CLI bundled skills are allowed by default.",
      });
    }
  }

  if (projectRealPath) {
    const projectSkillRoots = await discoverProjectSkillRoots(projectRealPath, homeDir);
    for (const root of projectSkillRoots) {
      const projSkills = await scanSkillDirectories(root, { fs: fsApi });
      if (projSkills.entries.length > 0) {
        sources.push({
          category: "project-skills",
          path: root,
          status: "allowed",
          entries: projSkills.entries.map((e) => e.dirName),
          detail: "Project-provided skills are allowed by default and excluded from .agents/skills.json denylist.",
        });
      }
    }
  }

  // 5. Unmanaged (non-blocking, out of v0.1 scope) global hooks & MCP
  const hooksFile = join(homeDir, ".gemini", "config", "hooks.json");
  const hooksScan = await scanUnmanagedConfigFile(hooksFile, "hooks", fsApi);
  if (hooksScan.present) {
    sources.push({
      category: "global-hooks",
      path: hooksFile,
      status: "unmanaged",
      ...(hooksScan.entries ? { entries: hooksScan.entries } : {}),
      detail: "Global Antigravity hooks are shared and outside Cosplay v0.1 scope (not suppressed).",
    });
    diagnostics.push({
      severity: "warning",
      code: "AGY_UNMANAGED_HOOKS",
      message: `Global Antigravity hooks file ${hooksFile} is unmanaged in v0.1 and remains active during launch.`,
    });
  }

  const mcpFile = join(homeDir, ".gemini", "config", "mcp_config.json");
  const mcpScan = await scanUnmanagedConfigFile(mcpFile, "mcpServers", fsApi);
  if (mcpScan.present) {
    sources.push({
      category: "global-mcp",
      path: mcpFile,
      status: "unmanaged",
      ...(mcpScan.entries ? { entries: mcpScan.entries } : {}),
      detail: "Global Antigravity MCP servers are shared and outside Cosplay v0.1 scope (not suppressed).",
    });
    diagnostics.push({
      severity: "warning",
      code: "AGY_UNMANAGED_MCP",
      message: `Global Antigravity MCP config ${mcpFile} is unmanaged in v0.1 and remains active during launch.`,
    });
  }

  return { sources, diagnostics };
}

async function copySkillDirectly(sourceDir: string, destDir: string): Promise<void> {
  const { entries } = await scanSkillEntries(sourceDir);
  const destRoot = resolve(destDir);
  await mkdir(destRoot, { recursive: true });

  for (const entry of entries) {
    const destPath = resolve(destRoot, ...entry.relPath.split("/"));
    if (!isPathStrictlyInside(destRoot, destPath)) {
      throw new Error(
        `Unsafe materialized destination path "${entry.relPath}" escaped agy skill directory ${destRoot}.`,
      );
    }

    if (entry.kind === "dir") {
      await mkdir(destPath, { recursive: true });
    } else {
      await mkdir(dirname(destPath), { recursive: true });
      await copyFile(entry.absPath, destPath);
      if (!isWindowsPlatform()) {
        await chmod(destPath, entry.executable ? 0o755 : 0o644);
      }
      const [srcStat, dstStat] = await Promise.all([lstat(entry.absPath), lstat(destPath)]);
      if (isHardlinkedFileStat(srcStat, dstStat)) {
        throw new Error(
          `Materialized agy skill file "${destPath}" appears hardlinked to "${entry.absPath}"; aborting.`,
        );
      }
    }
  }
}

async function computeExcludedSkillNames(
  context: LaunchContext,
  homeDir: string,
  fsApi: AgyAmbientFs = DEFAULT_AMBIENT_FS,
): Promise<readonly string[]> {
  const unmanagedDirs = [
    join(homeDir, ".agents", "skills"),
    join(homeDir, ".gemini", "config", "skills"),
  ];

  const unmanagedCandidates = new Set<string>();
  for (const dir of unmanagedDirs) {
    const scanned = await scanSkillDirectories(dir, { failOnReadError: true, fs: fsApi });
    if (scanned.readError !== undefined) {
      throw new Error(
        `Strict mode blocked: cannot inspect ambient skill directory ${dir} (${scanned.readError}).`,
      );
    }
    for (const entry of scanned.entries) {
      unmanagedCandidates.add(entry.dirName);
      if (entry.frontmatterName !== undefined) {
        unmanagedCandidates.add(entry.frontmatterName);
      }
    }
  }

  const protectedLower = new Set<string>();
  for (const skill of context.skills) {
    protectedLower.add(skill.visibleName.toLowerCase());
    protectedLower.add(skill.frontmatterName.toLowerCase());
  }

  const projectSkillRoots = await discoverProjectSkillRoots(context.projectRealPath, homeDir);
  for (const root of projectSkillRoots) {
    const scanned = await scanSkillDirectories(root, { fs: fsApi });
    for (const entry of scanned.entries) {
      protectedLower.add(entry.dirName.toLowerCase());
      if (entry.frontmatterName !== undefined) {
        protectedLower.add(entry.frontmatterName.toLowerCase());
      }
    }
  }

  return Array.from(unmanagedCandidates)
    .filter((name) => !protectedLower.has(name.toLowerCase()))
    .sort(compareCodePoints);
}

export class AntigravityAdapter implements HarnessAdapter {
  readonly id = "agy";
  readonly displayName = "Antigravity CLI";
  readonly version = "0.1.0";
  private readonly ambientFs: AgyAmbientFs;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.ambientFs = {
      ...DEFAULT_AMBIENT_FS,
      ...options.ambientFs,
    };
  }

  async detect(env: EnvMap = process.env): Promise<HarnessInstallation | null> {
    const executable = await resolveAgyExecutable(env);
    if (!executable) {
      return null;
    }
    const version = await queryAgyVersion(executable, env);
    if (version === null) {
      return null;
    }
    return {
      id: this.id,
      executable,
      version,
    };
  }

  async capabilities(_installation: HarnessInstallation, _env?: EnvMap): Promise<Capabilities> {
    return {
      strictIsolation: true,
      verifiedPlatforms: AGY_VERIFIED_PLATFORMS,
      platformVerification: buildPlatformVerification(this.id, AGY_VERIFIED_PLATFORMS),
      notes:
        "Conditional Go (fail-closed): isolates via --add-dir with .agents/{skills,plugins,rules}.json; blocks launch if ~/.gemini/skills, ~/.gemini/antigravity-cli/skills, or non-empty global AGENTS.md/GEMINI.md exist.",
    };
  }

  async inspectAmbient(env: EnvMap, projectRealPath?: string): Promise<AmbientSource[]> {
    const { sources } = await performAmbientScan(env, projectRealPath, this.ambientFs);
    return [...sources];
  }

  async validateDryRun(context: DryRunValidationContext): Promise<Diagnostic[]> {
    const diagnostics: Diagnostic[] = [];

    if (context.installation === null) {
      diagnostics.push({
        severity: "error",
        code: "AGY_NOT_INSTALLED",
        message: 'Antigravity CLI ("agy") is not installed or was not found on PATH.',
        remediation: 'Install Antigravity CLI and ensure "agy" is available on PATH.',
      });
    }

    const ambient = await performAmbientScan(
      context.env,
      context.projectRealPath,
      this.ambientFs,
    );
    diagnostics.push(...ambient.diagnostics);

    diagnostics.push(...validateReservedFlags(context.nativeArgs));

    const agyConfigPath = context.profile.harnesses.agy?.configPath;
    if (agyConfigPath !== undefined) {
      const configResult = await loadValidatedProfileSettings(agyConfigPath);
      if (!configResult.ok) {
        diagnostics.push(configResult.diagnostic);
      }
    }

    return diagnostics;
  }

  async validate(context: LaunchContext): Promise<Diagnostic[]> {
    return this.validateDryRun({
      installation: context.installation,
      profile: context.profile,
      projectRealPath: context.projectRealPath,
      selectedSkillNames: context.skills.map((s) => s.visibleName),
      nativeArgs: context.nativeArgs,
      env: context.env,
    });
  }

  async prepare(context: LaunchContext): Promise<LaunchSpec> {
    const reservedErrors = validateReservedFlags(context.nativeArgs);
    if (reservedErrors.length > 0) {
      throw new Error(reservedErrors.map((d) => d.message).join("\n"));
    }

    const homeDir = resolveHomeDir(context.env);
    const agyEnvDir = join(context.runtimeDir, "agy-env");
    const agyAgentsDir = join(agyEnvDir, ".agents");
    const agySkillsDir = join(agyAgentsDir, "skills");

    await mkdir(agySkillsDir, { recursive: true });

    if (context.instructionsFile !== undefined) {
      await copyFile(context.instructionsFile, join(agyEnvDir, "AGENTS.md"));
    }

    for (const skill of context.skills) {
      const destSkillDir = resolve(agySkillsDir, skill.visibleName);
      if (!isPathStrictlyInside(agySkillsDir, destSkillDir)) {
        throw new Error(
          `Unsafe visible skill name "${skill.visibleName}" escaped agy skills directory.`,
        );
      }
      await copySkillDirectly(skill.path, destSkillDir);
    }

    const excludedSkills = await computeExcludedSkillNames(context, homeDir, this.ambientFs);
    const pluginsDir = join(homeDir, ".gemini", "config", "plugins");
    const pluginsScan = await scanPluginDirectories(pluginsDir, {
      failOnReadError: true,
      fs: this.ambientFs,
    });
    if (pluginsScan.readError !== undefined) {
      throw new Error(
        `Strict mode blocked: cannot inspect plugins directory ${pluginsDir} (${pluginsScan.readError}).`,
      );
    }
    const rulesDir = join(homeDir, ".gemini", "config", "rules");
    const rulesScan = await scanModularRules(rulesDir, {
      failOnReadError: true,
      fs: this.ambientFs,
    });
    if (rulesScan.readError !== undefined) {
      throw new Error(
        `Strict mode blocked: cannot inspect rules directory ${rulesDir} (${rulesScan.readError}).`,
      );
    }

    await Promise.all([
      writeFile(
        join(agyAgentsDir, "skills.json"),
        `${JSON.stringify({ exclude: excludedSkills }, null, 2)}\n`,
        "utf8",
      ),
      writeFile(
        join(agyAgentsDir, "plugins.json"),
        `${JSON.stringify({ exclude: pluginsScan.entries }, null, 2)}\n`,
        "utf8",
      ),
      writeFile(
        join(agyAgentsDir, "rules.json"),
        `${JSON.stringify({ exclude: rulesScan.entries }, null, 2)}\n`,
        "utf8",
      ),
    ]);

    const args: string[] = ["--add-dir", agyEnvDir];

    const agyConfigPath = context.profile.harnesses.agy?.configPath;
    if (agyConfigPath !== undefined) {
      const configResult = await loadValidatedProfileSettings(agyConfigPath);
      if (!configResult.ok) {
        throw new Error(configResult.diagnostic.message);
      }
      const settingsSnapshotPath = join(context.runtimeDir, "agy-settings.json");
      await writeFile(
        settingsSnapshotPath,
        `${JSON.stringify(configResult.settings, null, 2)}\n`,
        "utf8",
      );
      args.push("--settings", settingsSnapshotPath);
    }

    args.push(...context.nativeArgs);

    return {
      executable: context.installation.executable,
      args,
      cwd: context.projectRealPath,
      env: context.env,
    };
  }

  async cleanup(_session: SessionManifest): Promise<void> {
    // Immutable agy-env under runtimeDir is intentionally retained so `agy --conversation <id>` never silently drops `--add-dir`.
  }
}
