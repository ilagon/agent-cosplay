import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { REPO_ROOT } from "../helpers/process.ts";

interface WorkflowStep {
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  shell?: string;
  if?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
}

interface WorkflowMatrix {
  os?: string[];
  include?: Array<Record<string, unknown>>;
}

interface WorkflowJob {
  name?: string;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: WorkflowMatrix;
  };
  steps?: WorkflowStep[];
}

interface WorkflowDocument {
  name?: string;
  on?: string | string[] | Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
}

const CI_WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "ci.yml");

async function loadCiWorkflow(): Promise<WorkflowDocument> {
  const raw = await readFile(CI_WORKFLOW_PATH, "utf8");
  const parsed = parseYaml(raw) as unknown;
  expect(parsed).toBeDefined();
  expect(typeof parsed).toBe("object");
  expect(parsed).not.toBeNull();
  return parsed as WorkflowDocument;
}

function getMatrixJob(workflow: WorkflowDocument): WorkflowJob {
  const jobs = Object.values(workflow.jobs ?? {});
  const matrixJob = jobs.find(
    (job) => Array.isArray(job.strategy?.matrix?.os) && job.strategy.matrix.os.length > 0,
  );
  if (!matrixJob) {
    throw new Error("Expected at least one CI job with strategy.matrix.os");
  }
  return matrixJob;
}

describe("cross-platform CI workflow contract", () => {
  test("triggers on pushes and pull requests and runs a 3-OS matrix with fail-fast disabled", async () => {
    const workflow = await loadCiWorkflow();

    const triggers = workflow.on;
    expect(triggers).toBeDefined();
    if (Array.isArray(triggers)) {
      expect(triggers).toContain("push");
      expect(triggers).toContain("pull_request");
    } else if (typeof triggers === "object" && triggers !== null) {
      expect(Object.hasOwn(triggers, "push")).toBe(true);
      expect(Object.hasOwn(triggers, "pull_request")).toBe(true);
    } else {
      throw new Error(`Unexpected workflow "on" trigger shape: ${String(triggers)}`);
    }

    const job = getMatrixJob(workflow);
    expect(job["runs-on"]).toBe("${{ matrix.os }}");
    expect(job.strategy?.["fail-fast"]).toBe(false);
    expect(job.strategy?.matrix?.os).toEqual([
      "ubuntu-latest",
      "macos-latest",
      "windows-latest",
    ]);
  });

  test("checks out repo, installs both Bun and Node.js 20+, and installs frozen-lockfile dependencies", async () => {
    const workflow = await loadCiWorkflow();
    const job = getMatrixJob(workflow);
    const steps = job.steps ?? [];

    const checkoutIdx = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));
    const bunIdx = steps.findIndex((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
    const nodeIdx = steps.findIndex((step) => step.uses?.startsWith("actions/setup-node@"));
    const installIdx = steps.findIndex((step) =>
      /\bbun\s+install\s+--frozen-lockfile\b/.test(step.run ?? ""),
    );

    expect(checkoutIdx).toBeGreaterThanOrEqual(0);
    expect(bunIdx).toBeGreaterThan(checkoutIdx);
    expect(nodeIdx).toBeGreaterThan(checkoutIdx);
    expect(installIdx).toBeGreaterThan(bunIdx);

    const nodeStep = steps[nodeIdx];
    const rawNodeVersion = nodeStep?.with?.["node-version"];
    expect(rawNodeVersion).toBeDefined();
    const majorMatch = String(rawNodeVersion).match(/^(\d+)/);
    expect(majorMatch).not.toBeNull();
    expect(Number(majorMatch?.[1])).toBeGreaterThanOrEqual(20);
  });

  test("runs typecheck, full bun test suite, OS-specific compiled binary verification, and real Node.js npm pack smoke test", async () => {
    const workflow = await loadCiWorkflow();
    const job = getMatrixJob(workflow);
    const steps = job.steps ?? [];

    const installIdx = steps.findIndex((step) =>
      /\bbun\s+install\s+--frozen-lockfile\b/.test(step.run ?? ""),
    );
    const typecheckIdx = steps.findIndex((step) =>
      /\b(?:bun\s+(?:x\s+tsc\s+--noEmit|run\s+typecheck)|tsc\s+--noEmit)\b/.test(step.run ?? ""),
    );
    const testIdx = steps.findIndex((step) =>
      /(?:^|\n)\s*bun\s+test\s*(?:$|\n)/.test(step.run ?? ""),
    );
    const buildIdx = steps.findIndex((step) => /\bbun\s+run\s+build\b/.test(step.run ?? ""));
    const binaryVerifyIdx = steps.findIndex((step) =>
      /\$\{\{\s*matrix\.binary\s*\}\}\s+--version\b/.test(step.run ?? ""),
    );
    const nodeSmokeIdx = steps.findIndex((step) =>
      /\b(?:node\s+scripts\/smoke-node-dist\.mjs|(?:bun|npm)\s+run\s+smoke:node)\b/.test(
        step.run ?? "",
      ),
    );

    expect(typecheckIdx).toBeGreaterThan(installIdx);
    expect(testIdx).toBeGreaterThan(installIdx);
    expect(buildIdx).toBeGreaterThan(installIdx);
    expect(binaryVerifyIdx).toBeGreaterThan(buildIdx);
    expect(nodeSmokeIdx).toBeGreaterThan(installIdx);

    const includes = job.strategy?.matrix?.include ?? [];
    const binaryByOs = new Map<string, string>();
    for (const entry of includes) {
      if (typeof entry.os === "string" && typeof entry.binary === "string") {
        binaryByOs.set(entry.os, entry.binary);
      }
    }

    expect(binaryByOs.get("ubuntu-latest")).toMatch(/^\.?\/?dist\/cosplay$/);
    expect(binaryByOs.get("macos-latest")).toMatch(/^\.?\/?dist\/cosplay$/);
    expect(binaryByOs.get("windows-latest")).toMatch(/^\.?\/?dist\/cosplay\.exe$/);
  });

  test("uses shell-portable commands without POSIX-only assumptions and reports clear per-OS failures", async () => {
    const workflow = await loadCiWorkflow();
    const job = getMatrixJob(workflow);
    const steps = job.steps ?? [];

    expect(job.name).toContain("${{ matrix.os }}");
    expect(job["continue-on-error"]).not.toBe(true);
    expect(steps.length).toBeGreaterThan(0);

    const posixOnlyPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: "POSIX inline env assignment", regex: /^\s*[A-Z_][A-Z0-9_]*=\S+\s+/m },
      { label: "POSIX export statement", regex: /^\s*export\s+[A-Z_][A-Z0-9_]*=/m },
      { label: "POSIX /dev/null path", regex: /\/dev\/null\b/ },
      { label: "POSIX chmod command", regex: /(?:^|\s)chmod\s+/ },
      { label: "POSIX rm -rf command", regex: /(?:^|\s)rm\s+-[a-zA-Z]*r/ },
      { label: "POSIX mkdir -p command", regex: /(?:^|\s)mkdir\s+-p\b/ },
      { label: "POSIX shell variable expansion", regex: /\$(?!\{\{)[A-Za-z_{]/ },
      { label: "shell command chaining (&& or ||)", regex: /&&|\|\|/ },
    ];

    for (const step of steps) {
      expect(step.name?.trim().length ?? 0, "every CI step should have a descriptive name").toBeGreaterThan(0);
      expect(step["continue-on-error"], `step "${step.name}" must not swallow failures`).not.toBe(true);

      if (step.shell) {
        expect(["bash", "sh"], `step "${step.name}" should not force POSIX shell on Windows`).not.toContain(
          step.shell,
        );
      }

      if (step.run) {
        for (const { label, regex } of posixOnlyPatterns) {
          expect(step.run, `step "${step.name}" uses ${label}`).not.toMatch(regex);
        }
      }
    }
  });
});
