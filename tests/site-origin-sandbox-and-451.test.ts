import "./helpers/cache-fixture";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import bs58 from "bs58";
import { base32Lower, evaluateSiteSandbox, getSiteSandboxDomain, sandboxLabel } from "../src/site-sandbox";
import { blockContent, unblockContent, listBlockedContent, setDiskCache } from "../src/cache";
import { upsertCatalogEntry, removeCatalogEntry } from "../src/cache/catalog";
import { adminRouter } from "../src/routes/admin";
import { dataRouter } from "../src/routes/data";
import { imgRouter } from "../src/routes/img";
import { metaRouter } from "../src/routes/meta";
import { siteRouter } from "../src/routes/site";
import { viewRouter } from "../src/routes/view";
import { renderRouter } from "../src/routes/render";
import { mediaRouter } from "../src/routes/media";
import { searchRouter } from "../src/routes/search";
import { getRpcMetrics } from "../src/chain/solana";
import type { ChainWrapper } from "../src/chain/wrappers";

function makeSig(seed: number): string {
  const bytes = new Uint8Array(64);
  for (let i = 0; i < 64; i++) bytes[i] = ((seed * 31 + i * 17) & 0xff) || 1;
  return bs58.encode(bytes);
}

const SIG_A = makeSig(401);
const SIG_B = makeSig(402);
const SIG_FILE = makeSig(403);
const SIG_FILE_2 = makeSig(406);
const SIG_MEDIA = makeSig(404);
const SIG_UNINDEXED = makeSig(405);

// Tiny valid 1x1 transparent PNG.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const savedSandboxDomain = process.env.SITE_SANDBOX_DOMAIN;
const savedAdminToken = process.env.ADMIN_TOKEN;
const createdBlocks = new Set<string>();

afterEach(async () => {
  if (savedSandboxDomain === undefined) delete process.env.SITE_SANDBOX_DOMAIN;
  else process.env.SITE_SANDBOX_DOMAIN = savedSandboxDomain;

  if (savedAdminToken === undefined) delete process.env.ADMIN_TOKEN;
  else process.env.ADMIN_TOKEN = savedAdminToken;

  for (const id of createdBlocks) {
    await unblockContent(id);
  }
  createdBlocks.clear();
});

function buildTestApp(mediaReadSpy?: () => Promise<Record<string, unknown> | null>) {
  const app = new Hono();
  app.route("/admin", adminRouter);
  app.route("/data", dataRouter);
  app.route("/img", imgRouter);
  app.route("/meta", metaRouter);
  app.route("/site", siteRouter);
  app.route("/view", viewRouter);
  app.route("/render", renderRouter);
  app.route("/search", searchRouter);

  const mediaApp = new Hono<{ Variables: { chain: Pick<ChainWrapper, "kind" | "network" | "readSingleRow"> } }>();
  mediaApp.use("*", async (c, next) => {
    c.set("chain", {
      kind: "solana",
      network: "solana",
      readSingleRow: mediaReadSpy ?? (async () => ({
        body: `data:image/png;base64,${PNG_1X1.toString("base64")}`,
      })),
    });
    await next();
  });
  mediaApp.route("/", mediaRouter);
  app.route("/media", mediaApp);
  return app;
}

describe("Origin-isolated subdomain sandboxes", () => {
  test("sandboxLabel derives a deterministic 52-char RFC-1123 lowercase base32 label", () => {
    const label = sandboxLabel(SIG_A);
    expect(label).toHaveLength(52);
    expect(label).toMatch(/^[a-z2-7]{52}$/);
    expect(label).toBe(sandboxLabel(SIG_A));
    expect(label).not.toBe(sandboxLabel(SIG_B));

    const expected = base32Lower(createHash("sha256").update(SIG_A).digest()).slice(0, 52);
    expect(label).toBe(expected);
  });

  test("opt-in env var SITE_SANDBOX_DOMAIN defaults to disabled and normalizes host", () => {
    delete process.env.SITE_SANDBOX_DOMAIN;
    expect(getSiteSandboxDomain()).toBeNull();

    process.env.SITE_SANDBOX_DOMAIN = "  HTTPS://Site.IQLabs.Dev/  ";
    expect(getSiteSandboxDomain()).toBe("site.iqlabs.dev");
  });

  test("apex /site, /view, and /render HTML navigations 302-redirect to isolated sandbox origin", async () => {
    const app = buildTestApp();
    await setDiskCache("site", SIG_A, JSON.stringify({
      indexPath: "index.html",
      files: { "index.html": SIG_FILE, "app.js": SIG_FILE },
    }));
    await setDiskCache("site-file", `v2:${SIG_FILE}`, Buffer.from("<h1>sandboxed</h1>"));
    await setDiskCache("view", SIG_A, Buffer.from("hello view"));
    await setDiskCache("render", `v2-png:${SIG_A}`, PNG_1X1);

    // Disabled by default: apex serves 200 directly.
    delete process.env.SITE_SANDBOX_DOMAIN;
    const directRes = await app.request(`http://gateway.iqlabs.dev/site/${SIG_A}/`);
    expect(directRes.status).toBe(200);

    // Enabled: apex document requests 302-redirect.
    process.env.SITE_SANDBOX_DOMAIN = "site.iqlabs.dev";
    const expectedLabel = sandboxLabel(SIG_A);

    const siteRes = await app.request(`http://gateway.iqlabs.dev/site/${SIG_A}/?tab=1`, {
      headers: { Host: "gateway.iqlabs.dev", Accept: "text/html" },
    });
    expect(siteRes.status).toBe(302);
    expect(siteRes.headers.get("location")).toBe(`https://${expectedLabel}.site.iqlabs.dev/site/${SIG_A}/?tab=1`);

    // Curl / fetch with Accept: */* on /site/:sig/ also redirects.
    const curlSiteRes = await app.request(`http://gateway.iqlabs.dev/site/${SIG_A}/`, {
      headers: { Host: "gateway.iqlabs.dev", Accept: "*/*" },
    });
    expect(curlSiteRes.status).toBe(302);
    expect(curlSiteRes.headers.get("location")).toBe(`https://${expectedLabel}.site.iqlabs.dev/site/${SIG_A}/`);

    // /site/:sig/manifest JSON endpoint stays directly readable on apex.
    const manifestRes = await app.request(`http://gateway.iqlabs.dev/site/${SIG_A}/manifest`, {
      headers: { Host: "gateway.iqlabs.dev", Accept: "application/json" },
    });
    expect(manifestRes.status).toBe(200);

    // Non-document asset fetch (e.g. Range/web-seed) stays directly readable on apex.
    const assetRes = await app.request(`http://gateway.iqlabs.dev/site/${SIG_A}/app.js`, {
      headers: { Host: "gateway.iqlabs.dev", Accept: "*/*" },
    });
    expect(assetRes.status).toBe(200);

    // /view/:sig and /render/:sig redirect to their sandbox subdomain.
    const viewRes = await app.request(`http://gateway.iqlabs.dev/view/${SIG_A}`, {
      headers: { Host: "gateway.iqlabs.dev", Accept: "text/html" },
    });
    expect(viewRes.status).toBe(302);
    expect(viewRes.headers.get("location")).toBe(`https://${expectedLabel}.site.iqlabs.dev/view/${SIG_A}`);

    const renderRes = await app.request(`http://gateway.iqlabs.dev/render/${SIG_A}`, {
      headers: { Host: "gateway.iqlabs.dev", Accept: "text/html" },
    });
    expect(renderRes.status).toBe(302);
    expect(renderRes.headers.get("location")).toBe(`https://${expectedLabel}.site.iqlabs.dev/render/${SIG_A}`);
  });

  test("matching sandbox host serves with strict security headers; mismatched label rejects with 400", async () => {
    const app = buildTestApp();
    process.env.SITE_SANDBOX_DOMAIN = "site.iqlabs.dev";

    const SIG_ISO = makeSig(407);
    await setDiskCache("site", SIG_ISO, JSON.stringify({
      indexPath: "index.html",
      files: { "index.html": SIG_FILE_2 },
    }));
    await setDiskCache("site-file", `v2:${SIG_FILE_2}`, Buffer.from("<h1>isolated</h1>"));
    await setDiskCache("view", SIG_ISO, Buffer.from("hello view"));

    const labelIso = sandboxLabel(SIG_ISO);
    const labelB = sandboxLabel(SIG_B);

    // Valid sandbox origin serves content with strict security headers.
    const okSite = await app.request(`https://${labelIso}.site.iqlabs.dev/site/${SIG_ISO}/`, {
      headers: { Host: `${labelIso}.site.iqlabs.dev`, Accept: "text/html" },
    });
    expect(okSite.status).toBe(200);
    expect(await okSite.text()).toBe("<h1>isolated</h1>");
    expect(okSite.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okSite.headers.get("referrer-policy")).toBe("no-referrer");
    expect(okSite.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(okSite.headers.get("x-iq-sandbox-origin")).toBe(`${labelIso}.site.iqlabs.dev`);

    const okView = await app.request(`https://${labelIso}.site.iqlabs.dev/view/${SIG_ISO}`, {
      headers: { Host: `${labelIso}.site.iqlabs.dev`, Accept: "text/html" },
    });
    expect(okView.status).toBe(200);
    expect(okView.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(okView.headers.get("x-iq-sandbox-origin")).toBe(`${labelIso}.site.iqlabs.dev`);

    // Cross-sandbox spoofing: requesting SIG_ISO under SIG_B's sandbox label -> 400.
    const spoofSite = await app.request(`https://${labelB}.site.iqlabs.dev/site/${SIG_ISO}/`, {
      headers: { Host: `${labelB}.site.iqlabs.dev`, Accept: "text/html" },
    });
    expect(spoofSite.status).toBe(400);
    expect(await spoofSite.text()).toContain("sandbox origin mismatch");

    const spoofView = await app.request(`https://${labelB}.site.iqlabs.dev/view/${SIG_ISO}`, {
      headers: { Host: `${labelB}.site.iqlabs.dev` },
    });
    expect(spoofView.status).toBe(400);

    const spoofRender = await app.request(`https://${labelB}.site.iqlabs.dev/render/${SIG_ISO}`, {
      headers: { Host: `${labelB}.site.iqlabs.dev` },
    });
    expect(spoofRender.status).toBe(400);

    // Multi-level subdomain spoofing is also rejected.
    const nested = evaluateSiteSandbox({
      host: `evil.${labelIso}.site.iqlabs.dev`,
      route: "site",
      id: SIG_ISO,
      rawPath: `/site/${SIG_ISO}/`,
      sandboxDomain: "site.iqlabs.dev",
    });
    expect(nested.action).toBe("reject");
  });
});

describe("Local content moderation DB and HTTP 451 enforcement", () => {
  test("admin block-data endpoints require Bearer ADMIN_TOKEN and persist to SQLite", async () => {
    const app = buildTestApp();
    process.env.ADMIN_TOKEN = "secret-mod-token";

    // Unauthenticated requests are rejected with 401.
    const noAuth = await app.request("/admin/block-data", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: SIG_A, reason: "dmca" }),
    });
    expect(noAuth.status).toBe(401);

    // PUT /admin/block-data blocks content.
    const putRes = await app.request("/admin/block-data", {
      method: "PUT",
      headers: {
        Authorization: "Bearer secret-mod-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: SIG_A, reason: "DMCA notice #42", source: "legal-team" }),
    });
    expect(putRes.status).toBe(200);
    const putJson = await putRes.json() as { ok: boolean; blocked: { id: string; reason: string; source: string } };
    expect(putJson.ok).toBe(true);
    expect(putJson.blocked.id).toBe(SIG_A);
    expect(putJson.blocked.reason).toBe("DMCA notice #42");
    expect(putJson.blocked.source).toBe("legal-team");
    createdBlocks.add(SIG_A);

    // GET /admin/block-data lists blocked content.
    const listRes = await app.request("/admin/block-data", {
      headers: { Authorization: "Bearer secret-mod-token" },
    });
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { items: Array<{ id: string; reason: string }>; count: number };
    expect(listJson.items.some((item) => item.id === SIG_A && item.reason === "DMCA notice #42")).toBe(true);

    // DELETE /admin/block-data/:id removes block.
    const delRes = await app.request(`/admin/block-data/${SIG_A}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer secret-mod-token" },
    });
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).removed).toBe(true);
    createdBlocks.delete(SIG_A);

    const remaining = await listBlockedContent();
    expect(remaining.some((item) => item.id === SIG_A)).toBe(false);
  });

  test("enforces HTTP 451 across /data, /img, /meta, /site, /view, /render, /media, and hides from /search without hitting RPC", async () => {
    let mediaChainCalls = 0;
    const app = buildTestApp(async () => {
      mediaChainCalls++;
      return { body: `data:image/png;base64,${PNG_1X1.toString("base64")}` };
    });
    process.env.ADMIN_TOKEN = "mod-secret";
    process.env.SITE_SANDBOX_DOMAIN = "site.iqlabs.dev";

    // Seed caches for SIG_B and a manifest referencing SIG_FILE.
    await setDiskCache("meta", `data:${SIG_B}`, JSON.stringify({
      data: "hello", metadata: "{}", signature: SIG_B, signer: "signer1", blockTime: 1, slot: 100,
    }));
    await setDiskCache("meta", SIG_B, JSON.stringify({ symbol: "TST", description: "test" }));
    await setDiskCache("img", SIG_B, PNG_1X1);
    await setDiskCache("site", SIG_B, JSON.stringify({ indexPath: "index.html", files: { "index.html": SIG_FILE } }));
    await setDiskCache("site-file", `v2:${SIG_FILE}`, Buffer.from("<h1>ok</h1>"));
    await setDiskCache("view", SIG_B, Buffer.from("viewer text"));
    await setDiskCache("render", `v2-png:${SIG_B}`, PNG_1X1);

    const uniqueToken = "moderationuniqueprobe991";
    await upsertCatalogEntry({
      kind: "row",
      id: SIG_B,
      dbroot: "iqchan",
      label: "moderated row",
      snippet: uniqueToken,
      body: uniqueToken,
    });

    // Sanity check: /search finds SIG_B before blocking.
    const searchBefore = await app.request(`/search?q=${uniqueToken}`);
    expect((await searchBefore.json()).hits.some((h: { id: string }) => h.id === SIG_B)).toBe(true);

    // Block SIG_B, SIG_MEDIA, and uncached SIG_UNINDEXED.
    await blockContent({ id: SIG_B, reason: "policy block", source: "operator" });
    await blockContent({ id: SIG_MEDIA, reason: "policy block", source: "operator" });
    await blockContent({ id: SIG_UNINDEXED, reason: "policy block", source: "operator" });
    createdBlocks.add(SIG_B);
    createdBlocks.add(SIG_MEDIA);
    createdBlocks.add(SIG_UNINDEXED);

    const rpcBefore = getRpcMetrics().totalCalls;

    // Every content route returns 451 with Cache-Control: no-store.
    for (const path of [
      `/data/${SIG_B}`,
      `/data/${SIG_UNINDEXED}`,
      `/img/${SIG_B}.png`,
      `/meta/${SIG_B}.json`,
      `/site/${SIG_B}/`,
      `/site/${SIG_B}/manifest`,
      `/view/${SIG_B}`,
      `/render/${SIG_B}`,
      `/media/${SIG_MEDIA}`,
    ]) {
      const res = await app.request(path, { headers: { Host: "gateway.iqlabs.dev", Accept: "text/html" } });
      expect(res.status).toBe(451);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    // Zero chain/RPC reads occurred while rejecting blocked content.
    expect(getRpcMetrics().totalCalls).toBe(rpcBefore);
    expect(mediaChainCalls).toBe(0);

    // FTS5 /search hides blocked IDs immediately.
    const searchWhileBlocked = await app.request(`/search?q=${uniqueToken}`);
    expect((await searchWhileBlocked.json()).hits.some((h: { id: string }) => h.id === SIG_B)).toBe(false);

    // Unblocking immediately restores 200 on /data and restores /search hits.
    await unblockContent(SIG_B);
    createdBlocks.delete(SIG_B);

    const restoredData = await app.request(`/data/${SIG_B}`);
    expect(restoredData.status).toBe(200);

    const searchAfter = await app.request(`/search?q=${uniqueToken}`);
    expect((await searchAfter.json()).hits.some((h: { id: string }) => h.id === SIG_B)).toBe(true);

    // Blocking a child file inside an unblocked manifest also returns 451.
    await blockContent({ id: SIG_FILE, reason: "child blocked" });
    createdBlocks.add(SIG_FILE);
    const labelB = sandboxLabel(SIG_B);
    const childBlockedRes = await app.request(`https://${labelB}.site.iqlabs.dev/site/${SIG_B}/`, {
      headers: { Host: `${labelB}.site.iqlabs.dev` },
    });
    expect(childBlockedRes.status).toBe(451);

    await removeCatalogEntry("row", SIG_B);
  });
});
