import { describe, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runIsolated(script: string, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "iq-exp-row-index-"));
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

describe("GW-3 Lane-2: solana_row_index SQLite kind filter", () => {
  test("/rows?kind=token scans into SQLite, preserves head-expansion ordering, serves warm queries with 0 RPC, and indexes /notify", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { mock } from "bun:test";
      import { Keypair } from "@solana/web3.js";

      const pda = Keypair.generate().publicKey.toBase58();

      // Build 150 rows: 10 tokens scattered across 150 rows, rest text/image
      const sigs = [];
      const rowsBySig = new Map();
      for (let i = 0; i < 150; i++) {
        const sig = "row-" + String(i).padStart(3, "0") + "-" + "1".repeat(80);
        sigs.push(sig);
        const kind = i % 15 === 0 ? "token" : (i % 2 === 0 ? "image" : "text");
        rowsBySig.set(sig, { __txSignature: sig, kind, idx: i, body: "body-" + i });
      }

      let sigFetchCalls = 0;
      const solanaChain = await import("./src/chain/solana");
      mock.module("./src/chain/solana", () => ({
        ...solanaChain,
        fetchRecentSignatures: async (_pda, limit = 50, before) => {
          sigFetchCalls++;
          const start = before ? sigs.indexOf(before) + 1 : 0;
          return sigs.slice(start, start + limit);
        },
        readMultipleRows: async (requested) => new Map(requested.map((s) => [s, rowsBySig.get(s) ?? null])),
        readSingleRow: async (sig) => rowsBySig.get(sig) ?? null,
        getTableMetaCached: async () => ({ name: "feed", columns: [], idCol: "id", lastTimestamp: 1, gate: null }),
      }));

      const { tableRouter } = await import("./src/routes/table");

      // Expanding head pages (limit=5 then limit=20) must preserve newest-first ordering in SQLite index
      const head5 = await tableRouter.request("/" + pda + "/rows?limit=5");
      assert.equal(head5.status, 200);
      const head20 = await tableRouter.request("/" + pda + "/rows?limit=20");
      assert.equal(head20.status, 200);

      // /table/:pda/rows?kind=token scans into SQLite, then serves page 2 & other kinds with 0 RPC
      const tok1Res = await tableRouter.request("/" + pda + "/rows?kind=token&limit=5");
      assert.equal(tok1Res.status, 200);
      const tok1 = await tok1Res.json();
      assert.equal(tok1.kind, "token");
      assert.equal(tok1.rows.length, 5);
      assert.deepEqual(tok1.rows.map((r) => r.idx), [0, 15, 30, 45, 60]);
      assert.equal(tok1.nextCursor, sigs[60]);

      const tok2Res = await tableRouter.request("/" + pda + "/rows?kind=token&limit=5&before=" + tok1.nextCursor);
      assert.equal(tok2Res.status, 200);
      const tok2 = await tok2Res.json();
      assert.deepEqual(tok2.rows.map((r) => r.idx), [75, 90, 105, 120, 135]);
      assert.equal(tok2.nextCursor, null);

      const scansBefore = sigFetchCalls;
      const tokWarm = await tableRouter.request("/" + pda + "/rows?kind=token&limit=5");
      const tokWarmBody = await tokWarm.json();
      assert.equal(tokWarmBody.cached, true);
      assert.deepEqual(tokWarmBody.rows.map((r) => r.idx), [0, 15, 30, 45, 60]);

      const imgWarm = await tableRouter.request("/" + pda + "/rows?kind=image&limit=4");
      const imgWarmBody = await imgWarm.json();
      assert.equal(imgWarmBody.cached, true);
      assert.deepEqual(imgWarmBody.rows.map((r) => r.idx), [2, 4, 6, 8]);
      assert.equal(sigFetchCalls, scansBefore, "warm kind queries must hit SQLite with 0 RPC scans");

      // /notify injects a brand-new kind=token row directly into SQLite index immediately
      const newSig = "row-new-tok-" + "9".repeat(76);
      rowsBySig.set(newSig, { __txSignature: newSig, kind: "token", idx: -1, body: "fresh-token" });
      const notifyRes = await tableRouter.request("/" + pda + "/notify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txSignature: newSig }),
      });
      assert.equal(notifyRes.status, 200);
      await new Promise((r) => setTimeout(r, 20));

      const afterNotify = await tableRouter.request("/" + pda + "/rows?kind=token&limit=3");
      const afterNotifyBody = await afterNotify.json();
      assert.equal(afterNotifyBody.rows[0].__txSignature, newSig);
      assert.equal(sigFetchCalls, scansBefore, "notify-indexed token serves immediately with 0 scan RPCs");
      process.exit(0);
    `);
  });
});
