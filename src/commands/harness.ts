import type { Command } from "commander";
import type { HarnessAdapter } from "../harnesses/adapter.ts";
import { listHarnessAdapters } from "../harnesses/registry.ts";
import type { EnvMap } from "../types.ts";

export interface ListedHarness {
  readonly id: string;
  readonly displayName: string;
  readonly adapterVersion: string;
  readonly installed: boolean;
  readonly version: string | null;
  readonly executable: string | null;
  readonly strictIsolation: boolean;
  readonly notes: string | null;
}

export async function inspectHarnessAdapter(
  adapter: HarnessAdapter,
  env: EnvMap = process.env,
): Promise<ListedHarness> {
  const displayName = adapter.displayName ?? adapter.id;
  const installation = await adapter.detect(env);

  if (!installation) {
    return {
      id: adapter.id,
      displayName,
      adapterVersion: adapter.version,
      installed: false,
      version: null,
      executable: null,
      strictIsolation: false,
      notes: "Not installed or not found on PATH.",
    };
  }

  const caps = await adapter.capabilities(installation, env);
  return {
    id: adapter.id,
    displayName,
    adapterVersion: adapter.version,
    installed: true,
    version: installation.version,
    executable: installation.executable,
    strictIsolation: caps.strictIsolation,
    notes: caps.notes ?? null,
  };
}

export async function listHarnesses(env: EnvMap = process.env): Promise<ListedHarness[]> {
  const adapters = listHarnessAdapters();
  const results: ListedHarness[] = [];

  for (const adapter of adapters) {
    results.push(await inspectHarnessAdapter(adapter, env));
  }

  return results;
}

function formatHarnessList(harnesses: readonly ListedHarness[]): string {
  if (harnesses.length === 0) {
    return "No supported harnesses registered.";
  }

  const idWidth = Math.max(...harnesses.map((h) => h.id.length));
  const nameWidth = Math.max(...harnesses.map((h) => h.displayName.length));
  const statusWidth = "installed".length;

  return harnesses
    .map((harness) => {
      const status = harness.installed ? "installed" : "missing";
      const version = harness.version ?? "-";
      const strict = harness.installed
        ? harness.strictIsolation
          ? "strict:yes"
          : "strict:no"
        : "strict:-";
      const parts = [
        harness.id.padEnd(idWidth),
        harness.displayName.padEnd(nameWidth),
        status.padEnd(statusWidth),
        version,
        strict,
      ];
      if (harness.executable !== null) {
        parts.push(harness.executable);
      }
      const header = parts.join("  ");
      if (harness.notes) {
        return `${header}\n  ${harness.notes}`;
      }
      return header;
    })
    .join("\n");
}

export function registerHarnessCommand(program: Command): void {
  const harness = program
    .command("harness")
    .description("Inspect supported AI coding harnesses");

  harness
    .command("list")
    .description("Detect installed supported harnesses, versions, and isolation capabilities")
    .option("--json", "Output machine-readable JSON")
    .action(async (options: { json?: boolean }) => {
      const harnesses = await listHarnesses(process.env);
      if (options.json) {
        process.stdout.write(`${JSON.stringify(harnesses, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${formatHarnessList(harnesses)}\n`);
    });
}
