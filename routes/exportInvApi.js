// routes/exportInvApi.js — Export Invoice (expinv_hdr / expinv_items)
// The customs / export print of a Manufacturing invoice, under the same invoice number.
// Print-only: nothing is posted to tran_acc, and fab_inv_* is only read.
// HayatDb.js:
//   const exportInvApi = require("./routes/exportInvApi");
//   app.use("/api", exportInvApi(connection));
// Customer / invoice dropdowns and the list period come from packingListApi.js.
const express = require("express");

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();

  const str = (v, n) => { const s = String(v ?? "").trim(); return s ? s.slice(0, n) : null; };
  const num = (v) => { const n = Number(v); return v !== null && v !== undefined && String(v).trim() !== "" && Number.isFinite(n) ? n : null; };
  const r2 = (n) => Math.round((n + Number.EPSILON * Math.sign(n || 1)) * 100) / 100;
  const isIso = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
  const bare = (v) => String(v ?? "").trim().replace(/^0+/, "");
  const invText = (v) => { const t = String(v ?? "").trim(); return /^\d+$/.test(t) ? (bare(t) || "0").padStart(6, "0") : t; };     // 0000004230 → 004230
  const invKeys = (v) => { const t = String(v).trim(), b = bare(t) || "0"; return [...new Set([t, b, b.padStart(6, "0"), b.padStart(10, "0")])]; };
  const userOf = (req) => str(req.user?.username || req.user?.user_name || req.user?.USER_NAME || req.body?.userName, 30);
  const up = (row) => (row ? Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v])) : null);
  const fail = (res, where, e) => { console.error(`expinv ${where}:`, e); res.status(500).json({ error: e.sqlMessage || e.message }); };

  // Mfg. invoice with the price of each line after contract % and discount, or null
  async function mfgInvoice(inv) {
    const [[h0]] = await db.query(
      "SELECT h.*, DATE_FORMAT(h.INV_DATE,'%Y-%m-%d') AS D_ISO FROM fab_inv_hdr h WHERE h.INV_NO IN (?) LIMIT 1", [invKeys(inv)]);
    if (!h0) return null;
    const h = up(h0);
    const [dtl] = await db.query("SELECT * FROM fab_inv_dtl WHERE INV_NO = ? ORDER BY SR_NO", [h.INV_NO]);
    const pct = num(h.CONTRACT_AMT_PERCENT) || 100;
    const lines = dtl.map(up).map((d) => {
      const qty = num(d.INV_QTY) || 0;
      const amount = r2(qty * (num(d.INV_RATE) || 0) * pct / 100 - (num(d.DIS_COUNT) || 0));
      return { d, qty, amount, price: qty ? r2(amount / qty) : 0, vat: num(d.VAT_PERC) };
    });
    const vatPerc = lines.reduce((m, l) => Math.max(m, l.vat ?? 0), 0);
    const sub = r2(lines.reduce((t, l) => t + l.amount, 0));
    return { h, lines, pct, vatPerc, sub, currency: (num(h.CONVERT_RATE) || 1) > 1.5 ? "USD" : "AED" };
  }

  router.get("/expinv/list", async (req, res) => {
    try {
      const w = [], a = [];
      if (isIso(req.query.from)) { w.push("h.INV_DATE >= ?"); a.push(req.query.from); }
      if (isIso(req.query.to)) { w.push("h.INV_DATE <= ?"); a.push(req.query.to); }
      const [rows] = await db.query(
        `SELECT h.INV_NO, DATE_FORMAT(h.INV_DATE,'%Y-%m-%d') AS INV_DATE, h.PACK_NO, h.CUST_CODE, h.CONS_NAME, h.SHIP_MODE, h.SHIP_TERM,
                h.CURRENCY, h.NET_AMOUNT, h.CREATED_BY, (SELECT COUNT(*) FROM expinv_items i WHERE i.INV_NO = h.INV_NO) AS ITEM_CNT
           FROM expinv_hdr h ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY h.INV_DATE DESC, h.INV_NO DESC`, a);
      res.json(rows);
    } catch (e) { fail(res, "list", e); }
  });

  // Packing list dropdown, newest first
  router.get("/expinv/packlists", async (req, res) => {
    try {
      const w = [], a = [], q = String(req.query.q || "").trim(), cust = String(req.query.cust || "").trim();
      if (cust) { w.push("CUST_CODE = ?"); a.push(cust); }
      if (q) { w.push("(PACK_NO LIKE ? OR INV_NO LIKE ? OR CONS_NAME LIKE ?)"); a.push(`%${q}%`, `%${q}%`, `%${q}%`); }
      const [rows] = await db.query(
        `SELECT PACK_NO AS packNo, DATE_FORMAT(PACK_DATE,'%Y-%m-%d') AS packDate, INV_NO AS invNo, CONS_NAME AS consName
           FROM packlist_hdr ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY PACK_DATE DESC, SRNO_ROW_ID DESC LIMIT 200`, a);
      res.json(rows);
    } catch (e) { fail(res, "packlists", e); }
  });

  async function packList(where, args) {
    const [[p]] = await db.query(`SELECT * FROM packlist_hdr WHERE ${where} ORDER BY PACK_DATE DESC, SRNO_ROW_ID DESC LIMIT 1`, args);
    if (!p) return null;
    const [items] = await db.query("SELECT DESCRIPTION, HS_CODE, ORIGIN, UOM FROM packlist_items WHERE PACK_NO = ? ORDER BY SR_NO", [p.PACK_NO]);
    return { packNo: p.PACK_NO, invNo: p.INV_NO || "", custCode: p.CUST_CODE || "", name: p.CONS_NAME, address: p.CONS_ADDRESS || "", contact: p.ATTENTION || "", shipMode: p.SHIP_MODE || "", items };
  }
  router.get("/expinv/packlist", async (req, res) => {
    try {
      const p = await packList("PACK_NO = ?", [String(req.query.no || "").trim()]);
      return p ? res.json(p) : res.status(404).json({ error: "Packing list not found" });
    } catch (e) { fail(res, "packlist", e); }
  });

  // Everything the screen needs from a Mfg. invoice: date, customer, lines with prices, and its packing list
  router.get("/expinv/invoice/:inv", async (req, res) => {
    try {
      const m = await mfgInvoice(req.params.inv);
      if (!m) return res.status(404).json({ error: `Invoice ${req.params.inv} not found in Manufacturing invoices` });
      const keys = invKeys(m.h.INV_NO);
      const pack = await packList("INV_NO IN (?)", [keys]);
      const refs = {};
      if (m.h.JOB_NO) {
        const [p] = await db.query("SELECT * FROM job_panels WHERE JOB_NO = ?", [m.h.JOB_NO]);
        for (const x of p.map(up)) refs[bare(x.SR_NO)] = String(x.PANEL_REF || "").trim();
      }
      const plain = (s) => String(s || "").replace(/<br\s*\/?>|<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").split("\n").map((t) => t.trim()).find(Boolean) || "";
      const packed = new Map((pack?.items || []).map((i) => [String(i.DESCRIPTION).trim().toUpperCase(), i]));
      const lines = m.lines.map((l) => {
        const desc = (refs[bare(l.d.PANEL_NO)] && bare(l.d.PANEL_NO) ? refs[bare(l.d.PANEL_NO)] : plain(l.d.INV_ITEM_DESC)).slice(0, 250);
        const pk = packed.get(desc.toUpperCase());
        return { DESCRIPTION: desc, QTY: l.qty, UNIT: String(l.d.INV_UNIT || "").trim().slice(0, 10), UNIT_PRICE: l.price, HS_CODE: pk?.HS_CODE || "", ORIGIN: pk?.ORIGIN || "" };
      });
      const [used] = await db.query("SELECT INV_NO FROM expinv_hdr WHERE INV_NO IN (?)", [keys]);
      res.json({
        invNo: invText(m.h.INV_NO), invDate: m.h.D_ISO, jobNo: m.h.JOB_NO || "", custCode: m.h.CUST_CODE || "", cancelled: m.h.INV_CANCELLED === "Y",
        currency: m.currency, vatPerc: m.vatPerc, subTotal: m.sub, lines, pack, exists: used.length > 0,
      });
    } catch (e) { fail(res, "invoice", e); }
  });

  router.get("/expinv/doc/:inv", async (req, res) => {
    try {
      const inv = String(req.params.inv);
      const [[hdr]] = await db.query("SELECT h.*, DATE_FORMAT(h.INV_DATE,'%Y-%m-%d') AS INV_DATE FROM expinv_hdr h WHERE h.INV_NO = ?", [inv]);
      if (!hdr) return res.status(404).json({ error: `Export Invoice ${inv} not found` });
      const [items] = await db.query("SELECT * FROM expinv_items WHERE INV_NO = ? ORDER BY SR_NO", [inv]);
      const m = await mfgInvoice(inv).catch(() => null);
      let company = "";
      try { const [[c]] = await db.query("SELECT * FROM company LIMIT 1"); company = String(up(c)?.NAME || "").trim(); } catch { /* blank on the print */ }
      res.json({ hdr, items, company, mfgSubTotal: m ? m.sub : null });
    } catch (e) { fail(res, "doc", e); }
  });

  router.put("/expinv/save", async (req, res) => {
    const { mode, hdr = {}, items = [] } = req.body || {};
    const edit = mode === "EDIT", bad = (t) => res.status(400).json({ error: t });
    if (!edit && mode !== "ADD") return bad("Unknown mode");
    const inv = invText(hdr.INV_NO);
    if (!/^[A-Za-z0-9-]{1,10}$/.test(inv)) return bad("Enter a valid Invoice No");
    if (!isIso(hdr.INV_DATE)) return bad("Invoice date is required");
    if (!str(hdr.CONS_NAME, 120)) return bad("Consignee name is required");
    const its = items.filter((i) => str(i.DESCRIPTION, 250));
    if (!its.length) return bad("Enter at least one item");
    const vatPerc = num(hdr.VAT_PERC) ?? 0;
    if (vatPerc < 0 || vatPerc > 100) return bad("VAT % is not valid");
    const rows = its.map((i, n) => {
      const q = num(i.QTY) ?? 1, p = r2(num(i.UNIT_PRICE) ?? 0);
      return [inv, n + 1, str(i.DESCRIPTION, 250), str(i.HS_CODE, 15), str(i.ORIGIN, 30), q, str(i.UNIT, 10), p, r2(q * p)];
    });
    const sub = r2(rows.reduce((t, r) => t + r[8], 0)), vat = r2(sub * vatPerc / 100);
    const H = {
      INV_DATE: hdr.INV_DATE, PACK_NO: str(hdr.PACK_NO, 10), JOB_NO: str(hdr.JOB_NO, 20), CUST_CODE: str(hdr.CUST_CODE, 10), CONS_NAME: str(hdr.CONS_NAME, 120),
      CONS_ADDRESS: str(hdr.CONS_ADDRESS, 600), CONTACT_PERSON: str(hdr.CONTACT_PERSON, 80), SHIP_MODE: str(hdr.SHIP_MODE, 20), SHIP_TERM: str(hdr.SHIP_TERM, 40),
      REMARKS: str(hdr.REMARKS, 250), CURRENCY: hdr.CURRENCY === "USD" ? "USD" : "AED", SUB_TOTAL: sub, VAT_PERC: vatPerc, VAT_AMOUNT: vat, NET_AMOUNT: r2(sub + vat),
    };
    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();
      if (edit) {
        const [r] = await conn.query("UPDATE expinv_hdr SET ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE INV_NO = ?", [H, userOf(req), inv]);
        if (!r.affectedRows) { await conn.rollback(); return res.status(404).json({ error: `Export Invoice ${inv} no longer exists` }); }
        await conn.query("DELETE FROM expinv_items WHERE INV_NO = ?", [inv]);
      } else {
        await conn.query("INSERT INTO expinv_hdr SET ?, CREATED_ON = NOW()", [{ INV_NO: inv, ...H, CREATED_BY: userOf(req) }]);
      }
      await conn.query("INSERT INTO expinv_items (INV_NO,SR_NO,DESCRIPTION,HS_CODE,ORIGIN,QTY,UNIT,UNIT_PRICE,AMOUNT) VALUES ?", [rows]);
      await conn.commit();
      res.json({ ok: true, invNo: inv });
    } catch (e) {
      if (conn) await conn.rollback().catch(() => {});
      if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ error: `Export Invoice ${inv} already exists. Open it from the list with EDIT.` });
      fail(res, "save", e);
    } finally { if (conn) conn.release(); }
  });

  router.delete("/expinv/doc/:inv", async (req, res) => {
    try {
      const [r] = await db.query("DELETE FROM expinv_hdr WHERE INV_NO = ?", [req.params.inv]);      // items go by FK cascade
      return r.affectedRows ? res.json({ ok: true }) : res.status(404).json({ error: "Export Invoice not found" });
    } catch (e) { fail(res, "delete", e); }
  });

  return router;
};
