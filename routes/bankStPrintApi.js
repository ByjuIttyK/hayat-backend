// routes/bankStPrintApi.js — 09-Dec-2026
// Data for the Bank Statement Entries print (BankStPrint.ts): the saved batch, its lines in
// statement order, and the bank account's name.
//
//   GET /api/bank-st-print/:batchNo
//   → { hdr, bank: { AC_CODE, AC_HEAD } | null, lines: [...] }
//
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/bankStPrintApi")(connection));

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise ? connection.promise() : connection;

  router.get("/bank-st-print/:batchNo", async (req, res) => {
    const batchNo = String(req.params.batchNo || "").trim();
    if (!batchNo) return res.status(400).json({ error: "batchNo is required" });
    try {
      const [[hdr]] = await db.query(
        `SELECT BATCH_NO, DATE_FORMAT(BATCH_DATE, '%Y-%m-%d') AS BATCH_DATE, BANK_CODE, FILE_NAME,
                DATE_FORMAT(ST_FROM, '%Y-%m-%d') AS ST_FROM, DATE_FORMAT(ST_TO, '%Y-%m-%d') AS ST_TO,
                OPENING_BAL, CLOSING_BAL, LINE_COUNT, POSTED_COUNT, STATUS, REMARKS,
                CREATED_BY, DATE_FORMAT(CREATED_ON, '%d/%m/%Y %H:%i') AS CREATED_ON,
                LAST_EDITED_BY, DATE_FORMAT(LAST_EDITED_ON, '%d/%m/%Y %H:%i') AS LAST_EDITED_ON,
                APPROVED_BY, DATE_FORMAT(APPROVED_ON, '%d/%m/%Y %H:%i') AS APPROVED_ON
           FROM bank_st_batch WHERE BATCH_NO = ?`,
        [batchNo]
      );
      if (!hdr) return res.status(404).json({ error: `Batch ${batchNo} not found` });

      // bank G/L account name (BANK_CODE is matched against ac_list; null when it is another code)
      const [[bank]] = await db.query("SELECT AC_CODE, AC_HEAD FROM ac_list WHERE AC_CODE = ? LIMIT 1", [hdr.BANK_CODE]);

      // SELECT * so a BALANCE column (if added later) comes along without changing this route
      const [lines] = await db.query(
        `SELECT d.*, DATE_FORMAT(d.TXN_DATE, '%Y-%m-%d') AS TXN_DATE, DATE_FORMAT(d.VCHR_DATE, '%Y-%m-%d') AS VCHR_DATE
           FROM bank_st_batch_dtl d
          WHERE d.BATCH_NO = ?
          ORDER BY d.LINE_NO`,
        [batchNo]
      );
      res.json({ hdr, bank: bank || null, lines });
    } catch (err) {
      console.error("bank-st-print:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
