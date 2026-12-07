import type { EnvMap } from "../types.ts";

const SENSITIVE_KEY_PATTERN =
  /(?:API_KEY|SECRET|TOKEN|PASS(?:WORD|WD)?|CREDENTIAL|PRIVATE_KEY|AUTH(?:ORIZATION)?|COOKIE|BEARER|ACCESS_KEY|CLIENT_SECRET|SIGNING_KEY)/i;

const SENSITIVE_VALUE_PATTERN =
  /^(?:sk-[a-zA-Z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{10,}|Bearer\s+\S+|Basic\s+\S+|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)/;

export const REDACTED = "[REDACTED]";

export function isSensitiveEnvEntry(key: string, value: string): boolean {
  if (SENSITIVE_KEY_PATTERN.test(key)) {
    return true;
  }
  if (SENSITIVE_VALUE_PATTERN.test(value)) {
    return true;
  }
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
