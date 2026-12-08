import { spawn, type SpawnOptions } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { extname, isAbsolute, join, resolve } from "node:path";
import { getEnvValue, isWindowsDrivePath, isWindowsPlatform } from "../config/platform.ts";
import { signalToExitCode, type EnvMap, type SessionStatus } from "../types.ts";

export const DEFAULT_WINDOWS_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"] as const;
const ALWAYS_RUNNABLE_WINDOWS_EXTS = new Set([".com", ".exe", ".bat", ".cmd"]);

export function filterDefinedEnv(env: EnvMap): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

export interface ResolveExecutableOptions {
  readonly env?: EnvMap;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
}

function parseWindowsPathext(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) {
    return [...DEFAULT_WINDOWS_PATHEXT];
  }

  const seen = new Set<string>();
  const exts: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(".") || trimmed.length < 2) {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      exts.push(trimmed);
    }
  }

  return exts.length > 0 ? exts : [...DEFAULT_WINDOWS_PATHEXT];
}

function isExplicitCommandPath(command: string, platform: NodeJS.Platform): boolean {
  if (command.includes("/")) {
    return true;
  }
  if (isWindowsPlatform(platform)) {
    return command.includes("\\") || isWindowsDrivePath(command);
  }
  return false;
}

async function isRunnableFile(candidatePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(candidatePath);
    if (!info.isFile()) {
      return false;
    }
    if (!isWindowsPlatform(platform)) {
      await access(candidatePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function findWindowsCandidate(
  baseCandidate: string,
  pathextList: readonly string[],
  platform: NodeJS.Platform,
): Promise<string | null> {
  const ext = extname(baseCandidate).toLowerCase();
  const pathextLower = new Set(pathextList.map((entry) => entry.toLowerCase()));

  if (ext.length > 0 && (pathextLower.has(ext) || ALWAYS_RUNNABLE_WINDOWS_EXTS.has(ext))) {
    if (await isRunnableFile(baseCandidate, platform)) {
      return baseCandidate;
    }
  }

  for (const suffix of pathextList) {
    const candidate = `${baseCandidate}${suffix}`;
    if (await isRunnableFile(candidate, platform)) {
      return candidate;
    }
    const lowerSuffix = suffix.toLowerCase();
    if (lowerSuffix !== suffix) {
      const lowerCandidate = `${baseCandidate}${lowerSuffix}`;
      if (await isRunnableFile(lowerCandidate, platform)) {
        return lowerCandidate;
      }
    }
  }

  return null;
}

export async function resolveExecutable(
  command: string,
  options: ResolveExecutableOptions = {},
): Promise<string | null> {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const windows = isWindowsPlatform(platform);
  const pathextList = windows
    ? parseWindowsPathext(getEnvValue(env, "PATHEXT", platform))
    : [];

  if (isExplicitCommandPath(trimmed, platform)) {
    const hostPath =
      windows && process.platform !== "win32" ? trimmed.replaceAll("\\", "/") : trimmed;
    const baseCandidate = isAbsolute(hostPath) ? resolve(hostPath) : resolve(cwd, hostPath);

    if (windows) {
      return findWindowsCandidate(baseCandidate, pathextList, platform);
    }
    return (await isRunnableFile(baseCandidate, platform)) ? baseCandidate : null;
  }

  const pathValue = getEnvValue(env, "PATH", platform) ?? "";
  if (pathValue.length === 0) {
    return null;
  }

  const pathDelimiter = windows ? ";" : ":";
  for (const rawDir of pathValue.split(pathDelimiter)) {
    const dir = windows ? rawDir.trim().replace(/^"+|"+$/g, "") : rawDir;
    if (dir.length === 0) {
      continue;
    }
    const baseCandidate = join(dir, trimmed);
    if (windows) {
      const match = await findWindowsCandidate(baseCandidate, pathextList, platform);
      if (match !== null) {
        return match;
      }
    } else if (await isRunnableFile(baseCandidate, platform)) {
      return baseCandidate;
    }
  }

  return null;
}

const WINDOWS_BATCH_PATTERN = /\.(?:cmd|bat)$/i;
// Characters that cannot be safely round-tripped through cmd.exe /d /s /c + .cmd %* without
// risking command injection (\r, \n, \0, ") or silent environment variable expansion (%).
const UNSAFE_WINDOWS_CMD_CHARS = /[\0\r\n"%]/;

export function isWindowsBatchFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return isWindowsPlatform(platform) && WINDOWS_BATCH_PATTERN.test(filePath);
}

function assertSafeWindowsCmdToken(token: string, label: string): void {
  if (UNSAFE_WINDOWS_CMD_CHARS.test(token)) {
    throw new Error(
      `Refusing to pass unsafe character (NUL, CR/LF, quote, or "%") in ${label} to a Windows .cmd/.bat wrapper. Use a direct .exe binary instead if these characters are required.`,
    );
  }
}

function quoteWindowsCmdToken(token: string): string {
  const escapedTrailingSlashes = token.replace(/(\\*)$/, "$1$1");
  return `"${escapedTrailingSlashes}"`;
}

export function formatWindowsCmdCommandLine(
  executable: string,
  args: readonly string[],
): string {
  assertSafeWindowsCmdToken(executable, "executable path");
  const quotedTokens = [quoteWindowsCmdToken(executable)];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    assertSafeWindowsCmdToken(arg, `argument #${i + 1}`);
    quotedTokens.push(quoteWindowsCmdToken(arg));
  }
  return `"${quotedTokens.join(" ")}"`;
}

interface PreparedSpawn {
  readonly file: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

async function prepareSpawn(
  command: string,
  args: readonly string[],
  options: { readonly env: EnvMap; readonly cwd?: string; readonly platform: NodeJS.Platform },
): Promise<PreparedSpawn> {
  const resolved = await resolveExecutable(command, {
    env: options.env,
    cwd: options.cwd,
    platform: options.platform,
  });

  if (resolved === null) {
    if (isWindowsBatchFile(command, options.platform)) {
      const err = new Error(`spawn ${command} ENOENT`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return {
      file: command,
      args,
      windowsVerbatimArguments: false,
    };
  }

  if (isWindowsBatchFile(resolved, options.platform)) {
    const commandLine = formatWindowsCmdCommandLine(resolved, args);
    const comspec = getEnvValue(options.env, "COMSPEC", options.platform)?.trim() || "cmd.exe";
    return {
      file: comspec,
      args: ["/d", "/s", "/c", commandLine],
      windowsVerbatimArguments: true,
    };
  }

  return {
    file: resolved,
    args,
    windowsVerbatimArguments: false,
  };
}

export interface RunCapturedProcessOptions {
  readonly cwd?: string;
  readonly env?: EnvMap;
  readonly stdin?: string;
  readonly platform?: NodeJS.Platform;
}

export interface CapturedProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
}

export async function runCapturedProcess(
  command: string,
  args: readonly string[],
  options: RunCapturedProcessOptions = {},
): Promise<CapturedProcessResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const prepared = await prepareSpawn(command, args, {
    env,
    cwd: options.cwd,
    platform,
  });

  return new Promise<CapturedProcessResult>((resolvePromise, rejectPromise) => {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: filterDefinedEnv(env),
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      shell: false,
      ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    };

    const child = spawn(prepared.file, [...prepared.args], spawnOptions);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });

    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code ?? 1,
        signal,
      });
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin, "utf8");
    }
  });
}

export interface ProcessOutcomeInput {
  readonly exitCode: number | null;
  readonly childSignal: NodeJS.Signals | null;
  readonly interruptedSignal: NodeJS.Signals | null;
  readonly platform?: NodeJS.Platform;
}

export interface InteractiveProcessOutcome {
  readonly exitCode: number;
  readonly status: SessionStatus;
  readonly signal?: string;
}

export function resolveProcessOutcome(input: ProcessOutcomeInput): InteractiveProcessOutcome {
  const platform = input.platform ?? process.platform;

  if (isWindowsPlatform(platform)) {
    if (input.exitCode !== null) {
      if (input.interruptedSignal !== null && input.exitCode !== 0) {
        return {
          exitCode: input.exitCode,
          status: "interrupted",
          signal: input.interruptedSignal,
        };
      }
      return {
        exitCode: input.exitCode,
        status: input.exitCode === 0 ? "completed" : "failed",
      };
    }

    const effectiveSignal = input.interruptedSignal ?? input.childSignal ?? undefined;
    if (effectiveSignal !== undefined) {
      return {
        exitCode: 1,
        status: "interrupted",
        signal: effectiveSignal,
      };
    }
    return {
      exitCode: 1,
      status: "failed",
    };
  }

  if (input.childSignal !== null) {
    return {
      exitCode: signalToExitCode(input.childSignal),
      status: "interrupted",
      signal: input.childSignal,
    };
  }

  if (input.exitCode !== null) {
    if (input.interruptedSignal !== null && input.exitCode !== 0) {
      return {
        exitCode: input.exitCode,
        status: "interrupted",
        signal: input.interruptedSignal,
      };
    }
    return {
      exitCode: input.exitCode,
      status: input.exitCode === 0 ? "completed" : "failed",
    };
  }

  if (input.interruptedSignal !== null) {
    return {
      exitCode: signalToExitCode(input.interruptedSignal),
      status: "interrupted",
      signal: input.interruptedSignal,
    };
  }

  return {
    exitCode: 1,
    status: "failed",
  };
}

export interface SignalTarget {
  on(event: NodeJS.Signals, listener: () => void): unknown;
  off(event: NodeJS.Signals, listener: () => void): unknown;
}

export interface RunInteractiveProcessOptions {
  readonly cwd?: string;
  readonly env?: EnvMap;
  readonly platform?: NodeJS.Platform;
  readonly signalTarget?: SignalTarget;
}

const POSIX_FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
const WINDOWS_TERMINATION_SIGNALS: readonly NodeJS.Signals[] = ["SIGBREAK", "SIGTERM"];

export async function runInteractiveProcess(
  command: string,
  args: readonly string[],
  options: RunInteractiveProcessOptions = {},
): Promise<InteractiveProcessOutcome> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const signalTarget = options.signalTarget ?? process;
  const prepared = await prepareSpawn(command, args, {
    env,
    cwd: options.cwd,
    platform,
  });

  return new Promise<InteractiveProcessOutcome>((resolvePromise, rejectPromise) => {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: filterDefinedEnv(env),
      stdio: "inherit",
      shell: false,
      ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    };

    const child = spawn(prepared.file, [...prepared.args], spawnOptions);
    let interruptedSignal: NodeJS.Signals | null = null;
    const listeners = new Map<NodeJS.Signals, () => void>();

    if (isWindowsPlatform(platform)) {
      const sigintHandler = () => {
        // On Windows consoles, Ctrl-C is delivered to the attached child directly;
        // do not call child.kill() (TerminateProcess), let the child exit cleanly.
        interruptedSignal ??= "SIGINT";
      };
      listeners.set("SIGINT", sigintHandler);
      signalTarget.on("SIGINT", sigintHandler);

      for (const sig of WINDOWS_TERMINATION_SIGNALS) {
        const handler = () => {
          interruptedSignal ??= sig;
          try {
            child.kill();
          } catch {
            // Child may already have exited.
          }
        };
        listeners.set(sig, handler);
        signalTarget.on(sig, handler);
      }
    } else {
      for (const sig of POSIX_FORWARDED_SIGNALS) {
        const handler = () => {
          interruptedSignal ??= sig;
          try {
            child.kill(sig);
          } catch {
            // Child may already have exited.
          }
        };
        listeners.set(sig, handler);
        signalTarget.on(sig, handler);
      }
    }

    const cleanupListeners = () => {
      for (const [sig, handler] of listeners) {
        signalTarget.off(sig, handler);
      }
      listeners.clear();
    };

    child.on("error", (err) => {
      cleanupListeners();
      rejectPromise(err);
    });

    child.on("close", (code, signal) => {
      cleanupListeners();
      resolvePromise(
        resolveProcessOutcome({
          exitCode: code,
          childSignal: signal,
          interruptedSignal,
          platform,
        }),
      );
    });
  });
}
