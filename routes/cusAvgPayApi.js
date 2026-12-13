/* ══════════════════════════════════════════════════════════════════
   Customer Avg Payment Days — from adj_dtl
   Register in HayatDb.js:
     app.use("/api", require("./routes/cusAvgPayApi")(connection));

   adj_dtl:  SOURCE_*  = the receipt (RV)           SOURCE_TYPE in ('03','01')
             STLD_*    = the invoice it settles     STLD_DATE = invoice date
   Days     = SOURCE_DATE − STLD_DATE  (advance receipts count as 0 days)
   Index    = Σ(STLD_AMT × Days) ÷ Σ STLD_AMT   (weighted by amount)
   Period   = receipts dated in the last N months up to the as-on date.

   GET /api/cus-avg-pay?as_on=YYYY-MM-DD&months=12        one row per customer
   GET /api/cus-avg-pay/:acc?as_on=YYYY-MM-DD&months=12   settlement lines
══════════════════════════════════════════════════════════════════ */
const express = require("express");

const RV_TYPES = ["03", "01"];

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

  /* as_on defaults to today; months 1–60, default 12 */
  const period = (req) => {
    const asOn = /^\d{4}-\d{2}-\d{2}$/.test(req.query.as_on || "")
      ? req.query.as_on
      : new Date().toISOString().slice(0, 10);
    const m = parseInt(req.query.months, 10);
    const months = Number.isFinite(m) && m >= 1 && m <= 60 ? m : 12;
    return { asOn, months };
  };

  const DAYS = "GREATEST(DATEDIFF(a.SOURCE_DATE, a.STLD_DATE), 0)";

  /* Common filter: receipts only, customers only, in the period.
     A receipt settling another receipt (STLD_TYPE 03/01) is not an invoice. */
  const WHERE = `
      a.SOURCE_TYPE IN (?)
  AND a.STLD_TYPE NOT IN (?)
  AND a.SOURCE_DATE >  DATE_SUB(?, INTERVAL ? MONTH)
  AND a.SOURCE_DATE <= ?
  AND a.STLD_DATE IS NOT NULL
  AND a.STLD_AMT > 0
  AND EXISTS (SELECT 1 FROM cus_mst c WHERE c.CUST_CODE = a.ACC_CODE)`;

  router.get("/cus-avg-pay", async (req, res) => {
    const { asOn, months } = period(req);
    try {
      const rows = await q(
        `SELECT a.ACC_CODE,
                COUNT(*)                         AS PAY_N,
                SUM(a.STLD_AMT)                  AS TOT_AMT,
                SUM(a.STLD_AMT * ${DAYS})        AS AMT_DAYS,
                MIN(${DAYS})                     AS MIN_DAYS,
                MAX(${DAYS})                     AS MAX_DAYS,
                AVG(${DAYS})                     AS SIMPLE_AVG
           FROM adj_dtl a
          WHERE ${WHERE}
          GROUP BY a.ACC_CODE`,
        [RV_TYPES, RV_TYPES, asOn, months, asOn]);

      res.json(rows.map((r) => {
        const tot = Number(r.TOT_AMT) || 0;
        const exact = tot > 0 ? Number(r.AMT_DAYS) / tot : null;
        return {
          ACC_CODE: r.ACC_CODE,
          AVG_PAY_DAYS: exact == null ? null : Math.round(exact),
          AVG_EXACT: exact == null ? null : Number(exact.toFixed(1)),
          PAY_N: Number(r.PAY_N),
          TOT_AMT: Number(tot.toFixed(2)),
          MIN_DAYS: Number(r.MIN_DAYS),
          MAX_DAYS: Number(r.MAX_DAYS),
          SIMPLE_AVG: Math.round(Number(r.SIMPLE_AVG) || 0),
        };
      }));
    } catch (err) {
      console.error("cus-avg-pay:", err);
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/cus-avg-pay/:acc", async (req, res) => {
    const { asOn, months } = period(req);
    try {
      const rows = await q(
        `SELECT a.SOURCE_DOC, a.SOURCE_TYPE,
                DATE_FORMAT(a.SOURCE_DATE, '%Y-%m-%d') AS SOURCE_DATE,
                a.STLD_DOC, a.STLD_TYPE,
                DATE_FORMAT(a.STLD_DATE,   '%Y-%m-%d') AS STLD_DATE,
                a.STLD_AMT,
                DATEDIFF(a.SOURCE_DATE, a.STLD_DATE)   AS RAW_DAYS,
                ${DAYS}                                AS DAYS
           FROM adj_dtl a
          WHERE a.ACC_CODE = ? AND ${WHERE}
          ORDER BY a.SOURCE_DATE DESC, a.SOURCE_DOC, a.STLD_DATE`,
        [req.params.acc, RV_TYPES, RV_TYPES, asOn, months, asOn]);

      res.json(rows.map((r) => ({
        ...r,
        STLD_AMT: Number(r.STLD_AMT),
        RAW_DAYS: Number(r.RAW_DAYS),
        DAYS: Number(r.DAYS),
      })));
    } catch (err) {
      console.error("cus-avg-pay/:acc:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
