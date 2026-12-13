// Snapshot sintetis sheet Heart lama (tanpa data pribadi) — dipakai tes migrasi & mode bayangan.
const H_MASTER = ["Record ID", "Order Time", "Customer Name", "Contact", "Friends Code", "Product", "Order Type", "Qty", "Payment Status", "Worker", "Status", "Complaint Flag", "Source", "Notes", "Last Update", "Price IDR", "Price USD", "Rating", "Feedback", "Voucher Code", "Voucher Pct", "Voucher Disc IDR", "WorkerRateSnap"];
const H_LOG = ["Time", "Record ID", "Product", "Worker", "Bot", "Amount", "Status", "Claimed", "Rate"];
const H_IQ = ["Record ID", "Friends Code", "Qty Order", "Worker", "Status", "Amount Sent", "Start Time", "Completed Time"];
const H_RQ = ["Record ID", "Friends Code", "Qty Total", "Sent", "Daily Limit", "Last Delivery", "Status", "Worker", "Bot Added", "Bot Number", "Paused"];
const H_EQ = [...H_RQ, "Event Days", "Fulfill End"];

export function snapshot() {
  return {
    MASTER_ORDERS: [
      H_MASTER,
      // instant selesai, telat (penalti)
      ["AAA-011026-0001", "01/10/2026 10:00:00", "Ana", "0812-1111-2222", "1111-2222-3333", "Heart Instant", "Web Order", "100", "Paid", "John", "Completed", "", "Web Form", "Pay:QRIS [RETURNING -0%]", "05/10/2026 10:00:00", "20000", "2", "5", "mantap", "", "", "", "14000"],
      // reguler berjalan, di-pause, reorder dari AAA
      ["BBB-021026-0002", "02/10/2026 09:00:00", "Budi", "+62 813 3333 4444", "AAAA-BBBB-CCCC", "Heart Reguler", "Web Order", "150", "Paid", "Sasa", "Running", "", "Web Form", "Pay:PayPal [REORDER:AAA-011026-0001] [RETURNING -1%] tolong cepat", "03/10/2026 16:00:00", "15000", "1", "", "", "", "", "", "7000"],
      // event berjalan
      ["CCC-031026-0003", "03/10/2026 09:00:00", "Cici", "@cici", "DDDD-EEEE-FFFF", "Heart Event", "Web Order", "7", "Paid", "John", "Running", "", "Web Form", "[END:2026-10-20 15:00]", "03/10/2026 16:00:00", "45000", "4", "", "", "", "", "", "4500"],
      // batal belum bayar
      ["DDD-041026-0004", "04/10/2026 09:00:00", "Dodi", "0815", "", "Heart Instant", "Web Order", "200", "Unpaid", "", "Cancelled", "", "Web Form", "Pay:QRIS", "05/10/2026 09:00:00", "38000", "4"],
      // refund penuh (bayar, dibatalkan)
      ["EEE-051026-0005", "05/10/2026 09:00:00", "Eka", "0816 5555 6666", "1234-5678-9ABC", "Heart Special", "Web Order", "400", "Paid", "", "Cancelled", "REFUND", "Web Form", "Pay:Wise", "06/10/2026 09:00:00", "100000", "8"],
      // order tipe Migrated (tidak dibayar ke worker), selesai, kontak kosong
      ["FFF-170326-0006", "17/03/2026 13:17:15", "Fani", "", "", "Heart Reguler", "Migrated", "150", "Paid", "John", "Completed", "PARTIAL_REFUND:25h=Rp2500", "Migrated", "[Migrated]", "17/03/2026 13:17:15", "15000", "1", "", "", "", "", "", ""],
      // menunggu bayar
      ["GGG-061026-0007", "06/10/2026 09:00:00", "Gita", "0817 7777 8888", "2222-3333-4444", "Heart Instant", "Web Order", "100", "Unpaid", "", "Waiting Payment", "", "Web Form", "", "06/10/2026 09:00:00", "20000", "2"],
    ],
    InstantQueue: [H_IQ, ["AAA-011026-0001", "1111-2222-3333", "100", "John", "Completed", "100", "01/10/2026 10:00:00", "05/10/2026 11:00"]],
    SpecialQueue: [H_IQ],
    RegulerQueue: [
      H_RQ,
      ["BBB-021026-0002", "AAAA-BBBB-CCCC", "150", "50", "25", "03/10/2026", "Running", "Sasa", "02/10/2026 10:00:00", "1-25", "1"],
      ["FFF-170326-0006", "", "150", "150", "25", "20/03/2026", "Done", "John", "17/03/2026 13:17:15", "1", ""],
    ],
    EventQueue: [H_EQ, ["CCC-031026-0003", "DDDD-EEEE-FFFF", "700", "100", "100", "03/10/2026", "Running", "John", "03/10/2026 10:00:00", "1", "", "7", "2026-10-20 15:00"]],
    DeliveryLogs_MASTER: [
      H_LOG,
      ["05/10/2026 11:00:00", "AAA-011026-0001", "Heart Instant", "John", "System", "100", "Delivered", "", "14000"], // telat → 12000
      ["02/10/2026 16:00:00", "BBB-021026-0002", "Heart Reguler", "Sasa", "System", "25", "Delivered", "", "7000"],
      ["03/10/2026 16:00:00", "BBB-021026-0002", "Heart Reguler", "Sasa", "System", "25", "Delivered", "", "7000"],
      ["03/10/2026 16:30:00", "CCC-031026-0003", "Heart Event", "John", "System", "100", "Delivered", "", "4500"],
      ["18/03/2026 16:00:00", "FFF-170326-0006", "Heart Reguler", "John", "System", "150", "Migrated - day 1", "", "0"],
      ["03/10/2026 17:00:00", "BBB-021026-0002", "Heart Reguler", "Sasa", "System", "-5", "Adjustment - Partial Received"],
      ["02/10/2026 12:00:00", "SYSTEM", "Worker Status", "John", "System", "0", "Holiday"],
      ["02/10/2026 12:30:00", "SYSTEM", "Worker Status", "John", "System", "0", "Running"],
      ["03/10/2026 18:00:00", "BBB-021026-0002", "Pause Toggle", "Sasa", "System", "0", "Paused (banwave)"],
      ["01/09/2026 10:00:00", "ZZZ-010926-9999", "Heart Reguler", "Cyha", "System", "25", "Delivered", "", "9000"], // yatim
    ],
    Workers: [["", "Worker Name", "Instant Limit", "Special Limit", "Reguler Limit", "Instant", "Special", "Reguler", "Status", "Telegram Chat ID", "Event Status"], ["", "John", "5", "2", "75", "Open", "Open", "Open", "Active", "", "Open"], ["", "Sasa", "5", "0", "75", "Close", "Close", "Open", "Active", "", "Open"]],
    WorkerRates: [["Worker", "Heart Instant", "Heart Special", "Heart Reguler"], ["John", "20000", "22000", "9200"], ["Sasa", "18000", "0", "9000"]],
    WorkerFinance: [["Date", "Worker", "Type", "Amount", "Notes"], ["10/10/2026 12:00:00", "John", "Bonus", "5000", "bonus"], ["31/10/2026 23:59:59", "John", "Payment", "-21500", "Auto-paid [2026-10] by Owner panel"]],
    Settings_safe: { "Resigned Names": "Cyha", "Worker John Status": "Running", "Heart Group John URL": "https://chat.whatsapp.com/ABC" },
  };
}
