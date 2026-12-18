// routes/jobPanelInvQuot.js
// GET /api/job-panel-invquot/:jobNo
//
// Per panel of a job:
//   inv  : invoiced value incl. VAT, from fab_inv_dtl (cancelled invoices left out)
//          = SUM( (INV_QTY * INV_RATE * CONTRACT_AMT_PERCENT/100 - DIS_COUNT) * (1 + VAT_PERC/100) )
//          — same as the "Total Amount" column on the Fabrication Invoice screen.
//   quot : quotation value incl. VAT from quot_item (QTY * RATE), less the quot_hdr
//          header discount spread over the lines (DISCOUNT / AMOUNT), plus quot_hdr.VAT_PERC.
//   mat  : material cost from tran_acc, TRAN_TYPE '21' (store issues), debit lines,
//          by JOB_NO and PANEL_NO — the same lines Transaction Query shows.
//   dlv  : qty delivered, SUM(fab_do_dtl.INV_QTY) for the job's DOs (fab_do_hdr.JOB_NO),
//          cancelled DOs left out.
//
// Panel numbers are keyed as LPAD(TRIM(x), 4, '0') on every side, because
// job_panels.SR_NO, quot_item.SR_NO and fab_inv_dtl.PANEL_NO hold "1", "001"
// or "0001" depending on where they were keyed.
//
// Register in HayatDb.js:
//   app.use("/api", require("./routes/jobPanelInvQuot")(connection));

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();

  const run = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)))
    );

  router.get("/job-panel-invquot/:jobNo", async (req, res) => {
    const jobNo = String(req.params.jobNo || "").trim();
    if (!jobNo) return res.status(400).json({ error: "jobNo required" });

    const invSql = `
      SELECT LPAD(TRIM(d.PANEL_NO), 4, '0') AS PANEL_NO,
             ROUND(SUM(
               ( IFNULL(d.INV_QTY, 0) * IFNULL(d.INV_RATE, 0)
                 * IF(IFNULL(h.CONTRACT_AMT_PERCENT, 0) = 0, 100, h.CONTRACT_AMT_PERCENT) / 100
                 - IFNULL(d.DIS_COUNT, 0) )
               * (1 + IFNULL(d.VAT_PERC, 0) / 100)
             ), 2) AS INV_AMT
        FROM fab_inv_hdr h
        JOIN fab_inv_dtl d ON d.INV_NO = h.INV_NO
       WHERE h.JOB_NO = ?
         AND IFNULL(h.INV_CANCELLED, 'N') <> 'Y'
         AND TRIM(IFNULL(d.PANEL_NO, '')) <> ''
       GROUP BY LPAD(TRIM(d.PANEL_NO), 4, '0')`;

    const quotSql = `
      SELECT LPAD(TRIM(qi.SR_NO), 4, '0') AS PANEL_NO,
             ROUND(SUM(IFNULL(qi.QTY, 0) * IFNULL(qi.RATE, 0))
                   * (1 - IF(IFNULL(qh.AMOUNT, 0) = 0, 0, IFNULL(qh.DISCOUNT, 0) / qh.AMOUNT))
                   * (1 + IFNULL(qh.VAT_PERC, 0) / 100), 2) AS QUOT_AMT
        FROM job_card j
        JOIN quot_item qi ON qi.QUOT_NO = j.QUOT_REF
        LEFT JOIN quot_hdr qh ON qh.QUOT_NO = qi.QUOT_NO
       WHERE j.JOB_NO = ?
       GROUP BY LPAD(TRIM(qi.SR_NO), 4, '0'), qh.AMOUNT, qh.DISCOUNT, qh.VAT_PERC`;

    // Material cost posted to the job's W.I.P. by store issues: tran_acc TRAN_TYPE 21,
    // debit side only (each SIV voucher is Dr W.I.P. / Cr Inventory for the same amount).
    const matSql = `
      SELECT LPAD(TRIM(t.PANEL_NO), 4, '0') AS PANEL_NO,
             ROUND(SUM(CASE WHEN t.DB_CR = 'D' THEN IFNULL(t.AMOUNT, 0) ELSE 0 END), 2) AS MAT_COST
        FROM tran_acc t
       WHERE t.TRAN_TYPE = '21'
         AND t.JOB_NO = ?
         AND TRIM(IFNULL(t.PANEL_NO, '')) <> ''
       GROUP BY LPAD(TRIM(t.PANEL_NO), 4, '0')`;

    // Qty delivered per panel: fab_do_dtl lines of this job's DOs (job is on fab_do_hdr),
    // cancelled DOs left out.
    const dlvSql = `
      SELECT LPAD(TRIM(d.PANEL_NO), 4, '0') AS PANEL_NO,
             ROUND(SUM(IFNULL(d.INV_QTY, 0)), 2) AS DLV_QTY
        FROM fab_do_hdr h
        JOIN fab_do_dtl d ON d.INV_NO = h.INV_NO
       WHERE h.JOB_NO = ?
         AND IFNULL(h.INV_CANCELLED, 'N') <> 'Y'
         AND TRIM(IFNULL(d.PANEL_NO, '')) <> ''
       GROUP BY LPAD(TRIM(d.PANEL_NO), 4, '0')`;

    try {
      const [inv, quot, mat, dlv] = await Promise.all([
        run(invSql, [jobNo]), run(quotSql, [jobNo]), run(matSql, [jobNo]), run(dlvSql, [jobNo]),
      ]);
      res.json({ inv, quot, mat, dlv });
    } catch (err) {
      console.error("job-panel-invquot error:", err);
      res.status(500).json({ error: err.message });
    }
  });

router.get("/quot-panel-jobs", (req, res) => {
  const base = String(req.query.quot || "").trim().split("/")[0];
  const job = String(req.query.job || "").trim();
  if (!base) return res.json([]);
  connection.query(
    `SELECT LPAD(TRIM(p.SR_NO), 4, '0') AS PANEL_NO,
            GROUP_CONCAT(DISTINCT j.JOB_NO ORDER BY j.JOB_NO SEPARATOR ', ') AS JOBS
       FROM job_card j
       JOIN job_panels p ON p.JOB_NO = j.JOB_NO
      WHERE (j.QUOT_REF = ? OR j.QUOT_REF LIKE CONCAT(?, '/%'))
        AND j.JOB_NO <> ?
        AND IFNULL(j.CANCEL_IND, 'N') <> 'Y'
        AND TRIM(IFNULL(p.SR_NO, '')) <> ''
      GROUP BY LPAD(TRIM(p.SR_NO), 4, '0')`,
    [base, base, job],
    (err, rows) => {
      if (err) {
        console.error("quot-panel-jobs error", err);
        return res.status(500).json({ message: "Query error" });
      }
      res.json(rows);
    }
  );
});

  return router;
};
