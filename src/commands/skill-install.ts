import type { Command } from "commander";
import { resolveCosplayPaths } from "../config/paths.ts";
import {
  type GitSkillPreInstallInfo,
  installGitSkill,
} from "../skills/install.ts";

function formatPreInstallNotice(info: GitSkillPreInstallInfo): string {
  const lines = [
    `Preparing install from ${info.source}`,
    `  package: ${info.package}`,
    `  revision: ${info.revision}`,
  ];

  if (info.subpath !== undefined) {
    lines.push(`  subpath: ${info.subpath}`);
  }

  lines.push(`  skills (${info.skills.length}):`);
  for (const skill of info.skills) {
    const subpathText = skill.subpath !== undefined ? ` (${skill.subpath})` : "";
    lines.push(`    - ${skill.id}${subpathText}`);
    lines.push(`      integrity: ${skill.integrity}`);
    if (skill.executableScripts.length > 0) {
      lines.push(
        `      executable scripts: yes (${skill.executableScripts.length}): ${skill.executableScripts.join(", ")}`,
      );
    } else {
      lines.push("      executable scripts: none");
    }
  }

  if (info.hasExecutableScripts) {
    lines.push(
      "  note: scripts are not executed during install; review untrusted scripts before use",
    );
  }

  return `${lines.join("\n")}\n`;
}

export function registerSkillInstallCommand(skillCmd: Command): void {
  skillCmd
    .command("install")
    .description("Install skills from a Git repository into the immutable registry")
    .argument(
      "<git-url>",
      "Git repository URL (https://, ssh://, git@host:owner/repo.git, or file://)",
    )
    .option("--subpath <path>", "Install a single skill at the given repository subpath")
    .option("--rev <ref>", "Git branch, tag, or commit SHA to pin")
    .option("--json", "Output machine-readable JSON")
    .action(
      async (
        gitUrl: string,
        options: { subpath?: string; rev?: string; json?: boolean },
      ) => {
        const paths = resolveCosplayPaths();
        const result = await installGitSkill(gitUrl, paths, {
          subpath: options.subpath,
          rev: options.rev,
          onBeforeInstall: options.json
            ? undefined
            : (info) => {
                process.stdout.write(formatPreInstallNotice(info));
              },
        });

        if (options.json) {
          process.stdout.write(
            `${JSON.stringify(
              {
                source: result.source,
                package: result.package,
                ...(result.requestedRef !== undefined
                  ? { requested_ref: result.requestedRef }
                  : {}),
                revision: result.revision,
                ...(result.subpath !== undefined ? { subpath: result.subpath } : {}),
                has_executable_scripts: result.hasExecutableScripts,
                skills: result.skills.map((skill) => ({
                  status: skill.status,
                  id: skill.id,
                  package: skill.package,
                  name: skill.name,
                  description: skill.description,
                  source: skill.source,
                  ...(skill.subpath !== undefined ? { subpath: skill.subpath } : {}),
                  revision: skill.revision,
                  integrity: skill.integrity,
                  registry_path: skill.registryPath,
                  has_executable_scripts: skill.executableScripts.length > 0,
                  executable_scripts: skill.executableScripts,
                })),
              },
              null,
              2,
            )}\n`,
          );
          return;
        }

        const shortRev = result.revision.slice(0, 12);
        for (const skill of result.skills) {
          if (skill.status === "unchanged") {
            process.stdout.write(`Already up to date: ${skill.id} (${shortRev})\n`);
          } else if (skill.status === "updated") {
            process.stdout.write(`Updated ${skill.id} (${shortRev}) -> ${skill.registryPath}\n`);
          } else {
            process.stdout.write(`Installed ${skill.id} (${shortRev}) -> ${skill.registryPath}\n`);
          }
        }
      },
    );
}
