/** Deterministic, locale-independent ordering by UTF-16 code units (stable across machines). */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
