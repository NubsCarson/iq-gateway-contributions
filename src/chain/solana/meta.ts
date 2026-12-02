import { Connection, PublicKey } from "@solana/web3.js";
import { BorshAccountsCoder } from "@coral-xyz/anchor";
import { contract, reader as sdkReader } from "@iqlabs-official/solana-sdk";
import { MemoryCache } from "../../cache";

const NULL_MINT = "11111111111111111111111111111111";
const META_TTL = 5 * 60 * 1000; // 5min: table metadata rarely changes
const accountCoder = new BorshAccountsCoder(contract.IQ_IDL);

const metaRpc = new Connection(
  process.env.SOLANA_RPC_ENDPOINT || "https://api.mainnet-beta.solana.com",
);
const metaCache = new MemoryCache<string>(500);

function bytesToUtf8(raw: unknown): string {
  if (typeof raw === "string") return raw.replace(/\0+$/, "");
  if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    return Buffer.from(raw).toString("utf8").replace(/\0+$/, "");
  }
  if (Array.isArray(raw)) {
    return Buffer.from(raw).toString("utf8").replace(/\0+$/, "");
  }
  return "";
}

function toSafeNumber(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (raw && typeof raw === "object" && "toNumber" in raw && typeof (raw as { toNumber: () => number }).toNumber === "function") {
    return (raw as { toNumber: () => number }).toNumber();
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function resolveConnectionStatus(status: number): "pending" | "approved" | "blocked" | "unknown" {
  if (status === 0) return "pending";
  if (status === 1) return "approved";
  if (status === 2) return "blocked";
  return "unknown";
}

/** Decode an on-chain IQ Connection PDA (used by wallet_connection_code_in / SolChat DMs). */
export function decodeConnectionAccount(data: Buffer | Uint8Array): {
  dbRootId: string;
  name: string;
  columns: string[];
  idCol: string;
  extKeys: string[];
  lastTimestamp: number;
  gate: { mint: string; amount: number; gateType: number } | null;
  partyA: string;
  partyB: string;
  status: "pending" | "approved" | "blocked" | "unknown";
  requester: "a" | "b";
  blocker: "a" | "b" | "none";
} {
  const decoded = accountCoder.decode("Connection", Buffer.from(data)) as {
    db_root_id: unknown;
    column_names: unknown[];
    id_col: unknown;
    ext_keys: unknown[];
    name: unknown;
    gate?: { mint: PublicKey; amount: unknown; gate_type?: number; gateType?: number };
    party_a: PublicKey;
    party_b: PublicKey;
    status: number;
    requester: number;
    blocker: number;
    last_timestamp: unknown;
  };
  const mint = decoded.gate?.mint ? decoded.gate.mint.toBase58() : NULL_MINT;
  const gateType = decoded.gate ? Number(decoded.gate.gate_type ?? decoded.gate.gateType ?? 0) : 0;
  return {
    dbRootId: bytesToUtf8(decoded.db_root_id),
    name: bytesToUtf8(decoded.name),
    columns: Array.isArray(decoded.column_names) ? decoded.column_names.map(bytesToUtf8) : [],
    idCol: bytesToUtf8(decoded.id_col),
    extKeys: Array.isArray(decoded.ext_keys) ? decoded.ext_keys.map(bytesToUtf8) : [],
    lastTimestamp: toSafeNumber(decoded.last_timestamp),
    gate: mint !== NULL_MINT && decoded.gate
      ? { mint, amount: toSafeNumber(decoded.gate.amount), gateType }
      : null,
    partyA: decoded.party_a.toBase58(),
    partyB: decoded.party_b.toBase58(),
    status: resolveConnectionStatus(Number(decoded.status)),
    requester: Number(decoded.requester) === 0 ? "a" : "b",
    blocker: Number(decoded.blocker) === 0 ? "a" : Number(decoded.blocker) === 1 ? "b" : "none",
  };
}

/** Decode on-chain Table or Connection account bytes into unified metadata (null if neither). */
export function decodeTableOrConnectionMeta(data: Buffer | Uint8Array): {
  name: string;
  columns: string[];
  idCol: string;
  lastTimestamp: number;
  gate: { mint: string; amount: number; gateType: number } | null;
  accountType?: "table" | "connection";
  dbRootId?: string;
  partyA?: string;
  partyB?: string;
  status?: "pending" | "approved" | "blocked" | "unknown";
  requester?: "a" | "b";
  blocker?: "a" | "b" | "none";
} | null {
  try {
    const decoded = sdkReader.decodeTableMeta(Buffer.from(data));
    const mint = decoded.gate.mint.toBase58();
    return {
      name: decoded.name,
      columns: decoded.columns,
      idCol: decoded.idCol,
      lastTimestamp: decoded.lastTimestamp,
      gate: mint !== NULL_MINT
        ? { mint, amount: decoded.gate.amount.toNumber(), gateType: decoded.gate.gateType }
        : null,
    };
  } catch {
    // Fall back to Connection PDA decoding so SolChat DM PDAs work on /table/:pda/meta
    // and get lastTimestamp-gated background refreshes on /table/:pda/rows.
  }

  try {
    const connMeta = decodeConnectionAccount(data);
    return {
      name: connMeta.name,
      columns: connMeta.columns,
      idCol: connMeta.idCol,
      lastTimestamp: connMeta.lastTimestamp,
      gate: connMeta.gate,
      accountType: "connection",
      dbRootId: connMeta.dbRootId,
      partyA: connMeta.partyA,
      partyB: connMeta.partyB,
      status: connMeta.status,
      requester: connMeta.requester,
      blocker: connMeta.blocker,
    };
  } catch {
    return null;
  }
}

/** Read and decode on-chain Table or Connection metadata. Returns null if the account
 *  doesn't exist or is neither a Table nor a Connection. Pure chain read, no cache. */
export async function readTableMeta(
  conn: Connection,
  tablePda: string,
): Promise<ReturnType<typeof decodeTableOrConnectionMeta>> {
  const info = await conn.getAccountInfo(new PublicKey(tablePda));
  if (!info) return null;
  return decodeTableOrConnectionMeta(info.data);
}

/** Cached wrapper around readTableMeta. Keyed on PDA only - the meta doesn't
 *  vary per wallet/client, so every caller for the same table within 5min
 *  shares one RPC. Used by /table/:pda/meta and /gate/:pda/check/:wallet. */
export async function getTableMetaCached(
  tablePda: string,
): Promise<Awaited<ReturnType<typeof readTableMeta>>> {
  const cached = metaCache.get(tablePda);
  if (cached !== null) return JSON.parse(cached);
  const meta = await readTableMeta(metaRpc, tablePda);
  // Cache the miss too (stored as "null") - callers probe arbitrary pubkeys
  // (e.g. a wallet) to ask "is this a table?", and a wallet decodes to null.
  // Without this, every such probe re-hits RPC.
  metaCache.set(tablePda, JSON.stringify(meta), META_TTL);
  return meta;
}
