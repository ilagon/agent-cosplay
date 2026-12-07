import { describe, expect, test } from "bun:test";
import { translateAsToRunOptions } from "../../src/commands/as.ts";

describe("translateAsToRunOptions", () => {
  test("translates `as <profile> -w <workspace> -- <harness> [args...]` to run options", () => {
    const result = translateAsToRunOptions({
      profile: "coding",
      workspace: "allsight",
      passthroughArgs: ["claude", "--model", "sonnet"],
    });

    expect(result).toEqual({
      projectPath: "allsight",
      profile: "coding",
      harness: "claude",
      nativeArgs: ["--model", "sonnet"],
    });
  });

  test("defaults workspace to '.' when -w is omitted", () => {
    const result = translateAsToRunOptions({
      profile: "coding",
      passthroughArgs: ["agy", "-p", "hello"],
    });

    expect(result).toEqual({
      projectPath: ".",
      profile: "coding",
      harness: "agy",
      nativeArgs: ["-p", "hello"],
    });
  });

  test("rejects missing harness token after '--'", () => {
    expect(() =>
      translateAsToRunOptions({
        profile: "coding",
        workspace: "allsight",
        passthroughArgs: [],
      }),
    ).toThrow(/harness/i);
  });

  test("rejects arbitrary binaries, test-only 'fake' harness, and non-harness tokens after '--'", () => {
    for (const token of ["bash", "/bin/sh", "/usr/local/bin/claude", "./evil", "--flag", "fake", ""]) {
      expect(() =>
        translateAsToRunOptions({
          profile: "coding",
          workspace: "allsight",
          passthroughArgs: [token, "-c", "echo pwned"],
        }),
      ).toThrow(/unsupported harness/i);
    }
  });

  test("rejects blank profile or blank -w workspace", () => {
    expect(() =>
      translateAsToRunOptions({
        profile: "   ",
        passthroughArgs: ["claude"],
      }),
    ).toThrow(/profile/i);

    expect(() =>
      translateAsToRunOptions({
        profile: "coding",
        workspace: "   ",
        passthroughArgs: ["claude"],
      }),
    ).toThrow(/workspace/i);
  });
});
