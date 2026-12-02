// Opt-in circuit-broken Blockzilla getblock cold-miss fallback.
// Disabled by default (when BLOCKZILLA_GETBLOCK_URL is unset or empty).
// When enabled and a slot hint is known (from sig_slots, query param, or manifest),
// fetches GET ${BLOCKZILLA_GETBLOCK_URL}/block-lite/${slot}.json with a tight abort
// timeout and consecutive-failure circuit breaker, decoding Legacy, V0, and txv1
// (SIMD-0385 0x81 tail-signature) wire transactions with zero 4 KiB ceiling.

import { VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";

export type CircuitState = "closed" | "open" | "half_open";

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt = 0;

  constructor(opts: { failureThreshold?: number; cooldownMs?: number; now?: () => number } = {}) {
    this.failureThreshold = opts.failureThreshold ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    this.now = opts.now ?? (() => Date.now());
  }

  getState(): CircuitState {
    if (this.state === "open" && this.now() - this.openedAt >= this.cooldownMs) {
      this.state = "half_open";
    }
    return this.state;
  }

  canAttempt(): boolean {
    const current = this.getState();
    return current === "closed" || current === "half_open";
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = "closed";
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.state === "half_open" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openedAt = this.now();
    }
  }
}

export interface DecodedWireInstruction {
  programIdIndex: number;
  accountKeyIndexes: number[];
  data: Uint8Array;
}

export interface DecodedWireTransaction {
  signature: string;
  txVersion: "legacy" | "0" | "1";
  numRequiredSignatures: number;
  accountKeys: string[];
  instructions: DecodedWireInstruction[];
  hasUnresolvedLookups?: boolean;
}

function readShortVecLen(buf: Uint8Array, offset: number): { len: number; next: number } | null {
  let len = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift <= 14) {
    const byte = buf[pos++];
    len |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { len, next: pos };
    shift += 7;
  }
  return null;
}

function popcount32(n: number): number {
  let x = n >>> 0;
  let count = 0;
  while (x !== 0) {
    x &= x - 1;
    count += 1;
  }
  return count;
}

/**
 * Extract the primary (first) base58 Ed25519 signature from raw Solana wire bytes
 * across Legacy, V0, and Solana V1 (txv1, SIMD-0385, 0x81 prefix with tail signatures).
 */
export function extractPrimarySignatureFromWire(wire: Uint8Array): string | null {
  if (wire.length < 65) return null;

  // Solana Transaction v1 (SIMD-0385):
  //   byte 0: 0x81 (version 1)
  //   byte 1: numRequiredSignatures
  //   tail: numRequiredSignatures * 64-byte signatures
  if (wire[0] === 0x81) {
    const numSigs = wire[1];
    if (!numSigs || wire.length < 42 + 64 * numSigs) return null;
    const sigStart = wire.length - 64 * numSigs;
    return bs58.encode(wire.subarray(sigStart, sigStart + 64));
  }

  // Legacy & V0: compact-u16 signature count followed immediately by 64-byte signatures.
  const sv = readShortVecLen(wire, 0);
  if (!sv || sv.len === 0 || sv.next + 64 > wire.length) return null;
  return bs58.encode(wire.subarray(sv.next, sv.next + 64));
}

/**
 * Decode a raw Solana wire transaction (Legacy, V0, or SIMD-0385 txv1) into account keys
 * and compiled instructions. Supports full u16 instruction data lengths (up to 65,535 B,
 * so future SIMD-0742 8 KiB+ v1 transactions decode with zero hardcoded 4 KiB ceiling).
 */
export function decodeWireTransaction(wire: Uint8Array): DecodedWireTransaction | null {
  if (wire.length < 65) return null;

  if (wire[0] === 0x81) {
    const numRequiredSignatures = wire[1];
    if (numRequiredSignatures === 0) return null;
    const sigBytes = numRequiredSignatures * 64;
    if (wire.length < 42 + sigBytes) return null;

    const msgEnd = wire.length - sigBytes;
    const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
    const configMask = view.getUint32(4, true);
    const numInstructions = wire[40];
    const numAccountKeys = wire[41];
    if (numAccountKeys === 0 || numAccountKeys > 64 || numInstructions > 64) return null;

    let pos = 42;
    if (pos + numAccountKeys * 32 > msgEnd) return null;
    const accountKeys: string[] = [];
    for (let i = 0; i < numAccountKeys; i++) {
      accountKeys.push(bs58.encode(wire.subarray(pos, pos + 32)));
      pos += 32;
    }

    const configBytes = popcount32(configMask) * 4;
    pos += configBytes;
    if (pos + numInstructions * 4 > msgEnd) return null;

    const ixHeaders: Array<{ programIdIndex: number; numAccounts: number; dataLen: number }> = [];
    for (let i = 0; i < numInstructions; i++) {
      const programIdIndex = wire[pos];
      const numAccounts = wire[pos + 1];
      const dataLen = view.getUint16(pos + 2, true);
      ixHeaders.push({ programIdIndex, numAccounts, dataLen });
      pos += 4;
    }

    const instructions: DecodedWireInstruction[] = [];
    for (const h of ixHeaders) {
      if (pos + h.numAccounts + h.dataLen > msgEnd) return null;
      const accountKeyIndexes = Array.from(wire.subarray(pos, pos + h.numAccounts));
      pos += h.numAccounts;
      const data = wire.subarray(pos, pos + h.dataLen);
      pos += h.dataLen;
      instructions.push({ programIdIndex: h.programIdIndex, accountKeyIndexes, data });
    }

    const signature = bs58.encode(wire.subarray(msgEnd, msgEnd + 64));
    return {
      signature,
      txVersion: "1",
      numRequiredSignatures,
      accountKeys,
      instructions,
    };
  }

  try {
    const vtx = VersionedTransaction.deserialize(wire);
    if (vtx.signatures.length === 0) return null;
    const signature = bs58.encode(vtx.signatures[0]);
    const accountKeys = vtx.message.staticAccountKeys.map((k) => k.toBase58());
    const hasLookups = vtx.version === 0 && vtx.message.addressTableLookups.length > 0;
    const instructions: DecodedWireInstruction[] = vtx.message.compiledInstructions.map((ix) => ({
      programIdIndex: ix.programIdIndex,
      accountKeyIndexes: Array.from(ix.accountKeyIndexes),
      data: ix.data,
    }));
    const hasUnresolvedLookups = hasLookups && instructions.some(
      (ix) => ix.programIdIndex >= accountKeys.length || ix.accountKeyIndexes.some((idx) => idx >= accountKeys.length),
    );
    return {
      signature,
      txVersion: vtx.version === 0 ? "0" : "legacy",
      numRequiredSignatures: vtx.message.header.numRequiredSignatures,
      accountKeys,
      instructions,
      ...(hasUnresolvedLookups ? { hasUnresolvedLookups: true } : {}),
    };
  } catch {
    return null;
  }
}

interface BlockzillaBlockTxEntry {
  transaction: [string, string] | {
    signatures?: string[];
    message?: {
      header?: { numRequiredSignatures?: number };
      accountKeys?: Array<string | { pubkey: string }>;
      instructions?: Array<{ programIdIndex: number; accounts?: number[]; data: string }>;
      compiledInstructions?: Array<{ programIdIndex: number; accountKeyIndexes?: number[]; data: string }>;
    };
  };
  meta?: { err?: unknown; loadedAddresses?: { writable?: string[]; readonly?: string[] } } | null;
  version?: "legacy" | 0 | 1;
}

interface BlockPayload {
  blockTime?: number | null;
  transactions?: BlockzillaBlockTxEntry[];
}

function decodeJsonTxEntry(entry: BlockzillaBlockTxEntry): DecodedWireTransaction | null {
  if (Array.isArray(entry.transaction)) {
    const [b64] = entry.transaction;
    if (typeof b64 !== "string" || !b64) return null;
    return decodeWireTransaction(Uint8Array.from(Buffer.from(b64, "base64")));
  }

  const txObj = entry.transaction;
  const sig = txObj?.signatures?.[0];
  const msg = txObj?.message;
  if (!sig || !msg) return null;

  const rawKeys = msg.accountKeys ?? [];
  const staticKeys = rawKeys.map((k) => (typeof k === "string" ? k : k?.pubkey ?? "")).filter(Boolean);
  const loadedW = entry.meta?.loadedAddresses?.writable ?? [];
  const loadedR = entry.meta?.loadedAddresses?.readonly ?? [];
  const accountKeys = [...staticKeys, ...loadedW, ...loadedR];
  const rawIxs = msg.compiledInstructions ?? msg.instructions ?? [];
  const instructions: DecodedWireInstruction[] = [];

  for (const ix of rawIxs) {
    try {
      instructions.push({
        programIdIndex: ix.programIdIndex,
        accountKeyIndexes: Array.isArray((ix as { accountKeyIndexes?: number[] }).accountKeyIndexes)
          ? (ix as { accountKeyIndexes: number[] }).accountKeyIndexes
          : Array.isArray((ix as { accounts?: number[] }).accounts)
            ? (ix as { accounts: number[] }).accounts
            : [],
        data: bs58.decode(ix.data),
      });
    } catch {}
  }

  const txVersion = entry.version === 1 ? "1" : entry.version === 0 ? "0" : "legacy";
  return {
    signature: sig,
    txVersion,
    numRequiredSignatures: msg.header?.numRequiredSignatures ?? 1,
    accountKeys,
    instructions,
  };
}

const BLOCK_CACHE_MAX_ENTRIES = 64;

export class BlockzillaGetBlockClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  public readonly breaker: CircuitBreaker;

  private readonly blockCache = new Map<
    number,
    { blockTime: number | null; bySig: Map<string, BlockzillaBlockTxEntry> }
  >();

  private readonly stats = {
    attempts: 0,
    hits: 0,
    blockCacheHits: 0,
    httpErrors: 0,
    timeouts: 0,
    circuitOpenSkips: 0,
    rpcFallbacks: 0,
  };

  constructor(opts: {
    baseUrl: string;
    timeoutMs?: number;
    apiKey?: string;
    failureThreshold?: number;
    cooldownMs?: number;
    now?: () => number;
    fetchImpl?: typeof fetch;
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 2500;
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.breaker = new CircuitBreaker({
      failureThreshold: opts.failureThreshold ?? 3,
      cooldownMs: opts.cooldownMs ?? 30_000,
      now: opts.now,
    });
  }

  getMetrics(): {
    enabled: boolean;
    circuitState: CircuitState;
    attempts: number;
    hits: number;
    blockCacheHits: number;
    httpErrors: number;
    timeouts: number;
    circuitOpenSkips: number;
    rpcFallbacks: number;
  } {
    return {
      enabled: true,
      circuitState: this.breaker.getState(),
      ...this.stats,
    };
  }

  recordRpcFallback(): void {
    this.stats.rpcFallbacks += 1;
  }

  private indexBlock(
    slot: number,
    payload: BlockPayload,
  ): { blockTime: number | null; bySig: Map<string, BlockzillaBlockTxEntry> } {
    const bySig = new Map<string, BlockzillaBlockTxEntry>();
    for (const entry of payload.transactions ?? []) {
      let sig: string | null = null;
      if (Array.isArray(entry.transaction)) {
        const [b64] = entry.transaction;
        if (typeof b64 === "string" && b64.length > 0) {
          sig = extractPrimarySignatureFromWire(Uint8Array.from(Buffer.from(b64, "base64")));
        }
      } else if (entry.transaction?.signatures?.[0]) {
        sig = entry.transaction.signatures[0];
      }
      if (sig) bySig.set(sig, entry);
    }

    if (this.blockCache.size >= BLOCK_CACHE_MAX_ENTRIES) {
      const oldest = this.blockCache.keys().next().value;
      if (oldest !== undefined) this.blockCache.delete(oldest);
    }
    const indexed = { blockTime: payload.blockTime ?? null, bySig };
    this.blockCache.set(slot, indexed);
    return indexed;
  }

  async fetchSlotBlock(slot: number): Promise<{ blockTime: number | null; bySig: Map<string, BlockzillaBlockTxEntry> }> {
    const cached = this.blockCache.get(slot);
    if (cached) {
      this.stats.blockCacheHits += 1;
      return cached;
    }

    const url = `${this.baseUrl}/block-lite/${slot}.json`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.apiKey) headers["Authorization"] = `Bearer ${this.apiKey}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("blockzilla_timeout")), this.timeoutMs);

    this.stats.attempts += 1;
    try {
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (!res.ok) {
        this.stats.httpErrors += 1;
        this.breaker.recordFailure();
        throw new Error(`blockzilla HTTP ${res.status}`);
      }

      const raw = (await res.json()) as {
        result?: BlockPayload | null;
        error?: { message?: string };
        blockTime?: number | null;
        transactions?: BlockzillaBlockTxEntry[];
      };
      if (raw.error) {
        this.stats.httpErrors += 1;
        this.breaker.recordFailure();
        throw new Error(`blockzilla RPC error: ${raw.error.message ?? "unknown"}`);
      }

      // Accept both JSON-RPC envelope ({ result: { transactions } }) and direct block JSON ({ transactions }).
      const payload: BlockPayload | null =
        raw.result && Array.isArray(raw.result.transactions)
          ? raw.result
          : Array.isArray(raw.transactions)
            ? raw
            : null;
      if (!payload) {
        this.stats.httpErrors += 1;
        this.breaker.recordFailure();
        throw new Error("blockzilla invalid block payload");
      }

      this.breaker.recordSuccess();
      return this.indexBlock(slot, payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("timeout") || (err instanceof Error && err.name === "AbortError")) {
        this.stats.timeouts += 1;
        this.breaker.recordFailure();
      } else if (!msg.startsWith("blockzilla ")) {
        this.stats.httpErrors += 1;
        this.breaker.recordFailure();
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fetch and decode a single transaction by signature + known slot from Blockzilla.
   * Returns null on any miss, open circuit, failed tx, unresolved ALT, or error so callers
   * can transparently fall back to RPC.
   */
  async fetchTransaction(
    signature: string,
    slot: number,
  ): Promise<{ tx: DecodedWireTransaction; slot: number; blockTime: number | null } | null> {
    if (!Number.isSafeInteger(slot) || slot < 0) return null;
    if (!this.breaker.canAttempt()) {
      this.stats.circuitOpenSkips += 1;
      return null;
    }

    try {
      const block = await this.fetchSlotBlock(slot);
      const entry = block.bySig.get(signature);
      if (!entry) return null;
      if (entry.meta && entry.meta.err !== null && entry.meta.err !== undefined) return null;

      const decoded = decodeJsonTxEntry(entry);
      if (!decoded || decoded.hasUnresolvedLookups) return null;

      this.stats.hits += 1;
      return { tx: decoded, slot, blockTime: block.blockTime };
    } catch {
      return null;
    }
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

let cachedEnvUrl = "";
let cachedClient: BlockzillaGetBlockClient | null = null;

/** Returns the active opt-in Blockzilla client if BLOCKZILLA_GETBLOCK_URL is set, else null. */
export function getBlockzillaGetBlockClient(): BlockzillaGetBlockClient | null {
  const url = (process.env.BLOCKZILLA_GETBLOCK_URL || "").trim().replace(/\/+$/, "");
  if (!url) {
    cachedEnvUrl = "";
    cachedClient = null;
    return null;
  }
  if (cachedClient && cachedEnvUrl === url) return cachedClient;

  cachedEnvUrl = url;
  cachedClient = new BlockzillaGetBlockClient({
    baseUrl: url,
    timeoutMs: parsePositiveInt(process.env.BLOCKZILLA_GETBLOCK_TIMEOUT_MS, 2500),
    failureThreshold: parsePositiveInt(process.env.BLOCKZILLA_GETBLOCK_FAILURE_THRESHOLD, 3),
    cooldownMs: parsePositiveInt(process.env.BLOCKZILLA_GETBLOCK_COOLDOWN_MS, 30_000),
    apiKey: process.env.BLOCKZILLA_GETBLOCK_API_KEY?.trim() || undefined,
  });
  return cachedClient;
}
