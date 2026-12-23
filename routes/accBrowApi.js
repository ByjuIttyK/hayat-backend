// routes/accBrowApi.js - Account Master browser: monthly expense and schedule ticks, mini ledger   23-Dec-2026
//
// Register in HayatDb.js with the other routes:
//   app.use("/api", authMiddleware, require("./routes/accBrowApi")(connection));
//
//   GET  /api/acc-monthly                               report lines that are expenses, and the accounts ticked
//   POST /api/acc-monthly        { acode | acodes[], on, field? }  tick / untick one account, or many at once
//                                                       field "M" (default) = MONTHLY_EXP, "S" = SCHEDULE_REQ
//   GET  /api/acc-mini-ledger    ?acode&from&to         opening balance and lines (yyyy-mm-dd)
const express = require("express");

const EXPENSE_FROM = "04";      // rpln_mst.PRIMARY_GROUP from here on = expenses

module.exports = function (connection) {
  const router = express.Router();

  const query = (sql, params) =>
    new Promise((resolve, reject) => connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
  const fail = (res, where, err, msg) => { console.error("accBrow " + where, err); res.status(500).json({ error: msg }); };
  const s = (v) => String((Array.isArray(v) ? v[0] : v) ?? "").trim();
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);

  router.get("/acc-monthly", async (req, res) => {
    try {
      const [lines, marks] = await Promise.all([
        query("SELECT DISTINCT REPORT_LN FROM rpln_mst WHERE PRIMARY_GROUP >= ?", [EXPENSE_FROM]),
        query("SELECT ACC_CODE, MONTHLY_EXP, SCHEDULE_REQ FROM acc_mst WHERE MONTHLY_EXP = 'Y' OR SCHEDULE_REQ = 'Y'", []),
      ]);
      res.json({
        lines: lines.map((r) => s(r.REPORT_LN)),
        ticked: marks.filter((r) => r.MONTHLY_EXP === "Y").map((r) => r.ACC_CODE),
        sched: marks.filter((r) => r.SCHEDULE_REQ === "Y").map((r) => r.ACC_CODE),
      });
    } catch (e) { fail(res, "monthly list", e, "Could not read the monthly expense marks"); }
  });

  // Schedule is a sub-choice of Monthly Exp., so ticking Schedule ticks both.
  router.post("/acc-monthly", async (req, res) => {
    const on = req.body?.on === true, sched = req.body?.field === "S", many = Array.isArray(req.body?.acodes);
    const codes = [...new Set((many ? req.body.acodes : [req.body?.acode]).map(s).filter(Boolean))];
    if (!codes.length) return res.status(400).json({ error: "Account code is required" });
    try {
      const rows = await query(
        "SELECT a.ACC_CODE, EXISTS (SELECT 1 FROM rpln_mst r WHERE r.REPORT_LN = a.REPORT_LN AND r.PRIMARY_GROUP >= ?) AS EXPENSE FROM acc_mst a WHERE a.ACC_CODE IN (?)",
        [EXPENSE_FROM, codes]);
      if (!many && !rows.length) return res.status(404).json({ error: `Account ${codes[0]} is not found. Save it first.` });
      const good = rows.filter((r) => !on || Number(r.EXPENSE)).map((r) => r.ACC_CODE);
      if (!good.length) return res.status(400).json({ error: many ? "None of these is an expense account" : `${codes[0]} is not an expense account` });
      const yn = on ? "Y" : "N";
      const set = !sched ? "MONTHLY_EXP = ?" : on ? "MONTHLY_EXP = 'Y', SCHEDULE_REQ = ?" : "SCHEDULE_REQ = ?";
      const differs = !sched ? "MONTHLY_EXP <> ?" : on ? "(MONTHLY_EXP <> 'Y' OR SCHEDULE_REQ <> ?)" : "SCHEDULE_REQ <> ?";
      const r = await query(`UPDATE acc_mst SET ${set}, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE ACC_CODE IN (?) AND ${differs}`,
        [yn, s(req.user?.username).slice(0, 30) || null, good, yn]);
      res.json({ ok: true, changed: r.affectedRows });
    } catch (e) { fail(res, "monthly save", e, "Could not save the mark"); }
  });

  // Opening = entries strictly before the From date, as in the Trial Balance
  router.get("/acc-mini-ledger", async (req, res) => {
    const acode = s(req.query.acode), from = s(req.query.from), to = s(req.query.to);
    if (!acode || !isDate(from) || !isDate(to)) return res.status(400).json({ error: "Account and period are required" });
    try {
      const [open, rows] = await Promise.all([
        query("SELECT SUM(CASE WHEN DB_CR = 'D' THEN AMOUNT ELSE -AMOUNT END) AS BAL FROM tran_acc WHERE ACC_CODE = ? AND DATTE < ?", [acode, from]),
        query("SELECT a.TRAN_TYPE, t.TYPE_ABBR, a.VCHR_NO, DATE_FORMAT(a.DATTE,'%d/%m/%Y') AS DATTE, a.JOB_NO, a.NARRATION1, a.NARRATION2, a.DB_CR, a.AMOUNT " +
              "  FROM tran_acc a LEFT JOIN tran_type t ON t.TRAN_TYPE = a.TRAN_TYPE " +
              " WHERE a.ACC_CODE = ? AND a.DATTE BETWEEN ? AND ? ORDER BY a.DATTE, a.TRAN_TYPE, a.VCHR_NO, a.SR_NO", [acode, from, to]),
      ]);
      res.json({ opening: Number(open[0]?.BAL) || 0, rows });
    } catch (e) { fail(res, "mini ledger", e, "Could not read the ledger"); }
  });

  return router;
};
