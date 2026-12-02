// Durable SQLite ref_index + unified query index inside cache.db (never LRU-evicted).
// - ref_index matches bz-infra/iq-blockzilla-backfill and forever-magnet's zero-rent
//   SHA-256 read-only account key convention on user_inventory_code_in.
// - iq_query_items + iq_query_tags power sub-2ms POST /v1/query filtering across
//   writers, tables/connections, refKeys, instructions, kinds, tags, and slot ranges.

import type { Database } from "bun:sqlite";
import { getDb } from "./store";
import { ensureSigSlotsTable } from "./sig-slots";

const FIXED_CODE_IN_ACCOUNTS: Record<string, number> = {
  user_inventory_code_in: 6,
  user_inventory_code_in_for_free: 5,
  db_code_in: 10,
  db_instruction_code_in: 11,
  wallet_connection_code_in: 8,
};

const TABLE_ACCOUNT_INDEX_BY_IX: Record<string, number> = {
  db_code_in: 7,
  db_instruction_code_in: 7,
  wallet_connection_code_in: 7,
};

const MAX_TAG_LEN = 256;
const MAX_TAGS_PER_ITEM = 32;

export interface IndexedTag {
  name: string;
  value: string;
}

let preparedDb: Database | null = null;

function prepare(db: Database): void {
  if (preparedDb === db) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS ref_index (
      ref_key TEXT NOT NULL,
      sig TEXT NOT NULL,
      slot INTEGER NOT NULL,
      block_time INTEGER,
      PRIMARY KEY (ref_key, sig)
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_ref_index_key_slot ON ref_index(ref_key, slot DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_ref_index_sig ON ref_index(sig)`);

  db.run(`
    CREATE TABLE IF NOT EXISTS iq_query_items (
      sig TEXT PRIMARY KEY,
      slot INTEGER NOT NULL DEFAULT 0,
      block_time INTEGER,
      writer TEXT NOT NULL DEFAULT '',
      table_pda TEXT NOT NULL DEFAULT '',
      instruction TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '',
      content_type TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT ''
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_iq_query_slot ON iq_query_items(slot DESC, sig DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_iq_query_writer_slot ON iq_query_items(writer, slot DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_iq_query_table_slot ON iq_query_items(table_pda, slot DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_iq_query_kind_slot ON iq_query_items(kind, slot DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_iq_query_ix_slot ON iq_query_items(instruction, slot DESC)`);

  db.run(`
    CREATE TABLE IF NOT EXISTS iq_query_tags (
      sig TEXT NOT NULL,
      tag_name TEXT NOT NULL,
      tag_value TEXT NOT NULL,
      PRIMARY KEY (sig, tag_name, tag_value)
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_iq_query_tags_kv ON iq_query_tags(tag_name, tag_value, sig)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_iq_query_tags_sig ON iq_query_tags(sig)`);

  ensureSigSlotsTable(db);
  preparedDb = db;
}

/**
 * Extract target table/connection PDA and extra zero-rent read-only ref_index keys
 * from an IQ code_in instruction's account list.
 */
export function extractCodeInRefKeys(
  instructionName: string,
  accountKeys: readonly string[],
  ixAccountIndices: readonly number[],
): { tablePda?: string; refKeys: string[] } {
  const tableIdxPos = TABLE_ACCOUNT_INDEX_BY_IX[instructionName];
  let tablePda: string | undefined;
  if (tableIdxPos !== undefined && ixAccountIndices.length > tableIdxPos) {
    const candidate = accountKeys[ixAccountIndices[tableIdxPos]];
    if (candidate) tablePda = candidate;
  }

  const fixedCount = FIXED_CODE_IN_ACCOUNTS[instructionName];
  if (fixedCount === undefined || ixAccountIndices.length <= fixedCount) {
    return { tablePda, refKeys: [] };
  }

  const seen = new Set<string>();
  const refKeys: string[] = [];
  for (let i = fixedCount; i < ixAccountIndices.length; i++) {
    const key = accountKeys[ixAccountIndices[i]];
    if (key && !seen.has(key)) {
      seen.add(key);
      refKeys.push(key);
    }
  }
  return { tablePda, refKeys };
}

function pushTag(out: IndexedTag[], seen: Set<string>, rawName: unknown, rawValue: unknown): void {
  if (out.length >= MAX_TAGS_PER_ITEM) return;
  if (typeof rawName !== "string") return;
  const name = rawName.trim().slice(0, MAX_TAG_LEN);
  if (!name) return;
  if (rawValue === null || rawValue === undefined) return;
  const value = (typeof rawValue === "string" ? rawValue : typeof rawValue === "number" || typeof rawValue === "boolean" ? String(rawValue) : "").trim().slice(0, MAX_TAG_LEN);
  if (!value) return;
  const dedupKey = `${name}\0${value}`;
  if (seen.has(dedupKey)) return;
  seen.add(dedupKey);
  out.push({ name, value });
}

/** Parse normalized kind, contentType, and queryable tags from inscription metadata JSON. */
export function extractMetadataTags(
  metadataStr: string,
): { kind: string; contentType: string; tags: IndexedTag[] } {
  let kind = "";
  let contentType = "";
  const tags: IndexedTag[] = [];
  const seen = new Set<string>();

  let parsedMeta: Record<string, unknown> | null = null;
  if (metadataStr) {
    try {
      const candidate = JSON.parse(metadataStr);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedMeta = candidate as Record<string, unknown>;
      }
    } catch {}
  }

  if (parsedMeta && typeof parsedMeta.kind === "string" && parsedMeta.kind.trim()) {
    kind = parsedMeta.kind.trim().slice(0, 64);
  }

  if (parsedMeta) {
    const rawCt = parsedMeta.filetype ?? parsedMeta.contentType ?? parsedMeta.content_type;
    if (typeof rawCt === "string" && rawCt.trim()) {
      contentType = rawCt.trim().slice(0, 128);
    }

    if (Array.isArray(parsedMeta.tags)) {
      for (const entry of parsedMeta.tags) {
        if (entry && typeof entry === "object") {
          const obj = entry as { name?: unknown; value?: unknown };
          pushTag(tags, seen, obj.name, obj.value);
        }
      }
    } else if (parsedMeta.tags && typeof parsedMeta.tags === "object") {
      for (const [k, v] of Object.entries(parsedMeta.tags as Record<string, unknown>)) {
        pushTag(tags, seen, k, v);
      }
    }

    if (Array.isArray(parsedMeta.attributes)) {
      for (const attr of parsedMeta.attributes) {
        if (attr && typeof attr === "object") {
          const obj = attr as { trait_type?: unknown; value?: unknown };
          pushTag(tags, seen, obj.trait_type, obj.value);
        }
      }
    }

    for (const field of ["filename", "filetype", "symbol", "kind", "type", "channel", "app", "protocol"]) {
      if (typeof parsedMeta[field] === "string") {
        pushTag(tags, seen, field, parsedMeta[field]);
      }
    }
  }

  if (kind) pushTag(tags, seen, "kind", kind);
  if (contentType) pushTag(tags, seen, "Content-Type", contentType);

  return { kind, contentType, tags };
}

export async function recordRefEntries(
  refKeys: readonly string[],
  sig: string,
  slot: number,
  blockTime?: number | null,
): Promise<void> {
  if (!sig || refKeys.length === 0) return;
  const db = await getDb();
  prepare(db);
  const safeSlot = Number.isSafeInteger(slot) && slot >= 0 ? slot : 0;
  const safeTime = typeof blockTime === "number" && Number.isFinite(blockTime) ? Math.floor(blockTime) : null;
  const stmt = db.prepare(
    "INSERT OR REPLACE INTO ref_index (ref_key, sig, slot, block_time) VALUES (?, ?, ?, ?)",
  );
  db.transaction(() => {
    for (const refKey of refKeys) {
      if (refKey) stmt.run(refKey, sig, safeSlot, safeTime);
    }
  })();
}

export async function listRefSignatures(refKey: string, limit = 1000): Promise<string[]> {
  if (!refKey) return [];
  const db = await getDb();
  prepare(db);
  const clamped = Math.min(Math.max(Math.floor(limit), 1), 10_000);
  return db.query<{ sig: string }, [string, number]>(
    "SELECT sig FROM ref_index WHERE ref_key = ? ORDER BY slot DESC, sig DESC LIMIT ?",
  ).all(refKey, clamped).map((r) => r.sig);
}

export async function recordIndexedItem(item: {
  sig: string;
  slot?: number | null;
  blockTime?: number | null;
  writer?: string | null;
  tablePda?: string | null;
  instruction?: string | null;
  kind?: string | null;
  contentType?: string | null;
  metadata?: string | null;
  refKeys?: readonly string[];
  tags?: readonly IndexedTag[];
}): Promise<void> {
  if (!item.sig) return;
  const db = await getDb();
  prepare(db);

  const safeSlot = typeof item.slot === "number" && Number.isSafeInteger(item.slot) && item.slot >= 0
    ? item.slot
    : 0;
  const safeTime = typeof item.blockTime === "number" && Number.isFinite(item.blockTime)
    ? Math.floor(item.blockTime)
    : null;
  const writer = (item.writer ?? "").trim();
  const tablePda = (item.tablePda ?? "").trim();
  const instruction = (item.instruction ?? "").trim();
  const metadataStr = typeof item.metadata === "string" ? item.metadata : "";
  const derived = extractMetadataTags(metadataStr);
  const kind = (item.kind ?? derived.kind).trim();
  const contentType = (item.contentType ?? derived.contentType).trim();

  const mergedTags: IndexedTag[] = [];
  const tagSeen = new Set<string>();
  for (const t of [...(item.tags ?? []), ...derived.tags]) {
    pushTag(mergedTags, tagSeen, t.name, t.value);
  }

  db.transaction(() => {
    db.run(
      `INSERT INTO iq_query_items
        (sig, slot, block_time, writer, table_pda, instruction, kind, content_type, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sig) DO UPDATE SET
        slot = CASE WHEN excluded.slot > 0 THEN excluded.slot ELSE slot END,
        block_time = COALESCE(excluded.block_time, block_time),
        writer = CASE WHEN excluded.writer != '' THEN excluded.writer ELSE writer END,
        table_pda = CASE WHEN excluded.table_pda != '' THEN excluded.table_pda ELSE table_pda END,
        instruction = CASE WHEN excluded.instruction != '' THEN excluded.instruction ELSE instruction END,
        kind = CASE WHEN excluded.kind != '' THEN excluded.kind ELSE kind END,
        content_type = CASE WHEN excluded.content_type != '' THEN excluded.content_type ELSE content_type END,
        metadata_json = CASE WHEN excluded.metadata_json != '' THEN excluded.metadata_json ELSE metadata_json END`,
      [item.sig, safeSlot, safeTime, writer, tablePda, instruction, kind, contentType, metadataStr],
    );

    if (mergedTags.length > 0) {
      const tagStmt = db.prepare(
        "INSERT OR IGNORE INTO iq_query_tags (sig, tag_name, tag_value) VALUES (?, ?, ?)",
      );
      for (const t of mergedTags) {
        tagStmt.run(item.sig, t.name, t.value);
      }
    }

    if (item.refKeys && item.refKeys.length > 0) {
      const refStmt = db.prepare(
        "INSERT OR REPLACE INTO ref_index (ref_key, sig, slot, block_time) VALUES (?, ?, ?, ?)",
      );
      for (const rk of item.refKeys) {
        if (rk) refStmt.run(rk, item.sig, safeSlot, safeTime);
      }
    }
  })();
}

function encodeCursor(slot: number, sig: string): string {
  return Buffer.from(JSON.stringify({ slot, sig }), "utf8").toString("base64url");
}

function decodeCursor(raw?: string): { slot: number; sig: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      slot?: unknown;
      sig?: unknown;
    };
    if (typeof parsed.slot === "number" && Number.isSafeInteger(parsed.slot) && typeof parsed.sig === "string" && parsed.sig) {
      return { slot: parsed.slot, sig: parsed.sig };
    }
  } catch {}
  return null;
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

/**
 * Execute a structured multi-filter query against SQLite indexes in <2ms.
 * Queries ref_index directly when refKeys are specified (compatible with
 * cache.db files populated by bz-infra/iq-blockzilla-backfill) and uses
 * covering indexes on iq_query_items + iq_query_tags for all other filters.
 */
export async function queryIndexedItems(filter: {
  writers?: string[];
  tables?: string[];
  refKeys?: string[];
  instructions?: string[];
  kinds?: string[];
  tags?: Array<{ name: string; values: string[] }>;
  slotRange?: { min?: number; max?: number };
  blockTimeRange?: { min?: number; max?: number };
  sort?: "slot_desc" | "slot_asc";
  limit?: number;
  cursor?: string;
  includeMetadata?: boolean;
}): Promise<{
  items: Array<{
    signature: string;
    slot: number;
    blockTime: number | null;
    writer: string | null;
    tablePda: string | null;
    instruction: string | null;
    kind: string | null;
    contentType: string | null;
    refKeys: string[];
    tags: IndexedTag[];
    metadata?: unknown;
  }>;
  nextCursor: string | null;
  tookMs: number;
}> {
  const t0 = performance.now();
  const db = await getDb();
  prepare(db);

  const limit = Math.min(Math.max(Math.floor(filter.limit ?? 25), 1), 200);
  const ascending = filter.sort === "slot_asc";
  const cursor = decodeCursor(filter.cursor);

  const where: string[] = [];
  const params: Array<string | number> = [];

  const hasRefKeys = Boolean(filter.refKeys && filter.refKeys.length > 0);
  let selectFrom: string;
  let slotExpr: string;
  let blockTimeExpr: string;
  let sigExpr: string;
  let writerExpr: string;
  let tableExpr: string;
  let ixExpr: string;
  let kindExpr: string;
  let ctExpr: string;
  let metaExpr: string;
  let groupBy = "";

  if (hasRefKeys) {
    selectFrom = `
      FROM ref_index r
      LEFT JOIN iq_query_items q ON q.sig = r.sig
      LEFT JOIN sig_slots s ON s.sig = r.sig
    `;
    sigExpr = "r.sig";
    slotExpr = "MAX(CASE WHEN r.slot > 0 THEN r.slot ELSE COALESCE(q.slot, s.slot, 0) END)";
    blockTimeExpr = "COALESCE(MAX(r.block_time), q.block_time, s.block_time)";
    writerExpr = "COALESCE(NULLIF(q.writer, ''), s.signer, '')";
    tableExpr = "COALESCE(q.table_pda, '')";
    ixExpr = "COALESCE(NULLIF(q.instruction, ''), s.instruction_name, '')";
    kindExpr = "COALESCE(q.kind, '')";
    ctExpr = "COALESCE(q.content_type, '')";
    metaExpr = "COALESCE(q.metadata_json, '')";
    groupBy = "GROUP BY r.sig";

    where.push(`r.ref_key IN (${placeholders(filter.refKeys!.length)})`);
    params.push(...filter.refKeys!);
  } else {
    selectFrom = "FROM iq_query_items q";
    sigExpr = "q.sig";
    slotExpr = "q.slot";
    blockTimeExpr = "q.block_time";
    writerExpr = "q.writer";
    tableExpr = "q.table_pda";
    ixExpr = "q.instruction";
    kindExpr = "q.kind";
    ctExpr = "q.content_type";
    metaExpr = "q.metadata_json";
  }

  if (filter.writers && filter.writers.length > 0) {
    where.push(`${writerExpr} IN (${placeholders(filter.writers.length)})`);
    params.push(...filter.writers);
  }
  if (filter.tables && filter.tables.length > 0) {
    where.push(`${tableExpr} IN (${placeholders(filter.tables.length)})`);
    params.push(...filter.tables);
  }
  if (filter.instructions && filter.instructions.length > 0) {
    where.push(`${ixExpr} IN (${placeholders(filter.instructions.length)})`);
    params.push(...filter.instructions);
  }
  if (filter.kinds && filter.kinds.length > 0) {
    where.push(`${kindExpr} IN (${placeholders(filter.kinds.length)})`);
    params.push(...filter.kinds);
  }
  if (filter.tags && filter.tags.length > 0) {
    for (const tag of filter.tags) {
      if (!tag.name || !tag.values || tag.values.length === 0) continue;
      where.push(
        `EXISTS (SELECT 1 FROM iq_query_tags t WHERE t.sig = ${sigExpr} AND t.tag_name = ? AND t.tag_value IN (${placeholders(tag.values.length)}))`,
      );
      params.push(tag.name, ...tag.values);
    }
  }

  const rawSlotCol = hasRefKeys ? "r.slot" : "q.slot";
  const rawBlockTimeCol = hasRefKeys ? "COALESCE(r.block_time, q.block_time, s.block_time)" : "q.block_time";

  if (filter.slotRange?.min !== undefined) {
    where.push(`${rawSlotCol} >= ?`);
    params.push(filter.slotRange.min);
  }
  if (filter.slotRange?.max !== undefined) {
    where.push(`${rawSlotCol} <= ?`);
    params.push(filter.slotRange.max);
  }
  if (filter.blockTimeRange?.min !== undefined) {
    where.push(`${rawBlockTimeCol} >= ?`);
    params.push(filter.blockTimeRange.min);
  }
  if (filter.blockTimeRange?.max !== undefined) {
    where.push(`${rawBlockTimeCol} <= ?`);
    params.push(filter.blockTimeRange.max);
  }

  if (cursor) {
    const cmp = ascending ? ">" : "<";
    where.push(`(${rawSlotCol} ${cmp} ? OR (${rawSlotCol} = ? AND ${sigExpr} ${cmp} ?))`);
    params.push(cursor.slot, cursor.slot, cursor.sig);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const orderDir = ascending ? "ASC" : "DESC";
  const sql = `
    SELECT
      ${sigExpr} AS sig,
      ${slotExpr} AS slot,
      ${blockTimeExpr} AS block_time,
      ${writerExpr} AS writer,
      ${tableExpr} AS table_pda,
      ${ixExpr} AS instruction,
      ${kindExpr} AS kind,
      ${ctExpr} AS content_type,
      ${metaExpr} AS metadata_json
    ${selectFrom}
    ${whereSql}
    ${groupBy}
    ORDER BY slot ${orderDir}, sig ${orderDir}
    LIMIT ?
  `;
  params.push(limit + 1);

  const rows = db.query<{
    sig: string;
    slot: number;
    block_time: number | null;
    writer: string;
    table_pda: string;
    instruction: string;
    kind: string;
    content_type: string;
    metadata_json: string;
  }, Array<string | number>>(sql).all(...params);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const sigs = page.map((r) => r.sig);

  const refsBySig = new Map<string, string[]>();
  const tagsBySig = new Map<string, IndexedTag[]>();
  if (sigs.length > 0) {
    const ph = placeholders(sigs.length);
    for (const r of db.query<{ sig: string; ref_key: string }, string[]>(
      `SELECT sig, ref_key FROM ref_index WHERE sig IN (${ph})`,
    ).all(...sigs)) {
      const list = refsBySig.get(r.sig) ?? [];
      list.push(r.ref_key);
      refsBySig.set(r.sig, list);
    }
    for (const t of db.query<{ sig: string; tag_name: string; tag_value: string }, string[]>(
      `SELECT sig, tag_name, tag_value FROM iq_query_tags WHERE sig IN (${ph})`,
    ).all(...sigs)) {
      const list = tagsBySig.get(t.sig) ?? [];
      list.push({ name: t.tag_name, value: t.tag_value });
      tagsBySig.set(t.sig, list);
    }
  }

  const items = page.map((row) => {
    let parsedMeta: unknown = undefined;
    if (filter.includeMetadata && row.metadata_json) {
      try {
        parsedMeta = JSON.parse(row.metadata_json);
      } catch {
        parsedMeta = row.metadata_json;
      }
    }
    return {
      signature: row.sig,
      slot: Number(row.slot),
      blockTime: row.block_time === null ? null : Number(row.block_time),
      writer: row.writer || null,
      tablePda: row.table_pda || null,
      instruction: row.instruction || null,
      kind: row.kind || null,
      contentType: row.content_type || null,
      refKeys: refsBySig.get(row.sig) ?? [],
      tags: tagsBySig.get(row.sig) ?? [],
      ...(filter.includeMetadata ? { metadata: parsedMeta } : {}),
    };
  });

  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(Number(last.slot), last.sig) : null;
  const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
  return { items, nextCursor, tookMs };
}

export async function getQueryIndexStats(): Promise<{
  sigSlots: number;
  refIndexEntries: number;
  queryItems: number;
  queryTags: number;
}> {
  const db = await getDb();
  prepare(db);
  const count = (table: string) =>
    db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;
  return {
    sigSlots: count("sig_slots"),
    refIndexEntries: count("ref_index"),
    queryItems: count("iq_query_items"),
    queryTags: count("iq_query_tags"),
  };
}
