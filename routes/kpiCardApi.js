// routes/kpiCardApi.js
// Management KPI card for the home screen (HomeKpiSection.tsx).
// Register in HayatDb.js:  app.use("/api", require("./routes/kpiCardApi")(connection));
//
// GET /api/kpi-card?asOn=YYYY-MM-DD|TODAY[&section=KPI|STORES][&refresh=1]
//   asOn    : a month-end; default = last completed month-end
//             TODAY = live figures up to today, worked out from tran_acc on every call and never stored in
//             kpi_snapshot; trend = last 5 month-ends + today, compared with the last month-end (19-Dec-2026)
//   section : KPI (Management KPIs row) or STORES (W.I.P.)
//   refresh : recalculate the month-ends instead of reading kpi_snapshot
//
// Access: the user needs View on "mgmtkpi" (the section) AND on the tile's ACCESS_KEY
// (kpi_cash, kpi_dso, ...). Tiles the user may not view are never sent. Role admin sees all.

const express = require("express");
const authMiddleware = require("../middleware/authMiddleware");

const AMT = "t.AMOUNT";
const SECTION_KEY = "mgmtkpi";
// Balances = all tran_acc history up to the as-on date + OP_BAL of the masters
// (checked 14/12/2026: OP_BAL is 0 for line 111, tran_acc alone gives the TB figure).
const OPENING_SQL = `
  SELECT REPORT_LN, SUM(CASE WHEN OP_DBCR = 'C' THEN -IFNULL(OP_BAL,0) ELSE IFNULL(OP_BAL,0) END) AS OPB
    FROM (SELECT REPORT_LN, OP_BAL, OP_DBCR FROM acc_mst
          UNION ALL SELECT REPORT_LN, OP_BAL, OP_DBCR FROM cus_mst
          UNION ALL SELECT REPORT_LN, OP_BAL, OP_DBCR FROM sup_mst) o
   GROUP BY REPORT_LN`;

const pad = (n) => String(n).padStart(2, "0");
const iso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const monthEnd = (y, m) => new Date(Date.UTC(y, m, 0)); // m = 1..12; handles m <= 0
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const dmy = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function lastCompletedMonthEnd() {
  const now = new Date();
  return iso(monthEnd(now.getFullYear(), now.getMonth()));
}
/** today's date in the UAE, whatever time zone the server runs in */
const TZ = process.env.APP_TZ || "Asia/Dubai";
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
function sixMonthEnds(asOn) {
  const [y, m] = asOn.split("-").map(Number);
  const out = [];
  for (let i = 5; i >= 0; i--) out.push(iso(monthEnd(y, m - i)));
  return out;
}
const div = (a, b) => (b && Math.abs(b) > 0.005 ? a / b : null);
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

// Pure arithmetic: class totals -> KPI values + the detail the popup shows.
// g[cls] = { bal, dr90, cr90, mth }, cashRows = [{ code, head, bal }]
// live: asOn is today, so the month's figures (gross margin) run from the 1st to today
function buildKpis(g, cashRows, asOn, live = false) {
  const from = addDays(asOn, -89);
  const win = `${dmy(from)} – ${dmy(asOn)}`;
  const monthName = live ? `${dmy(asOn.slice(0, 8) + "01")} – ${dmy(asOn)}` : `${MON[+asOn.slice(5, 7) - 1]} ${asOn.slice(0, 4)}`;
  const A = (label, value, sub) => ({ label, sub: sub || null, value: r2(value), kind: "amt" });
  const N = (label, value, sub) => ({ label, sub: sub || null, value, kind: "num" });

  const cash = g.CASH.bal;
  const ar = g.AR.bal;
  const arOld = Math.max(0, ar - g.AR.dr90);
  const ap = -g.AP.bal;
  const inv = g.INV.bal;
  const wip = g.WIP.bal;
  const ca = g.CASH.bal + g.AR.bal + g.INV.bal + g.WIP.bal + g.CA.bal;
  const cl = -(g.AP.bal + g.CL.bal);
  const sales = -g.SALES.mth;
  const cogs = g.COGS.mth;

  const dso = div(ar * 90, g.AR.dr90);
  const dpo = div(ap * 90, g.AP.cr90);
  const invd = div(inv * 90, g.INV.cr90);
  const cr = div(ca, cl);
  const gm = div((sales - cogs) * 100, sales);

  return [
    { code: "CASH", val: cash, val2: null, detail: {
        rows: cashRows.map((c) => A(c.head, c.bal, c.code)),
        result: { label: "Cash, bank and advance", value: r2(cash), kind: "amt" } } },
    { code: "AR", val: ar, val2: arOld, detail: null },
    { code: "AR_OLD", val: div(arOld * 100, ar), val2: arOld, detail: null },
    { code: "DSO", val: dso, val2: null, detail: {
        rows: [A("Receivables (customer balances)", ar, `as on ${dmy(asOn)} · line 118`),
               A("Customer invoicing (debits to customers)", g.AR.dr90, `${win} · line 118`),
               N("Days in the window", 90)],
        result: { label: "Receivables ÷ invoicing × 90", value: dso == null ? null : Math.round(dso), kind: "days" } } },
    { code: "DPO", val: dpo, val2: null, detail: {
        rows: [A("Payables (supplier balances)", ap, `as on ${dmy(asOn)} · line 221`),
               A("Supplier invoicing (credits to suppliers)", g.AP.cr90, `${win} · line 221`),
               N("Days in the window", 90)],
        result: { label: "Payables ÷ invoicing × 90", value: dpo == null ? null : Math.round(dpo), kind: "days" } } },
    { code: "INVD", val: invd, val2: null, detail: {
        rows: [A("Stock value (inventories)", inv, `as on ${dmy(asOn)} · line 121`),
               A("Stock issued (credits to inventories)", g.INV.cr90, `${win} · line 121`),
               N("Days in the window", 90)],
        result: { label: "Stock ÷ issued × 90", value: invd == null ? null : Math.round(invd), kind: "days" } } },
    { code: "CR", val: cr, val2: null, detail: {
        rows: [A("Cash and bank", g.CASH.bal, "line 111"),
               A("Receivables", g.AR.bal, "line 118"),
               A("Stock", g.INV.bal, "line 121"),
               A("Work-in-progress", g.WIP.bal, "line 126"),
               A("Other current assets", g.CA.bal, "lines 116, 12, 131–146, 160"),
               A("Current assets — total", ca),
               A("Payables", ap, "line 221"),
               A("Other current liabilities", -g.CL.bal, "lines 201–241, 26, 300"),
               A("Current liabilities — total", cl)],
        result: { label: "Current assets ÷ current liabilities", value: cr == null ? null : Math.round(cr * 100) / 100, kind: "ratio" } } },
    { code: "GM", val: gm, val2: sales, detail: {
        rows: [A("Sales", sales, `${monthName} · lines 401, 403`),
               A("Direct cost", cogs, `${monthName} · lines 404, 501–506`),
               A("Gross profit", sales - cogs)],
        result: { label: "Gross profit ÷ sales × 100", value: gm == null ? null : Math.round(gm * 10) / 10, kind: "pct" } } },
    { code: "WIP", val: wip, val2: null, detail: {
        rows: [A("Work-in-progress balance", wip, `as on ${dmy(asOn)} · line 126`)],
        result: { label: "Work-in-progress", value: r2(wip), kind: "amt" } } },
  ];
}

function statusOf(k, v) {
  if (v == null || k.TARGET == null || k.WATCH == null) return "none";
  const t = +k.TARGET, w = +k.WATCH;
  if (k.HIGHER_BETTER === "Y") return v >= t ? "ok" : v >= w ? "watch" : "alert";
  return v <= t ? "ok" : v <= w ? "watch" : "alert";
}

function kpiRouter(connection) {
  const router = express.Router();
  const db = connection.promise ? connection.promise() : connection;

  // mth (sales and direct cost of the month) leaves out the Year End JV, tran type 47: it brings those accounts to nil
  async function computeMonth(asOn, live = false) {
    const d90 = addDays(asOn, -90);
    const mStart = asOn.slice(0, 8) + "01";
    const [rows] = await db.query(
      `SELECT p.KPI_CLASS AS cls,
              SUM(CASE WHEN t.DB_CR = 'D' THEN ${AMT} ELSE -${AMT} END)                          AS bal,
              SUM(CASE WHEN t.DATTE >  ? AND t.DB_CR = 'D' THEN ${AMT} ELSE 0 END)                  AS dr90,
              SUM(CASE WHEN t.DATTE >  ? AND t.DB_CR = 'C' THEN ${AMT} ELSE 0 END)                  AS cr90,
              SUM(CASE WHEN t.DATTE >= ? AND t.TRAN_TYPE <> '47' THEN (CASE WHEN t.DB_CR = 'D' THEN ${AMT} ELSE -${AMT} END) ELSE 0 END) AS mth
         FROM tran_acc t
         JOIN ac_list  a ON a.AC_CODE   = t.ACC_CODE
         JOIN rpln_mst p ON p.REPORT_LN = a.REPORT_LN
        WHERE t.DATTE <= ? AND p.KPI_CLASS IS NOT NULL
        GROUP BY p.KPI_CLASS`,
      [d90, d90, mStart, asOn]
    );
    const [opRows] = await db.query(
      `SELECT p.KPI_CLASS AS cls, SUM(o.OPB) AS opb
         FROM (${OPENING_SQL}) o JOIN rpln_mst p ON p.REPORT_LN = o.REPORT_LN
        WHERE p.KPI_CLASS IS NOT NULL GROUP BY p.KPI_CLASS`
    );
    // account-wise cash and bank for the Cash popup
    const [cashRows] = await db.query(
      `SELECT a.AC_CODE AS code, a.AC_HEAD AS head,
              SUM(CASE WHEN t.DB_CR = 'D' THEN ${AMT} ELSE -${AMT} END) AS bal
         FROM tran_acc t
         JOIN ac_list  a ON a.AC_CODE   = t.ACC_CODE
         JOIN rpln_mst p ON p.REPORT_LN = a.REPORT_LN
        WHERE t.DATTE <= ? AND p.KPI_CLASS = 'CASH'
        GROUP BY a.AC_CODE, a.AC_HEAD
       HAVING ABS(bal) >= 0.01
        ORDER BY a.AC_CODE`,
      [asOn]
    );

    const g = {};
    const get = (c) => (g[c] ||= { bal: 0, dr90: 0, cr90: 0, mth: 0 });
    ["CASH", "AR", "AP", "INV", "WIP", "CA", "CL", "SALES", "COGS"].forEach(get);
    rows.forEach((r) => Object.assign(get(r.cls), { bal: +r.bal || 0, dr90: +r.dr90 || 0, cr90: +r.cr90 || 0, mth: +r.mth || 0 }));
    opRows.forEach((r) => { get(r.cls).bal += +r.opb || 0; });
    return buildKpis(g, cashRows.map((c) => ({ code: c.code, head: c.head, bal: +c.bal || 0 })), asOn, live);
  }

  async function ensureMonth(asOn, force, user) {
    if (!force) {
      const [c] = await db.query(`SELECT COUNT(*) n FROM kpi_snapshot WHERE AS_ON = ?`, [asOn]);
      if (c[0].n > 0) return;
    }
    const vals = await computeMonth(asOn);
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(`DELETE FROM kpi_snapshot WHERE AS_ON = ?`, [asOn]);
      await conn.query(
        `INSERT INTO kpi_snapshot (AS_ON, KPI_CODE, VAL, VAL2, DETAIL, COMPUTED_BY) VALUES ?`,
        [vals.map((k) => [asOn, k.code, k.val, k.val2, k.detail ? JSON.stringify(k.detail) : null, user])]
      );
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }

  router.get("/kpi-card", authMiddleware, async (req, res) => {
    try {
      // ── access: section key, then each tile's key ──
      const isAdmin = req.user.role === "admin";
      const perms = isAdmin ? {} : await authMiddleware.getPermissions(req.user.role, req.user.username);
      const may = (key) => isAdmin || !key || (perms[key] && perms[key].can_view === "Y");
      if (!may(SECTION_KEY)) return res.json({ allowed: false, tiles: [] });

      let asOn = String(req.query.asOn || "");
      const live = asOn.toUpperCase() === "TODAY";
      if (live) asOn = todayIso();
      else {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(asOn)) asOn = lastCompletedMonthEnd();
        const [y, m] = asOn.split("-").map(Number);
        asOn = iso(monthEnd(y, m));
      }
      const section = /^[A-Z]{1,10}$/.test(String(req.query.section || "")) ? String(req.query.section) : "KPI";
      const force = req.query.refresh === "1";
      const user = req.user.username || null;

      const [kpiRows] = await db.query(
        `SELECT * FROM kpi_mst WHERE ACTIVE = 'Y' AND SECTION = ? ORDER BY SORT_NO`, [section]);
      const kpis = kpiRows.filter((k) => may(k.ACCESS_KEY));
      if (!kpis.length) return res.json({ allowed: true, asOn, tiles: [] });

      const months = sixMonthEnds(asOn);
      if (live) months[5] = asOn;                              // 5 month-ends + today
      const stored = live ? months.slice(0, 5) : months;
      for (const d of stored) await ensureMonth(d, force, user); // sequential: no parallel full scans

      const [snap] = await db.query(
        `SELECT DATE_FORMAT(AS_ON,'%Y-%m-%d') AS_ON, KPI_CODE, VAL, VAL2, DETAIL FROM kpi_snapshot WHERE AS_ON IN (?)`,
        [stored]);
      if (live) (await computeMonth(asOn, true)).forEach((k) => snap.push({ AS_ON: asOn, KPI_CODE: k.code, VAL: k.val, VAL2: k.val2, DETAIL: k.detail }));
      const at = (code, d) => snap.find((s) => s.KPI_CODE === code && s.AS_ON === d) || {};
      const num = (x) => (x == null ? null : Number(x));
      const json = (x) => (x == null ? null : typeof x === "string" ? JSON.parse(x) : x);

      const tiles = kpis.map((k) => {
        const trend = months.map((d) => num(at(k.KPI_CODE, d).VAL));
        const value = trend[5];
        const prev = trend[4];
        return {
          code: k.KPI_CODE,
          name: k.KPI_NAME,
          fullName: k.FULL_NAME,
          subtitle: k.FULL_NAME || k.SUBTITLE,
          significance: k.SIGNIFICANCE,
          formula: k.FORMULA,
          unit: k.UNIT,
          value,
          change: value != null && prev != null ? value - prev : null,
          higherBetter: k.HIGHER_BETTER === "Y",
          target: num(k.TARGET),
          watch: num(k.WATCH),
          status: statusOf(k, value),
          detail: json(at(k.KPI_CODE, asOn).DETAIL),
          extra: null,
          trend,
          drillUrl: k.DRILL_URL,
          drillLabel: k.DRILL_LABEL,
        };
      });

      const [comp] = live ? [[{ c: new Date() }]]
        : await db.query(`SELECT MAX(COMPUTED_ON) c FROM kpi_snapshot WHERE AS_ON = ?`, [asOn]);
      res.json({ allowed: true, live, asOn, prevAsOn: months[4], months, computedOn: comp[0].c, tiles });
    } catch (err) {
      console.error("kpi-card:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = kpiRouter;
module.exports.buildKpis = buildKpis; // for testing the arithmetic
