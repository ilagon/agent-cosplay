import type { HarnessAdapter } from "./adapter.ts";
import { AntigravityAdapter } from "./agy.ts";
import { ClaudeCodeAdapter } from "./claude.ts";
import { FakeHarnessAdapter, isFakeHarnessAvailable } from "./fake.ts";

const ADAPTERS: ReadonlyMap<string, () => HarnessAdapter> = new Map<string, () => HarnessAdapter>([
  ["claude", () => new ClaudeCodeAdapter()],
  ["agy", () => new AntigravityAdapter()],
  // Test-only harness: registered only when running from source (absent from compiled binaries).
  ...(isFakeHarnessAvailable()
    ? [["fake", () => new FakeHarnessAdapter()] as const]
    : []),
]);

export function isSupportedHarnessId(
  harnessId: string,
  options?: { includeFake?: boolean },
): boolean {
  return getSupportedHarnessIds(options).includes(harnessId);
}

export function getHarnessAdapter(harnessId: string): HarnessAdapter {
  const factory = ADAPTERS.get(harnessId);
  if (!factory) {
    const known = Array.from(ADAPTERS.keys()).join(", ");
    throw new Error(`Unknown harness "${harnessId}". Available harnesses: ${known}`);
  }
  return factory();
}

export function getSupportedHarnessIds(options?: { includeFake?: boolean }): string[] {
  const includeFake = options?.includeFake ?? false;
  return Array.from(ADAPTERS.keys()).filter((id) => includeFake || id !== "fake");
}

export function listHarnessAdapters(options?: { includeFake?: boolean }): HarnessAdapter[] {
  return getSupportedHarnessIds(options).map((id) => getHarnessAdapter(id));
}
