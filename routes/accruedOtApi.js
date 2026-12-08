// routes/accruedOtApi.js — 08-Dec-2026
// Balance of an employee's Accrued Salary A/c (payroll_mst.ACCRUED_SAL_AC) in tran_acc up to a date.
// Used by PayslipPrint (B = last month's OT, paid one month later).
//
//   GET /api/accrued-ot/:empCode?upto=yyyy-mm-dd
//   → { empCode, acCode, upto, balance }   balance = Cr − Dr (positive = Cr balance)
//
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/accruedOtApi")(connection));

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise ? connection.promise() : connection;

  router.get("/accrued-ot/:empCode", async (req, res) => {
    const empCode = String(req.params.empCode || "").trim();
    const upto = String(req.query.upto || "").slice(0, 10);
    if (!empCode || !/^\d{4}-\d{2}-\d{2}$/.test(upto)) {
      return res.status(400).json({ error: "empCode and upto (yyyy-mm-dd) are required" });
    }
    try {
      const [[emp]] = await db.query("SELECT ACCRUED_SAL_AC FROM payroll_mst WHERE EMP_CODE = ?", [empCode]);
      const acCode = String(emp?.ACCRUED_SAL_AC || "").trim();
      if (!acCode) return res.json({ empCode, acCode: "", upto, balance: 0 });

      // tran_acc: one amount column + DB_CR flag; account ACC_CODE; date DATTE
      const [[row]] = await db.query(
        `SELECT COALESCE(SUM(CASE WHEN DB_CR = 'C' THEN AMOUNT ELSE -AMOUNT END), 0) AS balance
           FROM tran_acc
          WHERE ACC_CODE = ? AND DATTE <= ?`,
        [acCode, upto]
      );
      res.json({ empCode, acCode, upto, balance: Math.round(Number(row?.balance || 0) * 100) / 100 });
    } catch (err) {
      console.error("accrued-ot:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
