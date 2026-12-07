#!/usr/bin/env bun
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic.ts";
import { redactEnv } from "../diagnostics/redaction.ts";
import { signalToExitCode } from "../types.ts";

interface FakeSkillRecord {
  readonly visibleName: string;
  readonly path: string;
  readonly hasSkillMd: boolean;
}

interface FakeInvocationRecord {
  readonly args: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly pid: number;
  readonly runtimeDir?: string;
  readonly environmentDir?: string;
  readonly instructionsFile?: string;
  readonly instructionsContent?: string;
  readonly skillsDir?: string;
  readonly skills?: readonly FakeSkillRecord[];
  readonly receivedSignal?: string;
}

const args = process.argv.slice(2);
const runtimeDir = process.env.COSPLAY_RUNTIME_DIR;
const environmentDir = process.env.COSPLAY_ENVIRONMENT_DIR;
const instructionsFile = process.env.COSPLAY_INSTRUCTIONS_FILE;
const skillsDir = process.env.COSPLAY_SKILLS_DIR;
const recordPath = process.env.COSPLAY_FAKE_HARNESS_RECORD;
const readyFile = process.env.COSPLAY_FAKE_HARNESS_READY_FILE;
const waitForSignal = process.env.COSPLAY_FAKE_HARNESS_WAIT_FOR_SIGNAL === "1";
const echoStdin = process.env.COSPLAY_FAKE_HARNESS_ECHO_STDIN === "1";
const stdoutText = process.env.COSPLAY_FAKE_HARNESS_STDOUT;
const stderrText = process.env.COSPLAY_FAKE_HARNESS_STDERR;
const exitCodeRaw = process.env.COSPLAY_FAKE_HARNESS_EXIT_CODE;

function discoverInstructionsContent(): string | undefined {
  if (!instructionsFile) {
    return undefined;
  }
  try {
    return readFileSync(instructionsFile, "utf8");
  } catch {
    return undefined;
  }
}

function discoverSkills(): readonly FakeSkillRecord[] | undefined {
  if (!skillsDir) {
    return undefined;
  }
  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    return entries.map((entry) => {
      const skillPath = join(skillsDir, entry.name);
      let hasSkillMd = false;
      try {
        hasSkillMd = statSync(join(skillPath, "SKILL.md")).isFile();
      } catch {
        hasSkillMd = false;
      }
      return {
        visibleName: entry.name,
        path: skillPath,
        hasSkillMd,
      };
    });
  } catch {
    return undefined;
  }
}

const discoveredInstructions = discoverInstructionsContent();
const discoveredSkills = discoverSkills();

function recordTargets(): string[] {
  const targets: string[] = [];
  if (runtimeDir) {
    targets.push(join(runtimeDir, "fake-invocation.json"));
  }
  if (recordPath) {
    targets.push(recordPath);
  }
  return targets;
}

function serializeRecord(receivedSignal?: string): string {
  const record: FakeInvocationRecord = {
    args,
    cwd: process.cwd(),
    env: redactEnv(process.env),
    pid: process.pid,
    ...(runtimeDir !== undefined ? { runtimeDir } : {}),
    ...(environmentDir !== undefined ? { environmentDir } : {}),
    ...(instructionsFile !== undefined ? { instructionsFile } : {}),
    ...(discoveredInstructions !== undefined
      ? { instructionsContent: discoveredInstructions }
      : {}),
    ...(skillsDir !== undefined ? { skillsDir } : {}),
    ...(discoveredSkills !== undefined ? { skills: discoveredSkills } : {}),
    ...(receivedSignal !== undefined ? { receivedSignal } : {}),
  };
  return `${JSON.stringify(record, null, 2)}\n`;
}

async function writeRecords(receivedSignal?: string): Promise<void> {
  const payload = serializeRecord(receivedSignal);
  for (const target of recordTargets()) {
    await atomicWriteFile(target, payload);
  }
}

function writeRecordsSync(receivedSignal?: string): void {
  const payload = serializeRecord(receivedSignal);
  for (const target of recordTargets()) {
    writeFileSync(target, payload, "utf8");
  }
}

await writeRecords();

if (stdoutText !== undefined) {
  process.stdout.write(stdoutText);
}

if (stderrText !== undefined) {
  process.stderr.write(stderrText);
}

if (echoStdin) {
  const input = await Bun.stdin.text();
  process.stdout.write(input);
}

if (waitForSignal) {
  await new Promise<void>(() => {
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(sig, () => {
        writeRecordsSync(sig);
        const code = exitCodeRaw !== undefined ? Number(exitCodeRaw) : signalToExitCode(sig);
        process.exit(code);
      });
    }

    if (readyFile) {
      writeFileSync(readyFile, `${process.pid}\n`, "utf8");
    }

    // Keep event loop alive until signaled (safety timeout 30s)
    setTimeout(() => {
      process.exit(124);
    }, 30_000);
  });
}

if (exitCodeRaw !== undefined) {
  const parsed = Number.parseInt(exitCodeRaw, 10);
  if (!Number.isNaN(parsed)) {
    process.exit(parsed);
  }
}
