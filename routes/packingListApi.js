// routes/packingListApi.js — Packing List (packlist_hdr / packlist_items / packlist_pallets)
// HayatDb.js:
//   const packingListApi = require("./routes/packingListApi");
//   app.use("/api", packingListApi(connection));
//
// PACK_NO is NNNN/YY, restarting each year. In URLs it travels as NNNN-YY, so no %2F problems behind Nginx.
// A print-only document: nothing is posted to tran_acc or stock.
const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();

  const fromKey = (k) => String(k || "").trim().replace("-", "/");
  const str = (v, n) => { const s = String(v ?? "").trim(); return s ? s.slice(0, n) : null; };
  const num = (v) => { if (v === null || v === undefined || String(v).trim() === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
  const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  const userOf = (req) => str(req.user?.username || req.user?.user_name || req.user?.USER_NAME || req.body?.userName, 30);
  const isIso = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
  // column read that doesn't depend on upper / lower case
  const col = (row, ...names) => {
    if (!row) return "";
    const keys = Object.keys(row);
    for (const n of names) {
      const k = keys.find((x) => x.toUpperCase() === n);
      if (k && row[k] !== null && String(row[k]).trim() !== "") return String(row[k]).trim();
    }
    return "";
  };
  const fail = (res, where, e) => { console.error(`packlist ${where}:`, e); res.status(500).json({ error: e.sqlMessage || e.message }); };

  const bareNo = (v) => String(v ?? "").trim().replace(/^0+/, "");
  // 0000004152 → 004152, as on the form
  const invText = (v) => { const t = String(v ?? "").trim(); return /^\d+$/.test(t) ? (bareNo(t) || "0").padStart(6, "0") : t; };
  const colCache = {};
  async function columns(table) {
    if (!colCache[table]) { const [c] = await db.query(`SHOW COLUMNS FROM ${table}`); colCache[table] = new Set(c.map((x) => x.Field.toUpperCase())); }
    return colCache[table];
  }

  async function nextNo(conn, yy) {
    const [[r]] = await conn.query(
      "SELECT MAX(CAST(SUBSTRING_INDEX(PACK_NO,'/',1) AS UNSIGNED)) AS m FROM packlist_hdr WHERE PACK_NO LIKE ?", [`%/${yy}`]);
    return `${String(Number(r.m || 0) + 1).padStart(4, "0")}/${yy}`;
  }

  // ── list ────────────────────────────────────────────────────────────────
  router.get("/packlist/period", async (req, res) => {
    try {
      const [[p]] = await db.query("SELECT DATE_FORMAT(START_DATE,'%Y-%m-%d') AS f, DATE_FORMAT(END_DATE,'%Y-%m-%d') AS t FROM ac_period LIMIT 1");
      res.json({ from: p?.f || "", to: p?.t || "" });
    } catch (e) { fail(res, "period", e); }
  });

  router.get("/packlist/list", async (req, res) => {
    try {
      const w = [], a = [];
      if (isIso(req.query.from)) { w.push("h.PACK_DATE >= ?"); a.push(req.query.from); }
      if (isIso(req.query.to)) { w.push("h.PACK_DATE <= ?"); a.push(req.query.to); }
      const [rows] = await db.query(
        `SELECT h.PACK_NO, DATE_FORMAT(h.PACK_DATE,'%Y-%m-%d') AS PACK_DATE, h.INV_NO, h.CUST_CODE, h.CONS_NAME, h.ATTENTION,
                h.SHIP_MODE, h.CONTAINER_NO, h.CONTAINER_TYPE, h.NO_OF_PALLETS, h.PALLET_WEIGHT, h.GROSS_WEIGHT,
                h.CREATED_BY, (SELECT COUNT(*) FROM packlist_items i WHERE i.PACK_NO = h.PACK_NO) AS ITEM_CNT
           FROM packlist_hdr h ${w.length ? "WHERE " + w.join(" AND ") : ""}
          ORDER BY h.PACK_DATE DESC, h.SRNO_ROW_ID DESC`, a);
      res.json(rows);
    } catch (e) { fail(res, "list", e); }
  });

  // ── look-ups ────────────────────────────────────────────────────────────
  router.get("/packlist/next-no", async (req, res) => {
    try {
      const d = isIso(req.query.date) ? req.query.date : new Date().toISOString().slice(0, 10);
      res.json({ packNo: await nextNo(db, d.slice(2, 4)) });
    } catch (e) { fail(res, "next-no", e); }
  });

  router.get("/packlist/customers", async (req, res) => {
    try {
      const q = `%${String(req.query.q || "").trim()}%`;
      const [rows] = await db.query(
        "SELECT cust_code AS code, cust_name AS name FROM cus_mst WHERE cust_name LIKE ? OR cust_code LIKE ? ORDER BY cust_name LIMIT 300", [q, q]);
      res.json(rows);
    } catch (e) { fail(res, "customers", e); }
  });

  // Consignee details: the customer's last packing list if there is one (it has the TIN / VRN lines), else cus_mst
  async function consignee(cust) {
    const [[last]] = await db.query(
      "SELECT PACK_NO, CONS_NAME, CONS_ADDRESS, ATTENTION FROM packlist_hdr WHERE CUST_CODE = ? ORDER BY PACK_DATE DESC, SRNO_ROW_ID DESC LIMIT 1", [cust]);
    if (last) return { custCode: cust, name: last.CONS_NAME, address: last.CONS_ADDRESS || "", attention: last.ATTENTION || "", source: `packing list ${last.PACK_NO}` };
    const [[c]] = await db.query("SELECT * FROM cus_mst WHERE cust_code = ? LIMIT 1", [cust]);
    if (!c) return null;
    const lines = ["CUST_ADR1", "CUST_ADR2", "CUST_ADR3", "CUST_ADR4"].map((k) => col(c, k)).filter(Boolean);
    const tel = col(c, "CUS_TEL1"); if (tel) lines.push(`TEL: ${tel}`);
    return { custCode: cust, name: col(c, "CUST_NAME"), address: lines.join("\n"), attention: col(c, "CONTACT_PR"), source: "customer master" };
  }
  router.get("/packlist/consignee/:cust", async (req, res) => {
    try {
      const c = await consignee(req.params.cust);
      return c ? res.json(c) : res.status(404).json({ error: "Customer not found" });
    } catch (e) { fail(res, "consignee", e); }
  });

  // Invoice dropdown: newest first; ?cust= limits it to one customer, ?q= filters on number, customer or job
  // Amount = lines (qty x rate x contract % less discount) + VAT, in the currency of the invoice
  router.get("/packlist/invoices", async (req, res) => {
    try {
      const H = await columns("fab_inv_hdr"), D = await columns("fab_inv_dtl");
      const cc = H.has("CUST_CODE") ? "CUST_CODE" : "CUS_CODE", job = H.has("JOB_NO") ? "h.JOB_NO" : "NULL";
      const w = [], a = [], cust = String(req.query.cust || "").trim(), q = String(req.query.q || "").trim();
      if (H.has("INV_CANCELLED")) w.push("IFNULL(h.INV_CANCELLED,'N') <> 'Y'");
      if (cust) { w.push(`h.${cc} = ?`); a.push(cust); }
      if (q) { w.push(`(h.INV_NO LIKE ? OR c.cust_name LIKE ? OR h.${cc} LIKE ? OR ${job} LIKE ?)`); a.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
      const [rows] = await db.query(
        `SELECT h.INV_NO AS invNo, DATE_FORMAT(h.INV_DATE,'%Y-%m-%d') AS invDate, h.${cc} AS custCode, c.cust_name AS custName, ${job} AS jobNo,
                ${H.has("CONTRACT_AMT_PERCENT") ? "IFNULL(NULLIF(h.CONTRACT_AMT_PERCENT,0),100)" : "100"} AS pct
           FROM fab_inv_hdr h LEFT JOIN cus_mst c ON c.cust_code = h.${cc}
          ${w.length ? "WHERE " + w.join(" AND ") : ""}
          ORDER BY h.INV_DATE DESC, h.INV_NO DESC LIMIT 200`, a);
      if (!rows.length) return res.json([]);
      const disc = D.has("DIS_COUNT") ? "IFNULL(DIS_COUNT,0)" : "0", vat = D.has("VAT_PERC") ? "IFNULL(VAT_PERC,0)" : "0";
      const [sums] = await db.query(
        `SELECT INV_NO, SUM(IFNULL(INV_QTY,0)*IFNULL(INV_RATE,0)*(1+${vat}/100)) AS g, SUM(${disc}*(1+${vat}/100)) AS d
           FROM fab_inv_dtl WHERE INV_NO IN (?) GROUP BY INV_NO`, [rows.map((x) => x.invNo)]);
      const amt = new Map(sums.map((x) => [bareNo(x.INV_NO), x]));
      const [used] = await db.query("SELECT INV_NO, PACK_NO FROM packlist_hdr WHERE INV_NO IS NOT NULL");
      const pl = new Map(used.map((x) => [bareNo(x.INV_NO), x.PACK_NO]));
      res.json(rows.map(({ pct, ...x }) => {
        const m = amt.get(bareNo(x.invNo));
        return { ...x, invNo: invText(x.invNo), amount: m ? r2(Number(m.g) * Number(pct) / 100 - Number(m.d)) : 0, packNo: pl.get(bareNo(x.invNo)) || "" };
      }));
    } catch (e) { fail(res, "invoices", e); }
  });

  // Manufacturing invoice → customer + one line per invoice line. The panel name comes from job_panels.PANEL_REF.
  router.get("/packlist/invoice/:invNo", async (req, res) => {
    try {
      const raw = String(req.params.invNo).trim(), bare = raw.replace(/^0+/, "") || "0";
      const keys = [...new Set([raw, bare, bare.padStart(6, "0"), bare.padStart(10, "0")])];
      const [[h]] = await db.query("SELECT * FROM fab_inv_hdr WHERE INV_NO IN (?) LIMIT 1", [keys]);
      if (!h) return res.status(404).json({ error: `Invoice ${raw} not found in Manufacturing invoices` });
      const invNo = col(h, "INV_NO"), jobNo = col(h, "JOB_NO"), cust = col(h, "CUST_CODE", "CUS_CODE");
      const [dtl] = await db.query("SELECT * FROM fab_inv_dtl WHERE INV_NO = ? ORDER BY SR_NO", [invNo]);
      const key = (v) => String(v ?? "").trim().replace(/^0+/, "");
      const refs = {};
      if (jobNo) {
        const [p] = await db.query("SELECT * FROM job_panels WHERE JOB_NO = ?", [jobNo]);
        for (const x of p) refs[key(col(x, "SR_NO"))] = col(x, "PANEL_REF");
      }
      const plain = (s) => s.replace(/<br\s*\/?>|<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
        .split("\n").map((t) => t.trim()).find(Boolean) || "";
      const lines = dtl.map((d) => {
        const ref = key(col(d, "PANEL_NO")) ? refs[key(col(d, "PANEL_NO"))] : "";
        return { DESCRIPTION: (ref || plain(col(d, "INV_ITEM_DESC"))).slice(0, 250), QTY: Number(col(d, "INV_QTY")) || 1, UOM: col(d, "INV_UNIT").slice(0, 10) };
      }).filter((l) => l.DESCRIPTION);
      const [used] = await db.query("SELECT PACK_NO FROM packlist_hdr WHERE INV_NO IN (?)", [keys]);
      res.json({ invNo: invText(invNo), jobNo, consignee: cust ? await consignee(cust) : null, lines, usedIn: used.map((u) => u.PACK_NO) });
    } catch (e) { fail(res, "invoice", e); }
  });

  // ── one document ────────────────────────────────────────────────────────
  router.get("/packlist/doc/:key", async (req, res) => {
    try {
      const no = fromKey(req.params.key);
      const [[hdr]] = await db.query("SELECT h.*, DATE_FORMAT(h.PACK_DATE,'%Y-%m-%d') AS PACK_DATE FROM packlist_hdr h WHERE h.PACK_NO = ?", [no]);
      if (!hdr) return res.status(404).json({ error: `Packing List ${no} not found` });
      const [items] = await db.query("SELECT * FROM packlist_items WHERE PACK_NO = ? ORDER BY SR_NO", [no]);
      const [pallets] = await db.query("SELECT * FROM packlist_pallets WHERE PACK_NO = ? ORDER BY SR_NO", [no]);
      let company = "";
      try { const [[c]] = await db.query("SELECT * FROM company LIMIT 1"); company = col(c, "NAME"); } catch { /* print falls back to blank */ }
      res.json({ hdr, items, pallets, company });
    } catch (e) { fail(res, "doc", e); }
  });

  router.put("/packlist/save", async (req, res) => {
    const { mode, hdr = {}, items = [], pallets = [], packNo, typedNo } = req.body || {};
    const edit = mode === "EDIT";
    if (!edit && mode !== "ADD") return res.status(400).json({ error: "Unknown mode" });
    if (!isIso(hdr.PACK_DATE)) return res.status(400).json({ error: "Packing List date is required" });
    if (!str(hdr.CONS_NAME, 120)) return res.status(400).json({ error: "Consignee name is required" });
    const its = items.filter((i) => str(i.DESCRIPTION, 250));
    if (!its.length) return res.status(400).json({ error: "Enter at least one item" });
    if ((edit || typedNo) && !/^\d{4}\/\d{2}$/.test(String(packNo || ""))) return res.status(400).json({ error: "Packing List No must be like 0094/26" });

    const itemRows = its.map((i, n) => {
      const q = num(i.QTY) ?? 1, g = num(i.GROSS_WT);
      return [n + 1, str(i.DESCRIPTION, 250), str(i.HS_CODE, 15), str(i.ORIGIN, 30), q, str(i.UOM, 10), num(i.DIM_H), num(i.DIM_W), num(i.DIM_D), g, g === null ? null : r2(q * g)];
    });
    const gross = r2(itemRows.reduce((t, r) => t + (r[10] || 0), 0));
    const pals = pallets.map((p) => [num(p.DIM_L), num(p.DIM_W), num(p.DIM_H), num(p.WEIGHT)]).filter((p) => p.some((v) => v !== null)).map((p, n) => [n + 1, ...p]);
    const H = {
      PACK_DATE: hdr.PACK_DATE, INV_NO: str(hdr.INV_NO, 10), JOB_NO: str(hdr.JOB_NO, 20), CUST_CODE: str(hdr.CUST_CODE, 10),
      CONS_NAME: str(hdr.CONS_NAME, 120), CONS_ADDRESS: str(hdr.CONS_ADDRESS, 600), ATTENTION: str(hdr.ATTENTION, 80),
      SHIP_MODE: str(hdr.SHIP_MODE, 20), CONTAINER_NO: str(hdr.CONTAINER_NO, 40), CONTAINER_TYPE: str(hdr.CONTAINER_TYPE, 20),
      // pallet lines decide the count and weight; without lines the typed figures are kept
      NO_OF_PALLETS: pals.length || num(hdr.NO_OF_PALLETS), PALLET_WEIGHT: pals.length ? r2(pals.reduce((t, p) => t + (p[4] || 0), 0)) : num(hdr.PALLET_WEIGHT),
      GROSS_WEIGHT: gross, REMARKS: str(hdr.REMARKS, 250),
    };
    const user = userOf(req);

    for (let attempt = 1; ; attempt++) {
      let conn;
      try {
        conn = await db.getConnection();
        await conn.beginTransaction();
        let no = String(packNo || "");
        if (edit) {
          const [r] = await conn.query("UPDATE packlist_hdr SET ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE PACK_NO = ?", [H, user, no]);
          if (!r.affectedRows) { await conn.rollback(); return res.status(404).json({ error: `Packing List ${no} no longer exists` }); }
          await conn.query("DELETE FROM packlist_items WHERE PACK_NO = ?", [no]);
          await conn.query("DELETE FROM packlist_pallets WHERE PACK_NO = ?", [no]);
        } else {
          if (!typedNo) no = await nextNo(conn, hdr.PACK_DATE.slice(2, 4));
          await conn.query("INSERT INTO packlist_hdr SET ?, CREATED_ON = NOW()", [{ PACK_NO: no, ...H, CREATED_BY: user }]);
        }
        await conn.query("INSERT INTO packlist_items (PACK_NO,SR_NO,DESCRIPTION,HS_CODE,ORIGIN,QTY,UOM,DIM_H,DIM_W,DIM_D,GROSS_WT,TOTAL_WT) VALUES ?", [itemRows.map((r) => [no, ...r])]);
        if (pals.length) await conn.query("INSERT INTO packlist_pallets (PACK_NO,SR_NO,DIM_L,DIM_W,DIM_H,WEIGHT) VALUES ?", [pals.map((p) => [no, ...p])]);
        await conn.commit();
        return res.json({ ok: true, packNo: no, grossWeight: gross });
      } catch (e) {
        if (conn) await conn.rollback().catch(() => {});
        if (e.code === "ER_DUP_ENTRY" && typedNo) return res.status(409).json({ error: `Packing List No ${packNo} is already used` });
        // two users saving together: take the next number and try again
        if (["ER_DUP_ENTRY", "ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(e.code) && attempt < 6) continue;
        return fail(res, "save", e);
      } finally { if (conn) conn.release(); }
    }
  });

  router.delete("/packlist/doc/:key", async (req, res) => {
    try {
      const no = fromKey(req.params.key);
      const [r] = await db.query("DELETE FROM packlist_hdr WHERE PACK_NO = ?", [no]);   // items and pallets go by FK cascade
      return r.affectedRows ? res.json({ ok: true }) : res.status(404).json({ error: `Packing List ${no} not found` });
    } catch (e) { fail(res, "delete", e); }
  });

  return router;
};
