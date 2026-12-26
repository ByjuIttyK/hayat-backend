/* ══════════════════════════════════════════════════════════════════
   Budget vs Actual — backend
   Register in HayatDb.js:
     app.use("/api", require("./routes/budgetVsActualApi")(connection));

   GET  /api/budget-vs-actual?month=YYYY-MM
        P&L accounts (acc_mst whose report line has rpln_mst.PRIMARY_GROUP >= '03',
        the same scope as the Profit & Loss statement) with:
          YR_BUDGET              annual budget from acc_mst
          M_DR / M_CR            tran_acc movement in the month
          Y_DR / Y_CR            tran_acc movement from the year start to the month end
        Year start = 1 January of that year, or ac_period.START_DATE if the period
        starts later in the same year (the budget is annual, so YTD never spans years).
        Accounts with no budget and no movement in the year are left out.
        The Year End JV (tran type 47) is left out: it brings these accounts to nil.
   POST /api/save-budget  { rows: [{ ACC_CODE, YR_BUDGET }] }   → acc_mst.YR_BUDGET
══════════════════════════════════════════════════════════════════ */
const express = require("express");

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

  const iso = (d) => d.toISOString().slice(0, 10);

  router.get("/budget-vs-actual", async (req, res) => {
    try {
      const now = new Date();
      const m = /^(\d{4})-(\d{2})$/.exec(req.query.month || "");
      const y = m ? +m[1] : now.getFullYear();
      const mo = m ? +m[2] : now.getMonth() + 1;
      const mFrom = new Date(Date.UTC(y, mo - 1, 1));
      const mTo = new Date(Date.UTC(y, mo, 0));               // last day of the month

      // Year start: 1 January, or the accounting period's start if it falls later in this year
      const [per] = await q("SELECT DATE_FORMAT(START_DATE,'%Y-%m-%d') AS S FROM ac_period LIMIT 1", []);
      let yFrom = new Date(Date.UTC(y, 0, 1));
      if (per && per.S && per.S > iso(yFrom) && per.S <= iso(mFrom)) yFrom = new Date(per.S + "T00:00:00Z");
      const ytdMonths = (mTo.getUTCFullYear() - yFrom.getUTCFullYear()) * 12 + (mTo.getUTCMonth() - yFrom.getUTCMonth()) + 1;

      const F = iso(mFrom), T = iso(mTo), YF = iso(yFrom);
      const rows = await q(
        `SELECT a.ACC_CODE, a.ACC_HEAD, a.REPORT_LN, r.PRIMARY_GROUP,
                COALESCE(a.YR_BUDGET, 0) AS YR_BUDGET,
                COALESCE(SUM(CASE WHEN t.DATTE >= ? AND t.DB_CR = 'D' THEN t.AMOUNT END), 0) AS M_DR,
                COALESCE(SUM(CASE WHEN t.DATTE >= ? AND t.DB_CR = 'C' THEN t.AMOUNT END), 0) AS M_CR,
                COALESCE(SUM(CASE WHEN t.DB_CR = 'D' THEN t.AMOUNT END), 0) AS Y_DR,
                COALESCE(SUM(CASE WHEN t.DB_CR = 'C' THEN t.AMOUNT END), 0) AS Y_CR
           FROM acc_mst a
           JOIN rpln_mst r ON r.REPORT_LN = a.REPORT_LN
           LEFT JOIN tran_acc t ON t.ACC_CODE = a.ACC_CODE AND t.DATTE BETWEEN ? AND ? AND t.TRAN_TYPE <> '47'
          WHERE r.PRIMARY_GROUP >= '03'
          GROUP BY a.ACC_CODE, a.ACC_HEAD, a.REPORT_LN, r.PRIMARY_GROUP, a.YR_BUDGET
         HAVING YR_BUDGET <> 0 OR Y_DR <> 0 OR Y_CR <> 0
          ORDER BY r.PRIMARY_GROUP, a.ACC_CODE`,
        [F, F, YF, T]);

      res.json({
        month: `${y}-${String(mo).padStart(2, "0")}`,
        monthFrom: F, monthTo: T, ytdFrom: YF, ytdMonths,
        rows: rows.map((r) => ({
          ACC_CODE: r.ACC_CODE, ACC_HEAD: r.ACC_HEAD, REPORT_LN: r.REPORT_LN,
          PRIMARY_GROUP: String(r.PRIMARY_GROUP ?? ""),
          YR_BUDGET: Number(r.YR_BUDGET),
          M_DR: Number(r.M_DR), M_CR: Number(r.M_CR), Y_DR: Number(r.Y_DR), Y_CR: Number(r.Y_CR),
        })),
      });
    } catch (err) {
      console.error("budget-vs-actual:", err);
      res.status(500).json({ message: err.sqlMessage || err.message });
    }
  });

  router.post("/save-budget", (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (!rows.length) return res.status(400).json({ message: "Nothing to save." });
    for (const r of rows) {
      const v = r.YR_BUDGET;
      if (!r.ACC_CODE || !(v === null || (typeof v === "number" && isFinite(v) && Math.abs(v) < 1e10))) {
        return res.status(400).json({ message: `Invalid budget for ${r.ACC_CODE || "?"}.` });
      }
    }
    const user = req.user?.username || req.user?.user_name || req.user?.USER_NAME || null;

    connection.getConnection((err, conn) => {
      if (err) return res.status(500).json({ message: err.message });
      const cq = (sql, p) => new Promise((ok, ko) => conn.query(sql, p, (e, r) => (e ? ko(e) : ok(r))));
      (async () => {
        try {
          await cq("START TRANSACTION");
          let n = 0;
          for (const r of rows) {
            const out = await cq(
              `UPDATE acc_mst
                  SET YR_BUDGET = ?, LAST_EDITED_BY = COALESCE(?, LAST_EDITED_BY), LAST_EDITED_ON = NOW()
                WHERE ACC_CODE = ?`,
              [r.YR_BUDGET === null ? null : Math.round(r.YR_BUDGET * 100) / 100, user, r.ACC_CODE]);
            n += out.affectedRows;
          }
          await cq("COMMIT");
          res.json({ message: `Budget saved for ${n} account${n === 1 ? "" : "s"}.` });
        } catch (e) {
          await cq("ROLLBACK").catch(() => {});
          console.error("save-budget:", e);
          res.status(500).json({ message: e.sqlMessage || e.message });
        } finally { conn.release(); }
      })();
    });
  });

  return router;
};
