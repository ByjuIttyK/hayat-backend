/* ══════════════════════════════════════════════════════════════════
   Supplier Cash-Flow Cr. Days — backend
   Register in HayatDb.js:
     app.use("/api", require("./routes/supCfDaysApi")(connection));

   GET  /api/sup-cfdays                     one row per supplier (sup_mst + purchase invoice dates/counts)
   POST /api/save-sup-cfdays   {rows:[{SUP_CODE, CASHFLOW_CRDAYS}]}   saves sup_mst.CASHFLOW_CRDAYS
   GET  /api/sup-avg-pay?as_on=&months=     Avg Payment Days per supplier
   GET  /api/sup-avg-pay/:acc?as_on=&months=   PV settlement lines behind it
   GET  /api/sup-ageing/ledger-bal?as_at_date=&p_cus=   G/L balance per supplier (Supplier Ageing variance)

   Purchase invoices = tran_acc TRAN_TYPE '07' credited to the supplier.
   Avg Payment Days, from adj_dtl:
     SOURCE_* = the payment (PV)  SOURCE_TYPE in ('04','02')
     STLD_*   = the purchase invoice it settles, STLD_DATE = invoice date
     Days = SOURCE_DATE − STLD_DATE (advance payments count as 0)
     Index = Σ(STLD_AMT × Days) ÷ Σ STLD_AMT, PVs dated in the last N months.
══════════════════════════════════════════════════════════════════ */
const express = require("express");

const PV_TYPES = ["04", "02"];
const PINV_TYPE = "07";

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

  /* ── List ───────────────────────────────────────────────────────── */
  router.get("/sup-cfdays", async (_req, res) => {
    try {
      const rows = await q(
        `SELECT s.SUP_CODE, s.SUP_NAME, s.CR_LIMIT, s.CR_PERIOD, s.CASHFLOW_CRDAYS,
                DATE_FORMAT(t.LAST_INV, '%Y-%m-%d') AS LAST_INV_DATE,
                COALESCE(t.INV_COUNT, 0) AS INV_COUNT,
                COALESCE(t.INV_12M, 0)   AS INV_12M
           FROM sup_mst s
           LEFT JOIN (
                 SELECT ACC_CODE,
                        MAX(DATTE)              AS LAST_INV,
                        COUNT(DISTINCT VCHR_NO) AS INV_COUNT,
                        COUNT(DISTINCT CASE WHEN DATTE > DATE_SUB(CURDATE(), INTERVAL 12 MONTH)
                                            THEN VCHR_NO END) AS INV_12M
                   FROM tran_acc
                  WHERE TRAN_TYPE = ? AND DB_CR = 'C'
                  GROUP BY ACC_CODE
                ) t ON t.ACC_CODE = s.SUP_CODE
          ORDER BY s.SUP_NAME`,
        [PINV_TYPE]);
      res.json(rows.map((r) => ({
        ...r,
        CR_LIMIT: r.CR_LIMIT == null ? null : Number(r.CR_LIMIT),
        CR_PERIOD: r.CR_PERIOD == null ? null : Number(r.CR_PERIOD),
        CASHFLOW_CRDAYS: r.CASHFLOW_CRDAYS == null ? null : Number(r.CASHFLOW_CRDAYS),
        INV_COUNT: Number(r.INV_COUNT),
        INV_12M: Number(r.INV_12M),
      })));
    } catch (err) {
      console.error("sup-cfdays:", err);
      res.status(500).json({ message: err.message });
    }
  });

  /* ── Save (only changed rows are sent) ──────────────────────────── */
  router.post("/save-sup-cfdays", (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (!rows.length) return res.status(400).json({ message: "Nothing to save." });
    for (const r of rows) {
      const d = r.CASHFLOW_CRDAYS;
      if (!r.SUP_CODE || !(d === null || (Number.isInteger(d) && d >= 0 && d <= 999))) {
        return res.status(400).json({ message: `Invalid entry for ${r.SUP_CODE || "?"}: days must be 0–999 or blank.` });
      }
    }
    const user = req.user?.username || req.user?.user_name || req.user?.USER_NAME || null;

    connection.getConnection((err, conn) => {
      if (err) return res.status(500).json({ message: err.message });
      const cq = (sql, p) => new Promise((ok, ko) => conn.query(sql, p, (e, r) => (e ? ko(e) : ok(r))));
      (async () => {
        try {
          await cq("START TRANSACTION");
          let n = 0;
          for (const r of rows) {
            const out = await cq(
              `UPDATE sup_mst
                  SET CASHFLOW_CRDAYS = ?, LAST_EDITED_BY = COALESCE(?, LAST_EDITED_BY), LAST_EDITED_ON = NOW()
                WHERE SUP_CODE = ?`,
              [r.CASHFLOW_CRDAYS, user, r.SUP_CODE]);
            n += out.affectedRows;
          }
          await cq("COMMIT");
          res.json({ message: `${n} supplier${n === 1 ? "" : "s"} saved.` });
        } catch (e) {
          await cq("ROLLBACK").catch(() => {});
          console.error("save-sup-cfdays:", e);
          res.status(500).json({ message: e.message });
        } finally { conn.release(); }
      })();
    });
  });

  /* ── Ledger balance per supplier as on a date (for the ageing variance) ──
     GET /api/sup-ageing/ledger-bal?as_at_date=YYYY-MM-DD[&p_cus=CODE]
     LEDGER_BAL = Cr − Dr from tran_acc up to the date: positive = owed to the supplier,
     the same sign as SP_SUP_AGEING_INV's Total_Balance. Zero balances are left out. */
  router.get("/sup-ageing/ledger-bal", async (req, res) => {
    const asOn = /^\d{4}-\d{2}-\d{2}$/.test(req.query.as_at_date || "")
      ? req.query.as_at_date : new Date().toISOString().slice(0, 10);
    const cus = req.query.p_cus ? String(req.query.p_cus).trim().toUpperCase() : null;
    try {
      const rows = await q(
        `SELECT t.ACC_CODE, s.SUP_NAME,
                ROUND(SUM(CASE WHEN t.DB_CR = 'C' THEN t.AMOUNT ELSE -t.AMOUNT END), 2) AS LEDGER_BAL
           FROM tran_acc t
           JOIN sup_mst s ON s.SUP_CODE = t.ACC_CODE
          WHERE t.DATTE <= ? AND (? IS NULL OR t.ACC_CODE = ?)
          GROUP BY t.ACC_CODE, s.SUP_NAME
         HAVING ABS(LEDGER_BAL) >= 0.005`,
        [asOn, cus, cus]);
      res.json(rows.map((r) => ({ ...r, LEDGER_BAL: Number(r.LEDGER_BAL) })));
    } catch (err) {
      console.error("sup-ageing/ledger-bal:", err);
      res.status(500).json({ message: err.message });
    }
  });

  /* ── Avg Payment Days ───────────────────────────────────────────── */
  const period = (req) => {
    const asOn = /^\d{4}-\d{2}-\d{2}$/.test(req.query.as_on || "")
      ? req.query.as_on : new Date().toISOString().slice(0, 10);
    const m = parseInt(req.query.months, 10);
    return { asOn, months: Number.isFinite(m) && m >= 1 && m <= 60 ? m : 12 };
  };
  const DAYS = "GREATEST(DATEDIFF(a.SOURCE_DATE, a.STLD_DATE), 0)";
  /* payments only, suppliers only, in the period; a PV settling a PV is not an invoice */
  const WHERE = `
      a.SOURCE_TYPE IN (?)
  AND a.STLD_TYPE NOT IN (?)
  AND a.SOURCE_DATE >  DATE_SUB(?, INTERVAL ? MONTH)
  AND a.SOURCE_DATE <= ?
  AND a.STLD_DATE IS NOT NULL
  AND a.STLD_AMT > 0
  AND EXISTS (SELECT 1 FROM sup_mst s WHERE s.SUP_CODE = a.ACC_CODE)`;

  router.get("/sup-avg-pay", async (req, res) => {
    const { asOn, months } = period(req);
    try {
      const rows = await q(
        `SELECT a.ACC_CODE, COUNT(*) AS PAY_N, SUM(a.STLD_AMT) AS TOT_AMT,
                SUM(a.STLD_AMT * ${DAYS}) AS AMT_DAYS,
                MIN(${DAYS}) AS MIN_DAYS, MAX(${DAYS}) AS MAX_DAYS, AVG(${DAYS}) AS SIMPLE_AVG
           FROM adj_dtl a
          WHERE ${WHERE}
          GROUP BY a.ACC_CODE`,
        [PV_TYPES, PV_TYPES, asOn, months, asOn]);
      res.json(rows.map((r) => {
        const tot = Number(r.TOT_AMT) || 0;
        const exact = tot > 0 ? Number(r.AMT_DAYS) / tot : null;
        return {
          ACC_CODE: r.ACC_CODE,
          AVG_PAY_DAYS: exact == null ? null : Math.round(exact),
          AVG_EXACT: exact == null ? null : Number(exact.toFixed(1)),
          PAY_N: Number(r.PAY_N), TOT_AMT: Number(tot.toFixed(2)),
          MIN_DAYS: Number(r.MIN_DAYS), MAX_DAYS: Number(r.MAX_DAYS),
          SIMPLE_AVG: Math.round(Number(r.SIMPLE_AVG) || 0),
        };
      }));
    } catch (err) {
      console.error("sup-avg-pay:", err);
      res.status(500).json({ message: err.message });
    }
  });

  router.get("/sup-avg-pay/:acc", async (req, res) => {
    const { asOn, months } = period(req);
    try {
      const rows = await q(
        `SELECT a.SOURCE_DOC, a.SOURCE_TYPE, DATE_FORMAT(a.SOURCE_DATE, '%Y-%m-%d') AS SOURCE_DATE,
                a.STLD_DOC, a.STLD_TYPE, DATE_FORMAT(a.STLD_DATE, '%Y-%m-%d') AS STLD_DATE,
                a.STLD_AMT, DATEDIFF(a.SOURCE_DATE, a.STLD_DATE) AS RAW_DAYS, ${DAYS} AS DAYS
           FROM adj_dtl a
          WHERE a.ACC_CODE = ? AND ${WHERE}
          ORDER BY a.SOURCE_DATE DESC, a.SOURCE_DOC, a.STLD_DATE`,
        [req.params.acc, PV_TYPES, PV_TYPES, asOn, months, asOn]);
      res.json(rows.map((r) => ({
        ...r, STLD_AMT: Number(r.STLD_AMT), RAW_DAYS: Number(r.RAW_DAYS), DAYS: Number(r.DAYS),
      })));
    } catch (err) {
      console.error("sup-avg-pay/:acc:", err);
      res.status(500).json({ message: err.message });
    }
  });

  return router;
};
