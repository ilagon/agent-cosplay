import type { HarnessAdapter } from "./adapter.ts";
import { FakeHarnessAdapter } from "./fake.ts";

const ADAPTERS: ReadonlyMap<string, () => HarnessAdapter> = new Map([
  ["fake", () => new FakeHarnessAdapter()],
]);

export function getHarnessAdapter(harnessId: string): HarnessAdapter {
  const factory = ADAPTERS.get(harnessId);
  if (!factory) {
    const known = Array.from(ADAPTERS.keys()).join(", ");
    throw new Error(`Unknown harness "${harnessId}". Available harnesses: ${known}`);
  }
  return factory();
}
