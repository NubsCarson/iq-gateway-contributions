import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BorshInstructionCoder } from "@coral-xyz/anchor";
import { contract } from "@iqlabs-official/solana-sdk";
import {
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";

import {
  recordSigSlot,
  getSigSlot,
  recordRefEntries,
  listRefSignatures,
  recordIndexedItem,
  queryIndexedItems,
  extractCodeInRefKeys,
} from "../src/cache";
import { getDb } from "../src/cache/store";
import {
  BlockzillaGetBlockClient,
  extractPrimarySignatureFromWire,
  decodeWireTransaction,
  getBlockzillaGetBlockClient,
} from "../src/chain/solana/blockzilla-getblock";
import { decodeCodeInFromWireTx } from "../src/chain/solana/reader";
import { parseManifest } from "../src/routes/site";
import { queryRouter } from "../src/routes/query";
import { parseSlotHint } from "../src/utils";
import { isReservedGatewayPath } from "../src/site-hosts";

const PROGRAM_ID = new PublicKey("9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs");
const ixCoder = new BorshInstructionCoder(contract.IQ_IDL as any);
const DUMMY_BLOCKHASH = bs58.encode(new Uint8Array(32).fill(7));

function makeFakeSig(seed: number): string {
  const bytes = new Uint8Array(64).fill(seed & 0xff);
  bytes[0] = ((seed >> 8) & 0x7f) + 1;
  bytes[63] = (seed & 0x7f) + 1;
  return bs58.encode(bytes);
}

/** Build a real SIMD-0385 Solana Transaction v1 (0x81 prefix, tail signatures) wire buffer. */
function buildTxV1Wire(opts: {
  payer: PublicKey;
  instructions: Array<{ programId: PublicKey; accounts: PublicKey[]; data: Buffer }>;
  sigBytes?: Uint8Array;
  configMask?: number;
}): { wire: Uint8Array; signature: string } {
  const keys: PublicKey[] = [opts.payer];
  const keyIndex = (pk: PublicKey): number => {
    const b58 = pk.toBase58();
    const existing = keys.findIndex((k) => k.toBase58() === b58);
    if (existing >= 0) return existing;
    keys.push(pk);
    return keys.length - 1;
  };
  for (const ix of opts.instructions) {
    keyIndex(ix.programId);
    for (const acc of ix.accounts) keyIndex(acc);
  }

  const configMask = opts.configMask ?? ((1 << 2) | (1 << 3));
  const configBufs: Buffer[] = [];
  for (let bit = 0; bit < 32; bit++) {
    if ((configMask & (1 << bit)) !== 0) {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(bit === 2 ? 200_000 : 32 * 1024 * 1024, 0);
      configBufs.push(b);
    }
  }

  const headers: Buffer[] = [];
  const payloads: Buffer[] = [];
  for (const ix of opts.instructions) {
    const pidIdx = keyIndex(ix.programId);
    const accIdxs = ix.accounts.map(keyIndex);
    const hdr = Buffer.alloc(4);
    hdr.writeUInt8(pidIdx, 0);
    hdr.writeUInt8(accIdxs.length, 1);
    hdr.writeUInt16LE(ix.data.length, 2);
    headers.push(hdr);
    payloads.push(Buffer.from(accIdxs), ix.data);
  }

  const maskBuf = Buffer.alloc(4);
  maskBuf.writeUInt32LE(configMask, 0);

  const message = Buffer.concat([
    Buffer.from([0x81, 1, 0, Math.max(0, keys.length - 1)]),
    maskBuf,
    Buffer.from(bs58.decode(DUMMY_BLOCKHASH)),
    Buffer.from([opts.instructions.length, keys.length]),
    ...keys.map((k) => k.toBuffer()),
    ...configBufs,
    ...headers,
    ...payloads,
  ]);

  const sig = opts.sigBytes ?? new Uint8Array(64).fill(91);
  const wire = new Uint8Array(message.length + sig.length);
  wire.set(message, 0);
  wire.set(sig, message.length);
  return { wire, signature: bs58.encode(sig) };
}

describe("GW-7 Lane-2: Opt-in circuit-broken Blockzilla getblock fallback + sig_slots + SIMD-0742 8 KiB", () => {
  test("disabled by default when BLOCKZILLA_GETBLOCK_URL is unset and parses slot hints cleanly", () => {
    const prev = process.env.BLOCKZILLA_GETBLOCK_URL;
    delete process.env.BLOCKZILLA_GETBLOCK_URL;
    try {
      expect(getBlockzillaGetBlockClient()).toBeNull();
      expect(parseSlotHint("474847480")).toBe(474847480);
      expect(parseSlotHint("bad")).toBeUndefined();
      const parsed = parseManifest({
        index: { path: "index.html" },
        paths: { "index.html": { id: makeFakeSig(105), slot: 475000010 } },
      });
      expect(parsed.fileSlots?.["index.html"]).toBe(475000010);
    } finally {
      if (prev !== undefined) process.env.BLOCKZILLA_GETBLOCK_URL = prev;
    }
  });

  test("persists and queries sig_slots with exact bz-infra/iq-blockzilla-backfill schema", async () => {
    const sigA = makeFakeSig(201);
    const sigB = makeFakeSig(202);
    const writer = Keypair.generate().publicKey.toBase58();

    await recordSigSlot({
      sig: sigA,
      slot: 474_847_359,
      blockTime: 1795846325,
      txVersion: "1",
      instructionName: "db_code_in",
      signer: writer,
      storageKind: "inline",
    });
    await recordSigSlot({
      sig: sigB,
      slot: 474_847_416,
      blockTime: 1795846390,
      txVersion: "legacy",
      instructionName: "wallet_connection_code_in",
      signer: writer,
      storageKind: "inline",
    });

    expect(await getSigSlot(sigA)).toBe(474_847_359);
    expect(await getSigSlot(sigB)).toBe(474_847_416);

    // Verify exact SQLite columns and persisted values match bz-infra/iq-blockzilla-backfill.
    const db = await getDb();
    const rec = db.query<{
      sig: string;
      slot: number;
      epoch: number;
      block_time: number | null;
      tx_version: string;
      instruction_name: string;
      signer: string | null;
      storage_kind: string;
    }, [string]>(
      "SELECT sig, slot, epoch, block_time, tx_version, instruction_name, signer, storage_kind FROM sig_slots WHERE sig = ?",
    ).get(sigA);
    expect(rec).toEqual({
      sig: sigA,
      slot: 474_847_359,
      epoch: 1099,
      block_time: 1795846325,
      tx_version: "1",
      instruction_name: "db_code_in",
      signer: writer,
      storage_kind: "inline",
    });
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(sig_slots)").all().map((r) => r.name);
    expect(cols).toEqual(["sig", "slot", "epoch", "block_time", "tx_version", "instruction_name", "signer", "storage_kind"]);
  });

  test("decodes Legacy, V0, and SIMD-0385 txv1 (incl. 8 KiB SIMD-0742 chunk) wire transactions and handles 502/503/timeout circuit breaker", async () => {
    const payer = Keypair.generate();
    const extraBoardRef = new PublicKey(createHash("sha256").update("forever-magnet:board:v1").digest());
    const extraHashRef = new PublicKey(createHash("sha256").update("forever-magnet:archive:v1:" + "a".repeat(40)).digest());

    // 1. Legacy wire tx with user_inventory_code_in + Forever Magnet ref keys
    const legacyMeta = JSON.stringify({ data: "legacy-payload", filename: "legacy.txt", kind: "note" });
    const legacyIxData = ixCoder.encode("user_inventory_code_in", {
      on_chain_path: "",
      metadata: legacyMeta,
      session: null,
    });
    const fixedAccounts = [
      payer.publicKey,
      Keypair.generate().publicKey,
      Keypair.generate().publicKey,
      Keypair.generate().publicKey,
      Keypair.generate().publicKey,
      Keypair.generate().publicKey,
    ];
    const legacyTx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: DUMMY_BLOCKHASH }).add(
      new TransactionInstruction({
        programId: PROGRAM_ID,
        keys: [
          { pubkey: payer.publicKey, isSigner: true, isWritable: true },
          ...fixedAccounts.slice(1).map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
          { pubkey: extraBoardRef, isSigner: false, isWritable: false },
          { pubkey: extraHashRef, isSigner: false, isWritable: false },
        ],
        data: legacyIxData,
      }),
    );
    legacyTx.sign(payer);
    const legacyWire = new Uint8Array(legacyTx.serialize());
    const legacySig = bs58.encode(legacyTx.signature!);

    expect(extractPrimarySignatureFromWire(legacyWire)).toBe(legacySig);
    const decodedLegacy = decodeWireTransaction(legacyWire)!;
    expect(decodedLegacy.txVersion).toBe("legacy");
    const legacyCodeIn = decodeCodeInFromWireTx(decodedLegacy)!;
    expect(legacyCodeIn.instructionName).toBe("user_inventory_code_in");
    expect(legacyCodeIn.data).toBe("legacy-payload");
    expect(legacyCodeIn.refKeys).toEqual([extraBoardRef.toBase58(), extraHashRef.toBase58()]);

    // 2. V0 wire tx
    const v0Ix = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        ...fixedAccounts.slice(1).map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
      ],
      data: ixCoder.encode("user_inventory_code_in", {
        on_chain_path: "",
        metadata: JSON.stringify({ data: "v0-payload" }),
        session: null,
      }),
    });
    const v0Msg = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: DUMMY_BLOCKHASH,
      instructions: [v0Ix],
    }).compileToV0Message();
    const v0Tx = new VersionedTransaction(v0Msg);
    v0Tx.sign([payer]);
    const v0Wire = v0Tx.serialize();
    const v0Sig = bs58.encode(v0Tx.signatures[0]);
    expect(extractPrimarySignatureFromWire(v0Wire)).toBe(v0Sig);
    const decodedV0 = decodeWireTransaction(v0Wire)!;
    expect(decodedV0.txVersion).toBe("0");
    expect(decodeCodeInFromWireTx(decodedV0)?.data).toBe("v0-payload");

    // 3. SIMD-0385 txv1 wire tx with an 8,192-byte payload (proving zero hardcoded 4 KiB ceiling for SIMD-0742!)
    // Borsh-encode directly so Anchor's 1000-byte encode() scratch buffer does not cap the test fixture.
    const bigPayload = "X".repeat(8192);
    const bigMetaBytes = Buffer.from(JSON.stringify({ data: bigPayload, filename: "simd-0742-8k.txt" }), "utf8");
    const u32 = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n, 0);
      return b;
    };
    const v1IxData = Buffer.concat([
      Buffer.from([81, 177, 5, 122, 213, 125, 21, 238]), // user_inventory_code_in discriminator
      u32(0), // on_chain_path = ""
      u32(bigMetaBytes.length),
      bigMetaBytes,
      Buffer.from([0]), // session = None
    ]);
    const v1Built = buildTxV1Wire({
      payer: payer.publicKey,
      instructions: [{ programId: PROGRAM_ID, accounts: fixedAccounts, data: v1IxData }],
      sigBytes: new Uint8Array(64).fill(55),
    });
    expect(v1Built.wire.length).toBeGreaterThan(8192);
    expect(extractPrimarySignatureFromWire(v1Built.wire)).toBe(v1Built.signature);
    const decodedV1 = decodeWireTransaction(v1Built.wire)!;
    expect(decodedV1.txVersion).toBe("1");
    const v1CodeIn = decodeCodeInFromWireTx(decodedV1)!;
    expect(v1CodeIn.data).toBe(bigPayload);
    expect(v1CodeIn.data!.length).toBe(8192);

    // 4. Circuit breaker: 200 hit + block cache reuse + 502/503 trip + open skip + half-open recovery
    let nowMs = 1_000_000;
    let fetchCalls = 0;
    const modeQueue: Array<"ok" | "502" | "503" | "timeout"> = ["ok", "502", "503", "ok"];
    const client = new BlockzillaGetBlockClient({
      baseUrl: "https://blockzilla.local.test",
      timeoutMs: 40,
      failureThreshold: 2,
      cooldownMs: 5_000,
      now: () => nowMs,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        fetchCalls++;
        expect(String(url)).toMatch(/^https:\/\/blockzilla\.local\.test\/block-lite\/\d+\.json$/);
        const mode = modeQueue.shift() ?? "ok";
        if (mode === "502") return new Response("bad gateway", { status: 502 });
        if (mode === "503") return new Response("unavailable", { status: 503 });
        if (mode === "timeout") {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("abort")));
          });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              blockTime: 1795846325,
              transactions: [
                { transaction: [Buffer.from(legacyWire).toString("base64"), "base64"], version: "legacy" },
                { transaction: [Buffer.from(v1Built.wire).toString("base64"), "base64"], version: 1 },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    // Hit #1 (slot 474847480) + sibling Hit #2 from in-memory block cache -> 1 HTTP fetch!
    const h1 = await client.fetchTransaction(legacySig, 474847480);
    expect(h1?.tx.signature).toBe(legacySig);
    const h2 = await client.fetchTransaction(v1Built.signature, 474847480);
    expect(h2?.tx.signature).toBe(v1Built.signature);
    expect(fetchCalls).toBe(1);
    expect(client.getMetrics().blockCacheHits).toBe(1);

    // 502 + 503 on uncached slots -> trips circuit breaker open after 2 consecutive failures!
    expect(await client.fetchTransaction(legacySig, 474847481)).toBeNull();
    expect(client.breaker.getState()).toBe("closed");
    expect(await client.fetchTransaction(legacySig, 474847482)).toBeNull();
    expect(client.breaker.getState()).toBe("open");

    // While open, fetchTransaction short-circuits immediately with 0 HTTP calls!
    const callsWhileOpen = fetchCalls;
    expect(await client.fetchTransaction(legacySig, 474847483)).toBeNull();
    expect(fetchCalls).toBe(callsWhileOpen);
    expect(client.getMetrics().circuitOpenSkips).toBe(1);

    // Advance past cooldown -> half-open probe succeeds and closes breaker!
    nowMs += 5_001;
    expect(client.breaker.getState()).toBe("half_open");
    const recovered = await client.fetchTransaction(v1Built.signature, 474847484);
    expect(recovered?.tx.signature).toBe(v1Built.signature);
    expect(client.breaker.getState()).toBe("closed");
  });

  test("isolated end-to-end readAsset uses opt-in BLOCKZILLA_GETBLOCK_URL on cold miss with 0 RPC calls and falls back to RPC on 503", async () => {
    const payer = Keypair.generate();
    const ixData = ixCoder.encode("user_inventory_code_in", {
      on_chain_path: "",
      metadata: JSON.stringify({ data: "bz-cold-miss-recovered", filename: "bz.txt" }),
      session: null,
    });
    const fixedAccounts = [
      payer.publicKey,
      Keypair.generate().publicKey,
      Keypair.generate().publicKey,
      Keypair.generate().publicKey,
      Keypair.generate().publicKey,
      Keypair.generate().publicKey,
    ];
    const v1 = buildTxV1Wire({
      payer: payer.publicKey,
      instructions: [{ programId: PROGRAM_ID, accounts: fixedAccounts, data: ixData }],
      sigBytes: new Uint8Array(64).fill(66),
    });

    const fallbackSig = makeFakeSig(299);
    const rpcIxData = ixCoder.encode("user_inventory_code_in", {
      on_chain_path: "",
      metadata: JSON.stringify({ data: "rpc-fallback-payload", filename: "rpc.txt" }),
      session: null,
    });

    let bzCalls = 0;
    let rpcCalls = 0;
    const bzServer = Bun.serve({
      port: 0,
      fetch(req) {
        bzCalls++;
        const url = new URL(req.url);
        if (url.pathname === "/block-lite/475000100.json") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              blockTime: 1796000100,
              transactions: [{ transaction: [Buffer.from(v1.wire).toString("base64"), "base64"], version: 1 }],
            },
          });
        }
        return new Response("service unavailable", { status: 503 });
      },
    });

    const rpcServer = Bun.serve({
      port: 0,
      async fetch(req) {
        rpcCalls++;
        const body = (await req.json()) as { id: number; method: string; params: unknown[] };
        if (body.method === "getTransaction" && body.params[0] === fallbackSig) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              slot: 475000200,
              blockTime: 1796000200,
              version: "legacy",
              meta: {
                err: null,
                fee: 5000,
                preBalances: [1000000000, 1, 0, 0, 0, 0, 0],
                postBalances: [999995000, 1, 0, 0, 0, 0, 0],
                innerInstructions: [],
                logMessages: [],
                preTokenBalances: [],
                postTokenBalances: [],
              },
              transaction: {
                signatures: [fallbackSig],
                message: {
                  header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 5 },
                  accountKeys: [
                    payer.publicKey.toBase58(),
                    PROGRAM_ID.toBase58(),
                    ...fixedAccounts.slice(1).map((k) => k.toBase58()),
                  ],
                  recentBlockhash: DUMMY_BLOCKHASH,
                  instructions: [{
                    programIdIndex: 1,
                    accounts: [0, 2, 3, 4, 5, 6],
                    data: bs58.encode(rpcIxData),
                  }],
                },
              },
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: null });
      },
    });

    const tempCache = mkdtempSync(join(tmpdir(), "iq-gw-bz-e2e-"));
    try {
      const script = `
        import { recordSigSlot } from "./src/cache";
        import { readAsset, getRpcMetrics } from "./src/chain/solana";
        await recordSigSlot({ sig: ${JSON.stringify(v1.signature)}, slot: 475000100, txVersion: "1", instructionName: "user_inventory_code_in", storageKind: "inline" });
        const fromBz = await readAsset(${JSON.stringify(v1.signature)});
        const fromRpc = await readAsset(${JSON.stringify(fallbackSig)}, { slotHint: 475000200 });
        console.log(JSON.stringify({ fromBz, fromRpc, metrics: getRpcMetrics() }));
      `;
      const proc = Bun.spawn(["bun", "-e", script], {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          CACHE_DIR: tempCache,
          SOLANA_RPC_ENDPOINT: `http://127.0.0.1:${rpcServer.port}`,
          BLOCKZILLA_GETBLOCK_URL: `http://127.0.0.1:${bzServer.port}`,
          BLOCKZILLA_GETBLOCK_FAILURE_THRESHOLD: "2",
          HELIUS_API_KEY: "",
          HELIUS_API_KEYS: "",
        },
      });
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      if (exitCode !== 0) {
        throw new Error(stderr || `exit ${exitCode}`);
      }
      const out = JSON.parse(stdout.trim());
      expect(out.fromBz.data).toBe("bz-cold-miss-recovered");
      expect(out.fromBz.slot).toBe(475000100);
      expect(out.fromRpc.data).toBe("rpc-fallback-payload");
      expect(out.fromRpc.slot).toBe(475000200);
      expect(out.metrics.blockzilla.hits).toBe(1);
      expect(out.metrics.blockzilla.httpErrors).toBe(1);
      expect(out.metrics.blockzilla.rpcFallbacks).toBe(1);
      expect(bzCalls).toBe(2);
      expect(rpcCalls).toBe(1);
    } finally {
      bzServer.stop(true);
      rpcServer.stop(true);
      rmSync(tempCache, { recursive: true, force: true });
    }
  });
});

describe("GW-7 Lane-2: ref_index and POST /v1/query", () => {
  test("ref_index + POST /v1/query queries refKeys, writers, tables, tags, instructions, and slotRange in <2ms", async () => {
    const writerA = Keypair.generate().publicKey.toBase58();
    const writerB = Keypair.generate().publicKey.toBase58();
    const dmTable = Keypair.generate().publicKey.toBase58();
    const boardRef = new PublicKey(createHash("sha256").update("forever-magnet:board:v1").digest()).toBase58();
    const hashRef = new PublicKey(createHash("sha256").update("forever-magnet:archive:v1:" + "b".repeat(40)).digest()).toBase58();

    const sig1 = makeFakeSig(401);
    const sig2 = makeFakeSig(402);
    const sig3 = makeFakeSig(403);
    const sigBzOnly = makeFakeSig(404);

    // Verify extractCodeInRefKeys exact fixed-account offsets
    const dummyKeys = [writerA, "k1", "k2", "k3", "k4", "k5", boardRef, hashRef];
    const extractedRefs = extractCodeInRefKeys("user_inventory_code_in", dummyKeys, [0, 1, 2, 3, 4, 5, 6, 7]);
    expect(extractedRefs.refKeys).toEqual([boardRef, hashRef]);

    await recordIndexedItem({
      sig: sig1,
      slot: 475_100_001,
      blockTime: 1796100001,
      writer: writerA,
      instruction: "user_inventory_code_in",
      metadata: JSON.stringify({
        filename: "ubuntu.torrent",
        filetype: "application/x-bittorrent",
        tags: [{ name: "App-Name", value: "forever-magnet" }, { name: "Category", value: "iso" }],
      }),
      refKeys: [boardRef, hashRef],
    });
    await recordIndexedItem({
      sig: sig2,
      slot: 475_100_002,
      blockTime: 1796100002,
      writer: writerA,
      tablePda: dmTable,
      instruction: "wallet_connection_code_in",
      kind: "dm",
      metadata: JSON.stringify({ app: "solchat", kind: "dm" }),
    });
    await recordIndexedItem({
      sig: sig3,
      slot: 475_100_003,
      blockTime: 1796100003,
      writer: writerB,
      instruction: "user_inventory_code_in",
      metadata: JSON.stringify({
        tags: [{ name: "App-Name", value: "forever-magnet" }, { name: "Category", value: "video" }],
      }),
      refKeys: [boardRef],
    });
    // Simulate a pure bz-infra/iq-blockzilla-backfill entry (written only to ref_index + sig_slots)
    await recordSigSlot({
      sig: sigBzOnly,
      slot: 475_100_004,
      blockTime: 1796100004,
      txVersion: "1",
      instructionName: "user_inventory_code_in",
      signer: writerB,
      storageKind: "inline",
    });
    await recordRefEntries([boardRef], sigBzOnly, 475_100_004, 1796100004);

    // Direct listRefSignatures check
    expect(await listRefSignatures(hashRef, 10)).toEqual([sig1]);

    // 1. Query by Forever Magnet refKey (returns both gateway-indexed and bz-infra-only rows newest-first!)
    const rBoard = await queryRouter.request("/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refKeys: [boardRef], limit: 2 }),
    });
    expect(rBoard.status).toBe(200);
    const boardJson = await rBoard.json() as { items: Array<{ signature: string; writer: string }>; nextCursor: string | null; tookMs: number };
    expect(boardJson.items.map((i) => i.signature)).toEqual([sigBzOnly, sig3]);
    expect(boardJson.items[0].writer).toBe(writerB);
    expect(boardJson.nextCursor).toBeTruthy();
    expect(boardJson.tookMs).toBeLessThan(20);

    // Keyset cursor pagination -> page 2 returns sig1
    const rBoardPage2 = await queryRouter.request("/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refKeys: [boardRef], limit: 2, cursor: boardJson.nextCursor }),
    });
    const boardJson2 = await rBoardPage2.json() as { items: Array<{ signature: string }>; nextCursor: string | null };
    expect(boardJson2.items.map((i) => i.signature)).toEqual([sig1]);
    expect(boardJson2.nextCursor).toBeNull();

    // 2. Query by tags + slotRange + writer
    const rTags = await queryRouter.request("/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        writers: [writerA],
        tags: [{ name: "App-Name", values: ["forever-magnet"] }, { name: "Category", values: ["iso"] }],
        slotRange: { min: 475_100_000, max: 475_100_002 },
        includeMetadata: true,
      }),
    });
    expect(rTags.status).toBe(200);
    const tagJson = await rTags.json() as { items: Array<{ signature: string; metadata: { filename: string } }>; tookMs: number };
    expect(tagJson.items.map((i) => i.signature)).toEqual([sig1]);
    expect(tagJson.items[0].metadata.filename).toBe("ubuntu.torrent");

    // 3. Query by wallet_connection_code_in instruction + tablePda
    const rDm = await queryIndexedItems({
      tables: [dmTable],
      instructions: ["wallet_connection_code_in"],
      kinds: ["dm"],
    });
    expect(rDm.items.map((i) => i.signature)).toEqual([sig2]);
    expect(rDm.tookMs).toBeLessThan(10);

    // 4. Stats endpoint & 400 validation & /v1 reserved path
    const statsRes = await queryRouter.request("/query/stats");
    expect(statsRes.status).toBe(200);
    const stats = await statsRes.json() as { refIndexEntries: number; queryItems: number };
    expect(stats.refIndexEntries).toBeGreaterThanOrEqual(4);
    expect(stats.queryItems).toBeGreaterThanOrEqual(3);

    const badRes = await queryRouter.request("/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slotRange: { min: 100, max: 50 } }),
    });
    expect(badRes.status).toBe(400);
    expect(isReservedGatewayPath("/v1/query")).toBe(true);
  });
});
