// Durable SQLite { sig -> slot } index inside cache.db (never evicted by LRU).
// Schema is 100% compatible with bz-infra/iq-blockzilla-backfill so pre-populated
// Blockzilla caches and live gateway reads share the exact same sig_slots table.

import type { Database } from "bun:sqlite";
import { getDb } from "./store";

const SOLANA_SLOTS_PER_EPOCH = 432_000;

let preparedDb: Database | null = null;

export function ensureSigSlotsTable(db: Database): void {
  if (preparedDb === db) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS sig_slots (
      sig TEXT PRIMARY KEY,
      slot INTEGER NOT NULL,
      epoch INTEGER NOT NULL,
      block_time INTEGER,
      tx_version TEXT NOT NULL,
      instruction_name TEXT NOT NULL,
      signer TEXT,
      storage_kind TEXT NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sig_slots_slot ON sig_slots(slot)`);
  preparedDb = db;
}

export async function recordSigSlot(entry: {
  sig: string;
  slot: number;
  epoch?: number;
  blockTime?: number | null;
  txVersion?: string;
  instructionName?: string;
  signer?: string | null;
  storageKind?: string;
}): Promise<void> {
  if (!entry.sig || !Number.isSafeInteger(entry.slot) || entry.slot < 0) return;
  const epoch = entry.epoch !== undefined && Number.isSafeInteger(entry.epoch) && entry.epoch >= 0
    ? entry.epoch
    : Math.floor(entry.slot / SOLANA_SLOTS_PER_EPOCH);
  const blockTime = typeof entry.blockTime === "number" && Number.isFinite(entry.blockTime)
    ? Math.floor(entry.blockTime)
    : null;
  const db = await getDb();
  ensureSigSlotsTable(db);
  db.run(
    `INSERT OR REPLACE INTO sig_slots
      (sig, slot, epoch, block_time, tx_version, instruction_name, signer, storage_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.sig,
      entry.slot,
      epoch,
      blockTime,
      entry.txVersion || "unknown",
      entry.instructionName || "unknown",
      entry.signer || null,
      entry.storageKind || "unknown",
    ],
  );
}

export async function getSigSlot(sig: string): Promise<number | null> {
  if (!sig) return null;
  const db = await getDb();
  ensureSigSlotsTable(db);
  const row = db.query<{ slot: number }, [string]>(
    "SELECT slot FROM sig_slots WHERE sig = ?",
  ).get(sig);
  return row ? Number(row.slot) : null;
}
