#!/usr/bin/env bun
import { Command } from "commander";
import pkg from "../../package.json";
import { registerAsCommand } from "../commands/as.ts";
import { registerDoctorCommand } from "../commands/doctor.ts";
import { registerHarnessCommand } from "../commands/harness.ts";
import { registerInitCommand } from "../commands/init.ts";
import { registerInspectCommand } from "../commands/inspect.ts";
import { registerProfileCommand } from "../commands/profile.ts";
import { registerProjectCommand } from "../commands/project.ts";
import { registerSkillCommand } from "../commands/skill.ts";
import { runSession } from "../runtime/launch.ts";
import { runInteractiveLauncher } from "./interactive.ts";
import { isInteractiveTty } from "./prompts.ts";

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
  registerAsCommand(program, nativeArgs);
  registerSkillCommand(program);
  registerHarnessCommand(program);
  registerInspectCommand(program, nativeArgs);
  registerDoctorCommand(program);

  program.action(async () => {
    if (nativeArgs.length > 0) {
      throw new Error(
        'Unexpected passthrough arguments after "--". Use "cosplay run <target> -- <args>" or "cosplay as <profile> -- <harness> <args>".',
      );
    }

    if (!isInteractiveTty()) {
      process.stderr.write(program.helpInformation());
      process.exitCode = 1;
      return;
    }

    const result = await runInteractiveLauncher({
      cwd: process.cwd(),
      env: process.env,
      isTTY: true,
    });
    process.exitCode = result.exitCode;
  });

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
