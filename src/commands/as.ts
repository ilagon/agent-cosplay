import type { Command } from "commander";
import { getSupportedHarnessIds, isRegisteredHarnessId } from "../harnesses/registry.ts";
import { runSession } from "../runtime/launch.ts";

export interface AsCommandInput {
  readonly profile: string;
  readonly workspace?: string;
  readonly passthroughArgs: readonly string[];
}

export interface AsTranslatedRunOptions {
  readonly projectPath: string;
  readonly profile: string;
  readonly harness: string;
  readonly nativeArgs: readonly string[];
}

export function translateAsToRunOptions(input: AsCommandInput): AsTranslatedRunOptions {
  if (input.profile.trim().length === 0) {
    throw new Error("Profile name must not be empty.");
  }

  if (input.workspace !== undefined && input.workspace.trim().length === 0) {
    throw new Error("Workspace passed via -w/--workspace must not be empty.");
  }

  if (input.passthroughArgs.length === 0) {
    throw new Error(
      'Missing harness ID after "--". Usage: cosplay as <profile> [-w <workspace>] -- <harness> [native args...]',
    );
  }

  const [harnessToken, ...restNativeArgs] = input.passthroughArgs;
  if (harnessToken === undefined || !isRegisteredHarnessId(harnessToken)) {
    const supported = getSupportedHarnessIds().join(", ");
    throw new Error(
      `Unsupported harness "${harnessToken ?? ""}" after "--". Supported harnesses: ${supported}. Arbitrary binaries cannot be executed via "cosplay as".`,
    );
  }

  return {
    projectPath: input.workspace ?? ".",
    profile: input.profile,
    harness: harnessToken,
    nativeArgs: restNativeArgs,
  };
}

export function registerAsCommand(
  program: Command,
  passthroughArgs: readonly string[] = [],
): void {
  program
    .command("as")
    .usage("<profile> [-w <workspace>] -- <harness> [native args...]")
    .description("Launch a supported harness with a profile (sugar over `cosplay run`)")
    .argument("<profile>", "Profile name")
    .option("-w, --workspace <workspace>", "Project alias or path (defaults to current directory)")
    .addHelpText(
      "after",
      [
        "",
        "Examples:",
        "  cosplay as coding -w allsight -- claude",
        "  cosplay as coding -- agy --model gemini-2.5-pro",
      ].join("\n"),
    )
    .action(async (profile: string, options: { workspace?: string }) => {
      const translated = translateAsToRunOptions({
        profile,
        workspace: options.workspace,
        passthroughArgs,
      });
      const result = await runSession({
        projectPath: translated.projectPath,
        profile: translated.profile,
        harness: translated.harness,
        nativeArgs: translated.nativeArgs,
      });
      process.exitCode = result.exitCode;
    });
}
