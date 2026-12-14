// ═══════════════════════════════════════════════════════════
// Joki (Sky) — PORT PERSIS fungsi sistem lama (Apps Script JokiStore_Automation)
// ke JS murni, bekerja langsung di atas nilai tab sheet (array baris, baris 1 = header).
// Dipakai sebagai PEMBANDING rekonsiliasi migrasi: hasil fungsi lama atas snapshot
// harus sama persis dengan hitungan ulang dari data baru (src/joki/logic.js).
//
// Jangan "memperbaiki" perilaku di sini — tujuan file ini meniru kode lama apa
// adanya (termasuk keanehannya: payroll ikut menghitung order Paid+Cancelled
// non-REFUND, SplitTo tidak mendapat bagian, rush portion hanya informasi).
// ═══════════════════════════════════════════════════════════

// Indeks kolom JOKI_ORDERS / JOKI_PROOF (konstanta JO_* / JP_* lama).
export const JO = { RECORD: 0, TIME: 1, CUSTOMER: 2, CONTACT: 3, PRODUCT: 4, LOGIN_METHOD: 5, LOGIN_PLATFORM: 6, CREDENTIALS: 7, PAYMENT: 8, WORKER: 9, STATUS: 10, COMPLAINT: 11, SOURCE: 12, NOTES: 13, UPDATED: 14, PRICE_IDR: 15, PRICE_USD: 16, RATING: 17, FEEDBACK: 18, WORKER_COST: 19, RATES_VERSION: 20, SPLIT_TO: 21, VOUCHER_CODE: 22, VOUCHER_PCT: 23, VOUCHER_DISC_IDR: 24, PROMO_GIFT: 25, RUSH_DATA: 26, RUSH_OWNER: 27, RUSH_WORKER: 28 };
export const JP = { TIME: 0, RECORD: 1, WORKER: 2, IMAGE: 3, NOTES: 4, TYPE: 5, SERVICE: 6, DAY: 7 };
export const JOKI_INRUSH_CATEGORY = "In Rush Service";
export const JOKI_INRUSH_DEADLINE_HOUR = 11;
export const JOKI_INRUSH_FEE = 5000;
const LEGACY_OTHER = ["Reborn Eden", "WL All Map", "WL Run", "Daily Task", "Shrine All Map", "Claim 100 Heart", "Dye Run", "Shard Run", "Season Quest", "Light Spirit Easy", "Light Spirit Hard", "Add Bot Heart"];

const cell = (row, i) => (row && row[i] != null ? row[i] : "");
/** Nilai sel kosong (sheet getValues: ""). */
const blank = (v) => v === "" || v === null || v === undefined;

/** Waktu sheet "dd/mm/yyyy H:MM[:SS]" (WIB) → Date. Kosong → null; tak dikenal → Invalid Date. */
export function sheetDate(v) {
  if (v instanceof Date) return v;
  const s = String(v ?? "").trim();
  if (!s) return null;
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], +(m[4] || 0) - 7, +(m[5] || 0), +(m[6] || 0)));
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0) - 7, +(m[5] || 0), +(m[6] || 0)));
  return new Date(NaN);
}
/** Angka sheet; desimal koma ("0,75") → 0.75. */
export function sheetNum(v) {
  if (typeof v === "number") return v;
  const s = String(v ?? "").trim();
  if (!s) return 0;
  return Number(s.includes(",") ? s.replace(/\./g, "").replace(",", ".") : s);
}
export function monthKeyOf(d) {
  const w = new Date(d.getTime() + 7 * 36e5);
  return `${w.getUTCFullYear()}-${String(w.getUTCMonth() + 1).padStart(2, "0")}`;
}

// ── splitProduct ──
export function splitProduct(pr) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < pr.length; i++) {
    const ch = pr.charAt(i);
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (depth === 0 && pr.substring(i, i + 3) === " + ") {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      i += 2;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// ── calcProductRate ──
export function calcProductRate(product, rates) {
  if (!product) return 0;
  const p = String(product);
  const r = rates[p] || 0;
  if (r) return r;
  const qm = p.match(/^(.+?)\s+(\d+)x\s*$/i);
  if (qm) {
    const br = rates[qm[1]] || 0;
    if (br) return br * parseInt(qm[2]);
  }
  if (p.indexOf(" + ") >= 0) {
    let sum = 0;
    splitProduct(p).forEach((s) => (sum += calcProductRate(s.trim(), rates)));
    return sum;
  }
  return 0;
}

// ── getOrderCost ──
export function getOrderCost(row, rates) {
  const snap = row[JO.WORKER_COST];
  if (snap !== "" && snap !== null && snap !== undefined) {
    const n = Number(snap);
    if (!isNaN(n) && n >= 0) return n;
  }
  return calcProductRate(row[JO.PRODUCT] || "", rates);
}

// ── getWorkerRates (tab WorkerRates) ──
export function workerRatesFromTab(rows) {
  const out = {};
  for (let i = 1; i < (rows || []).length; i++) {
    if (blank(cell(rows[i], 0))) continue;
    out[String(rows[i][0]).trim()] = Number(cell(rows[i], 1)) || 0;
  }
  return out;
}

// ── getOtherServiceNames (tab PriceList) ──
export function otherServiceNames(priceRows) {
  const names = [];
  for (let i = 1; i < (priceRows || []).length; i++) {
    if (String(cell(priceRows[i], 0) || "").trim() === "Other Service" && !blank(cell(priceRows[i], 1))) {
      const nm = String(priceRows[i][1]).trim();
      if (names.indexOf(nm) < 0) names.push(nm);
    }
  }
  LEGACY_OTHER.forEach((n) => {
    if (names.indexOf(n) < 0) names.push(n);
  });
  names.sort((a, b) => b.length - a.length);
  return names;
}

// ── parseServicesFromProduct ──
export function parseServicesFromProduct(product, others) {
  const p = String(product || "");
  const svcs = {};
  const parts = p.indexOf(" + ") >= 0 ? splitProduct(p) : [p];
  for (let pi = 0; pi < parts.length; pi++) {
    const part = parts[pi].trim();
    const pqM = part.match(/\s+(\d+)x\s*$/i);
    const partQty = pqM ? parseInt(pqM[1]) : 1;
    const extraMatch = part.match(/Extra\s*\(([^)]+)\)/i);
    if (extraMatch) {
      const inner = extraMatch[1].split(/\s*\+\s*/);
      for (let ei = 0; ei < inner.length; ei++) {
        const eItem = inner[ei].trim();
        const edenM = eItem.match(/Eden\s*(\d+)x?/i);
        if (edenM) svcs.Eden = (svcs.Eden || 0) + parseInt(edenM[1]) * partQty;
        const wlrM = eItem.match(/WLR\s*(\d+)x?/i);
        if (wlrM) svcs.WLR = (svcs.WLR || 0) + parseInt(wlrM[1]) * partQty;
      }
    }
    const crD = part.match(/(\d+)\s*Day\s*CR/i);
    const crW = part.match(/(\d+)\s*Week\s*CR/i);
    const crM = part.match(/(\d+)\s*Month\s*CR/i);
    if (crD) svcs.CR = (svcs.CR || 0) + parseInt(crD[1]) * partQty;
    else if (crW) svcs.CR = (svcs.CR || 0) + parseInt(crW[1]) * 7 * partQty;
    else if (crM) svcs.CR = (svcs.CR || 0) + parseInt(crM[1]) * 30 * partQty;
    const ew = part.match(/Eden\s+(\d+)x/i);
    if (ew && !extraMatch) svcs.Eden = (svcs.Eden || 0) + parseInt(ew[1]) * partQty;
    const wlr = part.match(/WLR\s+(\d+)x/i);
    if (wlr && !extraMatch) svcs.WLR = (svcs.WLR || 0) + parseInt(wlr[1]) * partQty;
    for (let oi = 0; oi < others.length; oi++) {
      const o = others[oi];
      if (part.indexOf(o) >= 0) {
        svcs[o] = (svcs[o] || 0) + partQty;
        break;
      }
    }
  }
  return svcs;
}

// ── _parseGiftStringForSlots ──
export function parseGiftStringForSlots(giftStr, others) {
  const s = String(giftStr || "").trim();
  if (!s) return [];
  const parts = s.split(/\s*\+\s*/);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (!p) continue;
    const m = p.match(/^(.*?)\s+x(\d+)\s*$/i);
    const nm = m ? m[1].trim() : p;
    const q = m ? parseInt(m[2]) : 1;
    if (!nm || q <= 0) continue;
    const svcMap = parseServicesFromProduct(nm, others);
    let slotsPerUnit = 0;
    for (const k in svcMap) slotsPerUnit += svcMap[k];
    if (slotsPerUnit <= 0) slotsPerUnit = 1;
    out.push({ name: nm, qty: q, slotsPerUnit, totalSlots: slotsPerUnit * q });
  }
  return out;
}

// ── getSlotsForOrder (tanpa format tampilan; isi slot = {row, day, worker}) ──
export function getSlotsForOrder(record, product, proofRows, promoGift, others) {
  const svcs = parseServicesFromProduct(product, others);
  const slotMap = {};
  for (const s in svcs) slotMap[s] = [];
  const bonus = [];
  const giftItems = parseGiftStringForSlots(String(promoGift || ""), others);
  const bSlotMap = {};
  const bOrder = [];
  for (const g of giftItems) {
    if (!bSlotMap[g.name]) {
      bSlotMap[g.name] = { meta: g, slots: [] };
      bOrder.push(g.name);
    }
  }
  for (let i = 1; i < proofRows.length; i++) {
    const r = proofRows[i];
    if (cell(r, JP.RECORD) !== record) continue;
    if (String(cell(r, JP.TYPE)) !== "photo") continue;
    if (blank(cell(r, JP.IMAGE))) continue;
    const svcName = String(cell(r, JP.SERVICE) || "");
    const dayVal = String(cell(r, JP.DAY) || "");
    const entry = { row: i + 1, day: dayVal, worker: String(cell(r, JP.WORKER) || "") };
    const dayNum = parseInt(dayVal);
    const isValidDay = !isNaN(dayNum) && dayNum >= 1;
    if (svcName.indexOf("BONUS:") === 0) {
      const bonusKey = svcName.substring(6);
      if (!bSlotMap[bonusKey]) {
        bSlotMap[bonusKey] = { meta: { name: bonusKey, qty: 0, slotsPerUnit: 1, totalSlots: 0, _orphan: true }, slots: [] };
        bOrder.push(bonusKey);
      }
      bSlotMap[bonusKey].slots.push(entry);
      continue;
    }
    if (dayVal === "Bonus" || !isValidDay) bonus.push({ service: svcName, _phantomDay: dayVal, ...entry });
    else if (slotMap[svcName]) slotMap[svcName].push(entry);
    else bonus.push({ service: svcName, ...entry });
  }
  const dayKey = (a) => (isNaN(parseInt(a.day)) ? 999 : parseInt(a.day));
  const services = [];
  for (const svc in svcs) {
    const total = svcs[svc];
    const uploaded = slotMap[svc].length;
    slotMap[svc].sort((a, b) => dayKey(a) - dayKey(b));
    services.push({ service: svc, total, uploaded, slots: slotMap[svc] });
  }
  const bonusServices = [];
  for (const bk of bOrder) {
    const e = bSlotMap[bk];
    e.slots.sort((a, b) => dayKey(a) - dayKey(b));
    const bTotal = e.meta.totalSlots || e.slots.length;
    bonusServices.push({ service: e.meta.name, qty: e.meta.qty, total: bTotal, uploaded: e.slots.length, slots: e.slots, _orphan: !!e.meta._orphan });
  }
  return { services, bonusServices, bonus };
}

/** Ringkasan slot yang bisa dibandingkan (tanpa nomor baris sheet). */
export function slotSummary(s) {
  const days = (slots) => slots.map((x) => `${x.day}@${x.worker}`);
  return {
    services: s.services.map((x) => ({ service: x.service, total: x.total, uploaded: x.uploaded, days: days(x.slots) })),
    bonusServices: s.bonusServices.map((x) => ({ service: x.service, qty: x.qty, total: x.total, uploaded: x.uploaded, days: days(x.slots), orphan: x._orphan })),
    bonus: s.bonus.map((x) => `${x.service}:${x.day}@${x.worker}`).sort(),
  };
}

// ── getActivePromoBundleRules + _applyBundlePromos ──
function parseGiftsCell(colD, colE) {
  const raw = String(colD || "").trim();
  if (raw && raw.charAt(0) === "[") {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        const out = [];
        for (const a of arr) {
          const nm = String(a.name || "").trim();
          const q = Number(a.qty) || 0;
          if (nm && q > 0) out.push({ name: nm, qty: q });
        }
        if (out.length) return out;
      }
    } catch {}
  }
  const legacyQty = Number(colE) || 0;
  if (raw && legacyQty > 0) return [{ name: raw, qty: legacyQty }];
  return [];
}
const wibStart = (v) => {
  if (blank(v)) return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00+07:00`);
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};
const wibEnd = (v) => {
  if (blank(v)) return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T23:59:59+07:00`);
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};
export function activePromoRules(promoRows, now = Date.now()) {
  const out = [];
  for (let i = 1; i < (promoRows || []).length; i++) {
    const r = promoRows[i];
    if (blank(cell(r, 0))) continue;
    const active = r[5] === true || String(cell(r, 5)).toLowerCase() === "true";
    if (!active) continue;
    const sd = wibStart(cell(r, 6));
    if (sd && sd.getTime() > now) continue;
    const ed = wibEnd(cell(r, 7));
    if (ed && ed.getTime() < now) continue;
    const trigQ = Number(cell(r, 2)) || 0;
    const gifts = parseGiftsCell(cell(r, 3), cell(r, 4));
    if (blank(cell(r, 1)) || trigQ <= 0 || !gifts.length) continue;
    out.push({ ruleId: String(r[0]), triggerService: String(r[1]).trim(), triggerQty: trigQ, gifts, notes: String(cell(r, 8) || "") });
  }
  return out;
}
export function applyBundlePromos(services, rules) {
  if (!rules.length) return { bonusItems: [] };
  const svcCount = {};
  for (const s of services) {
    const nm = String(s.name || "").trim();
    if (!nm) continue;
    const qm = nm.match(/\s+(\d+)x\s*$/i);
    const qty = qm ? parseInt(qm[1]) : Number(s.qty) || 1;
    const base = qm ? nm.replace(/\s+\d+x\s*$/i, "").trim() : nm;
    svcCount[base] = (svcCount[base] || 0) + qty;
  }
  const bonusItems = [];
  for (const rule of rules) {
    const have = svcCount[rule.triggerService] || 0;
    if (have < rule.triggerQty) continue;
    const multi = Math.floor(have / rule.triggerQty);
    if (multi <= 0) continue;
    for (const g of rule.gifts) {
      const totalQty = multi * g.qty;
      if (totalQty <= 0) continue;
      bonusItems.push({ ruleId: rule.ruleId, name: g.name, qty: totalQty, sourceTrigger: `${rule.triggerService} x${rule.triggerQty}` });
    }
  }
  return { bonusItems };
}

// ── canDeleteByTime (jam reset dari setting; default lama 14) ──
export function canDeleteByTime(uploadTime, now = new Date(), resetHour = 14) {
  if (!uploadTime) return false;
  const wibNow = new Date(now.getTime() + 7 * 3600000);
  const wibHour = wibNow.getUTCHours();
  let lastResetWib = new Date(wibNow);
  lastResetWib.setUTCHours(resetHour, 0, 0, 0);
  if (wibHour < resetHour) lastResetWib = new Date(lastResetWib.getTime() - 86400000);
  const lastResetUTC = new Date(lastResetWib.getTime() - 7 * 3600000);
  return new Date(uploadTime) > lastResetUTC;
}

// ── getPayrollMonthlyJoki (port persis; tanpa field format tampilan) ──
/**
 * @param worker nama worker
 * @param tabs {JOKI_ORDERS, JOKI_PROOF, JokiFinance, WorkerRates} nilai tab mentah
 * @returns [{monthKey, delivery, crCost, otherCost, bonus, deduction, payment, withdraw, total, owed, paid, isPaid, pendingRefunds, rush, delCount, finCount}]
 */
export function getPayrollMonthlyJoki(worker, tabs, others) {
  const data = tabs.JOKI_ORDERS || [];
  const finData = tabs.JokiFinance || [];
  const rates = workerRatesFromTab(tabs.WorkerRates);
  const pyProof = tabs.JOKI_PROOF || [];
  const months = {};
  const T = () => ({ delivery: 0, crCost: 0, otherCost: 0, bonus: 0, deduction: 0, payment: 0, withdraw: 0, pendingRefunds: 0, rush: 0, delCount: 0, finCount: 0 });
  // indeks bukti per record (hasil sama dengan loop penuh lama, hanya lebih cepat)
  const byRec = new Map();
  for (let pi = 1; pi < pyProof.length; pi++) {
    const rec = cell(pyProof[pi], JP.RECORD);
    if (!byRec.has(rec)) byRec.set(rec, []);
    byRec.get(rec).push(pyProof[pi]);
  }
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (blank(cell(row, JO.RECORD))) continue;
    if (cell(row, JO.PAYMENT) !== "Paid") continue;
    const cmpl = String(cell(row, JO.COMPLAINT) || "");
    if (cmpl === "REFUND") continue;
    if (blank(cell(row, JO.TIME))) continue;
    const ot = sheetDate(row[JO.TIME]);
    const mk = monthKeyOf(ot);
    if (!months[mk]) months[mk] = T();
    const product = cell(row, JO.PRODUCT) || "";
    const rate = getOrderCost(row, rates);
    const pSvcs = parseServicesFromProduct(product, others);
    let pTot = 0;
    for (const ps in pSvcs) pTot += pSvcs[ps];
    let myUp = 0;
    let totU = 0;
    for (const pr of byRec.get(row[JO.RECORD]) || []) {
      if (String(cell(pr, JP.TYPE)) !== "photo") continue;
      if (blank(cell(pr, JP.IMAGE))) continue;
      const wn = String(cell(pr, JP.WORKER) || "");
      if (!wn) continue;
      const svcPrf = String(cell(pr, JP.SERVICE) || "");
      if (svcPrf.indexOf("BONUS:") === 0) continue;
      if (wn === worker) myUp++;
      totU++;
    }
    const hasSplit = !blank(cell(row, JO.SPLIT_TO));
    const isCurrent = cell(row, JO.WORKER) === worker;
    let myShare;
    if (hasSplit) {
      if (isCurrent) myShare = rate;
      else continue;
    } else if (pTot > 0) {
      if (isCurrent) {
        const rem = Math.max(0, pTot - totU);
        myShare = Math.min(rate, Math.round((rate * (myUp + rem)) / pTot));
      } else {
        myShare = Math.min(rate, Math.round((rate * myUp) / pTot));
      }
    } else {
      myShare = isCurrent ? rate : 0;
    }
    if (myShare <= 0) continue;
    months[mk].delivery += myShare;
    const isCR = product.indexOf("CR") >= 0 || product.indexOf("Candle") >= 0;
    if (isCR) months[mk].crCost += myShare;
    else months[mk].otherCost += myShare;
    if (isCurrent && cmpl === "REFUND_REQUEST") months[mk].pendingRefunds++;
    const delRushW = Number(cell(row, JO.RUSH_WORKER)) || 0;
    const delIsSplit = !blank(cell(row, JO.SPLIT_TO));
    let rushPortion = 0;
    if (delRushW > 0 && !delIsSplit) {
      if (pTot > 0 && !hasSplit) {
        const wholeRate = Number(cell(row, JO.WORKER_COST)) || rate;
        if (wholeRate > 0) rushPortion = Math.round((delRushW * myShare) / wholeRate);
      } else {
        rushPortion = delRushW;
      }
    }
    months[mk].rush += rushPortion;
    months[mk].delCount++;
  }
  for (let fi = 1; fi < finData.length; fi++) {
    const f = finData[fi];
    if (String(cell(f, 1)) !== worker || blank(cell(f, 0))) continue;
    const fmk = monthKeyOf(sheetDate(f[0]));
    if (!months[fmk]) months[fmk] = T();
    const amt = Number(cell(f, 3)) || 0;
    const fType = String(cell(f, 2));
    months[fmk].finCount++;
    if (fType === "Payment") months[fmk].payment += Math.abs(amt);
    else if (fType === "Withdraw") months[fmk].withdraw += Math.abs(amt);
    else if (fType === "Bonus") months[fmk].bonus += Math.abs(amt);
    else if (fType === "Deduction") months[fmk].deduction += Math.abs(amt);
    else if (amt > 0) months[fmk].bonus += amt;
    else months[fmk].deduction += Math.abs(amt);
  }
  const result = [];
  for (const k in months) {
    const m = months[k];
    if (m.delivery === 0 && m.bonus === 0 && m.deduction === 0 && m.payment === 0 && !m.delCount && !m.finCount) continue;
    const total = m.delivery + m.bonus - m.deduction;
    const owed = Math.max(0, total);
    const paid = (m.payment || 0) + (m.withdraw || 0);
    result.push({ monthKey: k, delivery: m.delivery, crCost: m.crCost, otherCost: m.otherCost, bonus: m.bonus, deduction: m.deduction, payment: m.payment, withdraw: m.withdraw, total, owed, paid, isPaid: paid >= owed && owed > 0, pendingRefunds: m.pendingRefunds || 0, rush: m.rush, delCount: m.delCount, finCount: m.finCount });
  }
  result.sort((a, b) => b.monthKey.localeCompare(a.monthKey));
  return result;
}
