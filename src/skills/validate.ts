import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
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
    }
  | {
      readonly kind: "symlink";
      readonly relPath: string;
      readonly absPath: string;
      readonly linkTarget: string;
    };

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

export async function scanSkillEntries(
  sourceDir: string,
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
      } else if (st.isFile()) {
        entries.push({
          kind: "file",
          relPath,
          absPath: entryPath,
          mode: st.mode & 0o777,
          executable: (st.mode & 0o111) !== 0,
          size: st.size,
        });
      } else if (st.isSymbolicLink()) {
        const linkTarget = await readlink(entryPath);
        if (
          linkTarget.length === 0 ||
          linkTarget.includes("\0") ||
          isAbsolute(linkTarget) ||
          linkTarget.startsWith("/") ||
          linkTarget.startsWith("\\")
        ) {
          throw new SkillValidationError(
            `Rejected unsafe or absolute symlink "${relPath}" -> "${linkTarget}"`,
            entryPath,
          );
        }

        if (
          linkTarget.includes("\\") ||
          !staysWithinRootLexically(relPath, linkTarget)
        ) {
          throw new SkillValidationError(
            `Rejected escaping symlink "${relPath}" -> "${linkTarget}"`,
            entryPath,
          );
        }

        const lexicalResolved = resolve(dirname(entryPath), linkTarget);
        if (!isPathStrictlyInside(sourceRealRoot, lexicalResolved)) {
          throw new SkillValidationError(
            `Rejected escaping symlink "${relPath}" -> "${linkTarget}"`,
            entryPath,
          );
        }

        let targetReal: string;
        try {
          targetReal = await realpath(entryPath);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new SkillValidationError(
            `Rejected dangling or cyclic symlink "${relPath}" -> "${linkTarget}": ${detail}`,
            entryPath,
          );
        }

        if (!isPathStrictlyInside(sourceRealRoot, targetReal)) {
          throw new SkillValidationError(
            `Rejected escaping symlink "${relPath}" -> "${linkTarget}"`,
            entryPath,
          );
        }

        const targetStat = await stat(targetReal);
        if (!targetStat.isFile()) {
          throw new SkillValidationError(
            `Rejected non-file symlink "${relPath}" -> "${linkTarget}" (directory or special target)`,
            entryPath,
          );
        }

        entries.push({
          kind: "symlink",
          relPath,
          absPath: entryPath,
          linkTarget,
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

export async function inspectSkillDirectory(sourceDir: string): Promise<SkillDirectoryInspection> {
  const { sourceRealRoot, entries } = await scanSkillEntries(sourceDir);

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
