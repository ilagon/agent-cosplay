import { describe, expect, test } from "bun:test";
import { constants as osConstants } from "node:os";
import { signalToExitCode } from "../../src/types.ts";

describe("signalToExitCode", () => {
  test("follows the 128 + signal-number shell convention for common signals", () => {
    expect(signalToExitCode("SIGHUP")).toBe(129);
    expect(signalToExitCode("SIGINT")).toBe(130);
    expect(signalToExitCode("SIGKILL")).toBe(137);
    expect(signalToExitCode("SIGTERM")).toBe(143);
    expect(signalToExitCode(9)).toBe(137);
  });

  test("maps crash signals to their real numbers instead of SIGHUP's 129", () => {
    // Host numbers win (e.g. SIGABRT is 22 on Windows); POSIX numbers fill in missing ones.
    const posix: Record<string, number> = { SIGSEGV: 11, SIGABRT: 6, SIGPIPE: 13 };
    const host = osConstants.signals as Readonly<Record<string, number | undefined>>;
    for (const [name, posixNumber] of Object.entries(posix)) {
      const code = signalToExitCode(name);
      expect(code).toBe(128 + (host[name] ?? posixNumber));
      expect(code).not.toBe(129);
    }
  });

  test("uses the host's number for platform-specific signals", () => {
    const usr1 = osConstants.signals.SIGUSR1;
    if (usr1 !== undefined) {
      expect(signalToExitCode("SIGUSR1")).toBe(128 + usr1);
    }
  });

  test("returns a generic failure for an unknown signal name", () => {
    expect(signalToExitCode("SIGBOGUS")).toBe(1);
  });
});
