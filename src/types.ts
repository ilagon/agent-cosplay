import { constants as osConstants } from "node:os";

export type EnvMap =Readonly<Record<string, string | undefined>>;

export type SessionStatus = "running" | "completed" | "failed" | "interrupted";

export interface SessionSkillRecord {
  readonly id: string;
  readonly revision: string;
  readonly digest: string;
}

export interface SessionManifest {
  readonly schema_version: 1;
  readonly session_id: string;
  readonly started_at: string;
  readonly ended_at?: string;
  readonly status: SessionStatus;
  readonly exit_code?: number;
  readonly signal?: string;
  readonly profile: string;
  readonly profile_snapshot_hash: string;
  readonly project_real_path: string;
  readonly harness_id: string;
  readonly harness_version: string;
  readonly adapter_version: string;
  readonly environment_path: string;
  readonly environment_cache_key: string;
  readonly skills: readonly SessionSkillRecord[];
  readonly runtime_path: string;
}

/** POSIX numbers for signals that are the same on Linux and macOS; used when the host lacks one. */
const PORTABLE_SIGNAL_NUMBERS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
};

/**
 * Shell convention for a process killed by a signal: 128 + the signal number on this host.
 * An unrecognised signal name yields 1 (generic failure) instead of a misleading number.
 */
export function signalToExitCode(signal: string | number): number {
  if (typeof signal === "number") {
    return 128 + signal;
  }
  const sigNum =
    (osConstants.signals as Readonly<Record<string, number | undefined>>)[signal] ??
    PORTABLE_SIGNAL_NUMBERS[signal];
  return sigNum === undefined ? 1 : 128 + sigNum;
}
