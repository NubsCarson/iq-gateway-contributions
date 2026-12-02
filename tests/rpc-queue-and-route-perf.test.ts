import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createSolSiteMiddleware } from "../src/site-hosts";

function runIsolated(script: string, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "iq-branch3-"));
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

describe("GW-3 Lane-1: RPC queue unification, cache reuse, batching, and multi-mode sol.site", () => {
  test("no raw new Connection() bypasses exist outside src/chain/solana/reader.ts", () => {
    const proc = Bun.spawnSync(["grep", "-rn", "new Connection(", "src/"], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const lines = new TextDecoder().decode(proc.stdout).trim().split("\n").filter(Boolean);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("src/chain/solana/reader.ts:");
  });

  test("withSolanaRpc routes through rpc-queue, fails over across endpoints, and avoids global mutation races", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      process.env.SOLANA_CLUSTER = "mainnet-beta";
      process.env.HELIUS_API_KEYS = "k1,k2";
      process.env.SOLANA_RPC_ENDPOINT = "https://fallback.example";

      const { withSolanaRpc, getRpcMetrics } = await import("./src/chain/solana/reader");

      const endpointsSeen = [];
      let failOnceOnK1 = true;

      // Run 8 concurrent calls; one hits 429 on k1 and 503 on k2 -> must fall over to fallback
      // WITHOUT mutating the connection seen by concurrent healthy calls on k1.
      const results = await Promise.all(Array.from({ length: 8 }, (_, idx) =>
        withSolanaRpc(async (conn) => {
          endpointsSeen.push({ idx, endpoint: conn.rpcEndpoint });
          if (idx === 0 && failOnceOnK1 && conn.rpcEndpoint.includes("k1")) {
            failOnceOnK1 = false;
            throw new Error("HTTP 429 Too Many Requests");
          }
          if (idx === 0 && conn.rpcEndpoint.includes("k2")) {
            throw new Error("HTTP 503 Service Unavailable");
          }
          await new Promise((r) => setTimeout(r, 15));
          return conn.rpcEndpoint;
        }, "interactive"),
      ));

      assert.equal(results[0], "https://fallback.example");
      for (let i = 1; i < 8; i++) {
        assert.ok(results[i].includes("k1"), "healthy concurrent caller " + i + " stayed on primary k1");
      }
      const m = getRpcMetrics();
      assert.ok(m.queue.metrics.completed >= 8);
      assert.equal(m.rateLimited, 1);
      assert.equal(m.fallbacks, 2);
      process.exit(0);
    `);
  });

  test("readAssetMeta and readSingleRow fetch outer tx only once (no session download / no double fetch)", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { BorshInstructionCoder } from "@coral-xyz/anchor";
      import { contract } from "@iqlabs-official/solana-sdk";
      import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
      import bs58 from "bs58";

      const PROGRAM_ID = new PublicKey("9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs");
      const coder = new BorshInstructionCoder(contract.IQ_IDL);
      const signer = Keypair.generate();
      const sessionPda = Keypair.generate().publicKey.toBase58();

      function buildWireTx(ixName, args) {
        const data = coder.encode(ixName, args);
        const msg = new TransactionMessage({
          payerKey: signer.publicKey,
          recentBlockhash: "11111111111111111111111111111111",
          instructions: [{ programId: PROGRAM_ID, keys: [], data }],
        }).compileToV0Message();
        const tx = new VersionedTransaction(msg);
        return {
          slot: 476328211,
          blockTime: 1796160000,
          version: 0,
          meta: { err: null, fee: 5000, preBalances: [1000000], postBalances: [995000], innerInstructions: [], logMessages: [], loadedAddresses: { writable: [], readonly: [] } },
          transaction: {
            signatures: [bs58.encode(Buffer.alloc(64, 7))],
            message: {
              header: msg.header,
              accountKeys: msg.staticAccountKeys.map((k) => k.toBase58()),
              recentBlockhash: msg.recentBlockhash,
              instructions: msg.compiledInstructions.map((ci) => ({
                programIdIndex: ci.programIdIndex,
                accounts: ci.accountKeyIndexes,
                data: bs58.encode(Buffer.from(ci.data)),
              })),
              addressTableLookups: [],
            },
          },
        };
      }

      const sessionSig = bs58.encode(Buffer.alloc(64, 11));
      const inlineSig = bs58.encode(Buffer.alloc(64, 12));
      const sessionTx = buildWireTx("user_inventory_code_in", {
        on_chain_path: sessionPda,
        metadata: JSON.stringify({ filename: "movie.mp4", symbol: "MOV", description: "session file" }),
        session: null,
      });
      const inlineTx = buildWireTx("db_code_in", {
        db_root_id: Buffer.from("iq"),
        table_seed: Buffer.from("feed"),
        on_chain_path: "",
        metadata: JSON.stringify({ data: JSON.stringify({ kind: "token", symbol: "IQTEST", body: "hello" }) }),
        session: null,
      });

      const rpcCalls = [];
      const rpcServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const body = await req.json();
          rpcCalls.push({ method: body.method, params: body.params });
          if (body.method === "getTransaction") {
            const sig = body.params[0];
            const result = sig === sessionSig ? sessionTx : sig === inlineSig ? inlineTx : null;
            return Response.json({ jsonrpc: "2.0", id: body.id, result });
          }
          return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unexpected method " + body.method } });
        },
      });

      try {
        process.env.SOLANA_RPC_ENDPOINT = rpcServer.url.toString();
        delete process.env.HELIUS_API_KEY;
        delete process.env.HELIUS_API_KEYS;

        const { readAssetMeta, readSingleRow } = await import("./src/chain/solana/reader");

        // 1. readAssetMeta reads ONLY the outer tx, never session chunks or getAccountInfo.
        const meta = await readAssetMeta(sessionSig);
        assert.equal(meta.onChainPath, sessionPda);
        assert.equal(JSON.parse(meta.metadata).symbol, "MOV");
        assert.equal(rpcCalls.length, 1);
        assert.equal(rpcCalls[0].method, "getTransaction");

        // 2. readSingleRow without preloaded fetches the outer tx EXACTLY ONCE (not twice!).
        rpcCalls.length = 0;
        const row = await readSingleRow(inlineSig);
        assert.ok(row !== null);
        assert.equal(row.__txSignature, inlineSig);
        assert.equal(row.__signer, signer.publicKey.toBase58());
        assert.equal(row.__blockTime, 1796160000);
        assert.equal(row.kind, "token");
        assert.equal(row.symbol, "IQTEST");
        assert.equal(rpcCalls.length, 1, "readSingleRow must make 1 getTransaction call, got " + rpcCalls.length);
      } finally {
        rpcServer.stop(true);
      }
      process.exit(0);
    `);
  });

  test("/meta and /img reuse meta:data:<sig> backfill cache and dedup concurrent cold reads", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { mock } from "bun:test";
      import bs58 from "bs58";

      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9XkAAAAASUVORK5CYII=", "base64");
      let metaCalls = 0;
      let assetCalls = 0;

      const solanaChain = await import("./src/chain/solana");
      mock.module("./src/chain/solana", () => ({
        ...solanaChain,
        readAssetMeta: async () => {
          metaCalls++;
          await new Promise((r) => setTimeout(r, 20));
          return { metadata: JSON.stringify({ filename: "cold.png", symbol: "COLD" }), onChainPath: "SessPDA" };
        },
        readAsset: async () => {
          assetCalls++;
          await new Promise((r) => setTimeout(r, 20));
          return { data: "data:image/png;base64," + png.toString("base64"), metadata: "{}" };
        },
      }));

      const { setDiskCache } = await import("./src/cache");
      const { metaRouter } = await import("./src/routes/meta");
      const { imgRouter } = await import("./src/routes/img");

      // Backfilled signature present in meta:data:<sig>
      const backfilledSig = bs58.encode(Buffer.alloc(64, 21));
      await setDiskCache("meta", "data:" + backfilledSig, JSON.stringify({
        signature: backfilledSig,
        data: "data:image/png;base64," + png.toString("base64"),
        metadata: JSON.stringify({ filename: "bf.png", symbol: "BF", data: "inline-should-strip" }),
      }));

      const metaHit = await metaRouter.request("/" + backfilledSig + ".json");
      assert.equal(metaHit.status, 200);
      const metaJson = await metaHit.json();
      assert.equal(metaJson.symbol, "BF");
      assert.equal(metaCalls, 0, "/meta must hit meta:data:<sig> with 0 RPC");

      const imgHit = await imgRouter.request("/" + backfilledSig + ".png");
      assert.equal(imgHit.status, 200);
      assert.equal(imgHit.headers.get("content-type"), "image/png");
      assert.deepEqual(Buffer.from(await imgHit.arrayBuffer()), png);
      assert.equal(assetCalls, 0, "/img must hit meta:data:<sig> with 0 RPC");

      // Cold concurrent requests coalesce via deduped()
      const coldSig = bs58.encode(Buffer.alloc(64, 22));
      const [metaRes, imgRes] = await Promise.all([
        Promise.all(Array.from({ length: 8 }, () => metaRouter.request("/" + coldSig + ".json"))),
        Promise.all(Array.from({ length: 8 }, () => imgRouter.request("/" + coldSig + ".png"))),
      ]);
      for (const r of metaRes) assert.equal(r.status, 200);
      for (const r of imgRes) assert.equal(r.status, 200);
      assert.equal(metaCalls, 1, "8 concurrent /meta requests must dedup to 1 readAssetMeta");
      assert.equal(assetCalls, 1, "8 concurrent /img requests must dedup to 1 readAsset");
      process.exit(0);
    `);
  });

  test("/media persists decoded payloads to disk across cold restarts", () => {
    const root = mkdtempSync(join(tmpdir(), "iq-media-disk-"));
    const cacheDir = join(root, "cache");
    try {
      const env = { ...process.env, CACHE_DIR: cacheDir };
      const id = "3".repeat(88);

      const p1 = Bun.spawnSync([process.execPath, "--eval", `
        import { strict as assert } from "node:assert";
        import { Hono } from "hono";
        import { mediaRouter } from "./src/routes/media";

        let reads = 0;
        const app = new Hono();
        app.use("*", async (c, next) => {
          c.set("chain", {
            kind: "solana",
            network: "solana",
            readSingleRow: async () => { reads++; return { body: "data:audio/wav;base64,AQIDBA==" }; },
          });
          await next();
        });
        app.route("/media", mediaRouter);

        const res = await app.request("/media/${id}");
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-type"), "audio/wav");
        assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3, 4]);
        assert.equal(reads, 1);
      `], { cwd: process.cwd(), env, stdout: "pipe", stderr: "pipe" });
      if (p1.exitCode !== 0) throw new Error(new TextDecoder().decode(p1.stderr));

      // Fresh process (empty memory cache): must hit disk cache with 0 chain reads!
      const p2 = Bun.spawnSync([process.execPath, "--eval", `
        import { strict as assert } from "node:assert";
        import { Hono } from "hono";
        import { mediaRouter } from "./src/routes/media";

        let reads = 0;
        const app = new Hono();
        app.use("*", async (c, next) => {
          c.set("chain", {
            kind: "solana",
            network: "solana",
            readSingleRow: async () => { reads++; return null; },
          });
          await next();
        });
        app.route("/media", mediaRouter);

        const res = await app.request("/media/${id}", { headers: { Range: "bytes=1-2" } });
        assert.equal(res.status, 206);
        assert.equal(res.headers.get("content-type"), "audio/wav");
        assert.equal(res.headers.get("content-range"), "bytes 1-2/4");
        assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [2, 3]);
        assert.equal(reads, 0, "second process must serve /media from disk cache");
      `], { cwd: process.cwd(), env, stdout: "pipe", stderr: "pipe" });
      if (p2.exitCode !== 0) throw new Error(new TextDecoder().decode(p2.stderr));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("/table/:pda/slice batches via readMultipleRows and /table/dbroot batches via getMultipleAccountsInfo", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { mock } from "bun:test";
      import { BorshAccountsCoder } from "@coral-xyz/anchor";
      import iqlabs, { contract } from "@iqlabs-official/solana-sdk";
      import { Keypair } from "@solana/web3.js";

      const pda = Keypair.generate().publicKey.toBase58();
      const accountCoder = new BorshAccountsCoder(contract.IQ_IDL);

      const sigs = [];
      const rowsBySig = new Map();
      for (let i = 0; i < 5; i++) {
        const sig = "row-" + String(i).padStart(3, "0") + "-" + "1".repeat(80);
        sigs.push(sig);
        rowsBySig.set(sig, { __txSignature: sig, kind: "text", idx: i, body: "body-" + i });
      }

      let multiCalls = 0;
      let slowSliceCalls = 0;
      let singleAccountCalls = 0;
      let multiAccountCalls = 0;

      const { BN } = await import("@coral-xyz/anchor");
      const dbRootSeed = iqlabs.utils.toSeedBytes("iqchan");
      const dbRootKey = iqlabs.contract.getDbRootPda(Buffer.from(dbRootSeed));
      const seeds = [Buffer.from("board-a"), Buffer.from("board-b"), Buffer.from("board-c")];
      const dbRootBuf = await accountCoder.encode("DbRoot", {
        creator: Keypair.generate().publicKey,
        id: Buffer.from("iqchan"),
        table_seeds: seeds,
        global_table_seeds: seeds,
        table_creators: [],
        ext_creators: [],
        table_creation_fee_override: new BN(0),
        table_creation_fee_is_set: false,
      });
      const tableInfoByPda = new Map();
      for (const s of seeds) {
        const tpda = iqlabs.contract.getTablePda(dbRootKey, s).toBase58();
        const tbuf = await accountCoder.encode("Table", {
          column_names: [Buffer.from("body")],
          id_col: Buffer.from("id"),
          ext_keys: [],
          name: s,
          last_timestamp: new BN(1),
          gate: { mint: Keypair.generate().publicKey, amount: new BN(0), gate_type: 0 },
          writers: [],
        });
        tableInfoByPda.set(tpda, { data: tbuf });
      }

      const solanaChain = await import("./src/chain/solana");
      mock.module("./src/chain/solana", () => ({
        ...solanaChain,
        readMultipleRows: async (requested) => {
          multiCalls++;
          return new Map(requested.map((s) => [s, rowsBySig.get(s) ?? null]));
        },
        readRowsBySignatures: async () => {
          slowSliceCalls++;
          return [];
        },
        readSingleRow: async (sig) => rowsBySig.get(sig) ?? null,
        getTableMetaCached: async () => ({ name: "feed", columns: [], idCol: "id", lastTimestamp: 1, gate: null }),
        withSolanaRpc: async (fn) => fn({
          getAccountInfo: async (pk) => {
            singleAccountCalls++;
            return pk.equals(dbRootKey) ? { data: dbRootBuf } : null;
          },
          getMultipleAccountsInfo: async (pks) => {
            multiAccountCalls++;
            return pks.map((pk) => tableInfoByPda.get(pk.toBase58()) ?? null);
          },
        }),
      }));

      const { tableRouter } = await import("./src/routes/table");

      // 1. /table/:pda/slice uses batch readMultipleRows (never slow readRowsBySignatures)
      const sliceRes = await tableRouter.request("/" + pda + "/slice?sigs=" + sigs.slice(0, 3).join(","));
      assert.equal(sliceRes.status, 200);
      const sliceBody = await sliceRes.json();
      assert.equal(sliceBody.count, 3);
      assert.equal(multiCalls, 1);
      assert.equal(slowSliceCalls, 0);

      // 2. /table/dbroot fetches DbRoot once + batches all 3 global tables in 1 getMultipleAccountsInfo call
      const dbrootRes = await tableRouter.request("/dbroot");
      assert.equal(dbrootRes.status, 200);
      const dbrootBody = await dbrootRes.json();
      assert.equal(singleAccountCalls, 1);
      assert.equal(multiAccountCalls, 1);
      assert.equal(Object.values(dbrootBody.tableNames).sort().join(","), "board-a,board-b,board-c");
      process.exit(0);
    `);
  });

  test("*.sol.site host middleware serves manifest in multi mode and passes through reserved gateway paths", async () => {
    const served: Array<{ manifestSig: string; filePath: string }> = [];
    const app = new Hono();
    app.use("/*", createSolSiteMiddleware({
      resolveDomainToSig: async (domain) => domain === "nubbies" ? "sig123/index.html" : null,
      serveManifestPath: async (opts) => {
        served.push({ manifestSig: opts.manifestSig, filePath: opts.filePath });
        return new Response(`manifest:${opts.manifestSig}:${opts.filePath}`, { status: 200 });
      },
    }));
    app.get("/health", (c) => c.json({ status: "ok", mode: "multi" }));
    app.get("/", (c) => c.text("gateway-home"));

    // 1. Host: nubbies.sol.site on / serves manifest /index.html
    const rootRes = await app.request("/", { headers: { Host: "nubbies.sol.site" } });
    expect(rootRes.status).toBe(200);
    expect(await rootRes.text()).toBe("manifest:sig123:/index.html");

    // 2. Host: nubbies.sol.site on /assets/app.js serves manifest /assets/app.js
    const assetRes = await app.request("/assets/app.js", { headers: { Host: "nubbies.sol.site:18080" } });
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe("manifest:sig123:/assets/app.js");

    // 3. Reserved gateway path /health still passes through even on *.sol.site host
    const healthRes = await app.request("/health", { headers: { Host: "nubbies.sol.site" } });
    expect(healthRes.status).toBe(200);
    expect((await healthRes.json()).mode).toBe("multi");

    // 4. Normal gateway host serves gateway-home
    const homeRes = await app.request("/", { headers: { Host: "gateway.iqlabs.dev" } });
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toBe("gateway-home");
    expect(served.length).toBe(2);
  });
});
