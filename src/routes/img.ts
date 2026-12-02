import { Hono } from "hono";
import { readAsset, generateETag, decodeAssetData, detectImageType, parseRecord } from "../chain/solana";
import { imageCache, TTL, getDiskCache, setDiskCache, deduped } from "../cache";

export const imgRouter = new Hono();
const inflight = new Map<string, Promise<Buffer | null>>();

imgRouter.get("/:sig", async (c) => {
  let sig = c.req.param("sig");
  if (sig.endsWith(".png")) sig = sig.slice(0, -4);
  if (sig.endsWith(".jpg")) sig = sig.slice(0, -4);
  if (!sig || sig.length < 80) return c.text("invalid signature", 400);

  const cacheKey = `img:${sig}`;

  // Check L1 memory and L2 img disk caches
  let buf = imageCache.get(cacheKey);
  if (!buf) {
    const disk = await getDiskCache("img", sig);
    if (disk) {
      buf = disk;
      imageCache.set(cacheKey, buf, TTL.IMAGE);
    }
  }

  // Reuse shared backfill / /data disk cache entry (meta:data:<sig>) before hitting RPC
  if (!buf) {
    const dataDisk = await getDiskCache("meta", `data:${sig}`);
    if (dataDisk) {
      try {
        const entry = JSON.parse(dataDisk.toString("utf8")) as { data?: string | null; metadata?: string };
        if (typeof entry.data === "string" && entry.data.length > 0) {
          buf = decodeAssetData(entry.data, entry.metadata);
          imageCache.set(cacheKey, buf, TTL.IMAGE);
          await setDiskCache("img", sig, buf);
        }
      } catch {}
    }
  }

  if (!buf) {
    try {
      buf = await deduped(inflight, cacheKey, async () => {
        const { data, metadata } = await readAsset(sig);
        if (!data) return null;

        const decoded = decodeAssetData(data, metadata);
        imageCache.set(cacheKey, decoded, TTL.IMAGE);
        await setDiskCache("img", sig, decoded);
        return decoded;
      });
      if (!buf) return c.text("not found", 404);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "unknown error";
      console.error("img fetch error:", msg);
      return c.text("failed to fetch", 500);
    }
  }

  // Code-In rows wrap images in a {kind,body,who} envelope. Unwrap via the
  // shared parser (also covers old memory/disk entries containing the JSON).
  // Existing standalone images never enter this path.
  const row = parseRecord(buf);
  if (row && (row.kind === "image" || row.kind === "file") && typeof row.body === "string") {
    const match = /^data:(image\/(?:png|jpeg|gif|webp))(?:;[^,]*)?;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(row.body);
    if (match) {
      const decoded = Buffer.from(match[2], "base64");
      // Reject malformed base64 and mislabeled/non-image bodies. Do not
      // introduce active SVG/HTML support through the new row format.
      if (decoded.toString("base64").replace(/=+$/, "") === match[2].replace(/=+$/, "") &&
          detectImageType(decoded) === match[1].toLowerCase()) {
        buf = decoded;
        imageCache.set(cacheKey, buf, TTL.IMAGE);
        await setDiskCache("img", sig, buf);
      }
    }
  }

  const contentType = detectImageType(buf) || "image/png";

  const etag = generateETag(buf);
  if (c.req.header("If-None-Match") === etag) return c.body(null, 304);

  return c.body(new Uint8Array(buf), 200, {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=31536000, immutable",
    ETag: etag,
  });
});
