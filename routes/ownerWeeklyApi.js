// routes/ownerWeeklyApi.js - one-page weekly summary for the owner   24-Dec-2026
//
//   GET  /api/owner-weekly?week=YYYY-MM-DD   any date in the week; blank = the last completed week
//   POST /api/owner-weekly/save  { week }    work out a completed week again and save it (role admin)
//
// A week is Monday to Sunday, UAE time. Each completed week is saved by itself in week_summary on Monday
// from SAVE_HOUR (or as soon as the server is running after that), so entries made later with an old date
// don't change a summary the owner has already read. The running week is always worked out live.
//
// Needs sql/week_summary.sql. HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/ownerWeeklyApi")(connection));
//
// Who can open it: role admin, or View on "ownweek" (Role Access Rights). Checked here, not only in the menu.
//
// Sources (the same rules as the existing screens)
//   Sales        tran_acc type 06, debits to customers: AED, VAT included
//   Collections  tran_acc types 01 and 03, credits to customers (home page "Collections" tile); PDCs received count
//   Paid         tran_acc types 02 and 04, debits to suppliers
//   New jobs     job_card by START_DATE, not cancelled
//   Cash, bank   report line 111 in tran_acc up to the week end
//   PDCs         pdc_rcd / pdc_isu, REALISED blank or N
//   Overdue      v_cus_unpaid_inv + CR_DAYS / CR_LIMIT_DAYS (dashboard "due sales")
//   To pay       tran_acc types 07 and 27 less adj_dtl + CR_PERIOD (dashboard "due purchases")
//                Overdue and To pay are never more than that party's ledger balance, so money received or
//                paid but not yet settled against invoices is not shown as due.
const express = require("express");

const MENU_KEY = "ownweek";
const SAVE_HOUR = 8;               // Monday, UAE time
const UAE_HOURS = 4;               // the server clock is UTC
const CASH_LINE = "111";           // report line of cash and bank
const PDC_DAYS = 14;
const PAY_DAYS = 7;
const TOP = 5;
const PV_APPROVAL_FROM = "2026-12-15";   // same as phoneApprovalApi.js

const optional = (f, what) => { try { return f(); } catch (e) { console.warn(`owner-weekly: ${what} left out (${e.message.split("\n")[0]})`); return null; } };
const auth = optional(() => require("../middleware/authMiddleware"), "role rights");
const pvAppr = optional(() => require("./pvApprovalApi"), "PV approvals");
const checks = (optional(() => require("./exceptionCenterRoutes"), "exceptions") || {}).CHECKS || [];

const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const s = (v) => String(v ?? "").trim();
const sum = (a, k) => n2(a.reduce((t, r) => t + Number(r[k] || 0), 0));

// dates as YYYY-MM-DD text, so no time zone can move them
const uaeNow = () => new Date(Date.now() + UAE_HOURS * 3600e3);
const iso = (d) => d.toISOString().slice(0, 10);
const add = (d, n) => iso(new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5));
const monday = (d) => add(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(`${d}T00:00:00Z`)) && iso(new Date(`${d}T00:00:00Z`)) === d;

class UserError extends Error { constructor(m, code = 400) { super(m); this.status = code; } }

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const q = async (sql, par) => (await db.query(sql, par))[0];
  const one = async (sql, par) => (await q(sql, par))[0] || {};

  // ---------- what happened in the week ----------
  async function flows(from, to) {
    const t = `${to} 23:59:59`;
    const side = (types, dc, mst, code) => one(
      `SELECT SUM(t.AMOUNT) AS A, COUNT(DISTINCT t.TRAN_TYPE, t.VCHR_NO) AS N
         FROM tran_acc t JOIN ${mst} m ON m.${code} = t.ACC_CODE
        WHERE t.TRAN_TYPE IN (?) AND t.DB_CR = ? AND t.AMOUNT <> 0 AND t.DATTE BETWEEN ? AND ?`, [types, dc, from, t]);
    const [inv, col, paid, jobs, bal] = await Promise.all([
      side(["06"], "D", "cus_mst", "CUST_CODE"),
      side(["01", "03"], "C", "cus_mst", "CUST_CODE"),
      side(["02", "04"], "D", "sup_mst", "SUP_CODE"),
      one(`SELECT COUNT(*) AS N, SUM(CONTRACT_AMT) AS A FROM job_card
            WHERE START_DATE BETWEEN ? AND ? AND IFNULL(CANCEL_IND, 'N') <> 'Y'`, [from, t]),
      q(`SELECT t.ACC_CODE AS code, MAX(a.ACC_HEAD) AS head,
                SUM(CASE WHEN t.DB_CR = 'D' THEN t.AMOUNT ELSE -t.AMOUNT END) AS bal
           FROM tran_acc t JOIN acc_mst a ON a.ACC_CODE = t.ACC_CODE
          WHERE TRIM(a.REPORT_LN) = ? AND t.DATTE <= ?
          GROUP BY t.ACC_CODE HAVING ABS(bal) > 0.005 ORDER BY bal DESC`, [CASH_LINE, t]),
    ]);
    const f = (r) => ({ amt: n2(r.A), n: Number(r.N) || 0 });
    return {
      sales: f(inv), collected: f(col), paid: f(paid), jobs: f(jobs),
      cash: { total: sum(bal, "bal"), accounts: bal.map((b) => ({ code: s(b.code), head: s(b.head), bal: n2(b.bal) })) },
    };
  }

  // ---------- how things stand today ----------
  async function pdc(tbl, today) {
    const r = await one(
      `SELECT SUM(CASE WHEN CHQ_DATE BETWEEN ? AND ? THEN AMOUNT ELSE 0 END) AS A, SUM(CHQ_DATE BETWEEN ? AND ?) AS N,
              SUM(CASE WHEN CHQ_DATE < ? THEN AMOUNT ELSE 0 END) AS LA, SUM(CHQ_DATE < ?) AS LN
         FROM ${tbl} WHERE COALESCE(NULLIF(TRIM(REALISED), ''), 'N') = 'N' AND AMOUNT <> 0`,
      [today, `${add(today, PDC_DAYS)} 23:59:59`, today, `${add(today, PDC_DAYS)} 23:59:59`, today, today]);
    return { amt: n2(r.A), n: Number(r.N) || 0, lateAmt: n2(r.LA), lateN: Number(r.LN) || 0 };
  }

  const ledger = async (mst, code, sign, today) => new Map((await q(
    `SELECT t.ACC_CODE AS C, SUM(CASE WHEN t.DB_CR = ? THEN t.AMOUNT ELSE -t.AMOUNT END) AS B
       FROM tran_acc t JOIN ${mst} m ON m.${code} = t.ACC_CODE
      WHERE t.DATTE <= ? GROUP BY t.ACC_CODE`, [sign, `${today} 23:59:59`])).map((r) => [s(r.C), n2(r.B)]));

  // documents past `limit`, per party, never more than the ledger balance
  function parties(docs, led, limit, today) {
    const by = new Map();
    for (const d of docs) {
      const due = add(d.D, Number(d.DAYS) || 0);
      if (due > limit) continue;
      const c = s(d.C), p = by.get(c) || { code: c, name: s(d.NAME) || c, amt: 0, n: 0, days: 0 };
      p.amt += Number(d.BAL); p.n++;
      p.days = Math.max(p.days, Math.round((Date.parse(today) - Date.parse(due)) / 864e5));
      by.set(c, p);
    }
    const all = [...by.values()].map((p) => ({ ...p, amt: n2(Math.min(p.amt, led.get(p.code) || 0)) }))
      .filter((p) => p.amt > 0.005).sort((a, b) => b.amt - a.amt);
    return { total: sum(all, "amt"), count: all.length, top: all.slice(0, TOP) };
  }

  async function receivable(today) {
    const [docs, led] = await Promise.all([q(
      `SELECT v.Acc_code AS C, MAX(c.CUST_NAME) AS NAME, DATE_FORMAT(v.Datte, '%Y-%m-%d') AS D,
              SUM(v.Dr_amt) - SUM(v.Cr_amt) AS BAL, COALESCE(MAX(f.CR_DAYS), MAX(c.CR_LIMIT_DAYS), 0) AS DAYS
         FROM v_cus_unpaid_inv v JOIN cus_mst c ON c.CUST_CODE = v.Acc_code
         LEFT JOIN fab_inv_hdr f ON f.INV_NO = v.Vchr_no AND v.Tran_type = '06'
        WHERE v.Datte <= ? GROUP BY v.Acc_code, v.Tran_type, v.Vchr_no, v.Datte HAVING BAL > 0.005`, [`${today} 23:59:59`]),
    ledger("cus_mst", "CUST_CODE", "D", today)]);
    return { balance: n2([...led.values()].reduce((a, b) => a + b, 0)), ...parties(docs, led, add(today, -1), today) };
  }

  async function payable(today) {
    const [docs, led] = await Promise.all([q(
      `SELECT x.*, x.AMT - COALESCE(a.STLD, 0) AS BAL FROM (
         SELECT t.ACC_CODE AS C, t.TRAN_TYPE AS T, t.VCHR_NO AS V, MAX(m.SUP_NAME) AS NAME, COALESCE(MAX(m.CR_PERIOD), 0) AS DAYS,
                DATE_FORMAT(MIN(t.DATTE), '%Y-%m-%d') AS D, SUM(CASE WHEN t.DB_CR = 'C' THEN t.AMOUNT ELSE -t.AMOUNT END) AS AMT
           FROM tran_acc t JOIN sup_mst m ON m.SUP_CODE = t.ACC_CODE
          WHERE t.TRAN_TYPE IN ('07', '27') AND t.DATTE <= ? GROUP BY t.ACC_CODE, t.TRAN_TYPE, t.VCHR_NO) x
         LEFT JOIN (SELECT ACC_CODE, STLD_TYPE, STLD_DOC, SUM(STLD_AMT) AS STLD FROM adj_dtl
                     WHERE STLD_TYPE IN ('07', '27') GROUP BY ACC_CODE, STLD_TYPE, STLD_DOC) a
                ON a.ACC_CODE = x.C AND a.STLD_TYPE = x.T AND a.STLD_DOC = x.V
        WHERE x.AMT - COALESCE(a.STLD, 0) > 0.005`, [`${today} 23:59:59`]),
    ledger("sup_mst", "SUP_CODE", "C", today)]);
    return { balance: n2([...led.values()].reduce((a, b) => a + b, 0)), ...parties(docs, led, add(today, PAY_DAYS), today) };
  }

  async function approvals() {
    const out = [];
    const push = (label, rows) => { if (rows.length) out.push({ label, n: rows.length, amt: sum(rows, "A") }); };
    if (pvAppr && pvAppr.needingApproval) {
      const nos = (await q(
        `SELECT VCHR_NO FROM vouchers WHERE TRAN_TYPE = '04' AND DATTE >= ? AND COALESCE(APPROVED, 'N') <> 'Y' AND COALESCE(CAN_CEL, 'N') <> 'Y'`,
        [PV_APPROVAL_FROM])).map((r) => s(r.VCHR_NO));
      const need = [...(await pvAppr.needingApproval(db, "04", nos))];
      if (need.length) push("Bank payment vouchers", await q(
        "SELECT VCHR_NO, SUM(AMOUNT) AS A FROM tran_acc WHERE TRAN_TYPE = '04' AND DB_CR = 'D' AND VCHR_NO IN (?) GROUP BY VCHR_NO", [need]));
    }
    // a module not installed on this database is left out
    const mod = async (label, tbl, amt) => {
      try { push(label, await q(`SELECT ${amt} AS A FROM ${tbl} WHERE STATUS IN ('S', 'C')`)); }
      catch (e) { if (e.code !== "ER_NO_SUCH_TABLE") throw e; }
    };
    await mod("Purchase requisitions", "pr_hdr", "EST_AMOUNT");
    await mod("Supplier quotation awards", "se_hdr", "AWARD_AMOUNT");
    return out;
  }

  async function exceptions(from, to) {
    const rank = { high: 0, medium: 1, low: 2 };
    const r = await Promise.all(checks.map(async (c) => {
      try { const x = await c.run(db, from, to); return { title: c.title, severity: c.severity, n: (Array.isArray(x) ? x : x.rows || []).length }; }
      catch (e) { console.error(`owner-weekly exception ${c.key}:`, e.message); return { title: c.title, n: 0 }; }
    }));
    const hit = r.filter((x) => x.n).sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3) || b.n - a.n);
    return { count: hit.length, top: hit.slice(0, TOP) };
  }

  // ---------- one week ----------
  const lastDone = () => add(monday(iso(uaeNow())), -7);
  const readSaved = async (from) => {
    const r = await one("SELECT DATA, REV, SAVED_BY, DATE_FORMAT(SAVED_ON, '%d/%m/%Y %H:%i') AS ON_DT FROM week_summary WHERE WEEK_START = ?", [from]);
    return r.DATA ? { data: typeof r.DATA === "string" ? JSON.parse(r.DATA) : r.DATA, rev: r.REV, by: r.SAVED_BY, on: r.ON_DT } : null;
  };

  async function work(from) {
    const today = iso(uaeNow()), to = add(from, 6), upTo = to < today ? to : today, errors = [];
    const part = async (label, f) => {
      try { return await f(); }
      catch (e) { console.error(`owner-weekly ${label}:`, e.sqlMessage || e.message); errors.push(label); return null; }
    };
    const prevSaved = await readSaved(add(from, -7));
    // overdue, PDCs, approvals: only as they stand now, so an old week that was never saved goes without them
    const now = from >= lastDone();
    const st = (label, f) => (now ? part(label, f) : null);
    const [week, prev, pdcIn, pdcOut, cus, sup, appr, exc] = await Promise.all([
      part("Week figures", () => flows(from, upTo)),
      prevSaved && prevSaved.data.week ? prevSaved.data.week : part("Previous week", () => flows(add(from, -7), add(from, -1))),
      st("PDCs received", () => pdc("pdc_rcd", today)), st("PDCs issued", () => pdc("pdc_isu", today)),
      st("Overdue customers", () => receivable(today)), st("Supplier payments", () => payable(today)),
      st("Approvals", approvals), st("Exceptions", () => (checks.length ? exceptions(from, upTo) : null)),
    ]);
    return { from, to, upTo, asOn: today, week, prev, pdcIn, pdcOut, cus, sup, appr, exc, pdcDays: PDC_DAYS, payDays: PAY_DAYS, errors };
  }

  const stamp = () => uaeNow().toISOString().slice(0, 19).replace("T", " ");

  /** Saves the last completed week once. INSERT IGNORE: a second server process can't save it twice. */
  let saving = false;
  async function autoSave() {
    const now = uaeNow(), today = iso(now), from = lastDone();
    if (saving || (today === monday(today) && now.getUTCHours() < SAVE_HOUR)) return;
    saving = true;
    try {
      if ((await one("SELECT COUNT(*) AS N FROM week_summary WHERE WEEK_START = ?", [from])).N) return;
      const data = await work(from);
      if (data.errors.length) { console.error("owner-weekly: week not saved, could not read:", data.errors.join(", ")); return; }
      const [r] = await db.query("INSERT IGNORE INTO week_summary (WEEK_START, WEEK_END, DATA, SAVED_BY, SAVED_ON) VALUES (?, ?, ?, 'SYSTEM', ?)",
        [from, data.to, JSON.stringify(data), stamp()]);
      if (r.affectedRows) console.log(`owner-weekly: week ${from} to ${data.to} saved`);
    } catch (e) { console.error("owner-weekly auto save:", e.sqlMessage || e.message); } finally { saving = false; }
  }
  const run = () => void autoSave();
  setTimeout(run, 60e3).unref(); setInterval(run, 30 * 60e3).unref();

  const isAdmin = (req) => s(req.user && req.user.role).toLowerCase() === "admin";
  const wrap = (f) => async (req, res) => {
    try {
      if (!req.user) throw new UserError("Please sign in again", 401);
      if (!isAdmin(req)) {
        const p = auth && auth.getPermissions ? await auth.getPermissions(req.user.role, req.user.username) : {};
        if (!p[MENU_KEY] || p[MENU_KEY].can_view !== "Y") throw new UserError("You do not have the right to open the weekly summary", 403);
      }
      res.set("Cache-Control", "no-store");
      res.json(await f(req));
    } catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ error: e.message });
      console.error("owner-weekly:", e.sqlMessage || e.message);
      res.status(500).json({ error: e.code === "ER_NO_SUCH_TABLE" && /week_summary/.test(e.sqlMessage || "") ? "Table week_summary is missing. Run week_summary.sql" : "The weekly summary could not be read. Please try again" });
    }
  };

  const answer = async (req, from) => {
    const running = monday(iso(uaeNow()));
    const saved = await readSaved(from);
    const company = s((await one("SELECT NAME FROM company LIMIT 1").catch(() => ({}))).NAME);
    return {
      ...(saved ? saved.data : await work(from)), company, canSave: isAdmin(req) && from === lastDone(),
      saved: saved ? { by: saved.by, on: saved.on, rev: saved.rev } : null,
      state: saved ? "saved" : from === running ? "running" : from === lastDone() ? "open" : "old",
      prevWeek: add(from, -7), nextWeek: from < running ? add(from, 7) : null,
    };
  };
  const weekOf = (v) => {
    if (!s(v)) return lastDone();
    if (!isDate(s(v))) throw new UserError("The week date is not valid");
    const w = monday(s(v));
    if (w > monday(iso(uaeNow()))) throw new UserError("That week has not started yet");
    return w;
  };

  router.get("/owner-weekly", wrap((req) => answer(req, weekOf(req.query.week))));

  router.post("/owner-weekly/save", wrap(async (req) => {
    if (!isAdmin(req)) throw new UserError("Only an admin can save the figures again", 403);
    const from = weekOf(req.body && req.body.week);
    if (from !== lastDone()) throw new UserError("Only the last completed week can be saved again");
    const data = await work(from);
    if (data.errors.length) throw new UserError(`Not saved. These could not be read: ${data.errors.join(", ")}`, 500);
    await db.query(
      `INSERT INTO week_summary (WEEK_START, WEEK_END, DATA, SAVED_BY, SAVED_ON) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE DATA = VALUES(DATA), REV = REV + 1, SAVED_BY = VALUES(SAVED_BY), SAVED_ON = VALUES(SAVED_ON)`,
      [from, data.to, JSON.stringify(data), s(req.user.username || "admin").slice(0, 30), stamp()]);
    return answer(req, from);
  }));

  router.autoSave = autoSave;   // for testing
  return router;
};
