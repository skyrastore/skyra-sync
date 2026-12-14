import { test, mock } from "node:test";
import assert from "node:assert/strict";

mock.module("../src/supabase.js", { namedExports: { supabase: {} } });
mock.module("../src/sheet-sync.js", { namedExports: { pullPricelist: async () => ({}), fetchGifters: async () => ({}) } });
mock.module("../src/uniplay.js", { namedExports: { getSaldo: async () => 0 } });
mock.module("../src/nightly-balance.js", { namedExports: { postBalanceUpdate: async () => ({ success: true }) } });

const { handleOps } = await import("../src/admin-ops.js");
const { isOwner, ownerEmails, fetchOwnerReport, _resetOwnerReportCache } = await import("../src/owner-report.js");

const fakeAuthDb = (email) => ({ auth: { admin: { getUserById: async () => ({ data: email ? { user: { email } } : null, error: null }) } } });
const OWNER_ID = "11111111-1111-4111-8111-111111111111";

test("ownerEmails: default seinaaru, bisa diganti env", () => {
  assert.deepEqual(ownerEmails({}), ["seinaaru@gmail.com"]);
  assert.deepEqual(ownerEmails({ OWNER_EMAILS: "A@x.com, b@y.com" }), ["a@x.com", "b@y.com"]);
});

test("isOwner: email diambil dari Auth (bukan label), huruf besar diabaikan", async () => {
  assert.equal(await isOwner({ user_id: OWNER_ID, label: "seinaaru@gmail.com" }, { db: fakeAuthDb("lain@gmail.com"), env: {} }), false);
  assert.equal(await isOwner({ user_id: OWNER_ID }, { db: fakeAuthDb("SeinaAru@gmail.com"), env: {} }), true);
  assert.equal(await isOwner({ user_id: null, label: "seinaaru@gmail.com" }, { db: fakeAuthDb("seinaaru@gmail.com"), env: {} }), false);
});

test("ops_owner_report: bukan owner → 403, Apps Script tidak dipanggil", async () => {
  let called = 0;
  const r = await handleOps("ops_owner_report", {}, { user_id: OWNER_ID }, { supabase: {}, isOwner: async () => false, fetchOwnerReport: async () => { called++; return { ok: true, data: {} }; } });
  assert.equal(r.status, 403);
  assert.equal(called, 0);
});

test("ops_owner_report: owner → data + fresh diteruskan", async () => {
  let fresh = null;
  const r = await handleOps("ops_owner_report", { fresh: true }, { user_id: OWNER_ID }, { supabase: {}, isOwner: async () => true, fetchOwnerReport: async (o) => { fresh = o.fresh; return { ok: true, data: { ringkasan: { total: "Rp1" } }, cached: false }; } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ringkasan.total, "Rp1");
  assert.equal(fresh, true);
});

test("ops_owner_report: LPH gagal → 502", async () => {
  const r = await handleOps("ops_owner_report", {}, { user_id: OWNER_ID }, { supabase: {}, isOwner: async () => true, fetchOwnerReport: async () => ({ ok: false, message: "Gagal baca LPH: x" }) });
  assert.equal(r.status, 502);
});

test("fetchOwnerReport: cache 60 dtk, fresh membaca ulang", async () => {
  _resetOwnerReportCache();
  let n = 0;
  const fetchImpl = async (_u, init) => {
    n++;
    const body = JSON.parse(init.body);
    assert.equal(body.action, "owner_report");
    assert.equal(body.key, "k");
    return { ok: true, json: async () => ({ success: true, data: { n } }) };
  };
  const deps = { fetchImpl, env: { APPS_SCRIPT_URL: "https://x", APPS_SCRIPT_SECRET: "k" } };
  const a = await fetchOwnerReport({ deps });
  const b = await fetchOwnerReport({ deps });
  const c = await fetchOwnerReport({ fresh: true, deps });
  assert.equal(a.data.n, 1);
  assert.equal(b.cached, true);
  assert.equal(c.data.n, 2);
  assert.equal(n, 2);
});
