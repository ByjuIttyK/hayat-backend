// routes/supplierPerformanceRoutes.js - Supplier Performance                                          26-Dec-2026
//
// Register in HayatDb.js:  app.use("/api", authMiddleware, require("./routes/supplierPerformanceRoutes")(connection));
// Needs lpo_net.DLV_DAYS (supplierPerformance.sql). Read only.
//
//   GET /api/supplier-performance?from=2026-01-01&to=2026-12-31
//
// Delivery  stock LPOs dated in the period. On time = everything received (SRV) within DLV_DAYS of the LPO date.
//           Part received after the days are over = late, short. Nothing received = pending, not scored.
// Price     rate of the same item, first against last purchase in the period (purchase_hdr / purchase_items).
// Returns   purchase returns, stock and approved non-stock, against stock and non-stock purchases.
// Non-goods and foreign purchases are not included. The score and rating are worked out in hooks/useSupplierPerf.ts.
const express = require("express");

const DAYS = 14;                                              // when lpo_net.DLV_DAYS is empty
const s = (v) => String(v ?? "").trim();
const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(n(v) * 100) / 100;
const sr = (v) => { const t = s(v), x = parseInt(t, 10); return Number.isNaN(x) ? t : String(x); };
const dayNo = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const YMD = (c) => `DATE_FORMAT(${c}, '%Y-%m-%d')`;
const todayUae = () => new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10);

module.exports = function (connection) {
  const router = express.Router();
  const q = async (sql, p) => (await connection.promise().query(sql, p))[0];
  const optional = (rows) => rows.catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return []; throw e; });
  const has = async (table, col) => (await q("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND LOWER(table_name) = ? AND UPPER(column_name) = ?", [table, col])).length > 0;

  router.get("/supplier-performance", async (req, res) => {
    const from = s(req.query.from), to = s(req.query.to), ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
    if (!ok(from) || !ok(to) || from > to) return res.status(400).send("Enter a valid period");
    try {
      const nsNet = await has("purchase_hdr_ns", "INV_NET_AMT") ? "h.INV_NET_AMT" : "h.INV_AMOUNT";
      const days = await has("lpo_net", "DLV_DAYS") ? "l.DLV_DAYS" : DAYS;
      const P = [from, to];
      const [lpos, items, srvs, purch, purchNs, rates, ret, retNs] = await Promise.all([
        q(`SELECT l.LPO_NO AS no, l.SUP_CODE AS sup, ${YMD("l.LPO_DATE")} AS d, ${days} AS days FROM lpo_net l WHERE l.LPO_DATE >= ? AND l.LPO_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND IFNULL(l.LPO_TYPE, 'S') <> 'N'`, P),
        q(`SELECT i.LPO_NO AS no, i.SR_NO AS sr, i.ITEM_CODE AS item, i.QTY AS qty FROM lpo_items i JOIN lpo_net l ON l.LPO_NO = i.LPO_NO WHERE l.LPO_DATE >= ? AND l.LPO_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND i.QTY > 0`, P),
        q(`SELECT h.PO_NO AS no, h.SUP_CODE AS sup, i.SR_NO AS sr, i.ITEM_CODE AS item, i.QTY AS qty, ${YMD("i.SRV_DATE")} AS d FROM srv_hdr h JOIN srv_items i ON i.SRV_NO = h.SRV_NO WHERE i.SRV_DATE >= ? AND h.PO_NO IS NOT NULL AND i.QTY > 0`, [from]),
        q(`SELECT h.SUP_CODE AS sup, SUM(h.INV_AMOUNT) AS amt FROM purchase_hdr h WHERE h.PJV_DATE >= ? AND h.PJV_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND IFNULL(h.CAN_CEL, 'N') <> 'Y' GROUP BY h.SUP_CODE`, P),
        q(`SELECT h.SUP_CODE AS sup, SUM(${nsNet}) AS amt FROM purchase_hdr_ns h WHERE h.PJV_DATE >= ? AND h.PJV_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND IFNULL(h.CAN_CEL, 'N') <> 'Y' GROUP BY h.SUP_CODE`, P),
        q(`SELECT h.SUP_CODE AS sup, i.ITEM_CODE AS item, COALESCE(m.ITEM_NAME1, '') AS name, i.COST AS cost, i.QTY AS qty, ${YMD("h.PJV_DATE")} AS d FROM purchase_hdr h JOIN purchase_items i ON i.PJV_NO = h.PJV_NO LEFT JOIN item_mst m ON m.ITEM_CODE = i.ITEM_CODE
            WHERE h.PJV_DATE >= ? AND h.PJV_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND IFNULL(h.CAN_CEL, 'N') <> 'Y' AND i.COST > 0 AND i.QTY > 0 AND TRIM(IFNULL(i.ITEM_CODE, '')) <> '' ORDER BY h.PJV_DATE, h.PJV_NO`, P),
        q(`SELECT h.VCHR_NO AS no, h.SUP_CODE AS sup, ${YMD("h.VCHR_DATE")} AS d, h.INV_AMOUNT AS amt, h.NARRATION AS nar FROM pret_hdr h WHERE h.VCHR_DATE >= ? AND h.VCHR_DATE < DATE_ADD(?, INTERVAL 1 DAY)`, P),
        optional(q(`SELECT h.PRET_NO AS no, h.SUP_CODE AS sup, ${YMD("h.PRET_DATE")} AS d, h.NET_AMOUNT AS amt, h.NARRATION AS nar FROM pret_ns_hdr h WHERE h.PRET_DATE >= ? AND h.PRET_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND h.APPR_STATUS = 'A' AND IFNULL(h.CAN_CEL, 'N') <> 'Y'`, P)),
      ]);

      const sups = new Map(), of = (code) => { const k = s(code); if (!sups.has(k)) sups.set(k, { code: k, name: "", amount: 0, lpos: [], prices: [], returns: [] }); return sups.get(k); };
      for (const r of [...purch, ...purchNs]) of(r.sup).amount += n(r.amt);

      // deliveries: an SRV line belongs to the LPO line with the same LPO no., Sr no. and (when the LPO line has one) item code
      const lines = new Map(), recd = new Map(), today = dayNo(todayUae());
      const push = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
      for (const i of items) push(lines, s(i.no), i);
      for (const r of srvs) push(recd, `${s(r.no)}|${s(r.sup)}`, r);
      for (const l of lpos) {
        const no = s(l.no), li = lines.get(no), start = dayNo(l.d);
        if (!li) continue;
        const allowed = l.days === null ? DAYS : n(l.days), got = recd.get(`${no}|${s(l.sup)}`) || [];
        let ordered = 0, received = 0, short = false, last = "";
        for (const x of li) {
          const g = got.filter((r) => sr(r.sr) === sr(x.sr) && (!s(x.item) || s(r.item) === s(x.item))).sort((a, b) => a.d.localeCompare(b.d));
          let have = 0;
          for (const r of g) { if (have >= n(x.qty) - 0.0005) break; have += n(r.qty); if (r.d > last) last = r.d; }
          ordered += n(x.qty); received += Math.min(have, n(x.qty));
          if (have < n(x.qty) - 0.0005) short = true;
        }
        const taken = last ? Math.max(0, dayNo(last) - start) : null, over = today > start + allowed;
        // open: nothing received, or part received and the days are not over
        const open = taken === null || (short && !over);
        of(l.sup).lpos.push({ no, date: dmy(l.d), d: l.d, allowed, taken, ordered: r2(ordered), received: r2(received), short, open, overdue: open && over, late: open ? 0 : Math.max(0, taken - allowed) });
      }

      const byItem = new Map();
      for (const r of rates) push(byItem, `${s(r.sup)}|${s(r.item)}`, r);
      for (const l of byItem.values()) {
        const a = l[0], z = l[l.length - 1];
        if (l.length < 2 || a.d === z.d) continue;
        of(a.sup).prices.push({ item: s(a.item), name: s(a.name), date: dmy(z.d), oldRate: n(a.cost), newRate: n(z.cost), change: ((n(z.cost) - n(a.cost)) / n(a.cost)) * 100, value: r2(l.reduce((t, x) => t + n(x.cost) * n(x.qty), 0)) });
      }
      for (const r of [...ret, ...retNs]) of(r.sup).returns.push({ no: s(r.no), d: r.d, date: dmy(r.d), amount: r2(r.amt), reason: s(r.nar) });

      sups.delete("");
      if (sups.size) for (const r of await q("SELECT SUP_CODE AS c, SUP_NAME AS n FROM sup_mst WHERE SUP_CODE IN (?)", [[...sups.keys()]])) if (sups.has(s(r.c))) sups.get(s(r.c)).name = s(r.n);
      const newest = (a, b) => b.d.localeCompare(a.d);
      res.json({ from, to, suppliers: [...sups.values()].map((x) => ({ ...x, amount: r2(x.amount), lpos: x.lpos.sort(newest), returns: x.returns.sort(newest), prices: x.prices.sort((a, b) => b.change - a.change) })) });
    } catch (e) {
      console.error("[supplierPerformance]", e);
      res.status(500).send(e.sqlMessage || e.message);
    }
  });

  return router;
};
