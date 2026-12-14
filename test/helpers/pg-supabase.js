// Klien gaya supabase-js ({data, error, count}) di atas PGlite — KHUSUS TES.
// Subset yang dipakai src/joki/*: from().select/insert/update/delete/upsert + eq/neq/in/is/not/
// gt/gte/lt/lte/like + order/limit/range + single/maybeSingle + count/head, rpc(fn, args),
// dan stub storage (createSignedUploadUrl / createSignedUrl / list / remove).
// Tanpa embed relasi / .or() — kode Joki sengaja tidak memakainya.

const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(s)) throw new Error(`identifier tidak valid: ${s}`);
  return `"${s}"`;
};

export function pgSupabase(db, { storage = null } = {}) {
  const colTypes = new Map();
  async function types(table) {
    if (colTypes.has(table)) return colTypes.get(table);
    const r = await db.query(`select column_name, data_type from information_schema.columns where table_schema='public' and table_name=$1`, [table]);
    const m = Object.fromEntries(r.rows.map((x) => [x.column_name, x.data_type]));
    colTypes.set(table, m);
    return m;
  }
  // supabase-js: numeric/bigint → number, timestamptz → string ISO.
  let numCols = new Set();
  const norm = (row) => {
    const o = {};
    for (const [k, v] of Object.entries(row)) o[k] = v instanceof Date ? v.toISOString() : typeof v === "bigint" ? Number(v) : numCols.has(k) && v != null ? Number(v) : v;
    return o;
  };
  const val = (t, c, v) => {
    if (v === undefined) return null;
    if (v !== null && (t[c] === "jsonb" || t[c] === "json")) return JSON.stringify(v);
    if (v !== null && typeof v === "object" && !(v instanceof Date)) return JSON.stringify(v);
    return v;
  };
  const cast = (t, c) => (t[c] === "jsonb" ? "::jsonb" : t[c] === "USER-DEFINED" ? `::text::${c === "status" ? "public.order_status" : "text"}` : "");

  function from(table) {
    ident(table);
    const st = { op: "select", cols: "*", filters: [], orders: [], limit: null, offset: null, count: null, head: false, rows: null, patch: null, onConflict: null, returning: false, single: null };
    const q = {
      select(cols = "*", opts = {}) {
        if (st.op === "select") {
          st.cols = cols;
          st.count = opts.count || null;
          st.head = !!opts.head;
        } else st.returning = cols || "*";
        return q;
      },
      insert(rows) { st.op = "insert"; st.rows = Array.isArray(rows) ? rows : [rows]; return q; },
      upsert(rows, opts = {}) { st.op = "upsert"; st.rows = Array.isArray(rows) ? rows : [rows]; st.onConflict = opts.onConflict || null; return q; },
      update(p) { st.op = "update"; st.patch = p; return q; },
      delete() { st.op = "delete"; return q; },
      eq(c, v) { st.filters.push([c, "=", v]); return q; },
      neq(c, v) { st.filters.push([c, "<>", v]); return q; },
      gt(c, v) { st.filters.push([c, ">", v]); return q; },
      gte(c, v) { st.filters.push([c, ">=", v]); return q; },
      lt(c, v) { st.filters.push([c, "<", v]); return q; },
      lte(c, v) { st.filters.push([c, "<=", v]); return q; },
      like(c, v) { st.filters.push([c, "like", v]); return q; },
      in(c, vs) { st.filters.push([c, "in", vs]); return q; },
      is(c, v) { st.filters.push([c, "is", v]); return q; },
      not(c, op, v) {
        if (op === "is") st.filters.push([c, "isnot", v]);
        else if (op === "in") st.filters.push([c, "notin", String(v).replace(/^\(|\)$/g, "").split(",").map((s) => s.trim())]);
        else throw new Error(`not(${op}) belum didukung`);
        return q;
      },
      order(c, o = {}) { st.orders.push([c, o.ascending === false ? "desc" : "asc", o.nullsFirst]); return q; },
      limit(n) { st.limit = n; return q; },
      range(a, b) { st.offset = a; st.limit = b - a + 1; return q; },
      maybeSingle() { st.single = "maybe"; return run(); },
      single() { st.single = "one"; return run(); },
      then(res, rej) { return run().then(res, rej); },
    };
    async function where(t, params) {
      const parts = [];
      for (const [c, op, v] of st.filters) {
        const col = ident(c);
        if (op === "is" || op === "isnot") parts.push(`${col} ${op === "is" ? "is" : "is not"} ${v === null ? "null" : v ? "true" : "false"}`);
        else if (op === "in" || op === "notin") {
          if (!v.length) { parts.push(op === "in" ? "false" : "true"); continue; }
          const ph = v.map((x) => { params.push(val(t, c, x)); return `$${params.length}${t[c] === "USER-DEFINED" ? "::text" : ""}`; });
          parts.push(`${t[c] === "USER-DEFINED" ? `${col}::text` : col} ${op === "in" ? "in" : "not in"} (${ph.join(",")})`);
        } else {
          params.push(val(t, c, v));
          parts.push(`${t[c] === "USER-DEFINED" ? `${col}::text` : col} ${op} $${params.length}`);
        }
      }
      return parts.length ? ` where ${parts.join(" and ")}` : "";
    }
    const selCols = (s) => (s === "*" || !s ? "*" : s.split(",").map((x) => ident(x.trim())).join(", "));
    async function run() {
      try {
        const t = await types(table);
        const params = [];
        let sql;
        let countSql = null;
        if (st.op === "select") {
          const w = await where(t, params);
          sql = `select ${selCols(st.cols)} from public.${ident(table)}${w}`;
          if (st.count) countSql = `select count(*)::int n from public.${ident(table)}${w}`;
          if (st.orders.length) sql += ` order by ${st.orders.map(([c, d, nf]) => `${ident(c)} ${d}${nf === true ? " nulls first" : nf === false ? " nulls last" : ""}`).join(", ")}`;
          if (st.limit != null) sql += ` limit ${Number(st.limit)}`;
          if (st.offset != null) sql += ` offset ${Number(st.offset)}`;
        } else if (st.op === "insert" || st.op === "upsert") {
          const cols = [...new Set(st.rows.flatMap((r) => Object.keys(r)))];
          const vals = st.rows.map((r) => `(${cols.map((c) => { if (!(c in r)) return "default"; params.push(val(t, c, r[c])); return `$${params.length}${cast(t, c)}`; }).join(",")})`);
          sql = `insert into public.${ident(table)} (${cols.map(ident).join(",")}) values ${vals.join(",")}`;
          if (st.op === "upsert") {
            let keys = st.onConflict ? st.onConflict.split(",").map((s) => s.trim()) : null;
            if (!keys) {
              const pk = await db.query(`select a.attname from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum = any(i.indkey) where i.indrelid = ('public.'||$1)::regclass and i.indisprimary`, [table]);
              keys = pk.rows.map((r) => r.attname);
            }
            const upd = cols.filter((c) => !keys.includes(c));
            sql += ` on conflict (${keys.map(ident).join(",")}) do ${upd.length ? `update set ${upd.map((c) => `${ident(c)} = excluded.${ident(c)}`).join(", ")}` : "nothing"}`;
          }
          sql += ` returning ${st.returning ? selCols(st.returning) : "*"}`;
        } else if (st.op === "update") {
          const sets = Object.entries(st.patch).map(([c, v]) => { params.push(val(t, c, v)); return `${ident(c)} = $${params.length}${cast(t, c)}`; });
          sql = `update public.${ident(table)} set ${sets.join(", ")}${await where(t, params)} returning ${st.returning ? selCols(st.returning) : "*"}`;
        } else {
          sql = `delete from public.${ident(table)}${await where(t, params)} returning ${st.returning ? selCols(st.returning) : "*"}`;
        }
        const r = await db.query(sql, params);
        numCols = new Set((r.fields || []).filter((f) => [1700, 20].includes(f.dataTypeID)).map((f) => f.name));
        let count = null;
        if (countSql) count = (await db.query(countSql, params)).rows[0].n;
        let data = st.head ? null : r.rows.map(norm);
        if (st.op !== "select" && !st.returning) data = null;
        if (st.single) {
          const rows = r.rows.map(norm);
          if (st.single === "one" && rows.length !== 1) return { data: null, error: { message: `expected 1 row, got ${rows.length}`, code: "PGRST116" } };
          if (rows.length > 1) return { data: null, error: { message: "multiple rows", code: "PGRST116" } };
          return { data: rows[0] || null, error: null };
        }
        return { data, error: null, count };
      } catch (e) {
        return { data: null, error: { message: e.message, code: e.code || null }, count: null };
      }
    }
    return q;
  }

  async function rpc(fn, a = {}) {
    try {
      const keys = Object.keys(a);
      const vals = keys.map((k) => (a[k] && typeof a[k] === "object" ? JSON.stringify(a[k]) : a[k]));
      const r = await db.query(`select public.${ident(fn)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(", ")}) as r`, vals);
      return { data: r.rows[0]?.r ?? null, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message, code: e.code || null } };
    }
  }
  return { from, rpc, storage: storage || memStorage() };
}

/** Storage tiruan (bucket → path → bytes). */
export function memStorage() {
  const files = new Map();
  const api = (bucket) => ({
    async createSignedUploadUrl(path) {
      return { data: { signedUrl: `https://storage.test/upload/${bucket}/${path}?token=t`, token: "t", path }, error: null };
    },
    async createSignedUrl(path, ttl) {
      if (!files.has(`${bucket}/${path}`)) return { data: null, error: { message: "Object not found" } };
      return { data: { signedUrl: `https://storage.test/sign/${bucket}/${path}?ttl=${ttl}` }, error: null };
    },
    async createSignedUrls(paths, ttl) {
      return { data: paths.map((p) => ({ path: p, signedUrl: files.has(`${bucket}/${p}`) ? `https://storage.test/sign/${bucket}/${p}?ttl=${ttl}` : null, error: files.has(`${bucket}/${p}`) ? null : "not found" })), error: null };
    },
    async list(dir, opts = {}) {
      const pre = `${bucket}/${dir}/`;
      const out = [...files.keys()].filter((k) => k.startsWith(pre)).map((k) => ({ name: k.slice(pre.length) })).filter((f) => !opts.search || f.name.includes(opts.search));
      return { data: out, error: null };
    },
    async remove(paths) {
      for (const p of paths) files.delete(`${bucket}/${p}`);
      return { data: paths.map((p) => ({ name: p })), error: null };
    },
    // khusus tes: simulasi klien mengunggah lewat signed upload URL
    _put(path) { files.set(`${bucket}/${path}`, true); },
    _has(path) { return files.has(`${bucket}/${path}`); },
  });
  const buckets = {};
  return { from: (b) => (buckets[b] ||= api(b)) };
}
