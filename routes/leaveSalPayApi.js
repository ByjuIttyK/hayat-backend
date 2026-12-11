// routes/leaveSalPayApi.js — Leave Salary Payment vouchers (Payroll › Leave › Leave Salary Payment)
// Register in HayatDb.js:
//   const leaveSalPayApi = require("./routes/leaveSalPayApi");
//   app.use("/api", leaveSalPayApi(connection));
// Table: leave_sal_pay (sql/leave_sal_pay.sql). Reads emp_mst, hr_mst, payroll_mst, leave_appl, ac_list, ac_period.
// Uses the leave engine of routes/leaveApi.js, so balances here always agree with the Leave Ledger.
//
// Voucher types (company rules, Nov 2026):
//   L  leave salary for one annual leave — paid before the leave or any time after coming back;
//      days up to the leave days still unpaid (all leave days are paid: days beyond the balance are advance
//      leave and take the annual balance negative); an open advance can be adjusted (ADV_ADJ)
//   E  encashment — days sold from the annual balance, up to the available balance; reduces the balance
//   A  advance against future leave — amount (or days × rate); balance not touched
//   Rate = basic ÷ 30 at the latest basic, the same as the Leave Salary Ledger (03-Dec-2026, was basic × 12 / 365),
//   kept on the voucher as paid.
//   03-Dec-2026 — aligned with the Leave Salary Ledger (routes/leaveSalLedgerApi.js → ledgerAsOn):
//     ctx carries the ledger balance as on the voucher date (amount and days);
//     L  no longer tied to a leave application: AMOUNT is entered (default = the ledger balance), up to that balance;
//        DAYS = the balance days when the whole balance is paid, else AMOUNT ÷ rate. Pay more than the balance as an Advance (A).
//        LEAVE_NO is optional (kept on old vouchers as a reference).
//     E  days up to the available leave days, amount up to the ledger balance.
//     L, E  Dr is always the employee's own provision account (acc_mst.REF_NO = emp code, 236-001…).
//   21-Nov-2026: leave salary basis (routes/leaveSalBasis.js) — each payable leave carries both
//     days / dueDays    applied basis (leave days, actual once resumed)
//     availDays / dueAvail  available basis (earned since the last resumption / date of joining, up to the leave start)
//   the screen defaults to available days; a voucher may pay up to the larger of the two, less days already paid.
//
// G/L posting (tran_acc, TRAN_TYPE = LS_TRAN_TYPE, voucher no = LS_NO):
//   L, E  (05-Dec-2026 — the provision JV is posted at year-end only, so a payment is split):
//     Dr DR_ACC_CODE   PROV_AMT    the employee's provision a/c 236-001… — up to its BOOK balance (tran_acc) on
//                                  the voucher date, this voucher left out: what was already provided
//     Dr EXP_ACC_CODE  EXP_AMT     leave salary expense — emp_catg_mst.LS_EXP_AC of the employee's category:
//                                  the part not yet provided (since the last year-end provision)
//   A     Dr DR_ACC_CODE AMOUNT     employee advance a/c
//   Cr ADV_ACC_CODE  ADV_ADJ       (L with an advance adjusted)
//   Cr CR_ACC_CODE   NET_PAY       (bank / cash)
//   The year-end provision JV then only needs: closing provision − book balance left in the provision a/c.
//   07-Dec-2026 — L, E: a Dr balance on the provision a/c (e.g. leave salary paid earlier through CP straight to
//   the provision, with nothing provided against it) is cleared on the voucher:
//     Dr EXP_ACC_CODE  CLR_AMT   leave salary expense
//     Cr DR_ACC_CODE   CLR_AMT   the employee's provision a/c  → its book balance is back to nil
//   CLR_AMT = the provision a/c's Dr balance on the voucher date, this voucher left out (0 when nil / Cr).
//   Needs sql: ALTER TABLE leave_sal_pay ADD CLR_AMT decimal(12,2) NULL AFTER EXP_ACC_CODE;
//   Needs sql: ALTER TABLE leave_sal_pay ADD PROV_AMT decimal(12,2), ADD EXP_AMT decimal(12,2), ADD EXP_ACC_CODE varchar(20);
//   Vouchers saved before this keep their single Dr line until edited (PROV_AMT null = all to provision).
//
//   GET    /leave-sal-pay?from=yyyy-mm-dd&to=yyyy-mm-dd&emp=W003&type=L,E,A
//   GET    /leave-sal-pay/accounts?q=bank          account LOV (ac_list)
//   GET    /leave-sal-pay/banks                    Cr bank / cash LOV from bank_mst (PDC accounts left out), 03-Dec-2026
//   GET    /leave-sal-pay/next-no?dt=yyyy-mm-dd    provisional voucher no (the real one is taken on save)
//   GET    /leave-sal-pay/ctx/:code?dt=yyyy-mm-dd&excl=LS26-0001
//          rate, annual balance on the date, open advance, payable leaves, last accounts used
//   GET    /leave-sal-pay/:no
//   POST   /leave-sal-pay
//   PUT    /leave-sal-pay/:no
//   DELETE /leave-sal-pay/:no
// 07-Dec-2026 — PAYMENT APPROVAL. Saving no longer posts anything. Approval (POST /leave-sal-pay/:no/approve):
//   1. clearance of a provision a/c Dr balance (CLR_AMT) → tran_acc TRAN_TYPE 16, voucher <LS_NO>-1 (e.g. LS26-001-1),
//      dated on the last leave salary paid date (ledger start), not before the accounting period start;
//   2. the payment → a normal Payment Voucher: vouchers + tran_acc TRAN_TYPE 04 with the next PV no (as save-payment),
//      dated on the voucher date; REF_NO on vouchers = LS_NO.
//      Cheque no + cheque date entered: cheque date after the voucher date → PDC — the PV credits P.D.C. Payable
//      (PDC_PAYABLE) and a pdc_isu row is written (CHQ_BANK = the bank); otherwise current_chq (CHQ_BANK = PDC_CODE = the bank).
//      No cheque date → bank transfer, no cheque row (cheque / ref. no. kept as a reference).
//   Revoke (POST /leave-sal-pay/:no/revoke) removes both while the cheque is not realised and the dates are in the period.
//   An approved voucher cannot be edited or deleted — revoke it first.
//   Voucher nos are LS26-001 (3 digits) so <LS_NO>-1 fits tran_acc.VCHR_NO varchar(10).
//   Needs sql: see sql/leave_sal_pay_approval.sql
// 11-Dec-2026 — SALARY ADVANCE recovered on a Leave Salary (L) voucher:
//   the employee's Salary Advance A/c (payroll_mst.SAL_ADV_AC, acc_mst REPORT_LN 12 / GL_CODE 1208) and its Dr book
//   balance on the voucher date (tran_acc, this voucher left out — same basis as the provision a/c balance) come in ctx;
//   SAL_ADV_ADJ (editable on the screen, up to the balance and to what is left after ADV_ADJ) is credited to SAL_ADV_AC
//   on the Payment Voucher:  Cr SAL_ADV_AC  SAL_ADV_ADJ.   NET_PAY = AMOUNT − ADV_ADJ − SAL_ADV_ADJ.
//   Needs sql: ALTER TABLE leave_sal_pay ADD SAL_ADV_ADJ decimal(12,2) NOT NULL DEFAULT 0 AFTER ADV_ACC_CODE,
//                                        ADD SAL_ADV_AC varchar(20) NULL AFTER SAL_ADV_ADJ;
const express = require("express");
const { engine } = require("./leaveApi");
const { availableDays } = require("./leaveSalBasis");
const { ledgerAsOn } = require("./leaveSalLedgerApi");

// ---- G/L posting: tran type and tran_acc column names — match these to the Salary JV insert (tran type 15)
const LS_TRAN_TYPE = "16";            // tran_acc.TRAN_TYPE for leave salary payments
const DEFAULT_CR = "111-011-0-001";   // R.A.K Bank (AED) — default Cr for a new voucher
const POST_GL = true;
const PV_TYPE = "04";                 // payment voucher tran type
const PDC_PAYABLE = "201-002-0-001";  // P.D.C. Payable A/c — credited by a PV paid with a post-dated cheque
// User Rights: who may approve / revoke. Wire to the User Rights check (right "LeaveSalPayApprove");
// until then every signed-in user may approve.
const APPROVE_RIGHT = "LeaveSalPayApprove";
const canApprove = async (_req, _run) => true;
const GL = {
  table: "tran_acc", tranType: "TRAN_TYPE", vchrNo: "VCHR_NO", date: "DATTE", acc: "ACC_CODE",
  amount: "AMOUNT", dbCr: "DB_CR", narr1: "NARRATION1", narr2: "NARRATION2", srNo: "SR_NO",
};

const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(Date.parse(s + "T00:00:00Z"));
const todayYmd = () => {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`;
};
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const dmy = (s) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : "");
const TYPE_TXT = { L: "Leave salary", E: "Encashment", A: "Advance" };

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params = []) =>
    new Promise((resolve, reject) => connection.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));
  const qc = (conn, sql, params = []) =>
    new Promise((resolve, reject) => conn.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));
  const run = (db, sql, params) => (db ? qc(db, sql, params) : q(sql, params));
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const send = (res, e) => res.status(e.status || 500).json({ message: e.sqlMessage || e.message });
  const userOf = (req) => String(req.user?.username || req.user?.user_name || req.user?.user_id || "").slice(0, 20) || null;
  const str = (v, n) => { const s = v == null ? "" : String(v).trim(); return s ? s.slice(0, n) : null; };
  const up = (v, n) => str(v, n)?.toUpperCase() || null;

  const tx = (fn) => new Promise((resolve, reject) => {
    connection.getConnection(async (err, conn) => {
      if (err) return reject(err);
      try {
        await qc(conn, "START TRANSACTION");
        const out = await fn(conn);
        await qc(conn, "COMMIT");
        resolve(out);
      } catch (e) {
        try { await qc(conn, "ROLLBACK"); } catch (_) { /* ignore */ }
        reject(e);
      } finally { conn.release(); }
    });
  });

  // ---- reads
  const EMP_SQL = `
    SELECT e.EMP_CODE, e.EMP_NAME, e.EMP_STATUS, DATE_FORMAT(e.APPT_DT, '%Y-%m-%d') AS APPT_DT,
           COALESCE(h.LEAVE_DAYS_PA, 30) AS LEAVE_DAYS_PA, COALESCE(h.LEAVE_OPBAL, 0) AS LEAVE_OPBAL,
           DATE_FORMAT(h.LEAVE_OPBAL_DT, '%Y-%m-%d') AS LEAVE_OPBAL_DT, COALESCE(p.BASIC_SAL, 0) AS BASIC_SAL,
           e.EMP_CATG, TRIM(cm.LS_EXP_AC) AS LS_EXP_AC, xa.AC_HEAD AS LS_EXP_HEAD,
           TRIM(p.SAL_ADV_AC) AS SAL_ADV_AC, sa.AC_HEAD AS SAL_ADV_HEAD
      FROM emp_mst e
      LEFT JOIN hr_mst h        ON h.EMP_CODE = e.EMP_CODE
      LEFT JOIN payroll_mst p   ON p.EMP_CODE = e.EMP_CODE
      LEFT JOIN emp_catg_mst cm ON cm.catg_code = e.EMP_CATG
      LEFT JOIN ac_list xa      ON xa.AC_CODE = TRIM(cm.LS_EXP_AC)
      LEFT JOIN ac_list sa      ON sa.AC_CODE = TRIM(p.SAL_ADV_AC)
     WHERE e.EMP_CODE = ?`;
  const LEAVES_SQL = `
    SELECT a.LEAVE_NO, a.EMP_CODE, a.LEAVE_TYPE, lt.LEAVE_NAME, lt.IS_ANNUAL, a.STATUS, a.DAYS, a.ACT_DAYS,
           DATE_FORMAT(a.FROM_DT, '%Y-%m-%d') AS FROM_DT, DATE_FORMAT(a.TO_DT, '%Y-%m-%d') AS TO_DT,
           DATE_FORMAT(a.RESUME_DT, '%Y-%m-%d') AS RESUME_DT
      FROM leave_appl a JOIN leave_type_mst lt ON lt.LEAVE_TYPE = a.LEAVE_TYPE
     WHERE a.STATUS IN ('A','S') AND a.EMP_CODE = ?
     ORDER BY a.FROM_DT`;
  const PAYS_SQL = `
    SELECT LS_NO, LS_TYPE, DATE_FORMAT(LS_DT, '%Y-%m-%d') AS LS_DT, LEAVE_NO, DAYS, AMOUNT, ADV_ADJ, NET_PAY
      FROM leave_sal_pay WHERE EMP_CODE = ? AND LS_NO <> ? ORDER BY LS_DT, LS_NO`;
  const ROW_SQL = `
    SELECT v.LS_NO, DATE_FORMAT(v.LS_DT, '%Y-%m-%d') AS LS_DT, v.EMP_CODE, e.EMP_NAME, v.LS_TYPE, v.LEAVE_NO,
           lt.LEAVE_NAME, DATE_FORMAT(a.FROM_DT, '%Y-%m-%d') AS FROM_DT, DATE_FORMAT(a.TO_DT, '%Y-%m-%d') AS TO_DT,
           DATE_FORMAT(a.RESUME_DT, '%Y-%m-%d') AS RESUME_DT,
           v.DAYS, v.BASIC_SAL, v.DAILY_RATE, v.AMOUNT, v.ADV_ADJ, v.NET_PAY,
           v.DR_ACC_CODE, d.AC_HEAD AS DR_ACC_HEAD, v.CR_ACC_CODE, c.AC_HEAD AS CR_ACC_HEAD,
           v.ADV_ACC_CODE, ad.AC_HEAD AS ADV_ACC_HEAD, v.PAY_REF, v.NARRATION,
           COALESCE(v.SAL_ADV_ADJ, 0) AS SAL_ADV_ADJ, v.SAL_ADV_AC, sv.AC_HEAD AS SAL_ADV_HEAD,
           v.PROV_AMT, v.EXP_AMT, v.EXP_ACC_CODE, xe.AC_HEAD AS EXP_ACC_HEAD, v.CLR_AMT,
           DATE_FORMAT(v.CHQ_DATE, '%Y-%m-%d') AS CHQ_DATE, COALESCE(v.APPR_STATUS, 'N') AS APPR_STATUS, v.APPR_BY,
           DATE_FORMAT(v.APPR_DT, '%Y-%m-%d %H:%i') AS APPR_DT, v.PV_NO, v.CLR_VCHR, DATE_FORMAT(v.CLR_DT, '%Y-%m-%d') AS CLR_DT,
           v.CREATED_BY, DATE_FORMAT(v.CREATED_DT, '%Y-%m-%d %H:%i') AS CREATED_DT, v.MODIFIED_BY
      FROM leave_sal_pay v
      JOIN emp_mst e              ON e.EMP_CODE = v.EMP_CODE
      LEFT JOIN leave_appl a      ON a.LEAVE_NO = v.LEAVE_NO
      LEFT JOIN leave_type_mst lt ON lt.LEAVE_TYPE = a.LEAVE_TYPE
      LEFT JOIN ac_list d         ON d.AC_CODE = v.DR_ACC_CODE
      LEFT JOIN ac_list c         ON c.AC_CODE = v.CR_ACC_CODE
      LEFT JOIN ac_list ad        ON ad.AC_CODE = v.ADV_ACC_CODE
      LEFT JOIN ac_list xe        ON xe.AC_CODE = v.EXP_ACC_CODE
      LEFT JOIN ac_list sv        ON sv.AC_CODE = v.SAL_ADV_AC`;

  const rowOf = async (no, db = null) => {
    const r = await run(db, `${ROW_SQL} WHERE v.LS_NO = ?${db ? " FOR UPDATE" : ""}`, [no]);
    if (!r.length) throw fail(404, `Leave salary voucher ${no} not found`);
    return r[0];
  };

  // Book balance (Cr +) of the employee's provision a/c on the date — what the year-end provision JVs put in,
  // less what was paid out. This voucher's own lines are left out, so an edit sees the balance before it.
  const provBook = async (db, lsAc, dt, excl) => {
    if (!lsAc) return 0;
    const r = await run(db,
      `SELECT COALESCE(SUM(CASE WHEN ${GL.dbCr} = 'C' THEN ${GL.amount} ELSE -${GL.amount} END), 0) AS bal
         FROM ${GL.table}
        WHERE ${GL.acc} = ? AND ${GL.date} <= ?
          AND NOT EXISTS (SELECT 1 FROM leave_sal_pay x
                           WHERE x.LS_NO = ?
                             AND ((${GL.tranType} = ? AND ${GL.vchrNo} IN (x.LS_NO, COALESCE(x.CLR_VCHR, '')))
                               OR (${GL.tranType} = ? AND ${GL.vchrNo} = COALESCE(x.PV_NO, ''))))`,
      [lsAc, dt, excl || "", LS_TRAN_TYPE, PV_TYPE]);
    return r2(r[0]?.bal);
  };

  // Dr book balance (Dr +) of the employee's salary advance a/c on the date (11-Dec-2026) — tran_acc, this voucher's
  // own lines (clearance / PV / own JV) left out, the same basis as provBook
  const salAdvBook = async (db, ac, dt, excl) => {
    if (!ac) return 0;
    const r = await run(db,
      `SELECT COALESCE(SUM(CASE WHEN ${GL.dbCr} = 'D' THEN ${GL.amount} ELSE -${GL.amount} END), 0) AS bal
         FROM ${GL.table}
        WHERE ${GL.acc} = ? AND ${GL.date} <= ?
          AND NOT EXISTS (SELECT 1 FROM leave_sal_pay x
                           WHERE x.LS_NO = ?
                             AND ((${GL.tranType} = ? AND ${GL.vchrNo} IN (x.LS_NO, COALESCE(x.CLR_VCHR, '')))
                               OR (${GL.tranType} = ? AND ${GL.vchrNo} = COALESCE(x.PV_NO, ''))))`,
      [ac, dt, excl || "", LS_TRAN_TYPE, PV_TYPE]);
    return r2(r[0]?.bal);
  };

  // everything a voucher for this employee on this date depends on (voucher `excl` left out)
  const ctxOf = async (code, dt, excl = "", db = null) => {
    const e = await run(db, EMP_SQL, [code]);
    if (!e.length) throw fail(404, `Employee ${code} not found`);
    const emp = e[0];
    const [leaves, pays] = await Promise.all([run(db, LEAVES_SQL, [code]), run(db, PAYS_SQL, [code, excl || ""])]);
    // the Leave Salary Ledger as on the voucher date (this voucher left out) — basic, rate and balance come from it
    const ledger = await ledgerAsOn((sql, p) => run(db, sql, p), code, dt, excl || "");
    const basic = r2(ledger.basic);
    const rate = ledger.rate;
    const bal = engine.leaveBalance(emp, leaves, dt, pays.filter((p) => p.LS_TYPE === "E"));
    const advPaid = r2(pays.filter((p) => p.LS_TYPE === "A").reduce((t, p) => t + Number(p.AMOUNT), 0));
    const advAdj = r2(pays.filter((p) => p.LS_TYPE === "L").reduce((t, p) => t + Number(p.ADV_ADJ), 0));
    const encs = pays.filter((p) => p.LS_TYPE === "E");
    const payable = leaves.filter((l) => l.IS_ANNUAL === "Y").map((l) => {
      const days = Number(l.STATUS === "S" ? l.ACT_DAYS : l.DAYS) || 0;
      const lp = pays.filter((p) => p.LS_TYPE === "L" && p.LEAVE_NO === l.LEAVE_NO);
      const paidDays = r2(lp.reduce((t, p) => t + Number(p.DAYS), 0));
      const paidAmt = r2(lp.reduce((t, p) => t + Number(p.AMOUNT), 0));
      const av = availableDays(engine, emp, leaves, l, encs);
      return {
        LEAVE_NO: l.LEAVE_NO, LEAVE_NAME: l.LEAVE_NAME, STATUS: l.STATUS, FROM_DT: l.FROM_DT, TO_DT: l.TO_DT,
        RESUME_DT: l.RESUME_DT, days: r2(days), paidDays, paidAmt, dueDays: r2(days - paidDays),
        availDays: av.days, availFrom: av.from, availTo: av.to, availSource: av.source, dueAvail: r2(av.days - paidDays),
      };
    }).reverse();                                                       // latest leave first
    // provided-vs-not-provided split of a leave salary / encashment payment
    const split = {
      provBook: await provBook(db, ledger.lsAc, dt, excl),
      expAc: emp.LS_EXP_AC || null, expAcHead: emp.LS_EXP_HEAD || null, catg: emp.EMP_CATG || null,
    };
    // salary advance a/c (Employee Master › Payroll) and its Dr balance — recovered on a leave salary voucher
    const salAdv = {
      ac: emp.SAL_ADV_AC || null, head: emp.SAL_ADV_HEAD || null,
      balance: await salAdvBook(db, emp.SAL_ADV_AC || null, dt, excl),
    };
    return { emp, basic, rate, bal, openAdvance: r2(advPaid - advAdj), payable, pays, ledger, split, salAdv };
  };

  const lastAccounts = async () => {
    try {
      const r = await q(`SELECT v.LS_TYPE, v.DR_ACC_CODE, d.AC_HEAD AS DR_ACC_HEAD, v.CR_ACC_CODE, c.AC_HEAD AS CR_ACC_HEAD,
                                v.ADV_ACC_CODE, ad.AC_HEAD AS ADV_ACC_HEAD
                           FROM leave_sal_pay v
                           LEFT JOIN ac_list d  ON d.AC_CODE = v.DR_ACC_CODE
                           LEFT JOIN ac_list c  ON c.AC_CODE = v.CR_ACC_CODE
                           LEFT JOIN ac_list ad ON ad.AC_CODE = v.ADV_ACC_CODE
                          ORDER BY v.srno_row_id DESC LIMIT 60`);
      const out = {};
      r.forEach((x) => { if (!out[x.LS_TYPE]) out[x.LS_TYPE] = x; });
      // advance a/c: the Dr of the last advance voucher, else the last one adjusted
      const advCode = out.A?.DR_ACC_CODE || r.find((x) => x.ADV_ACC_CODE)?.ADV_ACC_CODE || null;
      const advHead = out.A?.DR_ACC_HEAD || r.find((x) => x.ADV_ACC_CODE)?.ADV_ACC_HEAD || null;
      return { ...out, adv: advCode ? { code: advCode, head: advHead } : null };
    } catch (_) { return {}; }
  };

  // ---- bank_mst: column names read once (code = the bank's G/L code, as in RcpChqSingle)
  let bankMeta = null;
  const bankInfo = async () => {
    if (bankMeta) return bankMeta;
    const cols = (await q("SHOW COLUMNS FROM bank_mst")).map((c) => c.Field);
    const pick = (...names) => cols.find((c) => names.includes(c.toUpperCase())) || null;
    const m = {
      code: pick("ACC_CODE", "AC_CODE", "BANK_AC", "GL_CODE", "BANK_CODE"),
      name: pick("BANK_NAME", "ACC_HEAD", "AC_HEAD", "BANK_HEAD", "NAME"),
      pdc: pick("PDC_IND"), cash: pick("CASH"),
    };
    if (!m.code) throw fail(500, `bank_mst: no account code column found (columns: ${cols.join(", ")})`);
    bankMeta = m;
    return m;
  };
  const bankList = async (db = null) => {
    const m = await bankInfo();
    const rows = await run(db,
      `SELECT TRIM(b.\`${m.code}\`) AS code,
              COALESCE(a.AC_HEAD, ${m.name ? `b.\`${m.name}\`` : "NULL"}) AS head,
              ${m.cash ? `b.\`${m.cash}\`` : "NULL"} AS cash
         FROM bank_mst b
         LEFT JOIN ac_list a ON a.AC_CODE = b.\`${m.code}\`
        ${m.pdc ? `WHERE COALESCE(b.\`${m.pdc}\`, 'N') <> 'Y'` : ""}
        ORDER BY 2`);
    return rows.filter((r) => r.code);
  };
  const defaultBank = (list) =>
    list.find((b) => b.code === DEFAULT_CR)
    || list.find((b) => /R\.?\s*A\.?\s*K/i.test(b.head || "") && /AED/i.test(b.head || ""))
    || list.find((b) => /R\.?\s*A\.?\s*K/i.test(b.head || ""))
    || null;

  // next voucher no for a year — MAX + 1 from the header table (the save-fabinv pattern)
  // LS26-001: 8 characters, so its clearance voucher LS26-001-1 fits tran_acc.VCHR_NO varchar(10)
  // (07-Dec-2026, was LS26-0001; before that LS2025-0001). 999 vouchers a year.
  const nextNo = async (db, dt) => {
    const pre = `LS${dt.slice(2, 4)}-`;
    const m = await run(db, "SELECT MAX(CAST(SUBSTRING(LS_NO, 6, 3) AS UNSIGNED)) n FROM leave_sal_pay WHERE LS_NO LIKE ?", [pre + "%"]);
    const n = (Number(m[0].n) || 0) + 1;
    if (n > 999) throw fail(400, `Leave salary voucher numbers for 20${dt.slice(2, 4)} are used up (999)`);
    return pre + String(n).padStart(3, "0");
  };
  // next Payment Voucher no — the save-payment rule: MAX + 1 per tran type, 10 digits
  const nextPvNo = async (db) => {
    const r = await qc(db, "SELECT COALESCE(MAX(CAST(VCHR_NO AS UNSIGNED)), 0) + 1 AS n FROM vouchers WHERE TRAN_TYPE = ?", [PV_TYPE]);
    return String(Number(r[0].n) || 1).padStart(10, "0");
  };

  // ---------------------------------------------------------------- list
  router.get("/leave-sal-pay", async (req, res) => {
    try {
      const where = ["1=1"]; const p = [];
      if (isYmd(req.query.from)) { where.push("v.LS_DT >= ?"); p.push(req.query.from); }
      if (isYmd(req.query.to)) { where.push("v.LS_DT <= ?"); p.push(req.query.to); }
      if (req.query.emp) { where.push("v.EMP_CODE = ?"); p.push(String(req.query.emp).trim().toUpperCase()); }
      const types = String(req.query.type || "").split(",").map((s) => s.trim().toUpperCase()).filter((s) => ["L", "E", "A"].includes(s));
      if (types.length) { where.push("v.LS_TYPE IN (?)"); p.push(types); }
      if (req.query.leave) { where.push("v.LEAVE_NO = ?"); p.push(String(req.query.leave).trim().toUpperCase()); }
      // approval status (07-Dec-2026): appr=N pending, appr=Y approved
      const appr = String(req.query.appr || "").toUpperCase();
      if (appr === "Y" || appr === "N") { where.push("COALESCE(v.APPR_STATUS, 'N') = ?"); p.push(appr); }
      const rows = await q(`${ROW_SQL} WHERE ${where.join(" AND ")} ORDER BY v.LS_DT DESC, v.LS_NO DESC LIMIT 3000`, p);
      res.json({ rows });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- account LOV
  router.get("/leave-sal-pay/accounts", async (req, res) => {
    try {
      const s = `%${String(req.query.q || "").trim()}%`;
      const rows = await q(`SELECT AC_CODE AS code, AC_HEAD AS head FROM ac_list
                             WHERE AC_CODE LIKE ? OR AC_HEAD LIKE ? ORDER BY AC_HEAD LIMIT 60`, [s, s]);
      res.json({ rows });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- Cr bank / cash LOV
  router.get("/leave-sal-pay/banks", async (req, res) => {
    try {
      const rows = await bankList();
      const d = defaultBank(rows);
      res.json({ rows, default: d ? { code: d.code, head: d.head } : null });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- provisional voucher no
  router.get("/leave-sal-pay/next-no", async (req, res) => {
    try {
      const dt = isYmd(req.query.dt) ? req.query.dt : todayYmd();
      res.json({ no: await nextNo(null, dt) });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- context for the entry form
  router.get("/leave-sal-pay/ctx/:code", async (req, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const dt = isYmd(req.query.dt) ? req.query.dt : todayYmd();
      const c = await ctxOf(code, dt, String(req.query.excl || "").trim().toUpperCase());
      res.json({
        emp: { EMP_CODE: c.emp.EMP_CODE, EMP_NAME: c.emp.EMP_NAME, APPT_DT: c.emp.APPT_DT },
        basic: c.basic, rate: c.rate, bal: c.bal, openAdvance: c.openAdvance, payable: c.payable,
        ledger: {
          start: c.ledger.start, asOn: c.ledger.to, opening: c.ledger.opening, provided: c.ledger.provided,
          paid: c.ledger.paid, balance: c.ledger.balance, balDays: c.ledger.balDays, daysPa: c.ledger.daysPa,
          lsAc: c.ledger.lsAc || null, lsAcHead: c.ledger.lsAcHead || null, warnings: c.ledger.warnings,
        },
        split: c.split,
        salAdv: c.salAdv,
        last: await lastAccounts(),
      });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- print (06-Dec-2026)
  // the voucher + the Leave Salary Ledger as on its date (this voucher left out): last paid date, increments,
  // revaluation, provision for the period and the balance it settles
  router.get("/leave-sal-pay/:no/print", async (req, res) => {
    try {
      const no = String(req.params.no).trim().toUpperCase();
      const row = await rowOf(no);
      let ledger = null; let ledStart = null;
      if (row.LS_TYPE !== "A") {
        const l = await ledgerAsOn((sql, p) => q(sql, p), row.EMP_CODE, row.LS_DT, no);
        ledStart = l.start || null;
        ledger = { ...l.detail, lsAc: l.lsAc, lsAcHead: l.lsAcHead, warnings: l.warnings };
      } else {
        const e = await q(`SELECT e.EMP_CATG AS catg, c.catg_name AS catgName, DATE_FORMAT(e.APPT_DT,'%Y-%m-%d') AS joined
                             FROM emp_mst e LEFT JOIN emp_catg_mst c ON c.catg_code = e.EMP_CATG WHERE e.EMP_CODE = ?`, [row.EMP_CODE]);
        ledger = { ...(e[0] || {}), advanceOnly: true };
      }
      // the accounting entries (07-Dec-2026): approved → as posted (clearance type 16 + PV type 04);
      // pending → what approval will post
      const postedLines = (tt, vn) => q(
        `SELECT t.${GL.srNo} AS SR_NO, t.${GL.acc} AS ACC_CODE, a.AC_HEAD, t.${GL.narr1} AS NARR,
                CASE WHEN t.${GL.dbCr} = 'D' THEN t.${GL.amount} ELSE 0 END AS DR,
                CASE WHEN t.${GL.dbCr} = 'C' THEN t.${GL.amount} ELSE 0 END AS CR
           FROM ${GL.table} t LEFT JOIN ac_list a ON a.AC_CODE = t.${GL.acc}
          WHERE t.${GL.tranType} = ? AND t.${GL.vchrNo} = ?
          ORDER BY t.${GL.srNo}`, [tt, vn]);
      const groups = [];
      if (row.APPR_STATUS === "Y") {
        if (row.CLR_VCHR) groups.push({ kind: "CLR", tranType: LS_TRAN_TYPE, vchr: row.CLR_VCHR, date: row.CLR_DT, posted: true, lines: await postedLines(LS_TRAN_TYPE, row.CLR_VCHR) });
        if (row.PV_NO) groups.push({ kind: "PV", tranType: PV_TYPE, vchr: row.PV_NO, date: row.LS_DT, posted: true, lines: await postedLines(PV_TYPE, row.PV_NO) });
        const own = await postedLines(LS_TRAN_TYPE, no);
        if (own.length) groups.push({ kind: "JV", tranType: LS_TRAN_TYPE, vchr: no, date: row.LS_DT, posted: true, lines: own });
      } else {
        const v = normRow(row);
        const e = entryOf(v, row.EMP_NAME || "", await narrWidths(null));
        const codes = [...new Set([...e.clr, ...e.pay].map((l) => l[0]).filter(Boolean))];
        const heads = codes.length ? await q("SELECT AC_CODE, AC_HEAD FROM ac_list WHERE AC_CODE IN (?)", [codes]) : [];
        const asLines = (ls) => ls.map(([acc, amt, dc, n1], i) => ({
          SR_NO: i + 1, ACC_CODE: acc, AC_HEAD: heads.find((h) => h.AC_CODE === acc)?.AC_HEAD || null, NARR: n1,
          DR: dc === "D" ? amt : 0, CR: dc === "C" ? amt : 0,
        }));
        if (e.clr.length) groups.push({ kind: "CLR", tranType: LS_TRAN_TYPE, vchr: `${no}-1`, date: (isYmd(ledStart) ? ledStart : row.LS_DT), posted: false, lines: asLines(e.clr) });
        if (e.pay.length) groups.push({ kind: Number(v.NET_PAY) > 0 ? "PV" : "JV", tranType: Number(v.NET_PAY) > 0 ? PV_TYPE : LS_TRAN_TYPE, vchr: null, date: row.LS_DT, posted: false, lines: asLines(e.pay) });
      }
      res.json({ row, ledger, groups, entry: groups.flatMap((g) => g.lines) });
    } catch (e) { send(res, e); }
  });

  router.get("/leave-sal-pay/:no", async (req, res) => {
    try { res.json({ row: await rowOf(String(req.params.no).trim().toUpperCase()) }); } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- validation (inside the save transaction)
  const readBody = (b) => ({
    LS_DT: b.LS_DT, EMP_CODE: up(b.EMP_CODE, 4), LS_TYPE: up(b.LS_TYPE, 1), LEAVE_NO: up(b.LEAVE_NO, 12),
    DAYS: r2(b.DAYS), AMOUNT: r2(b.AMOUNT), ADV_ADJ: r2(b.ADV_ADJ),
    SAL_ADV_ADJ: r2(b.SAL_ADV_ADJ), SAL_ADV_AC: str(b.SAL_ADV_AC, 20),
    DR_ACC_CODE: str(b.DR_ACC_CODE, 20), CR_ACC_CODE: str(b.CR_ACC_CODE, 20), ADV_ACC_CODE: str(b.ADV_ACC_CODE, 20),
    PAY_REF: str(b.PAY_REF, 30), NARRATION: str(b.NARRATION, 200),
    CHQ_DATE: isYmd(b.CHQ_DATE) ? b.CHQ_DATE : null,
  });

  const validate = async (db, v, cur) => {
    if (!["L", "E", "A"].includes(v.LS_TYPE)) throw fail(400, "Select the voucher type (leave salary, encashment or advance)");
    if (!isYmd(v.LS_DT)) throw fail(400, "Voucher date is not valid");
    if (!v.EMP_CODE) throw fail(400, "Select the employee");
    if (cur && cur.EMP_CODE !== v.EMP_CODE) throw fail(400, "The employee of a saved voucher cannot be changed — delete it and enter a new one");
    const per = await qc(db, "SELECT DATE_FORMAT(START_DATE,'%Y-%m-%d') s, DATE_FORMAT(END_DATE,'%Y-%m-%d') e FROM ac_period LIMIT 1");
    if (per.length && (v.LS_DT < per[0].s || v.LS_DT > per[0].e)) {
      throw fail(400, `Voucher date is outside the accounting period ${dmy(per[0].s)} – ${dmy(per[0].e)}`);
    }

    const c = await ctxOf(v.EMP_CODE, v.LS_DT, cur ? cur.LS_NO : "", db);
    // rate: a new voucher takes the current basic; a saved one keeps the rate it was paid at
    v.BASIC_SAL = cur ? r2(cur.BASIC_SAL) : c.basic;
    v.DAILY_RATE = cur ? r2(cur.DAILY_RATE) : c.rate;
    if (!(v.DAILY_RATE > 0) && v.LS_TYPE !== "A") throw fail(400, `${c.emp.EMP_NAME} has no basic salary on the payroll master`);

    const bal = c.ledger.balance;
    if (v.LS_TYPE === "L") {
      // paid against the Leave Salary Ledger balance on the voucher date (03-Dec-2026)
      if (v.LEAVE_NO) {
        const lv = await qc(db, "SELECT LEAVE_NO FROM leave_appl WHERE LEAVE_NO = ? AND EMP_CODE = ?", [v.LEAVE_NO, v.EMP_CODE]);
        if (!lv.length) v.LEAVE_NO = null;                       // reference only
      }
      if (!(v.AMOUNT > 0)) throw fail(400, "Enter the leave salary amount");
      if (!(bal > 0)) throw fail(400, `No leave salary is due to ${c.emp.EMP_NAME} on ${dmy(v.LS_DT)} — ledger balance ${bal.toFixed(2)}`);
      if (v.AMOUNT > bal + 0.005) {
        throw fail(400, `Amount is more than the leave salary ledger balance on ${dmy(v.LS_DT)} (${bal.toFixed(2)}) — pay the excess as an Advance against Leave`);
      }
      // whole balance → its days exactly; part → days at the rate
      v.DAYS = Math.abs(v.AMOUNT - bal) < 0.005 ? r2(c.ledger.balDays) : r2(v.AMOUNT / v.DAILY_RATE);
      if (v.ADV_ADJ < 0) throw fail(400, "Advance adjusted cannot be negative");
      if (v.ADV_ADJ > c.openAdvance + 0.001) throw fail(400, `Advance adjusted is more than the open advance (${c.openAdvance.toFixed(2)})`);
      if (v.ADV_ADJ > v.AMOUNT + 0.001) throw fail(400, "Advance adjusted is more than the leave salary");
      if (v.ADV_ADJ > 0 && !v.ADV_ACC_CODE) throw fail(400, "Select the employee advance account (credited with the advance adjusted)");
      // salary advance recovered: Cr the employee's Salary Advance A/c (Employee Master › Payroll)
      if (v.SAL_ADV_ADJ < 0) throw fail(400, "Salary advance recovered cannot be negative");
      if (v.SAL_ADV_ADJ > 0) {
        v.SAL_ADV_AC = c.salAdv.ac || null;
        if (!v.SAL_ADV_AC) throw fail(400, `No Salary Advance A/c is set for ${c.emp.EMP_NAME} — set it in Employee Master › Payroll & Bank`);
        if (v.SAL_ADV_ADJ > c.salAdv.balance + 0.005) {
          throw fail(400, `Salary advance recovered is more than the balance of ${v.SAL_ADV_AC} on ${dmy(v.LS_DT)} (${c.salAdv.balance.toFixed(2)})`);
        }
        if (v.SAL_ADV_ADJ > r2(v.AMOUNT - v.ADV_ADJ) + 0.005) {
          throw fail(400, `Salary advance recovered is more than what is left of the leave salary after the advance adjusted (${r2(v.AMOUNT - v.ADV_ADJ).toFixed(2)})`);
        }
      } else { v.SAL_ADV_ADJ = 0; v.SAL_ADV_AC = null; }
    } else if (v.LS_TYPE === "E") {
      v.LEAVE_NO = null; v.ADV_ADJ = 0; v.ADV_ACC_CODE = null; v.SAL_ADV_ADJ = 0; v.SAL_ADV_AC = null;
      if (!(v.DAYS > 0)) throw fail(400, "Enter the days encashed");
      if (v.DAYS > c.bal.available + 0.001) {
        throw fail(400, `Only ${Math.max(c.bal.available, 0)} days are available on ${dmy(v.LS_DT)} — encashment cannot exceed the balance`);
      }
      v.AMOUNT = r2(v.DAYS * v.DAILY_RATE);
      if (v.AMOUNT > bal + 0.005) {
        throw fail(400, `Encashment ${v.AMOUNT.toFixed(2)} is more than the leave salary ledger balance on ${dmy(v.LS_DT)} (${bal.toFixed(2)})`);
      }
    } else {
      v.LEAVE_NO = null; v.ADV_ADJ = 0; v.ADV_ACC_CODE = null; v.SAL_ADV_ADJ = 0; v.SAL_ADV_AC = null;
      if (v.DAYS < 0) throw fail(400, "Days cannot be negative");
      if (v.DAYS > 0) v.AMOUNT = r2(v.DAYS * v.DAILY_RATE);
      if (!(v.AMOUNT > 0)) throw fail(400, "Enter the advance amount (or days)");
      // an advance already adjusted on leave salary vouchers cannot be reduced below what was adjusted
      if (cur && cur.LS_TYPE === "A") {
        const left = r2(c.openAdvance + v.AMOUNT);
        if (left < -0.001) throw fail(400, `Advance is already adjusted on leave salary vouchers — it cannot be less than ${r2(v.AMOUNT - left).toFixed(2)}`);
      }
    }
    // changing an advance voucher into another type
    if (cur && cur.LS_TYPE === "A" && v.LS_TYPE !== "A" && c.openAdvance < -0.001) {
      throw fail(400, "This advance is already adjusted on leave salary vouchers — its type cannot be changed");
    }
    v.NET_PAY = r2(v.AMOUNT - v.ADV_ADJ - v.SAL_ADV_ADJ);

    // leave salary / encashment: Dr the employee's own provision account with what is already provided in the
    // books, and the leave salary expense a/c of his category with the rest (provision JV is year-end only)
    if (v.LS_TYPE !== "A") {
      if (!c.ledger.lsAc) {
        throw fail(400, `No leave salary provision account (236-001…) is linked to ${c.emp.EMP_NAME} — link it in Employee Master › Leave & Benefits`);
      }
      v.DR_ACC_CODE = c.ledger.lsAc;
      v.PROV_AMT = r2(Math.min(v.AMOUNT, Math.max(0, c.split.provBook)));
      v.EXP_AMT = r2(v.AMOUNT - v.PROV_AMT);
      // Dr balance on the provision a/c (paid earlier without a provision) → cleared to expense on this voucher
      v.CLR_AMT = c.split.provBook < -0.005 ? r2(-c.split.provBook) : 0;
      v.EXP_ACC_CODE = v.EXP_AMT > 0 || v.CLR_AMT > 0 ? c.split.expAc : null;
      if (v.EXP_AMT > 0 && !v.EXP_ACC_CODE) {
        throw fail(400, `${v.EXP_AMT.toFixed(2)} of this payment is not provided in the books yet (provision a/c ${c.ledger.lsAc} `
          + `balance ${c.split.provBook.toFixed(2)}) — set the Leave Salary Exp. A/c (LS_EXP_AC) for category `
          + `${c.split.catg || "?"} in the Employee Category Master`);
      }
      if (v.CLR_AMT > 0 && !v.EXP_ACC_CODE) {
        throw fail(400, `Provision a/c ${c.ledger.lsAc} has a Dr balance of ${v.CLR_AMT.toFixed(2)} to clear to leave salary expense — `
          + `set the Leave Salary Exp. A/c (LS_EXP_AC) for category ${c.split.catg || "?"} in the Employee Category Master`);
      }
    } else {
      v.PROV_AMT = 0; v.EXP_AMT = 0; v.EXP_ACC_CODE = null; v.CLR_AMT = 0;
    }
    if (!v.DR_ACC_CODE) throw fail(400, "Select the employee advance account (debit)");
    if (!v.CR_ACC_CODE) throw fail(400, "Select the bank / cash account (credit)");
    if (v.CHQ_DATE && !v.PAY_REF) throw fail(400, "Enter the cheque no. for the cheque date");
    const bl = await bankList(db);
    if (!bl.some((b) => b.code === v.CR_ACC_CODE)) throw fail(400, `${v.CR_ACC_CODE} is not a bank / cash account in the Bank Master`);
    const codes = [v.DR_ACC_CODE, v.CR_ACC_CODE, v.ADV_ADJ > 0 ? v.ADV_ACC_CODE : null, v.EXP_ACC_CODE,
      v.SAL_ADV_ADJ > 0 ? v.SAL_ADV_AC : null].filter(Boolean);
    const found = await qc(db, "SELECT AC_CODE FROM ac_list WHERE AC_CODE IN (?)", [codes]);
    const miss = codes.filter((x) => !found.some((f) => f.AC_CODE === x));
    if (miss.length) throw fail(400, `Account ${miss.join(", ")} is not in the chart of accounts`);
    return c;
  };

  // ---------------------------------------------------------------- G/L
  // tran_acc narration column widths, read once — narrations are cut to fit (07-Dec-2026)
  let narrLen = null;
  const narrWidths = async (db) => {
    if (narrLen) return narrLen;
    const r = await run(db,
      `SELECT COLUMN_NAME AS c, CHARACTER_MAXIMUM_LENGTH AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN (?, ?)`,
      [GL.table, GL.narr1, GL.narr2]);
    const of = (col) => Number((r.find((x) => String(x.c).toUpperCase() === col.toUpperCase()) || {}).n) || 40;
    narrLen = { n1: of(GL.narr1), n2: of(GL.narr2) };
    return narrLen;
  };

  const unpost = async (db, no) => {
    if (!POST_GL) return;
    await qc(db, `DELETE FROM ${GL.table} WHERE ${GL.tranType} = ? AND ${GL.vchrNo} = ?`, [LS_TRAN_TYPE, no]);
  };
  // cheque kind: both cheque no and cheque date entered → PDC (dated after the voucher) or current cheque
  const chqKind = (v) => (v.PAY_REF && v.CHQ_DATE ? (v.CHQ_DATE > v.LS_DT ? "PDC" : "CUR") : null);
  const payCrAcc = (v) => (chqKind(v) === "PDC" ? PDC_PAYABLE : v.CR_ACC_CODE);

  // the entries a voucher makes: clearance (type 16, <LS_NO>-1) and payment (PV, type 04)
  const entryOf = (v, empName, w) => {
    const n1 = `${empName} — ${TYPE_TXT[v.LS_TYPE]}${v.LEAVE_NO ? " " + v.LEAVE_NO : ""}${v.DAYS ? ` (${v.DAYS} days)` : ""}`.slice(0, w.n1);
    const n2 = (v.NARRATION || v.PAY_REF || v.LS_NO || "").slice(0, w.n2);
    const clrNarr = `${empName} — LS prov. Dr bal. cleared`.slice(0, w.n1);
    const pay = []; const clr = [];
    if (v.LS_TYPE === "A") pay.push([v.DR_ACC_CODE, v.AMOUNT, "D", n1]);
    else {
      if (v.PROV_AMT > 0) pay.push([v.DR_ACC_CODE, v.PROV_AMT, "D", n1]);     // already provided
      if (v.EXP_AMT > 0) pay.push([v.EXP_ACC_CODE, v.EXP_AMT, "D", n1]);      // not yet provided → expense
    }
    if (v.ADV_ADJ > 0) pay.push([v.ADV_ACC_CODE, v.ADV_ADJ, "C", n1]);
    if (v.SAL_ADV_ADJ > 0) pay.push([v.SAL_ADV_AC, v.SAL_ADV_ADJ, "C", n1]);   // salary advance recovered
    if (v.NET_PAY > 0) pay.push([payCrAcc(v), v.NET_PAY, "C", n1]);
    if (v.LS_TYPE !== "A" && v.CLR_AMT > 0) {                                // provision a/c Dr balance cleared
      clr.push([v.EXP_ACC_CODE, v.CLR_AMT, "D", clrNarr]);
      clr.push([v.DR_ACC_CODE, v.CLR_AMT, "C", clrNarr]);
    }
    return { pay, clr, n2 };
  };

  const insertLines = async (db, tranType, no, dt, lines, n2) => {
    let sr = 0;
    for (const [acc, amt, dc, n1] of lines) {
      sr += 1;
      await qc(db,
        `INSERT INTO ${GL.table} (${GL.tranType}, ${GL.vchrNo}, ${GL.date}, ${GL.acc}, ${GL.amount}, ${GL.dbCr}, ${GL.narr1}, ${GL.narr2}, ${GL.srNo})
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [tranType, no, dt, acc, amt, dc, n1, n2, sr]);
    }
  };

  // a saved row as voucher values (numbers; vouchers saved before the split: all to provision)
  const normRow = (r) => {
    const v = { ...r };
    ["DAYS", "AMOUNT", "ADV_ADJ", "NET_PAY", "PROV_AMT", "EXP_AMT", "CLR_AMT", "SAL_ADV_ADJ"].forEach((k) => { v[k] = r[k] == null ? null : r2(r[k]); });
    if (v.LS_TYPE !== "A" && v.PROV_AMT == null) { v.PROV_AMT = v.AMOUNT; v.EXP_AMT = 0; }
    v.CLR_AMT = v.CLR_AMT || 0; v.ADV_ADJ = v.ADV_ADJ || 0; v.SAL_ADV_ADJ = v.SAL_ADV_ADJ || 0;
    return v;
  };

  const period = async (db) => {
    const p = await run(db, "SELECT DATE_FORMAT(START_DATE,'%Y-%m-%d') s, DATE_FORMAT(END_DATE,'%Y-%m-%d') e FROM ac_period LIMIT 1");
    return p[0] || null;
  };

  const COLS = ["LS_DT", "EMP_CODE", "LS_TYPE", "LEAVE_NO", "DAYS", "BASIC_SAL", "DAILY_RATE", "AMOUNT", "ADV_ADJ", "NET_PAY",
    "DR_ACC_CODE", "CR_ACC_CODE", "ADV_ACC_CODE", "PAY_REF", "NARRATION", "PROV_AMT", "EXP_AMT", "EXP_ACC_CODE", "CLR_AMT", "CHQ_DATE",
    "SAL_ADV_ADJ", "SAL_ADV_AC"];

  // ---------------------------------------------------------------- add
  router.post("/leave-sal-pay", async (req, res) => {
    const user = userOf(req);
    try {
      let no = null;
      for (let attempt = 0; attempt < 3 && !no; attempt++) {
        const v = readBody(req.body || {});
        try {
          no = await tx(async (db) => {
            await validate(db, v, null);
            const newNo = await nextNo(db, v.LS_DT);
            await qc(db,
              `INSERT INTO leave_sal_pay (LS_NO, ${COLS.join(", ")}, TRAN_TYPE, CREATED_BY) VALUES (?, ${COLS.map(() => "?").join(", ")}, ?, ?)`,
              [newNo, ...COLS.map((k) => v[k]), POST_GL ? LS_TRAN_TYPE : null, user]);
            return newNo;                                              // posted on approval (07-Dec-2026)
          });
        } catch (e) { if (e.code !== "ER_DUP_ENTRY") throw e; }      // number taken by another user — retry
      }
      if (!no) throw fail(409, "Could not allocate a voucher number, please save again");
      res.json({ ok: true, LS_NO: no, message: `Leave salary voucher ${no} saved — pending approval`, row: await rowOf(no) });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- edit
  router.put("/leave-sal-pay/:no", async (req, res) => {
    const no = String(req.params.no).trim().toUpperCase();
    try {
      await tx(async (db) => {
        const cur = (await qc(db, "SELECT * FROM leave_sal_pay WHERE LS_NO = ? FOR UPDATE", [no]))[0];
        if (!cur) throw fail(404, `Leave salary voucher ${no} not found`);
        if (cur.APPR_STATUS === "Y") throw fail(409, `Voucher ${no} is approved (PV ${cur.PV_NO || "—"}) — revoke the approval before changing it`);
        const v = readBody(req.body || {});
        await validate(db, v, cur);
        await qc(db, `UPDATE leave_sal_pay SET ${COLS.map((k) => `${k} = ?`).join(", ")}, MODIFIED_BY = ? WHERE LS_NO = ?`,
          [...COLS.map((k) => v[k]), userOf(req), no]);
        await unpost(db, no);                                          // a posting from before approvals existed
      });
      res.json({ ok: true, LS_NO: no, message: `Leave salary voucher ${no} saved — pending approval`, row: await rowOf(no) });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- delete
  router.delete("/leave-sal-pay/:no", async (req, res) => {
    const no = String(req.params.no).trim().toUpperCase();
    try {
      await tx(async (db) => {
        const cur = (await qc(db, "SELECT * FROM leave_sal_pay WHERE LS_NO = ? FOR UPDATE", [no]))[0];
        if (!cur) throw fail(404, `Leave salary voucher ${no} not found`);
        if (cur.APPR_STATUS === "Y") throw fail(409, `Voucher ${no} is approved (PV ${cur.PV_NO || "—"}) — revoke the approval before deleting it`);
        if (cur.LS_TYPE === "A") {
          const c = await ctxOf(cur.EMP_CODE, todayYmd(), no, db);
          if (c.openAdvance < -0.001) throw fail(400, "This advance is already adjusted on leave salary vouchers — delete or change those first");
        }
        await qc(db, "DELETE FROM leave_sal_pay WHERE LS_NO = ?", [no]);
        await unpost(db, no);
      });
      res.json({ ok: true, message: `Leave salary voucher ${no} deleted` });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- approve: clearance JV + Payment Voucher
  router.post("/leave-sal-pay/:no/approve", async (req, res) => {
    const no = String(req.params.no).trim().toUpperCase();
    const user = userOf(req);
    try {
      if (!(await canApprove(req, run))) throw fail(403, "You have no right to approve leave salary payments (User Rights)");
      let out = null;
      for (let attempt = 0; attempt < 3 && !out; attempt++) {
        try {
          out = await tx(async (db) => {
            const cur = (await qc(db,
              `SELECT *, DATE_FORMAT(LS_DT,'%Y-%m-%d') AS LS_DT_S, DATE_FORMAT(CHQ_DATE,'%Y-%m-%d') AS CHQ_DATE_S
                 FROM leave_sal_pay WHERE LS_NO = ? FOR UPDATE`, [no]))[0];
            if (!cur) throw fail(404, `Leave salary voucher ${no} not found`);
            if (cur.APPR_STATUS === "Y") throw fail(409, `Voucher ${no} is already approved (PV ${cur.PV_NO || "—"})`);
            // re-checked against the books as they are now (provision balance may have moved since the save)
            const v = readBody({ ...cur, LS_DT: cur.LS_DT_S, CHQ_DATE: cur.CHQ_DATE_S });
            const c = await validate(db, v, cur);
            v.LS_NO = no;
            await qc(db, `UPDATE leave_sal_pay SET DR_ACC_CODE = ?, PROV_AMT = ?, EXP_AMT = ?, EXP_ACC_CODE = ?, CLR_AMT = ?,
                                 SAL_ADV_ADJ = ?, SAL_ADV_AC = ?, NET_PAY = ? WHERE LS_NO = ?`,
              [v.DR_ACC_CODE, v.PROV_AMT, v.EXP_AMT, v.EXP_ACC_CODE, v.CLR_AMT, v.SAL_ADV_ADJ, v.SAL_ADV_AC, v.NET_PAY, no]);
            await unpost(db, no);                                      // a posting from before approvals existed
            const w = await narrWidths(db);
            const e = entryOf(v, c.emp.EMP_NAME, w);
            const per = await period(db);

            // 1. clearance — dated on the last leave salary paid date
            let clrNo = null; let clrDt = null;
            if (e.clr.length) {
              clrNo = `${no}-1`;
              if (clrNo.length > 10) throw fail(400, `Clearance voucher no ${clrNo} is longer than 10 characters — renumber ${no} as LSyy-nnn`);
              clrDt = isYmd(c.ledger.start) ? c.ledger.start : v.LS_DT;
              if (per && clrDt < per.s) clrDt = per.s;                 // not before the accounting period
              if (clrDt > v.LS_DT) clrDt = v.LS_DT;
              await qc(db, `DELETE FROM ${GL.table} WHERE ${GL.tranType} = ? AND ${GL.vchrNo} = ?`, [LS_TRAN_TYPE, clrNo]);
              await insertLines(db, LS_TRAN_TYPE, clrNo, clrDt, e.clr, e.n2);
            }

            // 2. payment — a normal Payment Voucher on the voucher date
            let pvNo = null;
            const kind = chqKind(v);
            if (v.NET_PAY > 0) {
              pvNo = await nextPvNo(db);
              const crAc = payCrAcc(v);
              const crHead = (await qc(db, "SELECT AC_HEAD FROM ac_list WHERE AC_CODE = ?", [crAc]))[0]?.AC_HEAD || null;
              const cut30 = (x) => { const t = String(x ?? "").trim().slice(0, 30); return t || null; };
              const firstDr = e.pay.find((l) => l[2] === "D");
              await qc(db,
                `INSERT INTO vouchers
                   (TRAN_TYPE, VCHR_NO, DATTE, CUST_CODE, ACC_CODE, ACC_CODE2, AMOUNT2, CUR_CODE, CONV_RATE,
                    NARRATION1, PAID_TO, BANK_NAME, NARRATION2, AMOUNT_FRGN, AMOUNT, VCHR_TYPE, REF_NO, USERNAME, CREATED_BY)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [PV_TYPE, pvNo, v.LS_DT, crAc, firstDr ? firstDr[0] : v.DR_ACC_CODE, null, null, "01", 1,
                  String(c.emp.EMP_NAME || "").slice(0, 100), String(c.emp.EMP_NAME || "").slice(0, 100), cut30(crHead),
                  cut30(v.NARRATION || `${TYPE_TXT[v.LS_TYPE]} ${no}`), v.NET_PAY, v.NET_PAY, "M", no, user, user]);
              await insertLines(db, PV_TYPE, pvNo, v.LS_DT, e.pay, e.n2);
              if (kind === "PDC") {
                await qc(db,
                  `INSERT INTO pdc_isu (TRAN_TYPE, VCHR_NO, VCHR_DATE, CHQ_NO, CHQ_DATE, PDC_CODE, SUP_CODE, CHQ_BANK, AMOUNT, NARRATION, MAIN_SR_NO)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
                  [PV_TYPE, pvNo, v.LS_DT, v.PAY_REF, v.CHQ_DATE, PDC_PAYABLE, v.DR_ACC_CODE, v.CR_ACC_CODE, v.NET_PAY,
                    String(c.emp.EMP_NAME || "").slice(0, 100), 1]);
              } else if (kind === "CUR") {
                await qc(db,
                  `INSERT INTO current_chq (TRAN_TYPE, VCHR_NO, VCHR_DATE, CHQ_NO, CHQ_DATE, CHQ_BANK, PDC_CODE, SUP_CODE, AMOUNT, NARRATION, REALISED, MAIN_SR_NO)
                   VALUES (?,?,?,?,?,?,?,?,?,?,'N',?)`,
                  [PV_TYPE, pvNo, v.LS_DT, v.PAY_REF, v.CHQ_DATE, v.CR_ACC_CODE, v.CR_ACC_CODE, v.DR_ACC_CODE, v.NET_PAY,
                    String(c.emp.EMP_NAME || "").slice(0, 100), 1]);
              }
            } else if (e.pay.length) {
              // nothing paid out (advance adjusted in full): the entry stays under the leave salary voucher no
              await insertLines(db, LS_TRAN_TYPE, no, v.LS_DT, e.pay, e.n2);
            }

            await qc(db,
              `UPDATE leave_sal_pay SET APPR_STATUS = 'Y', APPR_BY = ?, APPR_DT = NOW(), PV_NO = ?, CLR_VCHR = ?, CLR_DT = ?
                WHERE LS_NO = ?`, [user, pvNo, clrNo, clrDt, no]);
            return { pvNo, clrNo, clrDt, kind };
          });
        } catch (e) { if (e.code !== "ER_DUP_ENTRY") throw e; }       // PV no taken by another user — retry
      }
      if (!out) throw fail(409, "Could not allocate a Payment Voucher number, please approve again");
      const parts = [
        out.pvNo ? `Payment Voucher ${out.pvNo}${out.kind === "PDC" ? " (PDC)" : out.kind === "CUR" ? " (current cheque)" : ""}` : null,
        out.clrNo ? `clearance ${out.clrNo} dated ${dmy(out.clrDt)}` : null,
      ].filter(Boolean);
      res.json({ ok: true, LS_NO: no, PV_NO: out.pvNo, CLR_VCHR: out.clrNo,
        message: `Voucher ${no} approved — ${parts.join(" and ") || "posted"}`, row: await rowOf(no) });
    } catch (e) { send(res, e); }
  });

  // ---------------------------------------------------------------- revoke approval
  router.post("/leave-sal-pay/:no/revoke", async (req, res) => {
    const no = String(req.params.no).trim().toUpperCase();
    try {
      if (!(await canApprove(req, run))) throw fail(403, "You have no right to revoke leave salary approvals (User Rights)");
      const out = await tx(async (db) => {
        const cur = (await qc(db,
          `SELECT LS_NO, APPR_STATUS, PV_NO, CLR_VCHR, DATE_FORMAT(LS_DT,'%Y-%m-%d') AS D, DATE_FORMAT(CLR_DT,'%Y-%m-%d') AS CD
             FROM leave_sal_pay WHERE LS_NO = ? FOR UPDATE`, [no]))[0];
        if (!cur) throw fail(404, `Leave salary voucher ${no} not found`);
        if (cur.APPR_STATUS !== "Y") throw fail(409, `Voucher ${no} is not approved`);
        const per = await period(db);
        for (const d of [cur.D, cur.CD].filter(Boolean)) {
          if (per && (d < per.s || d > per.e)) throw fail(400, `${dmy(d)} is outside the accounting period ${dmy(per.s)} – ${dmy(per.e)} — the approval cannot be revoked`);
        }
        if (cur.PV_NO) {
          const pdc = await qc(db, "SELECT CHQ_NO, REALISED, JV_NO_RLZ FROM pdc_isu WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [PV_TYPE, cur.PV_NO]);
          const cc = await qc(db, "SELECT CHQ_NO, REALISED, JV_NO_RLZ FROM current_chq WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [PV_TYPE, cur.PV_NO]);
          const done = [...pdc, ...cc].find((x) => x.REALISED === "Y" || x.JV_NO_RLZ);
          if (done) throw fail(409, `Cheque ${done.CHQ_NO} of PV ${cur.PV_NO} is already realised${done.JV_NO_RLZ ? ` (JV ${done.JV_NO_RLZ})` : ""} — reverse that first`);
          await qc(db, "DELETE FROM pdc_isu WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [PV_TYPE, cur.PV_NO]);
          await qc(db, "DELETE FROM current_chq WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [PV_TYPE, cur.PV_NO]);
          // the last PV is deleted; an earlier one is CANCELLED (amounts 0, CAN_CEL = 'Y') so the PV series keeps no gap
          const mx = await qc(db, "SELECT MAX(CAST(VCHR_NO AS UNSIGNED)) AS n FROM vouchers WHERE TRAN_TYPE = ? FOR UPDATE", [PV_TYPE]);
          const isLast = Number(mx[0]?.n) === Number(cur.PV_NO);
          if (isLast) {
            await qc(db, `DELETE FROM ${GL.table} WHERE ${GL.tranType} = ? AND ${GL.vchrNo} = ?`, [PV_TYPE, cur.PV_NO]);
            await qc(db, "DELETE FROM vouchers WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [PV_TYPE, cur.PV_NO]);
          } else {
            const w = await narrWidths(db);
            const note = `CANCELLED - ${no} approval revoked`;
            await qc(db, `UPDATE ${GL.table} SET ${GL.amount} = 0, ${GL.narr2} = ? WHERE ${GL.tranType} = ? AND ${GL.vchrNo} = ?`,
              [note.slice(0, w.n2), PV_TYPE, cur.PV_NO]);
            await qc(db,
              `UPDATE vouchers SET AMOUNT = 0, AMOUNT_FRGN = 0, AMOUNT2 = NULL, CAN_CEL = 'Y', NARRATION2 = ?
                WHERE TRAN_TYPE = ? AND VCHR_NO = ?`, [note.slice(0, 30), PV_TYPE, cur.PV_NO]);
          }
          cur.PV_DONE = isLast ? "deleted" : "cancelled";
        }
        if (cur.CLR_VCHR) await qc(db, `DELETE FROM ${GL.table} WHERE ${GL.tranType} = ? AND ${GL.vchrNo} = ?`, [LS_TRAN_TYPE, cur.CLR_VCHR]);
        await unpost(db, no);
        await qc(db,
          `UPDATE leave_sal_pay SET APPR_STATUS = 'N', APPR_BY = NULL, APPR_DT = NULL, PV_NO = NULL, CLR_VCHR = NULL, CLR_DT = NULL,
                  MODIFIED_BY = ? WHERE LS_NO = ?`, [userOf(req), no]);
        return cur;
      });
      const parts = [out.PV_NO ? `PV ${out.PV_NO} ${out.PV_DONE}` : null, out.CLR_VCHR ? `${out.CLR_VCHR} deleted` : null].filter(Boolean);
      res.json({ ok: true, message: `Approval of ${no} revoked${parts.length ? ` — ${parts.join(", ")}` : ""}; voucher is pending again`,
        row: await rowOf(no) });
    } catch (e) { send(res, e); }
  });

  return router;
};
