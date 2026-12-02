import "./helpers/cache-fixture";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import bs58 from "bs58";
import {
  InflightFetches,
  deduped,
  MemoryCache,
  TTL,
  getDiskCache,
  setDiskCache,
  setCacheWriteDenyCheck,
  writeUnlessDenied,
} from "../src/cache";
import {
  isWellKnownPath,
  isReservedGatewayPath,
  RESERVED_GATEWAY_PATHS,
} from "../src/site-hosts";
import {
  parseManifest,
  resolveFile,
  siteRouter,
} from "../src/routes/site";

function makeSig(seed: number): string {
  const bytes = new Uint8Array(64);
  for (let i = 0; i < 64; i++) bytes[i] = ((seed * 41 + i * 23) & 0xff) || 1;
  return bs58.encode(bytes);
}

function runIsolated(script: string, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "iq-branch8-"));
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

let savedDenyCheck: ((id: string) => boolean | Promise<boolean>) | null = null;
let hasSavedDeny = false;

afterEach(() => {
  if (hasSavedDeny) {
    setCacheWriteDenyCheck(savedDenyCheck);
    hasSavedDeny = false;
  }
});

describe("1. Single-flight cold read coalescing (InflightFetches)", () => {
  test("10 concurrent cold callers share 1 upstream fetch and clean up in finally", async () => {
    const inflight = new InflightFetches();
    let upstreamCalls = 0;
    let release!: (val: string) => void;
    const gate = new Promise<string>((r) => { release = r; });

    const promises = Array.from({ length: 10 }, () =>
      inflight.run("sig-cold-1", async () => {
        upstreamCalls++;
        return gate;
      }),
    );

    expect(upstreamCalls).toBe(1);
    expect(inflight.stats()).toEqual({ inFlight: 1, started: 1, coalesced: 9 });

    release("payload-ok");
    const results = await Promise.all(promises);
    expect(results).toEqual(Array(10).fill("payload-ok"));
    expect(upstreamCalls).toBe(1);
    expect(inflight.stats()).toEqual({ inFlight: 0, started: 1, coalesced: 9 });
  });

  test("cleans up inflight entry on rejection and synchronous throw so next caller retries", async () => {
    const inflight = new InflightFetches();
    let attempts = 0;

    const failedCalls = Array.from({ length: 5 }, () =>
      inflight.run("sig-err", async () => {
        attempts++;
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("rpc timeout");
      }),
    );

    const settled = await Promise.allSettled(failedCalls);
    expect(attempts).toBe(1);
    expect(settled.every((s) => s.status === "rejected")).toBe(true);
    expect(inflight.stats().inFlight).toBe(0);

    // Retry after failure starts a fresh upstream call and succeeds.
    const recovered = await inflight.run("sig-err", async () => {
      attempts++;
      return "recovered";
    });
    expect(recovered).toBe("recovered");
    expect(attempts).toBe(2);
    expect(inflight.stats().inFlight).toBe(0);

    // Synchronous throw inside deduped fn does not leak a map entry.
    const rawMap = new Map<string, Promise<unknown>>();
    await expect(
      deduped(rawMap, "sync-boom", () => {
        throw new Error("sync boom");
      }),
    ).rejects.toThrow("sync boom");
    expect(rawMap.size).toBe(0);
  });

  test("isolated readAsset coalesces 10 concurrent cold requests into 1 getTransaction RPC call", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { BorshInstructionCoder } from "@coral-xyz/anchor";
      import { contract } from "@iqlabs-official/solana-sdk";
      import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
      import bs58 from "bs58";

      const PROGRAM_ID = new PublicKey("9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs");
      const coder = new BorshInstructionCoder(contract.IQ_IDL);
      const signer = Keypair.generate();
      const targetSig = bs58.encode(Buffer.alloc(64, 11));

      const ixData = coder.encode("user_inventory_code_in", {
        on_chain_path: "",
        metadata: JSON.stringify({ data: "hello-single-flight", filename: "hi.txt" }),
        session: null,
      });
      const msg = new TransactionMessage({
        payerKey: signer.publicKey,
        recentBlockhash: "11111111111111111111111111111111",
        instructions: [{ programId: PROGRAM_ID, keys: [], data: ixData }],
      }).compileToV0Message();
      new VersionedTransaction(msg);
      const wireTx = {
        slot: 476000001,
        blockTime: 1796200000,
        version: 0,
        meta: {
          err: null,
          fee: 5000,
          preBalances: [1000000],
          postBalances: [995000],
          innerInstructions: [],
          logMessages: [],
          loadedAddresses: { writable: [], readonly: [] },
        },
        transaction: {
          signatures: [targetSig],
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

      let getTxCount = 0;
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const body = await req.json();
          if (body.method === "getTransaction") {
            getTxCount++;
            await new Promise((r) => setTimeout(r, 40));
            return Response.json({ jsonrpc: "2.0", id: body.id, result: wireTx });
          }
          return Response.json({ jsonrpc: "2.0", id: body.id, result: null });
        },
      });

      try {
        process.env.SOLANA_RPC_ENDPOINT = "http://127.0.0.1:" + server.port;
        delete process.env.HELIUS_API_KEY;
        delete process.env.HELIUS_API_KEYS;
        delete process.env.SOLANA_BACKUP_RPC_URL;
        delete process.env.RPC_HEDGE_DELAY_MS;

        const { readAsset, getRpcMetrics } = await import("./src/chain/solana/reader");
        const results = await Promise.all(Array.from({ length: 10 }, () => readAsset(targetSig)));
        assert.equal(getTxCount, 1, "expected 1 getTransaction call, got " + getTxCount);
        for (const r of results) {
          assert.equal(r.data, "hello-single-flight");
        }
        const m = getRpcMetrics();
        assert.equal(m.inflight.inFlight, 0);
        assert.equal(m.inflight.started, 1);
        assert.equal(m.inflight.coalesced, 9);
      } finally {
        server.stop(true);
      }
      process.exit(0);
    `);
  });
});

describe("2. Race-free moderation cache guard (writeUnlessDenied)", () => {
  test("takedown arriving during an in-flight cold read blocks both memory and disk cache commits", async () => {
    const sig = makeSig(801);
    const mem = new MemoryCache<string>(16);
    const deniedIds = new Set<string>();

    savedDenyCheck = setCacheWriteDenyCheck((id) => deniedIds.has(id));
    hasSavedDeny = true;

    // Cold read starts before takedown (sig is allowed at t=0).
    expect(deniedIds.has(sig)).toBe(false);
    let resolveFetch!: (v: string) => void;
    const inflightRead = new Promise<string>((r) => { resolveFetch = r; });

    const commitPromise = (async () => {
      const data = await inflightRead;
      return writeUnlessDenied(sig, async () => {
        mem.set(`data:${sig}`, data, TTL.META_IMMUTABLE);
        await setDiskCache("meta", `data:${sig}`, Buffer.from(data));
      });
    })();

    // Moderation takedown lands while the upstream read is still in flight.
    deniedIds.add(sig);
    resolveFetch(JSON.stringify({ data: "should-never-be-cached" }));

    const committed = await commitPromise;
    expect(committed).toBe(false);
    expect(mem.get(`data:${sig}`)).toBeNull();
    expect(await getDiskCache("meta", `data:${sig}`)).toBeNull();

    // Non-denied signature commits cleanly to both memory and disk.
    const okSig = makeSig(802);
    const okCommitted = await writeUnlessDenied(okSig, async () => {
      mem.set(`data:${okSig}`, "clean-payload", TTL.META_IMMUTABLE);
      await setDiskCache("meta", `data:${okSig}`, Buffer.from("clean-payload"));
    });
    expect(okCommitted).toBe(true);
    expect(mem.get(`data:${okSig}`)).toBe("clean-payload");
    expect((await getDiskCache("meta", `data:${okSig}`))?.toString("utf8")).toBe("clean-payload");
  });

  test("isolated /data and /site routes return 451 and skip disk cache if blocked mid-flight", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { BorshInstructionCoder } from "@coral-xyz/anchor";
      import { contract } from "@iqlabs-official/solana-sdk";
      import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
      import { Hono } from "hono";
      import bs58 from "bs58";

      const PROGRAM_ID = new PublicKey("9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs");
      const coder = new BorshInstructionCoder(contract.IQ_IDL);
      const signer = Keypair.generate();
      const dataSig = bs58.encode(Buffer.alloc(64, 21));
      const manifestSig = bs58.encode(Buffer.alloc(64, 22));
      const fileSig = bs58.encode(Buffer.alloc(64, 23));

      function makeWireTx(sig, payload) {
        const ixData = coder.encode("user_inventory_code_in", {
          on_chain_path: "",
          metadata: JSON.stringify({ data: payload }),
          session: null,
        });
        const msg = new TransactionMessage({
          payerKey: signer.publicKey,
          recentBlockhash: "11111111111111111111111111111111",
          instructions: [{ programId: PROGRAM_ID, keys: [], data: ixData }],
        }).compileToV0Message();
        new VersionedTransaction(msg);
        return {
          slot: 476000010,
          blockTime: 1796200010,
          version: 0,
          meta: {
            err: null,
            fee: 5000,
            preBalances: [1000000],
            postBalances: [995000],
            innerInstructions: [],
            logMessages: [],
            loadedAddresses: { writable: [], readonly: [] },
          },
          transaction: {
            signatures: [sig],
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

      const txBySig = new Map([
        [dataSig, makeWireTx(dataSig, "sensitive-body")],
        [fileSig, makeWireTx(fileSig, "<h1>blocked mid-flight</h1>")],
      ]);

      const blocked = new Set();
      let releaseDataRpc;
      const dataGate = new Promise((r) => { releaseDataRpc = r; });
      let releaseFileRpc;
      const fileGate = new Promise((r) => { releaseFileRpc = r; });

      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const body = await req.json();
          if (body.method === "getTransaction") {
            const sig = body.params[0];
            if (sig === dataSig) await dataGate;
            if (sig === fileSig) await fileGate;
            return Response.json({ jsonrpc: "2.0", id: body.id, result: txBySig.get(sig) ?? null });
          }
          return Response.json({ jsonrpc: "2.0", id: body.id, result: null });
        },
      });

      try {
        process.env.SOLANA_RPC_ENDPOINT = "http://127.0.0.1:" + server.port;
        delete process.env.HELIUS_API_KEY;
        delete process.env.HELIUS_API_KEYS;

        const { getDiskCache, setDiskCache, setCacheWriteDenyCheck } = await import("./src/cache");
        const { dataRouter } = await import("./src/routes/data");
        const { siteRouter } = await import("./src/routes/site");

        setCacheWriteDenyCheck((id) => blocked.has(id));

        const app = new Hono();
        app.route("/data", dataRouter);
        app.route("/site", siteRouter);

        // 1. /data/:sig takedown while RPC fetch is in flight
        const dataReq = app.request("http://localhost/data/" + dataSig);
        await new Promise((r) => setTimeout(r, 20));
        blocked.add(dataSig);
        releaseDataRpc();
        const dataRes = await dataReq;
        assert.equal(dataRes.status, 451);
        assert.equal(dataRes.headers.get("cache-control"), "no-store");
        assert.equal(await getDiskCache("meta", "data:" + dataSig), null);

        // 2. /site/:manifest/index.html child file takedown while RPC fetch is in flight
        await setDiskCache("site", manifestSig, JSON.stringify({
          indexPath: "index.html",
          files: { "index.html": fileSig },
        }));
        const siteReq = app.request("http://localhost/site/" + manifestSig + "/index.html");
        await new Promise((r) => setTimeout(r, 20));
        blocked.add(fileSig);
        releaseFileRpc();
        const siteRes = await siteReq;
        assert.equal(siteRes.status, 451);
        assert.equal(siteRes.headers.get("cache-control"), "no-store");
        assert.equal(await getDiskCache("site-file", "v2:" + fileSig), null);
      } finally {
        server.stop(true);
      }
      process.exit(0);
    `);
  });
});

describe("3. /.well-known unconditional reservation", () => {
  test("isWellKnownPath and isReservedGatewayPath block all /.well-known variants", () => {
    expect(RESERVED_GATEWAY_PATHS).toContain("/.well-known");

    const blockedPaths = [
      "/.well-known",
      "/.well-known/acme-challenge/token123",
      "/.well-known/security.txt",
      ".well-known/acme-challenge/token123",
      "/.WELL-KNOWN/ACME-CHALLENGE/token123",
      "//.well-known/security.txt",
      "/%2ewell-known/acme-challenge/token123",
      "/.well-known%2fsecurity.txt",
      "\\.well-known\\acme-challenge\\tok",
    ];
    for (const p of blockedPaths) {
      expect(isWellKnownPath(p)).toBe(true);
      expect(isReservedGatewayPath(p)).toBe(true);
    }

    const allowedPaths = [
      "/",
      "/index.html",
      "/well-known",
      "/.well-known-other",
      "/assets/app.js",
    ];
    for (const p of allowedPaths) {
      expect(isWellKnownPath(p)).toBe(false);
    }
  });

  test("parseManifest strips .well-known entries and /site unconditionally rejects /.well-known/* with 403", async () => {
    const manifestSig = makeSig(810);
    const indexSig = makeSig(811);
    const evilSig = makeSig(812);

    const parsed = parseManifest({
      index: { path: ".well-known/acme-challenge/hijack" },
      paths: {
        "index.html": { id: indexSig },
        ".well-known/acme-challenge/hijack": { id: evilSig },
        ".well-known/security.txt": { id: evilSig },
      },
    });
    expect(parsed.indexPath).toBe("index.html");
    expect(parsed.files[".well-known/acme-challenge/hijack"]).toBeUndefined();
    expect(parsed.files[".well-known/security.txt"]).toBeUndefined();
    expect(parsed.files["index.html"]).toBe(indexSig);

    // Even if a pre-cached manifest already had a .well-known entry, resolveFile and /site must reject it.
    const poisonedManifest = {
      indexPath: "index.html",
      files: {
        "index.html": indexSig,
        ".well-known/acme-challenge/tok": evilSig,
        ".well-known/security.txt": evilSig,
      },
    };
    expect(resolveFile(poisonedManifest, "/.well-known/acme-challenge/tok")).toBeNull();
    expect(resolveFile(poisonedManifest, "/.well-known/security.txt")).toBeNull();

    await setDiskCache("site", manifestSig, JSON.stringify(poisonedManifest));
    await setDiskCache("site-file", `v2:${indexSig}`, Buffer.from("<h1>ok</h1>"));
    await setDiskCache("site-file", `v2:${evilSig}`, Buffer.from("hijacked-acme-token"));

    const app = new Hono();
    app.route("/site", siteRouter);

    for (const path of [
      `http://localhost/site/${manifestSig}/.well-known/acme-challenge/tok`,
      `http://localhost/site/${manifestSig}/.well-known/security.txt`,
      `http://localhost/site/${manifestSig}/.WELL-KNOWN/acme-challenge/tok`,
      `http://localhost/site/${manifestSig}/%2ewell-known/security.txt`,
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(403);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    // Normal site route still serves 200 with nosniff.
    const okRes = await app.request(`http://localhost/site/${manifestSig}/index.html`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");

    // *.sol.site host routing skips tenant lookup completely for /.well-known/* paths.
    let snsCalls = 0;
    const hostApp = new Hono();
    hostApp.use("/*", async (c, next) => {
      if (isReservedGatewayPath(c.req.path)) return next();
      snsCalls++;
      return c.text("tenant-served", 200);
    });
    hostApp.get("/.well-known/security.txt", (c) => c.text("gateway-security-policy", 200));

    const acmeRes = await hostApp.request("http://tenant.sol.site/.well-known/acme-challenge/tok");
    expect(acmeRes.status).toBe(404);
    expect(snsCalls).toBe(0);

    const secRes = await hostApp.request("http://tenant.sol.site/.well-known/security.txt");
    expect(secRes.status).toBe(200);
    expect(await secRes.text()).toBe("gateway-security-policy");
    expect(snsCalls).toBe(0);

    const encodedRes = await hostApp.request("http://tenant.sol.site/%2ewell-known/acme-challenge/tok");
    expect(encodedRes.status).toBe(404);
    expect(snsCalls).toBe(0);

    const homeRes = await hostApp.request("http://tenant.sol.site/");
    expect(homeRes.status).toBe(200);
    expect(snsCalls).toBe(1);
  });
});

