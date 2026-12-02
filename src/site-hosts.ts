// Helpers for the host-routed manifest middleware. Path safety + host

// Reserved gateway path prefixes that must always pass through to existing
// routers, even when the Host has a configured pinned site. Matches the
// /<prefix> and /<prefix>/* shapes.
export const RESERVED_GATEWAY_PATHS = [
  "/site",
  "/data",
  "/media",
  "/img",
  "/meta",
  "/token-meta",
  "/render",
  "/view",
  "/table",
  "/user",
  "/gate",
  "/skill",
  "/collection",
  "/dbroots",
  "/search",
  "/admin",
  "/openapi.json",
  "/docs",
  "/health",
  "/version",
  "/sns",
  "/ens",
  "/cache",
] as const;

export function isReservedGatewayPath(path: string): boolean {
  for (const r of RESERVED_GATEWAY_PATHS) {
    if (path === r || path.startsWith(r + "/")) return true;
  }
  return false;
}

// Lower-case + strip optional :port. Returns null for missing/blank input
// so callers can short-circuit.
export function normalizeHost(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const colon = trimmed.indexOf(":");
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

// Path safety: reject traversal (..), backslashes, and absolute / scheme-
// relative URLs. Empty string and "/" are accepted as "serve index".
export function isSafePath(path: string): boolean {
  if (path === "" || path === "/") return true;
  if (path.includes("..")) return false;
  if (path.includes("\\")) return false;
  if (path.startsWith("//")) return false;
  if (/^[a-z][a-z0-9+\-.]*:/i.test(path)) return false;
  return true;
}

const SOL_SITE_SUFFIX = ".sol.site";

export function createSolSiteMiddleware(deps: {
  resolveDomainToSig: (domain: string) => Promise<string | null>;
  serveManifestPath: (opts: {
    manifestSig: string;
    filePath: string;
    spaFallback?: boolean;
    ifNoneMatch?: string | null;
    range?: string | null;
  }) => Promise<Response>;
}) {
  return async (c: { req: { path: string; header: (name: string) => string | undefined }; text: (body: string, status: 400) => Response }, next: () => Promise<void>) => {
    if (isReservedGatewayPath(c.req.path)) return next();
    const host = normalizeHost(c.req.header("host"));
    if (!host || !host.endsWith(SOL_SITE_SUFFIX)) return next();
    const domain = host.slice(0, -SOL_SITE_SUFFIX.length);
    if (!domain) return next();
    const resolved = await deps.resolveDomainToSig(domain);
    if (!resolved) return next();
    if (!isSafePath(c.req.path)) return c.text("bad path", 400);
    const slash = resolved.indexOf("/");
    const sig = slash === -1 ? resolved : resolved.slice(0, slash);
    const recordPath = slash === -1 ? "" : resolved.slice(slash + 1);
    const reqPath = c.req.path;
    const filePath = (reqPath === "/" || reqPath === "") && recordPath ? `/${recordPath}` : reqPath;
    return deps.serveManifestPath({
      manifestSig: sig,
      filePath,
      spaFallback: true,
      ifNoneMatch: c.req.header("If-None-Match") ?? null,
      range: c.req.header("Range") ?? null,
    });
  };
}
