import type { Stats } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { isWindowsDrivePath, pathsEqual } from "../config/platform.ts";
import { computeDigestForScannedEntries } from "./digest.ts";

export const SKILL_VISIBLE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

const SCRIPT_EXTENSIONS = new Set([
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".py",
  ".rb",
  ".pl",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".ps1",
  ".bat",
  ".cmd",
]);

export class SkillValidationError extends Error {
  readonly filePath?: string;

  constructor(message: string, filePath?: string) {
    super(message);
    this.name = "SkillValidationError";
    this.filePath = filePath;
  }
}

export interface SkillFrontmatter {
  readonly name: string;
  readonly description: string;
}

const SkillFrontmatterSchema = z.looseObject({
  name: z
    .string({ error: "must be a non-empty string" })
    .min(1, "must not be empty")
    .refine(
      (value) => SKILL_VISIBLE_NAME_PATTERN.test(value) && !value.includes(".."),
      "must be a valid skill name without path traversal, whitespace, or path separators",
    ),
  description: z
    .string({ error: "must be a non-empty string" })
    .refine((value) => value.trim().length > 0, "must not be empty"),
});

export function validateSkillFrontmatter(content: string, filePath: string): SkillFrontmatter {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) {
    throw new SkillValidationError(
      `Invalid ${filePath}: missing or unclosed YAML frontmatter delimited by ---`,
      filePath,
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(match[1] ?? "");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SkillValidationError(
      `Invalid YAML frontmatter in ${filePath}: ${detail}`,
      filePath,
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SkillValidationError(
      `Invalid YAML frontmatter in ${filePath}: frontmatter must be a mapping`,
      filePath,
    );
  }

  const result = SkillFrontmatterSchema.safeParse(parsed);
  if (!result.success) {
    const parts = result.error.issues.map((issue) => {
      const field = issue.path.map(String).join(".") || "<frontmatter>";
      return `field "${field}": ${issue.message}`;
    });
    throw new SkillValidationError(
      `Invalid SKILL.md frontmatter in ${filePath}: ${parts.join("; ")}`,
      filePath,
    );
  }

  return {
    name: result.data.name,
    description: result.data.description,
  };
}

export type ScannedSkillEntry =
  | {
      readonly kind: "dir";
      readonly relPath: string;
      readonly absPath: string;
    }
  | {
      readonly kind: "file";
      readonly relPath: string;
      readonly absPath: string;
      readonly mode: number;
      readonly executable: boolean;
      readonly size: number;
    };

export interface ScanSkillEntriesOptions {
  /**
   * Skill-relative POSIX paths recorded as mode `120000` (symlink) in a Git tree.
   * When Git checks out symlinks as plain text stubs (e.g., Windows `core.symlinks=false`),
   * these entries are validated and dereferenced with the same rules as OS symlinks.
   */
  readonly gitSymlinkRelPaths?: ReadonlySet<string>;
}

const MAX_SYMLINK_HOPS = 40;

export function isPathStrictlyInside(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  if (rel === "" || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
    return false;
  }
  return !isAbsolute(rel);
}

function staysWithinRootLexically(relPath: string, linkTarget: string): boolean {
  const dirParts = relPath.includes("/") ? relPath.split("/").slice(0, -1) : [];
  let depth = dirParts.length;
  for (const segment of linkTarget.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
    } else {
      depth += 1;
    }
  }
  return depth > 0;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateEntrySegment(segment: string, entryPath: string): void {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0")
  ) {
    throw new SkillValidationError(`Unsafe path segment "${segment}" in ${entryPath}`, entryPath);
  }
}

function isAbsoluteOrUnsafeLinkTarget(rawTarget: string): boolean {
  return (
    rawTarget.length === 0 ||
    rawTarget.includes("\0") ||
    isAbsolute(rawTarget) ||
    rawTarget.startsWith("/") ||
    rawTarget.startsWith("\\") ||
    isWindowsDrivePath(rawTarget)
  );
}

async function resolveAndDereferenceSymlinkEntry(
  sourceRealRoot: string,
  relPath: string,
  entryPath: string,
  initialStat: Stats,
  gitSymlinkRelPaths?: ReadonlySet<string>,
): Promise<Extract<ScannedSkillEntry, { kind: "file" }>> {
  const visited = new Set<string>([relPath]);
  let currentRel = relPath;
  let currentAbs = entryPath;
  let currentStat = initialStat;
  let initialRawTarget: string | undefined;
  let hops = 0;

  while (true) {
    const isOsLink = currentStat.isSymbolicLink();
    const isGitStubLink =
      !isOsLink && currentStat.isFile() && Boolean(gitSymlinkRelPaths?.has(currentRel));

    if (!isOsLink && !isGitStubLink) {
      break;
    }

    const rawTarget = isOsLink ? await readlink(currentAbs) : await readFile(currentAbs, "utf8");
    if (initialRawTarget === undefined) {
      initialRawTarget = rawTarget;
    }

    if (isAbsoluteOrUnsafeLinkTarget(rawTarget)) {
      throw new SkillValidationError(
        `Rejected unsafe or absolute symlink "${relPath}" -> "${rawTarget}"`,
        entryPath,
      );
    }

    // Normalize Windows backslash separators returned by readlink() before lexical containment checks.
    const normalizedTarget = rawTarget.replaceAll("\\", "/");
    if (!staysWithinRootLexically(currentRel, normalizedTarget)) {
      throw new SkillValidationError(
        `Rejected escaping symlink "${relPath}" -> "${rawTarget}"`,
        entryPath,
      );
    }

    const parentRel = posix.dirname(currentRel);
    const nextRel = posix.normalize(
      parentRel === "." ? normalizedTarget : `${parentRel}/${normalizedTarget}`,
    );
    if (
      nextRel.length === 0 ||
      nextRel === "." ||
      nextRel === ".." ||
      nextRel.startsWith("../") ||
      nextRel.startsWith("/")
    ) {
      throw new SkillValidationError(
        `Rejected escaping symlink "${relPath}" -> "${rawTarget}"`,
        entryPath,
      );
    }

    const lexicalResolved = resolve(sourceRealRoot, ...nextRel.split("/"));
    if (!isPathStrictlyInside(sourceRealRoot, lexicalResolved)) {
      throw new SkillValidationError(
        `Rejected escaping symlink "${relPath}" -> "${rawTarget}"`,
        entryPath,
      );
    }

    let parentReal: string;
    try {
      parentReal = await realpath(dirname(lexicalResolved));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new SkillValidationError(
        `Rejected dangling or cyclic symlink "${relPath}" -> "${rawTarget}": ${detail}`,
        entryPath,
      );
    }
    if (!pathsEqual(parentReal, sourceRealRoot) && !isPathStrictlyInside(sourceRealRoot, parentReal)) {
      throw new SkillValidationError(
        `Rejected escaping symlink "${relPath}" -> "${rawTarget}"`,
        entryPath,
      );
    }

    let nextStat: Stats;
    try {
      nextStat = await lstat(lexicalResolved);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new SkillValidationError(
        `Rejected dangling or cyclic symlink "${relPath}" -> "${rawTarget}": ${detail}`,
        entryPath,
      );
    }

    hops += 1;
    const nextIsLink =
      nextStat.isSymbolicLink() ||
      (nextStat.isFile() && Boolean(gitSymlinkRelPaths?.has(nextRel)));

    if (nextIsLink) {
      if (visited.has(nextRel) || hops >= MAX_SYMLINK_HOPS) {
        throw new SkillValidationError(
          `Rejected dangling or cyclic symlink "${relPath}" -> "${initialRawTarget}": cycle or too many symlink hops`,
          entryPath,
        );
      }
      visited.add(nextRel);
    }

    currentRel = nextRel;
    currentAbs = lexicalResolved;
    currentStat = nextStat;
  }

  let targetReal: string;
  try {
    targetReal = await realpath(currentAbs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SkillValidationError(
      `Rejected dangling or cyclic symlink "${relPath}" -> "${initialRawTarget ?? ""}": ${detail}`,
      entryPath,
    );
  }

  if (!isPathStrictlyInside(sourceRealRoot, targetReal)) {
    throw new SkillValidationError(
      `Rejected escaping symlink "${relPath}" -> "${initialRawTarget ?? ""}"`,
      entryPath,
    );
  }

  const targetStat = await stat(targetReal);
  if (!targetStat.isFile()) {
    throw new SkillValidationError(
      `Rejected non-file symlink "${relPath}" -> "${initialRawTarget ?? ""}" (directory or special target)`,
      entryPath,
    );
  }

  return {
    kind: "file",
    relPath,
    absPath: targetReal,
    mode: targetStat.mode & 0o777,
    executable: (targetStat.mode & 0o111) !== 0,
    size: targetStat.size,
  };
}

export async function scanSkillEntries(
  sourceDir: string,
  options: ScanSkillEntriesOptions = {},
): Promise<{ readonly sourceRealRoot: string; readonly entries: readonly ScannedSkillEntry[] }> {
  if (sourceDir.trim().length === 0 || sourceDir.includes("\0")) {
    throw new SkillValidationError(`Invalid skill source path "${sourceDir}"`);
  }

  let rootStat;
  try {
    rootStat = await stat(sourceDir);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SkillValidationError(`Skill source directory not accessible (${sourceDir}): ${detail}`, sourceDir);
  }

  if (!rootStat.isDirectory()) {
    throw new SkillValidationError(`Skill source path is not a directory: ${sourceDir}`, sourceDir);
  }

  const sourceRealRoot = await realpath(sourceDir);
  const entries: ScannedSkillEntry[] = [];
  const seenLowerPaths = new Map<string, string>();

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const names = await readdir(currentDir);
    names.sort(compareCodePoints);

    for (const name of names) {
      const entryPath = join(currentDir, name);
      validateEntrySegment(name, entryPath);

      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const lower = relPath.toLowerCase();
      const existing = seenLowerPaths.get(lower);
      if (existing !== undefined) {
        throw new SkillValidationError(
          `Case-insensitive path collision in skill directory: "${existing}" and "${relPath}"`,
          entryPath,
        );
      }
      seenLowerPaths.set(lower, relPath);

      const st = await lstat(entryPath);

      if (name === ".git" && st.isDirectory()) {
        continue;
      }

      if (st.isDirectory()) {
        entries.push({ kind: "dir", relPath, absPath: entryPath });
        await walk(entryPath, relPath);
      } else if (
        st.isSymbolicLink() ||
        (st.isFile() && Boolean(options.gitSymlinkRelPaths?.has(relPath)))
      ) {
        entries.push(
          await resolveAndDereferenceSymlinkEntry(
            sourceRealRoot,
            relPath,
            entryPath,
            st,
            options.gitSymlinkRelPaths,
          ),
        );
      } else if (st.isFile()) {
        entries.push({
          kind: "file",
          relPath,
          absPath: entryPath,
          mode: st.mode & 0o777,
          executable: (st.mode & 0o111) !== 0,
          size: st.size,
        });
      } else {
        throw new SkillValidationError(
          `Rejected unsupported special file "${relPath}" in skill directory`,
          entryPath,
        );
      }
    }
  }

  await walk(sourceRealRoot, "");
  entries.sort((a, b) => compareCodePoints(a.relPath, b.relPath));

  return { sourceRealRoot, entries };
}

async function isExecutableScriptEntry(
  entry: Extract<ScannedSkillEntry, { kind: "file" }>,
): Promise<boolean> {
  if (entry.executable) {
    return true;
  }
  if (entry.relPath.startsWith("scripts/") || entry.relPath.includes("/scripts/")) {
    return true;
  }
  const ext = extname(entry.relPath).toLowerCase();
  if (SCRIPT_EXTENSIONS.has(ext)) {
    return true;
  }
  if (entry.size >= 2) {
    const bytes = await readFile(entry.absPath);
    if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
      return true;
    }
  }
  return false;
}

export interface SkillDirectoryInspection {
  readonly sourceRealRoot: string;
  readonly frontmatter: SkillFrontmatter;
  readonly entries: readonly ScannedSkillEntry[];
  readonly executableScripts: readonly string[];
  readonly integrity: string;
  readonly revision: string;
}

export async function inspectSkillDirectory(
  sourceDir: string,
  options: ScanSkillEntriesOptions = {},
): Promise<SkillDirectoryInspection> {
  const { sourceRealRoot, entries } = await scanSkillEntries(sourceDir, options);

  const skillMdEntry = entries.find((e) => e.relPath === "SKILL.md");
  if (!skillMdEntry || skillMdEntry.kind !== "file") {
    throw new SkillValidationError(
      `Missing required SKILL.md regular file at root of ${sourceRealRoot}`,
      join(sourceRealRoot, "SKILL.md"),
    );
  }

  const skillMdContent = await readFile(skillMdEntry.absPath, "utf8");
  const frontmatter = validateSkillFrontmatter(skillMdContent, skillMdEntry.absPath);

  const executableScripts: string[] = [];
  for (const entry of entries) {
    if (entry.kind === "file" && (await isExecutableScriptEntry(entry))) {
      executableScripts.push(entry.relPath);
    }
  }

  const integrity = await computeDigestForScannedEntries(entries);
  const revision = integrity.slice("sha256:".length);

  return {
    sourceRealRoot,
    frontmatter,
    entries,
    executableScripts,
    integrity,
    revision,
  };
}
