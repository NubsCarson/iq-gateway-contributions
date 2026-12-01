import { createHash } from "node:crypto";

export const WAYFINDER_EXPOSE_HEADERS = [
  "X-IQ-Digest",
  "X-IQ-Resolved-Id",
  "X-IQ-Verified",
  "X-IQ-Slot",
  "X-IQ-Resolved-TTL",
] as const;

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function buildWayfinderHeaders(opts: {
  body: Buffer | Uint8Array | string;
  resolvedId: string;
  slot?: number | null;
  resolvedTtlSeconds?: number | null;
  verified?: boolean;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "X-IQ-Digest": `sha256=${sha256Hex(opts.body)}`,
    "X-IQ-Resolved-Id": opts.resolvedId,
    "X-IQ-Verified": opts.verified === false ? "false" : "true",
  };
  if (typeof opts.slot === "number" && Number.isSafeInteger(opts.slot) && opts.slot >= 0) {
    headers["X-IQ-Slot"] = String(opts.slot);
  }
  if (typeof opts.resolvedTtlSeconds === "number" && Number.isFinite(opts.resolvedTtlSeconds) && opts.resolvedTtlSeconds > 0) {
    headers["X-IQ-Resolved-TTL"] = String(Math.round(opts.resolvedTtlSeconds));
  }
  return headers;
}
