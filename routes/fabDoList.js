// routes/fabDoList.js — 09-Dec-2026
// D.O list for the Project Invoice D.O No(1) dropdown (FabDoDropdown.tsx).
//
//   GET /api/fabdo-list?job=&cust=&q=
//     job   fab_do_hdr.JOB_NO   (exact)      — both job and cust apply when both are given
//     cust  fab_do_hdr.CUST_CODE (exact)
//     q     part of the D.O no. (leading zeros ignored)
//   → [{ DO_NO, DO_DATE (dd/mm/yyyy), CUST_CODE, CUST_NAME, JOB_NO, INV_NO }]  newest first, max 300
//
// The D.O date and invoice-no. columns are looked up in fab_do_hdr once (first match below), so the
// route follows the real table; a missing invoice column just returns INV_NO null.
//
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/fabDoList")(connection));

const express = require("express");

const DATE_COLS = ["DO_DATE", "DO_DT", "DATTE", "DO_DATTE"];
const INV_COLS = ["INV_NO", "FAB_INV_NO", "INVOICE_NO"];

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise ? connection.promise() : connection;

  let cols = null; // { date, inv }
  const getCols = async () => {
    if (cols) return cols;
    const [r] = await db.query(
      `SELECT UPPER(COLUMN_NAME) AS C FROM information_schema.columns
        WHERE table_schema = DATABASE() AND LOWER(table_name) = 'fab_do_hdr'`);
    const have = new Set(r.map((x) => x.C));
    if (!have.size) throw new Error("fab_do_hdr not found");
    cols = { date: DATE_COLS.find((c) => have.has(c)) || null, inv: INV_COLS.find((c) => have.has(c)) || null };
    return cols;
  };

  router.get("/fabdo-list", async (req, res) => {
    try {
      const { date, inv } = await getCols();
      const job = String(req.query.job || "").trim();
      const cust = String(req.query.cust || "").trim();
      const q = String(req.query.q || "").trim().replace(/^0+(?=\d)/, "");

      const where = [];
      const args = [];
      if (job) { where.push("h.JOB_NO = ?"); args.push(job); }
      if (cust) { where.push("h.CUST_CODE = ?"); args.push(cust); }
      if (q) { where.push("TRIM(LEADING '0' FROM h.DO_NO) LIKE ?"); args.push(`%${q}%`); }

      const [rows] = await db.query(
        `SELECT h.DO_NO,
                ${date ? `DATE_FORMAT(h.${date}, '%d/%m/%Y')` : "NULL"} AS DO_DATE,
                h.CUST_CODE, c.CUST_NAME, h.JOB_NO,
                ${inv ? `NULLIF(TRIM(h.${inv}), '')` : "NULL"} AS INV_NO
           FROM fab_do_hdr h
           LEFT JOIN cus_mst c ON c.CUST_CODE = h.CUST_CODE
          ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY ${date ? `h.${date} DESC, ` : ""}h.DO_NO DESC
          LIMIT 300`, args);
      res.json(rows);
    } catch (e) {
      console.error("fabdo-list:", e);
      res.status(500).json({ error: e.sqlMessage || e.message });
    }
  });

  return router;
};
