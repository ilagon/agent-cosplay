import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { pathsEqual } from "../../src/config/platform.ts";
import { formatPlatformDisplayName } from "../../src/harnesses/adapter.ts";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  createExecutableShim,
  makeTempDirWithCleanup,
  runCliSubprocess,
} from "../helpers/process.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-adapters-inspect-doctor-"): Promise<string> {
  return makeTempDirWithCleanup(tempDirs, prefix);
}

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return runCliSubprocess(args, options);
}

async function createFakeVersionShim(
  binDir: string,
  binaryName: "claude" | "agy",
  versionOutput: string,
): Promise<string> {
  const shim = await createExecutableShim({
    dir: binDir,
    name: binaryName,
    scriptContent: [
      "const args = process.argv.slice(2);",
      'if (args.length === 1 && args[0] === "--version") {',
      `  process.stdout.write(${JSON.stringify(`${versionOutput}\n`)});`,
      "  process.exit(0);",
      "}",
      "process.exit(0);",
      "",
    ].join("\n"),
  });
  return shim.executablePath;
}

async function createSkillDir(baseDir: string, name: string): Promise<string> {
  const dir = join(baseDir, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Cross-ticket test skill ${name}\n---\n\n# ${name}\n`,
    "utf8",
  );
  return dir;
}

async function snapshotTree(rootDir: string): Promise<string[]> {
  const entries: string[] = [];
  async function walk(dir: string): Promise<void> {
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw err;
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const fullPath = join(dir, item.name);
      const info = await lstat(fullPath);
      const rel = relative(rootDir, fullPath);
      entries.push(
        `${rel}|${info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f"}|${info.size}|${info.mtimeMs}`,
      );
      if (item.isDirectory()) {
        await walk(fullPath);
      }
    }
  }
  await walk(rootDir);
  return entries;
}

async function setupWorkspace() {
  const root = await makeTempDir();
  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const binDir = join(root, "bin");
  const projectDir = join(root, "workspace-app");
  const skillSrcRoot = join(root, "skill-sources");

  await mkdir(homeDir, { recursive: true });
  await mkdir(xdgDataHome, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "AGENTS.md"), "# Native project instructions\n", "utf8");
  await writeFile(join(projectDir, "CLAUDE.md"), "# Native Claude instructions\n", "utf8");

  const claudeShim = await createFakeVersionShim(binDir, "claude", "2.1.337 (Claude Code)");
  const agyShim = await createFakeVersionShim(binDir, "agy", "1.5.25");

  const secretAnthropic = "sk-ant-cross-ticket-secret-991122";
  const secretGemini = "AIzaSyCrossTicketSecretKey991122";
  const secretGithub = "ghp_crossTicketSecretToken1234567890";

  const env = buildIsolatedEnv({
    PATH: binDir,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_DATA_HOME: xdgDataHome,
    ANTHROPIC_API_KEY: secretAnthropic,
    GEMINI_API_KEY: secretGemini,
    GITHUB_TOKEN: secretGithub,
  });

  expect((await runCli(["init"], { env })).exitCode).toBe(0);
  expect((await runCli(["profile", "create", "coding"], { env })).exitCode).toBe(0);
  expect(
    (await runCli(["project", "add", projectDir, "--name", "app", "-p", "coding"], { env }))
      .exitCode,
  ).toBe(0);

  const skillDir = await createSkillDir(skillSrcRoot, "review-code");
  expect((await runCli(["skill", "import", skillDir], { env })).exitCode).toBe(0);
  expect((await runCli(["skill", "enable", "local/review-code", "-p", "coding"], { env })).exitCode).toBe(
    0,
  );

  // Add a suppressible ambient skill under ~/.agents/skills (agy suppresses this, claude ignores it)
  await createSkillDir(join(homeDir, ".agents", "skills"), "ambient-suppressible");

  return {
    root,
    homeDir,
    xdgDataHome,
    binDir,
    projectDir,
    projectRealPath: await realpath(projectDir),
    claudeShim,
    agyShim,
    env,
    secrets: [secretAnthropic, secretGemini, secretGithub],
  };
}

describe("cross-ticket integration: claude + agy adapters with harness list, inspect, and doctor", () => {
  test("cosplay harness list --json lists both claude and agy (installed and missing) and excludes fake", async () => {
    const ws = await setupWorkspace();

    const installedRes = await runCli(["harness", "list", "--json"], { env: ws.env });
    expect(installedRes.exitCode).toBe(0);
    expect(installedRes.stderr).toBe("");

    const installed = JSON.parse(installedRes.stdout) as Array<{
      id: string;
      displayName: string;
      adapterVersion: string;
      installed: boolean;
      version: string | null;
      executable: string | null;
      strictIsolation: boolean;
      platformVerification: { platform: string; status: string; warning?: string } | null;
      warning: string | null;
      notes: string | null;
    }>;

    const expectedVerified = process.platform === "darwin" || process.platform === "win32";
    const osLabel = formatPlatformDisplayName();

    expect(installed.map((h) => h.id)).toEqual(["claude", "agy"]);
    const claudeItem = installed.find((h) => h.id === "claude");
    expect(claudeItem).toBeDefined();
    expect(claudeItem?.displayName).toBe("Claude Code");
    expect(claudeItem?.adapterVersion).toBe("0.1.0");
    expect(claudeItem?.installed).toBe(true);
    expect(claudeItem?.version).toBe("2.1.337");
    expect(pathsEqual(claudeItem!.executable!, ws.claudeShim)).toBe(true);
    expect(claudeItem?.strictIsolation).toBe(true);
    expect(claudeItem?.platformVerification?.status).toBe(
      expectedVerified ? "verified" : "unverified",
    );
    expect(claudeItem?.notes).toEqual(expect.any(String));

    const agyItem = installed.find((h) => h.id === "agy");
    expect(agyItem).toBeDefined();
    expect(agyItem?.displayName).toBe("Antigravity CLI");
    expect(agyItem?.adapterVersion).toBe("0.1.0");
    expect(agyItem?.installed).toBe(true);
    expect(agyItem?.version).toBe("1.5.25");
    expect(pathsEqual(agyItem!.executable!, ws.agyShim)).toBe(true);
    expect(agyItem?.strictIsolation).toBe(true);
    expect(agyItem?.platformVerification?.status).toBe(
      expectedVerified ? "verified" : "unverified",
    );
    expect(agyItem?.notes).toEqual(expect.any(String));

    if (!expectedVerified) {
      expect(claudeItem?.warning).toContain(`unverified on ${osLabel}`);
      expect(agyItem?.warning).toContain(`unverified on ${osLabel}`);
    } else {
      expect(claudeItem?.warning).toBeNull();
      expect(agyItem?.warning).toBeNull();
    }

    const emptyBin = join(ws.root, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    const missingRes = await runCli(["harness", "list", "--json"], {
      env: { ...ws.env, PATH: emptyBin },
    });
    expect(missingRes.exitCode).toBe(0);
    const missing = JSON.parse(missingRes.stdout) as Array<{
      id: string;
      installed: boolean;
      version: string | null;
      executable: string | null;
      strictIsolation: boolean;
    }>;
    expect(missing.map((h) => h.id)).toEqual(["claude", "agy"]);
    for (const item of missing) {
      expect(item.installed).toBe(false);
      expect(item.version).toBeNull();
      expect(item.executable).toBeNull();
      expect(item.strictIsolation).toBe(false);
    }
  }, 20_000);

  test("cosplay inspect supports -H claude and -H agy with zero writes, secret redaction, ambient sources, and reserved flag diagnostics", async () => {
    const ws = await setupWorkspace();
    const argSecret = "super-secret-inline-arg-token-7788";

    const snapshotBefore = await snapshotTree(ws.root);

    // 1. Healthy inspect with -H claude
    const claudeRes = await runCli(
      ["inspect", "app", "-H", "claude", "--json", "--", "--model", "sonnet", "--api-key", argSecret],
      { env: ws.env },
    );
    expect(claudeRes.exitCode).toBe(0);
    expect(claudeRes.stderr).toBe("");
    for (const secret of [...ws.secrets, argSecret]) {
      expect(claudeRes.stdout).not.toContain(secret);
    }
    const claudeJson = JSON.parse(claudeRes.stdout);
    expect(claudeJson.readyToLaunch).toBe(true);
    expect(claudeJson.project.realPath).toBe(ws.projectRealPath);
    expect(claudeJson.harness.id).toBe("claude");
    expect(claudeJson.harness.displayName).toBe("Claude Code");
    expect(claudeJson.harness.installed).toBe(true);
    expect(claudeJson.harness.installation.version).toBe("2.1.337");
    expect(claudeJson.harness.isolationStatus).toBe("supported");
    expect(claudeJson.ambientSources.length).toBeGreaterThan(0);
    expect(claudeJson.nativeArgs).toEqual(["--model", "sonnet", "--api-key", "[REDACTED]"]);
    const expectedInspectVerified =
      process.platform === "darwin" || process.platform === "win32";
    if (!expectedInspectVerified) {
      expect(claudeJson.harness.platformVerification.status).toBe("unverified");
      expect(
        claudeJson.diagnostics.some(
          (d: { code: string; severity: string; message: string }) =>
            d.code === "HARNESS_PLATFORM_UNVERIFIED" &&
            d.severity === "warning" &&
            d.message.includes(`unverified on ${formatPlatformDisplayName()}`),
        ),
      ).toBe(true);
    } else {
      expect(claudeJson.harness.platformVerification.status).toBe("verified");
      expect(
        claudeJson.diagnostics.some(
          (d: { code: string }) => d.code === "HARNESS_PLATFORM_UNVERIFIED",
        ),
      ).toBe(false);
    }

    // 2. Reserved flag diagnostic with -H claude
    const claudeReservedRes = await runCli(
      ["inspect", "app", "-H", "claude", "--json", "--", "--setting-sources", "user"],
      { env: ws.env },
    );
    expect(claudeReservedRes.exitCode).toBe(0);
    const claudeReservedJson = JSON.parse(claudeReservedRes.stdout);
    expect(claudeReservedJson.readyToLaunch).toBe(false);
    expect(
      claudeReservedJson.diagnostics.some(
        (d: { code: string; severity: string }) =>
          d.code === "CLAUDE_RESERVED_FLAG" && d.severity === "error",
      ),
    ).toBe(true);

    // 3. Healthy inspect with -H agy (suppressible ~/.agents/skills reported cleanly)
    const agyRes = await runCli(
      ["inspect", "app", "-H", "agy", "--json", "--", "--model", "gemini-2.5-pro", "--token", argSecret],
      { env: ws.env },
    );
    expect(agyRes.exitCode).toBe(0);
    expect(agyRes.stderr).toBe("");
    for (const secret of [...ws.secrets, argSecret]) {
      expect(agyRes.stdout).not.toContain(secret);
    }
    const agyJson = JSON.parse(agyRes.stdout);
    expect(agyJson.readyToLaunch).toBe(true);
    expect(agyJson.harness.id).toBe("agy");
    expect(agyJson.harness.displayName).toBe("Antigravity CLI");
    expect(agyJson.harness.installed).toBe(true);
    expect(agyJson.harness.installation.version).toBe("1.5.25");
    expect(agyJson.harness.isolationStatus).toBe("supported");
    expect(
      agyJson.ambientSources.some(
        (s: { status: string; entries?: string[] }) =>
          s.status === "suppressed" && s.entries?.includes("ambient-suppressible"),
      ),
    ).toBe(true);
    expect(agyJson.nativeArgs).toEqual(["--model", "gemini-2.5-pro", "--token", "[REDACTED]"]);

    // 4. Reserved double-dash short flag diagnostic with -H agy
    const agyReservedRes = await runCli(
      ["inspect", "app", "-H", "agy", "--json", "--", "--c"],
      { env: ws.env },
    );
    expect(agyReservedRes.exitCode).toBe(0);
    const agyReservedJson = JSON.parse(agyReservedRes.stdout);
    expect(agyReservedJson.readyToLaunch).toBe(false);
    expect(
      agyReservedJson.diagnostics.some(
        (d: { code: string; severity: string }) =>
          d.code === "AGY_RESERVED_FLAG" && d.severity === "error",
      ),
    ).toBe(true);

    // Verify ZERO writes across all 4 inspect invocations
    const snapshotAfterHealthy = await snapshotTree(ws.root);
    expect(snapshotAfterHealthy).toEqual(snapshotBefore);

    // 5. Blocking ambient source for -H agy makes readyToLaunch=false with zero writes
    await createSkillDir(join(ws.homeDir, ".gemini", "skills"), "unmanaged-leak");
    const snapshotBeforeBlocked = await snapshotTree(ws.root);

    const agyBlockedRes = await runCli(["inspect", "app", "-H", "agy", "--json"], {
      env: ws.env,
    });
    expect(agyBlockedRes.exitCode).toBe(0);
    const agyBlockedJson = JSON.parse(agyBlockedRes.stdout);
    expect(agyBlockedJson.readyToLaunch).toBe(false);
    expect(
      agyBlockedJson.ambientSources.some(
        (s: { status: string; entries?: string[] }) =>
          s.status === "blocking" && s.entries?.includes("unmanaged-leak"),
      ),
    ).toBe(true);
    expect(
      agyBlockedJson.diagnostics.some(
        (d: { severity: string }) => d.severity === "error",
      ),
    ).toBe(true);

    const snapshotAfterBlocked = await snapshotTree(ws.root);
    expect(snapshotAfterBlocked).toEqual(snapshotBeforeBlocked);
  }, 20_000);

  test("cosplay doctor --json evaluates both claude and agy, exits 0 when healthy, and exits nonzero on blocking ambient sources", async () => {
    const ws = await setupWorkspace();

    // 1. Healthy baseline with both claude and agy shims installed
    const healthyRes = await runCli(["doctor", "--json"], { env: ws.env });
    expect(healthyRes.exitCode).toBe(0);
    expect(healthyRes.stderr).toBe("");
    for (const secret of ws.secrets) {
      expect(healthyRes.stdout).not.toContain(secret);
    }

    const healthy = JSON.parse(healthyRes.stdout);
    expect(healthy.ok).toBe(true);
    expect(healthy.exitCode).toBe(0);
    expect(healthy.summary.errors).toBe(0);
    expect(healthy.harnesses.map((h: { id: string }) => h.id)).toEqual(["claude", "agy"]);

    const claudeCheck = healthy.harnesses.find((h: { id: string }) => h.id === "claude");
    const agyCheck = healthy.harnesses.find((h: { id: string }) => h.id === "agy");
    expect(claudeCheck.installed).toBe(true);
    expect(claudeCheck.isolationStatus).toBe("supported");
    expect(claudeCheck.ambientSources.length).toBeGreaterThan(0);
    expect(agyCheck.installed).toBe(true);
    expect(agyCheck.isolationStatus).toBe("supported");
    expect(
      agyCheck.ambientSources.some(
        (s: { status: string; entries?: string[] }) =>
          s.status === "suppressed" && s.entries?.includes("ambient-suppressible"),
      ),
    ).toBe(true);
    const expectedDoctorVerified =
      process.platform === "darwin" || process.platform === "win32";
    if (!expectedDoctorVerified) {
      const osLabel = formatPlatformDisplayName();
      expect(claudeCheck.platformVerification.status).toBe("unverified");
      expect(agyCheck.platformVerification.status).toBe("unverified");
      expect(
        healthy.diagnostics.some(
          (d: { code: string; severity: string; subject?: string; message: string }) =>
            d.code === "HARNESS_PLATFORM_UNVERIFIED" &&
            d.severity === "warning" &&
            d.subject === "claude" &&
            d.message.includes(`unverified on ${osLabel}`),
        ),
      ).toBe(true);
      expect(
        healthy.diagnostics.some(
          (d: { code: string; severity: string; subject?: string; message: string }) =>
            d.code === "HARNESS_PLATFORM_UNVERIFIED" &&
            d.severity === "warning" &&
            d.subject === "agy" &&
            d.message.includes(`unverified on ${osLabel}`),
        ),
      ).toBe(true);
    } else {
      expect(claudeCheck.platformVerification.status).toBe("verified");
      expect(agyCheck.platformVerification.status).toBe("verified");
      expect(
        healthy.diagnostics.some(
          (d: { code: string }) => d.code === "HARNESS_PLATFORM_UNVERIFIED",
        ),
      ).toBe(false);
    }

    // 2. Introduce a blocking ambient source for agy (~/.gemini/skills) -> nonzero exit code
    const blockingAgySkillDir = await createSkillDir(
      join(ws.homeDir, ".gemini", "skills"),
      "rogue-global-skill",
    );
    const blockedAgyRes = await runCli(["doctor", "--json"], { env: ws.env });
    expect(blockedAgyRes.exitCode).toBe(1);
    for (const secret of ws.secrets) {
      expect(blockedAgyRes.stdout).not.toContain(secret);
    }

    const blockedAgy = JSON.parse(blockedAgyRes.stdout);
    expect(blockedAgy.ok).toBe(false);
    expect(blockedAgy.exitCode).toBe(1);
    expect(blockedAgy.summary.errors).toBeGreaterThan(0);
    expect(
      blockedAgy.diagnostics.some(
        (d: { code: string; severity: string; subject?: string }) =>
          d.code === "AMBIENT_SOURCE_BLOCKING" && d.severity === "error" && d.subject === "agy",
      ),
    ).toBe(true);

    // 3. Remove blocking agy source -> returns to healthy exit 0
    await rm(blockingAgySkillDir, { recursive: true, force: true });
    const recoveredRes = await runCli(["doctor", "--json"], { env: ws.env });
    expect(recoveredRes.exitCode).toBe(0);
    const recovered = JSON.parse(recoveredRes.stdout);
    expect(recovered.ok).toBe(true);
    expect(recovered.summary.errors).toBe(0);

    // 4. Introduce a blocking ambient source for claude (Orca env plugin with skills/) -> nonzero exit code
    const badOrcaPlugin = join(ws.root, "bad-orca-plugin");
    await createSkillDir(join(badOrcaPlugin, "skills"), "leaked-orca-skill");
    const blockedClaudeRes = await runCli(["doctor", "--json"], {
      env: { ...ws.env, ORCA_CLAUDE_HOOK_PLUGIN_DIR: badOrcaPlugin },
    });
    expect(blockedClaudeRes.exitCode).toBe(1);
    const blockedClaude = JSON.parse(blockedClaudeRes.stdout);
    expect(blockedClaude.ok).toBe(false);
    expect(
      blockedClaude.diagnostics.some(
        (d: { code: string; severity: string; subject?: string }) =>
          d.code === "AMBIENT_SOURCE_BLOCKING" && d.severity === "error" && d.subject === "claude",
      ),
    ).toBe(true);
  }, 20_000);
});
