import { Connection, PublicKey, type VersionedTransactionResponse } from "@solana/web3.js";
import { BorshInstructionCoder } from "@coral-xyz/anchor";
import iqlabs, { contract } from "@iqlabs-official/solana-sdk";
import { createHash } from "node:crypto";
import bs58 from "bs58";
import {
  isHeliusEnabled,
  HELIUS_RPC,
  getHeliusRpcUrls,
  heliusGetAllSignatures,
  heliusGetSignatures,
  heliusBatchGetTransactions,
} from "./helius";
import { recordSignerSig } from "./signer-index";
import { enqueueRpc, getQueueStats, getQueueConfig, type Priority } from "../rpc-queue";

const FALLBACK_RPC = process.env.SOLANA_RPC_ENDPOINT || "https://api.mainnet-beta.solana.com";
const RPC_ENDPOINTS: string[] = Array.from(new Set([...getHeliusRpcUrls(), FALLBACK_RPC]));
const PRIMARY_RPC = RPC_ENDPOINTS[0];
const RPC_CONNECTIONS: Connection[] = RPC_ENDPOINTS.map((url) => new Connection(url));

iqlabs.setRpcUrl(PRIMARY_RPC);
const assetReadRps = process.env.SOLANA_ASSET_READ_RPS === undefined
  ? undefined : Number(process.env.SOLANA_ASSET_READ_RPS);
if (assetReadRps !== undefined && (!Number.isFinite(assetReadRps) || assetReadRps <= 0)) {
  throw new Error("SOLANA_ASSET_READ_RPS must be positive");
}

if (isHeliusEnabled()) {
  console.log("[reader] Helius RPC enabled (batch transactions + enhanced endpoints)");
}

// ─── RPC metrics ─────────────────────────────────────────────────────────────

const metrics = {
  totalCalls: 0,
  rateLimited: 0,
  errors: 0,
  fallbacks: 0,
  heliusCalls: 0,
};

export function getRpcMetrics() {
  return {
    ...metrics,
    heliusEnabled: isHeliusEnabled(),
    queue: getQueueStats(),
  };
}

function isFailoverError(msg: string): boolean {
  return msg.includes("fetch failed") ||
    msg.includes("ECONNREFUSED") ||
    msg.includes("503") ||
    msg.includes("max usage reached");
}

// ─── Queue + retry wrapper ───────────────────────────────────────────────────
//
// Every call goes through the in-process queue (src/chain/rpc-queue.ts).
// withSolanaRpc passes an immutable Connection per attempt instead of mutating
// a module-global Connection, avoiding concurrency races during failover.

const MAX_RPC_RETRIES = 2;

export async function withSolanaRpc<T>(
  fn: (conn: Connection) => Promise<T>,
  priority: Priority = "interactive",
): Promise<T> {
  return enqueueRpc(priority, async () => {
    metrics.totalCalls++;
    for (let attempt = 0; attempt <= MAX_RPC_RETRIES; attempt++) {
      let sawRateLimit = false;
      for (let idx = 0; idx < RPC_CONNECTIONS.length; idx++) {
        try {
          return await fn(RPC_CONNECTIONS[idx]);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const hasNext = idx < RPC_CONNECTIONS.length - 1;

          if (msg.includes("429")) {
            metrics.rateLimited++;
            sawRateLimit = true;
            if (hasNext) {
              metrics.fallbacks++;
              continue;
            }
            break;
          }

          if (isFailoverError(msg) && hasNext) {
            metrics.fallbacks++;
            console.warn(`[reader] RPC endpoint ${idx} failed (${msg}), trying next endpoint`);
            continue;
          }

          metrics.errors++;
          throw e;
        }
      }

      if (sawRateLimit && attempt < MAX_RPC_RETRIES) {
        const delay = 1000 * 2 ** attempt;
        console.warn(`[reader] 429 rate-limited across endpoints, retry ${attempt + 1}/${MAX_RPC_RETRIES} after ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      metrics.errors++;
      throw new Error("Solana RPC 429 rate-limited across all endpoints");
    }
    throw new Error("unreachable");
  });
}

async function withRetry<T>(
  fn: () => Promise<T>,
  priority: Priority = "interactive",
  maxRetries = 2,
): Promise<T> {
  return enqueueRpc(priority, async () => {
    metrics.totalCalls++;
    for (let i = 0; i <= maxRetries; i++) {
      try {
        return await fn();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);

        if (msg.includes("429") && i < maxRetries) {
          metrics.rateLimited++;
          const delay = 1000 * 2 ** i;
          console.warn(`[reader] 429 rate-limited, retry ${i + 1}/${maxRetries} after ${delay}ms`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }

        if (i === 0 && FALLBACK_RPC !== PRIMARY_RPC && isFailoverError(msg)) {
          metrics.fallbacks++;
          console.warn(`[reader] Primary RPC failed (${msg}), trying fallback`);
          iqlabs.setRpcUrl(FALLBACK_RPC);
          try {
            return await fn();
          } finally {
            iqlabs.setRpcUrl(PRIMARY_RPC);
          }
        }

        metrics.errors++;
        throw e;
      }
    }
    throw new Error("unreachable");
  });
}

// ─── Public API ──────────────────────────────────────────────────────────────

export function generateETag(content: string | Buffer): string {
  return `"${createHash("sha256").update(content).digest("hex").slice(0, 16)}"`;
}

export function decodeAssetData(data: string, metadata?: string): Buffer {
  // IQ Git explicitly stores blob contents as base64, including tiny files.
  // Keep the legacy heuristic for assets without that format marker.
  let iqGitBlob = false;
  if (metadata) {
    try {
      const parsed = JSON.parse(metadata);
      iqGitBlob = parsed.filetype === "application/octet-stream" &&
        typeof parsed.filename === "string" && parsed.filename.startsWith("iqgit-blob:");
    } catch { /* Older assets may not have JSON metadata. */ }
  }
  if (iqGitBlob) {
    const decoded = Buffer.from(data, "base64");
    if (decoded.toString("base64") !== data) throw new Error("invalid IQ Git blob encoding");
    return decoded;
  }
  if (data.startsWith("data:")) {
    return Buffer.from(data.split(",")[1], "base64");
  }
  if (/^[A-Za-z0-9+/=]+$/.test(data.slice(0, 100)) && data.length > 100) {
    return Buffer.from(data, "base64");
  }
  return Buffer.from(data);
}

export function detectImageType(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x47 && buf[1] === 0x49) return "image/gif";
  if (buf.length > 10 && buf[8] === 0x57 && buf[9] === 0x45) return "image/webp";
  // SVG is text, not magic-byte detectable — sniff the leading <?xml / <svg
  // (allowing a BOM or whitespace) so it isn't served as image/png and broken.
  const head = buf.subarray(0, 256).toString("utf8").replace(/^﻿/, "").trimStart();
  if (/^<(\?xml|svg[\s>])/i.test(head) && /<svg[\s>]/i.test(head)) return "image/svg+xml";
  return null;
}

export async function readAsset(txSig: string) {
  const tx = await withSolanaRpc((conn) =>
    conn.getTransaction(txSig, { maxSupportedTransactionVersion: 1 }),
  );
  if (!tx) throw new Error("transaction not found");

  const result = await iqlabs.reader.readUserInventoryCodeInFromTx(tx,
    assetReadRps === undefined ? undefined : {
      maxRps: assetReadRps, maxConcurrency: getQueueConfig().concurrency,
    });
  const signer = tx.transaction.message.getAccountKeys().get(0)?.toBase58();

  return {
    ...result,
    signer,
    blockTime: tx.blockTime ?? null,
    slot: tx.slot,
  };
}

/** Decode outer code-in metadata from a fetched VersionedTransactionResponse without fetching session or linked-list chunks. */
export function decodeOuterCodeInFromTx(tx: VersionedTransactionResponse): {
  onChainPath: string;
  metadata: string;
  inlineData: string | null;
} | null {
  const message = tx.transaction.message;
  const accountKeys = message.getAccountKeys(tx.meta?.loadedAddresses ? { accountKeysFromLookups: tx.meta.loadedAddresses } : undefined);
  for (const ix of message.compiledInstructions) {
    const programId = accountKeys.get(ix.programIdIndex);
    if (!programId || programId.toBase58() !== PROGRAM_ID_B58) continue;
    const decoded = instructionCoder.decode(Buffer.from(ix.data));
    if (!decoded || !CODE_IN_NAMES.has(decoded.name)) continue;

    const d = decoded.data as { on_chain_path?: string; metadata?: string };
    const onChainPath = d.on_chain_path ?? "";
    const rawMetadata = d.metadata ?? "";
    if (onChainPath.length > 0) {
      return { onChainPath, metadata: rawMetadata, inlineData: null };
    }
    let inlineData: string | null = null;
    let cleanedMetadata = rawMetadata;
    try {
      const parsed = JSON.parse(rawMetadata);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, "data")) {
        const val = parsed.data;
        delete parsed.data;
        cleanedMetadata = JSON.stringify(parsed);
        if (typeof val === "string") inlineData = val;
        else if (val !== undefined && val !== null) inlineData = JSON.stringify(val);
      }
    } catch {}
    return { onChainPath, metadata: cleanedMetadata, inlineData };
  }
  return null;
}

/** Read outer inscription metadata from a single getTransaction call without downloading session/linked-list chunks. */
export async function readAssetMeta(txSig: string): Promise<{ metadata: string; onChainPath: string }> {
  const tx = await withSolanaRpc((conn) =>
    conn.getTransaction(txSig, { maxSupportedTransactionVersion: 1 }),
  );
  if (!tx || tx.meta?.err) throw new Error("transaction not found");
  const outer = decodeOuterCodeInFromTx(tx);
  if (!outer) throw new Error("user_inventory_code_in instruction not found");
  return { metadata: outer.metadata, onChainPath: outer.onChainPath };
}

export async function listUserAssets(userPubkey: string, limit = 20, before?: string) {
  return withRetry(() => iqlabs.reader.fetchInventoryTransactions(new PublicKey(userPubkey), limit, before));
}

export async function listUserSessions(userPubkey: string) {
  return withRetry(() => iqlabs.reader.getSessionPdaList(userPubkey));
}

export async function readUserState(userPubkey: string) {
  return withRetry(() => iqlabs.reader.readUserState(userPubkey));
}

export async function fetchUserConnections(userPubkey: string) {
  return withRetry(() => iqlabs.reader.fetchUserConnections(userPubkey, { speed: 'medium' }));
}

export async function fetchRecentSignatures(
  tablePda: string,
  limit = 50,
  before?: string,
): Promise<string[]> {
  if (isHeliusEnabled()) {
    try {
      metrics.heliusCalls++;
      metrics.totalCalls++;
      return await heliusGetSignatures(tablePda, limit, before, "interactive");
    } catch (e) {
      console.warn("[reader] Helius sig fetch failed, falling back:", e instanceof Error ? e.message : e);
    }
  }

  return withSolanaRpc(async (conn) => {
    const sigs = await conn.getSignaturesForAddress(
      new PublicKey(tablePda), { limit, ...(before && { before }) },
    );
    return sigs.map((s: { signature: string }) => s.signature);
  });
}

function formatRow(
  sig: string,
  data: string | null,
  metadata: string,
  signer?: string,
  blockTime?: number,
  onChainPath?: string,
): Record<string, unknown> {
  let row: Record<string, unknown>;
  if (!data) {
    row = { signature: sig, metadata, data: null };
  } else {
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch {}
    row = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ...(parsed as Record<string, unknown>), __txSignature: sig }
      : { signature: sig, metadata, data };
  }
  if (signer) row.__signer = signer;
  if (typeof blockTime === "number") row.__blockTime = blockTime;
  // Truth from the contract: empty string = inline (metadata-only), non-empty
  // = linked-list head or session pda. Caller may omit (undefined) when the
  // decode path didn't expose it.
  if (typeof onChainPath === "string") row.__onChainPath = onChainPath;
  // Index the signer→sig mapping here so every formatted row gets recorded
  // regardless of which decode path produced it. Cheap (memory + disk).
  if (signer) recordSignerSig(signer, sig);
  return row;
}

/**
 * Extracts fee-payer + block time from a Helius raw tx JSON (no web3.js classes).
 * Used by both decodeRawTxRow and readMultipleRows' fallback path so the two
 * decoders share one normalization.
 */
function extractRawTxMeta(raw: any): { signer?: string; blockTime?: number; accountKeys: string[] } {
  const msg = raw?.transaction?.message;
  const accountKeys: string[] = msg?.accountKeys
    ? (typeof msg.accountKeys[0] === "string" ? msg.accountKeys : msg.accountKeys.map((k: any) => k.pubkey ?? k))
    : [];
  return {
    signer: accountKeys[0],
    blockTime: typeof raw?.blockTime === "number" ? raw.blockTime : undefined,
    accountKeys,
  };
}

export async function readSingleRow(
  sig: string,
  preloaded?: { signer?: string; blockTime?: number; onChainPath?: string },
): Promise<Record<string, unknown> | null> {
  const tx = await withSolanaRpc((conn) =>
    conn.getTransaction(sig, { maxSupportedTransactionVersion: 1 }),
  );
  if (!tx || tx.meta?.err) return null;

  const signer = preloaded?.signer ?? tx.transaction.message.getAccountKeys().get(0)?.toBase58();
  const blockTime = preloaded?.blockTime ?? (tx.blockTime ?? undefined);

  const outer = decodeOuterCodeInFromTx(tx);
  if (!outer) return null;
  const onChainPath = preloaded?.onChainPath ?? outer.onChainPath;

  // Inline rows decode directly from the single outer tx with zero extra RPC calls.
  if (outer.onChainPath.length === 0) {
    return formatRow(sig, outer.inlineData, outer.metadata, signer, blockTime, onChainPath);
  }

  // Session or linked-list row: pass the already-fetched tx to SDK so we never double-fetch it.
  return withRetry(async () => {
    try {
      const codeIn = await iqlabs.reader.readUserInventoryCodeInFromTx(
        tx,
        assetReadRps === undefined ? undefined : {
          maxRps: assetReadRps, maxConcurrency: getQueueConfig().concurrency,
        },
      );
      return formatRow(sig, codeIn.data, codeIn.metadata, signer, blockTime, onChainPath);
    } catch (err) {
      if (err instanceof Error && err.message.includes("instruction not found")) {
        return null;
      }
      throw err;
    }
  });
}

// Decode code_in instructions from raw Helius batch JSON (no web3.js class methods).

const PROGRAM_ID_B58 = "9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs";
const instructionCoder = new BorshInstructionCoder(contract.IQ_IDL);
const CODE_IN_NAMES = new Set([
  "user_inventory_code_in", "user_inventory_code_in_for_free",
  "db_code_in", "db_instruction_code_in", "wallet_connection_code_in",
]);

// Returns the decoded row when the fast path can handle it, otherwise returns
// the onChainPath we observed so the SDK fallback can stamp it on the result.
// onChainPath = undefined means "not a recognized code_in instruction at all".
function decodeRawTxRow(
  sig: string,
  raw: any,
  meta: { signer?: string; blockTime?: number; accountKeys: string[] },
): { row: Record<string, unknown> | null; onChainPath?: string } {
  if (!raw?.transaction?.message) return { row: null };
  const { signer, blockTime, accountKeys } = meta;
  const msg = raw.transaction.message;
  const ixs: Array<{ programIdIndex: number; data: string }> =
    msg.instructions ?? msg.compiledInstructions ?? [];

  for (const ix of ixs) {
    if (accountKeys[ix.programIdIndex] !== PROGRAM_ID_B58) continue;
    const decoded = instructionCoder.decode(Buffer.from(bs58.decode(ix.data)));
    if (!decoded || !CODE_IN_NAMES.has(decoded.name)) continue;

    const d = decoded.data as { on_chain_path?: string; metadata?: string };
    const onChainPath = d.on_chain_path ?? "";
    const metadata = d.metadata ?? "";

    // Session/linked-list posts need full SDK decode — but we've already
    // observed onChainPath, so pass it back so the fallback can include it.
    if (onChainPath.length > 0) return { row: null, onChainPath };

    try {
      const parsed = JSON.parse(metadata);
      if (parsed?.data) {
        const rowData = typeof parsed.data === "string" ? parsed.data : JSON.stringify(parsed.data);
        return { row: formatRow(sig, rowData, metadata, signer, blockTime, onChainPath) };
      }
    } catch {}
    return { row: formatRow(sig, null, metadata, signer, blockTime, onChainPath) };
  }
  return { row: null };
}

export async function fetchSignatureIndex(
  tablePda: string,
  maxSignatures = 10000,
): Promise<string[]> {
  // Heavy: paginates getSignaturesForAddress up to maxSignatures. Per-page
  // queue priority is "background" so it can't crowd out live row reads.
  if (isHeliusEnabled()) {
    try {
      metrics.heliusCalls++;
      metrics.totalCalls++;
      return await heliusGetAllSignatures(tablePda, maxSignatures, "background");
    } catch (e) {
      console.warn("[reader] Helius index fetch failed, falling back:", e instanceof Error ? e.message : e);
    }
  }

  return withRetry(() => iqlabs.reader.collectSignatures(tablePda, maxSignatures), "background");
}

export async function readRowsBySignatures(
  signatures: string[],
  tablePda?: string,
): Promise<Array<Record<string, unknown>>> {
  return withRetry(() => iqlabs.reader.readTableRows(tablePda ?? signatures[0], { signatures }));
}

export async function readMultipleRows(
  signatures: string[],
): Promise<Map<string, Record<string, unknown> | null>> {
  const results = new Map<string, Record<string, unknown> | null>();
  if (signatures.length === 0) return results;

  const needsFullDecode: string[] = [];

  // Keeps the Helius raw tx for sigs that couldn't fast-decode, so the
  // SDK fallback can reuse signer+blockTime instead of refetching the tx.
  // Also carries onChainPath when we observed it during fast-decode — the
  // SDK fallback can't recover it from readCodeIn alone.
  const preloadMap = new Map<string, { signer?: string; blockTime?: number; onChainPath?: string }>();

  if (isHeliusEnabled()) {
    try {
      metrics.heliusCalls++;
      metrics.totalCalls++;
      const txMap = await heliusBatchGetTransactions(signatures, "background");
      for (const sig of signatures) {
        const raw = txMap.get(sig);
        if (!raw) { results.set(sig, null); continue; }
        const meta = extractRawTxMeta(raw);
        const { row, onChainPath } = decodeRawTxRow(sig, raw, meta);
        if (row) {
          results.set(sig, row);
        } else {
          // null = non-row tx or session/linked-list — try full SDK decode
          preloadMap.set(sig, { signer: meta.signer, blockTime: meta.blockTime, onChainPath });
          needsFullDecode.push(sig);
        }
      }
    } catch {
      needsFullDecode.push(...signatures.filter(s => !results.has(s)));
    }
  } else {
    needsFullDecode.push(...signatures);
  }

  // Fall back to readSingleRow for anything the batch couldn't decode
  const CONCURRENCY = isHeliusEnabled() ? 20 : 5;
  for (let i = 0; i < needsFullDecode.length; i += CONCURRENCY) {
    const chunk = needsFullDecode.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(
      chunk.map(async (sig) => ({ sig, row: await readSingleRow(sig, preloadMap.get(sig)) })),
    );
    for (let j = 0; j < settled.length; j++) {
      const r = settled[j];
      if (r.status === "fulfilled") {
        results.set(r.value.sig, r.value.row);
      } else {
        results.set(chunk[j], null);
      }
    }
  }

  return results;
}

/**
 * A code-in feed row is JSON shaped like {"kind","body","who"}. Parse that
 * envelope out of decoded inscription bytes. Returns null for raw bytes or
 * non-record JSON (e.g. NFT metadata), so callers fall back. One source of
 * truth for the envelope shape, shared by the /img and /view routes.
 */
export interface CodeInRecord { kind?: string; body?: string; who?: string; [k: string]: unknown; }
export function parseRecord(buf: Buffer): CodeInRecord | null {
  if (!/^\s*\{/.test(buf.subarray(0, 64).toString("utf8"))) return null;
  try {
    const o = JSON.parse(buf.toString("utf8"));
    if (o && typeof o === "object" && ("kind" in o || "body" in o || "who" in o)) return o as CodeInRecord;
  } catch { /* not a record */ }
  return null;
}
