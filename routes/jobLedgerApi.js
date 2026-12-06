// routes/jobLedgerApi.js
// Job lookup + accounting period for the Job Ledger screen.
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/jobLedgerApi")(connection));
const express = require("express");

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params = []) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)))
    );

  const JOB_SELECT = `
    SELECT j.JOB_NO,
           j.PROJ_NAME,
           j.CUST_CODE,
           c.CUST_NAME,
           j.LPO_NO,
           DATE_FORMAT(j.LPO_DATE,         '%d/%m/%Y') AS LPO_DATE,
           DATE_FORMAT(j.START_DATE,       '%d/%m/%Y') AS START_DATE,
           DATE_FORMAT(j.START_DATE,       '%Y-%m-%d') AS START_ISO,
           DATE_FORMAT(j.DATE_OF_APPROVAL, '%d/%m/%Y') AS DATE_OF_APPROVAL,
           DATE_FORMAT(j.CLOSED_DATE,      '%d/%m/%Y') AS CLOSED_DATE,
           j.CONTRACT_AMT,
           j.CURR_CODE,
           j.DESIGNER,
           j.SMAN_CODE,
           j.QUOT_REF,
           j.PLACE_OF_DLV,
           j.CONTACT_PER,
           j.CONTACT_NO,
           j.DIV_CODE,
           j.DETAILS,
           CASE
             WHEN IFNULL(j.CANCEL_IND,'N')   = 'Y' THEN 'CANCELLED'
             WHEN IFNULL(j.CLOSED,'N')       = 'Y' THEN 'CLOSED'
             WHEN IFNULL(j.JOB_APPROVED,'N') = 'Y' THEN 'APPROVED'
             ELSE 'OPEN'
           END AS JOB_STATUS
      FROM job_card j
      LEFT JOIN cus_mst c ON c.CUST_CODE = j.CUST_CODE`;

  // GET /api/joblookup?q=switch dubai&status=OPEN|CLOSED|ALL&limit=200
  // Every word typed must match at least one of: job no, project, customer code/name, LPO no, quotation ref.
  router.get("/joblookup", async (req, res) => {
    try {
      const text = String(req.query.q || "").trim();
      const status = String(req.query.status || "OPEN").toUpperCase();
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);

      const where = [];
      const params = [];

      text.split(/\s+/).filter(Boolean).slice(0, 6).forEach((word) => {
        const like = `%${word}%`;
        where.push(`(j.JOB_NO LIKE ? OR j.PROJ_NAME LIKE ? OR j.CUST_CODE LIKE ?
                     OR c.CUST_NAME LIKE ? OR j.LPO_NO LIKE ? OR j.QUOT_REF LIKE ?)`);
        params.push(like, like, like, like, like, like);
      });

      if (status === "OPEN") {
        where.push(`IFNULL(j.CLOSED,'N') <> 'Y' AND IFNULL(j.CANCEL_IND,'N') <> 'Y'`);
      } else if (status === "CLOSED") {
        where.push(`(IFNULL(j.CLOSED,'N') = 'Y' OR IFNULL(j.CANCEL_IND,'N') = 'Y')`);
      }

      const sql = `${JOB_SELECT}
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY j.START_DATE DESC, j.JOB_NO DESC
        LIMIT ${limit}`;

      res.json(await q(sql, params));
    } catch (err) {
      console.error("joblookup error:", err);
      res.status(500).json({ error: "Job lookup failed" });
    }
  });

  // GET /api/joblookup/:jobNo  – one job (used to validate a typed Job No.)
  router.get("/joblookup/:jobNo", async (req, res) => {
    try {
      const rows = await q(`${JOB_SELECT} WHERE j.JOB_NO = ?`, [req.params.jobNo.trim()]);
      if (!rows.length) return res.status(404).json({ error: "Job not found" });
      res.json(rows[0]);
    } catch (err) {
      console.error("joblookup/:jobNo error:", err);
      res.status(500).json({ error: "Job fetch failed" });
    }
  });

  // GET /api/jobledger/period – current accounting period (ac_period is a single row)
  router.get("/jobledger/period", async (_req, res) => {
    try {
      const rows = await q(
        `SELECT DATE_FORMAT(START_DATE,'%Y-%m-%d') AS START_ISO,
                DATE_FORMAT(END_DATE,  '%Y-%m-%d') AS END_ISO
           FROM ac_period LIMIT 1`
      );
      res.json(rows[0] || null);
    } catch (err) {
      console.error("jobledger/period error:", err);
      res.status(500).json({ error: "Period fetch failed" });
    }
  });

  return router;
};
