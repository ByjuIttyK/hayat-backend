// routes/consInvoice.js
// Consolidated Invoice (print-only) — groups Fabrication Invoices of one customer.
// Register in HayatDb.js:
//   const consInvoiceRoutes = require("./routes/consInvoice");
//   app.use("/api", consInvoiceRoutes(connection));

const express = require("express");

// ---------------------------------------------------------------------------
// COLUMN MAP — the only place to adjust if a fab_inv_* column name differs.
// ---------------------------------------------------------------------------
const C = {
  hdr: "fab_inv_hdr",
  dtl: "fab_inv_dtl",
  // header
  invNo: "INV_NO",
  invDate: "INV_DATE",
  cusCode: "CUST_CODE",
  jobNo: "JOB_NO",   // check with: desc fab_inv_hdr   (set to "" if there is no such column)
  lpoNo: "LPO_NO",   // check with: desc fab_inv_hdr   (set to "" if there is no such column)
  // detail (fab_inv_dtl)
  dSrNo: "SR_NO",
  dPanel: "PANEL_NO",
  dDesc: "INV_ITEM_DESC",
  dUnit: "INV_UNIT",
  dQty: "INV_QTY",
  dRate: "INV_RATE",
  dDisc: "DIS_COUNT",
  dVatPerc: "VAT_PERC",
};

// Line taxable = INV_QTY × INV_RATE − DIS_COUNT ; line VAT = taxable × VAT_PERC / 100
const LINE_TAXABLE = `(IFNULL(${C.dQty},0) * IFNULL(${C.dRate},0) - IFNULL(${C.dDisc},0))`;

// Per-invoice totals worked out from fab_inv_dtl (fab_inv_hdr has no total columns)
const INV_TOTALS = `
  (SELECT ${C.invNo} AS INV_NO,
          ROUND(SUM(${LINE_TAXABLE}), 2)                                   AS taxable,
          ROUND(SUM(${LINE_TAXABLE} * IFNULL(${C.dVatPerc},0) / 100), 2)   AS vat
     FROM ${C.dtl}
    GROUP BY ${C.invNo})`;

const colOrNull = (col, alias) => (col ? `h.${col} AS ${alias}` : `NULL AS ${alias}`);

const MAX_RETRY = 5;

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();

  const userOf = (req) =>
    String(req.user?.user_name || req.user?.username || req.user?.USER_ID || "").slice(0, 30);

  // Customers who have at least one fabrication invoice
  router.get("/cons-inv/customers", async (req, res) => {
    try {
      const [rows] = await db.query(
        `SELECT DISTINCT c.cust_code AS code, c.cust_name AS name
           FROM ${C.hdr} h
           JOIN cus_mst c ON c.cust_code = h.${C.cusCode}
          ORDER BY c.cust_name`
      );
      res.json(rows);
    } catch (e) {
      console.error("cons-inv/customers", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Invoices of a customer that are free, or already in THIS combined invoice
  router.get("/cons-inv/invoices/:cusCode", async (req, res) => {
    const consNo = Number(req.query.consNo || 0);
    try {
      const [rows] = await db.query(
        `SELECT h.${C.invNo} AS invNo,
                DATE_FORMAT(h.${C.invDate}, '%d/%m/%Y') AS invDate,
                ${colOrNull(C.jobNo, "jobNo")},
                ${colOrNull(C.lpoNo, "lpoNo")},
                IFNULL(t.taxable,0)                 AS taxable,
                IFNULL(t.vat,0)                     AS vat,
                IFNULL(t.taxable,0) + IFNULL(t.vat,0) AS net
           FROM ${C.hdr} h
           LEFT JOIN ${INV_TOTALS} t ON t.INV_NO = h.${C.invNo}
           LEFT JOIN cons_inv_dtl d ON d.INV_NO = h.${C.invNo}
          WHERE h.${C.cusCode} = ?
            AND (d.CONS_NO IS NULL OR d.CONS_NO = ?)
          ORDER BY h.${C.invDate}, h.${C.invNo}`,
        [req.params.cusCode, consNo]
      );
      res.json(rows);
    } catch (e) {
      console.error("cons-inv/invoices", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Lines of the selected invoices, in the given order
  router.post("/cons-inv/lines", async (req, res) => {
    const invNos = Array.isArray(req.body?.invNos) ? req.body.invNos : [];
    if (!invNos.length) return res.json([]);
    try {
      const [rows] = await db.query(
        `SELECT ${C.invNo} AS invNo, ${C.dSrNo} AS srNo, ${C.dPanel} AS panelNo,
                ${C.dDesc} AS descr, ${C.dUnit} AS unit,
                IFNULL(${C.dQty},0) AS qty, IFNULL(${C.dRate},0) AS rate,
                IFNULL(${C.dDisc},0) AS disc,
                ROUND(${LINE_TAXABLE}, 2) AS amount
           FROM ${C.dtl}
          WHERE ${C.invNo} IN (?)
          ORDER BY FIELD(${C.invNo}, ?), ${C.dSrNo}`,
        [invNos, invNos]
      );
      res.json(rows);
    } catch (e) {
      console.error("cons-inv/lines", e);
      res.status(500).json({ error: e.message });
    }
  });

  // List of combined invoices — ?from=yyyy-mm-dd&to=yyyy-mm-dd (defaults to ac_period)
  router.get("/cons-inv-list", async (req, res) => {
    try {
      let { from, to } = req.query;
      if (!from || !to) {
        const [[p]] = await db.query(
          `SELECT DATE_FORMAT(START_DATE,'%Y-%m-%d') AS s, DATE_FORMAT(END_DATE,'%Y-%m-%d') AS e FROM ac_period LIMIT 1`
        );
        from = from || p?.s || "1900-01-01";
        to = to || p?.e || "2999-12-31";
      }
      const [rows] = await db.query(
        `SELECT CONS_NO AS consNo, CONS_REF AS consRef,
                DATE_FORMAT(CONS_DATE,'%d/%m/%Y') AS consDate,
                CUS_CODE AS cusCode, CUST_NAME AS custName, INVOICES AS invoices,
                TOT_TAXABLE AS taxable, TOT_VAT AS vat, TOT_NET AS net, CREATED_BY AS createdBy
           FROM v_cons_inv_list
          WHERE CONS_DATE BETWEEN ? AND ?
          ORDER BY CONS_NO DESC`,
        [from, to]
      );
      res.json({ from, to, rows });
    } catch (e) {
      console.error("cons-inv-list", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Load one combined invoice (EDIT / VIEW)
  router.get("/cons-inv/:consNo", async (req, res) => {
    try {
      const [[hdr]] = await db.query(
        `SELECT h.*, DATE_FORMAT(h.CONS_DATE, '%d/%m/%Y') AS CONS_DATE_DMY, c.cust_name AS CUST_NAME
           FROM cons_inv_hdr h LEFT JOIN cus_mst c ON c.cust_code = h.CUS_CODE
          WHERE h.CONS_NO = ?`,
        [req.params.consNo]
      );
      if (!hdr) return res.status(404).json({ error: "Combined invoice not found" });
      const [dtl] = await db.query(
        `SELECT INV_NO FROM cons_inv_dtl WHERE CONS_NO = ? ORDER BY SEQ`,
        [req.params.consNo]
      );
      // descriptions edited on this consolidated invoice (fabrication invoices unchanged)
      const [descs] = await db.query(
        `SELECT INV_NO, SR_NO, DESCR FROM cons_inv_desc WHERE CONS_NO = ?`,
        [req.params.consNo]
      );
      res.json({ hdr, invNos: dtl.map((r) => r.INV_NO), descs });
    } catch (e) {
      console.error("cons-inv/get", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Save — body: { mode: 'ADD'|'EDIT', consNo, consDate (yyyy-mm-dd), cusCode, viewMode, remarks, invNos[],
  //                descs[]: { invNo, srNo, descr } — edited line descriptions,
//                delKeys: JSON string '["<invNo>|<srNo>", …]' — lines deleted from this consolidated invoice }
// Needs: ALTER TABLE cons_inv_hdr ADD COLUMN DEL_KEYS TEXT NULL;
  router.post("/save-consinv", async (req, res) => {
    const { mode, consDate, cusCode, viewMode, remarks } = req.body || {};
    const invNos = Array.isArray(req.body?.invNos) ? req.body.invNos.map(String) : [];
    if (!cusCode) return res.status(400).json({ error: "Select a customer" });
    if (!consDate) return res.status(400).json({ error: "Enter the date" });
    if (invNos.length < 1) return res.status(400).json({ error: "Select at least one invoice" });
    const user = userOf(req);
    const invSet = new Set(invNos);
    const descs = (Array.isArray(req.body?.descs) ? req.body.descs : [])
      .map((d) => ({ invNo: String(d?.invNo ?? ""), srNo: String(d?.srNo ?? ""), descr: String(d?.descr ?? "") }))
      .filter((d) => d.invNo && d.srNo && invSet.has(d.invNo));

    // Deleted lines: keys "<invNo>|<srNo>" of the ticked invoices only
    let delRaw = req.body?.delKeys;
    if (typeof delRaw === "string") { try { delRaw = JSON.parse(delRaw); } catch { delRaw = []; } }
    const delKeys = Array.from(new Set((Array.isArray(delRaw) ? delRaw : []).map(String)))
      .filter((k) => { const i = k.indexOf("|"); return i > 0 && i < k.length - 1 && invSet.has(k.slice(0, i)); });
    const delPairs = delKeys.map((k) => { const i = k.indexOf("|"); return [k.slice(0, i), k.slice(i + 1)]; });

    let conn;
    try {
      conn = await db.getConnection();

      // Validate invoices belong to the customer + compute totals from the source invoices
      const [chk] = await conn.query(
        `SELECT h.${C.invNo} AS invNo,
                IFNULL(t.taxable,0) t, IFNULL(t.vat,0) v, IFNULL(t.taxable,0) + IFNULL(t.vat,0) n
           FROM ${C.hdr} h
           LEFT JOIN ${INV_TOTALS} t ON t.INV_NO = h.${C.invNo}
          WHERE h.${C.cusCode} = ? AND h.${C.invNo} IN (?)`,
        [cusCode, invNos]
      );
      if (chk.length !== invNos.length) {
        const ok = new Set(chk.map((r) => String(r.invNo)));
        const bad = invNos.filter((x) => !ok.has(x));
        return res.status(400).json({ error: `Not invoices of this customer: ${bad.join(", ")}` });
      }
      // Amount of the deleted lines, per invoice
      const delAmt = {};
      if (delPairs.length) {
        const [dr] = await conn.query(
          `SELECT ${C.invNo} AS invNo, SUM(ROUND(${LINE_TAXABLE}, 2)) AS amt
             FROM ${C.dtl}
            WHERE (${C.invNo}, ${C.dSrNo}) IN (?)
            GROUP BY ${C.invNo}`,
          [delPairs]
        );
        dr.forEach((r) => { delAmt[String(r.invNo)] = Number(r.amt || 0); });
      }
      // Totals after deleted lines: taxable less the deleted amount, VAT reduced in the
      // same proportion (same rule as the screen and printout); untouched invoices as invoiced
      const r2 = (x) => Math.round((Number(x || 0) + Number.EPSILON) * 100) / 100;
      const tot = chk.reduce((a, r) => {
        const t0 = Number(r.t), v0 = Number(r.v), n0 = Number(r.n);
        const d = delAmt[String(r.invNo)] || 0;
        if (!d) return { t: a.t + t0, v: a.v + v0, n: a.n + n0 };
        const t = r2(t0 - d);
        const v = t0 ? r2((v0 * t) / t0) : 0;
        const n = r2(n0 - (t0 - t) - (v0 - v));
        return { t: a.t + t, v: a.v + v, n: a.n + n };
      }, { t: 0, v: 0, n: 0 });
      tot.t = r2(tot.t); tot.v = r2(tot.v); tot.n = r2(tot.n);
      const delJson = delKeys.length ? JSON.stringify(delKeys) : null;

      let consNo = Number(req.body.consNo || 0);

      for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
        await conn.beginTransaction();
        try {
          if (mode === "ADD") {
            const [[m]] = await conn.query(
              `SELECT IFNULL(MAX(CONS_NO),0) + 1 AS nxt FROM cons_inv_hdr`
            );
            consNo = m.nxt;
            await conn.query(
              `INSERT INTO cons_inv_hdr
                 (CONS_NO, CONS_DATE, CUS_CODE, VIEW_MODE, REMARKS, TOT_TAXABLE, TOT_VAT, TOT_NET, DEL_KEYS, CREATED_BY, CREATED_ON)
               VALUES (?,?,?,?,?,?,?,?,?,?,NOW())`,
              [consNo, consDate, cusCode, viewMode === "M" ? "M" : "D", remarks || null, tot.t, tot.v, tot.n, delJson, user]
            );
          } else {
            const [u] = await conn.query(
              `UPDATE cons_inv_hdr
                  SET CONS_DATE=?, CUS_CODE=?, VIEW_MODE=?, REMARKS=?, TOT_TAXABLE=?, TOT_VAT=?, TOT_NET=?,
                      DEL_KEYS=?, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW()
                WHERE CONS_NO=?`,
              [consDate, cusCode, viewMode === "M" ? "M" : "D", remarks || null, tot.t, tot.v, tot.n, delJson, user, consNo]
            );
            if (!u.affectedRows) throw Object.assign(new Error("Combined invoice not found"), { http: 404 });
            await conn.query(`DELETE FROM cons_inv_dtl WHERE CONS_NO = ?`, [consNo]);
            await conn.query(`DELETE FROM cons_inv_desc WHERE CONS_NO = ?`, [consNo]);
          }

          const vals = invNos.map((inv, i) => [consNo, i + 1, inv]);
          await conn.query(`INSERT INTO cons_inv_dtl (CONS_NO, SEQ, INV_NO) VALUES ?`, [vals]);
          if (descs.length) {
            await conn.query(
              `INSERT INTO cons_inv_desc (CONS_NO, INV_NO, SR_NO, DESCR) VALUES ?`,
              [descs.map((d) => [consNo, d.invNo, d.srNo, d.descr])]
            );
          }

          await conn.commit();
          return res.json({ success: true, consNo, consRef: `CINV/${String(consNo).padStart(4, "0")}` });
        } catch (err) {
          await conn.rollback();
          if (err.code === "ER_DUP_ENTRY" && /uk_cons_inv_dtl_inv/.test(err.message)) {
            const m = err.message.match(/Duplicate entry '([^']+)'/);
            return res.status(409).json({
              error: `Invoice ${m ? m[1] : ""} is already in another combined invoice`,
            });
          }
          if (mode === "ADD" && err.code === "ER_DUP_ENTRY" && attempt < MAX_RETRY) continue; // number clash → retry
          throw err;
        }
      }
    } catch (e) {
      console.error("save-consinv", e);
      res.status(e.http || 500).json({ error: e.message });
    } finally {
      if (conn) conn.release();
    }
  });

  router.delete("/cons-inv/:consNo", async (req, res) => {
    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();
      await conn.query(`DELETE FROM cons_inv_dtl WHERE CONS_NO = ?`, [req.params.consNo]);
      await conn.query(`DELETE FROM cons_inv_desc WHERE CONS_NO = ?`, [req.params.consNo]);
      await conn.query(`DELETE FROM cons_inv_hdr WHERE CONS_NO = ?`, [req.params.consNo]);
      await conn.commit();
      res.json({ success: true });
    } catch (e) {
      if (conn) await conn.rollback();
      res.status(500).json({ error: e.message });
    } finally {
      if (conn) conn.release();
    }
  });

  return router;
};
