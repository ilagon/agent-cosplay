import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { scanSkillEntries, type ScannedSkillEntry } from "./validate.ts";

export async function computeDigestForScannedEntries(
  entries: readonly ScannedSkillEntry[],
): Promise<string> {
  const hash = createHash("sha256");

  for (const entry of entries) {
    if (entry.kind === "dir") {
      hash.update(`dir\0${entry.relPath}\0\n`, "utf8");
    } else if (entry.kind === "symlink") {
      hash.update(`symlink\0${entry.relPath}\0${entry.linkTarget}\0\n`, "utf8");
    } else {
      const content = await readFile(entry.absPath);
      const execFlag = entry.executable ? "1" : "0";
      hash.update(`file\0${entry.relPath}\0${execFlag}\0${content.byteLength}\0`, "utf8");
      hash.update(content);
      hash.update("\n", "utf8");
    }
  }

  return `sha256:${hash.digest("hex")}`;
}

export async function computeSkillDirectoryDigest(rootDir: string): Promise<string> {
  const { entries } = await scanSkillEntries(rootDir);
  return computeDigestForScannedEntries(entries);
}
