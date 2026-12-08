import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CosplayPaths } from "../config/paths.ts";
import { isWindowsPlatform } from "../config/platform.ts";
import { runCapturedProcess } from "../runtime/process.ts";
import {
  getSkillPackageId,
  isValidSkillSegment,
  loadSkillsLock,
  QualifiedSkillIdSchema,
  saveSkillsLockAtomic,
  type SkillLockEntry,
  SkillNamespaceSchema,
  type SkillsLock,
} from "./lockfile.ts";
import {
  checkDuplicateVisibleName,
  publishImmutableRevision,
  resolveRegistryRevisionPath,
} from "./publish.ts";
import {
  inspectSkillDirectory,
  isPathStrictlyInside,
  type SkillDirectoryInspection,
  SkillValidationError,
} from "./validate.ts";

export interface ParsedGitSkillSource {
  readonly sourceUrl: string;
  readonly packageId: string;
}

export interface GitSkillPreInstallItem {
  readonly id: string;
  readonly package: string;
  readonly name: string;
  readonly description: string;
  readonly subpath?: string;
  readonly integrity: string;
  readonly executableScripts: readonly string[];
}

export interface GitSkillPreInstallInfo {
  readonly source: string;
  readonly package: string;
  readonly requestedRef?: string;
  readonly revision: string;
  readonly subpath?: string;
  readonly skills: readonly GitSkillPreInstallItem[];
  readonly hasExecutableScripts: boolean;
}

export interface InstallGitSkillOptions {
  readonly subpath?: string;
  readonly rev?: string;
  readonly onBeforeInstall?: (info: GitSkillPreInstallInfo) => void | Promise<void>;
  readonly onBeforeLockfileWrite?: () => void | Promise<void>;
}

export interface InstalledGitSkillItem {
  readonly status: "installed" | "updated" | "unchanged";
  readonly id: string;
  readonly package: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly subpath?: string;
  readonly revision: string;
  readonly integrity: string;
  readonly registryPath: string;
  readonly executableScripts: readonly string[];
}

export interface InstallGitSkillResult {
  readonly source: string;
  readonly package: string;
  readonly requestedRef?: string;
  readonly revision: string;
  readonly subpath?: string;
  readonly hasExecutableScripts: boolean;
  readonly skills: readonly InstalledGitSkillItem[];
}

const SCP_LIKE_GIT_PATTERN = /^([a-zA-Z0-9._-]+)@([a-zA-Z0-9._-]+):([^\s]+)$/;
const ALLOWED_URL_SCHEMES = new Set(["https:", "http:", "ssh:", "git:", "file:"]);
const FULL_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const EXPECTED_URL_HINT =
  "Expected an explicit Git URL such as https://host/owner/repo.git, ssh://git@host/owner/repo.git, git@host:owner/repo.git, or file:///path/to/repo";

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sanitizeFileSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .replace(/\.{2,}/g, ".")
    .replace(/-+$/, "");
  if (cleaned.length > 0 && isValidSkillSegment(cleaned)) {
    return cleaned;
  }
  const digest = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 8);
  return `repo-${digest}`;
}

function stripDotGit(segment: string): string {
  if (segment.endsWith(".git") && segment.length > 4) {
    return segment.slice(0, -4);
  }
  return segment;
}

function assertNoRawPathTraversal(rawPath: string, rawUrl: string): void {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    throw new SkillValidationError(`Invalid percent-encoding in Git URL "${rawUrl}"`);
  }
  if (decoded.includes("\\") || decoded.includes("\0")) {
    throw new SkillValidationError(`Invalid path characters in Git URL "${rawUrl}"`);
  }
  for (const seg of decoded.split("/")) {
    if (seg === "." || seg === "..") {
      throw new SkillValidationError(`Unsafe path traversal in Git URL "${rawUrl}"`);
    }
  }
}

function buildRemotePackageId(rawPath: string, rawUrl: string): string {
  assertNoRawPathTraversal(rawPath, rawUrl);
  const trimmed = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (trimmed.length === 0) {
    throw new SkillValidationError(
      `Git URL "${rawUrl}" is missing a repository path. ${EXPECTED_URL_HINT}.`,
    );
  }
  const segments = trimmed.split("/").map((seg) => decodeURIComponent(seg));
  const lastIdx = segments.length - 1;
  segments[lastIdx] = stripDotGit(segments[lastIdx] ?? "");

  if (segments.some((seg) => seg.length === 0 || !isValidSkillSegment(seg))) {
    throw new SkillValidationError(
      `Invalid repository path segments in Git URL "${rawUrl}"; cannot derive a safe package ID`,
    );
  }

  const packageId = segments.join("/");
  const check = SkillNamespaceSchema.safeParse(packageId);
  if (!check.success) {
    throw new SkillValidationError(
      `Invalid package ID "${packageId}" derived from Git URL "${rawUrl}"`,
    );
  }
  return packageId;
}

const WINDOWS_DRIVE_SEGMENT_PATTERN = /^[a-zA-Z]:$/;

function buildFilePackageId(url: URL, rawUrl: string): string {
  const afterScheme = rawUrl.slice(rawUrl.indexOf("://") + 3);
  const rawPath = afterScheme.split(/[?#]/)[0] ?? "";
  assertNoRawPathTraversal(rawPath, rawUrl);

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(url.pathname);
  } catch {
    throw new SkillValidationError(`Invalid file:// Git URL "${rawUrl}". ${EXPECTED_URL_HINT}.`);
  }

  if (decodedPathname.includes("\\") || decodedPathname.includes("\0")) {
    throw new SkillValidationError(`Invalid path characters in Git URL "${rawUrl}"`);
  }

  const rawParts = decodedPathname.split("/").filter((seg) => seg.length > 0);
  const isLocalHost = url.hostname.length === 0 || url.hostname.toLowerCase() === "localhost";
  const parts =
    isLocalHost && rawParts.length > 0 && WINDOWS_DRIVE_SEGMENT_PATTERN.test(rawParts[0]!)
      ? rawParts.slice(1)
      : rawParts;

  if (parts.length === 0) {
    throw new SkillValidationError(
      `Git URL "${rawUrl}" is missing a repository path. ${EXPECTED_URL_HINT}.`,
    );
  }

  const repoName = stripDotGit(parts[parts.length - 1] ?? "");
  const parentName = parts.length >= 2 ? parts[parts.length - 2] : undefined;

  const segments: string[] = [];
  if (parentName !== undefined) {
    segments.push(sanitizeFileSegment(parentName));
  }
  segments.push(sanitizeFileSegment(repoName));

  const packageId = segments.join("/");
  const check = SkillNamespaceSchema.safeParse(packageId);
  if (!check.success) {
    throw new SkillValidationError(
      `Invalid package ID "${packageId}" derived from Git URL "${rawUrl}"`,
    );
  }
  return packageId;
}

export function parseGitSkillSource(rawUrl: string): ParsedGitSkillSource {
  const sourceUrl = rawUrl.trim();
  if (
    sourceUrl.length === 0 ||
    sourceUrl.includes("\0") ||
    /[\r\n\t]/.test(sourceUrl) ||
    sourceUrl.startsWith("-")
  ) {
    throw new SkillValidationError(`Invalid Git URL "${rawUrl}". ${EXPECTED_URL_HINT}.`);
  }

  if (sourceUrl.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(sourceUrl);
    } catch {
      throw new SkillValidationError(`Invalid Git URL "${rawUrl}". ${EXPECTED_URL_HINT}.`);
    }

    if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
      throw new SkillValidationError(
        `Unsupported Git URL scheme "${parsed.protocol}" in "${rawUrl}". ${EXPECTED_URL_HINT}.`,
      );
    }

    if (parsed.password.length > 0) {
      throw new SkillValidationError(
        "Refusing Git URL with embedded credentials: configure Git authentication externally instead of embedding credentials in the URL",
      );
    }

    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.username.length > 0) {
      throw new SkillValidationError(
        "Refusing HTTP(S) Git URL with embedded credentials: configure Git authentication externally instead of embedding credentials in the URL",
      );
    }

    if (parsed.protocol === "file:") {
      return {
        sourceUrl,
        packageId: buildFilePackageId(parsed, sourceUrl),
      };
    }

    if (parsed.hostname.length === 0) {
      throw new SkillValidationError(`Git URL "${rawUrl}" is missing a host. ${EXPECTED_URL_HINT}.`);
    }

    const afterScheme = sourceUrl.slice(sourceUrl.indexOf("://") + 3);
    const pathStart = afterScheme.indexOf("/");
    const rawPathPart = pathStart === -1 ? "" : (afterScheme.slice(pathStart).split(/[?#]/)[0] ?? "");
    const packageId = buildRemotePackageId(rawPathPart, rawUrl);

    return { sourceUrl, packageId };
  }

  const scpMatch = SCP_LIKE_GIT_PATTERN.exec(sourceUrl);
  if (scpMatch) {
    const rawRepoPath = scpMatch[3] ?? "";
    if (rawRepoPath.startsWith("/")) {
      throw new SkillValidationError(
        `Invalid SCP-style Git URL "${rawUrl}": use ssh:// for absolute paths. ${EXPECTED_URL_HINT}.`,
      );
    }
    const packageId = buildRemotePackageId(rawRepoPath, rawUrl);
    return { sourceUrl, packageId };
  }

  throw new SkillValidationError(
    `Shorthand or non-URL skill specifiers like "${sourceUrl}" are not supported yet. ${EXPECTED_URL_HINT}.`,
  );
}

function validateGitRef(rawRef: string): string {
  const ref = rawRef.trim();
  if (
    ref.length === 0 ||
    ref.startsWith("-") ||
    /[\s\0\x00-\x1f\x7f]/.test(ref) ||
    ref.includes("..") ||
    ref.includes("@{")
  ) {
    throw new SkillValidationError(`Invalid Git revision "${rawRef}"`);
  }
  return ref;
}

function normalizeSubpathOption(rawSubpath: string): string | undefined {
  if (
    rawSubpath.trim().length === 0 ||
    rawSubpath.includes("\0") ||
    rawSubpath.includes("\\")
  ) {
    throw new SkillValidationError(`Invalid skill subpath "${rawSubpath}"`);
  }

  let normalized = rawSubpath.trim();
  if (normalized.startsWith("/")) {
    throw new SkillValidationError(
      `Invalid skill subpath "${rawSubpath}": must be a relative path inside the repository`,
    );
  }

  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.endsWith("/") && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }

  if (normalized === ".") {
    return undefined;
  }

  const segments = normalized.split("/");
  if (
    normalized.length === 0 ||
    segments.some((s) => s.length === 0 || s === "." || s === "..")
  ) {
    throw new SkillValidationError(
      `Invalid skill subpath "${rawSubpath}": must be a safe relative subpath without path traversal`,
    );
  }

  return normalized;
}

const STRIPPED_GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
]);

async function execGit(
  args: readonly string[],
  cwd: string,
  hooksDir: string,
  options: { readonly trim?: boolean } = {},
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  const cleanEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (STRIPPED_GIT_ENV_KEYS.has(key.toUpperCase())) {
      delete cleanEnv[key];
    }
  }
  cleanEnv.GIT_TERMINAL_PROMPT = "0";

  const { stdout, stderr, exitCode } = await runCapturedProcess(
    "git",
    [
      "-c",
      `core.hooksPath=${hooksDir}`,
      "-c",
      "core.autocrlf=false",
      "-c",
      "advice.detachedHead=false",
      ...args,
    ],
    {
      cwd,
      env: cleanEnv,
    },
  );
  const shouldTrim = options.trim ?? true;
  return {
    stdout: shouldTrim ? stdout.trim() : stdout,
    stderr: stderr.trim(),
    exitCode,
  };
}

async function listGitSymlinkPaths(
  repoDir: string,
  resolvedSha: string,
  hooksDir: string,
  sourceUrl: string,
): Promise<ReadonlySet<string>> {
  const res = await execGit(["ls-tree", "-r", "-z", resolvedSha], repoDir, hooksDir, {
    trim: false,
  });
  if (res.exitCode !== 0) {
    throw new SkillValidationError(
      `Failed to inspect Git tree for commit ${resolvedSha} in "${sourceUrl}"${res.stderr ? `: ${res.stderr}` : ""}`,
    );
  }

  const symlinks = new Set<string>();
  for (const record of res.stdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) {
      continue;
    }
    const meta = record.slice(0, tabIdx);
    const repoRelPath = record.slice(tabIdx + 1);
    const mode = meta.split(" ", 1)[0];
    if (mode === "120000" && repoRelPath.length > 0) {
      symlinks.add(repoRelPath);
    }
  }
  return symlinks;
}

function getSkillGitSymlinkPaths(
  repoSymlinkPaths: ReadonlySet<string>,
  subpath: string | undefined,
): ReadonlySet<string> {
  if (repoSymlinkPaths.size === 0) {
    return repoSymlinkPaths;
  }
  if (subpath === undefined) {
    return repoSymlinkPaths;
  }
  const prefix = `${subpath}/`;
  const result = new Set<string>();
  for (const repoPath of repoSymlinkPaths) {
    if (repoPath.startsWith(prefix)) {
      result.add(repoPath.slice(prefix.length));
    }
  }
  return result;
}

async function makeTreeWritableForRemoval(rootDir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await chmod(fullPath, 0o777).catch(() => {});
      await makeTreeWritableForRemoval(fullPath);
    } else if (!entry.isSymbolicLink()) {
      await chmod(fullPath, 0o666).catch(() => {});
    }
  }
  await chmod(rootDir, 0o777).catch(() => {});
}

async function removeWorkDirBestEffort(workDir: string): Promise<void> {
  try {
    await rm(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isWindowsPlatform() && (code === "EPERM" || code === "EACCES")) {
      await makeTreeWritableForRemoval(workDir);
      await rm(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }).catch(
        () => {},
      );
    }
  }
}

async function resolveGitRevision(
  repoDir: string,
  hooksDir: string,
  sourceUrl: string,
  requestedRef?: string,
): Promise<string> {
  if (requestedRef === undefined) {
    const headRes = await execGit(["rev-parse", "--verify", "HEAD^{commit}"], repoDir, hooksDir);
    if (headRes.exitCode !== 0 || !FULL_COMMIT_SHA_PATTERN.test(headRes.stdout)) {
      throw new SkillValidationError(
        `Failed to resolve default HEAD commit in ${sourceUrl}${headRes.stderr ? `: ${headRes.stderr}` : ""}`,
      );
    }
    return headRes.stdout;
  }

  // Try direct ref/tag/commit in cloned objects
  const direct = await execGit(
    ["rev-parse", "--verify", "--end-of-options", `${requestedRef}^{commit}`],
    repoDir,
    hooksDir,
  );
  if (direct.exitCode === 0 && FULL_COMMIT_SHA_PATTERN.test(direct.stdout)) {
    return direct.stdout;
  }

  // Try remote tracking branch on origin
  const remoteBranch = await execGit(
    ["rev-parse", "--verify", "--end-of-options", `refs/remotes/origin/${requestedRef}^{commit}`],
    repoDir,
    hooksDir,
  );
  if (remoteBranch.exitCode === 0 && FULL_COMMIT_SHA_PATTERN.test(remoteBranch.stdout)) {
    return remoteBranch.stdout;
  }

  // Try explicit fetch for custom refs or unadvertised SHAs
  const fetched = await execGit(
    ["fetch", "--quiet", "origin", "--", requestedRef],
    repoDir,
    hooksDir,
  );
  if (fetched.exitCode === 0) {
    const fetchedSha = await execGit(
      ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
      repoDir,
      hooksDir,
    );
    if (fetchedSha.exitCode === 0 && FULL_COMMIT_SHA_PATTERN.test(fetchedSha.stdout)) {
      return fetchedSha.stdout;
    }
  }

  throw new SkillValidationError(
    `Failed to resolve Git revision "${requestedRef}" in ${sourceUrl}`,
  );
}

interface DiscoveredSkillCandidate {
  readonly dir: string;
  readonly subpath?: string;
}

async function resolveExplicitSubpathCandidate(
  repoRealRoot: string,
  normalizedSubpath: string | undefined,
  sourceUrl: string,
  revision: string,
  repoSymlinkPaths: ReadonlySet<string>,
): Promise<DiscoveredSkillCandidate> {
  if (normalizedSubpath === undefined) {
    return { dir: repoRealRoot };
  }

  const candidateDir = resolve(repoRealRoot, ...normalizedSubpath.split("/"));
  if (!isPathStrictlyInside(repoRealRoot, candidateDir)) {
    throw new SkillValidationError(
      `Subpath "${normalizedSubpath}" resolves outside repository root`,
    );
  }

  // Ensure no path segment along subpath is a symlink (OS or Git 120000) escaping repo root
  let current = repoRealRoot;
  let relSoFar = "";
  for (const seg of normalizedSubpath.split("/")) {
    relSoFar = relSoFar.length > 0 ? `${relSoFar}/${seg}` : seg;
    if (repoSymlinkPaths.has(relSoFar)) {
      throw new SkillValidationError(
        `Rejected symlink in subpath "${normalizedSubpath}" of ${sourceUrl}`,
      );
    }
    current = join(current, seg);
    let st;
    try {
      st = await lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SkillValidationError(
          `Subpath "${normalizedSubpath}" was not found in ${sourceUrl} at revision ${revision}`,
        );
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new SkillValidationError(
        `Rejected symlink in subpath "${normalizedSubpath}" of ${sourceUrl}`,
      );
    }
    if (!st.isDirectory()) {
      throw new SkillValidationError(
        `Subpath "${normalizedSubpath}" in ${sourceUrl} is not a directory`,
      );
    }
  }

  const targetReal = await realpath(candidateDir);
  if (!isPathStrictlyInside(repoRealRoot, targetReal)) {
    throw new SkillValidationError(
      `Subpath "${normalizedSubpath}" resolved outside repository root`,
    );
  }

  return { dir: targetReal, subpath: normalizedSubpath };
}

async function discoverSkillsInRepo(
  repoRealRoot: string,
  sourceUrl: string,
  revision: string,
  repoSymlinkPaths: ReadonlySet<string>,
): Promise<readonly DiscoveredSkillCandidate[]> {
  const candidates: DiscoveredSkillCandidate[] = [];

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const names = await readdir(currentDir);
    names.sort(compareCodePoints);

    if (names.includes("SKILL.md")) {
      candidates.push({
        dir: currentDir,
        ...(relPrefix.length > 0 ? { subpath: relPrefix } : {}),
      });
      // Do not descend into a skill directory (e.g. references/ or template examples).
      return;
    }

    for (const name of names) {
      if (name === ".git") {
        continue;
      }
      const nextRel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
      if (repoSymlinkPaths.has(nextRel)) {
        continue;
      }
      const entryPath = join(currentDir, name);
      const st = await lstat(entryPath);
      if (st.isDirectory()) {
        await walk(entryPath, nextRel);
      }
    }
  }

  await walk(repoRealRoot, "");

  if (candidates.length === 0) {
    throw new SkillValidationError(
      `No skills (SKILL.md) found in ${sourceUrl} at revision ${revision}`,
    );
  }

  return candidates;
}

interface PreparedGitSkill {
  readonly qualifiedId: string;
  readonly packageId: string;
  readonly visibleName: string;
  readonly subpath?: string;
  readonly revisionDir: string;
  readonly inspection: SkillDirectoryInspection;
}

export async function installGitSkill(
  rawUrl: string,
  paths: CosplayPaths,
  options: InstallGitSkillOptions = {},
): Promise<InstallGitSkillResult> {
  const { sourceUrl, packageId } = parseGitSkillSource(rawUrl);
  const requestedRef = options.rev !== undefined ? validateGitRef(options.rev) : undefined;
  const hasExplicitSubpath = options.subpath !== undefined;
  const normalizedSubpath =
    options.subpath !== undefined ? normalizeSubpathOption(options.subpath) : undefined;

  await mkdir(paths.tmpDir, { recursive: true });
  const workDir = await mkdtemp(join(paths.tmpDir, "git-install-"));

  try {
    const hooksDir = join(workDir, "empty-hooks");
    await mkdir(hooksDir, { recursive: true });

    const repoDir = join(workDir, "repo");
    const cloneRes = await execGit(
      ["clone", "--quiet", "--no-checkout", "--no-recurse-submodules", "--", sourceUrl, repoDir],
      workDir,
      hooksDir,
    );
    if (cloneRes.exitCode !== 0) {
      throw new SkillValidationError(
        `Failed to clone Git repository "${sourceUrl}"${cloneRes.stderr ? `: ${cloneRes.stderr}` : ""}`,
      );
    }

    const resolvedSha = await resolveGitRevision(repoDir, hooksDir, sourceUrl, requestedRef);

    const checkoutRes = await execGit(
      ["checkout", "--quiet", "--detach", resolvedSha],
      repoDir,
      hooksDir,
    );
    if (checkoutRes.exitCode !== 0) {
      throw new SkillValidationError(
        `Failed to checkout commit ${resolvedSha} in "${sourceUrl}"${checkoutRes.stderr ? `: ${checkoutRes.stderr}` : ""}`,
      );
    }

    const repoSymlinkPaths = await listGitSymlinkPaths(repoDir, resolvedSha, hooksDir, sourceUrl);

    const repoRealRoot = await realpath(repoDir);
    const repoStat = await stat(repoRealRoot);
    if (!repoStat.isDirectory()) {
      throw new SkillValidationError(`Cloned repository path is not a directory: ${sourceUrl}`);
    }

    const candidates: readonly DiscoveredSkillCandidate[] = hasExplicitSubpath
      ? [
          await resolveExplicitSubpathCandidate(
            repoRealRoot,
            normalizedSubpath,
            sourceUrl,
            resolvedSha,
            repoSymlinkPaths,
          ),
        ]
      : await discoverSkillsInRepo(repoRealRoot, sourceUrl, resolvedSha, repoSymlinkPaths);

    // Phase 1: purely read-only inspection and validation of every candidate before any write.
    const existingLock = await loadSkillsLock(paths.skillsLockFile);
    const seenVisibleInBatch = new Map<string, string>();
    const prepared: PreparedGitSkill[] = [];

    for (const candidate of candidates) {
      const skillGitSymlinks = getSkillGitSymlinkPaths(repoSymlinkPaths, candidate.subpath);
      const inspection = await inspectSkillDirectory(candidate.dir, {
        gitSymlinkRelPaths: skillGitSymlinks,
      });
      const visibleName = inspection.frontmatter.name;
      const qualifiedId = `${packageId}/${visibleName}`;

      const idCheck = QualifiedSkillIdSchema.safeParse(qualifiedId);
      if (!idCheck.success) {
        throw new SkillValidationError(
          `Invalid qualified skill ID "${qualifiedId}": ${idCheck.error.issues[0]?.message ?? "invalid ID"}`,
        );
      }

      const lowerVisible = visibleName.toLowerCase();
      const dupSubpath = seenVisibleInBatch.get(lowerVisible);
      if (dupSubpath !== undefined) {
        throw new SkillValidationError(
          `Duplicate visible skill name "${visibleName}" within repository ${sourceUrl} (found in "${dupSubpath}" and "${candidate.subpath ?? "."}")`,
        );
      }
      seenVisibleInBatch.set(lowerVisible, candidate.subpath ?? ".");

      checkDuplicateVisibleName(qualifiedId, visibleName, sourceUrl, existingLock);

      const revisionDir = resolveRegistryRevisionPath(
        paths.registryDir,
        qualifiedId,
        resolvedSha,
      );

      prepared.push({
        qualifiedId,
        packageId: getSkillPackageId(qualifiedId),
        visibleName,
        ...(candidate.subpath !== undefined ? { subpath: candidate.subpath } : {}),
        revisionDir,
        inspection,
      });
    }

    prepared.sort((a, b) => compareCodePoints(a.qualifiedId, b.qualifiedId));

    const preInstallItems: GitSkillPreInstallItem[] = prepared.map((item) => ({
      id: item.qualifiedId,
      package: item.packageId,
      name: item.visibleName,
      description: item.inspection.frontmatter.description,
      ...(item.subpath !== undefined ? { subpath: item.subpath } : {}),
      integrity: item.inspection.integrity,
      executableScripts: item.inspection.executableScripts,
    }));

    const hasExecutableScripts = preInstallItems.some((item) => item.executableScripts.length > 0);

    const preInstallInfo: GitSkillPreInstallInfo = {
      source: sourceUrl,
      package: packageId,
      ...(requestedRef !== undefined ? { requestedRef } : {}),
      revision: resolvedSha,
      ...(normalizedSubpath !== undefined ? { subpath: normalizedSubpath } : {}),
      skills: preInstallItems,
      hasExecutableScripts,
    };

    // Report source, revision, and executable scripts strictly BEFORE any registry/lockfile write.
    if (options.onBeforeInstall) {
      await options.onBeforeInstall(preInstallInfo);
    }

    // Phase 2: publish immutable revisions atomically for every validated skill.
    for (const item of prepared) {
      await publishImmutableRevision(
        item.inspection.entries,
        item.inspection.integrity,
        item.revisionDir,
        paths.tmpDir,
        "git-skill-stage-",
      );
    }

    // Phase 3: compute status and commit lockfile atomically if anything changed.
    const nextSkills: Record<string, SkillLockEntry> = { ...existingLock.skills };
    const installedItems: InstalledGitSkillItem[] = [];
    let needsLockfileWrite = false;

    for (const item of prepared) {
      const existingEntry = existingLock.skills[item.qualifiedId];
      const isUnchanged =
        existingEntry !== undefined &&
        existingEntry.source === sourceUrl &&
        existingEntry.subpath === item.subpath &&
        existingEntry.revision === resolvedSha &&
        existingEntry.integrity === item.inspection.integrity;

      const status: InstalledGitSkillItem["status"] = isUnchanged
        ? "unchanged"
        : existingEntry !== undefined
          ? "updated"
          : "installed";

      if (!isUnchanged) {
        needsLockfileWrite = true;
        nextSkills[item.qualifiedId] = {
          source: sourceUrl,
          ...(item.subpath !== undefined ? { subpath: item.subpath } : {}),
          revision: resolvedSha,
          integrity: item.inspection.integrity,
        };
      }

      installedItems.push({
        status,
        id: item.qualifiedId,
        package: item.packageId,
        name: item.visibleName,
        description: item.inspection.frontmatter.description,
        source: sourceUrl,
        ...(item.subpath !== undefined ? { subpath: item.subpath } : {}),
        revision: resolvedSha,
        integrity: item.inspection.integrity,
        registryPath: item.revisionDir,
        executableScripts: item.inspection.executableScripts,
      });
    }

    if (needsLockfileWrite) {
      if (options.onBeforeLockfileWrite) {
        await options.onBeforeLockfileWrite();
      }
      const nextLock: SkillsLock = {
        schema_version: 1,
        skills: nextSkills,
      };
      await saveSkillsLockAtomic(paths.skillsLockFile, nextLock);
    }

    return {
      source: sourceUrl,
      package: packageId,
      ...(requestedRef !== undefined ? { requestedRef } : {}),
      revision: resolvedSha,
      ...(normalizedSubpath !== undefined ? { subpath: normalizedSubpath } : {}),
      hasExecutableScripts,
      skills: installedItems,
    };
  } finally {
    await removeWorkDirBestEffort(workDir);
  }
}
