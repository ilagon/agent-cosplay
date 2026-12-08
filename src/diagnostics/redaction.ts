import {
  getEnvValue,
  isWindowsDrivePath,
  isWindowsDriveRoot,
  normalizePathForComparison,
} from "../config/platform.ts";
import type { EnvMap } from "../types.ts";

const SENSITIVE_KEY_PATTERN =
  /(?:API_KEY|SECRET|TOKEN|PASS(?:WORD|WD)?|CREDENTIAL|PRIVATE_KEY|AUTH(?:ORIZATION)?|COOKIE|BEARER|ACCESS_KEY|CLIENT_SECRET|SIGNING_KEY)/i;

const SENSITIVE_VALUE_PATTERN =
  /^(?:sk-[a-zA-Z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{10,}|github_pat_[a-zA-Z0-9_]{10,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+\S+|Basic\s+\S+|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+|-----BEGIN [A-Z ]+PRIVATE KEY-----)/;

const INLINE_URL_CREDENTIAL_PATTERN = /((?:https?|ssh|git|ftp):\/\/)([^/\s@]+)@/gi;
const INLINE_AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{4,})/g;
const INLINE_TOKEN_PATTERN =
  /\b(?:sk-[a-zA-Z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{10,}|github_pat_[a-zA-Z0-9_]{10,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)\b/g;
const INLINE_KEY_VALUE_PATTERN =
  /\b([A-Za-z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|SIGNING_KEY|AUTH_TOKEN)[A-Za-z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|\S+)/gi;
const INLINE_QUOTED_OR_UPPER_COLON_PATTERN =
  /(?:(["'])([A-Za-z0-9_-]*(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|access[_-]?key|client[_-]?secret|signing[_-]?key|auth[_-]?token)[A-Za-z0-9_-]*)\1\s*:\s*("[^"]*"|'[^']*')|\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|SIGNING_KEY|AUTH_TOKEN)[A-Z0-9_]*)\s*:\s*("[^"]*"|'[^']*'|\S+))/g;
const SENSITIVE_FLAG_NAME_PATTERN =
  /^--?[a-z0-9_-]*(?:api[-_]?key|secret|token|pass(?:word|wd)?|credential|private[-_]?key|auth(?:orization)?|cookie|bearer|access[-_]?key)[a-z0-9_-]*$/i;

const RELEVANT_ENV_KEYS = new Set([
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "EDITOR",
  "VISUAL",
]);
const PROTECTED_PATH_ENV_KEYS = [
  "HOME",
  "TMPDIR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
] as const;
const RELEVANT_ENV_PREFIXES = [
  "COSPLAY_",
  "CLAUDE_",
  "AGY_",
  "ANTIGRAVITY_",
  "ORCA_",
  "ANTHROPIC_",
  "OPENAI_",
  "GEMINI_",
  "GOOGLE_",
];

export const REDACTED = "[REDACTED]";

export interface RedactedEnvSummary {
  readonly variables: Readonly<Record<string, string>>;
  readonly redactedKeys: readonly string[];
}

export function isSensitiveEnvEntry(key: string, value: string): boolean {
  if (SENSITIVE_KEY_PATTERN.test(key)) {
    return true;
  }
  if (SENSITIVE_VALUE_PATTERN.test(value)) {
    return true;
  }
  if (INLINE_URL_CREDENTIAL_PATTERN.test(value)) {
    INLINE_URL_CREDENTIAL_PATTERN.lastIndex = 0;
    return true;
  }
  INLINE_URL_CREDENTIAL_PATTERN.lastIndex = 0;
  return false;
}

export function redactEnv(env: EnvMap): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (value === undefined) {
      continue;
    }
    result[key] = isSensitiveEnvEntry(key, value) ? REDACTED : value;
  }
  return result;
}

function collectSensitiveEnvValues(env?: EnvMap): string[] {
  if (!env) {
    return [];
  }

  const protectedExact = new Set<string>(["/", "\\"]);
  const protectedWinNormalized = new Set<string>();

  for (const key of PROTECTED_PATH_ENV_KEYS) {
    const val = getEnvValue(env, key, "win32");
    if (typeof val === "string" && val.length > 0) {
      protectedExact.add(val);
      if (isWindowsDrivePath(val) || val.includes("\\")) {
        protectedWinNormalized.add(normalizePathForComparison(val, "win32"));
      }
    }
  }

  const values = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value.length < 6) {
      continue;
    }
    if (protectedExact.has(value) || isWindowsDriveRoot(value)) {
      continue;
    }
    if (
      (isWindowsDrivePath(value) || value.includes("\\")) &&
      protectedWinNormalized.has(normalizePathForComparison(value, "win32"))
    ) {
      continue;
    }
    if (isSensitiveEnvEntry(key, value)) {
      values.add(value);
    }
  }

  return Array.from(values).sort((a, b) => b.length - a.length);
}

function redactTextWithValues(text: string, sensitiveValues: readonly string[]): string {
  let out = text;

  for (const secret of sensitiveValues) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, REDACTED);
    }
  }

  out = out.replace(INLINE_URL_CREDENTIAL_PATTERN, `$1${REDACTED}@`);
  out = out.replace(INLINE_AUTH_SCHEME_PATTERN, `$1 ${REDACTED}`);
  out = out.replace(INLINE_TOKEN_PATTERN, REDACTED);
  out = out.replace(INLINE_KEY_VALUE_PATTERN, `$1=${REDACTED}`);
  out = out.replace(
    INLINE_QUOTED_OR_UPPER_COLON_PATTERN,
    (match, q?: string, qKey?: string, _qVal?: string, upperKey?: string) => {
      if (q && qKey) {
        return `${q}${qKey}${q}: ${q}${REDACTED}${q}`;
      }
      if (upperKey) {
        return `${upperKey}: ${REDACTED}`;
      }
      return match;
    },
  );

  return out;
}

export function redactArgs(args: readonly string[], env?: EnvMap): string[] {
  const sensitiveValues = collectSensitiveEnvValues(env);
  const result: string[] = [];
  let redactNext = false;

  for (const arg of args) {
    if (redactNext) {
      result.push(REDACTED);
      redactNext = false;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && arg.startsWith("-")) {
      const flagName = arg.slice(0, eqIdx);
      if (SENSITIVE_FLAG_NAME_PATTERN.test(flagName)) {
        result.push(`${flagName}=${REDACTED}`);
        continue;
      }
    }

    if (SENSITIVE_FLAG_NAME_PATTERN.test(arg)) {
      result.push(arg);
      redactNext = true;
      continue;
    }

    result.push(redactTextWithValues(arg, sensitiveValues));
  }

  return result;
}

export function redactText(text: string, env?: EnvMap): string {
  const sensitiveValues = collectSensitiveEnvValues(env);
  return redactTextWithValues(text, sensitiveValues);
}

function redactValueInternal(value: unknown, sensitiveValues: readonly string[]): unknown {
  if (typeof value === "string") {
    return redactTextWithValues(value, sensitiveValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValueInternal(item, sensitiveValues));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = redactValueInternal(v, sensitiveValues);
      }
    }
    return out;
  }
  return value;
}

export function redactValue<T>(value: T, env?: EnvMap): T {
  const sensitiveValues = collectSensitiveEnvValues(env);
  return redactValueInternal(value, sensitiveValues) as T;
}

function isRelevantEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (RELEVANT_ENV_KEYS.has(upper)) {
    return true;
  }
  return RELEVANT_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function buildRedactedEnvSummary(env: EnvMap): RedactedEnvSummary {
  const variables: Record<string, string> = {};
  const redactedKeys: string[] = [];

  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (value === undefined) {
      continue;
    }

    const sensitive = isSensitiveEnvEntry(key, value);
    if (sensitive) {
      redactedKeys.push(key);
    }

    if (isRelevantEnvKey(key)) {
      variables[key] = sensitive ? REDACTED : redactText(value, env);
    }
  }

  return {
    variables,
    redactedKeys,
  };
}
