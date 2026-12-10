// routes/fabInvQuotApi.js
// Quotation lookups for the Fabrication Invoice screen (FabInvoice.tsx):
//
//   GET /api/fabinv-quot-list?cust=&q=&limit=
//       quot_hdr + cus_mst, for the Quote.No dropdown (QuotDropdown.tsx)
//   GET /api/fabinv-quot-items?quotNo=
//       quot_hdr summary + quot_item lines, for the drag-and-drop
//       Quotation Items window (QuotItemsPopup.tsx)
//
// The quotation number goes in the QUERY STRING, not the path: revised
// quotations are numbered <QuotNo>/01, /02 ..., and a "/" (even as %2F) in a
// path segment can be decoded by Nginx before Express sees it.
//
// Register in HayatDb.js beside the other route modules:
//   app.use("/api", require("./routes/fabInvQuotApi")(connection));

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

  // ── Quotation list ──────────────────────────────────────────────────────
  router.get("/fabinv-quot-list", async (req, res) => {
    const cust = String(req.query.cust ?? "").trim();
    const search = String(req.query.q ?? "").trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);

    const where = ["IFNULL(h.CANCELLED,'N') <> 'Y'"];
    const params = [];
    if (cust) {
      where.push("h.CUST_CODE = ?");
      params.push(cust);
    }
    if (search) {
      const like = `%${search}%`;
      where.push(`(h.QUOT_NO LIKE ? OR c.CUST_NAME LIKE ? OR h.INQ_NO LIKE ?
                   OR h.PROJECT_NAME LIKE ? OR h.SUBJECT LIKE ?)`);
      params.push(like, like, like, like, like);
    }
    params.push(limit);

    try {
      // Date formatted in SQL: a DATETIME sent as JSON goes out in UTC and can
      // show as the previous day on screen.
      const rows = await q(
        `SELECT h.QUOT_NO,
                DATE_FORMAT(h.QUOT_DATE, '%d/%m/%Y') AS QUOT_DATE_DMY,
                h.CUST_CODE, c.CUST_NAME,
                h.INQ_NO, h.PROJECT_NAME, h.SUBJECT, h.REV_NO,
                h.AMOUNT, h.QUOT_APPROVED
           FROM quot_hdr h
           LEFT JOIN cus_mst c ON c.CUST_CODE = h.CUST_CODE
          WHERE ${where.join(" AND ")}
          ORDER BY h.QUOT_DATE DESC, h.QUOT_NO DESC
          LIMIT ?`,
        params
      );
      res.json(rows);
    } catch (err) {
      console.error("fabinv-quot-list:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── Quotation lines ─────────────────────────────────────────────────────
  router.get("/fabinv-quot-items", async (req, res) => {
    const quotNo = String(req.query.quotNo ?? "").trim();
    if (!quotNo) return res.status(400).json({ error: "quotNo is required" });

    try {
      const [hdrRows, items] = await Promise.all([
        q(
          `SELECT h.QUOT_NO,
                  DATE_FORMAT(h.QUOT_DATE, '%d/%m/%Y') AS QUOT_DATE_DMY,
                  h.CUST_CODE, c.CUST_NAME, h.PROJECT_NAME, h.INQ_NO, h.REV_NO
             FROM quot_hdr h
             LEFT JOIN cus_mst c ON c.CUST_CODE = h.CUST_CODE
            WHERE h.QUOT_NO = ?`,
          [quotNo]
        ),
        // temp_sr is the auto-increment key: a stable id for each line in the
        // popup, and the last tie-break so lines keep their keyed order.
        q(
          `SELECT temp_sr AS ROW_ID, SR_NO, SUB_SR_NO, OPTION_NO,
                  ITEM_CODE, ITEM_NAME, QTY, UNIT, RATE
             FROM quot_item
            WHERE QUOT_NO = ?
            ORDER BY CAST(SR_NO AS UNSIGNED), SR_NO,
                     CAST(SUB_SR_NO AS UNSIGNED), temp_sr`,
          [quotNo]
        ),
      ]);
      if (!hdrRows.length) return res.json({ found: false, hdr: null, items: [] });
      res.json({ found: true, hdr: hdrRows[0], items });
    } catch (err) {
      console.error("fabinv-quot-items:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
