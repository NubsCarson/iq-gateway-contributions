import { createHash } from "node:crypto";

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

export function generateETag(content: string | Buffer | Uint8Array): string {
  return `"sha256-${createHash("sha256").update(content).digest("hex")}"`;
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
}

/** Split an If-None-Match header value on commas outside quoted entity-tags. */
function splitIfNoneMatch(header: string): string[] {
  const tags: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      const part = header.slice(start, i).trim();
      if (part) tags.push(part);
      start = i + 1;
    }
  }
  const tail = header.slice(start).trim();
  if (tail) tags.push(tail);
  return tags;
}

/** RFC 9110 weak comparison for If-None-Match (handles "*", lists, and W/ prefixes). */
export function matchesIfNoneMatch(
  header: string | null | undefined,
  etag: string,
): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const target = stripWeakPrefix(etag);
  for (const candidate of splitIfNoneMatch(trimmed)) {
    if (candidate === "*" || stripWeakPrefix(candidate) === target) {
      return true;
    }
  }
  return false;
}

export function notModifiedResponse(
  etag: string,
  cacheControl?: string,
): Response {
  const headers: Record<string, string> = {
    ETag: etag,
    ...(cacheControl ? { "Cache-Control": cacheControl } : {}),
  };
  return new Response(null, { status: 304, headers });
}
