// Backfill historical IQ Labs transactions using Helius gTFA.
// Single pass: scan program txs, decode everything, cache full content.
// After backfill, all historical data is served from disk - zero RPC needed.

import { isHeliusEnabled, HELIUS_RPC, heliusGetTransactionsForAddress, enqueueRpc } from "./chain/solana";
import { getDiskCache, setDiskCache, recordSigSlot, recordIndexedItem, extractCodeInRefKeys } from "./cache";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const PROGRAM_ID = "9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs";
const CODE_IN_INSTRUCTIONS = new Set([
  "user_inventory_code_in",
  "db_code_in",
  "db_instruction_code_in",
  "wallet_connection_code_in",
  "user_inventory_code_in_for_free",
]);
const BACKFILL_FROM_SLOT = process.env.BACKFILL_FROM_SLOT;
const CHECKPOINT_PATH = join(process.env.CACHE_DIR || "./cache", "backfill-checkpoint.json");

let coder: any = null;
let decode58: (s: string) => Uint8Array;

async function initDecoder() {
  if (coder) return;
  const { BorshInstructionCoder } = await import("@coral-xyz/anchor");
  const { contract } = await import("@iqlabs-official/solana-sdk");
  const { default: bs58 } = await import("bs58");
  coder = new BorshInstructionCoder(contract.IQ_IDL as any);
  decode58 = bs58.decode;
}

function decodeIqInstruction(ixData: string): { name: string; data: Record<string, any> } | null {
  try {
    return coder.decode(Buffer.from(decode58(ixData)));
  } catch {
    return null;
  }
}

function normalizeBackfillKey(key: unknown): string {
  if (typeof key === "string") return key;
  if (key && typeof key === "object" && "pubkey" in key && typeof (key as { pubkey: unknown }).pubkey === "string") {
    return (key as { pubkey: string }).pubkey;
  }
  return "";
}

function toHexOpt(val: unknown): string | undefined {
  if (!val) return undefined;
  if (typeof val === "string") return val;
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) return Buffer.from(val).toString("hex");
  if (Array.isArray(val)) return Buffer.from(val).toString("hex");
  return undefined;
}

/**
 * Extract code_in instruction metadata, target table/connection PDA (including
 * wallet_connection_code_in SolChat DM metadata), and extra zero-rent ref_index keys.
 */
export function extractBackfillCodeInIndex(
  tx: any,
  decodeIx: (ixData: string) => { name: string; data: Record<string, any> } | null = decodeIqInstruction,
): {
  instructionName: string;
  onChainPath: string;
  metadata: string;
  inlineData: string | null;
  signer?: string;
  tablePda?: string;
  dbRootIdHex?: string;
  connectionSeedHex?: string;
  refKeys: string[];
  txVersion: string;
} | null {
  const msg = tx?.transaction?.message;
  const rawStatic = msg?.accountKeys ?? msg?.staticAccountKeys ?? [];
  const staticKeys: string[] = Array.isArray(rawStatic) ? rawStatic.map(normalizeBackfillKey) : [];
  const loadedW: string[] = Array.isArray(tx?.meta?.loadedAddresses?.writable)
    ? tx.meta.loadedAddresses.writable.map(normalizeBackfillKey) : [];
  const loadedR: string[] = Array.isArray(tx?.meta?.loadedAddresses?.readonly)
    ? tx.meta.loadedAddresses.readonly.map(normalizeBackfillKey) : [];
  const allKeys = loadedW.length > 0 || loadedR.length > 0 ? [...staticKeys, ...loadedW, ...loadedR] : staticKeys;
  const ixs: Array<{ programIdIndex: number; accounts?: number[]; accountKeyIndexes?: number[]; data: string }> =
    msg?.instructions ?? msg?.compiledInstructions ?? [];
  const signer = staticKeys[0] || undefined;
  const txVersion = tx?.version === 1 ? "1" : tx?.version === 0 ? "0" : "legacy";

  for (const ix of ixs) {
    if (allKeys[ix.programIdIndex] !== PROGRAM_ID) continue;
    const decoded = decodeIx(ix.data);
    if (!decoded || !CODE_IN_INSTRUCTIONS.has(decoded.name)) continue;

    const onChainPath = decoded.data.on_chain_path ?? "";
    const metadata = decoded.data.metadata ?? "";
    let inlineData: string | null = null;
    if (!onChainPath) {
      try {
        const parsed = JSON.parse(metadata);
        if (parsed && typeof parsed === "object" && parsed.data !== undefined && parsed.data !== null) {
          inlineData = typeof parsed.data === "string" ? parsed.data : JSON.stringify(parsed.data);
        }
      } catch {}
    }

    const ixAccounts = Array.isArray(ix.accountKeyIndexes)
      ? ix.accountKeyIndexes
      : Array.isArray(ix.accounts)
        ? ix.accounts
        : [];
    const { tablePda, refKeys } = extractCodeInRefKeys(decoded.name, allKeys, ixAccounts);

    return {
      instructionName: decoded.name,
      onChainPath,
      metadata,
      inlineData,
      signer,
      tablePda,
      dbRootIdHex: toHexOpt(decoded.data.db_root_id),
      connectionSeedHex: toHexOpt(decoded.data.connection_seed),
      refKeys,
      txVersion,
    };
  }

  return null;
}

export async function startBackfill() {
  if (!BACKFILL_FROM_SLOT || !isHeliusEnabled() || !HELIUS_RPC) return;

  const fromSlot = parseInt(BACKFILL_FROM_SLOT, 10);
  if (isNaN(fromSlot)) {
    console.warn("[backfill] Invalid BACKFILL_FROM_SLOT:", BACKFILL_FROM_SLOT);
    return;
  }

  // Resume from checkpoint if cache is intact
  let startSlot = fromSlot;
  if (existsSync(CHECKPOINT_PATH)) {
    try {
      const cp = JSON.parse(readFileSync(CHECKPOINT_PATH, "utf-8"));
      if (cp.lastSlot > fromSlot) {
        // Verify cache DB exists
        const cacheDb = join(process.env.CACHE_DIR || "./cache", "cache.db");
        if (existsSync(cacheDb)) {
          startSlot = cp.lastSlot + 1;
          console.log(`[backfill] Resuming from checkpoint slot ${startSlot} (${cp.totalCached} previously cached)`);
        } else {
          console.log(`[backfill] Checkpoint found but cache DB missing — rescanning from ${fromSlot}`);
          unlinkSync(CHECKPOINT_PATH);
        }
      }
    } catch {}
  }

  console.log(`[backfill] Scanning from slot ${startSlot}`);
  backfill(startSlot).catch((e) => {
    console.error("[backfill] Failed:", e instanceof Error ? e.message : e);
  });
}

async function backfill(fromSlot: number) {
  await initDecoder();

  // Seed pagination token from slot so gTFA starts there (format: "slot:position")
  let paginationToken: string | undefined = fromSlot > 398615411 ? `${fromSlot}:0` : undefined;
  let scanned = 0;
  let cached = 0;
  let skipped = 0;
  let sessions = 0;
  let firstSig = "";
  const startTime = Date.now();

  while (true) {
    const json = await enqueueRpc("background", async () => {
      const res = await fetch(HELIUS_RPC!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getTransactionsForAddress",
          params: [PROGRAM_ID, {
            limit: 100,
            transactionDetails: "full",
            sortOrder: "asc",
            ...(paginationToken ? { paginationToken } : {}),
          }],
        }),
      });
      if (!res.ok) throw new Error(`gTFA HTTP ${res.status}`);
      return await res.json() as { result?: { data?: any[]; paginationToken?: string } };
    }).catch((e) => {
      console.error(`[backfill] gTFA failed: ${e instanceof Error ? e.message : e}`);
      return null;
    });
    if (!json) break;

    const data = json.result?.data ?? [];
    if (data.length === 0) break;
    scanned += data.length;

    for (const tx of data) {
      if ((tx.slot as number) < fromSlot) continue;

      const sig = tx.transaction?.signatures?.[0] as string;
      if (!sig) continue;

      const cacheKey = `data:${sig}`;
      const existing = await getDiskCache("meta", cacheKey);
      if (existing) {
        if (!firstSig) firstSig = sig;
        skipped++;
        continue;
      }

      // Decode IQ Labs code_in instructions (including wallet_connection_code_in SolChat DMs
      // and extra zero-rent ref_index keys on user_inventory_code_in).
      const extracted = extractBackfillCodeInIndex(tx);
      if (!extracted) continue;
      const { instructionName, onChainPath, metadata, signer, tablePda, dbRootIdHex, connectionSeedHex, refKeys, txVersion } = extracted;
      let { inlineData } = extracted;

      // For session files: read all chunks via gTFA on the session PDA
      if (onChainPath && onChainPath.length < 80) {
        try {
          const sessionTxs = await heliusGetTransactionsForAddress(onChainPath, 10000, "background");
          const chunkMap = new Map<number, string>();

          for (const stx of sessionTxs) {
            const sKeys: string[] = (stx as any).transaction?.message?.accountKeys ?? [];
            const sIxs = (stx as any).transaction?.message?.instructions ?? [];
            for (const ix of sIxs) {
              if (sKeys[ix.programIdIndex] !== PROGRAM_ID) continue;
              const decoded = decodeIqInstruction(ix.data);
              if (decoded?.name === "post_chunk") {
                chunkMap.set(decoded.data.index, decoded.data.chunk);
              }
            }
          }

          if (chunkMap.size > 0) {
            inlineData = Array.from(chunkMap.entries())
              .sort(([a], [b]) => a - b)
              .map(([, chunk]) => chunk)
              .join("");
            sessions++;
          }
        } catch { /* session read failed, cache metadata only */ }
      }

      // For linked-list files: skip full read (would need sequential walk, not worth blocking backfill)
      // They'll be read on-demand and cached then

      const storageKind = !onChainPath ? "inline" : onChainPath.length >= 80 ? "linked_list" : "session";
      await setDiskCache("meta", cacheKey, Buffer.from(JSON.stringify({
        data: inlineData,
        metadata,
        signature: sig,
        ...(signer ? { signer } : {}),
        ...(tx.blockTime !== undefined ? { blockTime: tx.blockTime } : {}),
        ...(typeof tx.slot === "number" ? { slot: tx.slot } : {}),
        ...(tablePda ? { tablePda } : {}),
        ...(instructionName === "wallet_connection_code_in" ? {
          instruction: instructionName,
          ...(dbRootIdHex ? { dbRootId: dbRootIdHex } : {}),
          ...(connectionSeedHex ? { connectionSeed: connectionSeedHex } : {}),
        } : {}),
      })));
      if (typeof tx.slot === "number" && Number.isSafeInteger(tx.slot)) {
        await recordSigSlot({
          sig,
          slot: tx.slot,
          blockTime: tx.blockTime ?? null,
          txVersion,
          instructionName,
          signer: signer ?? null,
          storageKind,
        }).catch(() => {});
      }
      await recordIndexedItem({
        sig,
        slot: typeof tx.slot === "number" ? tx.slot : 0,
        blockTime: tx.blockTime ?? null,
        writer: signer ?? null,
        tablePda: tablePda ?? null,
        instruction: instructionName,
        metadata,
        refKeys,
      }).catch(() => {});
      cached++;
      if (!firstSig) firstSig = sig;
    }

    paginationToken = json.result?.paginationToken;
    const lastSlot = data[data.length - 1]?.slot ?? 0;
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[backfill] ${scanned} scanned, ${cached} cached (${sessions} sessions), ${skipped} hit, slot ${lastSlot}, ${elapsed}s`);

    // Save checkpoint after each batch
    try {
      writeFileSync(CHECKPOINT_PATH, JSON.stringify({ lastSlot, totalCached: cached + skipped, firstSig, timestamp: Date.now() }));
    } catch {}

    if (!paginationToken || data.length < 100) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[backfill] Complete: ${scanned} scanned, ${cached} new (${sessions} sessions decoded), ${skipped} already cached, ${elapsed}s`);
}
