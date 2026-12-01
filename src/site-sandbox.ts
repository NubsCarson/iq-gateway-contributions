import { createHash } from "node:crypto";
import { normalizeHost } from "./site-hosts";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// Non-document asset extensions served directly without apex-to-sandbox HTML
// redirects unless the caller explicitly requests an HTML document navigation.
const NON_DOCUMENT_EXTENSIONS = new Set([
  "css", "js", "mjs", "json", "png", "jpg", "jpeg", "gif", "webp", "avif",
  "ico", "woff", "woff2", "ttf", "eot", "mp4", "webm", "mp3", "wav", "ogg",
  "flac", "pdf", "wasm", "bin", "zip", "gz", "map", "txt", "xml",
]);

export function base32Lower(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

// Deterministic RFC-1123-safe 52-char lowercase base32 label for a Solana
// signature or EVM tx hash (256 bits of SHA-256 fits in 52 base32 chars,
// safely below the 63-char DNS label limit).
export function sandboxLabel(sig: string): string {
  return base32Lower(createHash("sha256").update(sig).digest()).slice(0, 52);
}

export function getSiteSandboxDomain(): string | null {
  const raw = process.env.SITE_SANDBOX_DOMAIN;
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/^\.+|\.+$/g, "");
  return cleaned || null;
}

function isDocumentNavigation(opts: {
  route: "site" | "view" | "render";
  rawPath: string;
  filePath?: string;
  accept?: string;
  secFetchDest?: string;
}): boolean {
  const accept = (opts.accept ?? "").toLowerCase();
  const dest = (opts.secFetchDest ?? "").toLowerCase();
  const wantsHtml = dest === "document" || dest === "iframe" || accept.includes("text/html") || accept.includes("application/xhtml+xml");
  const allowsDocument = !accept || wantsHtml || accept.includes("*/*");

  if (opts.route === "view") {
    return allowsDocument;
  }

  if (opts.route === "render") {
    if (opts.rawPath.toLowerCase().endsWith(".png") && !wantsHtml) {
      return false;
    }
    return allowsDocument || accept.includes("image/svg+xml");
  }

  // /site/:sig/*
  const cleanFile = (opts.filePath ?? "").replace(/^\/+/, "");
  if (cleanFile === "manifest") return false;
  if (!cleanFile) return allowsDocument;
  const lastSegment = cleanFile.split("/").pop() ?? "";
  const dot = lastSegment.lastIndexOf(".");
  if (dot <= 0) {
    // Extensionless route (e.g. SPA path /site/:sig/about).
    return allowsDocument;
  }
  const ext = lastSegment.slice(dot + 1).toLowerCase();
  if (NON_DOCUMENT_EXTENSIONS.has(ext)) {
    return wantsHtml;
  }
  return allowsDocument;
}

function canonicalRoutePath(route: "site" | "view" | "render", rawPath: string): string {
  const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  if (normalized === `/${route}` || normalized.startsWith(`/${route}/`)) {
    return normalized;
  }
  return `/${route}${normalized}`;
}

export function evaluateSiteSandbox(opts: {
  host?: string | null;
  route: "site" | "view" | "render";
  id: string;
  rawPath: string;
  filePath?: string;
  search?: string;
  method?: string;
  accept?: string;
  secFetchDest?: string;
  sandboxDomain?: string | null;
}):
  | { action: "pass" }
  | { action: "serve"; sandboxHost: string }
  | { action: "redirect"; location: string }
  | { action: "reject"; status: 400; message: string } {
  const domain = opts.sandboxDomain !== undefined ? opts.sandboxDomain : getSiteSandboxDomain();
  if (!domain) return { action: "pass" };

  const host = normalizeHost(opts.host);
  const suffix = `.${domain}`;
  const expected = sandboxLabel(opts.id);

  if (host && host.endsWith(suffix)) {
    const label = host.slice(0, -suffix.length);
    if (!label || label.includes(".") || label !== expected) {
      return { action: "reject", status: 400, message: "sandbox origin mismatch" };
    }
    return { action: "serve", sandboxHost: host };
  }

  const method = (opts.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return { action: "pass" };

  if (!isDocumentNavigation(opts)) return { action: "pass" };

  const path = canonicalRoutePath(opts.route, opts.rawPath);
  const search = opts.search ?? "";
  return { action: "redirect", location: `https://${expected}.${domain}${path}${search}` };
}

export function applySandboxHeaders(res: Response, sandboxHost: string): Response {
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("X-IQ-Sandbox-Origin", sandboxHost);
  const vary = headers.get("Vary");
  if (!vary) {
    headers.set("Vary", "Host");
  } else if (!vary.toLowerCase().split(",").map((s) => s.trim()).includes("host")) {
    headers.set("Vary", `${vary}, Host`);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export function checkRequestSandbox(
  req: { path: string; method: string; url: string; header: (name: string) => string | undefined },
  route: "site" | "view" | "render",
  id: string,
  filePath?: string,
): { response?: Response; sandboxHost?: string } {
  let search = "";
  try {
    search = new URL(req.url).search;
  } catch {}
  const decision = evaluateSiteSandbox({
    host: req.header("host"),
    route,
    id,
    rawPath: req.path,
    filePath,
    search,
    method: req.method,
    accept: req.header("accept"),
    secFetchDest: req.header("sec-fetch-dest"),
  });

  if (decision.action === "reject") {
    return {
      response: new Response(decision.message, {
        status: 400,
        headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
      }),
    };
  }
  if (decision.action === "redirect") {
    return {
      response: new Response(null, {
        status: 302,
        headers: {
          Location: decision.location,
          "Cache-Control": "public, max-age=300",
          Vary: "Host, Accept",
        },
      }),
    };
  }
  if (decision.action === "serve") {
    return { sandboxHost: decision.sandboxHost };
  }
  return {};
}
