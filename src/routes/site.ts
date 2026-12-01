import { Hono } from "hono";
import { readAsset, decodeAssetData, generateETag } from "../chain/solana";
import { MemoryCache, TTL, getDiskCache, setDiskCache } from "../cache";
import { buildWayfinderHeaders, sha256Hex } from "../wayfinder-headers";

export const siteRouter = new Hono();

const manifestCache = new MemoryCache<string>(200);
const fileCache = new MemoryCache<Buffer>(500);

// Sequential read queue to avoid RPC rate limits.
let readQueue: Promise<void> = Promise.resolve();
function enqueueRead<T>(fn: () => Promise<T>): Promise<T> {
  const result = readQueue.then(fn, fn);
  readQueue = result.then(() => {}, () => {});
  return result;
}

export interface ManifestFileMeta {
  contentType?: string;
  sha256?: string;
  slot?: number;
}

export interface ManifestFallback {
  id: string;
  status?: number;
}

// Normalized internal manifest format (v1 + v0.2.0 backwards-compatible).
export interface Manifest {
  version?: string;
  indexPath: string;
  files: Record<string, string>; // path -> txId
  fallback?: ManifestFallback;
  fileMeta?: Record<string, ManifestFileMeta>;
}

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

// Extensions treated as concrete static assets rather than SPA document routes:
// a missing .js/.css/.png returns strict 404 instead of 200 index.html.
const ASSET_EXTENSIONS = new Set([
  "js", "mjs", "css", "png", "jpg", "jpeg", "gif", "webp", "avif", "svg",
  "ico", "json", "wasm", "map", "woff", "woff2", "ttf", "eot", "mp4",
  "webm", "mp3", "wav", "ogg", "flac", "pdf", "txt", "xml", "bin", "zip", "gz",
]);

export function isAssetLikePath(filePath: string): boolean {
  const clean = filePath.replace(/^\/+/, "");
  if (!clean) return false;
  const segment = clean.split("/").pop() ?? "";
  const dot = segment.lastIndexOf(".");
  if (dot <= 0) return false;
  return ASSET_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase());
}

function parseEntryMeta(entry: Record<string, unknown>): ManifestFileMeta | null {
  const meta: ManifestFileMeta = {};
  if (typeof entry.contentType === "string") {
    const ct = entry.contentType.trim();
    if (ct && !/[\r\n]/.test(ct)) meta.contentType = ct;
  }
  if (typeof entry.sha256 === "string" && SHA256_HEX_RE.test(entry.sha256.trim())) {
    meta.sha256 = entry.sha256.trim().toLowerCase();
  }
  if (typeof entry.slot === "number" && Number.isSafeInteger(entry.slot) && entry.slot >= 0) {
    meta.slot = entry.slot;
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

// Gateway format: { manifest?, version?, index: { path }, fallback?: { id, status? }, paths: { file: { id, contentType?, sha256?, slot? } } }
// Iqoogle format: { "file": { txId, hash, contentType?, sha256?, slot? } }
export function parseManifest(raw: Record<string, unknown>): Manifest {
  const files: Record<string, string> = {};
  const fileMeta: Record<string, ManifestFileMeta> = {};
  let indexPath = "index.html";
  const version = typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : undefined;

  let fallback: ManifestFallback | undefined;
  if (raw.fallback && typeof raw.fallback === "object" && !Array.isArray(raw.fallback)) {
    const fb = raw.fallback as { id?: unknown; status?: unknown };
    if (typeof fb.id === "string" && fb.id.trim()) {
      const status = typeof fb.status === "number" && Number.isInteger(fb.status) && fb.status >= 200 && fb.status <= 599
        ? fb.status
        : undefined;
      fallback = status !== undefined ? { id: fb.id.trim(), status } : { id: fb.id.trim() };
    }
  }

  if (raw.paths && typeof raw.paths === "object") {
    const paths = raw.paths as Record<string, Record<string, unknown> | undefined>;
    for (const [p, entry] of Object.entries(paths)) {
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.id === "string" && entry.id) {
        files[p] = entry.id;
      }
      const meta = parseEntryMeta(entry);
      if (meta) fileMeta[p] = meta;
    }
    if (raw.index && typeof raw.index === "object" && (raw.index as { path?: string }).path) {
      indexPath = (raw.index as { path: string }).path;
    }
  } else {
    for (const [p, entry] of Object.entries(raw)) {
      if (entry && typeof entry === "object" && typeof (entry as { txId?: unknown }).txId === "string" && (entry as { txId: string }).txId) {
        files[p] = (entry as { txId: string }).txId;
        const meta = parseEntryMeta(entry as Record<string, unknown>);
        if (meta) fileMeta[p] = meta;
      }
    }
  }

  return {
    ...(version ? { version } : {}),
    indexPath,
    files,
    ...(fallback ? { fallback } : {}),
    ...(Object.keys(fileMeta).length > 0 ? { fileMeta } : {}),
  };
}

const MIME_TYPES: Record<string, string> = {
  html: "text/html;charset=UTF-8",
  htm: "text/html;charset=UTF-8",
  css: "text/css;charset=UTF-8",
  js: "application/javascript;charset=UTF-8",
  mjs: "application/javascript;charset=UTF-8",
  json: "application/json;charset=UTF-8",
  txt: "text/plain;charset=UTF-8",
  xml: "application/xml;charset=UTF-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  eot: "application/vnd.ms-fontobject",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  pdf: "application/pdf",
  wasm: "application/wasm",
};

function getMimeType(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

async function fetchManifest(sig: string): Promise<Manifest> {
  const key = `manifest:${sig}`;
  const cached = manifestCache.get(key);
  if (cached) return JSON.parse(cached) as Manifest;

  const disk = await getDiskCache("site", sig);
  if (disk) {
    const text = new TextDecoder().decode(disk);
    manifestCache.set(key, text, TTL.META_IMMUTABLE);
    return JSON.parse(text) as Manifest;
  }

  const backfillData = await getDiskCache("meta", `data:${sig}`);
  if (backfillData) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(backfillData));
      if (parsed.data) {
        const decoded = decodeAssetData(parsed.data);
        const text = decoded.toString("utf-8");
        const raw = JSON.parse(text);
        const manifest = parseManifest(raw);
        if (Object.keys(manifest.files).length > 0) {
          const normalized = JSON.stringify(manifest);
          manifestCache.set(key, normalized, TTL.META_IMMUTABLE);
          await setDiskCache("site", sig, Buffer.from(normalized));
          return manifest;
        }
      }
    } catch {}
  }

  const { data } = await readAsset(sig);
  if (!data) throw new Error("manifest not found");

  const decoded = decodeAssetData(data);
  const text = decoded.toString("utf-8");
  const raw = JSON.parse(text);
  const manifest = parseManifest(raw);

  if (Object.keys(manifest.files).length === 0) {
    throw new Error("invalid manifest: no files found");
  }

  const normalized = JSON.stringify(manifest);
  manifestCache.set(key, normalized, TTL.META_IMMUTABLE);
  await setDiskCache("site", sig, Buffer.from(normalized));
  return manifest;
}

async function fetchFile(sig: string): Promise<Buffer> {
  const key = `file:v2:${sig}`;
  const diskKey = `v2:${sig}`;
  const cached = fileCache.get(key);
  if (cached) return cached;

  const disk = await getDiskCache("site-file", diskKey);
  if (disk) {
    fileCache.set(key, disk, TTL.IMAGE);
    return disk;
  }

  const backfillData = await getDiskCache("meta", `data:${sig}`);
  if (backfillData) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(backfillData));
      if (parsed.data) {
        const buf = decodeAssetData(parsed.data, parsed.metadata);
        fileCache.set(key, buf, TTL.IMAGE);
        await setDiskCache("site-file", diskKey, buf);
        return buf;
      }
    } catch {}
  }

  return enqueueRead(async () => {
    const rechecked = fileCache.get(key);
    if (rechecked) return rechecked;

    const { data, metadata } = await readAsset(sig);
    if (!data) throw new Error("file not found");

    const buf = decodeAssetData(data, metadata);
    fileCache.set(key, buf, TTL.IMAGE);
    await setDiskCache("site-file", diskKey, buf);
    return buf;
  });
}

// Parse a single-range "bytes=start-end" header against a known total size.
// Returns null for absent/unsatisfiable/multi-range headers — callers fall back
// to a full 200 response. iOS Safari only ever sends a single open range, so we
// deliberately don't support multipart ranges.
export function parseRange(
  range: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!range) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;

  let start: number;
  let end: number;
  if (rawStart === "") {
    // suffix range: last N bytes
    const suffix = Number(rawEnd);
    if (suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start > end || start >= size) return null;
  return { start, end };
}

export function buildFileResponse(
  buf: Buffer,
  filePath: string,
  range?: string | null,
  opts?: {
    contentType?: string;
    status?: number;
    resolvedId?: string;
    slot?: number | null;
    resolvedTtlSeconds?: number | null;
  },
): Response {
  const mime = opts?.contentType || getMimeType(filePath);
  const statusOverride = opts?.status;
  const isImmutable = statusOverride === undefined && !filePath.endsWith(".html") && !filePath.endsWith(".htm");
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "Cache-Control": isImmutable
      ? "public, max-age=31536000, immutable"
      : "public, max-age=300",
    "Access-Control-Allow-Origin": "*",
    // Advertise range support so iOS Safari will stream <video>/<audio> sources.
    // Without this, mobile Safari refuses to play media served as a plain 200.
    "Accept-Ranges": "bytes",
    ETag: generateETag(buf),
  };

  const parsed = statusOverride === undefined || statusOverride === 200
    ? parseRange(range ?? undefined, buf.length)
    : null;
  if (parsed) {
    const { start, end } = parsed;
    const slice = buf.subarray(start, end + 1);
    headers["Content-Range"] = `bytes ${start}-${end}/${buf.length}`;
    if (opts?.resolvedId) {
      Object.assign(headers, buildWayfinderHeaders({
        body: slice,
        resolvedId: opts.resolvedId,
        slot: opts.slot,
        resolvedTtlSeconds: opts.resolvedTtlSeconds,
      }));
    }
    return new Response(new Uint8Array(slice), { status: 206, headers });
  }

  if (opts?.resolvedId) {
    Object.assign(headers, buildWayfinderHeaders({
      body: buf,
      resolvedId: opts.resolvedId,
      slot: opts.slot,
      resolvedTtlSeconds: opts.resolvedTtlSeconds,
    }));
  }

  return new Response(new Uint8Array(buf), { status: statusOverride ?? 200, headers });
}

export function resolveFile(manifest: Manifest, filePath: string): string | null {
  let p = filePath;
  if (!p || p === "/") p = manifest.indexPath;
  if (p.startsWith("/")) p = p.slice(1);
  return manifest.files[p] ?? null;
}

function findPathByTxId(manifest: Manifest, txId: string): string | null {
  for (const [p, id] of Object.entries(manifest.files)) {
    if (id === txId) return p;
  }
  return null;
}

// Request-scoped helper. No globals. Each call serves files from the manifest
// passed in, never from any prior request's manifest.
export async function serveManifestPath(input: {
  manifestSig: string;
  filePath: string;
  indexPath?: string;
  spaFallback?: boolean;
  ifNoneMatch?: string | null;
  range?: string | null;
  resolvedIdOverride?: string;
  resolvedTtlSeconds?: number | null;
}): Promise<Response> {
  const { manifestSig, filePath, indexPath, spaFallback, ifNoneMatch, range, resolvedIdOverride, resolvedTtlSeconds } = input;

  let manifest: Manifest;
  try {
    manifest = await fetchManifest(manifestSig);
  } catch (e) {
    return new Response(
      `manifest error: ${e instanceof Error ? e.message : "unknown"}`,
      { status: 404, headers: { "Content-Type": "text/plain" } },
    );
  }

  const effectiveIndex = indexPath ?? manifest.indexPath;
  const lookupManifest: Manifest =
    indexPath && indexPath !== manifest.indexPath
      ? { ...manifest, indexPath: effectiveIndex }
      : manifest;

  const directTxId = resolveFile(lookupManifest, filePath);
  let targetTxId: string | null = directTxId;
  let servePath: string;
  let responseStatus: number | undefined;
  const isV2 = Boolean(manifest.version && /^0\.2(\.|$)/.test(manifest.version));

  if (directTxId) {
    servePath = filePath === "" || filePath === "/"
      ? effectiveIndex
      : (filePath.startsWith("/") ? filePath.slice(1) : filePath);
  } else if (isAssetLikePath(filePath)) {
    // Missing static assets (.js/.css/.png/etc.) always return strict 404.
    return new Response("not found", {
      status: 404,
      headers: { "Content-Type": "text/plain" },
    });
  } else if (manifest.fallback) {
    targetTxId = manifest.fallback.id;
    servePath = findPathByTxId(lookupManifest, targetTxId) ?? effectiveIndex;
    responseStatus = manifest.fallback.status ?? 200;
  } else if (!isV2 && spaFallback) {
    // Legacy v1 manifests preserve extensionless SPA fallback to index.
    targetTxId = resolveFile(lookupManifest, effectiveIndex);
    servePath = effectiveIndex;
  } else {
    return new Response("not found", {
      status: 404,
      headers: { "Content-Type": "text/plain" },
    });
  }

  if (!targetTxId) {
    return new Response("not found", {
      status: 404,
      headers: { "Content-Type": "text/plain" },
    });
  }

  let buf: Buffer;
  try {
    buf = await fetchFile(targetTxId);
  } catch (e) {
    return new Response(
      `file error: ${e instanceof Error ? e.message : "unknown"}`,
      { status: 500, headers: { "Content-Type": "text/plain" } },
    );
  }

  const meta = manifest.fileMeta?.[servePath];
  if (meta?.sha256 && sha256Hex(buf) !== meta.sha256) {
    return new Response("manifest content integrity check failed", {
      status: 422,
      headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
    });
  }

  const res = buildFileResponse(buf, servePath, range, {
    contentType: meta?.contentType,
    status: responseStatus,
    resolvedId: resolvedIdOverride ?? targetTxId,
    slot: meta?.slot,
    resolvedTtlSeconds,
  });
  // A range request or non-200 fallback wants the payload, not a 304.
  if (res.status === 200) {
    const etag = res.headers.get("ETag");
    if (etag && ifNoneMatch === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag } });
    }
  }
  return res;
}

// GET /site/:manifestSig/manifest -> returns normalized manifest as JSON
// Registered before the catch-all `:sig{.+}` so it isn't swallowed by it.
// Lets clients (e.g. iq-wide-web) read the file list + indexPath without
// having to parse the two raw manifest formats themselves.
siteRouter.get("/:sig/manifest", async (c) => {
  const sig = c.req.param("sig");
  if (sig.length < 80) return c.text("invalid manifest signature", 400);
  try {
    const manifest = await fetchManifest(sig);
    return c.json({ manifestSig: sig, ...manifest });
  } catch (e) {
    return c.text(
      `manifest error: ${e instanceof Error ? e.message : "unknown"}`,
      404,
    );
  }
});

// GET /site/:manifestSig          -> serves index
// GET /site/:manifestSig/*path    -> serves file at path
// SPA fallback on miss matches the legacy behavior.
siteRouter.get("/:sig{.+}", async (c) => {
  const raw = c.req.param("sig");
  const slashIdx = raw.indexOf("/");
  const manifestSig = slashIdx > 0 ? raw.slice(0, slashIdx) : raw;
  const filePath = slashIdx > 0 ? raw.slice(slashIdx + 1) : "";

  if (manifestSig.length < 80) {
    return c.text("invalid manifest signature", 400);
  }

  const response = await serveManifestPath({
    manifestSig,
    filePath,
    spaFallback: true,
    ifNoneMatch: c.req.header("If-None-Match") ?? null,
    range: c.req.header("Range") ?? null,
  });

  if (response.status === 304) return c.body(null, 304);
  return response;
});
