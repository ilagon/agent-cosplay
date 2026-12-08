import { createHash } from "node:crypto";

export function sha256Text(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function sha256Buffer(buf: Uint8Array): string {
  return `sha256:${createHash("sha256").update(buf).digest("hex")}`;
}
