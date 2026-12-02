// routes/jobPanelInvQuot.js
// GET /api/job-panel-invquot/:jobNo
//
// Per panel of a job:
//   inv  : invoiced value incl. VAT, from fab_inv_dtl (cancelled invoices left out)
//          = SUM( (INV_QTY * INV_RATE * CONTRACT_AMT_PERCENT/100 - DIS_COUNT) * (1 + VAT_PERC/100) )
//          — same as the "Total Amount" column on the Fabrication Invoice screen.
//   quot : quotation value incl. VAT from quot_item (QTY * RATE), less the quot_hdr
//          header discount spread over the lines (DISCOUNT / AMOUNT), plus quot_hdr.VAT_PERC.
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

    try {
      const [inv, quot] = await Promise.all([run(invSql, [jobNo]), run(quotSql, [jobNo])]);
      res.json({ inv, quot });
    } catch (err) {
      console.error("job-panel-invquot error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
