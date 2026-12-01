// SNS routes.
//
// GET /sns/tls-check?domain=<host> -> 200 if <host> is a valid .sol.site
//                                     (including <undername>_<domain>.sol.site)
//                                     with an on-chain pointer, else 403.
//                                     Negative-caches misses for SNS_NEGATIVE_TTL_MS
//                                     (default 120s) to prevent RPC DoS.
// GET /sns/<domain>                -> JSON {domain, owner, record}.
// GET /sns/<domain>/pointer        -> JSON {domain, undername?, pointer, ttl?}
//                                     plus X-IQ-Resolved-Id / X-IQ-Resolved-TTL.
// GET /sns/<domain>/record[/*]     -> 302 into /site/<sig>/[path] with
//                                     X-IQ-Resolved-Id / X-IQ-Resolved-TTL.

import type { Context } from "hono";
import { Hono } from "hono";
import {
  resolveSolSiteTarget,
  resolveDomainOwner,
  resolveDomainRecord,
  resolveDomainUrl,
  resolveDomainPointerMeta,
  parseSolSiteLabel,
  getSnsNegativeTtlMs,
  clampSnsTtlSeconds,
  type ResolvedSolSite,
  type ResolvedSnsPointer,
} from "../chain/solana/sns";
import { MemoryCache } from "../cache";
import { isSafePath } from "../site-hosts";

interface SnsRouterDeps {
  resolveDomainPointerMeta?: (label: string, fresh?: boolean) => Promise<ResolvedSnsPointer | null>;
  resolveSolSiteTarget?: (label: string, fresh?: boolean) => Promise<ResolvedSolSite | null>;
  resolveDomainOwner?: (domain: string, fresh?: boolean) => Promise<string | null>;
  resolveDomainRecord?: (domain: string, fresh?: boolean) => Promise<string | null>;
  resolveDomainUrl?: (domain: string, fresh?: boolean) => Promise<string | null>;
}

export function createSnsRouter(deps: SnsRouterDeps = {}): Hono {
  const router = new Hono();
  const tlsNegativeCache = new MemoryCache<true>(5000);

  const getPointerMeta = deps.resolveDomainPointerMeta ?? resolveDomainPointerMeta;
  const getSiteTarget = deps.resolveSolSiteTarget ?? resolveSolSiteTarget;
  const getOwner = deps.resolveDomainOwner ?? resolveDomainOwner;
  const getRecord = deps.resolveDomainRecord ?? resolveDomainRecord;
  const getUrl = deps.resolveDomainUrl ?? resolveDomainUrl;

  router.get("/tls-check", async (c) => {
    const host = (c.req.query("domain") ?? "").toLowerCase().trim();
    if (!host.endsWith(".sol.site")) return c.text("not a sol.site host", 403);
    const rawLabel = host.slice(0, -".sol.site".length);
    const parsed = parseSolSiteLabel(rawLabel);
    if (!parsed) return c.text("not a sol.site host", 403);

    const cacheKey = parsed.undername ? `${parsed.undername}_${parsed.domain}` : parsed.domain;
    if (tlsNegativeCache.get(cacheKey)) {
      return c.text("no pointer record", 403);
    }

    try {
      const resolved = await getPointerMeta(cacheKey, false);
      if (!resolved) {
        tlsNegativeCache.set(cacheKey, true, getSnsNegativeTtlMs());
        return c.text("no pointer record", 403);
      }
      const ttl = clampSnsTtlSeconds(resolved.ttlSeconds);
      return c.text("ok", 200, {
        "X-IQ-Resolved-Id": resolved.pointer,
        "X-IQ-Resolved-TTL": String(ttl),
      });
    } catch {
      // RPC failure: fail closed without minting an unverified cert.
      return c.text("sns lookup failed", 403);
    }
  });

  router.get("/:domain/pointer", async (c) => {
    const raw = c.req.param("domain").replace(/\.sol(\.site)?$/i, "").toLowerCase();
    const parsed = parseSolSiteLabel(raw);
    if (!parsed) return c.text("invalid domain", 400);
    const fresh = c.req.query("fresh") === "1";
    const lookupKey = parsed.undername ? `${parsed.undername}_${parsed.domain}` : parsed.domain;
    try {
      const resolved = await getPointerMeta(lookupKey, fresh);
      if (!resolved) {
        return c.json({
          domain: `${parsed.domain}.sol`,
          ...(parsed.undername ? { undername: parsed.undername } : {}),
          pointer: null,
        });
      }
      const ttl = clampSnsTtlSeconds(resolved.ttlSeconds);
      return c.json(
        {
          domain: `${resolved.domain}.sol`,
          ...(resolved.undername ? { undername: resolved.undername } : {}),
          pointer: resolved.pointer,
          ttl,
        },
        200,
        {
          "X-IQ-Resolved-Id": resolved.pointer,
          "X-IQ-Resolved-TTL": String(ttl),
        },
      );
    } catch {
      return c.json({ error: "SNS lookup failed (RPC)" }, 503);
    }
  });

  router.get("/:domain/url", async (c) => {
    const domain = c.req.param("domain").replace(/\.sol(\.site)?$/i, "").toLowerCase();
    if (!domain) return c.text("missing domain", 400);
    const fresh = c.req.query("fresh") === "1";
    try {
      const url = await getUrl(domain, fresh);
      return c.json({ domain: `${domain}.sol`, url });
    } catch {
      return c.json({ error: "SNS lookup failed (RPC)" }, 503);
    }
  });

  router.get("/:domain", async (c) => {
    const domain = c.req.param("domain").replace(/\.sol(\.site)?$/i, "").toLowerCase();
    if (!domain) return c.text("missing domain", 400);
    const fresh = c.req.query("fresh") === "1";

    const [ownerR, recordR] = await Promise.allSettled([
      getOwner(domain, fresh),
      getRecord(domain, fresh),
    ]);
    if (ownerR.status === "rejected" || recordR.status === "rejected") {
      return c.json({ error: "SNS lookup failed (RPC)" }, 503);
    }

    return c.json({ domain: `${domain}.sol`, owner: ownerR.value, record: recordR.value });
  });

  router.get("/:domain/record", (c) => redirectFor(c, c.req.param("domain"), "", getSiteTarget));
  router.get("/:domain/record/*", (c) => {
    const domain = c.req.param("domain");
    const prefix = `/sns/${domain}/record/`;
    const rest = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : "";
    return redirectFor(c, domain, rest, getSiteTarget);
  });

  return router;
}

async function redirectFor(
  c: Context,
  rawDomain: string,
  rest: string,
  getSiteTarget: (label: string, fresh?: boolean) => Promise<ResolvedSolSite | null>,
): Promise<Response> {
  const cleaned = rawDomain.replace(/\.sol(\.site)?$/i, "").toLowerCase();
  const parsed = parseSolSiteLabel(cleaned);
  if (!parsed) return c.text("missing domain", 400);
  if (!isSafePath(rest)) return c.text("unsafe path", 400);

  const lookupKey = parsed.undername ? `${parsed.undername}_${parsed.domain}` : parsed.domain;
  const resolved = await getSiteTarget(lookupKey);
  if (!resolved) {
    return c.text(
      `no IQ record found on ${parsed.domain}.sol: set the URL or TXT record to https://gateway.iqlabs.dev/site/<your-sig>/`,
      404,
    );
  }
  const target = rest || resolved.recordPath;
  const location = target ? `/site/${resolved.sig}/${target}` : `/site/${resolved.sig}/`;
  const ttl = clampSnsTtlSeconds(resolved.ttlSeconds);
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "X-IQ-Resolved-Id": resolved.sig,
      "X-IQ-Resolved-TTL": String(ttl),
    },
  });
}

export const snsRouter = createSnsRouter();
