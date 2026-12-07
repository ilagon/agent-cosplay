import type { Command } from "commander";
import { resolveCosplayPaths } from "../config/paths.ts";
import {
  addProject,
  listProjects,
  type ListedProject,
} from "../projects/registry.ts";

function formatProjectList(projects: readonly ListedProject[]): string {
  const aliasWidth = Math.max(...projects.map((p) => p.alias.length));
  return projects
    .map((project) => {
      const parts = [project.alias.padEnd(aliasWidth), project.path];
      if (project.default_profile !== undefined) {
        parts.push(`profile=${project.default_profile}`);
      }
      if (project.default_harness !== undefined) {
        parts.push(`harness=${project.default_harness}`);
      }
      return parts.join("  ");
    })
    .join("\n");
}

export function registerProjectCommand(program: Command): void {
  const project = program
    .command("project")
    .description("Manage registered project aliases");

  project
    .command("add")
    .description("Validate and register a project directory")
    .argument("<path>", "Path to the project directory")
    .option("-n, --name <alias>", "Project alias (defaults to directory name)")
    .option("-p, --profile <profile>", "Default profile for this project")
    .option("-H, --harness <harness>", "Default harness for this project")
    .action(
      async (
        rawPath: string,
        options: { name?: string; profile?: string; harness?: string },
      ) => {
        const paths = resolveCosplayPaths(process.env);
        const added = await addProject({
          rawPath,
          name: options.name,
          defaultProfile: options.profile,
          defaultHarness: options.harness,
          callerCwd: process.cwd(),
          paths,
        });
        process.stdout.write(`Registered project "${added.alias}" -> ${added.path}\n`);
      },
    );

  project
    .command("list")
    .description("List registered project aliases and defaults")
    .option("--json", "Output machine-readable JSON")
    .action(async (options: { json?: boolean }) => {
      const paths = resolveCosplayPaths(process.env);
      const projects = await listProjects(paths);

      if (options.json) {
        process.stdout.write(`${JSON.stringify(projects, null, 2)}\n`);
        return;
      }

      if (projects.length === 0) {
        process.stdout.write("No projects registered.\n");
        return;
      }

      process.stdout.write(`${formatProjectList(projects)}\n`);
    });
}
