// routes/vat201Api.js
// VAT 201 Return Summary (UAE FTA return) — 14-Dec-2026
// Register in HayatDb.js:
//   const vat201Api = require("./routes/vat201Api");
//   app.use("/api", vat201Api(connection));
//
// How the boxes are built
// ───────────────────────
// Every figure comes from tran_acc, one voucher at a time (TRAN_TYPE + VCHR_NO).
// Any voucher dated in the period that touches a VAT account is picked up,
// whichever screen made it: fabrication / sales invoices, sales returns,
// credit / debit notes, stock, non-stock and non-goods purchases, purchase
// returns, petty cash, JVs. So no source table can be forgotten, and the
// return always agrees with the VAT accounts in the ledger.
//
// For each voucher:
//   VAT_OUT  = credits − debits on the VAT on Sales account
//   VAT_IN   = debits − credits on the Input VAT account(s)
//   CUST_AMT = debits − credits on customer accounts (cus_mst)
//   SUP_AMT  = credits − debits on supplier accounts (sup_mst)
//
//   VAT_IN and VAT_OUT both  → reverse charge (Box 3, or Box 6 for a foreign
//                              goods purchase 'FP…'), and the same in Box 10
//   VAT_OUT only             → Box 1 (emirate of the establishment)
//                              value = CUST_AMT − VAT_OUT
//   VAT_IN only              → Box 9, value = SUP_AMT − VAT_IN
//   no VAT, sales tran type  → Box 4 zero-rated (exports), value = CUST_AMT
// A voucher with no customer / supplier line (petty cash, JV) takes its value
// as VAT ÷ 5%. Returns and notes come out negative on their own (the party and
// VAT lines run the other way), which is what the return needs.
//
// Standard-rated supplies go in the emirate of the company's fixed
// establishment (FTA rule), not the customer's emirate, so Box 1 is one
// emirate, chosen on the screen and saved with the return.
//
// Boxes 2, 5 and 7, and the Adjustment column, are typed on the screen and
// saved in vat201_hdr.ADJ_JSON.

const express = require("express");

// ── Settings: check these against your chart of accounts ─────────────────────
const VAT201_CFG = {
  VAT_OUT_ACC: "300-001-0-001",                       // VAT ON SALES
  VAT_IN_ACCS: ["142-004-0-001", "142-004-0-002"],    // VAT ON PURCHASES (NGP posts to -002)
  // Sales tran types: a voucher of these types with no VAT is a zero-rated
  // supply (Box 4). '06' = Fabrication Invoice. ADD the tran type of the
  // Trading Sales Invoice (net_sales) and of Credit / Debit Notes here.
  SALES_TRAN_TYPES: ["06", "08"],
  FOREIGN_PJV_PREFIX: "FP",                           // foreign purchase PJV no → imports (Box 6)
  STD_RATE: 0.05,
  // A voucher whose value × 5% is more than this away from its VAT goes on the
  // "to review" list (mixed-rate invoice, rounding, wrong VAT %).
  REVIEW_TOLERANCE: 1.0,
};

const EMIRATE_BOXES = ["1a", "1b", "1c", "1d", "1e", "1f", "1g"];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isIsoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

/**
 * Sort the voucher totals into return boxes. Pure function (no DB), so it can
 * be tested on its own.
 * @param {Array} vouchers rows of the voucher query
 * @param {string} emirateBox '1a'..'1g'
 */
function classifyVouchers(vouchers, emirateBox, cfg = VAT201_CFG) {
  const eps = 0.005;
  const docs = [];
  for (const v of vouchers) {
    const vatOut = r2(v.VAT_OUT);
    const vatIn = r2(v.VAT_IN);
    const cust = r2(v.CUST_AMT);
    const sup = r2(v.SUP_AMT);
    const base = {
      TRAN_TYPE: String(v.TRAN_TYPE ?? "").trim(),
      VCHR_NO: String(v.VCHR_NO ?? "").trim(),
      DOC_DATE: v.DOC_DATE,
    };
    const fromVat = (vat) => r2(vat / cfg.STD_RATE);
    const reviewIf = (amount, vat) =>
      Math.abs(r2(amount * cfg.STD_RATE) - vat) > cfg.REVIEW_TOLERANCE
        ? `Value × 5% = ${r2(amount * cfg.STD_RATE).toFixed(2)}, VAT ${vat.toFixed(2)}`
        : null;

    if (Math.abs(vatIn) > eps && Math.abs(vatOut) > eps) {
      // Reverse charge: output and input VAT on the same voucher
      const goods = base.VCHR_NO.toUpperCase().startsWith(cfg.FOREIGN_PJV_PREFIX);
      const amount = Math.abs(sup) > eps ? sup : fromVat(vatIn);
      const party = { PARTY_CODE: v.SUP_CODE || "", PARTY_NAME: v.SUP_NAME || "" };
      docs.push({ ...base, ...party, BOX: goods ? "6" : "3", AMOUNT: amount, VAT: vatOut,
        REVIEW: reviewIf(amount, vatOut) });
      docs.push({ ...base, ...party, BOX: "10", AMOUNT: amount, VAT: vatIn, REVIEW: null });
      if (Math.abs(vatIn - vatOut) > eps) {
        docs[docs.length - 1].REVIEW = `Reverse charge out ${vatOut.toFixed(2)} ≠ in ${vatIn.toFixed(2)}`;
      }
    } else if (Math.abs(vatOut) > eps) {
      const hasCust = Math.abs(cust) > eps;
      const amount = hasCust ? r2(cust - vatOut) : fromVat(vatOut);
      docs.push({ ...base, PARTY_CODE: v.CUST_CODE || "", PARTY_NAME: v.CUST_NAME || "",
        BOX: emirateBox, AMOUNT: amount, VAT: vatOut,
        REVIEW: hasCust ? reviewIf(amount, vatOut) : "No customer line — value taken as VAT ÷ 5%" });
    } else if (Math.abs(vatIn) > eps) {
      const hasSup = Math.abs(sup) > eps;
      const amount = hasSup ? r2(sup - vatIn) : fromVat(vatIn);
      docs.push({ ...base, PARTY_CODE: v.SUP_CODE || "", PARTY_NAME: v.SUP_NAME || "",
        BOX: "9", AMOUNT: amount, VAT: vatIn,
        // Petty cash / JV have no supplier line by design — not a review item
        REVIEW: hasSup ? reviewIf(amount, vatIn) : null });
    } else if (cfg.SALES_TRAN_TYPES.includes(base.TRAN_TYPE) && Math.abs(cust) > eps) {
      docs.push({ ...base, PARTY_CODE: v.CUST_CODE || "", PARTY_NAME: v.CUST_NAME || "",
        BOX: "4", AMOUNT: cust, VAT: 0, REVIEW: null });
    }
  }
  return docs;
}

/** Box totals from the documents plus the manual figures. */
function buildBoxes(docs, adj = {}, emirateBox = "1c") {
  const num = (v) => r2(String(v ?? "").replace(/,/g, ""));
  const box = {};
  const keys = [...EMIRATE_BOXES, "2", "3", "4", "5", "6", "7", "9", "10"];
  for (const k of keys) box[k] = { amount: 0, vat: 0, adj: 0, count: 0 };
  for (const d of docs) {
    const b = box[d.BOX];
    if (!b) continue;
    b.amount = r2(b.amount + d.AMOUNT);
    b.vat = r2(b.vat + d.VAT);
    b.count += 1;
  }
  // Manual boxes (typed on the screen)
  for (const k of ["2", "5", "7"]) {
    box[k].amount = r2(box[k].amount + num(adj[`b${k}_amount`]));
    box[k].vat = r2(box[k].vat + num(adj[`b${k}_vat`]));
  }
  // Adjustment column: Box 1 (establishment emirate) and Box 9
  box[emirateBox].adj = num(adj.b1_adj);
  box["9"].adj = num(adj.b9_adj);

  const outKeys = [...EMIRATE_BOXES, "2", "3", "4", "5", "6", "7"];
  const box8 = {
    amount: r2(outKeys.reduce((s, k) => s + box[k].amount, 0)),
    vat: r2(outKeys.reduce((s, k) => s + box[k].vat, 0)),
    adj: r2(outKeys.reduce((s, k) => s + box[k].adj, 0)),
  };
  const box11 = {
    amount: r2(box["9"].amount + box["10"].amount),
    vat: r2(box["9"].vat + box["10"].vat),
    adj: r2(box["9"].adj + box["10"].adj),
  };
  const b12 = r2(box8.vat + box8.adj);
  const b13 = r2(box11.vat + box11.adj);
  return { box, box8, box11, box12: b12, box13: b13, box14: r2(b12 - b13) };
}

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

  // ── One row per voucher that touches VAT (or is a sales voucher) ─────────
  const loadVouchers = (from, to) => {
    const vatAccs = [VAT201_CFG.VAT_OUT_ACC, ...VAT201_CFG.VAT_IN_ACCS];
    return q(
      `SELECT t.TRAN_TYPE, t.VCHR_NO,
              DATE_FORMAT(MIN(t.DATTE), '%Y-%m-%d') AS DOC_DATE,
              SUM(CASE WHEN t.ACC_CODE = ?
                       THEN IF(t.DB_CR = 'C', t.AMOUNT, -t.AMOUNT) ELSE 0 END) AS VAT_OUT,
              SUM(CASE WHEN t.ACC_CODE IN (?)
                       THEN IF(t.DB_CR = 'D', t.AMOUNT, -t.AMOUNT) ELSE 0 END) AS VAT_IN,
              SUM(CASE WHEN c.cust_code IS NOT NULL
                       THEN IF(t.DB_CR = 'D', t.AMOUNT, -t.AMOUNT) ELSE 0 END) AS CUST_AMT,
              SUM(CASE WHEN s.sup_code IS NOT NULL
                       THEN IF(t.DB_CR = 'C', t.AMOUNT, -t.AMOUNT) ELSE 0 END) AS SUP_AMT,
              MAX(c.cust_code) AS CUST_CODE, MAX(c.cust_name) AS CUST_NAME,
              MAX(s.sup_code)  AS SUP_CODE,  MAX(s.sup_name)  AS SUP_NAME
         FROM (SELECT DISTINCT TRAN_TYPE, VCHR_NO
                 FROM tran_acc
                WHERE DATTE BETWEEN ? AND ?
                  AND (ACC_CODE IN (?) OR TRAN_TYPE IN (?))) v
         JOIN tran_acc t ON t.TRAN_TYPE = v.TRAN_TYPE AND t.VCHR_NO = v.VCHR_NO
         LEFT JOIN cus_mst c ON c.cust_code = t.ACC_CODE
         LEFT JOIN sup_mst s ON s.sup_code  = t.ACC_CODE
        GROUP BY t.TRAN_TYPE, t.VCHR_NO
        ORDER BY DOC_DATE, t.TRAN_TYPE, t.VCHR_NO`,
      [VAT201_CFG.VAT_OUT_ACC, VAT201_CFG.VAT_IN_ACCS, from, to, vatAccs, VAT201_CFG.SALES_TRAN_TYPES]
    );
  };

  // ── Purchase documents vs G/L: VAT on the purchase headers against the
  //    Box 9 VAT of tran type 07. A difference means a purchase whose header
  //    VAT and G/L VAT disagree (edited after posting, or posted by hand).
  const purchaseDocVat = async (from, to) => {
    const parts = [
      ["Stock purchases", `SELECT COALESCE(SUM(VAT_AMOUNT),0) v FROM purchase_hdr
                             WHERE PJV_DATE BETWEEN ? AND ? AND COALESCE(CAN_CEL,'N') <> 'Y'`],
      ["Non-stock purchases", `SELECT COALESCE(SUM(VAT_AMOUNT),0) v FROM purchase_hdr_ns
                             WHERE PJV_DATE BETWEEN ? AND ? AND COALESCE(CAN_CEL,'N') <> 'Y'`],
      ["Non-goods purchases", `SELECT COALESCE(SUM(VAT_AMOUNT),0) v FROM ngp_net
                             WHERE PRCH_DATE BETWEEN ? AND ?`],
    ];
    const out = [];
    for (const [label, sql] of parts) {
      try {
        const [r] = await q(sql, [from, to]);
        out.push({ label, vat: r2(r.v), ok: true });
      } catch (e) {
        // One table failing (e.g. a column not added yet) must not stop the return
        out.push({ label, vat: 0, ok: false, error: e.sqlMessage || e.message });
      }
    }
    return out;
  };

  const loadSaved = async (from, to) => {
    const rows = await q(
      `SELECT DATE_FORMAT(PERIOD_FROM,'%Y-%m-%d') PERIOD_FROM, DATE_FORMAT(PERIOD_TO,'%Y-%m-%d') PERIOD_TO,
              EMIRATE_BOX, STATUS, ADJ_JSON, BOX_JSON, DATE_FORMAT(FILED_ON,'%Y-%m-%d') FILED_ON,
              FILED_REF, REMARKS, CREATED_BY, LAST_EDITED_BY,
              DATE_FORMAT(COALESCE(LAST_EDITED_ON, CREATED_ON),'%d/%m/%Y %H:%i') SAVED_AT
         FROM vat201_hdr WHERE PERIOD_FROM = ? AND PERIOD_TO = ?`,
      [from, to]
    );
    if (!rows.length) return null;
    const r = rows[0];
    const parse = (j) => (j == null ? null : typeof j === "string" ? JSON.parse(j) : j);
    return { ...r, ADJ_JSON: parse(r.ADJ_JSON) || {}, BOX_JSON: parse(r.BOX_JSON) };
  };

  // GET /api/vat201?from=yyyy-MM-dd&to=yyyy-MM-dd[&emirate=1c]
  router.get("/vat201", async (req, res) => {
    try {
      const { from, to } = req.query;
      if (!isIsoDate(from) || !isIsoDate(to)) {
        return res.status(400).json({ message: "from and to must be yyyy-MM-dd" });
      }
      if (from > to) return res.status(400).json({ message: "From date is after To date" });

      const saved = await loadSaved(from, to).catch((e) => {
        // vat201_hdr not created yet: the return still computes
        console.warn("vat201_hdr:", e.sqlMessage || e.message);
        return null;
      });
      const emirate = EMIRATE_BOXES.includes(String(req.query.emirate))
        ? String(req.query.emirate)
        : saved?.EMIRATE_BOX || "1c";
      const adj = saved?.ADJ_JSON || {};

      const vouchers = await loadVouchers(from, to);
      const docs = classifyVouchers(vouchers, emirate);
      const totals = buildBoxes(docs, adj, emirate);

      // G/L side of the check
      const box9Purchases = r2(docs.filter((d) => d.BOX === "9" && d.TRAN_TYPE === "07")
        .reduce((s, d) => s + d.VAT, 0));
      const purchaseDocs = await purchaseDocVat(from, to);
      const purchaseDocTotal = r2(purchaseDocs.reduce((s, p) => s + p.vat, 0));

      res.json({
        from, to, emirate,
        config: { vatOutAcc: VAT201_CFG.VAT_OUT_ACC, vatInAccs: VAT201_CFG.VAT_IN_ACCS },
        totals,
        docs,
        reviewCount: docs.filter((d) => d.REVIEW).length,
        checks: {
          purchaseDocs,
          purchaseDocTotal,
          box9Purchases,
          purchaseDiff: r2(purchaseDocTotal - box9Purchases),
        },
        saved,
      });
    } catch (e) {
      console.error("vat201:", e);
      res.status(500).json({ message: e.sqlMessage || e.message || "VAT 201 failed" });
    }
  });

  // POST /api/vat201/save
  //   { from, to, emirate, adj:{...}, status:'DRAFT'|'FILED', filedOn, filedRef, remarks, user }
  // The box figures are recomputed here (not taken from the screen) for the snapshot.
  router.post("/vat201/save", async (req, res) => {
    try {
      const { from, to, adj = {}, filedRef = null, remarks = null } = req.body || {};
      const status = String(req.body?.status || "DRAFT").toUpperCase() === "FILED" ? "FILED" : "DRAFT";
      const emirate = EMIRATE_BOXES.includes(String(req.body?.emirate)) ? String(req.body.emirate) : "1c";
      const filedOn = isIsoDate(req.body?.filedOn) ? req.body.filedOn : null;
      const user = String(req.user?.username || req.user?.USER_ID || req.body?.user || "").slice(0, 30) || null;
      if (!isIsoDate(from) || !isIsoDate(to)) {
        return res.status(400).json({ message: "from and to must be yyyy-MM-dd" });
      }
      if (status === "FILED" && (!filedOn || !String(filedRef || "").trim())) {
        return res.status(400).json({ message: "Filed date and EmaraTax reference are required to mark as Filed" });
      }

      const saved = await loadSaved(from, to);
      if (saved?.STATUS === "FILED" && status !== "FILED") {
        return res.status(409).json({ message: "This return is already Filed and cannot go back to Draft" });
      }

      const docs = classifyVouchers(await loadVouchers(from, to), emirate);
      const totals = buildBoxes(docs, adj, emirate);

      await q(
        `INSERT INTO vat201_hdr
            (PERIOD_FROM, PERIOD_TO, EMIRATE_BOX, STATUS, ADJ_JSON, BOX_JSON, FILED_ON, FILED_REF, REMARKS,
             CREATED_BY, CREATED_ON)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE
            EMIRATE_BOX = VALUES(EMIRATE_BOX), STATUS = VALUES(STATUS),
            ADJ_JSON = VALUES(ADJ_JSON), BOX_JSON = VALUES(BOX_JSON),
            FILED_ON = VALUES(FILED_ON), FILED_REF = VALUES(FILED_REF), REMARKS = VALUES(REMARKS),
            LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()`,
        [from, to, emirate, status, JSON.stringify(adj), JSON.stringify(totals), filedOn,
          filedRef ? String(filedRef).trim().slice(0, 40) : null,
          remarks ? String(remarks).slice(0, 200) : null, user, user]
      );
      res.json({ message: status === "FILED" ? "Return marked as Filed" : "Draft saved", status, totals });
    } catch (e) {
      console.error("vat201/save:", e);
      res.status(500).json({ message: e.sqlMessage || e.message || "Save failed" });
    }
  });

  return router;
};

// For tests
module.exports.classifyVouchers = classifyVouchers;
module.exports.buildBoxes = buildBoxes;
module.exports.VAT201_CFG = VAT201_CFG;
