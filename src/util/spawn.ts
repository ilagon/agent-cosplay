import { signalToExitCode, type EnvMap } from "../types.ts";
import { filterDefinedEnv } from "./env.ts";

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export interface ForwardedChildResult {
  /** Exit status, or null when the child was terminated by a signal. */
  readonly exitCode: number | null;
  /** Signal that terminated the child (normalized to a string), or null. */
  readonly signal: string | null;
  /** First signal Cosplay itself received and forwarded while waiting, or null. */
  readonly forwardedSignal: NodeJS.Signals | null;
  /** Shell-style exit code: the child's status, or 128 + signal number. */
  readonly code: number;
}

/**
 * Runs an interactive child with inherited stdio, forwarding SIGINT/SIGTERM/SIGHUP to it
 * while it runs, and reports how it ended. Throws only if the process cannot be spawned.
 */
export async function spawnWithSignalForwarding(
  argv: readonly string[],
  options: { readonly cwd?: string; readonly env: EnvMap },
): Promise<ForwardedChildResult> {
  const child = Bun.spawn([...argv], {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: filterDefinedEnv(options.env),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  let forwardedSignal: NodeJS.Signals | null = null;
  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const sig of FORWARDED_SIGNALS) {
    const handler = () => {
      forwardedSignal ??= sig;
      try {
        child.kill(sig);
      } catch {
        // The child may already have exited.
      }
    };
    listeners.set(sig, handler);
    process.on(sig, handler);
  }

  try {
    await child.exited;
  } finally {
    for (const [sig, handler] of listeners) {
      process.off(sig, handler);
    }
  }

  const rawSignal = child.signalCode as string | number | null;
  const signal = rawSignal === null ? null : String(rawSignal);
  const code =
    rawSignal !== null
      ? signalToExitCode(rawSignal)
      : child.exitCode !== null
        ? child.exitCode
        : forwardedSignal !== null
          ? signalToExitCode(forwardedSignal)
          : 1;

  return { exitCode: child.exitCode, signal, forwardedSignal, code };
}
