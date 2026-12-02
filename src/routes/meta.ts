import { Hono } from "hono";
import { readAssetMeta, generateETag } from "../chain/solana";
import { metaCache, TTL, getDiskCache, setDiskCache, deduped } from "../cache";

export const metaRouter = new Hono();

const inflight = new Map<string, Promise<RawMeta | null>>();

interface RawMeta {
  filename?: string;
  symbol?: string;
  description?: string;
  attributes?: { trait_type: string; value: string }[];
  filetype?: string;
}

function parseRawMeta(metadata: string): RawMeta | null {
  try {
    const parsed = JSON.parse(metadata);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    // Strip inline payload if present (e.g. from backfilled meta:data:<sig> entries).
    if ("data" in parsed) {
      const { data: _ignored, ...rest } = parsed as Record<string, unknown>;
      return rest as RawMeta;
    }
    return parsed as RawMeta;
  } catch {
    return null;
  }
}

metaRouter.get("/:sig", async (c) => {
  let sig = c.req.param("sig");
  if (sig.endsWith(".json")) sig = sig.slice(0, -5);
  if (!sig || sig.length < 80) return c.json({ error: "invalid signature" }, 400);

  const fresh = c.req.query("fresh") === "1";
  const cacheKey = `meta:${sig}`;
  let raw: RawMeta | null = null;

  // `?fresh=1` skips both caches and recomputes, overwriting the stored entry.
  if (!fresh) {
    // Check memory cache
    const cached = metaCache.get(cacheKey);
    if (cached) {
      raw = JSON.parse(cached);
    }

    // Check dedicated /meta disk cache
    if (!raw) {
      const disk = await getDiskCache("meta", sig);
      if (disk) {
        raw = JSON.parse(disk.toString("utf8"));
        metaCache.set(cacheKey, disk.toString("utf8"), TTL.META_IMMUTABLE);
      }
    }

    // Reuse shared backfill / /data disk cache entry (meta:data:<sig>) to avoid cold RPC
    if (!raw) {
      const dataDisk = await getDiskCache("meta", `data:${sig}`);
      if (dataDisk) {
        try {
          const entry = JSON.parse(dataDisk.toString("utf8")) as { metadata?: string };
          if (typeof entry.metadata === "string" && entry.metadata.length > 0) {
            raw = parseRawMeta(entry.metadata);
            if (raw) {
              const rawStr = JSON.stringify(raw);
              metaCache.set(cacheKey, rawStr, TTL.META_IMMUTABLE);
              await setDiskCache("meta", sig, rawStr);
            }
          }
        } catch {}
      }
    }
  }

  // Fetch outer tx metadata only (never downloads full session/linked-list chunks)
  if (!raw) {
    try {
      raw = await deduped(inflight, cacheKey, async () => {
        const { metadata } = await readAssetMeta(sig);
        if (!metadata) return null;
        const parsed = parseRawMeta(metadata);
        if (!parsed) return null;
        const rawStr = JSON.stringify(parsed);
        metaCache.set(cacheKey, rawStr, TTL.META_IMMUTABLE);
        await setDiskCache("meta", sig, rawStr);
        return parsed;
      });
      if (!raw) return c.json({ error: "not found" }, 404);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "fetch failed";
      console.error("meta fetch error:", msg);
      return c.json({ error: "failed to fetch" }, 500);
    }
  }

  if (!raw) return c.json({ error: "not found" }, 404);

  // Build URLs dynamically
  const proto = c.req.header("X-Forwarded-Proto") || "http";
  const host = c.req.header("Host") || "localhost:3000";
  const basePath = process.env.BASE_PATH || "";
  const baseUrl = `${proto}://${host}${basePath}`;

  const name = raw.symbol || raw.filename?.replace(/\.[^.]+$/, "") || "IQ Asset";

  const metaplex = {
    name,
    symbol: raw.symbol || "IQ",
    description: raw.description || "on chain data storage",
    image: `${baseUrl}/img/${sig}.png`,
    external_url: `${baseUrl}/asset/${sig}`,
    attributes: raw.attributes || [
      { trait_type: "Storage", value: "On-chain" },
      { trait_type: "Protocol", value: "IQLabs" },
    ],
    properties: {
      files: [{ uri: `${baseUrl}/img/${sig}.png`, type: raw.filetype || "image/png" }],
      category: "image",
    },
  };

  const jsonStr = JSON.stringify(metaplex);
  const etag = generateETag(jsonStr);
  if (c.req.header("If-None-Match") === etag) return c.body(null, 304);

  return c.json(metaplex, 200, {
    "Cache-Control": "public, max-age=31536000, immutable",
    ETag: etag,
  });
});
