#!/usr/bin/env bun
import { Command } from "commander";
import pkg from "../../package.json";
import { registerDoctorCommand } from "../commands/doctor.ts";
import { registerHarnessCommand } from "../commands/harness.ts";
import { registerInitCommand } from "../commands/init.ts";
import { registerInspectCommand } from "../commands/inspect.ts";
import { registerProfileCommand } from "../commands/profile.ts";
import { registerProjectCommand } from "../commands/project.ts";
import { registerSkillCommand } from "../commands/skill.ts";
import { runSession } from "../runtime/launch.ts";

export function splitPassthroughArgs(argv: readonly string[]): {
  cliArgv: string[];
  nativeArgs: string[];
} {
  const separatorIndex = argv.indexOf("--", 2);
  if (separatorIndex === -1) {
    return { cliArgv: [...argv], nativeArgs: [] };
  }
  return {
    cliArgv: argv.slice(0, separatorIndex),
    nativeArgs: argv.slice(separatorIndex + 1),
  };
}

export function createProgram(nativeArgs: readonly string[] = []): Command {
  const program = new Command();

  program
    .name("cosplay")
    .description("Same agent. Different character.")
    .version(pkg.version);

  registerInitCommand(program);
  registerProfileCommand(program);

  program
    .command("run")
    .description("Launch a harness in a project directory with a profile")
    .argument("<target>", "Project alias or path")
    .option("-p, --profile <profile>", "Profile name")
    .option("-H, --harness <harness>", "Harness ID")
    .action(async (projectPath: string, options: { profile?: string; harness?: string }) => {
      const result = await runSession({
        projectPath,
        profile: options.profile,
        harness: options.harness,
        nativeArgs,
      });
      process.exitCode = result.exitCode;
    });

  registerProjectCommand(program);
  registerSkillCommand(program);
  registerHarnessCommand(program);
  registerInspectCommand(program, nativeArgs);
  registerDoctorCommand(program);

  return program;
}

if (import.meta.main) {
  const { cliArgv, nativeArgs } = splitPassthroughArgs(process.argv);
  const program = createProgram(nativeArgs);
  try {
    await program.parseAsync(cliArgv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  }
}
