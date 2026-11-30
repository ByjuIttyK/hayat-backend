// routes/dashFlipRoutes.js — two extra dashboard queries for the flip cards
//   GET /api/dash/bank-position   balance of each bank / cash account as on today
//   GET /api/dash/wip-jobs        top 5 jobs by W.I.P. balance, plus total and job count
// Register in HayatDb.js:  app.use("/api", require("./routes/dashFlipRoutes")(connection));
//
// ---- CHECK THESE FOUR SETTINGS AGAINST YOUR CHART OF ACCOUNTS / tran_acc BEFORE DEPLOYING ----
const AMT_COL = "AMOUNT";                         // tran_acc's single amount column (sign from DB_CR)
const BANK_PREFIXES = ["111-011-"];               // acc_mst.ACC_CODE prefixes of bank accounts
const CASH_PREFIXES = ["111-010-"];               // acc_mst.ACC_CODE prefixes of cash / petty cash
const WIP_ACC_CODES = ["114-001-0-001"];          // W.I.P. account(s) in the G/L
const JOB_COL = "JOB_NO";                         // tran_acc column holding the job no.
// -------------------------------------------------------------------------------------------

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const q = (sql, params = []) =>
    new Promise((res, rej) => connection.query(sql, params, (e, r) => (e ? rej(e) : res(r))));

  const likeAny = (col, prefixes) => prefixes.map(() => `${col} LIKE ?`).join(" OR ");
  const amt = `CASE WHEN t.DB_CR = 'D' THEN t.${AMT_COL} ELSE -t.${AMT_COL} END`;

  router.get("/dash/bank-position", async (req, res) => {
    try {
      const all = [...BANK_PREFIXES, ...CASH_PREFIXES];
      const rows = await q(
        `SELECT a.ACC_CODE, a.ACC_HEAD,
                CASE WHEN ${likeAny("a.ACC_CODE", CASH_PREFIXES)} THEN 1 ELSE 0 END AS IS_CASH,
                ROUND(SUM(${amt}), 2) AS BAL
           FROM tran_acc t
           JOIN acc_mst a ON a.ACC_CODE = t.ACC_CODE
          WHERE (${likeAny("t.ACC_CODE", all)})
            AND t.DATTE <= CURDATE()
          GROUP BY a.ACC_CODE, a.ACC_HEAD
         HAVING ROUND(SUM(${amt}), 2) <> 0
          ORDER BY IS_CASH, BAL DESC`,
        [...CASH_PREFIXES.map((p) => p + "%"), ...all.map((p) => p + "%")]
      );
      const total = rows.reduce((s, r) => s + Number(r.BAL), 0);
      res.json({ rows, total });
    } catch (err) {
      console.error("dash/bank-position", err);
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/dash/wip-jobs", async (req, res) => {
    try {
      const marks = WIP_ACC_CODES.map(() => "?").join(",");
      const jobs = await q(
        `SELECT t.${JOB_COL} AS JOB_NO, ROUND(SUM(${amt}), 2) AS WIP
           FROM tran_acc t
          WHERE t.ACC_CODE IN (${marks})
            AND t.${JOB_COL} IS NOT NULL AND t.${JOB_COL} <> ''
          GROUP BY t.${JOB_COL}
         HAVING ROUND(SUM(${amt}), 2) > 0
          ORDER BY WIP DESC`,
        WIP_ACC_CODES
      );
      const total = jobs.reduce((s, r) => s + Number(r.WIP), 0);
      const rows = jobs.slice(0, 5).map((r) => ({ ...r, JOB_DESC: null }));  // add job description here if wanted
      res.json({ rows, total, count: jobs.length });
    } catch (err) {
      console.error("dash/wip-jobs", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
