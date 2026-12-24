// routes/fcOtherExpApi.js - Cash Flow Forecast: other expense accounts, selected on the forecast screen   24-Dec-2026
//   GET  /api/fc-other-exp                 expense accounts not ticked Monthly Exp., with their charge of the last 12 full months
//   POST /api/fc-other-exp  { acode, on }  select / remove one account (acc_mst.FORECAST_SEL)
//
// Expense account = its report line has rpln_mst.PRIMARY_GROUP 04 or above, the same rule as Account Master.
// Accounts with no charge are left out. The average is over 12 months, not the 3 of the monthly expenses:
// these accounts are charged now and then (licence, insurance), and 3 months would show them far too high or as nothing.
// The Year End JV (tran type 47) is not counted: it closes every expense account to zero.
//
// Needs sql/acc_forecast_sel.sql. HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/fcOtherExpApi")(connection));
const express = require("express");

const EXPENSE_FROM = "04";
const MONTHS = 12;
const YEAR_END = "47";
const UAE_HOURS = 4;            // the server clock is UTC

module.exports = function (connection) {
  const router = express.Router();
  const query = (sql, params) => new Promise((ok, no) => connection.query(sql, params, (e, r) => (e ? no(e) : ok(r))));
  const s = (v) => String(v ?? "").trim();
  const fail = (res, e) => {
    console.error("fc-other-exp:", e.sqlMessage || e.message);
    res.status(500).json({ message: e.code === "ER_BAD_FIELD_ERROR" && /FORECAST_SEL/.test(e.sqlMessage || "") ? "acc_mst has no FORECAST_SEL column. Run acc_forecast_sel.sql" : "The other expense accounts could not be read or saved" });
  };

  router.get("/fc-other-exp", async (req, res) => {
    try {
      const d = new Date(Date.now() + UAE_HOURS * 3600e3), y = d.getUTCFullYear(), m = d.getUTCMonth();
      const day = (mm) => new Date(Date.UTC(y, mm, 1)).toISOString().slice(0, 10);
      const rows = await query(
        `SELECT a.ACC_CODE, a.ACC_HEAD, a.FORECAST_SEL, x.CHG
           FROM acc_mst a
           JOIN (SELECT ACC_CODE, SUM(CASE WHEN DB_CR = 'D' THEN AMOUNT ELSE -AMOUNT END) AS CHG
                   FROM tran_acc WHERE DATTE >= ? AND DATTE < ? AND TRAN_TYPE <> ? GROUP BY ACC_CODE) x ON x.ACC_CODE = a.ACC_CODE
          WHERE COALESCE(a.MONTHLY_EXP, 'N') <> 'Y' AND x.CHG > 0.005
            AND EXISTS (SELECT 1 FROM rpln_mst r WHERE r.REPORT_LN = a.REPORT_LN AND r.PRIMARY_GROUP >= ?)
          ORDER BY x.CHG DESC, a.ACC_CODE`, [day(m - MONTHS), day(m), YEAR_END, EXPENSE_FROM]);
      res.json({
        months: MONTHS,
        rows: rows.map((r) => ({
          C: s(r.ACC_CODE), P: s(r.ACC_HEAD) || s(r.ACC_CODE), T: Math.round(r.CHG * 100) / 100, M: Math.round((r.CHG / MONTHS) * 100) / 100, S: r.FORECAST_SEL === "Y",
          SAL: /\b(SALARY|SALARIES|WAGES)\b/i.test(s(r.ACC_HEAD)),      // already in the Salaries line
        })),
      });
    } catch (e) { fail(res, e); }
  });

  router.post("/fc-other-exp", async (req, res) => {
    const acode = s(req.body && req.body.acode), on = !!(req.body && req.body.on === true);
    if (!acode) return res.status(400).json({ message: "Account code is required" });
    try {
      const r = await query(
        `UPDATE acc_mst SET FORECAST_SEL = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE ACC_CODE = ?${on ? " AND COALESCE(MONTHLY_EXP, 'N') <> 'Y'" : ""}`,
        [on ? "Y" : "N", s(req.user && req.user.username).slice(0, 30) || null, acode]);
      if (!r.affectedRows) return res.status(409).json({ message: `${acode} is now ticked Monthly Exp. in Account Master, or is not found. Press Refresh` });
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  return router;
};
