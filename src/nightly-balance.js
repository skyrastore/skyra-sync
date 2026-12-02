// ═══════════════════════════════════════════════════════════
// Nightly balance check (22:00 WIB).
//
// Bot DMs owner to type current real balances; owner replies in a
// one-line-per-gifter format and the parsed values get POSTed to the
// Apps Script update_real_balance handler, which writes:
//   • internal sheet GIFTER!E{row} — SALDO REAL per gifter (F is selisih formula)
//   • LPH HEARTOPIA LOGIN!M15        — saldo login IDR
//   • LPH ROBLOX LOGIN!K16           — saldo roblox IDR
//
// Owner's selisih column (F) + sheet's HEARTOPIA/ROBLOX selisih cells feed
// the reply bot sends back, so the human can see over/under at a glance.
// ═══════════════════════════════════════════════════════════

import cron from "node-cron";

const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL;
const APPS_SCRIPT_SECRET = process.env.APPS_SCRIPT_SECRET;

// Single-process state is fine: the worker runs 1 node instance per VPS.
// awaiting is set when the 22:00 prompt fires; parser clears it on reply
// (or TTL expires it so stale replies don't get swallowed next day).
const state = {
  awaiting: false,
  expiresAt: 0,
};

const REPLY_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours to reply before stale

export function isAwaitingBalance() {
  if (!state.awaiting) return false;
  if (Date.now() > state.expiresAt) {
    state.awaiting = false;
    return false;
  }
  return true;
}

export function markBalanceSent() {
  state.awaiting = true;
  state.expiresAt = Date.now() + REPLY_WINDOW_MS;
}

export function clearBalanceWait() {
  state.awaiting = false;
}

// Parses a free-text multiline reply. Format per line (pipes or commas ok):
//   <KODE_gifter> | <saldo_usd>
// Plus two special rows for the non-gifter balances:
//   login  | <usd>   → writes to HEARTOPIA LOGIN!M15  (iTunes/Xbox USD)
//   roblox | <usd>   → writes to ROBLOX LOGIN!K16     (iTunes/Xbox USD)
//
// Everything is USD per CCH spec v2 — M15/K16 cells store the iTunes balance
// that pays for login/roblox purchases, not the IDR amount owner paid for it.
// Dashes or empty = skip that cell.
//
// Gifter KODE must match sheet GIFTER col A exactly (NAT, RASKY, SELRA,
// SELRA 1, SELRA 2, VOLTA, VEVE) — case-insensitive upstream; we just ship
// whatever the owner typed and CCH's handler does the match.
export function parseBalanceReply(text) {
  if (!text || typeof text !== "string") return null;
  const gifters = [];
  let loginUsd = null;
  let robloxUsd = null;

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const parts = line.split(/[|,]/).map((p) => p.trim());
    if (parts.length < 2) continue;

    const first = parts[0].toLowerCase();

    if (first === "login" || first === "heartopia" || first === "heartopia login") {
      const v = parseAmount(parts[1]);
      if (v !== null) loginUsd = v;
      continue;
    }
    if (first === "roblox" || first === "roblox login") {
      const v = parseAmount(parts[1]);
      if (v !== null) robloxUsd = v;
      continue;
    }

    // Gifter row: <KODE> | <saldo_usd>. Extra columns silently ignored —
    // CCH's handler only reads gifters[].saldo_usd anyway.
    const usd = parseAmount(parts[1]);
    if (usd === null) continue;
    gifters.push({ name: parts[0], saldo_usd: usd });
  }

  if (!gifters.length && loginUsd === null && robloxUsd === null) return null;
  return { gifters, login_usd: loginUsd, roblox_usd: robloxUsd };
}

function parseAmount(raw) {
  if (!raw) return null;
  // Strip currency symbols (Rp, $), whitespace, and thousands commas.
  // The dot stays — it's the decimal separator in the USD values this parser
  // receives ("150.94", "36.20"). Earlier version stripped dots under the
  // assumption of Indonesian thousands format ("150.000") and multiplied every
  // USD input by 100 before shipping it to the sheet.
  const cleaned = String(raw).replace(/[rRpP$\s,]/g, "");
  if (cleaned === "" || cleaned === "-") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export async function postBalanceUpdate(payload) {
  if (!APPS_SCRIPT_URL || !APPS_SCRIPT_SECRET) {
    return { success: false, error: "APPS_SCRIPT not configured" };
  }
  const body = {
    action: "update_real_balance",
    key: APPS_SCRIPT_SECRET,
    gifters: payload.gifters,
    login_usd: payload.login_usd,
    roblox_usd: payload.roblox_usd,
    checked_at: new Date().toISOString(),
  };
  try {
    const res = await fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "follow",
    });
    const data = await res.json();
    if (data.error) return { success: false, error: data.error };
    return { success: true, data };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// cron 0 22 * * * in Asia/Jakarta = 22:00 WIB every day. node-cron takes
// a timezone option; without it, the worker's local TZ would apply (the
// VPS is set to UTC, which would fire this at 05:00 WIB — wrong).
export function startNightlyBalance(onFire) {
  if (!APPS_SCRIPT_URL || !APPS_SCRIPT_SECRET) {
    console.warn("⚠️  Nightly balance check NOT started — APPS_SCRIPT_URL/SECRET missing");
    return;
  }
  cron.schedule(
    "0 22 * * *",
    async () => {
      try {
        await onFire();
        markBalanceSent();
      } catch (e) {
        console.error("Nightly balance fire error:", e.message);
      }
    },
    { timezone: "Asia/Jakarta" },
  );
  console.log("🌙 Nightly balance check scheduled — 22:00 WIB daily");
}
