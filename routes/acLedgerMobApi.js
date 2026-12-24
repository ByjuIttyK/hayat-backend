// routes/acLedgerMobApi.js — Ledger of A/c on the phone (AcLedgerMob.tsx)  23-Dec-2026
//
// Register in HayatDb.js with the other routes (read only, nothing is saved):
//   app.use("/api", authMiddleware, require("./routes/acLedgerMobApi")(connection));
//
//   GET /api/ac-ledger-mob/accounts?q=&type=C|S|G      account search
//   GET /api/ac-ledger-mob/ledger?acode=&from=&to=     head, opening balance, lines (yyyy-mm-dd)
//   GET /api/ac-ledger-mob/entry?type=&no=             full Dr/Cr entry of one voucher
//
// Opening = entries strictly BEFORE the From date, the same as the Trial Balance.
const express = require("express");

module.exports = function (connection) {
  const router = express.Router();

  const query = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

  const fail = (res, where, err) => {
    console.error("acLedgerMob " + where, err);
    res.status(500).json({ error: "The server could not read the ledger" });
  };

  const one = (v) => String((Array.isArray(v) ? v[0] : v) ?? "").trim();
  const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
  const like = (s) => "%" + s.replace(/[\\%_]/g, "\\$&") + "%";

  // Customer codes: letters in positions 2 and 3 (1CS1547). Supplier: letter then digit.
  const TYPE_SQL = {
    C: " AND AC_CODE REGEXP '^.[A-Za-z][A-Za-z]'",
    S: " AND AC_CODE REGEXP '^.[A-Za-z][0-9]'",
    G: " AND AC_CODE NOT REGEXP '^.[A-Za-z]'",
  };

  router.get("/ac-ledger-mob/accounts", async (req, res) => {
    const q = one(req.query.q).slice(0, 60);
    const words = q.split(/\s+/).filter(Boolean).slice(0, 5);
    if (q.length < 2) return res.json([]);
    try {
      const where = words.map(() => "(AC_HEAD LIKE ? OR AC_CODE LIKE ?)").join(" AND ");
      const rows = await query(
        "SELECT AC_CODE, AC_HEAD FROM ac_list WHERE " + where + (TYPE_SQL[one(req.query.type)] || "") +
        " ORDER BY CASE WHEN AC_CODE = ? THEN 0 WHEN AC_HEAD LIKE ? THEN 1 ELSE 2 END, AC_HEAD LIMIT 50",
        [...words.flatMap((w) => [like(w), like(w)]), q, like(q).slice(1)]);
      res.json(rows);
    } catch (e) { fail(res, "accounts", e); }
  });

  router.get("/ac-ledger-mob/ledger", async (req, res) => {
    const acode = one(req.query.acode), from = one(req.query.from), to = one(req.query.to);
    if (!acode || !isDate(from) || !isDate(to)) {
      return res.status(400).json({ error: "Account and period are required" });
    }
    try {
      const [head, open, rows] = await Promise.all([
        query("SELECT AC_HEAD FROM ac_list WHERE AC_CODE = ? LIMIT 1", [acode]),
        query("SELECT SUM(CASE WHEN DB_CR = 'D' THEN AMOUNT ELSE -AMOUNT END) AS BAL " +
              "  FROM tran_acc WHERE ACC_CODE = ? AND DATTE < ?", [acode, from]),
        query("SELECT a.SR_NO, a.TRAN_TYPE, t.TYPE_ABBR, a.VCHR_NO, " +
              " DATE_FORMAT(a.DATTE,'%d/%m/%Y') AS DATTE, a.JOB_NO, a.NARRATION1, a.NARRATION2, " +
              " CASE WHEN a.DB_CR = 'D' THEN a.AMOUNT ELSE 0 END AS AMOUNT_DR, " +
              " CASE WHEN a.DB_CR = 'C' THEN a.AMOUNT ELSE 0 END AS AMOUNT_CR " +
              " FROM tran_acc a LEFT JOIN tran_type t ON t.TRAN_TYPE = a.TRAN_TYPE " +
              " WHERE a.ACC_CODE = ? AND a.DATTE BETWEEN ? AND ? " +
              " ORDER BY a.DATTE, a.TRAN_TYPE, a.VCHR_NO, a.SR_NO", [acode, from, to]),
      ]);
      res.json({ found: head.length > 0, head: head[0]?.AC_HEAD || "", opening: Number(open[0]?.BAL) || 0, rows });
    } catch (e) { fail(res, "ledger", e); }
  });

  router.get("/ac-ledger-mob/entry", async (req, res) => {
    const type = one(req.query.type), no = one(req.query.no);
    if (!type || !no) return res.status(400).json({ error: "Voucher is required" });
    try {
      // sub-select for the head, so a code found twice in ac_list can't double a line
      res.json(await query(
        "SELECT a.SR_NO, a.ACC_CODE, (SELECT MAX(l.AC_HEAD) FROM ac_list l WHERE l.AC_CODE = a.ACC_CODE) AS AC_HEAD, " +
        " DATE_FORMAT(a.DATTE,'%d/%m/%Y') AS DATTE, a.JOB_NO, a.NARRATION1, a.NARRATION2, a.DB_CR, a.AMOUNT " +
        " FROM tran_acc a WHERE a.TRAN_TYPE = ? AND a.VCHR_NO = ? ORDER BY a.SR_NO", [type, no]));
    } catch (e) { fail(res, "entry", e); }
  });

  return router;
};
