// Sanitized per-site _site.json policy parser and header applier.
// Strictly bounds size (<= 4,096 B), clamps cache TTL (<= 86,400 s), validates
// https:// CORS origins (adding Vary: Origin), sanitizes CSP against CRLF and
// dangerous/insecure schemes, and always enforces X-Content-Type-Options: nosniff.

import { isSafePath } from "./site-hosts";

export const MAX_SITE_POLICY_BYTES = 4096;
export const MAX_SITE_POLICY_MAX_AGE_SECS = 86400;
const MAX_CORS_ORIGINS = 32;
const MAX_CSP_LENGTH = 2048;

export interface SitePolicy {
  spaFallback?: boolean | string;
  corsOrigins?: string[];
  contentSecurityPolicy?: string;
  maxAgeSecs?: number;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7e]/;
const CSP_DIRECTIVE_NAME_RE = /^[a-z][a-z0-9-]*$/;
const DOTTED_HOST_PORT_RE = /^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+:(?:\d+|\*)(?:\/[^\s;,]*)?$/i;
const ALLOWED_CSP_SCHEMES = new Set(["https", "wss", "data", "blob", "mediastream"]);
const NO_DATA_URI_DIRECTIVES = new Set([
  "script-src",
  "script-src-elem",
  "script-src-attr",
  "object-src",
  "base-uri",
]);

function sanitizeSpaFallback(raw: unknown): boolean | string | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return undefined;
  if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    return undefined;
  }
  if (!isSafePath(trimmed)) return undefined;
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {}
  for (const candidate of [trimmed, decoded]) {
    const clean = candidate.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    if (clean === ".well-known" || clean.startsWith(".well-known/")) return undefined;
  }
  const normalized = trimmed.replace(/^\/+/, "");
  if (!normalized) return undefined;
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return undefined;
  return normalized;
}

function normalizeHttpsOrigin(raw: string): string | null {
  if (!raw || CONTROL_CHAR_RE.test(raw) || /\s/.test(raw)) return null;
  if (raw === "*" || raw.toLowerCase() === "null") return null;
  if (!raw.toLowerCase().startsWith("https://")) return null;
  const rest = raw.slice("https://".length);
  if (!rest || rest.includes("/") || rest.includes("?") || rest.includes("#") || rest.includes("@")) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function sanitizeCorsOrigins(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const origin = normalizeHttpsOrigin(item);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    out.push(origin);
    if (out.length >= MAX_CORS_ORIGINS) break;
  }
  return out;
}

function sanitizeCsp(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CSP_LENGTH) return undefined;
  if (CONTROL_CHAR_RE.test(trimmed) || NON_PRINTABLE_ASCII_RE.test(trimmed)) {
    return undefined;
  }

  const cleanDirectives: string[] = [];
  for (const part of trimmed.split(";")) {
    const directive = part.trim();
    if (!directive) continue;
    const tokens = directive.split(/\s+/);
    const name = tokens[0].toLowerCase();
    if (!CSP_DIRECTIVE_NAME_RE.test(name)) return undefined;

    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i];
      // Quoted keywords/hashes/nonces ('self', 'none', 'sha256-...', etc.)
      if (token.startsWith("'") && token.endsWith("'") && token.length >= 2) {
        if (token.slice(1, -1).includes("'")) return undefined;
        continue;
      }
      if (token.includes(":")) {
        if (DOTTED_HOST_PORT_RE.test(token)) continue;
        const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(token);
        if (!schemeMatch) return undefined;
        const scheme = schemeMatch[1].toLowerCase();
        if (!ALLOWED_CSP_SCHEMES.has(scheme)) return undefined;
        if (scheme === "data" && NO_DATA_URI_DIRECTIVES.has(name)) return undefined;
      }
    }
    cleanDirectives.push([name, ...tokens.slice(1)].join(" "));
  }

  return cleanDirectives.length > 0 ? cleanDirectives.join("; ") : undefined;
}

function sanitizeMaxAge(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.min(Math.floor(raw), MAX_SITE_POLICY_MAX_AGE_SECS);
}

export function parseSitePolicy(
  raw: Buffer | Uint8Array | string | Record<string, unknown>,
): SitePolicy | null {
  let obj: unknown;
  if (raw instanceof Uint8Array) {
    if (raw.byteLength > MAX_SITE_POLICY_BYTES) return null;
    try {
      obj = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      return null;
    }
  } else if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_SITE_POLICY_BYTES) return null;
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    try {
      if (Buffer.byteLength(JSON.stringify(raw), "utf8") > MAX_SITE_POLICY_BYTES) return null;
    } catch {
      return null;
    }
    obj = raw;
  } else {
    return null;
  }

  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const record = obj as Record<string, unknown>;
  const policy: SitePolicy = {};

  const spaFallback = sanitizeSpaFallback(record.spa_fallback);
  if (spaFallback !== undefined) policy.spaFallback = spaFallback;

  const corsOrigins = sanitizeCorsOrigins(record.cors_origins);
  if (corsOrigins !== undefined) policy.corsOrigins = corsOrigins;

  const csp = sanitizeCsp(record.content_security_policy);
  if (csp !== undefined) policy.contentSecurityPolicy = csp;

  const maxAgeSecs = sanitizeMaxAge(record.max_age_secs);
  if (maxAgeSecs !== undefined) policy.maxAgeSecs = maxAgeSecs;

  return Object.keys(policy).length > 0 ? policy : null;
}

export function appendVary(headers: Headers, value: string): void {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", value);
    return;
  }
  const parts = existing.split(",").map((s) => s.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase())) {
    headers.set("Vary", `${existing}, ${value}`);
  }
}

export function applySitePolicyHeaders(
  headers: Headers,
  policy: SitePolicy | null | undefined,
  requestOrigin?: string | null,
): void {
  headers.set("X-Content-Type-Options", "nosniff");
  if (!policy) return;

  if (policy.maxAgeSecs !== undefined) {
    headers.set("Cache-Control", `public, max-age=${policy.maxAgeSecs}`);
  }
  if (policy.contentSecurityPolicy) {
    headers.set("Content-Security-Policy", policy.contentSecurityPolicy);
  }
  if (policy.corsOrigins !== undefined) {
    appendVary(headers, "Origin");
    const normalized = requestOrigin ? normalizeHttpsOrigin(requestOrigin.trim()) : null;
    if (normalized && policy.corsOrigins.includes(normalized)) {
      headers.set("Access-Control-Allow-Origin", normalized);
    } else {
      headers.delete("Access-Control-Allow-Origin");
    }
  }
}
