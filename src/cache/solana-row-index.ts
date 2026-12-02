// Durable SQLite secondary index for Solana table rows.
// Lives in cache.db alongside cache_entries, never pruned by LRU eviction.
// Lets /table/:pda/rows?kind=token answer filtered queries via an O(log N)
// indexed lookup instead of forcing clients to walk hundreds of unfiltered rows.

import type { Database } from "bun:sqlite";
import { getDb } from "./store";

interface SolanaScanState {
  oldestSig: string | null;
  exhausted: boolean;
}

let preparedDb: Database | null = null;

function prepare(db: Database): void {
  if (preparedDb === db) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS solana_row_index (
      table_pda TEXT NOT NULL,
      tx_sig TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT '',
      block_time INTEGER,
      seq INTEGER NOT NULL,
      PRIMARY KEY (table_pda, tx_sig)
    )
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_solana_row_kind
    ON solana_row_index(table_pda, kind, seq DESC)
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_solana_row_seq
    ON solana_row_index(table_pda, seq DESC)
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS solana_table_scan_state (
      table_pda TEXT PRIMARY KEY,
      oldest_sig TEXT,
      exhausted INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )
  `);
  preparedDb = db;
}

export function rowSignature(row: Record<string, unknown>): string | undefined {
  const sig = row.__txSignature ?? row.signature;
  return typeof sig === "string" && sig.length > 0 ? sig : undefined;
}

function rowKindOf(row: Record<string, unknown>): string {
  return typeof row.kind === "string" ? row.kind.trim() : "";
}

function rowTimeOf(row: Record<string, unknown>): number | null {
  if (typeof row.__blockTime === "number" && Number.isFinite(row.__blockTime)) return row.__blockTime;
  if (typeof row.time === "number" && Number.isFinite(row.time)) return row.time;
  return null;
}

/**
 * Record newest-first rows for a Solana table PDA.
 * - `before` omitted: rows are at the head (newest), assigned seqs above current max.
 * - `before` set: rows are older than `before`, assigned seqs strictly below `before`'s seq (or current min).
 */
export async function recordSolanaRows(
  tablePda: string,
  rows: Record<string, unknown>[],
  before?: string,
): Promise<void> {
  if (rows.length === 0) return;
  const db = await getDb();
  prepare(db);

  const items: Array<{ sig: string; kind: string; blockTime: number | null }> = [];
  for (const row of rows) {
    const sig = rowSignature(row);
    if (!sig) continue;
    items.push({ sig, kind: rowKindOf(row), blockTime: rowTimeOf(row) });
  }
  if (items.length === 0) return;

  const existingStmt = db.prepare("SELECT seq FROM solana_row_index WHERE table_pda = ? AND tx_sig = ?");
  const upsertStmt = db.prepare(`
    INSERT INTO solana_row_index (table_pda, tx_sig, kind, block_time, seq)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(table_pda, tx_sig) DO UPDATE SET
      kind = CASE WHEN excluded.kind != '' THEN excluded.kind ELSE kind END,
      block_time = COALESCE(excluded.block_time, block_time)
  `);

  db.transaction(() => {
    const bounds = db.query<{ maxSeq: number | null; minSeq: number | null }, [string]>(
      "SELECT MAX(seq) AS maxSeq, MIN(seq) AS minSeq FROM solana_row_index WHERE table_pda = ?",
    ).get(tablePda);

    if (before) {
      const anchor = existingStmt.get(tablePda, before) as { seq: number } | null;
      let nextSeq = (anchor ? anchor.seq : (bounds?.minSeq ?? 0)) - 1;
      for (const item of items) {
        const already = existingStmt.get(tablePda, item.sig) as { seq: number } | null;
        upsertStmt.run(tablePda, item.sig, item.kind, item.blockTime, already ? already.seq : nextSeq--);
      }
      return;
    }

    // Head-anchored batch (newest-first): items BEFORE the first already-indexed
    // row are newer (> maxSeq), while items AFTER an already-indexed row come
    // from a wider head page (e.g. limit=5 followed by limit=10) and are older (< minSeq).
    const existingSeqs = items.map((item) => (existingStmt.get(tablePda, item.sig) as { seq: number } | null)?.seq ?? null);
    const firstExistingIdx = existingSeqs.findIndex((seq) => seq !== null);
    const newerCount = firstExistingIdx === -1 ? items.length : firstExistingIdx;
    let headSeq = (bounds?.maxSeq ?? 0) + newerCount;
    let tailSeq = (bounds?.minSeq ?? 1) - 1;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const existingSeq = existingSeqs[i];
      if (existingSeq !== null) {
        upsertStmt.run(tablePda, item.sig, item.kind, item.blockTime, existingSeq);
      } else if (firstExistingIdx === -1 || i < firstExistingIdx) {
        upsertStmt.run(tablePda, item.sig, item.kind, item.blockTime, headSeq--);
      } else {
        upsertStmt.run(tablePda, item.sig, item.kind, item.blockTime, tailSeq--);
      }
    }
  })();
}

/** Query newest-first signatures matching `kind`, optionally paginated strictly after `before`. */
export async function listSolanaRowSigsByKind(
  tablePda: string,
  kind: string,
  opts: { limit: number; before?: string },
): Promise<string[]> {
  const db = await getDb();
  prepare(db);

  if (opts.before) {
    const anchor = db.query<{ seq: number }, [string, string]>(
      "SELECT seq FROM solana_row_index WHERE table_pda = ? AND tx_sig = ?",
    ).get(tablePda, opts.before);
    if (anchor) {
      return db.query<{ tx_sig: string }, [string, string, number, number]>(
        `SELECT tx_sig FROM solana_row_index
         WHERE table_pda = ? AND kind = ? AND seq < ?
         ORDER BY seq DESC LIMIT ?`,
      ).all(tablePda, kind, anchor.seq, opts.limit).map((r) => r.tx_sig);
    }
  }

  return db.query<{ tx_sig: string }, [string, string, number]>(
    `SELECT tx_sig FROM solana_row_index
     WHERE table_pda = ? AND kind = ?
     ORDER BY seq DESC LIMIT ?`,
  ).all(tablePda, kind, opts.limit).map((r) => r.tx_sig);
}

export async function getSolanaScanState(tablePda: string): Promise<SolanaScanState | null> {
  const db = await getDb();
  prepare(db);
  const row = db.query<{ oldest_sig: string | null; exhausted: number }, [string]>(
    "SELECT oldest_sig, exhausted FROM solana_table_scan_state WHERE table_pda = ?",
  ).get(tablePda);
  if (!row) return null;
  return { oldestSig: row.oldest_sig, exhausted: row.exhausted === 1 };
}

export async function setSolanaScanState(tablePda: string, state: SolanaScanState): Promise<void> {
  const db = await getDb();
  prepare(db);
  db.run(
    `INSERT OR REPLACE INTO solana_table_scan_state (table_pda, oldest_sig, exhausted, updated_at)
     VALUES (?, ?, ?, ?)`,
    [tablePda, state.oldestSig, state.exhausted ? 1 : 0, Date.now()],
  );
}
