// Tiny in-memory stand-in for the supabase-js query builder (only what
// order-actions.js / admin-push.js use).
// Kolom biasa atau path JSON "kolom->>kunci" (PostgREST: hasil teks, null bila tidak ada).
function colVal(r, c) {
  const m = /^([a-z_0-9]+)->>([a-z_0-9]+)$/i.exec(c);
  if (!m) return r[c];
  const v = r[m[1]]?.[m[2]];
  return v == null ? null : typeof v === "string" ? v : JSON.stringify(v);
}

export function makeDb(tables) {
  const calls = [];
  function from(name) {
    const rows = (tables[name] ||= []);
    let op = "select";
    let patch = null;
    let insertRows = null;
    const filters = [];
    const q = {
      select() { return q; },
      update(p) { op = "update"; patch = p; return q; },
      delete() { op = "delete"; return q; },
      insert(r) { op = "insert"; insertRows = Array.isArray(r) ? r : [r]; return q; },
      upsert(r, opts = {}) {
        const key = opts.onConflict || "id";
        for (const row of Array.isArray(r) ? r : [r]) {
          const hit = rows.find((x) => x[key] === row[key]);
          if (hit) Object.assign(hit, structuredClone(row));
          else rows.push(structuredClone(row));
        }
        op = "noop";
        return q;
      },
      eq(c, v) { filters.push((r) => colVal(r, c) === v); return q; },
      neq(c, v) { filters.push((r) => colVal(r, c) !== v); return q; },
      lt(c, v) { filters.push((r) => colVal(r, c) != null && colVal(r, c) < v); return q; },
      gte(c, v) { filters.push((r) => colVal(r, c) != null && colVal(r, c) >= v); return q; },
      // Hanya bentuk "kolom.is.null" dan "kolom.eq.nilai" (dipisah koma = ATAU).
      or(expr) {
        const conds = String(expr).split(",").map((part) => {
          const [c, op, v] = part.split(".");
          if (op === "is" && v === "null") return (r) => colVal(r, c) == null;
          if (op === "eq") return (r) => colVal(r, c) != null && String(colVal(r, c)) === v;
          throw new Error(`fake-db.or: bentuk tidak didukung (${part})`);
        });
        filters.push((r) => conds.some((f) => f(r)));
        return q;
      },
      in(c, vs) { filters.push((r) => vs.includes(colVal(r, c))); return q; },
      is(c, v) { filters.push((r) => (v === null ? colVal(r, c) == null : colVal(r, c) === v)); return q; },
      order() { return q; },
      limit() { return q; },
      run() {
        calls.push({ table: name, op });
        if (op === "noop") return { data: [], error: null };
        if (op === "insert") { const added = insertRows.map((r) => ({ id: crypto.randomUUID(), ...structuredClone(r) })); rows.push(...added); return { data: added.map((r) => structuredClone(r)), error: null }; }
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        if (op === "update") hit.forEach((r) => Object.assign(r, structuredClone(patch)));
        if (op === "delete") hit.forEach((r) => rows.splice(rows.indexOf(r), 1));
        return { data: hit.map((r) => structuredClone(r)), error: null };
      },
      maybeSingle() { const r = q.run(); return Promise.resolve({ data: r.data[0] || null, error: null }); },
      single() { const r = q.run(); return Promise.resolve({ data: r.data[0] || null, error: r.data[0] ? null : { message: "no rows" } }); },
      then(res, rej) { return Promise.resolve(q.run()).then(res, rej); },
    };
    return q;
  }
  return { from, rpc: async () => ({ data: null, error: null }), calls, tables };
}
