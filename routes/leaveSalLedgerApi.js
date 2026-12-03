// routes/leaveSalLedgerApi.js — Leave Salary Ledger (view / print only)  29-Nov-2026, 02-Dec-2026 (30/365 × days, basic ÷ 30), 03-Dec-2026 (shared with LeaveSalPay)
// Register in HayatDb.js:  app.use("/api", require("./routes/leaveSalLedgerApi")(connection));
//
//   GET /api/ls-ledger/emps                          employees + their 236-001… provision account
//   GET /api/ls-ledger/:emp?from=yyyy-mm-dd&to=…     the ledger
//
// Rules (Nov 2026):
//   Start (03-Dec-2026) from the employee's own provision account in the G/L (236-001…, acc_mst.REF_NO = emp code):
//              the last payment (Dr) in tran_acc on or before the To date — not a Leave Salary Payment voucher
//              (TRAN_TYPE 16, those are payments in this ledger) — with the account's balance on that date as opening.
//              No Dr in the G/L → hr_mst.LAST_LEAVE_SAL_DT with hr_mst.LEAVE_SAL_UNPAID as opening;
//              blank → date of joining, nil opening (same rule as EosbProv)
//   Provided   per month: LEAVE_DAYS_PA / 365 × paid (calendar) days in the month  (02-Dec-2026, was LEAVE_DAYS_PA / 12
//              pro-rated) — ties to the client's audit schedule: days since paid date / 365 × salary
//              (approved unpaid leave — leave_type_mst.PAY_FLAG = 'N' — earns nothing), at the month's rate
//   Rate       basic ÷ 30 (02-Dec-2026, was basic × 12 / 365) — 30 leave days = one month's basic; basic of the month from approved salary
//              revisions (sal_rev_hdr / sal_rev_dtl ITEM_TYPE 'B', from APPLY_FROM), else payroll_mst
//   Revaluation  when basic changes: balance days × (new rate − old rate), so the balance is always
//              balance days × current rate
//   Restated (01-Dec-2026)  provision is retrospective up to the last leave salary payment:
//              every monthly provision after the last L/E payment (or after Last Leave Sal. Paid On)
//              is shown at the latest basic in force on the To date. The balance brought into that
//              window (opening / left after the last payment) is revalued once, on the first revision
//              date in the window. Rows up to the last payment keep the rate of their time.
//   Paid (Dr)  leave_sal_pay L (leave salary, gross AMOUNT) and E (encashment)
//   Advance    leave_sal_pay A — memo column only, balance not touched
//   Posted     provision rows up to the as-on date of the employee's last posted EosbProv leave salary run
//   G/L check  balance of the employee's own 236-001… account (acc_mst.REF_NO = emp code) in tran_acc,
//              against ledger balance less what is provided but not yet posted
const express = require("express");

const LS_PROV_PREFIX = "236-001";
const LS_PAY_TRAN_TYPE = "16";   // Leave Salary Payment vouchers (routes/leaveSalPayApi.js) — shown as payments, not as the opening

const isIso = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const r2 = (v) => Math.round((n(v) + Number.EPSILON) * 100) / 100;
const r4 = (v) => Math.round((n(v) + Number.EPSILON) * 10000) / 10000;
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const D = (col, alias) => `DATE_FORMAT(${col}, '%Y-%m-%d') AS ${alias || col.split(".").pop()}`;

// ---- dates as yyyy-mm-dd strings (UTC, no time-zone drift)
const toD = (iso) => new Date(`${iso}T00:00:00Z`);
const toIso = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, k) => { const d = toD(iso); d.setUTCDate(d.getUTCDate() + k); return toIso(d); };
const monthStart = (iso) => `${iso.slice(0, 8)}01`;
const monthEnd = (iso) => { const d = toD(monthStart(iso)); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return toIso(d); };
const nextMonth = (iso) => addDays(monthEnd(iso), 1);
const dayCount = (a, b) => Math.round((toD(b) - toD(a)) / 86400000) + 1; // inclusive
const overlap = (a1, b1, a2, b2) => { const a = a1 > a2 ? a1 : a2; const b = b1 < b2 ? b1 : b2; return a <= b ? dayCount(a, b) : 0; };
const monName = (iso) => ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(iso.slice(5, 7)) - 1] + "-" + iso.slice(2, 4);
const today = () => toIso(new Date());

// basic ÷ 30, kept to 4 decimals so e.g. 1600 → 53.3333 (not 53.33) and a full year comes to exactly one month's basic
const RATE_DIV = 30;
const rateOf = (basic) => r4(n(basic) / RATE_DIV);

/**
 * The ledger engine — pure, so it can be checked without a database.
 * emp: { APPT_DT, EXIT_DT, LAST_LEAVE_SAL_DT, LEAVE_SAL_UNPAID, LEAVE_DAYS_PA, BASIC_SAL }
 * revs: approved basic revisions [{ APPLY_FROM, REV_NO, OLD_AMT, NEW_AMT }] sorted by APPLY_FROM
 * unpaid: unpaid leave ranges [{ LEAVE_NO, from, to }]
 * pays: leave_sal_pay rows [{ LS_NO, LS_TYPE, LS_DT, LEAVE_NO, DAYS, DAILY_RATE, AMOUNT, ADV_ADJ, DR_ACC_CODE }]
 * runs: posted leave salary runs of the employee [{ PROV_NO, AS_ON_DT, VCHR_NO }] sorted by AS_ON_DT
 */
function buildLedger({ emp, revs, unpaid, pays, runs, to, lsAc, restate = true }) {
  const warnings = [];
  const lsPaid = isIso(emp.LAST_LEAVE_SAL_DT) && (!emp.APPT_DT || emp.LAST_LEAVE_SAL_DT >= emp.APPT_DT)
    ? emp.LAST_LEAVE_SAL_DT : null;
  const start = lsPaid || emp.APPT_DT;
  if (!isIso(start)) throw Object.assign(new Error("The employee has no date of joining — set it in the Employee Master"), { status: 400 });
  const accrFrom = lsPaid ? addDays(lsPaid, 1) : start;           // paid up to LAST_LEAVE_SAL_DT → earns from the next day
  const end = isIso(emp.EXIT_DT) && emp.EXIT_DT < to ? emp.EXIT_DT : to;
  const daysPa = n(emp.LEAVE_DAYS_PA) || 30;
  const opening = lsPaid ? r2(emp.LEAVE_SAL_UNPAID) : 0;

  // basic in force on a date: last approved revision applied by then, else the old basic of the first one, else the master
  const basicOn = (iso) => {
    let b = null;
    for (const r of revs) if (r.APPLY_FROM <= iso) b = n(r.NEW_AMT);
    if (b != null) return b;
    return revs.length ? n(revs[0].OLD_AMT) : n(emp.BASIC_SAL);
  };

  // ---- events, then one pass in date order
  // order on the same date: revaluation (1st of month) → month-end provision → payments
  // (03-Dec-2026: payments after the provision, so a voucher dated on the ledger end date settles the balance
  //  including that month's provision — it is worked out as on that date by the Leave Salary Payment screen)
  const ev = [];
  for (const r of revs) {
    if (r.APPLY_FROM > accrFrom && r.APPLY_FROM <= end) ev.push({ date: r.APPLY_FROM, ord: 0, type: "R", rev: r });
  }
  for (const p of pays) {
    if (p.LS_DT < start || (lsPaid && p.LS_DT <= lsPaid) || p.LS_DT > to) continue;
    ev.push({ date: p.LS_DT, ord: 3, type: "P", pay: p });
  }
  if (accrFrom <= end) {
    for (let m = monthStart(accrFrom); m <= end; m = nextMonth(m)) {
      const s = m < accrFrom ? accrFrom : m;
      const me = monthEnd(m);
      const e = me > end ? end : me;
      if (s > e) continue;
      const cal = dayCount(s, e);
      const off = unpaid.reduce((t, u) => t + overlap(s, e, u.from, u.to), 0);
      const offLeaves = unpaid.filter((u) => overlap(s, e, u.from, u.to) > 0).map((u) => u.LEAVE_NO);
      const earned = r4((daysPa / 365) * Math.max(cal - off, 0));   // was (daysPa / 12) × paid days / days in month
      ev.push({ date: e, ord: 2, type: "A", m, s, e, cal, off, offLeaves, earned, full: s === m && e === me });
    }
  }
  ev.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.ord - b.ord));

  // restate window: everything after the last leave salary / encashment payment (advances don't count)
  let lastPayIdx = -1;
  ev.forEach((x, i) => { if (x.type === "P" && x.pay.LS_TYPE !== "A") lastPayIdx = i; });
  const finalBasic = basicOn(end >= start ? end : start);
  const finalRate = rateOf(finalBasic);
  let carried = null;          // { days, amt } balance brought into the window
  let carriedDone = false;     // carried balance revalued once

  let basic = basicOn(accrFrom <= end ? accrFrom : start);
  let rate = rateOf(basic);
  let balAmt = opening;
  let balDays = rate > 0 ? r4(opening / rate) : 0;
  if (opening && !(rate > 0)) warnings.push("No basic salary on the start date — opening days cannot be worked out");

  const rows = [{
    date: start, kind: "O",
    particulars: !lsPaid ? `Opening — joined ${dmy(start)}`
      : emp.OPEN_SRC === "GL" ? `Opening — provision a/c balance after the last payment on ${dmy(lsPaid)}`
      : `Opening — leave salary unpaid on last paid date ${dmy(lsPaid)}`,
    ref: lsPaid ? emp.OPEN_REF || "Employee Master" : "", basic, rate, days: balDays, provided: opening || null, paid: null, advance: null,
    balDays, balance: balAmt,
  }];

  ev.forEach((x, i) => {
    const inWin = restate && i > lastPayIdx;
    if (inWin && !carried) carried = { days: balDays, amt: balAmt };

    if (x.type === "R" && inWin) {
      // memo line on the date the basic actually changed (no amount — the provisions carry it)
      const ob = n(x.rev.OLD_AMT), nb = n(x.rev.NEW_AMT);
      const since = lastPayIdx >= 0 ? `after the payment of ${dmy(ev[lastPayIdx].date)}` : `from ${dmy(accrFrom)}`;
      rows.push({
        date: x.date, kind: "B", rev: x.rev.REV_NO,
        particulars: `Basic revised ${ob.toFixed(2)} → ${nb.toFixed(2)} w.e.f. ${dmy(x.date)} (rate ${rateOf(ob).toFixed(2)} → ${rateOf(nb).toFixed(2)})`
          + ` — provisions ${since} shown at ${finalRate.toFixed(2)}`,
        ref: x.rev.REV_NO, basic: nb, rate: rateOf(nb), days: null, provided: null, paid: null, advance: null, balDays, balance: balAmt,
      });
      // provisions in the window are already at the latest rate — only the balance brought in is revalued
      if (carriedDone) return;
      carriedDone = true;
      const oldBasic = basic;
      basic = finalBasic; rate = finalRate;
      const target = r2(carried.days * finalRate);
      const adj = r2(target - carried.amt);
      if (!adj) return;
      balAmt = r2(balAmt + adj);
      const refs = revs.filter((r) => r.APPLY_FROM >= x.date && r.APPLY_FROM <= end).map((r) => r.REV_NO);
      rows.push({
        date: x.date, kind: "R", rev: x.rev.REV_NO,
        particulars: `Revaluation — basic ${n(oldBasic).toFixed(2)} → ${finalBasic.toFixed(2)} on ${r2(carried.days)} days brought forward`,
        ref: refs.join(", "), basic, rate, days: null, provided: adj, paid: null, advance: null, balDays, balance: balAmt,
      });
      return;
    }

    if (x.type === "A" && inWin) {
      const tb = basicOn(x.s);
      const tr = rateOf(tb);                                     // rate of its time, for reference
      const amt = r2(x.earned * finalRate);
      balDays = r4(balDays + x.earned);
      balAmt = r2(balAmt + amt);
      const part = x.full ? `Provision ${monName(x.m)}` : `Provision ${monName(x.m)} (${dmy(x.s).slice(0, 5)}–${dmy(x.e).slice(0, 5)})`;
      const row = {
        date: x.date, kind: "A",
        particulars: x.off ? `${part} · ${x.off} day${x.off > 1 ? "s" : ""} unpaid leave` : part,
        ref: x.offLeaves.join(", "), basic: finalBasic, rate: finalRate, days: x.earned, provided: amt, paid: null, advance: null,
        balDays, balance: balAmt, unpaidDays: x.off || 0,
      };
      if (tr !== finalRate) Object.assign(row, { restated: true, origBasic: tb, origRate: tr, origProvided: r2(x.earned * tr) });
      rows.push(row);
      return;
    }

    if (x.type === "R") {
      const nb = n(x.rev.NEW_AMT);
      const nr = rateOf(nb);
      if (nr === rate) { basic = nb; return; }
      const target = r2(balDays * nr);
      const adj = r2(target - balAmt);
      basic = nb; rate = nr; balAmt = target;
      rows.push({
        date: x.date, kind: "R", rev: x.rev.REV_NO,
        particulars: `Revaluation — basic ${n(x.rev.OLD_AMT).toFixed(2)} → ${nb.toFixed(2)} w.e.f. ${dmy(x.date)} on ${r2(balDays)} days`,
        ref: x.rev.REV_NO, basic, rate, days: null, provided: adj, paid: null, advance: null, balDays, balance: balAmt,
      });
    } else if (x.type === "A") {
      const b = basicOn(x.s);
      if (b !== basic) { basic = b; rate = rateOf(b); }          // a basic change not caught as a revision event
      const amt = r2(x.earned * rate);
      balDays = r4(balDays + x.earned);
      balAmt = r2(balAmt + amt);
      const part = x.full ? `Provision ${monName(x.m)}` : `Provision ${monName(x.m)} (${dmy(x.s).slice(0, 5)}–${dmy(x.e).slice(0, 5)})`;
      rows.push({
        date: x.date, kind: "A",
        particulars: x.off ? `${part} · ${x.off} day${x.off > 1 ? "s" : ""} unpaid leave` : part,
        ref: x.offLeaves.join(", "), basic, rate, days: x.earned, provided: amt, paid: null, advance: null,
        balDays, balance: balAmt, unpaidDays: x.off || 0,
      });
    } else {
      const p = x.pay;
      if (p.LS_TYPE === "A") {
        rows.push({
          date: x.date, kind: "V", particulars: "Advance against leave (memo — balance not changed)",
          ref: p.LS_NO, basic: null, rate: null, days: null, provided: null, paid: null, advance: r2(p.AMOUNT),
          balDays, balance: balAmt,
        });
        return;
      }
      const days = n(p.DAYS);
      balDays = r4(balDays - days);
      balAmt = r2(balAmt - n(p.AMOUNT));
      const otherAc = lsAc && p.DR_ACC_CODE && p.DR_ACC_CODE !== lsAc;
      rows.push({
        date: x.date, kind: "P",
        particulars: (p.LS_TYPE === "E" ? "Leave encashment" : `Leave salary paid${p.LEAVE_NO ? " · " + p.LEAVE_NO : ""}`)
          + (n(p.ADV_ADJ) > 0 ? ` · advance adjusted ${r2(p.ADV_ADJ).toFixed(2)}` : ""),
        ref: p.LS_NO, basic: null, rate: r2(p.DAILY_RATE), days: -days, provided: null, paid: r2(p.AMOUNT), advance: null,
        balDays, balance: balAmt, drAc: p.DR_ACC_CODE || "", otherAc: !!otherAc,
      });
    }
  });
  if (restate && ev.length > lastPayIdx + 1) { basic = finalBasic; rate = finalRate; }

  // posted: provision / revaluation rows up to the as-on date of a posted run
  const lastRun = runs.length ? runs[runs.length - 1] : null;
  for (const r of rows) {
    if (r.kind !== "A" && r.kind !== "R") continue;
    const run = runs.find((x) => x.AS_ON_DT >= r.date);
    // * = posted at the rate of its time; the top-up to the latest basic is still to be posted
    r.posted = run ? `LSAL-${run.PROV_NO}${r.restated ? "*" : ""}` : "";
  }
  if (rate > 0 && Math.abs(r2(balDays * rate) - balAmt) > 1) {
    warnings.push(`Balance ${balAmt.toFixed(2)} differs from ${r2(balDays)} days × ${rate.toFixed(2)} — a voucher was paid at a rate other than the current basic`);
  }
  // basic revisions in force up to the To date, for the profile card
  const revisions = revs.filter((r) => r.APPLY_FROM <= end).map((r) => ({
    revNo: r.REV_NO, from: r.APPLY_FROM, oldBasic: n(r.OLD_AMT), newBasic: n(r.NEW_AMT),
  }));
  return { start, accrFrom, end, daysPa, opening, rows, rate, basic, lastRun, warnings, lsPaid, revisions };
}

/** rows from `from` on, with everything earlier folded into a brought-forward line */
function cutFrom(rows, from) {
  if (!isIso(from) || !rows.length || from <= rows[0].date) return rows;
  const before = rows.filter((r) => r.date < from);
  const after = rows.filter((r) => r.date >= from);
  const last = before[before.length - 1];
  return [{
    date: from, kind: "O", particulars: `Balance brought forward on ${dmy(from)}`, ref: "",
    basic: last.basic ?? null, rate: last.rate ?? null, days: last.balDays, provided: last.balance, paid: null, advance: null,
    balDays: last.balDays, balance: last.balance,
  }, ...after];
}

/**
 * Everything buildLedger needs for one employee — shared with routes/leaveSalPayApi.js (03-Dec-2026),
 * so the payment voucher settles exactly the balance the ledger shows.
 * query(sql, params) must resolve to the rows array.  excl = a leave_sal_pay voucher to leave out (being edited).
 */
async function loadLedgerInput(query, code, excl = "", to = null) {
  const [emp] = await query(
    `SELECT e.EMP_CODE, e.EMP_NAME, e.EMP_CATG, c.catg_name AS CATG_NAME, e.EMP_STATUS,
            ${D("e.APPT_DT")}, ${D("e.EXIT_DT")},
            COALESCE(h.LEAVE_DAYS_PA, 30) AS LEAVE_DAYS_PA, ${D("h.LAST_LEAVE_SAL_DT")},
            COALESCE(h.LEAVE_SAL_UNPAID, 0) AS LEAVE_SAL_UNPAID, COALESCE(p.BASIC_SAL, 0) AS BASIC_SAL
       FROM emp_mst e
       LEFT JOIN emp_catg_mst c ON c.catg_code = e.EMP_CATG
       LEFT JOIN hr_mst h       ON h.EMP_CODE = e.EMP_CODE
       LEFT JOIN payroll_mst p  ON p.EMP_CODE = e.EMP_CODE
      WHERE e.EMP_CODE = ?`,
    [code]
  );
  if (!emp) throw Object.assign(new Error(`Employee ${code} not found`), { status: 404 });

  const [ac] = await query(
    "SELECT ACC_CODE, ACC_HEAD FROM acc_mst WHERE REF_NO = ? AND ACC_CODE LIKE CONCAT(?, '%') ORDER BY ACC_CODE LIMIT 1",
    [code, LS_PROV_PREFIX]
  );
  const lsAc = ac ? String(ac.ACC_CODE).trim() : "";

  // opening from the G/L: the last payment (Dr) in the provision account up to the To date, and the balance on that day
  emp.OPEN_SRC = isIso(emp.LAST_LEAVE_SAL_DT) ? "EM" : "";
  if (lsAc) {
    const upTo = isIso(to) ? to : today();
    const [lp] = await query(
      `SELECT ${D("DATTE", "DT")}, TRAN_TYPE, VCHR_NO
         FROM tran_acc
        WHERE ACC_CODE = ? AND DB_CR = 'D' AND TRAN_TYPE <> ? AND DATTE <= ?
        ORDER BY DATTE DESC, srno_row_id DESC LIMIT 1`,
      [lsAc, LS_PAY_TRAN_TYPE, upTo]
    );
    if (lp && isIso(lp.DT) && (!emp.APPT_DT || lp.DT >= emp.APPT_DT)) {
      const [b] = await query(
        `SELECT COALESCE(SUM(CASE WHEN DB_CR = 'C' THEN AMOUNT ELSE -AMOUNT END), 0) AS BAL
           FROM tran_acc WHERE ACC_CODE = ? AND DATTE <= ?`,
        [lsAc, lp.DT]
      );
      emp.LAST_LEAVE_SAL_DT = lp.DT;
      emp.LEAVE_SAL_UNPAID = r2(b.BAL);
      emp.OPEN_SRC = "GL";
      emp.OPEN_REF = `${String(lp.TRAN_TYPE ?? "").trim()}/${String(lp.VCHR_NO ?? "").trim()}`;
    }
  }

  const revs = await query(
    `SELECT h.REV_NO, ${D("h.APPLY_FROM")}, d.OLD_AMT, d.NEW_AMT
       FROM sal_rev_hdr h JOIN sal_rev_dtl d ON d.REV_NO = h.REV_NO AND d.ITEM_TYPE = 'B'
      WHERE h.EMP_CODE = ? AND h.STATUS = 'A'
      ORDER BY h.APPLY_FROM, h.REV_NO`,
    [code]
  );

  // approved / resumed leave that is unpaid (leave_type_mst.PAY_FLAG = 'N'); resumed → ends the day before resuming
  let unpaid = [];
  const warn = [];
  try {
    const lv = await query(
      `SELECT a.LEAVE_NO, a.STATUS, ${D("a.FROM_DT")}, ${D("a.TO_DT")}, ${D("a.RESUME_DT")}
         FROM leave_appl a JOIN leave_type_mst lt ON lt.LEAVE_TYPE = a.LEAVE_TYPE
        WHERE a.EMP_CODE = ? AND a.STATUS IN ('A','S') AND lt.PAY_FLAG = 'N'`,
      [code]
    );
    unpaid = lv
      .map((l) => ({
        LEAVE_NO: l.LEAVE_NO, from: l.FROM_DT,
        to: l.STATUS === "S" && isIso(l.RESUME_DT) ? addDays(l.RESUME_DT, -1) : l.TO_DT,
      }))
      .filter((u) => isIso(u.from) && isIso(u.to) && u.from <= u.to);
  } catch (e) {
    if (e.code !== "ER_BAD_FIELD_ERROR") throw e;
    warn.push("leave_type_mst has no PAY_FLAG column — unpaid leave is not deducted from the provision");
  }

  const pays = await query(
    `SELECT LS_NO, LS_TYPE, ${D("LS_DT")}, LEAVE_NO, DAYS, DAILY_RATE, AMOUNT, ADV_ADJ, DR_ACC_CODE
       FROM leave_sal_pay WHERE EMP_CODE = ? AND LS_NO <> ? ORDER BY LS_DT, LS_NO`,
    [code, excl || ""]
  );

  const runs = await query(
    `SELECT h.PROV_NO, ${D("h.AS_ON_DT")}, h.TRAN_TYPE, h.VCHR_NO, d.CLOSING
       FROM eosb_prov_dtl d
       JOIN eosb_prov_hdr h ON h.PROV_TYPE = d.PROV_TYPE AND h.PROV_NO = d.PROV_NO
      WHERE h.PROV_TYPE = 'L' AND h.STATUS = 'P' AND d.EMP_CODE = ?
      ORDER BY h.AS_ON_DT, h.PROV_NO`,
    [code]
  );

  return { emp, ac, lsAc, revs, unpaid, pays, runs, warn };
}

/** the ledger balance of one employee as on a date (used by the Leave Salary Payment voucher) */
async function ledgerAsOn(query, code, to, excl = "") {
  const I = await loadLedgerInput(query, code, excl, to);
  const L = buildLedger({ ...I, to });
  const last = L.rows[L.rows.length - 1];
  const body = L.rows.filter((r) => r.kind !== "O");
  const sum = (k, kinds) => r2(body.filter((r) => kinds.includes(r.kind)).reduce((t, r) => t + n(r[k]), 0));
  return {
    emp: I.emp, lsAc: I.lsAc, lsAcHead: I.ac ? I.ac.ACC_HEAD || "" : "",
    start: L.start, openSrc: I.emp.OPEN_SRC, openRef: I.emp.OPEN_REF || "", to, basic: L.basic, rate: L.rate, daysPa: L.daysPa,
    opening: r2(L.opening), provided: sum("provided", ["A", "R"]), paid: sum("paid", ["P"]),
    balance: r2(last.balance), balDays: r4(last.balDays),
    warnings: [...I.warn, ...L.warnings],
  };
}

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const fail = (res, code, message) => res.status(code).json({ success: false, message });
  const query = async (sql, params) => (await db.query(sql, params))[0];

  // ---------- employee list ----------
  router.get("/ls-ledger/emps", async (req, res) => {
    try {
      const [rows] = await db.query(
        `SELECT e.EMP_CODE, e.EMP_NAME, e.EMP_CATG, c.catg_name AS CATG_NAME, e.EMP_STATUS,
                (SELECT MIN(a.ACC_CODE) FROM acc_mst a
                  WHERE a.REF_NO = e.EMP_CODE AND a.ACC_CODE LIKE CONCAT(?, '%')) AS LS_AC
           FROM emp_mst e LEFT JOIN emp_catg_mst c ON c.catg_code = e.EMP_CATG
          ORDER BY e.EMP_CODE`,
        [LS_PROV_PREFIX]
      );
      res.json({ success: true, rows });
    } catch (e) {
      console.error("ls-ledger/emps", e);
      fail(res, 500, e.message);
    }
  });

  // ---------- the ledger ----------
  router.get("/ls-ledger/:emp", async (req, res) => {
    const code = String(req.params.emp || "").trim().toUpperCase();
    const to = isIso(req.query.to) ? req.query.to : today();
    const from = isIso(req.query.from) ? req.query.from : null;
    try {
      const { emp, ac, lsAc, revs, unpaid, pays, runs, warn } = await loadLedgerInput(query, code, "", to);

      const L = buildLedger({ emp, revs, unpaid, pays, runs, to, lsAc });
      const rows = cutFrom(L.rows, from);
      const last = rows[rows.length - 1];
      const body = rows.filter((r) => r.kind !== "O");
      const sum = (k, kinds) => r2(body.filter((r) => kinds.includes(r.kind)).reduce((t, r) => t + n(r[k]), 0));
      const totals = {
        opening: rows[0].kind === "O" ? r2(rows[0].balance) : 0,
        openingDays: rows[0].kind === "O" ? r4(rows[0].balDays) : 0,
        provided: sum("provided", ["A"]),
        reval: sum("provided", ["R"]),
        paid: sum("paid", ["P"]),
        advance: sum("advance", ["V"]),
        unpaidDays: body.reduce((t, r) => t + n(r.unpaidDays), 0),
        balance: r2(last.balance),
        balDays: r4(last.balDays),
      };

      // ---------- G/L check: the employee's own provision account ----------
      let gl = null;
      if (lsAc) {
        const [[b]] = await db.query(
          `SELECT COALESCE(SUM(CASE WHEN DB_CR = 'C' THEN AMOUNT ELSE -AMOUNT END), 0) AS BAL
             FROM tran_acc WHERE ACC_CODE = ? AND DATTE <= ?`,
          [lsAc, to]
        );
        const asOn = L.lastRun ? L.lastRun.AS_ON_DT : null;
        // the runs posted at the rate of their time, so the G/L follows the ledger WITHOUT restating:
        // expected G/L = that ledger's balance less what it provided after the last posted run.
        // unposted = restated balance − expected (later provisions + the top-up to the latest basic)
        const P = buildLedger({ emp, revs, unpaid, pays, runs, to, lsAc, restate: false });
        const pBal = P.rows.length ? n(P.rows[P.rows.length - 1].balance) : 0;
        const pUnposted = r2(P.rows.filter((r) => (r.kind === "A" || r.kind === "R") && (!asOn || r.date > asOn))
          .reduce((t, r) => t + n(r.provided), 0));
        const expected = r2(pBal - pUnposted);
        const unposted = r2(totals.balance - expected);
        const otherAcPaid = r2(L.rows.filter((r) => r.kind === "P" && r.otherAc).reduce((t, r) => t + n(r.paid), 0));
        gl = {
          acc: lsAc, head: ac.ACC_HEAD || "", balance: r2(b.BAL), asOf: to,
          lastRun: L.lastRun ? { provNo: L.lastRun.PROV_NO, asOn, vchr: `${L.lastRun.TRAN_TYPE || ""}/${L.lastRun.VCHR_NO || ""}` } : null,
          unposted, expected, diff: r2(r2(b.BAL) - expected), otherAcPaid,
        };
      }

      res.json({
        success: true,
        emp: { ...emp, LS_AC: lsAc, LS_AC_HEAD: ac ? ac.ACC_HEAD : "" },
        start: L.start, accrFrom: L.accrFrom, end: L.end, from: rows[0].date, to,
        openSrc: emp.OPEN_SRC || "", openRef: emp.OPEN_REF || "",
        daysPa: L.daysPa, basicNow: L.basic, rateNow: L.rate, revisions: L.revisions,
        rows, totals, gl, warnings: [...warn, ...L.warnings],
      });
    } catch (e) {
      console.error("ls-ledger", e);
      fail(res, e.status || 500, e.sqlMessage || e.message);
    }
  });

  return router;
};

module.exports.buildLedger = buildLedger; // for testing
module.exports.loadLedgerInput = loadLedgerInput;
module.exports.ledgerAsOn = ledgerAsOn;   // used by routes/leaveSalPayApi.js
