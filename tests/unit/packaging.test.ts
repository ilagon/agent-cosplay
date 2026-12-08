import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildIsolatedEnv,
  cleanupTempDirs,
  getWindowsShortPath,
  makeTempDirWithCleanup,
  REPO_ROOT,
  runSubprocess,
} from "../helpers/process.ts";

interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  type?: string;
  engines?: Record<string, string>;
  bin?: Record<string, string>;
  files?: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const tempDirs: string[] = [];

afterEach(async () => {
  await cleanupTempDirs(tempDirs);
});

async function readManifest(): Promise<PackageManifest> {
  const raw = await readFile(join(REPO_ROOT, "package.json"), "utf8");
  return JSON.parse(raw) as PackageManifest;
}

describe("package manifest dual-distribution contract", () => {
  test("declares Node >=20 engine, bundled Node CLI bin, files whitelist, prepack hook, and private=true", async () => {
    const pkg = await readManifest();

    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe("module");
    expect(pkg.engines?.node).toBe(">=20");
    expect(pkg.bin?.cosplay).toBe("./dist/cli.mjs");
    expect(pkg.files).toBeDefined();
    expect(pkg.files).toContain("dist/cli.mjs");
    expect(pkg.scripts?.["build:node"]).toBeDefined();
    expect(pkg.scripts?.prepack).toContain("build:node");
  });

  test("declares Windows standalone compile targets and avoids POSIX-only inline env vars in scripts", async () => {
    const pkg = await readManifest();
    const scripts = pkg.scripts ?? {};

    expect(scripts["build:windows-x64"]).toContain("bun-windows-x64");
    expect(scripts["build:windows-x64"]).toContain(".exe");
    expect(scripts["build:windows-arm64"]).toContain("bun-windows-arm64");
    expect(scripts["build:windows-arm64"]).toContain(".exe");
    expect(scripts.build).toBeDefined();
    expect(scripts.build).not.toContain("--outfile dist/cosplay");
    expect(scripts["smoke:node"]).toBeDefined();
    expect(scripts["smoke:native"]).toBeDefined();

    // No script should rely on POSIX-only `VAR=value cmd` prefix syntax.
    for (const [name, command] of Object.entries(scripts)) {
      expect(command, `script "${name}" uses POSIX inline env syntax`).not.toMatch(
        /^[A-Z0-9_]+=\S+\s+/,
      );
    }
  });
});

describe("build script platform binary naming and Node ESM bundling", () => {
  test("resolves native binary filename with .exe on Windows and bare name on POSIX", async () => {
    const buildMod = (await import(pathToFileURL(join(REPO_ROOT, "scripts/build.mjs")).href)) as {
      resolveNativeBinaryFilename: (platform?: NodeJS.Platform) => string;
      resolveNativeBinaryOutfile: (rootDir: string, platform?: NodeJS.Platform) => string;
    };

    expect(buildMod.resolveNativeBinaryFilename("win32")).toBe("cosplay.exe");
    expect(buildMod.resolveNativeBinaryFilename("darwin")).toBe("cosplay");
    expect(buildMod.resolveNativeBinaryFilename("linux")).toBe("cosplay");

    expect(buildMod.resolveNativeBinaryOutfile("/repo", "win32")).toMatch(/dist[\\/]cosplay\.exe$/);
    expect(buildMod.resolveNativeBinaryOutfile("/repo", "linux")).toMatch(/dist[\\/]cosplay$/);
  });

  test("build:node produces a self-contained ESM CLI bundle with #!/usr/bin/env node shebang", async () => {
    const outDir = await makeTempDirWithCleanup(tempDirs, "cosplay-node-bundle-");
    const outFile = join(outDir, "cli.mjs");

    const buildRes = await runSubprocess(
      process.execPath,
      [join(REPO_ROOT, "scripts/build.mjs"), "node", "--outfile", outFile],
      {
        cwd: REPO_ROOT,
        env: buildIsolatedEnv(),
      },
    );
    expect(buildRes.exitCode, buildRes.stderr).toBe(0);

    const content = await readFile(outFile, "utf8");
    const firstLine = content.split(/\r?\n/, 1)[0];
    expect(firstLine).toBe("#!/usr/bin/env node");
    // Must not have a duplicate shebang on line 2.
    const secondLine = content.split(/\r?\n/, 2)[1] ?? "";
    expect(secondLine.startsWith("#!")).toBe(false);

    // Must not import any non-node:* external package specifiers.
    const externalImports = [
      ...content.matchAll(/^\s*import\b[^\n;]*\bfrom\s+["']([^"']+)["']/gm),
      ...content.matchAll(/^\s*import\s+["']([^"']+)["']/gm),
    ]
      .map((match) => match[1] ?? "")
      .filter((spec) => !spec.startsWith("node:") && !spec.startsWith(".") && !spec.startsWith("/"));
    expect(externalImports).toEqual([]);

    if (process.platform !== "win32") {
      const st = await stat(outFile);
      expect((st.mode & 0o111) !== 0).toBe(true);
    }
  }, 20_000);

  test("normalizeNodeShebang ensures exactly one #!/usr/bin/env node line", async () => {
    const buildMod = (await import(pathToFileURL(join(REPO_ROOT, "scripts/build.mjs")).href)) as {
      normalizeNodeShebang: (source: string) => string;
    };

    expect(buildMod.normalizeNodeShebang("console.log(1);\n")).toBe(
      "#!/usr/bin/env node\nconsole.log(1);\n",
    );
    expect(buildMod.normalizeNodeShebang("#!/usr/bin/env bun\nconsole.log(1);\n")).toBe(
      "#!/usr/bin/env node\nconsole.log(1);\n",
    );
    expect(
      buildMod.normalizeNodeShebang("#!/usr/bin/env node\n#!/usr/bin/env node\nconsole.log(1);\n"),
    ).toBe("#!/usr/bin/env node\nconsole.log(1);\n");
  });
});

describe("Node.js distribution smoke helper guards", () => {
  test("assertNoBunOnPath rejects directories containing bun binaries and accepts clean PATHs", async () => {
    const smokeMod = (await import(
      pathToFileURL(join(REPO_ROOT, "scripts/smoke-node-dist.mjs")).href
    )) as {
      assertNoBunOnPath: (pathValue: string, platform?: NodeJS.Platform) => void;
      validatePackedFiles: (files: readonly string[]) => void;
    };

    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-path-check-");
    const cleanDir = join(dir, "clean");
    const dirtyDir = join(dir, "dirty");
    await mkdir(cleanDir, { recursive: true });
    await mkdir(dirtyDir, { recursive: true });
    await writeFile(
      join(dirtyDir, process.platform === "win32" ? "bun.exe" : "bun"),
      "stub",
      "utf8",
    );

    expect(() => smokeMod.assertNoBunOnPath(cleanDir, process.platform)).not.toThrow();
    expect(() =>
      smokeMod.assertNoBunOnPath([cleanDir, dirtyDir].join(delimiter), process.platform),
    ).toThrow(/bun/i);

    expect(() =>
      smokeMod.validatePackedFiles([
        "package.json",
        "dist/cli.mjs",
        "README.md",
        "GLOSSARY.md",
        "docs/harness-compatibility.md",
      ]),
    ).not.toThrow();

    expect(() => smokeMod.validatePackedFiles(["package.json", "src/cli/index.ts"])).toThrow();
  });

  test("resolveRealPathSync and pathsMatch canonicalize Windows 8.3 short paths and handle OS casing", async () => {
    const smokeMod = (await import(
      pathToFileURL(join(REPO_ROOT, "scripts/smoke-node-dist.mjs")).href
    )) as {
      resolveRealPathSync: (targetPath: string) => string;
      pathsMatch: (a: string, b: string, platform?: NodeJS.Platform) => boolean;
    };

    expect(
      smokeMod.pathsMatch("C:\\Users\\Alice\\App", "c:/users/alice/app", "win32"),
    ).toBe(true);
    expect(smokeMod.pathsMatch("/tmp/App", "/tmp/app", "linux")).toBe(false);
    expect(smokeMod.pathsMatch("/tmp/App", "/tmp/App", "darwin")).toBe(true);

    const dir = await makeTempDirWithCleanup(tempDirs, "cosplay-shortpath-");
    const longDir = join(dir, "longrunneradminfolder");
    await mkdir(longDir, { recursive: true });
    const canonicalLong = await realpath(longDir);

    expect(smokeMod.pathsMatch(smokeMod.resolveRealPathSync(longDir), canonicalLong)).toBe(true);

    if (process.platform === "win32") {
      const shortDir = getWindowsShortPath(longDir);
      if (shortDir && shortDir.toLowerCase() !== canonicalLong.toLowerCase()) {
        const resolvedFromShort = smokeMod.resolveRealPathSync(shortDir);
        expect(smokeMod.pathsMatch(resolvedFromShort, canonicalLong, "win32")).toBe(true);
      }
    }
  });
});
