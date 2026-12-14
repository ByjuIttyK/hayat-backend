// routes/kpiCardApi.js
// Management KPI card for the home dashboard.
// Register in HayatDb.js:  app.use("/api", require("./routes/kpiCardApi")(connection));
//
// GET /api/kpi-card?asOn=YYYY-MM-DD[&section=KPI|STORES][&refresh=1]
//   asOn    : a month-end; default = last completed month-end
//   refresh : recompute the 6 month-ends instead of reading kpi_snapshot

const express = require("express");

// ---- Check these two against your schema -------------------------------
const AMT = "t.AMOUNT"; // tran_acc amount column (single amount + DB_CR flag)
// Balances are taken from ALL tran_acc history up to the as-on date, plus OP_BAL of the masters.
// Verify once: Cash and bank on the card must equal Trial Balance "As On" for report line 111.
const OPENING_SQL = `
  SELECT REPORT_LN, SUM(CASE WHEN OP_DBCR = 'C' THEN -IFNULL(OP_BAL,0) ELSE IFNULL(OP_BAL,0) END) AS OPB
    FROM (SELECT REPORT_LN, OP_BAL, OP_DBCR FROM acc_mst
          UNION ALL SELECT REPORT_LN, OP_BAL, OP_DBCR FROM cus_mst
          UNION ALL SELECT REPORT_LN, OP_BAL, OP_DBCR FROM sup_mst) o
   GROUP BY REPORT_LN`;
// -------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, "0");
const iso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const monthEnd = (y, m) => new Date(Date.UTC(y, m, 0)); // m = 1..12; handles m <= 0
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

function lastCompletedMonthEnd() {
  const now = new Date();
  return iso(monthEnd(now.getFullYear(), now.getMonth())); // getMonth() is 0-based -> previous month
}

function sixMonthEnds(asOn) {
  const [y, m] = asOn.split("-").map(Number);
  const out = [];
  for (let i = 5; i >= 0; i--) out.push(iso(monthEnd(y, m - i)));
  return out;
}

const div = (a, b) => (b && Math.abs(b) > 0.005 ? a / b : null);

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise ? connection.promise() : connection;

  async function computeMonth(asOn) {
    const d90 = addDays(asOn, -90);
    const mStart = asOn.slice(0, 8) + "01";

    // One pass over tran_acc: balance to date, last-90-day Dr/Cr, and this month's movement
    const [rows] = await db.query(
      `SELECT p.KPI_CLASS AS cls,
              SUM(CASE WHEN t.DB_CR = 'D' THEN ${AMT} ELSE -${AMT} END)                          AS bal,
              SUM(CASE WHEN t.DATTE >  ? AND t.DB_CR = 'D' THEN ${AMT} ELSE 0 END)                  AS dr90,
              SUM(CASE WHEN t.DATTE >  ? AND t.DB_CR = 'C' THEN ${AMT} ELSE 0 END)                  AS cr90,
              SUM(CASE WHEN t.DATTE >= ? THEN (CASE WHEN t.DB_CR = 'D' THEN ${AMT} ELSE -${AMT} END) ELSE 0 END) AS mth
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

    const g = {};
    const get = (c) => (g[c] ||= { bal: 0, dr90: 0, cr90: 0, mth: 0 });
    rows.forEach((r) => Object.assign(get(r.cls), { bal: +r.bal || 0, dr90: +r.dr90 || 0, cr90: +r.cr90 || 0, mth: +r.mth || 0 }));
    opRows.forEach((r) => { get(r.cls).bal += +r.opb || 0; });
    ["CASH", "AR", "AP", "INV", "WIP", "CA", "CL", "SALES", "COGS"].forEach(get);

    const ar = g.AR.bal;
    const arOld = Math.max(0, ar - g.AR.dr90);        // FIFO estimate: what last 90 days' invoicing can't explain
    const ap = -g.AP.bal;                              // credit balance -> positive
    const ca = g.CASH.bal + g.AR.bal + g.INV.bal + g.WIP.bal + g.CA.bal;
    const cl = -(g.AP.bal + g.CL.bal);
    const sales = -g.SALES.mth;
    const cogs = g.COGS.mth;

    const pctOld = div(arOld * 100, ar);
    const gm = div((sales - cogs) * 100, sales);
    return [
      ["CASH", g.CASH.bal, null],
      ["AR", ar, arOld],
      ["AR_OLD", pctOld, arOld],
      ["DSO", div(ar * 90, g.AR.dr90), null],
      ["DPO", div(ap * 90, g.AP.cr90), null],
      ["INVD", div(g.INV.bal * 90, g.INV.cr90), null],
      ["CR", div(ca, cl), null],
      ["GM", gm, sales],
      ["WIP", g.WIP.bal, null],
    ];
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
        `INSERT INTO kpi_snapshot (AS_ON, KPI_CODE, VAL, VAL2, COMPUTED_BY) VALUES ?`,
        [vals.map(([k, v, v2]) => [asOn, k, v, v2, user])]
      );
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }

  function status(k, v) {
    if (v == null || k.TARGET == null || k.WATCH == null) return "none";
    const t = +k.TARGET, w = +k.WATCH;
    if (k.HIGHER_BETTER === "Y") return v >= t ? "ok" : v >= w ? "watch" : "alert";
    return v <= t ? "ok" : v <= w ? "watch" : "alert";
  }

  router.get("/kpi-card", async (req, res) => {
    try {
      let asOn = String(req.query.asOn || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(asOn)) asOn = lastCompletedMonthEnd();
      const [y, m] = asOn.split("-").map(Number);
      asOn = iso(monthEnd(y, m)); // always snap to month-end
      const force = req.query.refresh === "1";
      const user = (req.user && (req.user.username || req.user.USER_NAME)) || null;

      const months = sixMonthEnds(asOn);
      for (const d of months) await ensureMonth(d, force, user); // sequential: avoids parallel full scans

      const section = /^[A-Z]{1,10}$/.test(String(req.query.section || "")) ? String(req.query.section) : "KPI";
      const [kpis] = await db.query(
        `SELECT * FROM kpi_mst WHERE ACTIVE = 'Y' AND SECTION = ? ORDER BY SORT_NO`,
        [section]
      );
      const [snap] = await db.query(
        `SELECT DATE_FORMAT(AS_ON,'%Y-%m-%d') AS_ON, KPI_CODE, VAL, VAL2 FROM kpi_snapshot WHERE AS_ON IN (?)`,
        [months]
      );
      const at = (code, d) => snap.find((s) => s.KPI_CODE === code && s.AS_ON === d) || {};
      const num = (x) => (x == null ? null : Number(x));

      const tiles = kpis.map((k) => {
        const trend = months.map((d) => num(at(k.KPI_CODE, d).VAL));
        const value = trend[5];
        const prev = trend[4];
        const judged = k.KPI_CODE === "AR" ? num(at("AR_OLD", asOn).VAL) : value;
        return {
          code: k.KPI_CODE,
          name: k.KPI_NAME,
          subtitle: k.SUBTITLE,
          unit: k.UNIT,
          value,
          change: value != null && prev != null ? value - prev : null,
          higherBetter: k.HIGHER_BETTER === "Y",
          target: num(k.TARGET),
          status: status(k, judged),
          extra:
            k.KPI_CODE === "AR"
              ? { pctOld: num(at("AR_OLD", asOn).VAL), amtOld: num(at("AR_OLD", asOn).VAL2) }
              : k.KPI_CODE === "GM"
              ? { sales: num(at("GM", asOn).VAL2) }
              : null,
          trend,
          drillUrl: k.DRILL_URL,
        };
      });

      const [comp] = await db.query(`SELECT MAX(COMPUTED_ON) c FROM kpi_snapshot WHERE AS_ON = ?`, [asOn]);
      res.json({ asOn, prevAsOn: months[4], months, computedOn: comp[0].c, tiles });
    } catch (err) {
      console.error("kpi-card:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
