// routes/rcpOnAccSettle.js — on-account balances (rcp_on_acc) for Invoice Settlement
//
//   GET  /api/rcp-on-acc/:mode/:acCode   rcp_on_acc rows of one customer / supplier
//   POST /api/rcp-on-acc/sync            { mode, tranType, vchrNo, acCode }
//        AMOUNT = voucher amount (tran_acc) - what is settled (adj_dtl);
//        0 when the voucher is fully settled.
//
// The balance is worked out here from the saved tables, never taken from the
// screen, so running it again is always safe.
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

  router.get("/rcp-on-acc/:mode/:acCode", async (req, res) => {
    if (!SIDE[req.params.mode]) {
      return res.status(400).json({ error: "mode must be customer or supplier" });
    }
    try {
      const [rows] = await db.execute(
        `SELECT DOC_NO AS docNo, DOC_TYPE AS docType,
                DATE_FORMAT(DOC_DATE, '%d/%m/%Y') AS docDate, DB_CR AS dbCr,
                COALESCE(AMOUNT, 0) - COALESCE(STLD_AMT, 0) AS balance
           FROM rcp_on_acc
          WHERE CUST_CODE = ?
          ORDER BY DOC_DATE DESC, DOC_NO DESC`,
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

  return router;
};

module.exports.syncRcpOnAcc = syncRcpOnAcc;
