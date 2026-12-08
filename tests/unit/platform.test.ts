import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import {
  getEnvValue,
  isUncPath,
  isWindowsDrivePath,
  normalizePathForComparison,
  pathsEqual,
  resolveHomeDir,
  shellQuoteForDisplay,
} from "../../src/config/platform.ts";

describe("getEnvValue", () => {
  test("performs case-insensitive lookup on Windows for well-known and arbitrary keys", () => {
    const env = {
      Path: "C:\\Windows\\System32;C:\\Tools",
      PathExt: ".COM;.EXE;.BAT;.CMD",
      UserProfile: "C:\\Users\\Alice",
      LocalAppData: "C:\\Users\\Alice\\AppData\\Local",
      AppData: "C:\\Users\\Alice\\AppData\\Roaming",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      SystemRoot: "C:\\Windows",
    };

    expect(getEnvValue(env, "PATH", "win32")).toBe("C:\\Windows\\System32;C:\\Tools");
    expect(getEnvValue(env, "PATHEXT", "win32")).toBe(".COM;.EXE;.BAT;.CMD");
    expect(getEnvValue(env, "USERPROFILE", "win32")).toBe("C:\\Users\\Alice");
    expect(getEnvValue(env, "LOCALAPPDATA", "win32")).toBe("C:\\Users\\Alice\\AppData\\Local");
    expect(getEnvValue(env, "APPDATA", "win32")).toBe("C:\\Users\\Alice\\AppData\\Roaming");
    expect(getEnvValue(env, "COMSPEC", "win32")).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(getEnvValue(env, "SYSTEMROOT", "win32")).toBe("C:\\Windows");
  });

  test("prefers exact key match on Windows when multiple casings exist and ignores undefined exact key", () => {
    expect(
      getEnvValue({ Path: "C:\\Lower", PATH: "C:\\Exact" }, "PATH", "win32"),
    ).toBe("C:\\Exact");
    expect(
      getEnvValue({ PATH: undefined, Path: "C:\\Fallback" }, "PATH", "win32"),
    ).toBe("C:\\Fallback");
    expect(
      getEnvValue({ Path: "" }, "PATH", "win32"),
    ).toBe("");
  });

  test("performs exact case-sensitive lookup on POSIX", () => {
    const env = {
      Path: "/wrong/case",
      PATH: "/usr/local/bin:/usr/bin",
      Home: "/wrong/home",
    };

    expect(getEnvValue(env, "PATH", "linux")).toBe("/usr/local/bin:/usr/bin");
    expect(getEnvValue(env, "HOME", "linux")).toBeUndefined();
    expect(getEnvValue({ Path: "/only-mixed" }, "PATH", "darwin")).toBeUndefined();
  });
});

describe("resolveHomeDir", () => {
  test("prefers USERPROFILE over HOME over os.homedir() on Windows (case-insensitive)", () => {
    expect(
      resolveHomeDir(
        { UserProfile: "C:\\Users\\Alice", HOME: "/c/Users/GitBash" },
        "win32",
      ),
    ).toBe("C:\\Users\\Alice");

    expect(
      resolveHomeDir(
        { USERPROFILE: "   ", home: "C:\\Users\\FallbackHome" },
        "win32",
      ),
    ).toBe("C:\\Users\\FallbackHome");

    expect(resolveHomeDir({}, "win32")).toBe(homedir());
  });

  test("prefers HOME over os.homedir() on POSIX and ignores USERPROFILE", () => {
    expect(
      resolveHomeDir(
        { USERPROFILE: "C:\\Users\\Alice", HOME: "/home/alice" },
        "linux",
      ),
    ).toBe("/home/alice");

    expect(
      resolveHomeDir({ USERPROFILE: "C:\\Users\\Alice" }, "darwin"),
    ).toBe(homedir());

    expect(resolveHomeDir({ HOME: "   " }, "linux")).toBe(homedir());
  });
});

describe("Windows drive and UNC path recognition", () => {
  test("recognizes Windows drive-letter paths including drive-relative forms", () => {
    for (const sample of ["C:\\Users\\alice", "c:/Users/alice", "C:relative", "D:.", "Z:"]) {
      expect(isWindowsDrivePath(sample)).toBe(true);
    }

    for (const nonDrive of ["allsight", "/tmp/app", "https://example.com", "git@github.com:org/repo", "1:foo"]) {
      expect(isWindowsDrivePath(nonDrive)).toBe(false);
    }
  });

  test("recognizes UNC paths", () => {
    for (const unc of ["\\\\server\\share", "\\\\server\\share\\repo", "//server/share/repo"]) {
      expect(isUncPath(unc)).toBe(true);
    }

    for (const nonUnc of ["/tmp/app", "\\relative", "\\\\", "//", "https://server/share", "allsight"]) {
      expect(isUncPath(nonUnc)).toBe(false);
    }
  });
});

describe("normalizePathForComparison and pathsEqual", () => {
  test("normalizes case, separators, and trailing slashes on Windows", () => {
    expect(
      pathsEqual("C:\\Users\\Alice\\Repo\\", "c:/users/alice/repo", "win32"),
    ).toBe(true);
    expect(
      pathsEqual("C:\\Users\\Alice\\Repo", "C:\\Users\\Alice\\Other", "win32"),
    ).toBe(false);
    expect(normalizePathForComparison("C:\\", "win32")).toBe("c:\\");
    expect(normalizePathForComparison("C:/", "win32")).toBe("c:\\");
    expect(normalizePathForComparison("\\\\Server\\Share\\Dir\\", "win32")).toBe(
      "\\\\server\\share\\dir",
    );
  });

  test("preserves exact case on POSIX while normalizing redundant separators", () => {
    expect(pathsEqual("/Users/Alice/Repo/", "/Users/Alice/Repo", "linux")).toBe(true);
    expect(pathsEqual("/Users/Alice/Repo", "/users/alice/repo", "linux")).toBe(false);
    expect(pathsEqual("/Users/Alice/Repo", "/users/alice/repo", "darwin")).toBe(false);
    expect(normalizePathForComparison("/", "linux")).toBe("/");
  });
});

describe("shellQuoteForDisplay", () => {
  test("preserves Windows backslashes without doubling them", () => {
    expect(shellQuoteForDisplay("C:\\Users\\alice\\skills\\tdd", "win32")).toBe(
      "C:\\Users\\alice\\skills\\tdd",
    );
    expect(shellQuoteForDisplay("C:\\Users\\alice\\My Skills\\tdd", "win32")).toBe(
      '"C:\\Users\\alice\\My Skills\\tdd"',
    );
  });

  test("quotes POSIX paths with spaces or special characters safely", () => {
    expect(shellQuoteForDisplay("/home/alice/skills/tdd", "linux")).toBe(
      "/home/alice/skills/tdd",
    );
    expect(shellQuoteForDisplay("/home/alice/my skills/tdd", "linux")).toBe(
      '"/home/alice/my skills/tdd"',
    );
  });
});
