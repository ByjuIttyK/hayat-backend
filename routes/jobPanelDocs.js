// routes/jobPanelDocs.js
// GET /api/job-panel-docs/:jobNo
//   → { inv: [...], do: [...] }
// Invoice lines (fab_inv_dtl + fab_inv_hdr) and DO lines (fab_do_dtl + fab_do_hdr)
// of one job, all panels. The Job Query screen filters them by the selected panel
// on the client (PANEL_NO is matched by value: "0001" = "001" = "1").
// Cancelled invoices / DOs (INV_CANCELLED = 'Y') are left out.
//
// Register in HayatDb.js:
//   app.use("/api", require("./routes/jobPanelDocs")(connection));

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)))
    );

  router.get("/job-panel-docs/:jobNo", async (req, res) => {
    const jobNo = String(req.params.jobNo || "").trim();
    if (!jobNo) return res.status(400).json({ error: "Job No required" });

    try {
      const [inv, dos] = await Promise.all([
        q(
          `SELECT d.INV_NO,
                  DATE_FORMAT(h.INV_DATE, '%Y-%m-%d') AS INV_DATE,
                  d.SR_NO, d.PANEL_NO, d.INV_ITEM_DESC,
                  d.INV_QTY, d.INV_UNIT, d.INV_RATE,
                  ROUND(IFNULL(d.INV_QTY, 0) * IFNULL(d.INV_RATE, 0), 2) AS AMOUNT
             FROM fab_inv_dtl d
             JOIN fab_inv_hdr h ON h.INV_NO = d.INV_NO
            WHERE h.JOB_NO = ?
              AND IFNULL(h.INV_CANCELLED, 'N') <> 'Y'
            ORDER BY h.INV_DATE, d.INV_NO, d.SR_NO`,
          [jobNo]
        ),
        // fab_do_hdr / fab_do_dtl keep the DO number in INV_NO and its date in INV_DATE
        q(
          `SELECT d.INV_NO AS DO_NO,
                  DATE_FORMAT(h.INV_DATE, '%Y-%m-%d') AS DO_DATE,
                  d.SR_NO, d.PANEL_NO, d.ITEM_CODE, d.INV_ITEM_DESC,
                  d.INV_QTY, d.INV_UNIT
             FROM fab_do_dtl d
             JOIN fab_do_hdr h ON h.INV_NO = d.INV_NO
            WHERE h.JOB_NO = ?
              AND IFNULL(h.INV_CANCELLED, 'N') <> 'Y'
            ORDER BY h.INV_DATE, d.INV_NO, CAST(d.SR_NO AS UNSIGNED)`,
          [jobNo]
        ),
      ]);
      res.json({ inv, do: dos });
    } catch (err) {
      console.error("job-panel-docs error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
