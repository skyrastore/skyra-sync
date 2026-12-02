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
//   <nama_gifter> | <saldo_usd> | <saldo_login_idr_or_dash> | <saldo_roblox_idr_or_dash>
// First column that matches a known special line
//   login | <idr>     → writes to HEARTOPIA LOGIN!M15
//   roblox | <idr>    → writes to ROBLOX LOGIN!K16
// Dashes or empty = skip that cell.
export function parseBalanceReply(text) {
  if (!text || typeof text !== "string") return null;
  const gifters = [];
  let loginIdr = null;
  let robloxIdr = null;

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const parts = line.split(/[|,]/).map((p) => p.trim());
    if (parts.length < 2) continue;

    const first = parts[0].toLowerCase();

    if (first === "login" || first === "heartopia" || first === "heartopia login") {
      const v = parseAmount(parts[1]);
      if (v !== null) loginIdr = v;
      continue;
    }
    if (first === "roblox" || first === "roblox login") {
      const v = parseAmount(parts[1]);
      if (v !== null) robloxIdr = v;
      continue;
    }

    // Gifter row. columns: name | usd | login_idr | roblox_idr
    const usd = parseAmount(parts[1]);
    if (usd === null) continue;
    gifters.push({
      name: parts[0],
      saldo_usd: usd,
      // Optional per-gifter extra balances — ignored by CCH's E-column writer
      // but kept on the wire so a future expansion doesn't need a new format.
      saldo_login_idr: parts[2] ? parseAmount(parts[2]) : null,
      saldo_roblox_idr: parts[3] ? parseAmount(parts[3]) : null,
    });
  }

  if (!gifters.length && loginIdr === null && robloxIdr === null) return null;
  return { gifters, login_idr: loginIdr, roblox_idr: robloxIdr };
}

function parseAmount(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(/[rRpP$\s]/g, "").replace(/\./g, "").replace(",", ".");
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
    login_idr: payload.login_idr,
    roblox_idr: payload.roblox_idr,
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
