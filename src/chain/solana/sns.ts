// SNS domain -> IQ manifest sig resolver.
// Reads V2 records on a .sol domain (or single-label ArNS-style undername
// <undername>_<domain>); extracts optional per-record TTLs clamped to
// 60s..86400s and negative-caches misses in memory so random host probes
// cannot exhaust Solana RPC.

import { Connection } from "@solana/web3.js";
import {
  Record,
  deserializeRecordV2Content,
  getMultipleRecordsV2,
  getRecordV2,
  getNameOwner,
  getDomainKeySync,
} from "@bonfida/spl-name-service";
import { HELIUS_RPC } from "./helius";
import { MemoryCache, getDiskCache, setDiskCache, deduped } from "../../cache";

const TX_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{86,90}$/;
const SITE_PATH_RE = /\/site\/([1-9A-HJ-NP-Za-km-z]{86,90})(\/[^\s?#;]*)?/;
const DNS_SEGMENT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TTL_TOKEN_RE = /(?:^|[\s;])ttl=(\d+)(?=$|[\s;])/i;

export const MIN_SNS_TTL_SECONDS = 60;
export const MAX_SNS_TTL_SECONDS = 86400;
export const DEFAULT_SNS_TTL_SECONDS = 300;
export const DEFAULT_SNS_NEGATIVE_TTL_MS = 120_000;

const NEGATIVE_MARKER = "__none__";
const DAY_MS = 24 * 60 * 60 * 1000;

const conn = new Connection(
  HELIUS_RPC || process.env.SOLANA_RPC_ENDPOINT || "https://api.mainnet-beta.solana.com",
);
export const snsCache = new MemoryCache<string>(1000);
export const snsInflight = new Map<string, Promise<string>>();

export function getSnsNegativeTtlMs(): number {
  const raw = process.env.SNS_NEGATIVE_TTL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_SNS_NEGATIVE_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_SNS_NEGATIVE_TTL_MS;
}

export function clampSnsTtlSeconds(raw: unknown, fallback = DEFAULT_SNS_TTL_SECONDS): number {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
  return Math.min(MAX_SNS_TTL_SECONDS, Math.max(MIN_SNS_TTL_SECONDS, Math.round(n)));
}

// Parse a single-label .sol.site host prefix:
//   "nubbies"     -> { domain: "nubbies", undername: null }
//   "app_nubbies" -> { domain: "nubbies", undername: "app" }
// Rejects multi-underscore, leading/trailing dashes, or labels > 63 chars.
export function parseSolSiteLabel(rawLabel: string): { domain: string; undername: string | null } | null {
  const cleaned = rawLabel.trim().toLowerCase().replace(/\.sol(\.site)?$/, "");
  if (!cleaned || cleaned.length > 63) return null;

  const firstUnderscore = cleaned.indexOf("_");
  if (firstUnderscore === -1) {
    return DNS_SEGMENT_RE.test(cleaned) ? { domain: cleaned, undername: null } : null;
  }

  // Only a single underscore is allowed so <undername>_<domain>.sol.site stays unambiguous.
  if (cleaned.indexOf("_", firstUnderscore + 1) !== -1) return null;
  const undername = cleaned.slice(0, firstUnderscore);
  const domain = cleaned.slice(firstUnderscore + 1);
  if (!DNS_SEGMENT_RE.test(undername) || !DNS_SEGMENT_RE.test(domain)) return null;
  return { domain, undername };
}

export interface ParsedSnsTarget {
  pointer: string;
  sig?: string;
  recordPath: string;
  ttlSeconds: number;
}

function parsePlainTarget(value: string, fallbackTtl: number): ParsedSnsTarget | null {
  const ttlMatch = value.match(TTL_TOKEN_RE);
  const ttlSeconds = ttlMatch ? clampSnsTtlSeconds(ttlMatch[1], fallbackTtl) : fallbackTtl;
  const stripped = value.replace(TTL_TOKEN_RE, " ").replace(/;+$/g, "").trim();
  if (!stripped) return null;

  if (TX_SIG_RE.test(stripped)) {
    return { pointer: stripped, sig: stripped, recordPath: "", ttlSeconds };
  }
  const siteMatch = stripped.match(SITE_PATH_RE);
  if (siteMatch) {
    const tail = siteMatch[2] && siteMatch[2] !== "/" ? siteMatch[2].replace(/^\/+/, "") : "";
    return {
      pointer: tail ? `${siteMatch[1]}/${tail}` : siteMatch[1],
      sig: siteMatch[1],
      recordPath: tail,
      ttlSeconds,
    };
  }
  return { pointer: stripped, recordPath: "", ttlSeconds };
}

function parseJsonEntry(entry: unknown, parentTtl: number): ParsedSnsTarget | null {
  if (typeof entry === "string") {
    return parsePlainTarget(entry.trim(), parentTtl);
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const obj = entry as Record<string, unknown>;
  const ttlSeconds = clampSnsTtlSeconds(obj.ttl ?? obj.ttlSeconds, parentTtl);
  const rawTarget =
    (typeof obj.id === "string" && obj.id.trim()) ||
    (typeof obj.sig === "string" && obj.sig.trim()) ||
    (typeof obj.pointer === "string" && obj.pointer.trim()) ||
    (typeof obj.target === "string" && obj.target.trim()) ||
    (typeof obj.url === "string" && obj.url.trim()) ||
    "";
  if (!rawTarget) return null;

  const parsed = parsePlainTarget(rawTarget, ttlSeconds);
  if (!parsed) return null;
  if (typeof obj.path === "string" && obj.path.trim()) {
    const cleanPath = obj.path.trim().replace(/^\/+/, "");
    return {
      ...parsed,
      recordPath: cleanPath,
      pointer: parsed.sig ? (cleanPath ? `${parsed.sig}/${cleanPath}` : parsed.sig) : parsed.pointer,
      ttlSeconds,
    };
  }
  return { ...parsed, ttlSeconds };
}

// Parse a raw SNS record (plain string, /site/<sig>/ URL, or ArNS-style JSON
// record with optional per-record ttl and undernames map).
export function parseSnsRecordValue(raw: string, undername?: string | null): ParsedSnsTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const rootTtl = clampSnsTtlSeconds(obj.ttl ?? obj.ttlSeconds, DEFAULT_SNS_TTL_SECONDS);
        if (undername) {
          const map = obj.undernames;
          if (!map || typeof map !== "object" || Array.isArray(map)) return null;
          const entries = map as Record<string, unknown>;
          const key = Object.keys(entries).find((k) => k.toLowerCase() === undername.toLowerCase());
          return key ? parseJsonEntry(entries[key], rootTtl) : null;
        }
        return parseJsonEntry(obj, rootTtl);
      }
    } catch {
      // Fall through to plain parsing for non-JSON strings starting with "{".
    }
  }

  if (undername) return null;
  return parsePlainTarget(trimmed, DEFAULT_SNS_TTL_SECONDS);
}

export interface ResolvedSolSite {
  sig: string;
  recordPath: string;
  ttlSeconds: number;
  domain: string;
  undername: string | null;
}

export interface ResolvedSnsPointer {
  pointer: string;
  ttlSeconds: number;
  domain: string;
  undername: string | null;
}

async function readRawUrlAndTxtRecords(snsName: string): Promise<string[]> {
  const values: string[] = [];
  const probe = [Record.Url, Record.TXT] as const;
  const recs = await getMultipleRecordsV2(conn, snsName, [...probe]);
  for (const r of recs) {
    const data = r?.retrievedRecord?.data;
    const cl = r?.retrievedRecord?.header?.contentLength;
    if (!data || typeof cl !== "number" || cl <= 0 || cl > data.length) continue;
    const slice = Buffer.from(data).slice(data.length - cl);
    let value = "";
    if (r?.record === Record.TXT) {
      try {
        value = deserializeRecordV2Content(slice, Record.TXT).trim();
      } catch {
        value = slice.toString("utf-8").trim();
      }
    } else {
      value = slice.toString("utf-8").trim();
    }
    if (value) values.push(value);
  }
  return values;
}

// Resolve a .sol.site host label (including single-label undernames like
// app_nubbies) to a manifest sig, optional path, and clamped TTL.
export async function resolveSolSiteTarget(rawLabel: string, fresh = false): Promise<ResolvedSolSite | null> {
  const parsedLabel = parseSolSiteLabel(rawLabel);
  if (!parsedLabel) return null;
  const { domain, undername } = parsedLabel;
  const cacheKey = `site:${undername ? `${undername}_` : ""}${domain}`;

  if (!fresh) {
    const mem = snsCache.get(cacheKey);
    if (mem !== null) {
      if (mem === NEGATIVE_MARKER) return null;
      try { return JSON.parse(mem) as ResolvedSolSite; } catch {}
    }

    const disk = await getDiskCache("sns", cacheKey);
    if (disk) {
      const v = disk.toString();
      if (v !== NEGATIVE_MARKER) {
        try {
          const hit = JSON.parse(v) as ResolvedSolSite;
          snsCache.set(cacheKey, v, clampSnsTtlSeconds(hit.ttlSeconds) * 1000);
          return hit;
        } catch {}
      }
    }
  }

  const stored = await deduped(snsInflight, cacheKey, async () => {
    let found: ResolvedSolSite | null = null;
    try {
      if (undername) {
        // 1) Try Bonfida SNS subdomain <undername>.<domain>
        try {
          const subValues = await readRawUrlAndTxtRecords(`${undername}.${domain}`);
          for (const v of subValues) {
            const parsed = parseSnsRecordValue(v, null);
            if (parsed?.sig) {
              found = { sig: parsed.sig, recordPath: parsed.recordPath, ttlSeconds: parsed.ttlSeconds, domain, undername };
              break;
            }
          }
        } catch {}

        // 2) Fallback: ArNS-style undernames JSON map on parent <domain>
        if (!found) {
          const parentValues = await readRawUrlAndTxtRecords(domain);
          for (const v of parentValues) {
            const parsed = parseSnsRecordValue(v, undername);
            if (parsed?.sig) {
              found = { sig: parsed.sig, recordPath: parsed.recordPath, ttlSeconds: parsed.ttlSeconds, domain, undername };
              break;
            }
          }
        }
      } else {
        const values = await readRawUrlAndTxtRecords(domain);
        for (const v of values) {
          const parsed = parseSnsRecordValue(v, null);
          if (parsed?.sig) {
            found = { sig: parsed.sig, recordPath: parsed.recordPath, ttlSeconds: parsed.ttlSeconds, domain, undername: null };
            break;
          }
        }
      }
    } catch {
      // Domain does not exist or RPC failed; cache miss in memory briefly.
    }
    return found ? JSON.stringify(found) : NEGATIVE_MARKER;
  });

  if (stored === NEGATIVE_MARKER) {
    snsCache.set(cacheKey, NEGATIVE_MARKER, getSnsNegativeTtlMs());
    return null;
  }

  const resolved = JSON.parse(stored) as ResolvedSolSite;
  snsCache.set(cacheKey, stored, resolved.ttlSeconds * 1000);
  await setDiskCache("sns", cacheKey, Buffer.from(stored));
  return resolved;
}

export async function resolveDomainToSig(domain: string): Promise<string | null> {
  const resolved = await resolveSolSiteTarget(domain);
  if (!resolved) return null;
  return resolved.recordPath ? `${resolved.sig}/${resolved.recordPath}` : resolved.sig;
}

// Generic cached domain lookup. Negative misses stay in memory for
// SNS_NEGATIVE_TTL_MS instead of bloating disk cache.
async function cachedDomainLookup(
  kind: string,
  domain: string,
  fresh: boolean,
  fetcher: () => Promise<string | null>,
  ttlMs: number = DAY_MS,
): Promise<string | null> {
  const key = `${kind}:${domain.toLowerCase()}`;

  if (!fresh) {
    const mem = snsCache.get(key);
    if (mem !== null) return mem === NEGATIVE_MARKER ? null : mem;
    const disk = await getDiskCache("sns", key);
    if (disk) {
      const v = disk.toString();
      if (v === NEGATIVE_MARKER) {
        snsCache.set(key, NEGATIVE_MARKER, getSnsNegativeTtlMs());
        return null;
      }
      snsCache.set(key, v, ttlMs);
      return v;
    }
  }

  const stored = await deduped(snsInflight, key, async () => (await fetcher()) ?? NEGATIVE_MARKER);

  if (stored === NEGATIVE_MARKER) {
    snsCache.set(key, NEGATIVE_MARKER, getSnsNegativeTtlMs());
    return null;
  }
  snsCache.set(key, stored, ttlMs);
  await setDiskCache("sns", key, Buffer.from(stored));
  return stored;
}

const SNS_MISSING_ERROR_TYPES = new Set([
  "AccountDoesNotExist",
  "DomainDoesNotExist",
  "NoAccountData",
  "NoRecordData",
]);

function nullIfMissingElseThrow(e: unknown): null {
  const errType = typeof e === "object" && e !== null && "type" in e ? String((e as { type?: unknown }).type ?? "") : "";
  if (SNS_MISSING_ERROR_TYPES.has(errType)) return null;
  if (e instanceof Error && /not found|does not exist|no (?:account|record) data/i.test(e.message)) return null;
  throw e;
}

export function resolveDomainOwner(domain: string, fresh = false): Promise<string | null> {
  return cachedDomainLookup("owner", domain, fresh, async () => {
    try {
      const { pubkey } = getDomainKeySync(domain);
      const { registry } = await getNameOwner(conn, pubkey);
      return registry.owner.toBase58();
    } catch (e) {
      return nullIfMissingElseThrow(e);
    }
  });
}

async function readSolRecord(domain: string): Promise<string | null> {
  try {
    const res = await getRecordV2(conn, domain, Record.SOL, { deserialize: true });
    return res?.deserializedContent?.trim() || null;
  } catch (e) {
    return nullIfMissingElseThrow(e);
  }
}

async function readCnameRecord(domain: string): Promise<string | null> {
  try {
    const res = await getRecordV2(conn, domain, Record.CNAME);
    const data = res?.retrievedRecord?.data;
    const cl = res?.retrievedRecord?.header?.contentLength;
    if (!data || typeof cl !== "number" || cl <= 0 || cl > data.length) return null;
    return Buffer.from(data).slice(data.length - cl).toString("utf-8").trim() || null;
  } catch (e) {
    return nullIfMissingElseThrow(e);
  }
}

export function resolveDomainRecord(domain: string, fresh = false): Promise<string | null> {
  return cachedDomainLookup("record", domain, fresh, async () => {
    return (await readSolRecord(domain)) ?? (await readCnameRecord(domain));
  });
}

async function readUrlRecord(domain: string): Promise<string | null> {
  try {
    const res = await getRecordV2(conn, domain, Record.Url);
    const data = res?.retrievedRecord?.data;
    const cl = res?.retrievedRecord?.header?.contentLength;
    if (!data || typeof cl !== "number" || cl <= 0 || cl > data.length) return null;
    return Buffer.from(data).slice(data.length - cl).toString("utf-8").trim() || null;
  } catch (e) {
    return nullIfMissingElseThrow(e);
  }
}

export function resolveDomainUrl(domain: string, fresh = false): Promise<string | null> {
  return cachedDomainLookup("url", domain, fresh, () => readUrlRecord(domain));
}

async function readTxtRecord(domain: string): Promise<string | null> {
  try {
    const res = await getRecordV2(conn, domain, Record.TXT, { deserialize: true });
    return res?.deserializedContent?.trim() || null;
  } catch (e) {
    return nullIfMissingElseThrow(e);
  }
}

export async function resolveDomainPointerMeta(rawLabel: string, fresh = false): Promise<ResolvedSnsPointer | null> {
  const parsedLabel = parseSolSiteLabel(rawLabel);
  if (!parsedLabel) return null;
  const { domain, undername } = parsedLabel;
  const key = `pointer-meta:${undername ? `${undername}_` : ""}${domain}`;

  if (!fresh) {
    const mem = snsCache.get(key);
    if (mem !== null) {
      if (mem === NEGATIVE_MARKER) return null;
      try { return JSON.parse(mem) as ResolvedSnsPointer; } catch {}
    }
    const disk = await getDiskCache("sns", key);
    if (disk) {
      const v = disk.toString();
      if (v !== NEGATIVE_MARKER) {
        try {
          const hit = JSON.parse(v) as ResolvedSnsPointer;
          snsCache.set(key, v, clampSnsTtlSeconds(hit.ttlSeconds) * 1000);
          return hit;
        } catch {}
      }
    }
  }

  const stored = await deduped(snsInflight, key, async () => {
    if (undername) {
      // 1) Try SNS subdomain <undername>.<domain> SOL or TXT record.
      const subName = `${undername}.${domain}`;
      const subSol = await readSolRecord(subName);
      if (subSol) {
        const res: ResolvedSnsPointer = {
          pointer: subSol,
          ttlSeconds: DEFAULT_SNS_TTL_SECONDS,
          domain,
          undername,
        };
        return JSON.stringify(res);
      }
      const subTxt = await readTxtRecord(subName);
      if (subTxt) {
        const parsed = parseSnsRecordValue(subTxt, null);
        if (parsed) {
          const res: ResolvedSnsPointer = {
            pointer: parsed.pointer,
            ttlSeconds: parsed.ttlSeconds,
            domain,
            undername,
          };
          return JSON.stringify(res);
        }
      }
      // 2) Try parent domain TXT record ArNS-style undernames JSON map.
      const parentTxt = await readTxtRecord(domain);
      if (parentTxt) {
        const parsed = parseSnsRecordValue(parentTxt, undername);
        if (parsed) {
          const res: ResolvedSnsPointer = {
            pointer: parsed.pointer,
            ttlSeconds: parsed.ttlSeconds,
            domain,
            undername,
          };
          return JSON.stringify(res);
        }
      }
      return NEGATIVE_MARKER;
    }

    const sol = await readSolRecord(domain);
    if (sol) {
      const res: ResolvedSnsPointer = {
        pointer: sol,
        ttlSeconds: DEFAULT_SNS_TTL_SECONDS,
        domain,
        undername: null,
      };
      return JSON.stringify(res);
    }
    const txt = await readTxtRecord(domain);
    if (txt) {
      const parsed = parseSnsRecordValue(txt, null);
      if (parsed) {
        const res: ResolvedSnsPointer = {
          pointer: parsed.pointer,
          ttlSeconds: parsed.ttlSeconds,
          domain,
          undername: null,
        };
        return JSON.stringify(res);
      }
    }
    return NEGATIVE_MARKER;
  });

  if (stored === NEGATIVE_MARKER) {
    snsCache.set(key, NEGATIVE_MARKER, getSnsNegativeTtlMs());
    return null;
  }

  const resolved = JSON.parse(stored) as ResolvedSnsPointer;
  snsCache.set(key, stored, resolved.ttlSeconds * 1000);
  await setDiskCache("sns", key, Buffer.from(stored));
  return resolved;
}

export async function resolveDomainPointer(domain: string, fresh = false): Promise<string | null> {
  const resolved = await resolveDomainPointerMeta(domain, fresh);
  return resolved?.pointer ?? null;
}
