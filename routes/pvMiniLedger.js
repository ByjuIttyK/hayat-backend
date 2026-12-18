// routes/pvMiniLedger.js — mini ledger of one account for the P.V. screen  18-Dec-2026
// GET /api/pv-mini-ledger/:acode?from=YYYY-MM-DD&to=YYYY-MM-DD[&exType=04&exNo=0000004638]
//   opening : one row per job — balance before `from`, Cr positive (payable)
//   rows    : tran_acc lines in the period, in ledger order
// exType / exNo leave the voucher being edited out of the balance.
// Read only. Mount in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/pvMiniLedger")(connection));
const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const isIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

  router.get("/pv-mini-ledger/:acode", async (req, res) => {
    const acode = String(req.params.acode || "").trim();
    const { from, to } = req.query;
    if (!acode || !isIso(from) || !isIso(to)) {
      return res.status(400).json({ error: "Account, from and to dates are required" });
    }
    const exType = String(req.query.exType || "").trim();
    const exNo = String(req.query.exNo || "").trim();
    const skipOwn = exType && exNo;
    const exSql = skipOwn ? " AND NOT (a.TRAN_TYPE = ? AND a.VCHR_NO = ?)" : "";
    const exPar = skipOwn ? [exType, exNo] : [];

    try {
      const db = connection.promise();
      const [[opening], [rows]] = await Promise.all([
        db.query(
          `SELECT TRIM(IFNULL(a.JOB_NO, '')) AS JOB,
                  SUM(CASE WHEN a.DB_CR = 'C' THEN a.AMOUNT ELSE -a.AMOUNT END) AS BAL
             FROM tran_acc a
            WHERE a.ACC_CODE = ? AND a.DATTE < ?${exSql}
            GROUP BY TRIM(IFNULL(a.JOB_NO, ''))`,
          [acode, from, ...exPar]
        ),
        db.query(
          `SELECT a.TRAN_TYPE, t.TYPE_ABBR, a.VCHR_NO, a.SR_NO,
                  DATE_FORMAT(a.DATTE, '%d/%m/%Y') AS DATTE,
                  TRIM(IFNULL(a.JOB_NO, '')) AS JOB, a.NARRATION1, a.NARRATION2,
                  CASE WHEN a.DB_CR = 'D' THEN a.AMOUNT ELSE 0 END AS AMOUNT_DR,
                  CASE WHEN a.DB_CR = 'C' THEN a.AMOUNT ELSE 0 END AS AMOUNT_CR
             FROM tran_acc a
             LEFT JOIN tran_type t ON t.TRAN_TYPE = a.TRAN_TYPE
            WHERE a.ACC_CODE = ? AND a.DATTE >= ? AND a.DATTE < DATE_ADD(?, INTERVAL 1 DAY)${exSql}
            ORDER BY DATE(a.DATTE), a.TRAN_TYPE, a.VCHR_NO, a.SR_NO`,
          [acode, from, to, ...exPar]
        ),
      ]);
      res.json({ opening, rows });
    } catch (err) {
      console.error("pv-mini-ledger error", err);
      res.status(500).json({ error: "Ledger could not be read" });
    }
  });

  return router;
};
