import type { Command } from "commander";
import { resolveCosplayPaths } from "../config/paths.ts";
import { importLocalSkill, type LocalSkillPreImportInfo } from "../skills/import.ts";
import { listSkills, type SkillListItem } from "../skills/list.ts";
import { registerSkillInstallCommand } from "./skill-install.ts";

function formatPreImportNotice(info: LocalSkillPreImportInfo): string {
  const lines = [
    `Preparing import for ${info.id}`,
    `  source: ${info.source}`,
    `  revision: ${info.revision}`,
    `  integrity: ${info.integrity}`,
  ];

  if (info.executableScripts.length > 0) {
    lines.push(
      `  executable scripts: yes (${info.executableScripts.length}): ${info.executableScripts.join(", ")}`,
    );
    lines.push(
      `  note: scripts are not executed during import; review untrusted scripts before use`,
    );
  } else {
    lines.push("  executable scripts: none");
  }

  return `${lines.join("\n")}\n`;
}

function formatSkillListHuman(
  items: readonly SkillListItem[],
  profileFilter?: string,
): string {
  if (items.length === 0) {
    return profileFilter !== undefined
      ? `No skills enabled in profile "${profileFilter}".\n`
      : "No skills installed in the registry.\n";
  }

  const byPackage = new Map<string, SkillListItem[]>();
  for (const item of items) {
    const group = byPackage.get(item.package);
    if (group) {
      group.push(item);
    } else {
      byPackage.set(item.package, [item]);
    }
  }

  const lines: string[] = [];
  const packages = Array.from(byPackage.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const pkg of packages) {
    lines.push(pkg);
    for (const item of byPackage.get(pkg) ?? []) {
      const shortRev = item.revision.slice(0, 12);
      const profileText = item.profiles.length > 0 ? item.profiles.join(", ") : "(none)";
      lines.push(`  ${item.id}  rev:${shortRev}  profiles: ${profileText}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function registerSkillCommand(program: Command): void {
  const skillCmd = program
    .command("skill")
    .description("Manage skills in the immutable Cosplay registry");

  registerSkillInstallCommand(skillCmd);

  skillCmd
    .command("import")
    .description("Import a local skill directory into the immutable registry")
    .argument("<path>", "Path to the local skill directory")
    .option("--json", "Output machine-readable JSON")
    .action(async (skillPath: string, options: { json?: boolean }) => {
      const paths = resolveCosplayPaths();
      const result = await importLocalSkill(skillPath, paths, {
        cwd: process.cwd(),
        onBeforeImport: options.json
          ? undefined
          : (info) => {
              process.stdout.write(formatPreImportNotice(info));
            },
      });

      if (options.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              status: result.status,
              id: result.id,
              package: result.package,
              name: result.name,
              description: result.description,
              source: result.source,
              revision: result.revision,
              integrity: result.integrity,
              registry_path: result.registryPath,
              has_executable_scripts: result.executableScripts.length > 0,
              executable_scripts: result.executableScripts,
            },
            null,
            2,
          )}\n`,
        );
        return;
      }

      const shortRev = result.revision.slice(0, 12);
      if (result.status === "unchanged") {
        process.stdout.write(`Already up to date: ${result.id} (${shortRev})\n`);
      } else if (result.status === "updated") {
        process.stdout.write(`Updated ${result.id} (${shortRev}) -> ${result.registryPath}\n`);
      } else {
        process.stdout.write(`Imported ${result.id} (${shortRev}) -> ${result.registryPath}\n`);
      }
    });

  skillCmd
    .command("list")
    .description("List skills in the registry and which profiles use them")
    .option("-p, --profile <profile>", "Filter skills used by a specific profile")
    .option("--json", "Output machine-readable JSON")
    .action(async (options: { profile?: string; json?: boolean }) => {
      const paths = resolveCosplayPaths();
      const result = await listSkills(paths, { profile: options.profile });

      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }

      process.stdout.write(formatSkillListHuman(result.skills, result.profile));
    });
}
