// routes/fcOtherExpApi.js - Cash Flow Forecast: other expense accounts, selected on the forecast screen   24-Dec-2026
//   GET  /api/fc-other-exp                 expense accounts not ticked Monthly Exp., with their debit total of the last 12 full months
//   POST /api/fc-other-exp  { acode, on }  select / remove one account (acc_mst.FORECAST_SEL)
//   POST /api/fc-other-exp/amt  { acode, dates, amount }   amount typed for these weeks (fc_other_amt); null = back to the average   25-Dec-2026
//
// Expense account = its report line has rpln_mst.PRIMARY_GROUP 04 or above, the same rule as Account Master.
// CHG = debits only, credits are not deducted. Accounts with no debit are left out. The average is over 12 months, not the 3 of the monthly expenses:
// these accounts are charged now and then (licence, insurance), and 3 months would show them far too high or as nothing.
// Material cost (LEFT_OUT) is not listed: it is paid through the supplier invoices, which have their own line in the forecast.
// The Year End JV (tran type 47) is not counted: it closes every expense account to zero.
//
// Needs sql/acc_forecast_sel.sql and sql/fc_other_amt.sql. HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/fcOtherExpApi")(connection));
const express = require("express");

const EXPENSE_FROM = "04";
const MONTHS = 12;
const YEAR_END = "47";
const LEFT_OUT = ["501-002"];   // account codes starting with these are not listed
const isOut = (code) => LEFT_OUT.some((p) => code.startsWith(p));
const UAE_HOURS = 4;            // the server clock is UTC

module.exports = function (connection) {
  const router = express.Router();
  const query = (sql, params) => new Promise((ok, no) => connection.query(sql, params, (e, r) => (e ? no(e) : ok(r))));
  const s = (v) => String(v ?? "").trim();
  const fail = (res, e) => {
    console.error("fc-other-exp:", e.sqlMessage || e.message);
    if (e.code === "ER_NO_SUCH_TABLE" && /fc_other_amt/i.test(e.sqlMessage || "")) return res.status(500).json({ message: "Table fc_other_amt is missing. Run fc_other_amt.sql" });
    res.status(500).json({ message: e.code === "ER_BAD_FIELD_ERROR" && /FORECAST_SEL/.test(e.sqlMessage || "") ? "acc_mst has no FORECAST_SEL column. Run acc_forecast_sel.sql" : "The other expense accounts could not be read or saved" });
  };

  router.get("/fc-other-exp", async (req, res) => {
    try {
      const d = new Date(Date.now() + UAE_HOURS * 3600e3), y = d.getUTCFullYear(), m = d.getUTCMonth();
      const day = (mm) => new Date(Date.UTC(y, mm, 1)).toISOString().slice(0, 10);
      const typed = {};                // amounts typed for the weeks still to come: { account: { date: amount } }
      (await query("SELECT ACC_CODE, DATE_FORMAT(PAY_DATE, '%Y-%m-%d') AS D, AMOUNT FROM fc_other_amt WHERE PAY_DATE >= ?", [d.toISOString().slice(0, 10)]))
        .forEach((t) => { (typed[s(t.ACC_CODE)] = typed[s(t.ACC_CODE)] || {})[t.D] = Number(t.AMOUNT); });
      const withAmt = Object.keys(typed);
      const rows = await query(
        `SELECT a.ACC_CODE, a.ACC_HEAD, a.FORECAST_SEL, GREATEST(COALESCE(x.CHG, 0), 0) AS CHG
           FROM acc_mst a
           LEFT JOIN (SELECT ACC_CODE, SUM(CASE WHEN DB_CR = 'D' THEN AMOUNT ELSE 0 END) AS CHG
                   FROM tran_acc WHERE DATTE >= ? AND DATTE < ? AND TRAN_TYPE <> ? GROUP BY ACC_CODE) x ON x.ACC_CODE = a.ACC_CODE
          WHERE COALESCE(a.MONTHLY_EXP, 'N') <> 'Y' AND (x.CHG > 0.005${withAmt.length ? " OR a.ACC_CODE IN (?)" : ""})
            AND ${LEFT_OUT.map(() => "a.ACC_CODE NOT LIKE ?").join(" AND ")}
            AND EXISTS (SELECT 1 FROM rpln_mst r WHERE r.REPORT_LN = a.REPORT_LN AND r.PRIMARY_GROUP >= ?)
          ORDER BY CHG DESC, a.ACC_CODE`, [day(m - MONTHS), day(m), YEAR_END, ...(withAmt.length ? [withAmt] : []), ...LEFT_OUT.map((p) => `${p}%`), EXPENSE_FROM]);
      res.json({
        months: MONTHS,
        rows: rows.map((r) => ({
          C: s(r.ACC_CODE), P: s(r.ACC_HEAD) || s(r.ACC_CODE), T: Math.round(r.CHG * 100) / 100, M: Math.round((r.CHG / MONTHS) * 100) / 100, S: r.FORECAST_SEL === "Y",
          X: typed[s(r.ACC_CODE)] || {},
          SAL: /\b(SALARY|SALARIES|WAGES)\b/i.test(s(r.ACC_HEAD)),      // already in the Salaries line
        })),
      });
    } catch (e) { fail(res, e); }
  });

  router.post("/fc-other-exp", async (req, res) => {
    const acode = s(req.body && req.body.acode), on = !!(req.body && req.body.on === true);
    if (!acode) return res.status(400).json({ message: "Account code is required" });
    if (on && isOut(acode)) return res.status(400).json({ message: `${acode} is a material cost account. It is not part of Other expenses` });
    try {
      const r = await query(
        `UPDATE acc_mst SET FORECAST_SEL = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE ACC_CODE = ?${on ? " AND COALESCE(MONTHLY_EXP, 'N') <> 'Y'" : ""}`,
        [on ? "Y" : "N", s(req.user && req.user.username).slice(0, 30) || null, acode]);
      if (!r.affectedRows) return res.status(409).json({ message: `${acode} is now ticked Monthly Exp. in Account Master, or is not found. Press Refresh` });
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  router.post("/fc-other-exp/amt", async (req, res) => {
    const b = req.body || {}, acode = s(b.acode), dates = Array.isArray(b.dates) ? [...new Set(b.dates)] : [], amount = b.amount;
    const isDay = (x) => typeof x === "string" && /^\d{4}-\d\d-\d\d$/.test(x) && !isNaN(Date.parse(x)) && new Date(x).toISOString().slice(0, 10) === x;
    if (!acode || !dates.length || dates.length > 60 || !dates.every(isDay)) return res.status(400).json({ message: "Account and week are required" });
    if (amount !== null && !(typeof amount === "number" && amount >= 0 && amount < 1e11)) return res.status(400).json({ message: "Amount must be 0 or more" });
    try {
      if (amount === null) await query("DELETE FROM fc_other_amt WHERE ACC_CODE = ? AND PAY_DATE IN (?)", [acode, dates]);
      else {
        const acc = await query("SELECT 1 FROM acc_mst WHERE ACC_CODE = ?", [acode]);
        if (!acc.length || isOut(acode)) return res.status(400).json({ message: `${acode} is not an account of Other expenses` });
        const by = s(req.user && req.user.username).slice(0, 30) || null, v = Math.round(amount * 100) / 100, now = new Date();
        await query("INSERT INTO fc_other_amt (ACC_CODE, PAY_DATE, AMOUNT, LAST_EDITED_BY, LAST_EDITED_ON) VALUES ? ON DUPLICATE KEY UPDATE AMOUNT = VALUES(AMOUNT), LAST_EDITED_BY = VALUES(LAST_EDITED_BY), LAST_EDITED_ON = VALUES(LAST_EDITED_ON)",
          [dates.map((x) => [acode, x, v, by, now])]);
      }
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  return router;
};
