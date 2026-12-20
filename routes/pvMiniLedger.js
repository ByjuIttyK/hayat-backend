// routes/pvMiniLedger.js — mini ledger of one account for the P.V. screen  18-Dec-2026
// GET /api/pv-mini-ledger/:acode?from=YYYY-MM-DD&to=YYYY-MM-DD[&exType=04&exNo=0000004638]
//   opening : one row per job — balance before `from`, Cr positive (payable)
//   rows    : tran_acc lines in the period, in ledger order
// exType / exNo leave the voucher being edited out of the balance.
//   settled : per document of those rows, the total already settled in adj_dtl
//             (STLD_TYPE + STLD_DOC), leaving out the voucher being edited
//   narLen  : width of tran_acc.NARRATION1, so a narration made from the picked
//             entries always fits (20-Dec-2026)
// Read only. Mount in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/pvMiniLedger")(connection));
const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const isIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

  let narLen = 0;      // read once
  const narWidth = async (db) => {
    if (narLen) return narLen;
    try {
      const [r] = await db.query(
        `SELECT CHARACTER_MAXIMUM_LENGTH AS LEN FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tran_acc' AND COLUMN_NAME = 'NARRATION1'`
      );
      narLen = Number(r[0]?.LEN) || 0;
    } catch (err) {
      console.error("pv-mini-ledger narration width", err.message);
    }
    return narLen;
  };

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
      const [[opening], [rows], [settled]] = await Promise.all([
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
        // Invoices (06 / 07) belong to one party. Any other type, e.g. a JV, can
        // carry several accounts, so there only this account's settlements count.
        db.query(
          `SELECT d.STLD_TYPE, d.STLD_DOC, SUM(d.STLD_AMT) AS STLD
             FROM (SELECT DISTINCT TRAN_TYPE, VCHR_NO
                     FROM tran_acc
                    WHERE ACC_CODE = ? AND DATTE >= ? AND DATTE < DATE_ADD(?, INTERVAL 1 DAY)) a
             JOIN adj_dtl d ON d.STLD_TYPE = a.TRAN_TYPE AND d.STLD_DOC = a.VCHR_NO
            WHERE (d.STLD_TYPE IN ('06', '07') OR IFNULL(d.ACC_CODE, '') IN ('', ?))
              ${skipOwn ? "AND NOT (IFNULL(d.SOURCE_TYPE, '') = ? AND IFNULL(d.SOURCE_DOC, '') = ?)" : ""}
            GROUP BY d.STLD_TYPE, d.STLD_DOC`,
          [acode, from, to, acode, ...exPar]
        ),
      ]);
      res.json({ opening, rows, settled, narLen: await narWidth(db) });
    } catch (err) {
      console.error("pv-mini-ledger error", err);
      res.status(500).json({ error: "Ledger could not be read" });
    }
  });

  return router;
};
