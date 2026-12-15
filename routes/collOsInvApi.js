// routes/collOsInvApi.js — outstanding invoices of one customer (popup on Collection Follow-up)
//
//   GET /api/coll/outstanding/:cust?as_on=YYYY-MM-DD
//
// Reads v_cus_unpaid_inv, the view SP_CUS_AGEING_INV uses, with the same grouping and date rule,
// so the total and the age buckets agree with the Outstanding figure on the worklist.
// Lines with a minus balance are receipts / credits not matched to an invoice; the ageing total
// includes them, so they are returned too.
//
// Register in HayatDb.js:
//   app.use("/api", require("./routes/collOsInvApi")(connection));
const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const q = (sql, params) => new Promise((ok, no) => connection.query(sql, params, (e, r) => (e ? no(e) : ok(r))));
  const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

  router.get("/coll/outstanding/:cust", async (req, res) => {
    try {
      const cust = String(req.params.cust || "").trim();
      const asOn = String(req.query.as_on || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(asOn)) return res.status(400).json({ message: "as_on must be YYYY-MM-DD." });

      const [rows, cus, co] = await Promise.all([
        q(`SELECT x.TRAN_TYPE, tt.TYPE_ABBR, x.DOC_NO, DATE_FORMAT(x.DATTE, '%Y-%m-%d') AS DOC_DATE,
                  DATEDIFF(?, x.DATTE) AS DAYS, x.AMT, x.STLD, x.AMT - x.STLD AS BALANCE, TRIM(f.JOB_NO) AS JOB_NO,
                  IF(x.TRAN_TYPE = '06' AND COALESCE(NULLIF(f.CR_DAYS, 0), c.CR_LIMIT_DAYS, 0) > 0,
                     DATE_FORMAT(DATE_ADD(x.DATTE, INTERVAL CAST(COALESCE(NULLIF(f.CR_DAYS, 0), c.CR_LIMIT_DAYS) AS SIGNED) DAY), '%Y-%m-%d'),
                     NULL) AS DUE_DATE
             FROM (SELECT v.Acc_code AS ACC_CODE, v.Tran_type AS TRAN_TYPE, v.Vchr_no AS DOC_NO, v.Datte AS DATTE,
                          SUM(v.Dr_amt) AS AMT, SUM(IFNULL(v.Cr_amt, 0)) AS STLD
                     FROM v_cus_unpaid_inv v
                    WHERE v.Acc_code = ? AND v.Datte <= ?
                    GROUP BY v.Acc_code, v.Tran_type, v.Vchr_no, v.Datte
                   HAVING ABS(SUM(v.Dr_amt) - SUM(IFNULL(v.Cr_amt, 0))) > 0.004) x
             JOIN cus_mst c ON c.CUST_CODE = x.ACC_CODE
             LEFT JOIN fab_inv_hdr f ON f.INV_NO = x.DOC_NO AND x.TRAN_TYPE = '06'
             LEFT JOIN tran_type tt ON tt.TRAN_TYPE = x.TRAN_TYPE
            ORDER BY x.DATTE, x.DOC_NO`, [asOn, cust, asOn]),
        q("SELECT CUST_CODE, CUST_NAME FROM cus_mst WHERE CUST_CODE = ?", [cust]),
        q("SELECT NAME FROM company LIMIT 1").catch(() => []),
      ]);
      if (!cus.length) return res.status(404).json({ message: `Customer ${cust} not found.` });

      const out = rows.map((r) => ({ ...r, DAYS: Number(r.DAYS), AMT: r2(r.AMT), STLD: r2(r.STLD), BALANCE: r2(r.BALANCE) }));
      res.json({
        asOn, cust, name: cus[0].CUST_NAME, company: co[0]?.NAME || "",
        invoices: out.filter((r) => r.BALANCE > 0),
        credits: out.filter((r) => r.BALANCE < 0),
        total: r2(out.reduce((t, r) => t + r.BALANCE, 0)),
      });
    } catch (e) {
      console.error("coll/outstanding:", e.sqlMessage || e.message);
      res.status(500).json({ message: e.sqlMessage || e.message });
    }
  });

  return router;
};
