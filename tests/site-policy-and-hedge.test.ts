import "./helpers/cache-fixture";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import { setDiskCache } from "../src/cache";
import {
  MAX_SITE_POLICY_BYTES,
  MAX_SITE_POLICY_MAX_AGE_SECS,
  parseSitePolicy,
  applySitePolicyHeaders,
} from "../src/site-policy";
import {
  parseManifest,
  buildFileResponse,
  serveManifestPath,
  siteRouter,
} from "../src/routes/site";
import { hedgedRead, parseHedgeConfig } from "../src/chain/solana/hedge";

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

describe("GW-8 Lane-2: Sanitized per-site _site.json policy", () => {
  test("enforces <= 4,096 B limit and sanitizes all policy fields strictly", () => {
    // Oversized policy (4,097 bytes) is rejected cleanly.
    const oversized = JSON.stringify({
      content_security_policy: "default-src 'self'; img-src " + "a".repeat(MAX_SITE_POLICY_BYTES),
    });
    expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(MAX_SITE_POLICY_BYTES);
    expect(parseSitePolicy(oversized)).toBeNull();
    expect(parseSitePolicy(Buffer.from(oversized, "utf8"))).toBeNull();

    // Valid policy at <= 4,096 bytes with clamping and filtering.
    const valid = parseSitePolicy({
      spa_fallback: "/app/200.html",
      cors_origins: [
        "https://app.example.com",
        "https://cdn.example.com:8443",
        "http://insecure.example.com",
        "*",
        "null",
        "https://evil.example.com/with-path",
        "https://user:pass@evil.example.com",
        "https://bad.example.com\r\nX-Evil: 1",
      ],
      content_security_policy:
        "default-src 'self'; img-src 'self' https: data:; connect-src https://api.example.com wss://rpc.example.com api.example.com:8443",
      max_age_secs: 999999,
    });

    expect(valid).toEqual({
      spaFallback: "app/200.html",
      corsOrigins: ["https://app.example.com", "https://cdn.example.com:8443"],
      contentSecurityPolicy:
        "default-src 'self'; img-src 'self' https: data:; connect-src https://api.example.com wss://rpc.example.com api.example.com:8443",
      maxAgeSecs: MAX_SITE_POLICY_MAX_AGE_SECS,
    });
  });

  test("rejects CRLF injection, unsafe schemes in CSP, and unsafe spa_fallback paths", () => {
    // CRLF header injection in CSP
    expect(parseSitePolicy({ content_security_policy: "default-src 'self'\r\nSet-Cookie: pwn=1" })).toBeNull();
    expect(parseSitePolicy({ content_security_policy: "default-src 'self'\nX-Injected: 1" })).toBeNull();

    // Disallowed / dangerous schemes in CSP
    for (const badCsp of [
      "default-src 'self'; script-src javascript:alert(1)",
      "default-src 'self'; script-src vbscript:msgbox(1)",
      "default-src 'self'; script-src data:text/javascript,alert(1)",
      "default-src 'self'; object-src data:",
      "default-src 'self'; base-uri data:",
      "default-src 'self'; connect-src http://insecure.example.com",
      "default-src 'self'; connect-src ws://insecure.example.com",
      "default-src 'self'; img-src file:///etc/passwd",
      "default-src 'self'; img-src ftp://files.example.com",
    ]) {
      expect(parseSitePolicy({ content_security_policy: badCsp })).toBeNull();
    }

    // Unsafe spa_fallback values
    for (const badFallback of [
      "../etc/passwd",
      "a/../../secret.html",
      "https://evil.com/index.html",
      "javascript:alert(1)",
      "//evil.com/index.html",
      "/.well-known/security.txt",
      ".well-known/acme-challenge/tok",
      "index.html?x=1",
      "index.html#frag",
      "index.html\r\nX-Evil: 1",
    ]) {
      expect(parseSitePolicy({ spa_fallback: badFallback })).toBeNull();
    }

    // Invalid max_age_secs values
    expect(parseSitePolicy({ max_age_secs: -1 })).toBeNull();
    expect(parseSitePolicy({ max_age_secs: Number.NaN })).toBeNull();
    expect(parseSitePolicy({ max_age_secs: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseSitePolicy({ max_age_secs: 0 })).toEqual({ maxAgeSecs: 0 });
  });

  test("applies inline and directory _site.json policies in serveManifestPath and always emits nosniff", async () => {
    const manifestSig = makeSig(820);
    const indexSig = makeSig(821);
    const appHtmlSig = makeSig(822);
    const policySig = makeSig(823);

    // 1. Directory _site.json file in manifest paths
    await setDiskCache("site", manifestSig, JSON.stringify({
      indexPath: "index.html",
      files: {
        "index.html": indexSig,
        "app.html": appHtmlSig,
        "_site.json": policySig,
      },
    }));
    await setDiskCache("site-file", `v2:${indexSig}`, Buffer.from("<h1>index</h1>"));
    await setDiskCache("site-file", `v2:${appHtmlSig}`, Buffer.from("<h1>spa-app</h1>"));
    await setDiskCache("site-file", `v2:${policySig}`, Buffer.from(JSON.stringify({
      spa_fallback: "app.html",
      cors_origins: ["https://allowed.example"],
      content_security_policy: "default-src 'self'; img-src 'self' https:",
      max_age_secs: 120000,
    })));

    // Unknown route uses sanitized spa_fallback -> app.html, allowed Origin gets ACAO + Vary: Origin
    const allowedRes = await serveManifestPath({
      manifestSig,
      filePath: "/dashboard/settings",
      spaFallback: true,
      origin: "https://allowed.example",
    });
    expect(allowedRes.status).toBe(200);
    expect(await allowedRes.text()).toBe("<h1>spa-app</h1>");
    expect(allowedRes.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    expect(allowedRes.headers.get("vary")).toBe("Origin");
    expect(allowedRes.headers.get("content-security-policy")).toBe("default-src 'self'; img-src 'self' https:");
    expect(allowedRes.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(allowedRes.headers.get("x-content-type-options")).toBe("nosniff");

    // Disallowed Origin omits ACAO (never *) and still includes Vary: Origin
    const deniedOriginRes = await serveManifestPath({
      manifestSig,
      filePath: "/index.html",
      spaFallback: true,
      origin: "https://evil.example",
    });
    expect(deniedOriginRes.status).toBe(200);
    expect(deniedOriginRes.headers.get("access-control-allow-origin")).toBeNull();
    expect(deniedOriginRes.headers.get("vary")).toBe("Origin");
    expect(deniedOriginRes.headers.get("x-content-type-options")).toBe("nosniff");

    // 2. Inline _site.json with spa_fallback: false disables SPA fallback
    const strictManifestSig = makeSig(824);
    const strictParsed = parseManifest({
      index: { path: "index.html" },
      paths: { "index.html": { id: indexSig } },
      "_site.json": { spa_fallback: false, max_age_secs: 120 },
    });
    await setDiskCache("site", strictManifestSig, JSON.stringify(strictParsed));

    const missRes = await serveManifestPath({
      manifestSig: strictManifestSig,
      filePath: "/unknown-route",
      spaFallback: true,
    });
    expect(missRes.status).toBe(404);
    expect(missRes.headers.get("x-content-type-options")).toBe("nosniff");

    const hitRes = await serveManifestPath({
      manifestSig: strictManifestSig,
      filePath: "/",
      spaFallback: true,
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("cache-control")).toBe("public, max-age=120");
    expect(hitRes.headers.get("x-content-type-options")).toBe("nosniff");

    // 3. Default buildFileResponse without _site.json still emits nosniff
    const plain = buildFileResponse(Buffer.from("plain"), "notes.txt");
    expect(plain.headers.get("x-content-type-options")).toBe("nosniff");

    // 4. applySitePolicyHeaders preserves existing Vary tokens (e.g. Host)
    const headers = new Headers({ Vary: "Host", "Access-Control-Allow-Origin": "*" });
    applySitePolicyHeaders(headers, { corsOrigins: ["https://ok.example"] }, "https://bad.example");
    expect(headers.get("vary")).toBe("Host, Origin");
    expect(headers.get("access-control-allow-origin")).toBeNull();
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("5. Opt-in hedged multi-RPC read fallback (RPC_HEDGE_DELAY_MS)", () => {
  test("parseHedgeConfig defaults to off (0) unless both backup URL and positive delay are set", () => {
    expect(parseHedgeConfig({})).toEqual({ backupRpcUrl: null, delayMs: 0 });
    expect(parseHedgeConfig({ SOLANA_BACKUP_RPC_URL: "https://backup.rpc" })).toEqual({
      backupRpcUrl: null,
      delayMs: 0,
    });
    expect(parseHedgeConfig({ RPC_HEDGE_DELAY_MS: "500" })).toEqual({
      backupRpcUrl: null,
      delayMs: 0,
    });
    expect(parseHedgeConfig({ SOLANA_BACKUP_RPC_URL: "https://backup.rpc", RPC_HEDGE_DELAY_MS: "0" })).toEqual({
      backupRpcUrl: null,
      delayMs: 0,
    });
    expect(parseHedgeConfig({ SOLANA_BACKUP_RPC_URL: "https://backup.rpc", RPC_HEDGE_DELAY_MS: "-10" })).toEqual({
      backupRpcUrl: null,
      delayMs: 0,
    });
    expect(parseHedgeConfig({ SOLANA_BACKUP_RPC_URL: "  https://backup.rpc  ", RPC_HEDGE_DELAY_MS: "250" })).toEqual({
      backupRpcUrl: "https://backup.rpc",
      delayMs: 250,
    });
  });

  test("hedgedRead beats a stalled primary, aborts loser, skips backup on fast primary, and handles invalid/errors", async () => {
    // Fast primary: backup never called.
    let backupCalls = 0;
    const fast = await hedgedRead(
      async () => "primary-fast",
      async () => { backupCalls++; return "backup"; },
      50,
    );
    expect(fast).toBe("primary-fast");
    expect(backupCalls).toBe(0);

    // Stalled primary: backup fires after delay, settles first, aborts primary.
    let primaryAborted = false;
    const start = Date.now();
    const hedged = await hedgedRead(
      (signal) => new Promise<string>((resolve, reject) => {
        signal.addEventListener("abort", () => {
          primaryAborted = true;
          reject(new Error("aborted"));
        });
        setTimeout(() => resolve("primary-too-slow"), 2000);
      }),
      async () => {
        await new Promise((r) => setTimeout(r, 10));
        return "backup-winner";
      },
      30,
    );
    const elapsed = Date.now() - start;
    expect(hedged).toBe("backup-winner");
    expect(primaryAborted).toBe(true);
    expect(elapsed).toBeLessThan(500);

    // Pruned primary returns null (invalid): backup fires immediately and wins.
    const nonNull = await hedgedRead<string | null>(
      async () => null,
      async () => "archive-hit",
      500,
      (v) => v !== null,
    );
    expect(nonNull).toBe("archive-hit");

    // Backup fails while primary is running: waits for primary to resolve.
    const primaryAfterBackupErr = await hedgedRead(
      async () => {
        await new Promise((r) => setTimeout(r, 60));
        return "primary-recovered";
      },
      async () => {
        throw new Error("backup down");
      },
      20,
    );
    expect(primaryAfterBackupErr).toBe("primary-recovered");

    // Both fail: rejects cleanly.
    await expect(
      hedgedRead(
        async () => { throw new Error("primary failed"); },
        async () => { throw new Error("backup failed"); },
        20,
      ),
    ).rejects.toThrow("primary failed");
  });

  test("isolated readAsset beats a stalled primary HTTP RPC using SOLANA_BACKUP_RPC_URL + RPC_HEDGE_DELAY_MS", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { BorshInstructionCoder } from "@coral-xyz/anchor";
      import { contract } from "@iqlabs-official/solana-sdk";
      import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
      import bs58 from "bs58";

      const PROGRAM_ID = new PublicKey("9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs");
      const coder = new BorshInstructionCoder(contract.IQ_IDL);
      const signer = Keypair.generate();
      const targetSig = bs58.encode(Buffer.alloc(64, 33));

      const ixData = coder.encode("user_inventory_code_in", {
        on_chain_path: "",
        metadata: JSON.stringify({ data: "from-backup-rpc" }),
        session: null,
      });
      const msg = new TransactionMessage({
        payerKey: signer.publicKey,
        recentBlockhash: "11111111111111111111111111111111",
        instructions: [{ programId: PROGRAM_ID, keys: [], data: ixData }],
      }).compileToV0Message();
      new VersionedTransaction(msg);
      const wireTx = {
        slot: 476000099,
        blockTime: 1796200099,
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

      let primaryHits = 0;
      let backupHits = 0;

      const stalledPrimary = Bun.serve({
        port: 0,
        async fetch(req) {
          primaryHits++;
          const body = await req.json();
          // Deliberately stall primary for 3 seconds.
          await new Promise((r) => setTimeout(r, 3000));
          return Response.json({ jsonrpc: "2.0", id: body.id, result: wireTx });
        },
      });

      const fastBackup = Bun.serve({
        port: 0,
        async fetch(req) {
          backupHits++;
          const body = await req.json();
          return Response.json({ jsonrpc: "2.0", id: body.id, result: wireTx });
        },
      });

      try {
        process.env.SOLANA_RPC_ENDPOINT = "http://127.0.0.1:" + stalledPrimary.port;
        process.env.SOLANA_BACKUP_RPC_URL = "http://127.0.0.1:" + fastBackup.port;
        process.env.RPC_HEDGE_DELAY_MS = "40";
        delete process.env.HELIUS_API_KEY;
        delete process.env.HELIUS_API_KEYS;

        const { readAsset, getRpcMetrics } = await import("./src/chain/solana/reader");
        const t0 = Date.now();
        const result = await readAsset(targetSig);
        const elapsed = Date.now() - t0;

        assert.equal(result.data, "from-backup-rpc");
        assert.ok(elapsed < 1000, "expected hedged backup to beat 3s stalled primary, took " + elapsed + "ms");
        assert.equal(primaryHits, 1);
        assert.equal(backupHits, 1);
        const m = getRpcMetrics();
        assert.equal(m.hedgeDelayMs, 40);
        assert.ok(m.hedgedCalls >= 1);
      } finally {
        stalledPrimary.stop(true);
        fastBackup.stop(true);
      }
      process.exit(0);
    `);
  });
});
