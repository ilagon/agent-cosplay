export type EnvMap = Readonly<Record<string, string | undefined>>;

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

export const SIGNAL_NUMBERS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
};

export function signalToExitCode(signal: string | number): number {
  const sigNum = typeof signal === "number" ? signal : (SIGNAL_NUMBERS[signal] ?? 1);
  return 128 + sigNum;
}
