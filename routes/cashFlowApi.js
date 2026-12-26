/* ══════════════════════════════════════════════════════════════════
   Cash Flow Statement (direct method) — backend
   Register in HayatDb.js:
     app.use("/api", require("./routes/cashFlowApi")(connection));
   Tables: sql/cf_tables.sql (cf_map: report line → cash flow line, cf_map_acc: account override)

   How it works
   - Every account (ac_list: G/L, customers, suppliers) gets a cash flow line from its report line
     (cf_map), or from an account override (cf_map_acc). Line CASH marks the cash & bank accounts.
   - A "cash voucher" is any voucher (TRAN_TYPE + VCHR_NO + DATTE) with a line on a CASH account.
   - For each cash voucher, its NON-cash lines say where the money came from / went to:
     a credit to a customer = cash in from customers, a debit to a supplier = cash out to suppliers.
     Transfers between our own cash/bank accounts have no non-cash line, so they drop out.
   - Opening / closing = balance of the CASH accounts; the check row compares the movement.

   GET  /api/cf/statement?from=YYYY-MM-DD&to=YYYY-MM-DD   lines for the period and year to date
   GET  /api/cf/detail?line=OP_CUST&from&to               accounts behind one line
   GET  /api/cf/map                                       report lines with their mapping (+ suggestion)
   GET  /api/cf/forecast?days=182                         Cash Flow Forecast items (see below); needs sql/cf_forecast_tables.sql
   GET  /api/cf/opening-detail?asOn=YYYY-MM-DD            cash & bank accounts behind the forecast's opening balance
   POST /api/cf/map  { lines:[{REPORT_LN, CF_LINE}], accounts:[{ACC_CODE, CF_LINE|null}] }
══════════════════════════════════════════════════════════════════ */
const express = require("express");
const { interestPlan } = require("./stlApi"); // monthly STL interest instalments

const LINES = {
  CASH: { sec: "-", name: "Cash & bank (the cash itself)" },
  OP_CUST: { sec: "A", name: "Receipts from customers" },
  OP_ORCV: { sec: "A", name: "Other operating receipts" },
  OP_SUP: { sec: "A", name: "Payments to suppliers" },
  OP_SAL: { sec: "A", name: "Salaries and wages" },
  OP_EXP: { sec: "A", name: "Operating expenses paid" },
  OP_VAT: { sec: "A", name: "VAT paid / refunded" },
  OP_BANK: { sec: "A", name: "Bank charges and commission" },
  OP_OTH: { sec: "A", name: "Other operating items" },
  INV_FA: { sec: "B", name: "Fixed assets bought / sold" },
  INV_DEP: { sec: "B", name: "Deposits and margin money" },
  INV_OTH: { sec: "B", name: "Other investing items" },
  FIN_LOAN: { sec: "C", name: "Loans and overdraft received / repaid" },
  FIN_INT: { sec: "C", name: "Interest paid" },
  FIN_CAP: { sec: "C", name: "Capital introduced / drawings" },
  FIN_OTH: { sec: "C", name: "Other financing items" },
  UNMAP: { sec: "A", name: "Not yet mapped (set up)" },
};
const ORDER = Object.keys(LINES);

/* First guess from the report line's name and primary group — the user confirms it in Set up */
function suggest(head, pg) {
  const h = String(head || "").toUpperCase();
  const has = (...w) => w.some((x) => h.includes(x));
  // post-dated cheques: the cash moves when the PDC is realised — book it to whom it was for
  if (has("PDC", "POST DATED", "POST-DATED")) return has("ISSU", "PAYABLE", "GIVEN") ? "OP_SUP" : "OP_CUST";
  if (has("CASH", "BANK") && !has("CHARGE", "COMMISSION", "LOAN", "OVERDRAFT", "GUARANTEE", "MARGIN")) return "CASH";
  if (has("DEBTOR", "CUSTOMER", "RECEIVABLE")) return "OP_CUST";
  if (has("CREDITOR", "SUPPLIER", "PAYABLE")) return "OP_SUP";
  if (has("SALAR", "WAGE", "GRATUITY", "LEAVE", "STAFF", "PAYROLL")) return "OP_SAL";
  if (has("VAT")) return "OP_VAT";
  if (has("BANK CHARGE", "COMMISSION")) return "OP_BANK";
  if (has("INTEREST")) return "FIN_INT";
  if (has("LOAN", "OVERDRAFT", "BORROW")) return "FIN_LOAN";
  if (has("CAPITAL", "DRAWING", "PARTNER", "PROPRIETOR", "CURRENT A/C OF")) return "FIN_CAP";
  if (has("DEPOSIT", "MARGIN", "GUARANTEE")) return "INV_DEP";
  if (has("FIXED", "MACHIN", "VEHICLE", "FURNITURE", "EQUIPMENT", "COMPUTER", "BUILDING", "PLANT")) return "INV_FA";
  if (has("SALES", "INCOME", "REVENUE")) return "OP_ORCV";
  if (String(pg || "") >= "03") return "OP_EXP";
  return "OP_OTH";
}

module.exports = function (connection) {
  const router = express.Router();
  const q = (sql, p = []) => new Promise((ok, ko) => connection.query(sql, p, (e, r) => (e ? ko(e) : ok(r))));
  const fail = (res, where, err) => { console.error(where, err); res.status(500).json({ message: err.sqlMessage || err.message }); };
  const isoOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
  const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

  /* account code → cash flow line */
  async function classifier() {
    const [accs, map, over] = await Promise.all([
      q("SELECT AC_CODE, REPORT_LN FROM ac_list"),
      q("SELECT REPORT_LN, CF_LINE FROM cf_map"),
      q("SELECT ACC_CODE, CF_LINE FROM cf_map_acc"),
    ]);
    const m = new Map(map.map((r) => [String(r.REPORT_LN).trim(), r.CF_LINE]));
    const o = new Map(over.map((r) => [String(r.ACC_CODE).trim(), r.CF_LINE]));
    const cls = new Map();
    for (const a of accs) {
      const code = String(a.AC_CODE).trim();
      cls.set(code, o.get(code) || m.get(String(a.REPORT_LN ?? "").trim()) || "UNMAP");
    }
    const cash = [...cls.entries()].filter(([, l]) => l === "CASH").map(([c]) => c);
    return { lineOf: (code) => cls.get(String(code).trim()) || "UNMAP", cash, mapped: map.length > 0 };
  }

  async function yearStart(to) {
    const y = to.slice(0, 4);
    let ys = `${y}-01-01`;
    try {
      const [p] = await q("SELECT DATE_FORMAT(START_DATE,'%Y-%m-%d') AS S FROM ac_period LIMIT 1");
      if (p?.S && p.S > ys && p.S <= to) ys = p.S;
    } catch { /* no ac_period: 1 January */ }
    return ys;
  }

  /* contribution of non-cash lines of cash vouchers, per account */
  const byAccount = (cash, from, to) => q(
    `SELECT t.ACC_CODE, SUM(IF(t.DB_CR = 'C', t.AMOUNT, -t.AMOUNT)) AS AMT, COUNT(DISTINCT t.TRAN_TYPE, t.VCHR_NO) AS VN
       FROM tran_acc t
       JOIN (SELECT DISTINCT TRAN_TYPE, VCHR_NO, DATTE FROM tran_acc
              WHERE ACC_CODE IN (?) AND DATTE BETWEEN ? AND ?) v
         ON v.TRAN_TYPE = t.TRAN_TYPE AND v.VCHR_NO = t.VCHR_NO AND v.DATTE = t.DATTE
      WHERE t.ACC_CODE NOT IN (?)
      GROUP BY t.ACC_CODE`, [cash, from, to, cash]);

  const cashMove = async (cash, from, to) => {
    const [r] = await q(`SELECT COALESCE(SUM(IF(DB_CR = 'D', AMOUNT, -AMOUNT)), 0) AS M FROM tran_acc WHERE ACC_CODE IN (?) AND DATTE BETWEEN ? AND ?`, [cash, from, to]);
    return r2(r.M);
  };
  const cashBal = async (cash, before) => {
    const [r] = await q(`SELECT COALESCE(SUM(IF(DB_CR = 'D', AMOUNT, -AMOUNT)), 0) AS B FROM tran_acc WHERE ACC_CODE IN (?) AND DATTE < ?`, [cash, before]);
    return r2(r.B);
  };

  async function column(cl, from, to) {
    const rows = await byAccount(cl.cash, from, to);
    const lines = {};
    for (const k of ORDER) lines[k] = 0;
    for (const r of rows) { const l = cl.lineOf(r.ACC_CODE); lines[l === "CASH" ? "UNMAP" : l] += Number(r.AMT) || 0; }
    for (const k of ORDER) lines[k] = r2(lines[k]);
    const opening = await cashBal(cl.cash, from);
    const move = await cashMove(cl.cash, from, to);
    const net = r2(ORDER.reduce((s, k) => s + (k === "CASH" ? 0 : lines[k]), 0));
    return { from, to, lines, opening, net, move, closing: r2(opening + move), diff: r2(move - net) };
  }

  router.get("/cf/statement", async (req, res) => {
    try {
      const to = isoOk(req.query.to) ? req.query.to : new Date().toISOString().slice(0, 10);
      const from = isoOk(req.query.from) ? req.query.from : `${to.slice(0, 7)}-01`;
      if (from > to) return res.status(400).json({ message: "From date is after To date." });
      const cl = await classifier();
      if (!cl.cash.length) return res.json({ needSetup: true, message: "No cash or bank accounts are mapped yet — open Set up and mark the cash & bank report lines as CASH." });
      const ys = await yearStart(to);
      const [period, ytd] = await Promise.all([column(cl, from, to), column(cl, ys <= from ? ys : from, to)]);
      res.json({ lines: LINES, order: ORDER, period, ytd, cashAccounts: cl.cash.length, mapped: cl.mapped });
    } catch (e) { fail(res, "cf/statement:", e); }
  });

  router.get("/cf/detail", async (req, res) => {
    try {
      const line = String(req.query.line || "");
      if (!LINES[line]) return res.status(400).json({ message: "Unknown line." });
      if (!isoOk(req.query.from) || !isoOk(req.query.to)) return res.status(400).json({ message: "Dates missing." });
      const cl = await classifier();
      if (!cl.cash.length) return res.json([]);
      const rows = await byAccount(cl.cash, req.query.from, req.query.to);
      const want = rows.filter((r) => { const l = cl.lineOf(r.ACC_CODE); return (l === "CASH" ? "UNMAP" : l) === line; });
      if (!want.length) return res.json([]);
      const heads = await q("SELECT AC_CODE, AC_HEAD, REPORT_LN FROM ac_list WHERE AC_CODE IN (?)", [want.map((r) => r.ACC_CODE)]);
      const h = new Map(heads.map((x) => [String(x.AC_CODE).trim(), x]));
      res.json(want.map((r) => ({ ACC_CODE: r.ACC_CODE, AC_HEAD: h.get(String(r.ACC_CODE).trim())?.AC_HEAD || "",
        REPORT_LN: h.get(String(r.ACC_CODE).trim())?.REPORT_LN || "", AMOUNT: r2(r.AMT), VOUCHERS: Number(r.VN) }))
        .sort((a, b) => Math.abs(b.AMOUNT) - Math.abs(a.AMOUNT)));
    } catch (e) { fail(res, "cf/detail:", e); }
  });

  router.get("/cf/map", async (_req, res) => {
    try {
      const [rl, map, cnt, over] = await Promise.all([
        q("SELECT REPORT_LN, RP_HEAD, PRIMARY_GROUP FROM rpln_mst ORDER BY REPORT_LN"),
        q("SELECT REPORT_LN, CF_LINE FROM cf_map"),
        q("SELECT REPORT_LN, COUNT(*) AS N FROM ac_list GROUP BY REPORT_LN"),
        q(`SELECT o.ACC_CODE, o.CF_LINE, a.AC_HEAD FROM cf_map_acc o LEFT JOIN ac_list a ON a.AC_CODE = o.ACC_CODE ORDER BY o.ACC_CODE`),
      ]);
      const m = new Map(map.map((r) => [String(r.REPORT_LN).trim(), r.CF_LINE]));
      const c = new Map(cnt.map((r) => [String(r.REPORT_LN ?? "").trim(), Number(r.N)]));
      res.json({
        lines: LINES, order: ORDER,
        reportLines: rl.map((r) => {
          const k = String(r.REPORT_LN).trim();
          return { REPORT_LN: k, RP_HEAD: r.RP_HEAD, PRIMARY_GROUP: String(r.PRIMARY_GROUP ?? ""), ACCOUNTS: c.get(k) || 0,
            CF_LINE: m.get(k) || null, SUGGEST: suggest(r.RP_HEAD, r.PRIMARY_GROUP) };
        }),
        overrides: over,
      });
    } catch (e) { fail(res, "cf/map:", e); }
  });

  router.post("/cf/map", (req, res) => {
    const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    const accounts = Array.isArray(req.body?.accounts) ? req.body.accounts : [];
    for (const l of [...lines, ...accounts]) if (l.CF_LINE && !LINES[l.CF_LINE]) return res.status(400).json({ message: `Unknown line ${l.CF_LINE}.` });
    connection.getConnection((err, conn) => {
      if (err) return res.status(500).json({ message: err.message });
      const cq = (sql, p) => new Promise((ok, ko) => conn.query(sql, p, (e, r) => (e ? ko(e) : ok(r))));
      (async () => {
        try {
          await cq("START TRANSACTION");
          for (const l of lines) {
            const k = String(l.REPORT_LN || "").trim();
            if (!k) continue;
            if (!l.CF_LINE || l.CF_LINE === "UNMAP") await cq("DELETE FROM cf_map WHERE REPORT_LN = ?", [k]);
            else await cq("INSERT INTO cf_map (REPORT_LN, CF_LINE) VALUES (?, ?) ON DUPLICATE KEY UPDATE CF_LINE = VALUES(CF_LINE)", [k, l.CF_LINE]);
          }
          for (const a of accounts) {
            const k = String(a.ACC_CODE || "").trim();
            if (!k) continue;
            if (!a.CF_LINE) await cq("DELETE FROM cf_map_acc WHERE ACC_CODE = ?", [k]);
            else await cq("INSERT INTO cf_map_acc (ACC_CODE, CF_LINE) VALUES (?, ?) ON DUPLICATE KEY UPDATE CF_LINE = VALUES(CF_LINE)", [k, a.CF_LINE]);
          }
          await cq("COMMIT");
          res.json({ message: "Cash flow mapping saved." });
        } catch (e) {
          await cq("ROLLBACK").catch(() => {});
          fail(res, "cf/map save:", e);
        } finally { conn.release(); }
      })();
    });
  });

  /* ════════════════════════════════════════════════════════════════
     CASH FLOW FORECAST
     GET  /api/cf/forecast?days=182      expected cash items from today
     GET/POST /api/cf/fc-settings
     Items: { L: line, D: yyyy-mm-dd, C: party code, P: party name, R: ref, A: amount (positive) }
       IN_CUS   open customer invoices, due = invoice date + Cash-Flow Cr. Days (else default)
                overdue within OVERDUE_WINDOW → today; older overdue → IN_DOUBT (not counted by default)
       IN_PROM  open collection promises (replace that customer's invoices up to the amount)
       IN_PDC   PDCs / cheques received, not realised, on cheque date
       OUT_SUP  open supplier invoices, due = invoice date + Cash-Flow Cr. Days / Cr. Period (overdue → today)
       OUT_ADV  approved Payment Advices on their pay-by date (those invoices leave OUT_SUP)
       OUT_PDC  PDCs issued, not realised, on cheque date
       OUT_SAL  salaries: average monthly cash paid (last AVG_MONTHS months) on SAL_DAY
       OUT_EXP  regular expenses: average monthly operating expenses + bank charges paid, spread weekly
       OUT_STL  Short Term Loans (stl_hdr, OPEN): principal on the maturity date (past maturity → today)
       OUT_STLI STL interest, payable every month (instalments before today are taken as already debited)
       IN_STLM  STL margin, held by the bank and released on the maturity date
     ════════════════════════════════════════════════════════════════ */
  const fcSettings = async () => (await q("SELECT * FROM cf_fc_settings WHERE ID = 1"))[0]
    || { MIN_BAL: 0, CUS_DAYS: 60, SUP_DAYS: 60, OVERDUE_WINDOW: 30, SAL_DAY: 5, AVG_MONTHS: 3 };
  const addD = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const pickCol = (row, names) => { for (const n of names) { const k = Object.keys(row).find((x) => x.toUpperCase() === n); if (k) return k; } return null; };
  const ymd = (v) => (v == null ? null : v instanceof Date
    ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}` : String(v).slice(0, 10));

  async function customerOpen(today) {
    const tries = [
      async () => { const r = await q("CALL SP_CUS_AGEING_INV(?, NULL)", [today]); return Array.isArray(r[0]) ? r[0] : r; },
      async () => { const r = await q("CALL SP_CUS_AGEING_INV(?)", [today]); return Array.isArray(r[0]) ? r[0] : r; },
      async () => q(`SELECT Acc_code, Vchr_no, Tran_type, DATE_FORMAT(Datte,'%Y-%m-%d') AS Invoice_Date,
                            SUM(Dr_amt) - SUM(Cr_amt) AS Total_Balance, 'DETAIL' AS Row_Type
                       FROM v_cus_unpaid_inv WHERE Datte <= ? GROUP BY Acc_code, Vchr_no, Tran_type, Datte`, [today]),
    ];
    let lastErr = null;
    for (const t of tries) {
      try {
        const rows = (await t()).filter((r) => !r.Row_Type || r.Row_Type === "DETAIL");
        return rows.map((r) => ({ C: String(r.Acc_code ?? r.ACC_CODE ?? "").trim(), R: String(r.Vchr_no ?? r.VCHR_NO ?? ""),
          D: ymd(r.Invoice_Date ?? r.INVOICE_DATE ?? r.Datte), A: r2(r.Total_Balance ?? r.TOTAL_BALANCE) }))
          .filter((r) => r.C && r.A > 0.005 && r.D);
      } catch (e) { lastErr = e; }
    }
    throw lastErr;
  }

  /* Open invoices can never be more than the party's ledger balance. Payments / advances posted but
     not yet settled against an invoice are taken off the oldest invoices first.
     rows: [{ C, R, D, A }]   side: "C" suppliers, "D" customers   reserve: Map(code → amount already counted elsewhere) */
  async function capToLedger(rows, side, today, reserve = new Map()) {
    const led = await q(`SELECT ACC_CODE, SUM(CASE WHEN DB_CR = ? THEN IFNULL(AMOUNT,0) ELSE -IFNULL(AMOUNT,0) END) AS B
                           FROM tran_acc WHERE DATTE <= ? GROUP BY ACC_CODE`, [side, today]);
    const room = new Map();
    for (const l of led) { const c = String(l.ACC_CODE ?? "").trim(); room.set(c, (room.get(c) || 0) + (Number(l.B) || 0)); }
    for (const [c, a] of reserve) room.set(c, (room.get(c) || 0) - a);
    const kept = [], cut = new Map();
    for (const r of [...rows].sort((a, b) => b.D.localeCompare(a.D))) {      // newest first = oldest are treated as paid
      const left = room.get(r.C) || 0;
      const take = left < 1 ? 0 : Math.min(left, r.A);                       // under 1.00 = rounding difference
      room.set(r.C, left - take);
      if (take > 0.005) kept.push({ ...r, A: r2(take) });
      if (r.A - take > 0.005) cut.set(r.C, (cut.get(r.C) || 0) + r.A - take);
    }
    return { kept, cutParties: cut.size, cutAmt: r2([...cut.values()].reduce((s, v) => s + v, 0)) };
  }

  router.get("/cf/forecast", async (req, res) => {
    const warn = [];
    try {
      const days = Math.min(400, Math.max(28, parseInt(req.query.days, 10) || 182));
      const today = new Date().toISOString().slice(0, 10);
      const end = addD(today, days);
      const st = await fcSettings();
      const cl = await classifier();
      const items = [];
      const push = (L, D, C, P, R, A) => { if (A > 0.005) items.push({ L, D, C, P, R, A: r2(A) }); };

      /* opening cash & bank */
      const opening = cl.cash.length ? await cashBal(cl.cash, addD(today, 1)) : 0;
      if (!cl.cash.length) warn.push("No cash & bank accounts mapped (Cash Flow Statement › Set up) — opening balance is 0.");

      /* names */
      const [cus, sup] = await Promise.all([
        q("SELECT CUST_CODE, CUST_NAME, CASHFLOW_CRDAYS FROM cus_mst").catch(() => q("SELECT CUST_CODE, CUST_NAME, NULL AS CASHFLOW_CRDAYS FROM cus_mst")),
        q("SELECT SUP_CODE, SUP_NAME, CASHFLOW_CRDAYS, CR_PERIOD FROM sup_mst").catch(() => q("SELECT SUP_CODE, SUP_NAME, NULL AS CASHFLOW_CRDAYS, NULL AS CR_PERIOD FROM sup_mst")),
      ]);
      const cMap = new Map(cus.map((c) => [String(c.CUST_CODE).trim(), c]));
      const sMap = new Map(sup.map((s) => [String(s.SUP_CODE).trim(), s]));

      /* customers: open invoices, then promises */
      let cinv = [];
      try { cinv = (await capToLedger(await customerOpen(today), "D", today)).kept; } catch (e) { warn.push(`Customer open invoices not read (${e.sqlMessage || e.message}).`); }
      let proms = [];
      try {
        proms = await q(`SELECT CUST_CODE, DATE_FORMAT(PROMISE_DATE,'%Y-%m-%d') AS D, PROMISE_AMT AS A FROM coll_followup WHERE PROMISE_STATUS = 'O'`);
      } catch { /* collection module not installed */ }
      const promBy = new Map();
      proms.forEach((p) => promBy.set(String(p.CUST_CODE).trim(), (promBy.get(String(p.CUST_CODE).trim()) || 0) + Number(p.A || 0)));
      cinv.sort((a, b) => a.D.localeCompare(b.D));
      for (const iv of cinv) {
        const c = cMap.get(iv.C);
        let amt = iv.A;
        const left = promBy.get(iv.C) || 0;
        if (left > 0) { const take = Math.min(left, amt); amt -= take; promBy.set(iv.C, left - take); }   // covered by a promise
        if (amt <= 0.005) continue;
        const cd = c?.CASHFLOW_CRDAYS != null ? Number(c.CASHFLOW_CRDAYS) : Number(st.CUS_DAYS);
        let due = addD(iv.D, cd);
        let line = "IN_CUS";
        if (due < today) { if (due >= addD(today, -Number(st.OVERDUE_WINDOW))) due = today; else { line = "IN_DOUBT"; due = today; } }
        if (due <= end) push(line, due, iv.C, c?.CUST_NAME || iv.C, `Inv ${iv.R} · ${iv.D}`, amt);
      }
      for (const p of proms) {
        const code = String(p.CUST_CODE).trim();
        const d = p.D && p.D >= today ? p.D : today;
        if (d <= end) push("IN_PROM", d, code, cMap.get(code)?.CUST_NAME || code, `Promise for ${p.D}`, Number(p.A));
      }

      /* PDCs not yet realised — read straight from pdc_rcd / pdc_isu (REALISED = 'Y' once realised) */
      const chqRead = async (tbl, code, line, nameOf) => {
        try {
          const rows = await q(`SELECT CHQ_NO, DATE_FORMAT(CHQ_DATE,'%Y-%m-%d') AS D, ${code} AS CODE, AMOUNT, CHQ_BANK
                                  FROM ${tbl} WHERE COALESCE(REALISED,'N') = 'N' AND CHQ_DATE IS NOT NULL`);
          const oldest = addD(today, -Number(st.OVERDUE_WINDOW || 30));
          let oldN = 0, oldAmt = 0;
          for (const r of rows) {
            let d = r.D; const amt = Math.abs(Number(r.AMOUNT) || 0);
            if (!d || !amt) continue;
            if (d < oldest) { oldN++; oldAmt += amt; continue; }   // long overdue, still not realised
            if (d < today) d = today;
            if (d > end) continue;
            const c = String(r.CODE ?? "").trim();
            push(line, d, c, nameOf(c) || c, `Chq ${r.CHQ_NO}${r.CHQ_BANK ? " · " + r.CHQ_BANK : ""}`, amt);
          }
          if (oldN) warn.push(`${tbl}: ${oldN} unrealised cheques dated before ${oldest} (${oldAmt.toFixed(2)}) left out — realise or reverse them.`);
        } catch (e) { warn.push(`${tbl} not read (${e.sqlMessage || e.message}).`); }
      };
      await chqRead("pdc_rcd", "CUST_CODE", "IN_PDC", (c) => cMap.get(c)?.CUST_NAME);
      await chqRead("pdc_isu", "SUP_CODE", "OUT_PDC", (c) => sMap.get(c)?.SUP_NAME);

      /* suppliers: approved Payment Advices first, then the rest of the open invoices */
      const adviced = new Map();
      try {
        const adv = await q(`SELECT d.SUP_CODE, d.VCHR_NO, d.TRAN_TYPE, d.PAY_AMT, DATE_FORMAT(h.PAY_BY_DATE,'%Y-%m-%d') AS D, h.PROP_NO
                               FROM pay_prop_dtl d JOIN pay_prop_hdr h ON h.PROP_NO = d.PROP_NO WHERE h.STATUS = 'A'`);
        for (const a of adv) {
          const code = String(a.SUP_CODE).trim();
          adviced.set(`${code}|${a.TRAN_TYPE}|${a.VCHR_NO}`, (adviced.get(`${code}|${a.TRAN_TYPE}|${a.VCHR_NO}`) || 0) + Number(a.PAY_AMT));
          const d = a.D >= today ? a.D : today;
          if (d <= end) push("OUT_ADV", d, code, sMap.get(code)?.SUP_NAME || code, `Advice ${a.PROP_NO} · Inv ${a.VCHR_NO}`, Number(a.PAY_AMT));
        }
      } catch { /* Payment Advice not installed */ }
      try {
        const sinv = await q(`SELECT Acc_code, Vchr_no, Tran_type,
                                     DATE_FORMAT(COALESCE(MIN(CASE WHEN Cr_amt > 0 THEN Datte END), MIN(Datte)),'%Y-%m-%d') AS D,
                                     SUM(Cr_amt) - SUM(Dr_amt) AS BAL
                                FROM v_sup_unpaid_inv WHERE Datte <= ?
                               GROUP BY Acc_code, Vchr_no, Tran_type HAVING BAL > 0.005`, [today]);
        const open = [], advBy = new Map();
        for (const [k, a] of adviced) { const c = k.split("|")[0]; advBy.set(c, (advBy.get(c) || 0) + a); }
        for (const iv of sinv) {
          const C = String(iv.Acc_code).trim();
          const A = Number(iv.BAL) - (adviced.get(`${C}|${iv.Tran_type}|${iv.Vchr_no}`) || 0);
          if (A > 0.005 && iv.D) open.push({ C, R: String(iv.Vchr_no), D: iv.D, A });
        }
        const cap = await capToLedger(open, "C", today, advBy);
        if (cap.cutParties) warn.push(`${cap.cutParties} supplier(s): ${cap.cutAmt.toFixed(2)} of open invoices is already paid in the ledger but not settled — left out of the forecast.`);
        for (const iv of cap.kept) {
          const s = sMap.get(iv.C);
          const cd = s?.CASHFLOW_CRDAYS != null ? Number(s.CASHFLOW_CRDAYS) : s?.CR_PERIOD != null ? Number(s.CR_PERIOD) : Number(st.SUP_DAYS);
          let due = addD(iv.D, cd);
          if (due < today) due = today;
          if (due <= end) push("OUT_SUP", due, iv.C, s?.SUP_NAME || iv.C, `Inv ${iv.R} · ${iv.D}`, iv.A);
        }
      } catch (e) { warn.push(`Supplier open invoices not read (${e.sqlMessage || e.message}).`); }

      /* Short Term Loans: principal out, monthly interest out, margin back in at maturity */
      try {
        const loans = await q(`SELECT STL_NO, BANK_NAME, BANK_REF, BENEFICIARY, CURRENCY, PRINCIPAL_AMT, SETTLED_PRIN, MARGIN_AMT, INTEREST_AMT,
                                      BASE_RATE, MARGIN_RATE, TOTAL_RATE, MIN_RATE,
                                      DATE_FORMAT(VALUE_DATE,'%Y-%m-%d') AS V, DATE_FORMAT(MATURITY_DATE,'%Y-%m-%d') AS M
                                 FROM stl_hdr WHERE STATUS = 'OPEN' AND MATURITY_DATE IS NOT NULL`);
        const schedRows = loans.length ? await q(`SELECT STL_NO, DATE_FORMAT(DUE_DATE,'%Y-%m-%d') AS D, COMPONENT, AMOUNT, PAID
                                                    FROM stl_sched WHERE STL_NO IN (?) ORDER BY STL_NO, DUE_DATE, SR_NO`, [loans.map((l) => l.STL_NO)]) : [];
        const FX = { AED: 1, USD: 3.6725 };   // forecast is in AED; USD is pegged
        const sum = (a) => r2(a.reduce((s, x) => s + Number(x.A || 0), 0));
        const noInt = [], late = [], noFx = [];
        for (const l of loans) {
          const fx = FX[String(l.CURRENCY || "AED").toUpperCase()];
          if (!fx) { noFx.push(l.STL_NO); continue; }
          const who = `${l.BANK_NAME || "Bank"} STL ${l.STL_NO}${l.BENEFICIARY ? " · " + l.BENEFICIARY : ""}`;
          const mine = schedRows.filter((s) => s.STL_NO === l.STL_NO).map((s) => ({ D: s.D || l.M, A: Number(s.AMOUNT) || 0, K: s.COMPONENT, PAID: s.PAID === "Y" }));
          const put = (L, d, ref, a) => { const D = d < today ? today : d; if (D <= end) push(L, D, "", who, ref, a * fx); };
          if (l.M < today) late.push(l.STL_NO);

          /* principal: the schedule when it agrees with the loan amount, else the whole loan at maturity */
          const loan = r2(l.PRINCIPAL_AMT), left = r2(loan - Number(l.SETTLED_PRIN || 0));
          const prin = mine.filter((s) => s.K === "PRINCIPAL");
          const open = prin.filter((s) => !s.PAID);
          if (prin.length && Math.abs(sum(prin) - loan) <= 1 && sum(open) <= left + 0.01) open.forEach((s) => put("OUT_STL", s.D, l.BANK_REF || "", s.A));
          else put("OUT_STL", l.M, l.BANK_REF || "", left);

          /* interest: a schedule with several interest lines is used as entered; one line (or none) is split monthly */
          let ints = mine.filter((s) => s.K === "INTEREST");
          if (ints.length <= 1) {
            let total = ints.length ? ints[0].A : Number(l.INTEREST_AMT) || 0;
            if (!total && l.V) {
              const rate = Math.max(Number(l.TOTAL_RATE) || Number(l.BASE_RATE || 0) + Number(l.MARGIN_RATE || 0), Number(l.MIN_RATE || 0));
              total = r2(loan * rate / 100 * Math.max(0, (Date.parse(l.M) - Date.parse(l.V)) / 86400000) / 360);
            }
            if (!total) noInt.push(l.STL_NO);
            const paid = ints.length === 1 && ints[0].PAID;
            ints = paid ? [] : interestPlan(l.V, l.M, total).map((p) => ({ ...p, PAID: false }));
          }
          ints.forEach((s, i) => {
            if (s.PAID || (s.D < today && s.D < l.M)) return;   // earlier months: already debited by the bank
            put("OUT_STLI", s.D, `Interest ${i + 1} of ${ints.length}`, s.A);
          });

          /* margin held by the bank comes back at maturity */
          put("IN_STLM", l.M, `Margin released · ${l.BANK_REF || ""}`, Number(l.MARGIN_AMT) || 0);
        }
        if (late.length) warn.push(`STL ${late.join(", ")}: past maturity but still Open — counted as due today. Mark as Settled if already paid.`);
        if (noInt.length) warn.push(`STL ${noInt.join(", ")}: no interest amount or rate entered — interest is missing from the forecast.`);
        if (noFx.length) warn.push(`STL ${noFx.join(", ")}: currency is not AED or USD — left out.`);
      } catch (e) { if (e.code !== "ER_NO_SUCH_TABLE") warn.push(`Short Term Loans not read (${e.sqlMessage || e.message}).`); }

      /* salaries and regular expenses.
         Accounts ticked Monthly Exp. in Account Master (acc_mst.MONTHLY_EXP = 'Y') are the regular expenses, each at its
         average debit total of the last full months (credits are not deducted). If none is ticked: average cash paid, as before.
         A week with an amount typed on the screen (fc_other_amt) takes that amount instead of the average.   26-Dec-2026
         A ticked salary account goes to the Salaries line; that line is the higher of cash paid and the ticked accounts. */
      let salM = 0, expM = 0;
      const expAcc = [];
      {
        const n = Math.min(12, Math.max(1, Number(st.AVG_MONTHS) || 3));
        const months = `${n} month${n === 1 ? "" : "s"}`;
        const firstThis = `${today.slice(0, 7)}-01`;
        const hFrom = (() => { const d = new Date(firstThis + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); })();
        const hTo = addD(firstThis, -1);
        let cashSal = 0, cashExp = 0;
        if (cl.cash.length) {
          let sal = 0, exp = 0;
          for (const r of await byAccount(cl.cash, hFrom, hTo)) {
            const l = cl.lineOf(r.ACC_CODE);
            if (l === "OP_SAL") sal += Number(r.AMT) || 0;
            if (l === "OP_EXP" || l === "OP_BANK") exp += Number(r.AMT) || 0;
          }
          cashSal = r2(Math.max(0, -sal) / n); cashExp = r2(Math.max(0, -exp) / n);
        }
        try {
          const marked = await q(`SELECT a.ACC_CODE, a.ACC_HEAD, a.SCHEDULE_REQ,
                                         (SELECT SUM(CASE WHEN t.DB_CR = 'D' THEN t.AMOUNT ELSE 0 END) FROM tran_acc t
                                           WHERE t.ACC_CODE = a.ACC_CODE AND t.DATTE >= ? AND t.DATTE < ?) AS CHG
                                    FROM acc_mst a WHERE a.MONTHLY_EXP = 'Y' ORDER BY a.ACC_CODE`, [hFrom, firstThis]);
          for (const a of marked) {
            const head = String(a.ACC_HEAD || a.ACC_CODE).trim();
            const isSal = cl.lineOf(a.ACC_CODE) === "OP_SAL" || /\b(SALARY|SALARIES|WAGES)\b/i.test(head);
            expAcc.push({ C: String(a.ACC_CODE).trim(), P: head, T: r2(Math.max(0, Number(a.CHG) || 0)), M: r2(Math.max(0, Number(a.CHG) || 0) / n), S: a.SCHEDULE_REQ === "Y", L: isSal ? "OUT_SAL" : "OUT_EXP" });
          }
          // amounts typed for the weeks still to come: X = { date: amount }
          const typed = expAcc.length ? await q("SELECT ACC_CODE, DATE_FORMAT(PAY_DATE,'%Y-%m-%d') AS D, AMOUNT FROM fc_other_amt WHERE PAY_DATE >= ? AND ACC_CODE IN (?)", [today, expAcc.map((a) => a.C)])
            .catch((e) => { if (e.code !== "ER_NO_SUCH_TABLE") throw e; warn.push("Typed amounts are not used: run fc_other_amt.sql first."); return []; }) : [];
          for (const a of expAcc) a.X = {};
          for (const t of typed) { const a = expAcc.find((x) => x.C === String(t.ACC_CODE).trim()); if (a) a.X[t.D] = r2(t.AMOUNT); }
          const none = expAcc.filter((a) => a.M < 0.005 && !Object.keys(a.X).length);
          if (none.length) warn.push(`Monthly expenses with no ledger charge in the last ${months}, so shown as 0: ${none.map((a) => a.P).join(", ")}.`);
        } catch (e) {
          warn.push(e.code === "ER_BAD_FIELD_ERROR" ? "Monthly Exp. marks are not used: run acc_schedule_req.sql (and acc_monthly_exp.sql) first." : `Monthly Exp. marks not read (${e.sqlMessage || e.message}).`);
        }
        const mSal = expAcc.filter((a) => a.L === "OUT_SAL" && a.M > 0), mExp = expAcc.filter((a) => a.L === "OUT_EXP" && (a.M > 0 || Object.keys(a.X || {}).length));
        const tSal = r2(mSal.reduce((t, a) => t + a.M, 0));
        salM = Math.max(cashSal, tSal);
        expM = expAcc.some((a) => a.L === "OUT_EXP") ? r2(mExp.reduce((t, a) => t + a.M, 0)) : cashExp;

        const ref = `Average of ${months}`;
        const day = Math.min(28, Math.max(1, Number(st.SAL_DAY) || 5));
        for (let m = 0; m < 14; m++) {
          const d = new Date(firstThis + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + m); d.setUTCDate(day);
          const iso = d.toISOString().slice(0, 10);
          if (iso < today || iso > end) continue;
          for (const a of mSal) push("OUT_SAL", iso, a.C, a.P, ref, a.M);
          if (salM - tSal > 0.005) push("OUT_SAL", iso, "", mSal.length ? "Other salaries paid" : "Salaries", ref, r2(salM - tSal));
        }
        const week = (v) => r2(v * 7 / 30.44);
        const byAcc = expAcc.some((a) => a.L === "OUT_EXP");
        for (let d = today; d <= end; d = addD(d, 7)) {
          if (byAcc) {
            const last = addD(d, 6);
            for (const a of mExp) {
              const own = Object.keys(a.X || {}).filter((x) => x >= d && x <= last);
              if (own.length) own.forEach((x) => push("OUT_EXP", x, a.C, a.P, "Amount typed", a.X[x]));
              else push("OUT_EXP", d, a.C, a.P, `${ref} \u00b7 weekly share`, week(a.M));
            }
          }
          else if (expM > 0) push("OUT_EXP", d, "", "Regular expenses", `${ref} \u00b7 weekly share`, week(expM));
        }
      }

      res.json({ today, end, opening, settings: { ...st, MIN_BAL: Number(st.MIN_BAL) }, salMonthly: salM, expMonthly: expM, expAcc, items, warnings: warn });
    } catch (e) { fail(res, "cf/forecast:", e); }
  });

  /* Accounts behind "Opening cash & bank": same accounts, cut-off and Dr/Cr rule as cashBal(), so the total agrees */
  router.get("/cf/opening-detail", async (req, res) => {
    try {
      const asOn = isoOk(req.query.asOn) ? req.query.asOn : new Date().toISOString().slice(0, 10);
      const cl = await classifier();
      const from = await yearStart(asOn);
      if (!cl.cash.length) return res.json({ asOn, from, rows: [], total: 0 });
      const [bal, heads] = await Promise.all([
        q(`SELECT ACC_CODE, SUM(IF(DB_CR = 'D', AMOUNT, -AMOUNT)) AS BAL, DATE_FORMAT(MAX(DATTE),'%Y-%m-%d') AS LAST_DT
             FROM tran_acc WHERE ACC_CODE IN (?) AND DATTE < ? GROUP BY ACC_CODE`, [cl.cash, addD(asOn, 1)]),
        q("SELECT AC_CODE, AC_HEAD FROM ac_list WHERE AC_CODE IN (?)", [cl.cash]),
      ]);
      const h = new Map(heads.map((x) => [String(x.AC_CODE).trim(), x.AC_HEAD]));
      const rows = bal.map((r) => { const c = String(r.ACC_CODE).trim(); return { ACC_CODE: c, AC_HEAD: h.get(c) || "", BALANCE: r2(r.BAL), LAST_DT: r.LAST_DT }; })
        .sort((a, b) => b.BALANCE - a.BALANCE);
      res.json({ asOn, from, rows, total: r2(bal.reduce((s, r) => s + Number(r.BAL || 0), 0)) });
    } catch (e) { fail(res, "cf/opening-detail:", e); }
  });

  router.get("/cf/fc-settings", async (_req, res) => {
    try { const s = await fcSettings(); res.json({ ...s, MIN_BAL: Number(s.MIN_BAL) }); } catch (e) { fail(res, "cf/fc-settings:", e); }
  });
  router.post("/cf/fc-settings", async (req, res) => {
    try {
      const b = req.body || {};
      const int = (v, d, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
      await q(`UPDATE cf_fc_settings SET MIN_BAL=?, CUS_DAYS=?, SUP_DAYS=?, OVERDUE_WINDOW=?, SAL_DAY=?, AVG_MONTHS=? WHERE ID = 1`,
        [r2(b.MIN_BAL), int(b.CUS_DAYS, 60, 0, 365), int(b.SUP_DAYS, 60, 0, 365), int(b.OVERDUE_WINDOW, 30, 0, 365),
         int(b.SAL_DAY, 5, 1, 28), int(b.AVG_MONTHS, 3, 1, 12)]);
      res.json({ message: "Forecast settings saved." });
    } catch (e) { fail(res, "cf/fc-settings save:", e); }
  });

  return router;
};
