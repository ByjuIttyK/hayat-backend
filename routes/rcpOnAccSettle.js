// routes/rcpOnAccSettle.js — on-account balances (rcp_on_acc) for Invoice Settlement
//
//   GET  /api/rcp-on-acc/:mode/:acCode   rcp_on_acc rows of one customer / supplier
//   GET  /api/rcp-on-acc/sums?as_at_date=YYYY-MM-DD
//        SUM(AMOUNT) per customer, for the Advance Rcpt column of the ageing
//        summary (Dr rows, i.e. paid to the customer, are deducted)
//   POST /api/rcp-on-acc/sync            { mode, tranType, vchrNo, acCode }
//        AMOUNT = voucher amount (tran_acc) - what is settled (adj_dtl);
//        0 when the voucher is fully settled. Worked out here from the saved
//        tables, never taken from the screen, so running it again is safe.
//   POST /api/rcp-on-acc/balance         { acCode, rows: [{ docType, docNo, dbCr, balance, isNew, deleted }] }
//        changes made in the On account grid: balance typed, row added, row
//        deleted (all saved or none).
//
// Register in HayatDb.js, beside invSettle:
//   const rcpOnAccSettle = require("./routes/rcpOnAccSettle");
//   app.use("/api", authMiddleware, rcpOnAccSettle(connection));

const express = require("express");

// side of the party's own line in tran_acc: receipt = Cr, payment = Dr
const SIDE = { customer: "C", supplier: "D" };
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Set rcp_on_acc for one voucher. `conn` = promise connection in a transaction. */
async function syncRcpOnAcc(conn, { side, tranType, vchrNo, acCode }) {
  const [[v]] = await conn.execute(
    `SELECT COUNT(*) AS n, SUM(AMOUNT) AS amount,
            DATE_FORMAT(MIN(DATTE), '%Y-%m-%d') AS docDate,
            MIN(MAIN_SR_NO) AS mainSrNo
       FROM tran_acc
      WHERE TRAN_TYPE = ? AND vchr_no = ? AND ACC_CODE = ? AND DB_CR = ?`,
    [tranType, vchrNo, acCode, side]
  );
  if (!Number(v.n)) {
    const e = new Error(`Voucher ${tranType}/${vchrNo} not found for ${acCode}`);
    e.status = 404;
    throw e;
  }

  const [[a]] = await conn.execute(
    `SELECT COALESCE(SUM(STLD_AMT), 0) AS settled
       FROM adj_dtl
      WHERE SOURCE_TYPE = ? AND SOURCE_DOC = ? AND ACC_CODE = ?`,
    [tranType, vchrNo, acCode]
  );
  const balance = Math.max(0, round2(Number(v.amount) - Number(a.settled)));

  const key = [vchrNo, tranType, acCode];
  const where = `WHERE DOC_NO = ? AND DOC_TYPE = ? AND CUST_CODE = ?`;
  const [old] = await conn.execute(
    `SELECT AMOUNT FROM rcp_on_acc ${where} FOR UPDATE`, key
  );

  if (old.length) {
    // AMOUNT now holds the balance itself, so STLD_AMT goes to 0; otherwise
    // AMOUNT - STLD_AMT would take the same settlement off twice.
    await conn.execute(`UPDATE rcp_on_acc SET AMOUNT = 0, STLD_AMT = 0 ${where}`, key);
    // no primary key: should a voucher have two rows, only one gets the balance
    if (balance > 0) {
      await conn.execute(`UPDATE rcp_on_acc SET AMOUNT = ? ${where} LIMIT 1`, [balance, ...key]);
    }
  } else if (balance > 0) {
    const sr = Number(v.mainSrNo);
    await conn.execute(
      `INSERT INTO rcp_on_acc
         (DOC_NO, DOC_TYPE, DOC_DATE, CUST_CODE, AMOUNT, DB_CR, STLD_AMT, STLD_TYPE, MAIN_SR_NO)
       VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
      [vchrNo, tranType, v.docDate, acCode, balance, side,
       v.mainSrNo != null && sr <= 9999 ? sr : null]
    );
  }
  return balance;
}

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();

  router.get("/rcp-on-acc/sums", async (req, res) => {
    const asAt = String(req.query.as_at_date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asAt)) {
      return res.status(400).json({ error: "as_at_date (YYYY-MM-DD) is required" });
    }
    try {
      const [rows] = await db.execute(
        `SELECT CUST_CODE,
                SUM(CASE WHEN DB_CR = 'D' THEN -COALESCE(AMOUNT, 0)
                         ELSE COALESCE(AMOUNT, 0) END) AS ADVANCE
           FROM rcp_on_acc
          WHERE CUST_CODE IS NOT NULL
            AND (DOC_DATE IS NULL OR DOC_DATE < DATE_ADD(?, INTERVAL 1 DAY))
          GROUP BY CUST_CODE
         HAVING ADVANCE <> 0`,
        [asAt]
      );
      res.json(rows);
    } catch (err) {
      console.error("[rcpOnAccSettle] sums:", err);
      res.status(500).json({ error: "Could not load the advance receipts" });
    }
  });

  router.get("/rcp-on-acc/:mode/:acCode", async (req, res) => {
    if (!SIDE[req.params.mode]) {
      return res.status(400).json({ error: "mode must be customer or supplier" });
    }
    try {
      const [rows] = await db.execute(
        `SELECT DOC_NO AS docNo, DOC_TYPE AS docType, DB_CR AS dbCr,
                DATE_FORMAT(MIN(DOC_DATE), '%d/%m/%Y') AS docDate,
                SUM(COALESCE(AMOUNT, 0) - COALESCE(STLD_AMT, 0)) AS balance
           FROM rcp_on_acc
          WHERE CUST_CODE = ?
          GROUP BY DOC_NO, DOC_TYPE, DB_CR
          ORDER BY MIN(DOC_DATE) DESC, DOC_NO DESC`,
        [req.params.acCode]
      );
      res.json(rows.map((r) => ({ ...r, balance: Number(r.balance) })));
    } catch (err) {
      console.error("[rcpOnAccSettle] list:", err);
      res.status(500).json({ error: "Could not load the on-account list" });
    }
  });

  router.post("/rcp-on-acc/sync", async (req, res) => {
    const { mode, tranType, vchrNo, acCode } = req.body || {};
    const side = SIDE[mode];
    if (!side || !tranType || !vchrNo || !acCode) {
      return res.status(400).json({ error: "mode, tranType, vchrNo and acCode are required" });
    }
    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();
      const balance = await syncRcpOnAcc(conn, { side, tranType, vchrNo, acCode });
      await conn.commit();
      res.json({ balance });
    } catch (err) {
      if (conn) await conn.rollback().catch(() => {});
      console.error("[rcpOnAccSettle] sync:", err);
      res.status(err.status || 500).json({ error: err.message });
    } finally {
      if (conn) conn.release();
    }
  });

  // --- balances typed in the grid -------------------------------------------
  router.post("/rcp-on-acc/balance", async (req, res) => {
    const { acCode, rows } = req.body || {};
    if (!acCode || !Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ error: "acCode and rows are required" });
    }
    const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();
      for (const r of rows) {
        const key = [r.docNo, r.docType, acCode, r.dbCr ?? null];
        const where = `WHERE DOC_NO = ? AND DOC_TYPE = ? AND CUST_CODE = ? AND DB_CR <=> ?`;
        if (r.deleted) {
          await conn.execute(`DELETE FROM rcp_on_acc ${where}`, key);
          continue;
        }
        const amt = r.balance === "" || r.balance == null ? NaN : Number(r.balance);
        if (!Number.isFinite(amt) || amt < 0) {
          throw bad(`${r.docNo}: enter a balance of zero or more`);
        }
        const bal = round2(amt);
        const [[v]] = await conn.execute(
          `SELECT COUNT(*) AS n, COALESCE(SUM(AMOUNT), 0) AS amount,
                  DATE_FORMAT(MIN(DATTE), '%Y-%m-%d') AS docDate,
                  MIN(MAIN_SR_NO) AS mainSrNo
             FROM tran_acc
            WHERE TRAN_TYPE = ? AND vchr_no = ? AND ACC_CODE = ? AND DB_CR <=> ?`,
          [r.docType, r.docNo, acCode, r.dbCr ?? null]
        );
        // old documents may have no tran_acc line; those are not checked
        if (Number(v.n) && bal > round2(v.amount)) {
          throw bad(`${r.docNo}: balance ${bal.toFixed(2)} is more than the voucher amount ${Number(v.amount).toFixed(2)}`);
        }
        const [old] = await conn.execute(`SELECT AMOUNT FROM rcp_on_acc ${where} FOR UPDATE`, key);
        if (!old.length && r.isNew) {
          if (!Number(v.n)) throw bad(`Voucher ${r.docType}/${r.docNo} not found for ${acCode}`, 404);
          const sr = Number(v.mainSrNo);
          await conn.execute(
            `INSERT INTO rcp_on_acc
               (DOC_NO, DOC_TYPE, DOC_DATE, CUST_CODE, AMOUNT, DB_CR, STLD_AMT, STLD_TYPE, MAIN_SR_NO)
             VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
            [r.docNo, r.docType, v.docDate, acCode, bal, r.dbCr ?? null,
             v.mainSrNo != null && sr <= 9999 ? sr : null]
          );
          continue;
        }
        if (!old.length) throw bad(`${r.docNo} is no longer in the on-account list`, 404);
        await conn.execute(`UPDATE rcp_on_acc SET AMOUNT = 0, STLD_AMT = 0 ${where}`, key);
        if (bal > 0) {
          await conn.execute(`UPDATE rcp_on_acc SET AMOUNT = ? ${where} LIMIT 1`, [bal, ...key]);
        }
      }
      await conn.commit();
      res.json({ saved: rows.length });
    } catch (err) {
      if (conn) await conn.rollback().catch(() => {});
      console.error("[rcpOnAccSettle] balance:", err.message);
      res.status(err.status || 500).json({ error: err.message });
    } finally {
      if (conn) conn.release();
    }
  });

  return router;
};

module.exports.syncRcpOnAcc = syncRcpOnAcc;
