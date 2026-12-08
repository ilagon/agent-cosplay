import type { Command } from "commander";
import { redactText } from "../diagnostics/redaction.ts";
import { formatPlatformDisplayName } from "../harnesses/adapter.ts";
import { inspectSession, type InspectSessionResult } from "../runtime/inspect.ts";

function shortHash(value: string): string {
  const raw = value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
  return raw.slice(0, 12);
}

export function formatInspectHuman(result: InspectSessionResult): string {
  const lines: string[] = [];

  if (result.project.kind === "alias" && result.project.alias) {
    lines.push(
      `Project: ${result.project.alias} -> ${result.project.realPath} (alias via ${result.project.sourceFile ?? "projects.yaml"})`,
    );
  } else {
    lines.push(`Project: ${result.project.realPath} (explicit path)`);
  }

  const profileDesc = result.profile.description ? ` — ${result.profile.description}` : "";
  lines.push(`Profile: ${result.profile.name}${profileDesc}`);
  lines.push(`  reason: ${result.profile.reason}`);
  lines.push(`  file:   ${result.profile.profileFile}`);

  const harnessTitle =
    result.harness.displayName !== result.harness.id
      ? `${result.harness.id} (${result.harness.displayName})`
      : result.harness.id;
  lines.push(`Harness: ${harnessTitle} [adapter v${result.harness.adapterVersion}]`);
  lines.push(`  reason:    ${result.harness.reason}`);
  if (result.harness.installed && result.harness.installation) {
    lines.push(
      `  installed: ${result.harness.installation.version} (${result.harness.installation.executable})`,
    );
  } else {
    lines.push("  installed: not found");
  }
  const unverifiedSuffix =
    result.harness.platformVerification?.status === "unverified"
      ? ` (unverified on ${formatPlatformDisplayName(result.harness.platformVerification.platform)})`
      : "";
  const isoNotes = result.harness.capabilities?.notes
    ? ` — ${result.harness.capabilities.notes}`
    : "";
  lines.push(`  isolation: ${result.harness.isolationStatus}${unverifiedSuffix}${isoNotes}`);

  lines.push("Instructions (in order):");
  if (result.instructions.length === 0) {
    lines.push("  (none)");
  } else {
    result.instructions.forEach((src, index) => {
      lines.push(
        `  ${index + 1}. [${src.kind}, ${src.managedBy}] ${src.path} (sha256:${shortHash(src.digest)})`,
      );
    });
  }

  lines.push(`Skills (${result.skills.length}):`);
  if (result.skills.length === 0) {
    lines.push("  (none)");
  } else {
    for (const skill of result.skills) {
      const shortRev = skill.revision.slice(0, 12);
      const subpathText = skill.subpath ? ` subpath=${skill.subpath}` : "";
      lines.push(
        `  - ${skill.id}  visible=${skill.visibleName}  rev=${shortRev}  origin=${skill.origin}  source=${skill.source}${subpathText}`,
      );
    }
  }

  lines.push("Ambient sources:");
  if (result.ambientSources.length === 0) {
    lines.push("  (none reported)");
  } else {
    for (const src of result.ambientSources) {
      const entriesText =
        src.entries && src.entries.length > 0 ? ` [${src.entries.join(", ")}]` : "";
      lines.push(`  - [${src.status}] ${src.category}: ${src.path}${entriesText} — ${src.detail}`);
      if (src.remediation) {
        lines.push(`      remediation: ${src.remediation}`);
      }
    }
  }

  if (result.nativeArgs.length > 0) {
    lines.push(`Native args: ${result.nativeArgs.join(" ")}`);
  }

  lines.push("Environment (redacted):");
  const envKeys = Object.keys(result.env.variables);
  if (envKeys.length === 0 && result.env.redactedKeys.length === 0) {
    lines.push("  (no relevant environment variables)");
  } else {
    for (const key of envKeys) {
      lines.push(`  ${key}=${result.env.variables[key]}`);
    }
    if (result.env.redactedKeys.length > 0) {
      lines.push(
        `  redacted sensitive keys (${result.env.redactedKeys.length}): ${result.env.redactedKeys.join(", ")}`,
      );
    }
  }

  lines.push("Launch diagnostics:");
  if (result.diagnostics.length === 0) {
    lines.push("  none");
  } else {
    for (const diag of result.diagnostics) {
      const label = diag.severity.toUpperCase();
      lines.push(`  - [${label}] ${diag.code}: ${diag.message}`);
      if (diag.remediation) {
        lines.push(`      remediation: ${diag.remediation}`);
      }
    }
  }

  const errorCount = result.diagnostics.filter((d) => d.severity === "error").length;
  lines.push(
    result.readyToLaunch
      ? "Status: ready to launch"
      : `Status: launch blocked (${errorCount} error${errorCount === 1 ? "" : "s"})`,
  );

  return `${lines.join("\n")}\n`;
}

export function registerInspectCommand(
  program: Command,
  nativeArgs: readonly string[] = [],
): void {
  program
    .command("inspect")
    .description("Show effective profile, harness, instructions, skills, and launch diagnostics without launching")
    .argument("<project>", "Project alias or path")
    .option("-p, --profile <profile>", "Profile name")
    .option("-H, --harness <harness>", "Harness ID")
    .option("--json", "Output machine-readable JSON")
    .action(
      async (
        projectPath: string,
        options: { profile?: string; harness?: string; json?: boolean },
      ) => {
        try {
          const result = await inspectSession({
            projectPath,
            profile: options.profile,
            harness: options.harness,
            nativeArgs,
            cwd: process.cwd(),
            env: process.env,
          });

          if (options.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          } else {
            process.stdout.write(formatInspectHuman(result));
          }
        } catch (err) {
          const raw = err instanceof Error ? err.message : String(err);
          throw new Error(redactText(raw, process.env));
        }
      },
    );
}
