// Peringatan kalau item yang dulu ada di adstore sudah tidak terbaca 3× cek berturut-turut.
// Hanya memberi tahu, tidak mengubah sheet.
import { readFile, writeFile } from "node:fs/promises";
import { recordAlert } from "./admin-alerts.js";

const FILE = new URL("../adstore-snapshot.json", import.meta.url);

export async function checkMissing(src, names, { file = FILE, record = recordAlert } = {}) {
  let all = {};
  try {
    all = JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }

  const seen = all[src.slug] || {};
  const current = new Set(names);
  const gone = [];
  for (const name of Object.keys(seen)) {
    seen[name] = current.has(name) ? 0 : seen[name] + 1;
    if (seen[name] === 3) gone.push(name);
  }
  for (const name of current) seen[name] ??= 0;
  all[src.slug] = seen;

  if (gone.length) {
    await record(
      `Item hilang di adstore: ${src.label}\n${gone.join(", ")}.\nCek https://adstore.id/games/${src.slug}, lalu kosongkan kolom D di tab ${src.sheet}.`,
      { kind: "adstore_price", level: "important", title: `Item hilang di adstore: ${src.label}` },
    );
  }
  await writeFile(file, JSON.stringify(all, null, 2));
  return gone;
}
