// Heart MODE BAYANGAN: aksi tulis ditolak, cron operasional mati, sinkron
// idempoten, tidak ada notif terkirim, gagal = data lama tetap.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";

const { snapshot } = await import("./fixtures/heart-snapshot.js");
const E = await import("../src/heart/enabled.js");
const API = await import("../src/heart/api.js");

function withEnv(kv, fn) {
  const old = {};
  for (const k of Object.keys(kv)) {
    old[k] = process.env[k];
    if (kv[k] == null) delete process.env[k];
    else process.env[k] = kv[k];
  }
  const restore = () => {
    for (const k of Object.keys(kv)) {
      if (old[k] == null) delete process.env[k];
      else process.env[k] = old[k];
    }
  };
  let r;
  try {
    r = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (r && typeof r.then === "function") return r.finally(restore);
  restore();
  return r;
}

test("flag: shadow hanya aktif bila HEART_ENABLED dan HEART_SHADOW true", () => {
  withEnv({ HEART_ENABLED: "true", HEART_SHADOW: "true" }, () => assert.equal(E.heartShadow(), true));
  withEnv({ HEART_ENABLED: "false", HEART_SHADOW: "true" }, () => assert.equal(E.heartShadow(), false));
  withEnv({ HEART_ENABLED: "true", HEART_SHADOW: null }, () => assert.equal(E.heartShadow(), false));
});

test("shadow: SEMUA aksi tulis admin & worker ditolak, baca/sinkron/whitelist boleh", async () => {
  const { HEART_ADMIN_ACTIONS, HEART_WORKER_ACTIONS, HEART_WORKER_READ_ACTIONS } = await import("../src/heart/actions.js");
  for (const a of Object.keys(HEART_ADMIN_ACTIONS)) {
    const allowed = ["heart_payroll", "heart_payroll_detail", "heart_shadow_sync", "heart_shadow_status", "heart_whitelist_set"].includes(a);
    assert.equal(API.shadowRefusesAdmin(a, true), !allowed, `admin ${a}`);
    assert.equal(API.shadowRefusesAdmin(a, false), false, `admin ${a} saat normal`);
  }
  for (const a of ["heart_send_hearts", "heart_split", "heart_reassign", "heart_refund_full", "heart_mark_paid", "heart_resign_start", "heart_worker_update", "heart_setting_set", "heart_price_set", "heart_worker_create", "heart_cancel", "heart_bulk_set_received", "heart_run_router", "heart_release_preorders", "heart_check_consistency"]) {
    assert.equal(API.shadowRefusesAdmin(a, true), true, `${a} harus ditolak`);
  }
  for (const a of Object.keys(HEART_WORKER_ACTIONS)) {
    assert.equal(API.shadowRefusesWorker(a, HEART_WORKER_READ_ACTIONS, true), !HEART_WORKER_READ_ACTIONS.has(a), `worker ${a}`);
  }
  // penjaga dipasang SEBELUM aksi dijalankan di kedua handler
  const src = fs.readFileSync(new URL("../src/heart/api.js", import.meta.url), "utf8");
  assert.match(src, /if \(shadowRefusesAdmin\(action\)\) return respond\(res, 403/);
  assert.match(src, /if \(shadowRefusesWorker\(action, HEART_WORKER_READ_ACTIONS\)\) return respond\(res, 403/);
  assert.ok(src.indexOf("shadowRefusesAdmin(action)") < src.indexOf("await fn(params, actor)"));
  assert.ok(src.indexOf("shadowRefusesWorker(action") < src.indexOf("await fn(worker, params, actor)"));
});

test("shadow: handleHeartAdmin menjawab 403 untuk aksi tulis (tanpa menyentuh DB)", async () => {
  await withEnv({ HEART_ENABLED: "true", HEART_SHADOW: "true" }, async () => {
    let out;
    const respond = (_res, status, body) => (out = { status, body });
    await API.handleHeartAdmin("heart_send_hearts", { params: { order_id: "0f8fad5b-d9cb-469f-a165-70867728950e" } }, { label: "t" }, respond, {});
    assert.equal(out.status, 403);
    assert.equal(out.body.message, E.SHADOW_REFUSE_MSG);
  });
});

test("shadow: notif Heart diam, router tidak jalan, sheet HEART WEB dilewati", async () => {
  await withEnv({ HEART_ENABLED: "true", HEART_SHADOW: "true", HEART_TG_TOKEN: "x" }, async () => {
    const N = await import("../src/heart/notify.js");
    let called = 0;
    const r = await N.call("sendMessage", { chat_id: 1, text: "x" }, { fetchImpl: async () => (called++, { json: async () => ({ ok: true }) }) });
    assert.equal(r.skipped, true);
    assert.equal(called, 0);
    const H = await import("../src/heart/hooks.js");
    assert.equal(await H.kickHeartRouter({ supplier: "heart" }), null);
    const S = await import("../src/heart/sheet.js");
    const res = await S.syncHeartSheet({ env: { APPS_SCRIPT_URL: "u", APPS_SCRIPT_SECRET: "k", HEART_SHADOW: "true" }, supabase: {}, fetchImpl: async () => assert.fail("tidak boleh fetch") });
    assert.equal(res.pushed, 0);
  });
});

test("shadow: cron hanya menjadwalkan sinkron (router/release/expire/payroll/pengingat mati)", () => {
  const src = fs.readFileSync(new URL("../src/heart/cron.js", import.meta.url), "utf8");
  const shadowBlock = src.slice(src.indexOf("if (heartShadow())"), src.indexOf('const A = await import("./actions.js")'));
  assert.match(shadowBlock, /\*\/30 \* \* \* \*/);
  assert.match(shadowBlock, /return true;/);
  for (const banned of ["runRouter", "releasePreOrders", "autoExpire", "monthlyPayroll", "dailyReminder", "syncHeartSheet", "backupHeart"]) assert.equal(shadowBlock.includes(banned), false, banned);
});

// ── Sinkron end-to-end di PGlite (adapter mirip supabase-js) ──
const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(path.join(DIR, "migrations/2026121308_heart_shadow.sql")) ? "PGlite/migrasi 1308 tidak tersedia" : false;

function pgAdapter(db) {
  return {
    async rpc(fn, args = {}) {
      try {
        const keys = Object.keys(args);
        const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`;
        const r = await db.query(sql, keys.map((k) => (args[k] && typeof args[k] === "object" ? JSON.stringify(args[k]) : args[k])));
        return { data: r.rows[0]?.r ?? null, error: null };
      } catch (e) {
        return { data: null, error: { message: e.message } };
      }
    },
    from(table) {
      const filters = [];
      return {
        async insert(row) {
          const rows = Array.isArray(row) ? row : [row];
          try {
            for (const r of rows) {
              const cols = Object.keys(r);
              await db.query(`insert into public.${table} (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})`, cols.map((c) => (r[c] && typeof r[c] === "object" ? JSON.stringify(r[c]) : r[c])));
            }
            return { error: null };
          } catch (e) {
            return { error: { message: e.message } };
          }
        },
        async upsert(rows) {
          for (const r of Array.isArray(rows) ? rows : [rows]) {
            await db.query(`insert into public.${table} (key, value, updated_at) values ($1,$2,$3) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`, [r.key, r.value, r.updated_at]);
          }
          return { error: null };
        },
        select() {
          return this;
        },
        like(col, pat) {
          filters.push([col, pat]);
          return this;
        },
        then(resolve) {
          const [col, pat] = filters[0] || ["key", "%"];
          return db.query(`select key, value from public.${table} where ${col} like $1`, [pat]).then((r) => resolve({ data: r.rows, error: null }));
        },
      };
    },
  };
}

test("sinkron mode bayangan: idempoten 2x, audit hanya bila berubah, gagal = data lama tetap", { skip }, async () => {
  const S = await import("../scripts/heart-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121302_heart_products_seed.sql"), "utf8"));
  await db.exec(`create table if not exists public.admin_alerts (id bigserial primary key, kind text, level text, title text, body text, order_code text)`);
  const Sh = await import("../src/heart/shadow.js");
  const pg = pgAdapter(db);
  const decisions = null;
  const deps = { db: pg, snapshot: snapshot(), decisions, recordAlert: async () => assert.fail("tidak boleh alert saat sukses") };

  const r1 = await Sh.runShadowSync({ label: "cron", deps });
  assert.equal(r1.ok, true, r1.message);
  assert.equal(r1.data.changed, true);
  const audit1 = (await db.query(`select count(*)::int n from public.admin_audit_log`)).rows[0].n;
  assert.equal(audit1, 1, "satu catatan ringkas (bukan dari SQL p_quiet)");
  const snap1 = (await db.query(`select count(*)::int o, (select count(*)::int from public.heart_deliveries) d, (select coalesce(sum(sent),0)::int from public.heart_orders) s from public.orders`)).rows[0];

  const r2 = await Sh.runShadowSync({ label: "cron", deps });
  assert.equal(r2.ok, true);
  assert.equal(r2.data.changed, false);
  assert.deepEqual(r2.data.actual, r1.data.actual);
  assert.equal((await db.query(`select count(*)::int n from public.admin_audit_log`)).rows[0].n, audit1, "tidak ada audit baru bila angka sama");
  const snap2 = (await db.query(`select count(*)::int o, (select count(*)::int from public.heart_deliveries) d, (select coalesce(sum(sent),0)::int from public.heart_orders) s from public.orders`)).rows[0];
  assert.deepEqual(snap2, snap1);
  const st = Object.fromEntries((await db.query(`select key, value from public.heart_settings where key like 'shadow_%'`)).rows.map((r) => [r.key, r.value]));
  assert.ok(st.shadow_last_ok_at && st.shadow_last_error === "");

  // Login panel worker baru tidak ditimpa sinkron; limit ikut sheet.
  await db.exec(`update public.heart_workers set tg_chat_id = '-100', email = 'john@example.com', limit_instant = 99 where name = 'John'`);
  await Sh.runShadowSync({ label: "cron", deps });
  const john = (await db.query(`select tg_chat_id, email, limit_instant from public.heart_workers where name='John'`)).rows[0];
  assert.equal(john.tg_chat_id, "-100");
  assert.equal(john.email, "john@example.com");
  assert.notEqual(john.limit_instant, 99, "limit mengikuti sheet lama");

  // Snapshot rusak (tab wajib hilang) → gagal, alert sekali, data tetap.
  let alerts = 0;
  const bad = { ...deps, snapshot: undefined, fetchImpl: async () => ({ json: async () => ({ ok: true, tabs: { MASTER_ORDERS: [] } }) }), env: { APPS_SCRIPT_URL: "u", APPS_SCRIPT_SECRET: "k" }, recordAlert: async () => alerts++ };
  const r3 = await Sh.runShadowSync({ label: "cron", deps: bad });
  assert.equal(r3.ok, false);
  const r4 = await Sh.runShadowSync({ label: "cron", deps: bad });
  assert.equal(r4.ok, false);
  assert.equal(alerts, 1, "peringatan maks 1x per 6 jam");
  const snap3 = (await db.query(`select count(*)::int o, (select count(*)::int from public.heart_deliveries) d, (select coalesce(sum(sent),0)::int from public.heart_orders) s from public.orders`)).rows[0];
  assert.deepEqual(snap3, snap1, "data sinkron terakhir tetap utuh");

  // Verifikasi SQL gagal di tengah commit → rollback total.
  const plan = Sh.planFromSnapshot(snapshot(), { decisions });
  const realRpc = pg.rpc;
  pg.rpc = async (fn, args) => {
    if (fn === "heart_migrate_commit") {
      await db.query(`update public.heart_migration_stage set payload = jsonb_set(payload, '{0,deliveries_wage}', to_jsonb(((payload->0->>'deliveries_wage')::numeric + 5000))) where kind = 'expected'`);
    }
    return realRpc(fn, args);
  };
  await assert.rejects(Sh.stageAndCommitShadow(pg, plan), /verifikasi GAGAL/);
  pg.rpc = realRpc;
  const snap4 = (await db.query(`select count(*)::int o, (select count(*)::int from public.heart_deliveries) d, (select coalesce(sum(sent),0)::int from public.heart_orders) s from public.orders`)).rows[0];
  assert.deepEqual(snap4, snap1);
});
