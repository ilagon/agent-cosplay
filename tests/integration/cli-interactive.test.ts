import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_ENTRY = resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "cosplay-launcher-int-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdin?: "ignore" | "pipe" } = {},
) {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === "pipe" ? new TextEncoder().encode("") : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("bare cosplay CLI in non-TTY and root options", () => {
  test("AC13: bare `cosplay` in non-TTY prints usage to stderr and exits nonzero without waiting for input", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const xdgDataHome = join(root, "xdg-data");
    await mkdir(homeDir, { recursive: true });
    await mkdir(xdgDataHome, { recursive: true });

    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: homeDir,
      XDG_DATA_HOME: xdgDataHome,
    };

    const start = Date.now();
    const res = await runCli([], { env, stdin: "pipe" });
    const elapsedMs = Date.now() - start;

    expect(res.exitCode).toBe(1);
    expect(elapsedMs).toBeLessThan(5000);
    expect(res.stderr).toContain("Usage: cosplay");
    expect(res.stderr).toContain("run");
    expect(res.stderr).toContain("as");
    expect(await stat(join(homeDir, ".cosplay")).then(() => true).catch(() => false)).toBe(false);
  });

  test("--help and --version exit 0, unknown subcommand and bare `cosplay -- --foo` exit nonzero", async () => {
    const helpRes = await runCli(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Usage: cosplay");

    const verRes = await runCli(["--version"]);
    expect(verRes.exitCode).toBe(0);
    expect(verRes.stdout.trim()).toBe("0.1.0");

    const bogusRes = await runCli(["nonexistent-subcommand"]);
    expect(bogusRes.exitCode).not.toBe(0);

    const passthroughRes = await runCli(["--", "--foo"]);
    expect(passthroughRes.exitCode).not.toBe(0);
  });
});
