import "./helpers/cache-fixture";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import bs58 from "bs58";
import { setDiskCache } from "../src/cache";
import { parseManifest, serveManifestPath, siteRouter } from "../src/routes/site";
import { dataRouter } from "../src/routes/data";
import { imgRouter } from "../src/routes/img";
import { createSnsRouter } from "../src/routes/sns";
import {
  clampSnsTtlSeconds,
  getSnsNegativeTtlMs,
  parseSnsRecordValue,
  parseSolSiteLabel,
} from "../src/chain/solana/sns";

function makeSig(seed: number): string {
  const bytes = new Uint8Array(64);
  for (let i = 0; i < 64; i++) bytes[i] = ((seed * 37 + i * 19) & 0xff) || 1;
  return bs58.encode(bytes);
}

function sha256(input: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(input).digest("hex");
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const savedNegTtl = process.env.SNS_NEGATIVE_TTL_MS;
afterEach(() => {
  if (savedNegTtl === undefined) delete process.env.SNS_NEGATIVE_TTL_MS;
  else process.env.SNS_NEGATIVE_TTL_MS = savedNegTtl;
});

describe("Path Manifest v0.2.0 and strict 404 / fallback", () => {
  test("parseManifest preserves v0.2.0 fallback, contentType, sha256, and slot hints while staying v1-compatible", () => {
    const fileSig = makeSig(501);
    const fbSig = makeSig(502);
    const digest = sha256("hello v2");

    const v2 = parseManifest({
      manifest: "iq/paths",
      version: "0.2.0",
      index: { path: "index.html" },
      fallback: { id: fbSig, status: 404 },
      paths: {
        "index.html": {
          id: fileSig,
          contentType: "text/html; charset=utf-8",
          sha256: digest.toUpperCase(),
          slot: 474847480,
        },
        "custom.dat": {
          id: fbSig,
          contentType: "application/vnd.iq+custom",
        },
      },
    });

    expect(v2.version).toBe("0.2.0");
    expect(v2.indexPath).toBe("index.html");
    expect(v2.fallback).toEqual({ id: fbSig, status: 404 });
    expect(v2.files["index.html"]).toBe(fileSig);
    expect(v2.fileMeta?.["index.html"]).toEqual({
      contentType: "text/html; charset=utf-8",
      sha256: digest,
      slot: 474847480,
    });
    expect(v2.fileMeta?.["custom.dat"]).toEqual({
      contentType: "application/vnd.iq+custom",
    });

    // Legacy v1 manifest produces identical minimal shape.
    const v1 = parseManifest({
      index: { path: "index.html" },
      paths: { "index.html": { id: fileSig } },
    });
    expect(v1).toEqual({
      indexPath: "index.html",
      files: { "index.html": fileSig },
    });
  });

  test("v0.2.0 without fallback returns strict 404 for missing assets and routes; verifies sha256, contentType, and slot", async () => {
    const manifestSig = makeSig(503);
    const indexSig = makeSig(504);
    const badSig = makeSig(505);
    const customSig = makeSig(506);

    const htmlBuf = Buffer.from("<h1>v0.2.0 strict</h1>");
    const customBuf = Buffer.from("custom-bytes");
    const badBuf = Buffer.from("tampered-bytes");

    const parsed = parseManifest({
      manifest: "iq/paths",
      version: "0.2.0",
      index: { path: "index.html" },
      paths: {
        "index.html": { id: indexSig, sha256: sha256(htmlBuf), slot: 412000123 },
        "data/blob": { id: customSig, contentType: "application/x-iq-blob", sha256: sha256(customBuf) },
        "corrupt.txt": { id: badSig, sha256: sha256("expected-original") },
      },
    });
    await setDiskCache("site", manifestSig, JSON.stringify(parsed));
    await setDiskCache("site-file", `v2:${indexSig}`, htmlBuf);
    await setDiskCache("site-file", `v2:${customSig}`, customBuf);
    await setDiskCache("site-file", `v2:${badSig}`, badBuf);

    // Direct hit: exact Wayfinder headers + X-IQ-Slot.
    const indexRes = await serveManifestPath({ manifestSig, filePath: "/", spaFallback: true });
    expect(indexRes.status).toBe(200);
    const indexBody = Buffer.from(await indexRes.arrayBuffer());
    expect(indexBody.equals(htmlBuf)).toBe(true);
    expect(indexRes.headers.get("x-iq-digest")).toBe(`sha256=${sha256(htmlBuf)}`);
    expect(indexRes.headers.get("x-iq-resolved-id")).toBe(indexSig);
    expect(indexRes.headers.get("x-iq-verified")).toBe("true");
    expect(indexRes.headers.get("x-iq-slot")).toBe("412000123");

    // Per-path contentType override.
    const customRes = await serveManifestPath({ manifestSig, filePath: "/data/blob", spaFallback: true });
    expect(customRes.status).toBe(200);
    expect(customRes.headers.get("content-type")).toBe("application/x-iq-blob");
    expect(customRes.headers.get("x-iq-digest")).toBe(`sha256=${sha256(customBuf)}`);

    // SHA-256 mismatch rejects with 422 and never serves corrupted bytes.
    const corruptRes = await serveManifestPath({ manifestSig, filePath: "/corrupt.txt", spaFallback: true });
    expect(corruptRes.status).toBe(422);

    // Missing .js / .css / .png and missing extensionless routes return strict 404 when fallback is absent.
    for (const missing of ["/missing.js", "/styles/missing.css", "/img/missing.png", "/unknown-route"]) {
      const res = await serveManifestPath({ manifestSig, filePath: missing, spaFallback: true });
      expect(res.status).toBe(404);
    }
  });

  test("v0.2.0 explicit fallback serves custom status on document misses while keeping missing assets 404", async () => {
    const spaManifestSig = makeSig(507);
    const custom404ManifestSig = makeSig(508);
    const v1ManifestSig = makeSig(509);
    const indexSig = makeSig(510);
    const page404Sig = makeSig(511);

    const indexBuf = Buffer.from("<h1>SPA App</h1>");
    const page404Buf = Buffer.from("<h1>Custom 404</h1>");
    await setDiskCache("site-file", `v2:${indexSig}`, indexBuf);
    await setDiskCache("site-file", `v2:${page404Sig}`, page404Buf);

    // 1) v0.2.0 SPA manifest with explicit fallback status 200.
    await setDiskCache("site", spaManifestSig, JSON.stringify(parseManifest({
      version: "0.2.0",
      index: { path: "index.html" },
      fallback: { id: indexSig, status: 200 },
      paths: { "index.html": { id: indexSig } },
    })));

    const spaRoute = await serveManifestPath({ manifestSig: spaManifestSig, filePath: "/dashboard/settings", spaFallback: true });
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toBe("<h1>SPA App</h1>");

    const spaMissingJs = await serveManifestPath({ manifestSig: spaManifestSig, filePath: "/bundle.js", spaFallback: true });
    expect(spaMissingJs.status).toBe(404);

    // 2) v0.2.0 manifest with explicit custom 404 fallback page.
    await setDiskCache("site", custom404ManifestSig, JSON.stringify(parseManifest({
      version: "0.2.0",
      index: { path: "index.html" },
      fallback: { id: page404Sig, status: 404 },
      paths: {
        "index.html": { id: indexSig },
        "404.html": { id: page404Sig },
      },
    })));

    const custom404 = await serveManifestPath({ manifestSig: custom404ManifestSig, filePath: "/nope", spaFallback: true });
    expect(custom404.status).toBe(404);
    expect(await custom404.text()).toBe("<h1>Custom 404</h1>");

    // 3) Legacy v1 manifest keeps extensionless SPA fallback 200, but returns strict 404 for missing .css/.png.
    await setDiskCache("site", v1ManifestSig, JSON.stringify(parseManifest({
      index: { path: "index.html" },
      paths: { "index.html": { id: indexSig } },
    })));
    const v1Route = await serveManifestPath({ manifestSig: v1ManifestSig, filePath: "/about", spaFallback: true });
    expect(v1Route.status).toBe(200);
    const v1MissingPng = await serveManifestPath({ manifestSig: v1ManifestSig, filePath: "/logo.png", spaFallback: true });
    expect(v1MissingPng.status).toBe(404);
  });
});

describe("Wayfinder verifiable response headers across /data, /img, /site, and *.sol.site", () => {
  test("emits exact X-IQ-Digest, X-IQ-Resolved-Id, X-IQ-Verified, and X-IQ-Slot on /data, /img, and /site", async () => {
    const app = new Hono();
    app.route("/data", dataRouter);
    app.route("/img", imgRouter);
    app.route("/site", siteRouter);

    const dataSig = makeSig(520);
    const imgSig = makeSig(521);
    const siteSig = makeSig(522);
    const fileSig = makeSig(523);

    const payload = {
      data: "hello wayfinder",
      metadata: JSON.stringify({ filename: "test.txt" }),
      signature: dataSig,
      signer: "Signer1111111111111111111111111111111111111",
      blockTime: 1795846325,
      slot: 474847480,
    };
    await setDiskCache("meta", `data:${dataSig}`, JSON.stringify(payload));
    await setDiskCache("img", imgSig, PNG_1X1);

    const fileBytes = Buffer.from("console.log('verified');");
    await setDiskCache("site", siteSig, JSON.stringify(parseManifest({
      version: "0.2.0",
      index: { path: "app.js" },
      paths: { "app.js": { id: fileSig, slot: 474847500 } },
    })));
    await setDiskCache("site-file", `v2:${fileSig}`, fileBytes);

    // /data/:sig
    const dataRes = await app.request(`/data/${dataSig}`);
    expect(dataRes.status).toBe(200);
    const dataBody = Buffer.from(await dataRes.arrayBuffer());
    expect(dataRes.headers.get("x-iq-digest")).toBe(`sha256=${sha256(dataBody)}`);
    expect(dataRes.headers.get("x-iq-resolved-id")).toBe(dataSig);
    expect(dataRes.headers.get("x-iq-verified")).toBe("true");
    expect(dataRes.headers.get("x-iq-slot")).toBe("474847480");

    // /img/:sig
    const imgRes = await app.request(`/img/${imgSig}.png`);
    expect(imgRes.status).toBe(200);
    const imgBody = Buffer.from(await imgRes.arrayBuffer());
    expect(imgBody.equals(PNG_1X1)).toBe(true);
    expect(imgRes.headers.get("x-iq-digest")).toBe(`sha256=${sha256(imgBody)}`);
    expect(imgRes.headers.get("x-iq-resolved-id")).toBe(imgSig);
    expect(imgRes.headers.get("x-iq-verified")).toBe("true");

    // /site/:sig/*
    const siteRes = await app.request(`/site/${siteSig}/app.js`);
    expect(siteRes.status).toBe(200);
    const siteBody = Buffer.from(await siteRes.arrayBuffer());
    expect(siteRes.headers.get("x-iq-digest")).toBe(`sha256=${sha256(siteBody)}`);
    expect(siteRes.headers.get("x-iq-resolved-id")).toBe(fileSig);
    expect(siteRes.headers.get("x-iq-verified")).toBe("true");
    expect(siteRes.headers.get("x-iq-slot")).toBe("474847500");

    // *.sol.site style call with resolvedIdOverride + resolvedTtlSeconds
    const solSiteRes = await serveManifestPath({
      manifestSig: siteSig,
      filePath: "/app.js",
      resolvedIdOverride: siteSig,
      resolvedTtlSeconds: 900,
    });
    expect(solSiteRes.status).toBe(200);
    expect(solSiteRes.headers.get("x-iq-resolved-id")).toBe(siteSig);
    expect(solSiteRes.headers.get("x-iq-resolved-ttl")).toBe("900");
    expect(solSiteRes.headers.get("x-iq-digest")).toBe(`sha256=${sha256(fileBytes)}`);
    expect(solSiteRes.headers.get("x-iq-verified")).toBe("true");
  });
});

describe("ArNS-inspired SNS hardening (undernames, TTL clamping, negative cache)", () => {
  test("parseSolSiteLabel parses bare domains and single-label undernames while rejecting invalid names", () => {
    expect(parseSolSiteLabel("nubbies")).toEqual({ domain: "nubbies", undername: null });
    expect(parseSolSiteLabel("app_nubbies")).toEqual({ domain: "nubbies", undername: "app" });
    expect(parseSolSiteLabel("v2-beta_my-site.sol.site")).toEqual({ domain: "my-site", undername: "v2-beta" });
    expect(parseSolSiteLabel("_nubbies")).toBeNull();
    expect(parseSolSiteLabel("app_")).toBeNull();
    expect(parseSolSiteLabel("a_b_c")).toBeNull();
    expect(parseSolSiteLabel("-bad")).toBeNull();
    expect(parseSolSiteLabel("a".repeat(64))).toBeNull();
  });

  test("clampSnsTtlSeconds enforces 60s..86400s bounds and parseSnsRecordValue parses undernames + TTLs", () => {
    expect(clampSnsTtlSeconds(10)).toBe(60);
    expect(clampSnsTtlSeconds(600)).toBe(600);
    expect(clampSnsTtlSeconds(999999)).toBe(86400);
    expect(clampSnsTtlSeconds(undefined)).toBe(300);

    const rootSig = makeSig(530);
    const appSig = makeSig(531);
    const jsonRecord = JSON.stringify({
      id: rootSig,
      ttl: 1200,
      undernames: {
        app: { id: appSig, path: "/app.html", ttl: 30 },
        frozen: { id: appSig, ttl: 200000 },
      },
    });

    const rootParsed = parseSnsRecordValue(jsonRecord, null);
    expect(rootParsed).toEqual({ pointer: rootSig, sig: rootSig, recordPath: "", ttlSeconds: 1200 });

    const appParsed = parseSnsRecordValue(jsonRecord, "app");
    expect(appParsed).toEqual({ pointer: `${appSig}/app.html`, sig: appSig, recordPath: "app.html", ttlSeconds: 60 });

    const frozenParsed = parseSnsRecordValue(jsonRecord, "frozen");
    expect(frozenParsed?.ttlSeconds).toBe(86400);

    expect(parseSnsRecordValue(jsonRecord, "missing")).toBeNull();

    // Plain record with inline ttl= token.
    const plain = parseSnsRecordValue(`https://gateway.iqlabs.dev/site/${rootSig}/index.html ttl=720`, null);
    expect(plain).toEqual({ pointer: `${rootSig}/index.html`, sig: rootSig, recordPath: "index.html", ttlSeconds: 720 });
  });

  test("/sns/tls-check supports undernames, emits X-IQ-Resolved-Id/TTL, and negative-caches misses for SNS_NEGATIVE_TTL_MS", async () => {
    process.env.SNS_NEGATIVE_TTL_MS = "80";
    expect(getSnsNegativeTtlMs()).toBe(80);

    const appSig = makeSig(540);
    let lookups = 0;
    const router = createSnsRouter({
      resolveDomainPointerMeta: async (label) => {
        lookups++;
        if (label === "app_nubbies") {
          return { pointer: appSig, ttlSeconds: 180, domain: "nubbies", undername: "app" };
        }
        return null;
      },
      resolveSolSiteTarget: async (label) => {
        if (label === "app_nubbies") {
          return { sig: appSig, recordPath: "index.html", ttlSeconds: 180, domain: "nubbies", undername: "app" };
        }
        return null;
      },
    });

    // Undername resolves cleanly under *.sol.site wildcard with provenance headers.
    const okRes = await router.request("/tls-check?domain=app_nubbies.sol.site");
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-iq-resolved-id")).toBe(appSig);
    expect(okRes.headers.get("x-iq-resolved-ttl")).toBe("180");
    expect(lookups).toBe(1);

    // Unknown random domain hits resolver once, then negative cache blocks subsequent RPC calls.
    const miss1 = await router.request("/tls-check?domain=rand-dos-999.sol.site");
    expect(miss1.status).toBe(403);
    expect(lookups).toBe(2);

    const miss2 = await router.request("/tls-check?domain=rand-dos-999.sol.site");
    expect(miss2.status).toBe(403);
    expect(lookups).toBe(2); // Negative cache prevented a second RPC lookup.

    // After SNS_NEGATIVE_TTL_MS expires, lookup runs again.
    await new Promise((r) => setTimeout(r, 100));
    const miss3 = await router.request("/tls-check?domain=rand-dos-999.sol.site");
    expect(miss3.status).toBe(403);
    expect(lookups).toBe(3);

    // /sns/:domain/pointer and /sns/:domain/record support undernames + emit headers.
    const ptrRes = await router.request("/app_nubbies/pointer");
    expect(ptrRes.status).toBe(200);
    expect(ptrRes.headers.get("x-iq-resolved-id")).toBe(appSig);
    expect(ptrRes.headers.get("x-iq-resolved-ttl")).toBe("180");
    expect(await ptrRes.json()).toEqual({
      domain: "nubbies.sol",
      undername: "app",
      pointer: appSig,
      ttl: 180,
    });

    const recRes = await router.request("/app_nubbies/record");
    expect(recRes.status).toBe(302);
    expect(recRes.headers.get("location")).toBe(`/site/${appSig}/index.html`);
    expect(recRes.headers.get("x-iq-resolved-id")).toBe(appSig);
    expect(recRes.headers.get("x-iq-resolved-ttl")).toBe("180");
  });

  test("resolves Bonfida V2 Punycode TXT undernames and negative-caches AccountDoesNotExist misses over RPC", () => {
    const { mkdtempSync, rmSync } = require("node:fs");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    const root = mkdtempSync(join(tmpdir(), "iq-sns-v2-"));
    try {
      const script = `
        import { strict as assert } from "node:assert";
        import { Keypair } from "@solana/web3.js";
        import { Record, getDomainKeySync, getRecordV2Key, serializeRecordV2Content } from "@bonfida/spl-name-service";
        import { Validation } from "@bonfida/sns-records";
        import bs58 from "bs58";

        const makeSig = (seed) => {
          const b = new Uint8Array(64);
          for (let i = 0; i < 64; i++) b[i] = ((seed * 37 + i * 19) & 0xff) || 1;
          return bs58.encode(b);
        };
        const rootSig = makeSig(550);
        const appSig = makeSig(551);
        const owner = Keypair.generate().publicKey;
        const parentKey = getDomainKeySync("nubbies").pubkey;
        const txtKey = getRecordV2Key("nubbies", Record.TXT);

        const nameData = Buffer.alloc(96);
        owner.toBuffer().copy(nameData, 32);
        const content = serializeRecordV2Content(
          JSON.stringify({ id: rootSig, ttl: 600, undernames: { app: { id: appSig, ttl: 180 } } }),
          Record.TXT,
        );
        const headerBuf = Buffer.alloc(8);
        headerBuf.writeUInt16LE(Validation.Solana, 0);
        headerBuf.writeUInt16LE(Validation.None, 2);
        headerBuf.writeUInt32LE(content.length, 4);
        const recData = Buffer.concat([Buffer.alloc(96), headerBuf, owner.toBuffer(), content]);
        const accounts = new Map([
          [parentKey.toBase58(), nameData],
          [txtKey.toBase58(), recData],
        ]);
        const acctVal = (k) => {
          const buf = accounts.get(k);
          if (!buf) return null;
          return { data: [buf.toString("base64"), "base64"], executable: false, lamports: 1, owner: "namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX", rentEpoch: 0 };
        };

        let rpcCount = 0;
        const srv = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          async fetch(req) {
            const body = await req.json();
            const handle = (item) => {
              rpcCount++;
              if (item.method === "getAccountInfo") {
                return { jsonrpc: "2.0", id: item.id, result: { context: { slot: 1 }, value: acctVal(item.params[0]) } };
              }
              if (item.method === "getMultipleAccounts") {
                return { jsonrpc: "2.0", id: item.id, result: { context: { slot: 1 }, value: item.params[0].map(acctVal) } };
              }
              if (item.method === "getTokenLargestAccounts") {
                return { jsonrpc: "2.0", id: item.id, result: { context: { slot: 1 }, value: [] } };
              }
              return { jsonrpc: "2.0", id: item.id, result: null };
            };
            return Response.json(Array.isArray(body) ? body.map(handle) : handle(body));
          },
        });

        try {
          process.env.SOLANA_RPC_ENDPOINT = srv.url.toString();
          delete process.env.HELIUS_API_KEY;
          delete process.env.HELIUS_API_KEYS;
          process.env.SNS_NEGATIVE_TTL_MS = "60000";

          const { resolveSolSiteTarget, resolveDomainPointerMeta } = await import("./src/chain/solana/sns");
          const siteTarget = await resolveSolSiteTarget("app_nubbies");
          assert.deepEqual(siteTarget, {
            sig: appSig,
            recordPath: "",
            ttlSeconds: 180,
            domain: "nubbies",
            undername: "app",
          });

          const ptrMeta = await resolveDomainPointerMeta("app_nubbies");
          assert.deepEqual(ptrMeta, {
            pointer: appSig,
            ttlSeconds: 180,
            domain: "nubbies",
            undername: "app",
          });

          const beforeMiss = rpcCount;
          const miss1 = await resolveDomainPointerMeta("does-not-exist-999");
          assert.equal(miss1, null);
          assert.ok(rpcCount > beforeMiss);

          const afterMiss1 = rpcCount;
          const miss2 = await resolveDomainPointerMeta("does-not-exist-999");
          assert.equal(miss2, null);
          assert.equal(rpcCount, afterMiss1, "AccountDoesNotExist miss must be negative-cached");
        } finally {
          srv.stop(true);
        }
        process.exit(0);
      `;
      const res = Bun.spawnSync([process.execPath, "--eval", script], {
        cwd: process.cwd(),
        env: { ...process.env, CACHE_DIR: join(root, "cache") },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (res.exitCode !== 0) {
        throw new Error(new TextDecoder().decode(res.stderr) || new TextDecoder().decode(res.stdout));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
