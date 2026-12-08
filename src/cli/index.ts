#!/usr/bin/env node
import { realpathSync } from "node:fs";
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
import { getPathModule, isWindowsPlatform, pathsEqual } from "../config/platform.ts";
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

function fileUrlToPlatformPath(moduleUrl: string, platform: NodeJS.Platform): string | null {
  let parsed: URL;
  try {
    parsed = new URL(moduleUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }

  if (isWindowsPlatform(platform)) {
    if (parsed.hostname.length > 0 && parsed.hostname.toLowerCase() !== "localhost") {
      return `\\\\${parsed.hostname}${decoded.replaceAll("/", "\\")}`;
    }
    const stripped = /^\/[a-zA-Z]:/.test(decoded) ? decoded.slice(1) : decoded;
    return stripped.replaceAll("/", "\\");
  }

  return decoded;
}

function safeRealpath(targetPath: string, platform: NodeJS.Platform): string {
  const pathMod = getPathModule(platform);
  if (platform === process.platform) {
    try {
      return typeof realpathSync.native === "function"
        ? realpathSync.native(targetPath)
        : realpathSync(targetPath);
    } catch {
      // Virtual filesystems (e.g. bun build --compile $bunfs / ~BUN) or missing paths
      return pathMod.resolve(targetPath);
    }
  }
  return pathMod.resolve(targetPath);
}

export function isDirectExecution(
  moduleUrl: string,
  argv: readonly string[] = process.argv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const entryArg = argv[1];
  if (!entryArg) {
    return false;
  }

  const modulePath = fileUrlToPlatformPath(moduleUrl, platform);
  if (!modulePath) {
    return false;
  }

  const resolvedEntry = safeRealpath(entryArg, platform);
  const resolvedModule = safeRealpath(modulePath, platform);
  return pathsEqual(resolvedEntry, resolvedModule, platform);
}

if (isDirectExecution(import.meta.url, process.argv)) {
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
