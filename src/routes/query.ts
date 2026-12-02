// Unified sub-2ms SQLite query endpoint: POST /v1/query & GET /v1/query/stats.
// Queries locally indexed IQ rows, writers, tables/connections, Forever Magnet
// ref_index keys, instruction names, tags, and slot ranges with zero RPC calls.

import { Hono } from "hono";
import { queryIndexedItems, getQueryIndexStats } from "../cache/ref-index";

export const queryRouter = new Hono();

const MAX_LIST_ITEMS = 50;
const MAX_TAG_FILTERS = 20;

function parseStringList(raw: unknown, field: string): { ok: true; value?: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false, error: `${field} must be an array of strings` };
  if (raw.length > MAX_LIST_ITEMS) return { ok: false, error: `${field} exceeds max ${MAX_LIST_ITEMS} items` };
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, error: `${field} entries must be non-empty strings` };
    }
    out.push(item.trim());
  }
  return { ok: true, value: out.length > 0 ? out : undefined };
}

function parseRange(raw: unknown, field: string): { ok: true; value?: { min?: number; max?: number } } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `${field} must be an object with optional min/max` };
  }
  const obj = raw as { min?: unknown; max?: unknown };
  const out: { min?: number; max?: number } = {};
  if (obj.min !== undefined) {
    if (typeof obj.min !== "number" || !Number.isSafeInteger(obj.min) || obj.min < 0) {
      return { ok: false, error: `${field}.min must be a non-negative integer` };
    }
    out.min = obj.min;
  }
  if (obj.max !== undefined) {
    if (typeof obj.max !== "number" || !Number.isSafeInteger(obj.max) || obj.max < 0) {
      return { ok: false, error: `${field}.max must be a non-negative integer` };
    }
    out.max = obj.max;
  }
  if (out.min !== undefined && out.max !== undefined && out.min > out.max) {
    return { ok: false, error: `${field}.min cannot exceed ${field}.max` };
  }
  return { ok: true, value: out.min !== undefined || out.max !== undefined ? out : undefined };
}

queryRouter.post("/query", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "request body must be a JSON object" }, 400);
  }
  const req = body as Record<string, unknown>;

  const writers = parseStringList(req.writers, "writers");
  if (!writers.ok) return c.json({ error: writers.error }, 400);
  const tables = parseStringList(req.tables, "tables");
  if (!tables.ok) return c.json({ error: tables.error }, 400);
  const refKeys = parseStringList(req.refKeys, "refKeys");
  if (!refKeys.ok) return c.json({ error: refKeys.error }, 400);
  const instructions = parseStringList(req.instructions, "instructions");
  if (!instructions.ok) return c.json({ error: instructions.error }, 400);
  const kinds = parseStringList(req.kinds, "kinds");
  if (!kinds.ok) return c.json({ error: kinds.error }, 400);

  const slotRange = parseRange(req.slotRange, "slotRange");
  if (!slotRange.ok) return c.json({ error: slotRange.error }, 400);
  const blockTimeRange = parseRange(req.blockTimeRange, "blockTimeRange");
  if (!blockTimeRange.ok) return c.json({ error: blockTimeRange.error }, 400);

  let tags: Array<{ name: string; values: string[] }> | undefined;
  if (req.tags !== undefined) {
    if (!Array.isArray(req.tags)) return c.json({ error: "tags must be an array" }, 400);
    if (req.tags.length > MAX_TAG_FILTERS) {
      return c.json({ error: `tags exceeds max ${MAX_TAG_FILTERS} filters` }, 400);
    }
    tags = [];
    for (const entry of req.tags) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return c.json({ error: "each tag filter must be { name, values }" }, 400);
      }
      const { name, values } = entry as { name?: unknown; values?: unknown };
      if (typeof name !== "string" || !name.trim()) {
        return c.json({ error: "tag.name must be a non-empty string" }, 400);
      }
      const parsedVals = parseStringList(values, `tags[${name}].values`);
      if (!parsedVals.ok || !parsedVals.value) {
        return c.json({ error: parsedVals.ok ? `tags[${name}].values must be non-empty` : parsedVals.error }, 400);
      }
      tags.push({ name: name.trim(), values: parsedVals.value });
    }
  }

  let sort: "slot_desc" | "slot_asc" | undefined;
  if (req.sort !== undefined) {
    if (req.sort !== "slot_desc" && req.sort !== "slot_asc") {
      return c.json({ error: 'sort must be "slot_desc" or "slot_asc"' }, 400);
    }
    sort = req.sort;
  }

  let limit: number | undefined;
  if (req.limit !== undefined) {
    if (typeof req.limit !== "number" || !Number.isFinite(req.limit) || req.limit < 1) {
      return c.json({ error: "limit must be a positive number" }, 400);
    }
    limit = Math.min(Math.floor(req.limit), 200);
  }

  if (req.cursor !== undefined && typeof req.cursor !== "string") {
    return c.json({ error: "cursor must be a string" }, 400);
  }

  const result = await queryIndexedItems({
    writers: writers.value,
    tables: tables.value,
    refKeys: refKeys.value,
    instructions: instructions.value,
    kinds: kinds.value,
    tags,
    slotRange: slotRange.value,
    blockTimeRange: blockTimeRange.value,
    sort,
    limit,
    cursor: req.cursor as string | undefined,
    includeMetadata: req.includeMetadata === true,
  });

  return c.json({
    items: result.items,
    count: result.items.length,
    nextCursor: result.nextCursor,
    tookMs: result.tookMs,
  });
});

queryRouter.get("/query/stats", async (c) => {
  const stats = await getQueryIndexStats();
  return c.json(stats);
});
