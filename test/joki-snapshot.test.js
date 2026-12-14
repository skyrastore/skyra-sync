// Joki Tahap A — dry-run end-to-end dengan SNAPSHOT ASLI sheet lama (tidak di-commit ke repo).
//   JOKI_SNAPSHOT_DIR=/path/snapshot (default /home/claude/joki/snapshot)
// Dilewati bila folder snapshot tidak ada (mis. di CI / VPS).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as M from "../src/joki/migrate.js";
import { JOKI_DECISIONS } from "../src/joki/migrate-decisions.js";

const SNAP = process.env.JOKI_SNAPSHOT_DIR || "/home/claude/joki/snapshot";
const DIR = process.env.JOKI_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const haveSnap = fs.existsSync(path.join(SNAP, "JOKI_ORDERS.json"));
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}

test("snapshot asli: rekonsiliasi selisih 0, Running 36, payroll & slot = fungsi lama", { skip: !haveSnap && "snapshot asli tidak ada" }, async () => {
  const S = await import("../scripts/joki-migrate.mjs");
  const snap = S.loadSnapshotDir(SNAP);
  const plan = M.buildMigration(snap, { decisions: JOKI_DECISIONS });
  const v = M.verify(snap, plan);
  for (const r of v.reconcile) assert.equal(r.diff, 0, r.name);
  assert.equal(plan.orders.length, 426);
  assert.equal(plan.expected.running, 36);
  assert.deepEqual(plan.expected.orders_by_status, { done: 368, cancelled: 22, fulfilling: 36 });
  assert.equal(v.payroll.diffs.length, 0, JSON.stringify(v.payroll.diffs.slice(0, 3)));
  assert.equal(v.slots.mismatch.length, 0);
  assert.equal(plan.flags.unmatched_items.length, 0);
  // tidak ada kredensial di rencana
  const blob = JSON.stringify(M.stagePayload(plan));
  assert.ok(!/(Google|Steam|Nintendo|Twitch|Facebook|Huawei|Via Gandeng)\|\|/.test(blob));
});

test("snapshot asli: PGlite commit + sinkron inkremental, cek dari DB", { skip: (!haveSnap || !PGlite || !fs.existsSync(path.join(DIR, "migrations/2026121503_jsky_sync_incremental.sql"))) && "snapshot/PGlite/migrasi tidak ada", timeout: 120000 }, async () => {
  const S = await import("../scripts/joki-migrate.mjs");
  const Sh = await import("../src/joki/shadow.js");
  const snap = S.loadSnapshotDir(SNAP);
  const plan = Sh.planFromSnapshot(snap, { decisions: JOKI_DECISIONS });
  const db = await S.pgliteDb(DIR);
  const c = await S.stageAndCommit(S.pgliteExec(db), plan);
  assert.equal(c.ok, true);
  const post = await S.postChecks(db, snap, plan);
  for (const x of post.checks) assert.ok(x.ok, `${x.name}: ${x.detail}`);
  const db2 = await S.pgliteDb(DIR);
  const s1 = await Sh.incrementalSync(S.pgliteExec(db2), plan);
  assert.deepEqual(s1.actual, c.actual);
  assert.equal((await Sh.incrementalSync(S.pgliteExec(db2), plan)).writes, 0);
});
