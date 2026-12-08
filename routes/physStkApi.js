// Year-end Physical Stock (PhysStk) — phy_stk_hdr / phy_stk_items
// Approve pushes the differences to stk_adj_hdr / stk_adj so they show in the Stock Ledger,
// and posts the net value to tran_acc (tran type 36). Revoke removes both.
//
// Register in HayatDb.js:
//   const physStkApi = require("./routes/physStkApi");
//   app.use("/api", physStkApi(connection));

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const LOC = "01"; // stock is kept in location 01 only

  // ---- G/L posting of the approved adjustment (08-Dec-2026) — tran_acc, voucher no = the padded Stk.Adj no
  //   net value > 0 (excess):   Dr Inventory - Stock Adjustment   Cr Inventory Variance
  //   net value < 0 (shortage): Dr Inventory Variance             Cr Inventory - Stock Adjustment
  // Revoke Approval deletes this entry together with the Stk.Adj voucher.
  const STK_ADJ_TRAN_TYPE = "36";
  const INV_ADJ_AC = "121-001-0-003";        // Inventory - Stock Adjustment
  const STK_ADJ_CONTRA_AC = "601-014-0-018"; // Inventory Variance A/c (gain / loss)

  async function postGl(conn, v, sadj, date, rows) {
    const value = r2(rows.reduce((t, x) => t + Number(x[4]) * Number(x[5]), 0));
    await conn.query("DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [STK_ADJ_TRAN_TYPE, sadj]);
    if (value === 0) return 0;
    const [acs] = await conn.query("SELECT AC_CODE FROM ac_list WHERE AC_CODE IN (?)", [[INV_ADJ_AC, STK_ADJ_CONTRA_AC]]);
    const found = acs.map((a) => String(a.AC_CODE).trim());
    const miss = [INV_ADJ_AC, STK_ADJ_CONTRA_AC].filter((c) => !found.includes(c));
    if (miss.length)
      throw Object.assign(new Error(`Account ${miss.join(", ")} is not in the chart of accounts`), { http: 400 });
    const amt = Math.abs(value);
    const n1 = `Physical stock ${value > 0 ? "excess" : "shortage"} - Count No ${v}`.slice(0, 100);
    const n2 = `${rows.length} item(s) adjusted at average cost`.slice(0, 100);
    const gl = value > 0
      ? [[INV_ADJ_AC, "D"], [STK_ADJ_CONTRA_AC, "C"]]
      : [[STK_ADJ_CONTRA_AC, "D"], [INV_ADJ_AC, "C"]];
    let sr = 0;
    for (const [acc, dc] of gl) {
      sr++;
      await conn.query(
        `INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, DATTE, ACC_CODE, AMOUNT, DB_CR, NARRATION1, NARRATION2, SR_NO)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [STK_ADJ_TRAN_TYPE, sadj, date, acc, amt, dc, n1, n2, sr]);
    }
    return value;
  }
  const SADJ_LEN = 10; // Stk.Adj voucher no is LPAD-ed with zeros to this width (e.g. 0000000123)
  const padSadj = (num) => String(num).padStart(SADJ_LEN, "0");
  const sadjNarr = (v, narration) => {
    const t = String(narration || "").trim();
    return t ? t : `Physical stock adj. - Count No ${v}`;
  };

  const userOf = (req) =>
    (req.user && (req.user.username || req.user.user_name || req.user.USER_NAME || req.user.name)) ||
    (req.body && req.body.USER_NAME) ||
    "SYSTEM";

  const n = (v) => (v === "" || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v));
  const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const isoOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

  // Computer stock as on a date = OP_STOCK + movements up to and including that date.
  // stock_trans is a UNION view, so it is aggregated once and joined, never per row.
  const STOCK_SQL = (itemFilter) => `
    SELECT m.ITEM_CODE                           AS ITEM_CODE,
           m.BAR_CODE                            AS BAR_CODE,
           m.ITEM_NAME1                          AS ITEM_NAME1,
           m.ITEM_UNIT                           AS ITEM_UNIT,
           IFNULL(m.SALE_PRICE,0)                AS SALES_PRICE,
           ROUND(IFNULL(m.OP_STOCK,0) + IFNULL(s.QTY,0), 2) AS COMP_STOCK
      FROM item_mst m
      LEFT JOIN (SELECT Item_code, SUM(Qty) AS QTY
                   FROM stock_trans
                  WHERE Loc_code = ?
                    AND Doc_date < DATE_ADD(?, INTERVAL 1 DAY)
                    ${itemFilter ? "AND Item_code IN (?)" : ""}
                  GROUP BY Item_code) s
             ON s.Item_code = m.ITEM_CODE
     WHERE m.LOC_CODE = ?
       ${itemFilter ? "AND m.ITEM_CODE IN (?)" : ""}`;

  async function avgCost(conn, item, isoDate) {
    const [r] = await conn.query("SELECT AVGCOST(?, ?, ?) AS C", [LOC, item, isoDate]);
    return r2(r[0] && r[0].C);
  }

  // ---------- list of counts (for the Edit picker) ----------
  router.get("/phystk-list", async (req, res) => {
    try {
      const [rows] = await db.query(`
        SELECT h.vchr_no   AS VCHR_NO,
               DATE_FORMAT(h.stock_date, '%d/%m/%Y') AS STOCK_DATE,
               h.sadj_vchr AS SADJ_VCHR,
               IFNULL(h.posted,'N') AS POSTED,
               h.narration AS NARRATION,
               h.approved_by AS APPROVED_BY,
               DATE_FORMAT(h.approved_on, '%Y-%m-%d') AS APPROVED_ON,
               (SELECT COUNT(*) FROM phy_stk_items i WHERE i.vchr_no = h.vchr_no) AS ITEMS,
               (SELECT COUNT(*) FROM phy_stk_items i WHERE i.vchr_no = h.vchr_no
                   AND i.phy_stock_qty IS NOT NULL) AS COUNTED
          FROM phy_stk_hdr h
         ORDER BY CAST(h.vchr_no AS UNSIGNED) DESC`);
      res.json(rows);
    } catch (e) {
      console.error("phystk-list", e);
      res.status(500).json({ error: e.message });
    }
  });

  // ---------- next voucher no + default date (end of current period) ----------
  router.get("/phystk-next-no", async (req, res) => {
    try {
      const [a] = await db.query(
        "SELECT IFNULL(MAX(CAST(vchr_no AS UNSIGNED)),0)+1 AS N FROM phy_stk_hdr");
      const [p] = await db.query(
        "SELECT DATE_FORMAT(END_DATE,'%Y-%m-%d') AS END_DATE FROM ac_period LIMIT 1");
      res.json({ VCHR_NO: String(a[0].N), PERIOD_END: (p[0] && p[0].END_DATE) || null });
    } catch (e) {
      console.error("phystk-next-no", e);
      res.status(500).json({ error: e.message });
    }
  });

  // ---------- one count ----------
  router.get("/phystk/:vchr", async (req, res) => {
    try {
      const v = req.params.vchr;
      const [h] = await db.query(`
        SELECT vchr_no AS VCHR_NO,
               DATE_FORMAT(stock_date,'%Y-%m-%d') AS STOCK_DATE,
               sadj_vchr AS SADJ_VCHR, IFNULL(posted,'N') AS POSTED,
               narration AS NARRATION, approved_by AS APPROVED_BY,
               DATE_FORMAT(approved_on,'%d/%m/%Y %H:%i') AS APPROVED_ON
          FROM phy_stk_hdr WHERE vchr_no = ?`, [v]);
      if (!h.length) return res.status(404).json({ error: `Voucher ${v} not found` });

      const [items] = await db.query(`
        SELECT i.sr_no AS SR_NO, i.item_code AS ITEM_CODE,
               IFNULL(i.bar_code, m.BAR_CODE) AS BAR_CODE,
               m.ITEM_NAME1 AS ITEM_NAME1, m.ITEM_UNIT AS ITEM_UNIT,
               i.comp_stock AS COMP_STOCK, i.phy_stock_qty AS PHY_STOCK_QTY,
               i.avg_cost AS AVG_COST, i.sales_price AS SALES_PRICE
          FROM phy_stk_items i
          LEFT JOIN item_mst m ON m.ITEM_CODE = i.item_code AND m.LOC_CODE = ?
         WHERE i.vchr_no = ?
         ORDER BY i.sr_no`, [LOC, v]);
      res.json({ hdr: h[0], items });
    } catch (e) {
      console.error("phystk get", e);
      res.status(500).json({ error: e.message });
    }
  });

  // ---------- load items with computer stock as on date ----------
  // body: { date: 'YYYY-MM-DD', onlyStock: true|false, items?: [codes] }
  router.post("/phystk-stock", async (req, res) => {
    try {
      const { date, onlyStock, items } = req.body || {};
      if (!isoOk(date)) return res.status(400).json({ error: "Valid date required" });
      const filter = Array.isArray(items) && items.length > 0;
      const params = filter ? [LOC, date, items, LOC, items] : [LOC, date, LOC];
      let sql = STOCK_SQL(filter);
      if (onlyStock) sql += " HAVING COMP_STOCK <> 0";
      sql += " ORDER BY ITEM_CODE";
      const [rows] = await db.query(sql, params);
      res.json(rows);
    } catch (e) {
      console.error("phystk-stock", e);
      res.status(500).json({ error: e.message });
    }
  });

  // ---------- single item by item code or bar code (scan box) ----------
  router.get("/phystk-item", async (req, res) => {
    try {
      const code = String(req.query.code || "").trim();
      const date = String(req.query.date || "");
      if (!code || !isoOk(date)) return res.status(400).json({ error: "Code and date required" });
      const [m] = await db.query(
        `SELECT ITEM_CODE FROM item_mst
          WHERE LOC_CODE = ? AND (UPPER(ITEM_CODE) = UPPER(?) OR BAR_CODE = ?)
          LIMIT 1`, [LOC, code, code]);
      if (!m.length) return res.status(404).json({ error: `Item / bar code "${code}" not found` });
      const item = m[0].ITEM_CODE;
      const [rows] = await db.query(STOCK_SQL(true), [LOC, date, [item], LOC, [item]]);
      const row = rows[0];
      row.AVG_COST = await avgCost(db, item, date);
      res.json(row);
    } catch (e) {
      console.error("phystk-item", e);
      res.status(500).json({ error: e.message });
    }
  });

  // ---------- save (ADD / EDIT) ----------
  // body: { mode, VCHR_NO, STOCK_DATE:'YYYY-MM-DD', NARRATION, items:[...] }
  router.post("/phystk-save", async (req, res) => {
    const b = req.body || {};
    const mode = String(b.mode || "").toUpperCase();
    const user = userOf(req);
    if (!isoOk(b.STOCK_DATE)) return res.status(400).json({ error: "Valid date required" });
    if (!Array.isArray(b.items) || !b.items.length)
      return res.status(400).json({ error: "No items to save" });

    const seen = new Set();
    for (const it of b.items) {
      const c = String(it.ITEM_CODE || "").trim();
      if (!c) return res.status(400).json({ error: "A line has no item code" });
      if (seen.has(c)) return res.status(400).json({ error: `Item ${c} is entered twice` });
      seen.add(c);
      const q = n(it.PHY_STOCK_QTY);
      if (q !== null && q < 0) return res.status(400).json({ error: `Physical qty of ${c} is negative` });
    }

    for (let attempt = 1; attempt <= 3; attempt++) {
      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();
        let vchr = String(b.VCHR_NO || "").trim();
        let oldDate = null;

        if (mode === "EDIT") {
          const [h] = await conn.query(
            `SELECT IFNULL(posted,'N') AS POSTED, DATE_FORMAT(stock_date,'%Y-%m-%d') AS D
               FROM phy_stk_hdr WHERE vchr_no = ? FOR UPDATE`, [vchr]);
          if (!h.length) throw Object.assign(new Error(`Voucher ${vchr} not found`), { http: 404 });
          if (h[0].POSTED === "Y")
            throw Object.assign(new Error(`Voucher ${vchr} is approved and cannot be changed`), { http: 409 });
          oldDate = h[0].D;
          await conn.query(
            `UPDATE phy_stk_hdr SET stock_date = ?, narration = ?,
                    LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()
              WHERE vchr_no = ?`, [b.STOCK_DATE, b.NARRATION || null, user, vchr]);
          await conn.query("DELETE FROM phy_stk_items WHERE vchr_no = ?", [vchr]);
        } else {
          const [a] = await conn.query(
            "SELECT IFNULL(MAX(CAST(vchr_no AS UNSIGNED)),0)+1 AS N FROM phy_stk_hdr");
          vchr = String(a[0].N);
          await conn.query(
            `INSERT INTO phy_stk_hdr (vchr_no, stock_date, sadj_vchr, narration, posted, CREATED_BY, CREATED_ON)
             VALUES (?, ?, NULL, ?, 'N', ?, NOW())`, [vchr, b.STOCK_DATE, b.NARRATION || null, user]);
        }

        // Avg cost is only needed where there is a difference; AVGCOST is slow, so
        // it is fetched for those lines only, and again if the date changed.
        const dateChanged = oldDate && oldDate !== b.STOCK_DATE;
        const values = [];
        let sr = 0;
        for (const it of b.items) {
          sr++;
          const comp = r2(it.COMP_STOCK);
          const phy = n(it.PHY_STOCK_QTY);
          let cost = n(it.AVG_COST);
          if (phy !== null && r2(phy - comp) !== 0 && (cost === null || cost === 0 || dateChanged)) {
            cost = await avgCost(conn, it.ITEM_CODE, b.STOCK_DATE);
          }
          values.push([
            vchr, b.STOCK_DATE, null, sr, LOC,
            String(it.ITEM_CODE).trim(), it.BAR_CODE || null,
            phy === null ? null : r2(phy), comp, cost, n(it.SALES_PRICE), "N",
          ]);
        }
        await conn.query(
          `INSERT INTO phy_stk_items
             (vchr_no, stock_date, sadj_vchr, sr_no, loc_code, item_code, bar_code,
              phy_stock_qty, comp_stock, avg_cost, sales_price, posted)
           VALUES ?`, [values]);

        await conn.commit();
        conn.release();
        return res.json({ ok: true, VCHR_NO: vchr });
      } catch (e) {
        await conn.rollback().catch(() => {});
        conn.release();
        if (e.code === "ER_DUP_ENTRY" && mode !== "EDIT" && attempt < 3) continue; // number clash, retry
        console.error("phystk-save", e);
        return res.status(e.http || 500).json({ error: e.message });
      }
    }
  });

  // ---------- delete (draft only) ----------
  router.delete("/phystk/:vchr", async (req, res) => {
    const v = req.params.vchr;
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [h] = await conn.query(
        "SELECT IFNULL(posted,'N') AS POSTED FROM phy_stk_hdr WHERE vchr_no = ? FOR UPDATE", [v]);
      if (!h.length) throw Object.assign(new Error(`Voucher ${v} not found`), { http: 404 });
      if (h[0].POSTED === "Y")
        throw Object.assign(new Error(`Voucher ${v} is approved and cannot be deleted`), { http: 409 });
      await conn.query("DELETE FROM phy_stk_items WHERE vchr_no = ?", [v]);
      await conn.query("DELETE FROM phy_stk_hdr WHERE vchr_no = ?", [v]);
      await conn.commit();
      res.json({ ok: true });
    } catch (e) {
      await conn.rollback().catch(() => {});
      console.error("phystk delete", e);
      res.status(e.http || 500).json({ error: e.message });
    } finally {
      conn.release();
    }
  });

  // ---------- approve: push differences to stk_adj ----------
  router.post("/phystk-approve/:vchr", async (req, res) => {
    const v = req.params.vchr;
    const user = userOf(req);
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [h] = await conn.query(
        `SELECT IFNULL(posted,'N') AS POSTED, DATE_FORMAT(stock_date,'%Y-%m-%d') AS D, narration AS NARR
           FROM phy_stk_hdr WHERE vchr_no = ? FOR UPDATE`, [v]);
      if (!h.length) throw Object.assign(new Error(`Voucher ${v} not found`), { http: 404 });
      if (h[0].POSTED === "Y")
        throw Object.assign(new Error(`Voucher ${v} is already approved`), { http: 409 });
      const date = h[0].D;

      const [lines] = await conn.query(
        `SELECT srno_row_id AS RID, item_code AS ITEM_CODE,
                ROUND(phy_stock_qty - comp_stock, 2) AS ADJ, avg_cost AS AVG_COST
           FROM phy_stk_items
          WHERE vchr_no = ? AND phy_stock_qty IS NOT NULL
            AND ROUND(phy_stock_qty - comp_stock, 2) <> 0
          ORDER BY sr_no`, [v]);

      let sadj = null;
      let glValue = 0;
      if (lines.length) {
        const [a] = await conn.query(
          "SELECT IFNULL(MAX(CAST(VCHR_NO AS UNSIGNED)),0)+1 AS N FROM stk_adj_hdr");
        sadj = padSadj(a[0].N);
        const narr = sadjNarr(v, h[0].NARR);
        await conn.query(
          `INSERT INTO stk_adj_hdr (VCHR_NO, VCHR_DATE, NARRATION, CREATED_BY, CREATED_ON)
           VALUES (?, ?, ?, ?, NOW())`, [sadj, date, narr, user]);

        const rows = [];
        let sr = 0;
        for (const l of lines) {
          sr++;
          let cost = n(l.AVG_COST);
          if (cost === null || cost === 0) {
            cost = await avgCost(conn, l.ITEM_CODE, date);
            await conn.query("UPDATE phy_stk_items SET avg_cost = ? WHERE srno_row_id = ?", [cost, l.RID]);
          }
          rows.push([sadj, date, LOC, l.ITEM_CODE, r2(l.ADJ), cost, narr, "Y", user, String(sr)]);
        }
        await conn.query(
          `INSERT INTO stk_adj
             (VCHR_NO, VCHR_DATE, LOC_CODE, ITEM_CODE, QTY, STD_COST, NARRATION, APPROVED, USER_NAME, SR_NO)
           VALUES ?`, [rows]);

        glValue = await postGl(conn, v, sadj, date, rows);
      }

      await conn.query(
        `UPDATE phy_stk_hdr SET posted = 'Y', sadj_vchr = ?, approved_by = ?, approved_on = NOW()
          WHERE vchr_no = ?`, [sadj, user, v]);
      await conn.query(
        "UPDATE phy_stk_items SET posted = 'Y', sadj_vchr = ? WHERE vchr_no = ?", [sadj, v]);

      await conn.commit();
      res.json({ ok: true, SADJ_VCHR: sadj, LINES: lines.length, GL_VALUE: glValue, TRAN_TYPE: STK_ADJ_TRAN_TYPE });
    } catch (e) {
      await conn.rollback().catch(() => {});
      console.error("phystk approve", e);
      res.status(e.http || 500).json({ error: e.message });
    } finally {
      conn.release();
    }
  });

  // ---------- update narration of an approved count (and its Stk.Adj voucher) ----------
  // body: { NARRATION }
  router.post("/phystk-narration/:vchr", async (req, res) => {
    const v = req.params.vchr;
    const user = userOf(req);
    const narration = String((req.body && req.body.NARRATION) || "").slice(0, 200);
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [h] = await conn.query(
        "SELECT sadj_vchr AS SADJ FROM phy_stk_hdr WHERE vchr_no = ? FOR UPDATE", [v]);
      if (!h.length) throw Object.assign(new Error(`Voucher ${v} not found`), { http: 404 });
      await conn.query(
        `UPDATE phy_stk_hdr SET narration = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()
          WHERE vchr_no = ?`, [narration || null, user, v]);
      const sadj = h[0].SADJ;
      if (sadj) {
        const narr = sadjNarr(v, narration);
        await conn.query("UPDATE stk_adj_hdr SET NARRATION = ? WHERE VCHR_NO = ?", [narr, sadj]);
        await conn.query("UPDATE stk_adj SET NARRATION = ? WHERE VCHR_NO = ?", [narr, sadj]);
      }
      await conn.commit();
      res.json({ ok: true, SADJ_VCHR: sadj || null });
    } catch (e) {
      await conn.rollback().catch(() => {});
      console.error("phystk narration", e);
      res.status(e.http || 500).json({ error: e.message });
    } finally {
      conn.release();
    }
  });

  // ---------- revoke approval: remove the Stk.Adj voucher, count back to draft ----------
  router.post("/phystk-revoke/:vchr", async (req, res) => {
    const v = req.params.vchr;
    const user = userOf(req);
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [h] = await conn.query(
        `SELECT IFNULL(posted,'N') AS POSTED, sadj_vchr AS SADJ, DATE_FORMAT(stock_date,'%Y-%m-%d') AS D
           FROM phy_stk_hdr WHERE vchr_no = ? FOR UPDATE`, [v]);
      if (!h.length) throw Object.assign(new Error(`Voucher ${v} not found`), { http: 404 });
      if (h[0].POSTED !== "Y")
        throw Object.assign(new Error(`Voucher ${v} is not approved`), { http: 409 });

      // not allowed when the count date is before the current accounting period
      const [p] = await conn.query(
        `SELECT DATE_FORMAT(START_DATE,'%d/%m/%Y') AS S,
                (? < START_DATE) AS BEFORE_PERIOD
           FROM ac_period LIMIT 1`, [h[0].D]);
      if (p.length && Number(p[0].BEFORE_PERIOD) === 1)
        throw Object.assign(
          new Error(`Count date is before the current accounting period (starts ${p[0].S}) — approval cannot be revoked`),
          { http: 409 });

      const sadj = h[0].SADJ;
      let lines = 0;
      if (sadj) {
        const [d] = await conn.query("DELETE FROM stk_adj WHERE VCHR_NO = ?", [sadj]);
        lines = d.affectedRows || 0;
        await conn.query("DELETE FROM stk_adj_hdr WHERE VCHR_NO = ?", [sadj]);
        await conn.query("DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [STK_ADJ_TRAN_TYPE, sadj]);
      }
      await conn.query(
        `UPDATE phy_stk_hdr SET posted = 'N', sadj_vchr = NULL, approved_by = NULL, approved_on = NULL,
                LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()
          WHERE vchr_no = ?`, [user, v]);
      await conn.query(
        "UPDATE phy_stk_items SET posted = 'N', sadj_vchr = NULL WHERE vchr_no = ?", [v]);

      await conn.commit();
      res.json({ ok: true, SADJ_VCHR: sadj || null, LINES: lines });
    } catch (e) {
      await conn.rollback().catch(() => {});
      console.error("phystk revoke", e);
      res.status(e.http || 500).json({ error: e.message });
    } finally {
      conn.release();
    }
  });

  // F9 item list for Physical Stock
router.get("/phys-stk/item-lov", (req, res) => {
  const words = String(req.query.q || "").trim().split(/\s+/).filter(Boolean).slice(0, 5);
  const where = ["LOC_CODE = '01'"];
  const args = [];
  for (const w of words) {
    where.push("(ITEM_CODE LIKE ? OR BAR_CODE LIKE ? OR ITEM_NAME1 LIKE ?)");
    args.push(`%${w}%`, `%${w}%`, `%${w}%`);
  }
  const sql = `SELECT ITEM_CODE, BAR_CODE, ITEM_NAME1, ITEM_UNIT, CL_STOCK
                 FROM item_mst
                WHERE ${where.join(" AND ")}
                ORDER BY ITEM_CODE
                LIMIT 200`;
  connection.query(sql, args, (err, rows) =>
    err ? res.status(500).json({ error: err.message }) : res.json(rows)
  );
});
// categories with item counts, for the Load Items picker
router.get("/phys-stk/cats", (req, res) => {
  const sql = `SELECT c.CAT_CODE, c.CAT_NAME, COUNT(i.ITEM_CODE) AS ITEMS
                 FROM cat_mst c
                 LEFT JOIN item_mst i ON i.CAT_CODE = c.CAT_CODE AND i.LOC_CODE = '01'
                WHERE c.LOC_CODE = '01'
                GROUP BY c.CAT_CODE, c.CAT_NAME
                ORDER BY c.CAT_CODE`;
  connection.query(sql, (err, rows) =>
    err ? res.status(500).json({ error: err.message }) : res.json(rows)
  );
});

// item codes of one category
router.get("/phys-stk/cat-items", (req, res) => {
  connection.query(
    "SELECT ITEM_CODE FROM item_mst WHERE LOC_CODE = '01' AND CAT_CODE = ?",
    [String(req.query.cat || "")],
    (err, rows) => (err ? res.status(500).json({ error: err.message }) : res.json(rows.map((r) => r.ITEM_CODE)))
  );
});
  return router;
};
