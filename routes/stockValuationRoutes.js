// routes/stockValuationRoutes.js
// ─────────────────────────────────────────────────────────────────────────────
// Stock Valuation + Slow-moving stock, as on any date.
//
//   GET /api/stock-valuation?asOn=YYYY-MM-DD
//
// Closing qty = item_mst.OP_STOCK + stock_trans movements up to asOn.
// Avg. cost   = the SAME rule as the avgcost() function, but worked out here in
//               one pass over stock_trans instead of one function call per item.
//               If avgcost() is ever changed, change addMovement() below too.
// The existing /api/stkval route is not touched.
//
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/stockValuationRoutes")(connection));
// ─────────────────────────────────────────────────────────────────────────────
const express = require("express");

// G/L accounts that hold the stock value: all accounts starting with this.
const INVENTORY_PREFIX = "121";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const num = (v) => Number(v) || 0;
const r2 = (v) => Math.sign(v) * Math.round((Math.abs(v) + 1e-9) * 100) / 100;
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const key = (loc, item) =>
  `${String(loc ?? "").trim()}|${String(item ?? "").trim()}`.toUpperCase();

// One stock_trans row applied to an item — mirrors the loop inside avgcost()
function addMovement(it, m) {
  const type = String(m.TTYPE || "").trim().toUpperCase();
  const qty = num(m.QTY), cost = num(m.COST);
  if ((type === "S.R.V" || type === "TRF.IN") && qty > 0 && cost > 0) {
    const had = Math.max(it.qty, 0);
    it.avg = r6((had * it.avg + qty * cost) / (had + qty));
  }
  it.qty = r6(it.qty + qty);
  if ((type === "S.I.V" || type === "S.INV") && qty < 0) it.lastIssue = m.DDATE;
  if ((type === "S.R.V" || type === "TRF.IN") && qty > 0) it.lastReceipt = m.DDATE;
}

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();

  // Category names are optional: the screen shows the code if this fails
  async function categoryNames() {
    try {
      const [rows] = await db.query("SELECT * FROM cat_mst");
      const out = {};
      const col = rows.length
        ? Object.keys(rows[0]).find((c) => /^CAT_?(NAME|DESC|HEAD)/i.test(c)) ||
          Object.keys(rows[0]).find((c) => /NAME|DESC/i.test(c))
        : null;
      if (col) rows.forEach((r) => { out[String(r.CAT_CODE ?? "").trim()] = String(r[col] ?? "").trim(); });
      return out;
    } catch (e) {
      console.error("stock-valuation, category names:", e.message);
      return {};
    }
  }

  // Dr-positive balance of every inventory account up to asOn
  async function glBalances(asOn) {
    const like = `${INVENTORY_PREFIX}%`;
    const [masters] = await db.query(
      `SELECT ACC_CODE, ACC_HEAD,
              CASE WHEN OP_DBCR = 'C' THEN -IFNULL(OP_BAL, 0) ELSE IFNULL(OP_BAL, 0) END AS OPB
         FROM acc_mst WHERE ACC_CODE LIKE ?`, [like]);
    const [moves] = await db.query(
      `SELECT ACC_CODE, SUM(CASE WHEN DB_CR = 'D' THEN AMOUNT ELSE -AMOUNT END) AS BAL
         FROM tran_acc
        WHERE ACC_CODE LIKE ? AND DATTE < DATE_ADD(?, INTERVAL 1 DAY)
        GROUP BY ACC_CODE`, [like, asOn]);
    const map = new Map();
    const get = (c) => {
      const code = String(c).trim();
      if (!map.has(code)) map.set(code, { ACC_CODE: code, ACC_HEAD: "", BAL: 0 });
      return map.get(code);
    };
    masters.forEach((m) => { const a = get(m.ACC_CODE); a.ACC_HEAD = m.ACC_HEAD || ""; a.BAL += num(m.OPB); });
    moves.forEach((m) => { get(m.ACC_CODE).BAL += num(m.BAL); });
    return [...map.values()].map((a) => ({ ...a, BAL: r2(a.BAL) }))
      .filter((a) => a.BAL !== 0)
      .sort((a, b) => a.ACC_CODE.localeCompare(b.ACC_CODE));
  }

  router.get("/stock-valuation", async (req, res) => {
    const asOn = String(req.query.asOn || "");
    if (!ISO.test(asOn) || Number.isNaN(Date.parse(asOn))) {
      return res.status(400).json({ message: "asOn must be YYYY-MM-DD" });
    }
    try {
      const [[items], [moves], cats] = await Promise.all([
        db.query(
          `SELECT LOC_CODE, ITEM_CODE, ITEM_NAME1, ITEM_UNIT, CAT_CODE, ARTICLE_CODE,
                  IFNULL(OP_STOCK, 0) AS OP_STOCK, IFNULL(COST_PRICE, 0) AS COST_PRICE
             FROM item_mst`),
        // Same order as avgcost(): date, sort order, document no.
        db.query(
          `SELECT s.Loc_code AS LOC, s.Item_code AS ITEM, s.Stock_tran_type AS TTYPE,
                  s.Qty AS QTY, s.Std_cost AS COST, DATE_FORMAT(s.Doc_date, '%Y-%m-%d') AS DDATE
             FROM stock_trans s
            WHERE s.Doc_date < DATE_ADD(?, INTERVAL 1 DAY)
            ORDER BY s.Doc_date, s.sORT_ORD, s.Doc_no`, [asOn]),
        categoryNames(),
      ]);

      const map = new Map();
      items.forEach((i) => {
        const k = key(i.LOC_CODE, i.ITEM_CODE);
        if (!map.has(k)) map.set(k, {
          ...i, qty: num(i.OP_STOCK), avg: num(i.COST_PRICE), lastIssue: null, lastReceipt: null,
        });
      });

      // Movements whose location + item code is not in item_mst can't be valued — reported, not hidden
      const unmatched = new Map();
      moves.forEach((m) => {
        const k = key(m.LOC, m.ITEM);
        const it = map.get(k);
        if (it) addMovement(it, m);
        else unmatched.set(k, (unmatched.get(k) || 0) + 1);
      });

      const rows = [];
      map.forEach((it) => {
        if (Math.abs(it.qty) < 0.0005) return;
        const cost = r2(it.avg);
        rows.push({
          LOC_CODE: it.LOC_CODE, ITEM_CODE: String(it.ITEM_CODE).trim(), ITEM_NAME1: it.ITEM_NAME1 || "",
          PART_NO: it.ARTICLE_CODE || "", ITEM_UNIT: it.ITEM_UNIT || "",
          CAT_CODE: String(it.CAT_CODE ?? "").trim(), CAT_NAME: cats[String(it.CAT_CODE ?? "").trim()] || "",
          CL_STOCK: it.qty, UNIT_COST: cost, AMOUNT: r2(it.qty * cost),
          LAST_ISSUE: it.lastIssue, LAST_RECEIPT: it.lastReceipt,
        });
      });

      // The stock list is still useful if the G/L part fails, so it only loses the comparison
      let gl = [], glError = "";
      try { gl = await glBalances(asOn); }
      catch (e) { console.error("stock-valuation, G/L:", e); glError = "G/L balance could not be read"; }

      res.json({
        asOn, rows, gl, glError,
        glPrefix: INVENTORY_PREFIX,
        firstMove: moves.length ? moves[0].DDATE : null,
        unmatched: [...unmatched.entries()].map(([k, n]) => ({ LOC: k.split("|")[0], ITEM: k.split("|")[1], N: n })),
      });
    } catch (err) {
      console.error("stock-valuation:", err);
      res.status(500).json({ message: "Could not load the stock valuation" });
    }
  });

  return router;
};
