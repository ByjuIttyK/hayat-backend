// routes/jobSretApi.js — Sales Return total per job, for the Job List (JobQueryScreen)
//
// Register in HayatDb.js:
//   const jobSretApi = require("./routes/jobSretApi");
//   app.use("/api", jobSretApi(connection));
//
// GET /api/jobSret-all  →  [{ JOB_NO, SRET_AMT }]
//   SRET_AMT = Σ sret_hdr.NET_AMT (falls back to AMOUNT where NET_AMT is empty).
//   Job: sret_hdr.JOB_NO, or — when that is blank — the job of the invoice the
//   return was made against (fab_inv_hdr.JOB_NO via sret_hdr.INV_NO).

module.exports = function (connection) {
  const router = require("express").Router();
  const db = typeof connection.promise === "function" ? connection.promise() : connection;

  router.get("/jobSret-all", async (_req, res) => {
    try {
      const [rows] = await db.query(
        `SELECT j.JOB_NO, ROUND(SUM(j.AMT), 2) AS SRET_AMT
           FROM (SELECT COALESCE(NULLIF(TRIM(s.JOB_NO), ''), TRIM(f.JOB_NO)) AS JOB_NO,
                        COALESCE(s.NET_AMT, s.AMOUNT, 0) AS AMT
                   FROM sret_hdr s
                   LEFT JOIN fab_inv_hdr f ON f.INV_NO = s.INV_NO) j
          WHERE j.JOB_NO IS NOT NULL AND j.JOB_NO <> ''
          GROUP BY j.JOB_NO`);
      res.json(rows.map((r) => ({ JOB_NO: String(r.JOB_NO), SRET_AMT: Number(r.SRET_AMT) || 0 })));
    } catch (e) {
      console.error("jobSret-all", e);
      res.status(500).json({ message: e.sqlMessage || e.message });
    }
  });

  return router;
};
