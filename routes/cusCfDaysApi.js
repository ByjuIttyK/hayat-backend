// routes/cusCfDaysApi.js — Customer Cash-Flow Cr. Days (data entry of cus_mst.CASHFLOW_CRDAYS)
//
// Register in HayatDb.js:
//   const cusCfDaysApi = require("./routes/cusCfDaysApi");
//   app.use("/api", cusCfDaysApi(connection));
//
// Endpoints
//   GET  /api/cus-cfdays            every customer with last invoice date, invoice count, credit terms
//   POST /api/save-cus-cfdays       { rows: [{ CUST_CODE, CASHFLOW_CRDAYS }] } — only the changed rows

const express = require("express");

const MAX_DAYS = 999;                       // decimal(4,0)
const s = (v) => String(v ?? "").trim();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

class UserError extends Error { constructor(msg) { super(msg); this.status = 400; } }

module.exports = function (connection) {
  const router = express.Router();
  const db = typeof connection.promise === "function" ? connection.promise() : connection;

  // ── List ─────────────────────────────────────────────────────────────────
  // Salesman name from sman_mst. Last invoice = latest uncancelled fabrication invoice (fab_inv_hdr).
  // Dates go out as yyyy-mm-dd so the grid sorts and filters them correctly.
  router.get("/cus-cfdays", async (_req, res) => {
    try {
      const [rows] = await db.query(
        `SELECT c.CUST_CODE, c.CUST_NAME, c.CITY, c.EMIRATE_CODE, c.SMAN_CODE, sm.SMAN_NAME,
                c.PAYMENT_TERMS, c.CR_LIMIT, c.CR_LIMIT_DAYS, c.CL_BAL, c.CL_DBCR,
                DATE_FORMAT(f.LAST_INV_DATE,'%Y-%m-%d') AS LAST_INV_DATE,
                COALESCE(f.INV_COUNT, 0) AS INV_COUNT,
                COALESCE(f.INV_12M, 0)   AS INV_12M,
                c.CASHFLOW_CRDAYS
           FROM cus_mst c
           LEFT JOIN (
                 SELECT CUST_CODE,
                        MAX(INV_DATE) AS LAST_INV_DATE,
                        COUNT(*)      AS INV_COUNT,
                        SUM(INV_DATE >= DATE_SUB(CURDATE(), INTERVAL 12 MONTH)) AS INV_12M
                   FROM fab_inv_hdr
                  WHERE COALESCE(INV_CANCELLED,'N') <> 'Y'
                  GROUP BY CUST_CODE
           ) f ON f.CUST_CODE = c.CUST_CODE
           LEFT JOIN sman_mst sm ON sm.SMAN_CODE = c.SMAN_CODE
          ORDER BY c.CUST_NAME`);
      // DECIMALs come back as strings — send numbers (null stays null for "not entered")
      res.json(rows.map((r) => ({
        ...r,
        CUST_NAME: s(r.CUST_NAME),
        SMAN_NAME: r.SMAN_NAME === null ? null : s(r.SMAN_NAME),
        CR_LIMIT: r.CR_LIMIT === null ? null : num(r.CR_LIMIT),
        CR_LIMIT_DAYS: r.CR_LIMIT_DAYS === null ? null : num(r.CR_LIMIT_DAYS),
        // closing balance signed: Dr positive (customer owes), Cr negative
        BALANCE: r.CL_BAL === null ? null : num(r.CL_BAL) * (s(r.CL_DBCR) === "C" ? -1 : 1),
        INV_COUNT: num(r.INV_COUNT),
        INV_12M: num(r.INV_12M),
        CASHFLOW_CRDAYS: r.CASHFLOW_CRDAYS === null ? null : num(r.CASHFLOW_CRDAYS),
      })));
    } catch (e) { console.error("cus-cfdays", e); res.status(500).json({ message: e.sqlMessage || e.message }); }
  });

  // ── Save the changed rows (one transaction) ──────────────────────────────
  router.post("/save-cus-cfdays", async (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const user = s(req.user?.username || req.user?.USER_NAME || req.user?.user_id || "system").slice(0, 30);
    let conn;
    try {
      if (!rows.length) throw new UserError("Nothing to save.");
      const clean = rows.map((r) => {
        const code = s(r.CUST_CODE);
        if (!code) throw new UserError("A row has no customer code.");
        const raw = r.CASHFLOW_CRDAYS;
        if (raw === null || raw === undefined || s(raw) === "") return { code, days: null };   // cleared
        const days = Number(raw);
        if (!Number.isInteger(days) || days < 0 || days > MAX_DAYS) {
          throw new UserError(`${code}: Cash-Flow Cr. Days must be a whole number from 0 to ${MAX_DAYS}.`);
        }
        return { code, days };
      });

      conn = await db.getConnection();
      await conn.beginTransaction();
      let updated = 0;
      for (const r of clean) {
        const [x] = await conn.query(
          `UPDATE cus_mst SET CASHFLOW_CRDAYS = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()
            WHERE CUST_CODE = ?`, [r.days, user, r.code]);
        if (!x.affectedRows) throw new UserError(`Customer ${r.code} not found.`);
        updated += 1;
      }
      await conn.commit();
      res.json({ ok: true, updated, message: `${updated} customer${updated === 1 ? "" : "s"} updated` });
    } catch (e) {
      if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
      if (!(e instanceof UserError)) console.error("save-cus-cfdays", e);
      res.status(e.status || 500).json({ message: e.sqlMessage || e.message || "Save failed" });
    } finally {
      if (conn) conn.release();
    }
  });

  return router;
};
