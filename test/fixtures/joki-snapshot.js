// Snapshot SINTETIS sheet Joki lama (tanpa data pembeli asli) — dipakai tes migrasi & sinkron.
// PriceList / WorkerRates / PromoRules = konfigurasi toko 14/12 (bukan data pribadi).
export const H_ORDERS = ["Record", "Time", "Customer", "Contact", "Product", "LoginMethod", "LoginPlatform", "Credentials", "Payment", "Worker", "Status", "Complaint", "Source", "Notes", "Updated", "PriceIDR", "PriceUSD", "Rating", "Feedback", "WorkerCost", "RatesVersion", "SplitTo", "VoucherCode", "VoucherPct", "VoucherDiscIDR", "PromoGift", "RushData", "RushOwner", "RushWorker"];
export const H_PROOF = ["Time", "Record", "Worker", "Image", "Notes", "Type", "Service", "Day"];

const PRICE = [
  ["Category", "Name", "IDR", "USD", "Days", "Notes", "UpdatedAt", "UpdatedBy", "Active From", "Active Until", "Status"],
  ["Candle Run", "1 Day CR Grey", "10000", "0,75", "1", "Include: Daily, Lit Friends & Ticket"],
  ["Candle Run", "1 Week CR Grey", "45000", "3,5", "7", "Include: Daily, Lit Friends & Ticket"],
  ["Candle Run", "1 Month CR Grey", "160000", "12,5", "30", "Include: Daily, Lit Friends & Ticket"],
  ["Candle Run", "1 Week CR Extra (Eden 1x + WLR 1x)", "55000", "4,5", "7", "Include: Daily, Lit Friends & Ticket"],
  ["Candle Run", "1 Month CR Extra (Eden 4x + WLR 4x)", "200000", "15,5", "30", "Include: Daily, Lit Friends & Ticket"],
  ["Other Service", "Eden Run", "5000", "0,4", "", "Reborn at Eye of Eden "],
  ["Other Service", "WL Collection", "10000", "0,75", "", "All Maps"],
  ["Other Service", "Dye Run", "2000", "0,15", "", "1 Map"],
  ["Other Service", "Shard Run", "2000", "0,15", "", "Red / Black Shard"],
  ["Other Service", "Daily Quest", "5000", "0,4", "1", "4 Quests"],
  ["Other Service", "Season Quest", "7000", "0,5", "", "1 Quest"],
  ["Other Service", "Open Shrine", "10000", "0,75", "", "All maps"],
  ["Other Service", "Light Spirit Easy", "2000", "0,15", "", "Relive Memory Only"],
  ["Other Service", "Light Spirit Hard", "3000", "0,25", "", "Guide The Light"],
  ["Other Service", "Add Bot Heart", "10000", "0,75", "", "25 - 50 Bots"],
  ["Other Service", "Claim Heart", "10000", "0,75", "", "100 Hearts In Constellation "],
  ["In Rush Service", "In Rush 1 Day CR Grey", "15000", "1,25", "1", "Priority Rush Request Max Order 11 AM"],
  ["In Rush Service", "In Rush 1 Week CR Grey", "50000", "4", "7", "Priority Rush Request Max Order 11 AM"],
  ["In Rush Service", "In Rush 1 Month CR Grey", "165000", "12,75", "30", "Priority Rush Request Max Order 11 AM"],
  ["In Rush Service", "In Rush 1 Week CR Extra", "60000", "4,75", "7", "Priority Rush Request Max Order 11 AM"],
  ["In Rush Service", "In Rush 1 Month CR Extra", "205000", "15,75", "30", "Priority Rush Request Max Order 11 AM"],
  ["In Rush Service", "In Rush Eden Run", "10000", "0,75", "1", "Priority Rush Request Max Order 11 AM"],
];
const RATES = [
  ["Service", "Rate", "UpdatedAt", "UpdatedBy"],
  ["1 Day CR Grey", "6000"], ["1 Week CR Grey", "35000"], ["1 Month CR Grey", "135000"], ["1 Week CR Extra (Eden 1x + WLR 1x)", "45000"],
  ["1 Month CR Extra (Eden 4x + WLR 4x)", "175000"], ["Eden Run", "3000"], ["WL Collection", "7000"], ["Dye Run", "1000"], ["Shard Run", "1000"],
  ["Daily Quest", "4000"], ["Season Quest", "5000"], ["Open Shrine", "7000"], ["Light Spirit Easy", "1000"], ["Light Spirit Hard", "2000"],
  ["Add Bot Heart", "8000"], ["Claim Heart", "8000"], ["In Rush Eden Run", "8000"], ["In Rush 1 Day CR Grey", "11000"], ["In Rush 1 Week CR Grey", "40000"],
  ["In Rush 1 Month CR Grey", "140000"], ["In Rush 1 Week CR Extra", "50000"], ["In Rush 1 Month CR Extra", "180000"],
];
const PROMO = [
  ["RuleID", "TriggerService", "TriggerQty", "GiftService", "GiftQty", "Active", "StartDate", "EndDate", "Notes", "CreatedAt"],
  ["GIFTBONUS_WEEKLYGREY", "1 Week CR Grey", "2", '[{"name":"1 Day CR Grey","qty":1}]', "", "TRUE", "2026-10-12", "2027-12-31", "", ""],
  ["GIFTBONUS_WEEKLYEXTRA", "1 Week CR Extra (Eden 1x + WLR 1x)", "2", '[{"name":"1 Day CR Grey","qty":1},{"name":"Shard Run","qty":1}]', "", "TRUE", "2026-10-12", "2027-12-31", "", ""],
  ["GIFTBONUS_MONTHLYGREY", "1 Month CR Grey", "1", '[{"name":"1 Day CR Grey","qty":3}]', "", "TRUE", "2026-10-12", "2027-12-31", "", ""],
  ["GIFTBONUS_MONTHLYEXTRA", "1 Month CR Extra (Eden 4x + WLR 4x)", "1", '[{"name":"1 Day CR Grey","qty":3},{"name":"Shard Run","qty":3}]', "", "TRUE", "2026-10-12", "2027-12-31", "", ""],
];

/** Baris JOKI_ORDERS dari objek {Kolom: nilai}; kolom kosong di ujung dipotong (seperti getValues ekspor). */
export function orderRow(o) {
  const r = H_ORDERS.map((h) => (o[h] == null ? "" : String(o[h])));
  while (r.length > 21 && r[r.length - 1] === "") r.pop();
  return r;
}
const photo = (time, rec, worker, service, day) => [time, rec, worker, `https://lh3.googleusercontent.com/d/FAKE${rec.slice(3, 6)}${service.replace(/\W/g, "")}${day}${worker}`, "", "photo", service, String(day)];

export function snapshot() {
  const base = { LoginMethod: "Via Login", LoginPlatform: "Google", Credentials: "Google||***", Source: "Web Form" };
  const orders = [
    // A: selesai; dioper Elia (2 hari) → Bayu (5 hari) → upah proporsional slot
    { ...base, Record: "JK-AAA-011026-0001", Time: "01/10/2026 10:00:00", Customer: "Ana", Contact: "6281111", Product: "1 Week CR Grey", Payment: "Paid", Worker: "Bayu", Status: "Completed", Notes: "[Sched:before] Pay:QRIS tolong ya [EX:Elia]", Updated: "08/10/2026 12:00:00", PriceIDR: 45000, PriceUSD: "3,5", Rating: 5, Feedback: "mantap", WorkerCost: 35000, RatesVersion: "2026-10-01 10:00:00" },
    // B: berjalan, reorder dari A, promo bonus (slot BONUS), kontak Instagram, PayPal
    { ...base, Record: "JK-BBB-021026-0002", Time: "02/10/2026 09:00:00", Customer: "Budi", Contact: "@budi_ig", Product: "1 Month CR Extra (Eden 4x + WLR 4x)", LoginPlatform: "Steam", Credentials: "Steam||***", Payment: "Paid", Worker: "Elia", Status: "Running", Notes: "[REORDER:JK-AAA-011026-0001] [Sched:after] [GIFT:1 Day CR Grey x3 + Shard Run x3] [Instagram] Pay:PayPal", Updated: "02/10/2026 09:05:00", PriceIDR: 200000, PriceUSD: "15,5", WorkerCost: 175000, RatesVersion: "2026-10-02 09:00:00", PromoGift: "1 Day CR Grey x3 + Shard Run x3" },
    // C: dibayar lalu dibatalkan + REFUND (tidak masuk payroll)
    { ...base, Record: "JK-CCC-031026-0003", Time: "03/10/2026 09:00:00", Customer: "Cici", Contact: "cici@example.com", Product: "Eden Run + WL Collection", Payment: "Paid", Worker: "Bayu", Status: "Cancelled", Complaint: "REFUND", Notes: "Pay:Wise", Updated: "04/10/2026 09:00:00", PriceIDR: 15000, PriceUSD: "1,15", WorkerCost: 10000, RatesVersion: "2026-10-03 09:00:00" },
    // D: belum bayar, dibatalkan; Via Gandeng (friend code disimpan)
    { Record: "JK-DDD-041026-0004", Time: "04/10/2026 09:00:00", Customer: "Dodi", Contact: "6281444", Product: "Eden Run", LoginMethod: "Via Gandeng", LoginPlatform: "", Credentials: "Via Gandeng||ABCD-EFGH-IJKL", Payment: "Unpaid", Worker: "Arta", Status: "Cancelled", Source: "Web Form", Notes: "[Sched:after] Pay:QRIS", Updated: "05/10/2026 09:00:00", PriceIDR: 5000, PriceUSD: "0,4", WorkerCost: 3000, RatesVersion: "2026-10-04 09:00:00" },
    // E: menunggu bayar → expired (tidak membuat order pending baru)
    { ...base, Record: "JK-EEE-051026-0005", Time: "05/10/2026 09:00:00", Customer: "Eka", Contact: "6281555", Product: "Shard Run 3x", Payment: "Unpaid", Worker: "Bayu", Status: "Waiting Payment", Notes: "[Sched:after] Pay:QRIS", Updated: "05/10/2026 09:00:00", PriceIDR: 6000, PriceUSD: "0,45", WorkerCost: 3000, RatesVersion: "2026-10-05 09:00:00" },
    // F: In Rush (bonus rush 100% worker)
    { ...base, Record: "JK-FFF-061026-0006", Time: "06/10/2026 09:00:00", Customer: "Fani", Contact: "6281666", Product: "In Rush 1 Day CR Grey 2x", Payment: "Paid", Worker: "Elia", Status: "Running", Notes: "[Sched:after] [INRUSH] Pay:QRIS", Updated: "06/10/2026 09:10:00", PriceIDR: 30000, PriceUSD: "2,5", WorkerCost: 22000, RatesVersion: "2026-10-06 09:00:00", RushData: '{"inRush":true,"bonus":10000,"count":2}', RushWorker: 10000 },
    // G: voucher + slot dengan nama layanan lama ("Reborn Eden")
    { ...base, Record: "JK-GGG-071026-0007", Time: "07/10/2026 09:00:00", Customer: "Gita", Contact: "6281777", Product: "Eden Run + WL Collection", Payment: "Paid", Worker: "Bayu", Status: "Completed", Notes: "[VC:HEMAT-10%] [Sched:before] Pay:QRIS", Updated: "07/10/2026 20:00:00", PriceIDR: 13500, PriceUSD: "1,04", WorkerCost: 10000, RatesVersion: "2026-10-07 09:00:00", VoucherCode: "HEMAT", VoucherPct: 10, VoucherDiscIDR: 1500 },
    // H: dibayar tanpa worker (Pending lama) → fulfilling / antrean waiting
    { ...base, Record: "JK-HHH-081026-0008", Time: "08/10/2026 09:00:00", Customer: "Hana", Contact: "6281888", Product: "Daily Quest", Payment: "Paid", Worker: "", Status: "Pending", Notes: "[Sched:after] Pay:QRIS", Updated: "08/10/2026 09:30:00", PriceIDR: 5000, PriceUSD: "0,4", WorkerCost: 4000, RatesVersion: "2026-10-08 09:00:00" },
    // I: split (SplitTo Elia) → worker utama dapat penuh, SplitTo tidak dapat (perilaku lama)
    { ...base, Record: "JK-III-091026-0009", Time: "09/10/2026 09:00:00", Customer: "Ika", Contact: "6281999", Product: "1 Day CR Grey 2x", Payment: "Paid", Worker: "Bayu", Status: "Completed", Notes: "[Sched:after] Pay:QRIS [SPLIT:Bayu:1/2]", Updated: "11/10/2026 09:00:00", PriceIDR: 20000, PriceUSD: "1,5", WorkerCost: 12000, RatesVersion: "2026-10-09 09:00:00", SplitTo: "Elia" },
    // J: worker sudah resign (Ciel), ajukan refund (REFUND_REQUEST:{json})
    { ...base, Record: "JK-JJJ-100926-0010", Time: "10/09/2026 09:00:00", Customer: "Joni", Contact: "6281000", Product: "Light Spirit Easy", Payment: "Paid", Worker: "Ciel", Status: "Completed", Complaint: 'REFUND_REQUEST:{"reason":"lama","bank":"BCA","account":"123"}', Notes: "Pay:QRIS", Updated: "12/09/2026 09:00:00", PriceIDR: 2000, PriceUSD: "0,15", WorkerCost: 1000, RatesVersion: "2026-09-10 09:00:00" },
  ];
  const proofs = [[...H_PROOF]];
  for (let d = 1; d <= 2; d++) proofs.push(photo(`0${d + 1}/10/2026 11:00:00`, "JK-AAA-011026-0001", "Elia", "CR", d));
  for (let d = 3; d <= 7; d++) proofs.push(photo(`0${d + 1}/10/2026 11:00:00`, "JK-AAA-011026-0001", "Bayu", "CR", d));
  proofs.push(["08/10/2026 12:00:00", "JK-AAA-011026-0001", "Bayu", "", "Terima kasih sudah order!", "note"]);
  for (let d = 1; d <= 10; d++) proofs.push(photo(`${String(d + 2).padStart(2, "0")}/10/2026 15:00:00`, "JK-BBB-021026-0002", "Elia", "CR", d));
  proofs.push(photo("03/10/2026 16:00:00", "JK-BBB-021026-0002", "Elia", "Eden", 1));
  proofs.push(photo("03/10/2026 16:05:00", "JK-BBB-021026-0002", "Elia", "BONUS:1 Day CR Grey", 1));
  proofs.push(photo("03/10/2026 16:06:00", "JK-BBB-021026-0002", "Elia", "BONUS:Shard Run", 1));
  proofs.push(photo("13/10/2026 15:00:00", "JK-BBB-021026-0002", "Bayu", "CR", 11));
  proofs.push(photo("06/10/2026 15:00:00", "JK-FFF-061026-0006", "Elia", "CR", 1));
  proofs.push(photo("07/10/2026 15:00:00", "JK-GGG-071026-0007", "Bayu", "Reborn Eden", 1));
  proofs.push(photo("07/10/2026 15:01:00", "JK-GGG-071026-0007", "Bayu", "WL Collection", 1));
  proofs.push(photo("09/10/2026 15:00:00", "JK-III-091026-0009", "Bayu", "CR", 1));
  proofs.push(photo("10/10/2026 15:00:00", "JK-III-091026-0009", "Elia", "CR", 2));
  proofs.push(photo("10/09/2026 15:00:00", "JK-JJJ-100926-0010", "Ciel", "Light Spirit Easy", 1));
  // bukti untuk order yang sudah tidak ada (butuh keputusan owner)
  proofs.push(photo("01/09/2026 15:00:00", "JK-ZZZ-010926-9999", "Bayu", "CR", 1));
  return {
    JOKI_ORDERS: [[...H_ORDERS], ...orders.map(orderRow)],
    Archive_JokiOrders: [[...H_ORDERS]],
    JOKI_PROOF: proofs,
    JokiFinance: [
      ["Date", "Worker", "Type", "Amount", "Notes"],
      ["22/10/2026 12:00:00", "Bayu", "Bonus", "17000", "bonus"],
      ["23/10/2026 12:00:00", "Bayu", "Deduction", "-5000", "potong"],
      ["31/10/2026 18:00:00", "Bayu", "Payment", "-25000", "Payment for October 2026"],
      ["31/10/2026 18:00:00", "Elia", "Payment", "10000", "Payment for October 2026"],
      ["16/10/2026 12:00:00", "Arta", "Withdraw", "-2000", "By Req"],
      ["30/09/2026 18:00:00", "Ciel", "Payment", "-1000", "Payment for September 2026"],
      ["", "Bayu", "Bonus", "999", "tanpa tanggal (payroll lama melewatinya)"],
    ],
    JokiWorkers: [
      ["Worker", "Status", "Candle Run", "Other Service", "Telegram Chat ID", "In Rush Status"],
      ["Bayu", "Running", "Open", "Open", "-1001", "Close"],
      ["Elia", "Running", "Open", "Open", "-1002", "Open"],
      ["Arta", "Holiday", "Open", "Close", "-1003", "Close"],
    ],
    WorkerRates: RATES.map((r) => [...r]),
    PriceList: PRICE.map((r) => [...r]),
    PromoRules: PROMO.map((r) => [...r]),
    ResignAudit: [["Time", "Action", "Worker", "Info", "By"], ["24/09/2026 10:45:43", "START", "Ciel", "{}", "owner"], ["24/09/2026 10:46:18", "DELETE", "Ciel", "{}", "owner"]],
  };
}

/** Keputusan owner untuk fixture (bukti yatim JK-ZZZ). */
export const FIXTURE_DECISIONS = { confirmedAt: "2026-12-14", skipOrphanProofs: [{ record: "JK-ZZZ-010926-9999", rows: 1 }] };
