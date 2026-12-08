import type { Command } from "commander";
import { redactText } from "../diagnostics/redaction.ts";
import { formatPlatformDisplayName } from "../harnesses/adapter.ts";
import { runDoctor, type DoctorResult } from "../runtime/doctor.ts";

export function formatDoctorHuman(result: DoctorResult): string {
  const lines: string[] = [];

  lines.push("Cosplay Doctor");
  lines.push(`Config:   ${result.config.cosplayFile} (${result.config.valid ? "ok" : "invalid"})`);
  lines.push(
    `Projects: ${result.projects.projectsFile} (${result.projects.valid ? "ok" : "invalid"}, ${result.projects.entries.length} registered)`,
  );
  for (const proj of result.projects.entries) {
    const status = proj.exists ? "ok" : "missing";
    lines.push(`  - ${proj.alias} -> ${proj.resolvedPath} [${status}]`);
  }

  lines.push(`Profiles (${result.profiles.length}):`);
  if (result.profiles.length === 0) {
    lines.push("  (none)");
  } else {
    for (const profile of result.profiles) {
      if (profile.valid) {
        const harnessNote = profile.defaultHarness ? `, harness=${profile.defaultHarness}` : "";
        lines.push(`  - ${profile.name} [ok, skills=${profile.skillCount}${harnessNote}]`);
      } else {
        lines.push(`  - ${profile.name} [invalid: ${profile.error ?? "see diagnostics"}]`);
      }
    }
  }

  const unrefCount = result.skills.unreferencedRegistryPaths.length;
  lines.push(
    `Skills:   ${result.skills.lockFile} (${result.skills.valid ? "ok" : "issues"}, ${result.skills.locked.length} locked, ${unrefCount} unreferenced registry entr${unrefCount === 1 ? "y" : "ies"})`,
  );
  for (const skill of result.skills.locked) {
    const detail = skill.detail ? ` — ${skill.detail}` : "";
    lines.push(`  - ${skill.id} rev:${skill.revision.slice(0, 12)} [${skill.status}]${detail}`);
  }

  lines.push(`Harnesses (${result.harnesses.length}):`);
  if (result.harnesses.length === 0) {
    lines.push("  (no native harness adapters registered)");
  } else {
    for (const h of result.harnesses) {
      const title = h.displayName !== h.id ? `${h.id} (${h.displayName})` : h.id;
      if (h.installed && h.installation) {
        const unverifiedSuffix =
          h.platformVerification?.status === "unverified"
            ? ` (unverified on ${formatPlatformDisplayName(h.platformVerification.platform)})`
            : "";
        const notes = h.capabilities?.notes ? ` — ${h.capabilities.notes}` : "";
        lines.push(
          `  - ${title}: v${h.installation.version} (${h.installation.executable}) | strict isolation: ${h.isolationStatus}${unverifiedSuffix}${notes}`,
        );
        for (const src of h.ambientSources) {
          const entriesText =
            src.entries && src.entries.length > 0 ? ` [${src.entries.join(", ")}]` : "";
          lines.push(`      [${src.status}] ${src.category}: ${src.path}${entriesText} — ${src.detail}`);
          if (src.remediation) {
            lines.push(`        remediation: ${src.remediation}`);
          }
        }
      } else {
        lines.push(`  - ${title}: not installed (isolation: ${h.isolationStatus})`);
      }
    }
  }

  lines.push("Diagnostics:");
  if (result.diagnostics.length === 0) {
    lines.push("  No issues found.");
  } else {
    for (const diag of result.diagnostics) {
      const label = diag.severity.toUpperCase();
      lines.push(`  - [${label}] [${diag.scope}] ${diag.code}: ${diag.message}`);
      if (diag.remediation) {
        lines.push(`      remediation: ${diag.remediation}`);
      }
    }
  }

  lines.push(
    `Summary: ${result.summary.errors} error(s), ${result.summary.warnings} warning(s), ${result.summary.info} info — ${result.ok ? "healthy" : "blocking problems found"}`,
  );

  return `${lines.join("\n")}\n`;
}

export function registerDoctorCommand(program: Command): void {
  program
    .command("doctor")
    .description("Check config validity, lockfile/registry consistency, detected harnesses, ambient sources, and isolation support")
    .option("--json", "Output machine-readable JSON")
    .action(async (options: { json?: boolean }) => {
      try {
        const result = await runDoctor({ env: process.env });

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          process.stdout.write(formatDoctorHuman(result));
        }

        if (result.exitCode !== 0) {
          process.exitCode = result.exitCode;
        }
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        throw new Error(redactText(raw, process.env));
      }
    });
}
