import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BorshAccountsCoder, BorshInstructionCoder, BN } from "@coral-xyz/anchor";
import { contract } from "@iqlabs-official/solana-sdk";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";

import {
  IMMUTABLE_CACHE_CONTROL,
  generateETag,
  matchesIfNoneMatch,
  notModifiedResponse,
} from "../src/http-etag";
import { setDiskCache } from "../src/cache";
import { extractConnectionPdasFromTx } from "../src/chain/solana/reader";
import { decodeConnectionAccount, decodeTableOrConnectionMeta } from "../src/chain/solana/meta";
import { extractBackfillCodeIn } from "../src/backfill";
import { dataRouter } from "../src/routes/data";
import { imgRouter } from "../src/routes/img";
import { metaRouter } from "../src/routes/meta";
import { tokenMetaRouter } from "../src/routes/token-meta";
import { siteRouter, parseManifest, serveManifestPath } from "../src/routes/site";
import { resolveMintTokenProgram } from "../src/routes/gate";
import { parseTableRefreshIntervalMs } from "../src/utils";

const PROGRAM_ID = new PublicKey("9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs");
const ixCoder = new BorshInstructionCoder(contract.IQ_IDL);
const accCoder = new BorshAccountsCoder(contract.IQ_IDL);

function makeFakeSig(seed: number): string {
  const bytes = new Uint8Array(64);
  for (let i = 0; i < 64; i++) bytes[i] = ((seed * 37 + i * 19 + 11) & 0xff) || 1;
  return bs58.encode(bytes);
}

function make1x1Png(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
}

function runIsolated(script: string, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "iq-pr7-solchat-etag-"));
  const cacheDir = join(root, "cache");
  try {
    const res = Bun.spawnSync([process.execPath, "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, CACHE_DIR: cacheDir, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(res.stdout);
    const stderr = new TextDecoder().decode(res.stderr);
    if (res.exitCode !== 0) {
      throw new Error(`isolated test failed (${res.exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    }
    return { stdout, stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("GW-7 Lane-1: Standardized immutable HTTP caching (ETag + If-None-Match -> 304)", () => {
  test("generateETag emits deterministic sha256-<64-hex> and matchesIfNoneMatch handles strong, weak, lists, and *", () => {
    const payload = Buffer.from("hello-iq-gateway");
    const expectedHex = createHash("sha256").update(payload).digest("hex");
    const etag = generateETag(payload);

    expect(etag).toBe(`"sha256-${expectedHex}"`);
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch(`W/${etag}`, etag)).toBe(true);
    expect(matchesIfNoneMatch(`"other", W/${etag}, "third"`, etag)).toBe(true);
    expect(matchesIfNoneMatch("*", etag)).toBe(true);
    expect(matchesIfNoneMatch('"sha256-0000"', etag)).toBe(false);
    expect(matchesIfNoneMatch(null, etag)).toBe(false);

    const res304 = notModifiedResponse(etag, IMMUTABLE_CACHE_CONTROL);
    expect(res304.status).toBe(304);
    expect(res304.headers.get("ETag")).toBe(etag);
    expect(res304.headers.get("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);
  });

  test("/data, /img, /meta, /token-meta, and /site emit sha256 ETag + immutable Cache-Control and return 304 with 0 body bytes", async () => {
    const sigData = makeFakeSig(101);
    const sigImg = makeFakeSig(102);
    const sigMeta = makeFakeSig(103);
    const sigTokenMeta = makeFakeSig(107);
    const sigManifest = makeFakeSig(104);
    const sigHtml = makeFakeSig(105);
    const sigJs = makeFakeSig(106);

    await setDiskCache("meta", `data:${sigData}`, Buffer.from(JSON.stringify({
      data: "immutable-payload-v7",
      metadata: JSON.stringify({ filename: "hello.txt" }),
      signature: sigData,
      signer: Keypair.generate().publicKey.toBase58(),
      blockTime: 1796000000,
      slot: 475000001,
    })));

    const png = make1x1Png();
    await setDiskCache("img", sigImg, png);

    await setDiskCache("meta", sigMeta, JSON.stringify({
      filename: "card.png",
      symbol: "IQV7",
      description: "Immutable ETag test",
    }));

    const tokenMetaJson = JSON.stringify({ name: "IQ Token", symbol: "IQ" });
    await setDiskCache("meta", `token-meta:${sigTokenMeta}`, tokenMetaJson);

    const parsedManifest = parseManifest({
      index: { path: "index.html" },
      paths: {
        "index.html": { id: sigHtml },
        "app.js": { id: sigJs },
      },
    });
    await setDiskCache("site", sigManifest, Buffer.from(JSON.stringify(parsedManifest)));
    await setDiskCache("site-file", `v2:${sigHtml}`, Buffer.from("<html><body>hi</body></html>"));
    await setDiskCache("site-file", `v2:${sigJs}`, Buffer.from("console.log('iq');"));

    // 1. /data/:sig
    const d1 = await dataRouter.request(`/${sigData}`);
    expect(d1.status).toBe(200);
    const dEtag = d1.headers.get("ETag")!;
    expect(dEtag).toMatch(/^"sha256-[0-9a-f]{64}"$/);
    expect(d1.headers.get("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);
    expect(dEtag).toBe(generateETag(await d1.text()));

    const d2 = await dataRouter.request(`/${sigData}`, { headers: { "If-None-Match": `W/${dEtag}` } });
    expect(d2.status).toBe(304);
    expect(d2.headers.get("ETag")).toBe(dEtag);
    expect(d2.headers.get("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);
    expect((await d2.arrayBuffer()).byteLength).toBe(0);

    // 2. /img/:sig.png
    const i1 = await imgRouter.request(`/${sigImg}.png`);
    expect(i1.status).toBe(200);
    const iEtag = i1.headers.get("ETag")!;
    expect(iEtag).toBe(generateETag(png));
    expect(i1.headers.get("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);

    const i2 = await imgRouter.request(`/${sigImg}.png`, { headers: { "If-None-Match": iEtag } });
    expect(i2.status).toBe(304);
    expect(i2.headers.get("ETag")).toBe(iEtag);
    expect((await i2.arrayBuffer()).byteLength).toBe(0);

    // 3. /meta/:sig.json
    const m1 = await metaRouter.request(`/${sigMeta}.json`);
    expect(m1.status).toBe(200);
    const mEtag = m1.headers.get("ETag")!;
    expect(mEtag).toMatch(/^"sha256-[0-9a-f]{64}"$/);
    expect(m1.headers.get("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);

    const m2 = await metaRouter.request(`/${sigMeta}.json`, { headers: { "If-None-Match": mEtag } });
    expect(m2.status).toBe(304);
    expect(m2.headers.get("ETag")).toBe(mEtag);
    expect((await m2.arrayBuffer()).byteLength).toBe(0);

    // 4. /token-meta/:sig.json
    const tm1 = await tokenMetaRouter.request(`/${sigTokenMeta}.json`);
    expect(tm1.status).toBe(200);
    const tmEtag = tm1.headers.get("ETag")!;
    expect(tmEtag).toBe(generateETag(tokenMetaJson));
    const tm2 = await tokenMetaRouter.request(`/${sigTokenMeta}.json`, { headers: { "If-None-Match": tmEtag } });
    expect(tm2.status).toBe(304);
    expect((await tm2.arrayBuffer()).byteLength).toBe(0);

    // 5. /site/:sig/* (immutable content-addressed site route, including HTML & JS)
    const sHtml1 = await siteRouter.request(`/${sigManifest}/index.html`);
    expect(sHtml1.status).toBe(200);
    const sHtmlEtag = sHtml1.headers.get("ETag")!;
    expect(sHtmlEtag).toBe(generateETag("<html><body>hi</body></html>"));
    expect(sHtml1.headers.get("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);

    const sHtml2 = await siteRouter.request(`/${sigManifest}/index.html`, {
      headers: { "If-None-Match": sHtmlEtag },
    });
    expect(sHtml2.status).toBe(304);
    expect(sHtml2.headers.get("ETag")).toBe(sHtmlEtag);
    expect(sHtml2.headers.get("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);
    expect((await sHtml2.arrayBuffer()).byteLength).toBe(0);

    const sJs1 = await siteRouter.request(`/${sigManifest}/app.js`);
    expect(sJs1.status).toBe(200);
    expect(sJs1.headers.get("ETag")).toBe(generateETag("console.log('iq');"));
    expect(sJs1.headers.get("Cache-Control")).toBe(IMMUTABLE_CACHE_CONTROL);

    // Mutable *.sol.site HTML path (immutable omitted) keeps short 300s Cache-Control.
    const mutableHtml = await serveManifestPath({
      manifestSig: sigManifest,
      filePath: "/index.html",
      spaFallback: true,
    });
    expect(mutableHtml.status).toBe(200);
    expect(mutableHtml.headers.get("Cache-Control")).toBe("public, max-age=300");
  });
});

describe("GW-7 Lane-1: SolChat Connection PDA, wallet_connection_code_in, Token-2022 gate, Alpenglow refresh, SSE fan-out", () => {
  test("extractBackfillCodeIn preserves wallet_connection_code_in SolChat DM metadata", () => {
    const writer = Keypair.generate().publicKey.toBase58();
    const dbRoot = Keypair.generate().publicKey.toBase58();
    const connectionTable = Keypair.generate().publicKey.toBase58();
    const dmMeta = JSON.stringify({
      data: JSON.stringify({ ciphertext: "enc-dm-body", nonce: "n1" }),
      kind: "dm",
      app: "solchat",
    });
    const ixData = ixCoder.encode("wallet_connection_code_in", {
      db_root_id: Buffer.from("solchat"),
      connection_seed: Buffer.from("dm-seed-123"),
      on_chain_path: "",
      metadata: dmMeta,
      session: null,
    });

    const accountKeys = [
      writer,
      Keypair.generate().publicKey.toBase58(),
      Keypair.generate().publicKey.toBase58(),
      Keypair.generate().publicKey.toBase58(),
      Keypair.generate().publicKey.toBase58(),
      Keypair.generate().publicKey.toBase58(),
      dbRoot,
      connectionTable,
      PROGRAM_ID.toBase58(),
    ];

    const fakeTx = {
      version: 1,
      slot: 475_000_500,
      blockTime: 1796000500,
      meta: { err: null },
      transaction: {
        signatures: [makeFakeSig(301)],
        message: {
          accountKeys,
          compiledInstructions: [{
            programIdIndex: 8,
            accountKeyIndexes: [0, 1, 2, 3, 4, 5, 6, 7],
            data: bs58.encode(ixData),
          }],
        },
      },
    };

    const extracted = extractBackfillCodeIn(fakeTx, (raw) => ixCoder.decode(Buffer.from(bs58.decode(raw))))!;
    expect(extracted.instructionName).toBe("wallet_connection_code_in");
    expect(extracted.tablePda).toBe(connectionTable);
    expect(extracted.signer).toBe(writer);
    expect(extracted.dbRootIdHex).toBe(Buffer.from("solchat").toString("hex"));
    expect(extracted.connectionSeedHex).toBe(Buffer.from("dm-seed-123").toString("hex"));
    expect(extracted.metadata).toBe(dmMeta);
    expect(extracted.inlineData).toBe(JSON.stringify({ ciphertext: "enc-dm-body", nonce: "n1" }));
  });

  test("extractConnectionPdasFromTx reads request_connection idx 3, manage_connection idx 1, and wallet_connection_code_in idx 7", () => {
    const dbRoot = Keypair.generate().publicKey.toBase58();
    const connReq = Keypair.generate().publicKey.toBase58();
    const connManage = Keypair.generate().publicKey.toBase58();
    const connWrite = Keypair.generate().publicKey.toBase58();

    const reqIx = ixCoder.encode("request_connection", {
      db_root_id: Buffer.from("solchat"),
      connection_seed: Buffer.from("s1"),
      receiver: Keypair.generate().publicKey,
      table_name: Buffer.from("dm"),
      column_names: [Buffer.from("msg")],
      id_col: Buffer.from("id"),
      ext_keys: [],
      user_payload: Buffer.from(""),
    });
    const manageIx = ixCoder.encode("manage_connection", {
      db_root_id: Buffer.from("solchat"),
      connection_seed: Buffer.from("s2"),
      new_status: 1,
    });
    const writeIx = ixCoder.encode("wallet_connection_code_in", {
      db_root_id: Buffer.from("solchat"),
      connection_seed: Buffer.from("s3"),
      on_chain_path: "",
      metadata: "{}",
      session: null,
    });

    const keys = [
      Keypair.generate().publicKey.toBase58(),
      Keypair.generate().publicKey.toBase58(),
      dbRoot,
      connReq,
      connManage,
      connWrite,
      PROGRAM_ID.toBase58(),
    ];

    const tx = {
      meta: { err: null },
      transaction: {
        message: {
          accountKeys: keys,
          compiledInstructions: [
            { programIdIndex: 6, accountKeyIndexes: [0, 1, 2, 3, 0, 0, 0, 0, 0, 0], data: bs58.encode(reqIx) },
            { programIdIndex: 6, accountKeyIndexes: [2, 4, 1], data: bs58.encode(manageIx) },
            { programIdIndex: 6, accountKeyIndexes: [1, 0, 0, 0, 0, 0, 2, 5], data: bs58.encode(writeIx) },
          ],
        },
      },
    };

    const pdas = extractConnectionPdasFromTx(tx);
    expect(pdas).toEqual([connReq, connManage, connWrite]);
    expect(pdas).not.toContain(dbRoot);
  });

  test("decodeConnectionAccount and decodeTableOrConnectionMeta decode Connection PDAs including lastTimestamp", async () => {
    const partyA = Keypair.generate().publicKey;
    const partyB = Keypair.generate().publicKey;
    const rawBuf = await accCoder.encode("Connection", {
      db_root_id: Buffer.from("solchat"),
      column_names: [Buffer.from("ciphertext"), Buffer.from("nonce")],
      id_col: Buffer.from("id"),
      ext_keys: [Buffer.from("ref")],
      name: Buffer.from("dm-room-1"),
      gate: {
        mint: new PublicKey("11111111111111111111111111111111"),
        amount: new BN(0),
        gate_type: 0,
      },
      party_a: partyA,
      party_b: partyB,
      status: 1,
      requester: 0,
      blocker: 2,
      last_timestamp: new BN(1796000999),
    });

    const decoded = decodeConnectionAccount(rawBuf);
    expect(decoded.dbRootId).toBe("solchat");
    expect(decoded.name).toBe("dm-room-1");
    expect(decoded.columns).toEqual(["ciphertext", "nonce"]);
    expect(decoded.partyA).toBe(partyA.toBase58());
    expect(decoded.partyB).toBe(partyB.toBase58());
    expect(decoded.status).toBe("approved");
    expect(decoded.requester).toBe("a");
    expect(decoded.blocker).toBe("none");
    expect(decoded.lastTimestamp).toBe(1796000999);

    const meta = decodeTableOrConnectionMeta(rawBuf);
    expect(meta?.accountType).toBe("connection");
    expect(meta?.lastTimestamp).toBe(1796000999);
    expect(meta?.partyA).toBe(partyA.toBase58());
    expect(meta?.status).toBe("approved");
    expect(decodeTableOrConnectionMeta(Buffer.from([1, 2, 3, 4]))).toBeNull();
  });

  test("parseTableRefreshIntervalMs preserves 30s default and supports post-Alpenglow 150ms tuning", () => {
    expect(parseTableRefreshIntervalMs(undefined)).toBe(30_000);
    expect(parseTableRefreshIntervalMs("")).toBe(30_000);
    expect(parseTableRefreshIntervalMs("150")).toBe(150);
    expect(parseTableRefreshIntervalMs("50")).toBe(50);
    expect(parseTableRefreshIntervalMs("10")).toBe(30_000);
    expect(parseTableRefreshIntervalMs("abc")).toBe(30_000);
  });

  test("resolveMintTokenProgram supports both SPL Token and Token-2022 mints", async () => {
    const mint = Keypair.generate().publicKey;
    const t22Conn = { getAccountInfo: async () => ({ owner: TOKEN_2022_PROGRAM_ID }) } as any;
    const legacyConn = { getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID }) } as any;
    const missingConn = { getAccountInfo: async () => null } as any;

    expect((await resolveMintTokenProgram(t22Conn, mint)).equals(TOKEN_2022_PROGRAM_ID)).toBe(true);
    expect((await resolveMintTokenProgram(legacyConn, mint)).equals(TOKEN_PROGRAM_ID)).toBe(true);
    expect((await resolveMintTokenProgram(missingConn, mint)).equals(TOKEN_PROGRAM_ID)).toBe(true);
  });

  test("backgroundRefresh respects TABLE_REFRESH_INTERVAL_MS and fans out new external rows oldest-first to SSE subscribers", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { mock } from "bun:test";
      import { Keypair } from "@solana/web3.js";

      const pda = Keypair.generate().publicKey.toBase58();
      let sigs = ["sig-1"];
      let lastTs = 100;
      const rows = new Map([
        ["sig-1", { __txSignature: "sig-1", seq: 1 }],
        ["sig-2", { __txSignature: "sig-2", seq: 2 }],
        ["sig-3", { __txSignature: "sig-3", seq: 3 }],
      ]);

      const solanaChain = await import("./src/chain/solana");
      mock.module("./src/chain/solana", () => ({
        ...solanaChain,
        fetchRecentSignatures: async () => [...sigs],
        readMultipleRows: async (req) => new Map(req.map((s) => [s, rows.get(s) ?? null])),
        getTableMetaCached: async () => ({ name: "dm", columns: [], idCol: "id", lastTimestamp: lastTs, gate: null }),
      }));

      const { tableRouter } = await import("./src/routes/table");

      // Warm head page with sig-1
      const warm = await tableRouter.request("/" + pda + "/rows?limit=5");
      assert.equal(warm.status, 200);

      // Open SSE stream on /:pda/subscribe
      const sseController = new AbortController();
      const sseRes = await tableRouter.request("/" + pda + "/subscribe", { signal: sseController.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();

      // Read initial hello event
      const firstChunk = await reader.read();
      assert.ok(decoder.decode(firstChunk.value).includes("hello"));

      // Simulate 2 externally written rows (newest-first: sig-3, sig-2, sig-1) after 60ms (> 50ms interval)
      await new Promise((r) => setTimeout(r, 70));
      sigs = ["sig-3", "sig-2", "sig-1"];
      lastTs = 200;

      // Trigger throttled backgroundRefresh via cached head hit
      const hit = await tableRouter.request("/" + pda + "/rows?limit=5");
      assert.equal(hit.status, 200);

      let buf = "";
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && (!buf.includes("sig-2") || !buf.includes("sig-3"))) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise((r) => setTimeout(() => r({ done: true }), 200)),
        ]);
        if (chunk.done) break;
        if (chunk.value) buf += decoder.decode(chunk.value);
      }
      sseController.abort();

      const idx2 = buf.indexOf("sig-2");
      const idx3 = buf.indexOf("sig-3");
      assert.ok(idx2 !== -1 && idx3 !== -1, "SSE must receive externally written rows: " + buf);
      assert.ok(idx2 < idx3, "SSE fan-out must preserve oldest-first arrival order");
      process.exit(0);
    `, { TABLE_REFRESH_INTERVAL_MS: "50" });
  });
});
