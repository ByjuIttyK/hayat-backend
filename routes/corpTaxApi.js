// routes/corpTaxApi.js
// Corporate Tax Schedule (UAE) — 14-Dec-2026
// Register in HayatDb.js:
//   const corpTaxApi = require("./routes/corpTaxApi");
//   app.use("/api", corpTaxApi(connection));
//
// Tax year = calendar year (Jan–Dec).
//
// Accounting profit = the P&L for the year, worked out the same way as the
// Profit & Loss screen: G/L accounts (acc_mst) whose report line is in primary
// group '03' or above (rpln_mst.PRIMARY_GROUP >= '03'), credits − debits for
// the period (no opening balance). The Year End JV (tran type 47) is left out: it
// brings these accounts to nil.
//
// Add-backs and deductions come from acc_mst.CT_TREATMENT, set per account on
// the screen's "Tag accounts" list:
//   ENT50    entertainment of customers / suppliers — 50% added back
//   DISALLOW not deductible (fines, penalties, non-qualifying donations…) — 100% added back
//   CTEXP    corporate tax booked in the P&L — 100% added back
//   EXEMPT   exempt income (e.g. qualifying dividends) — deducted
//   (blank)  normal: deductible expense / taxable income
//
// Typed on the screen and saved in ct_sched_hdr: other adjustments (with a
// note), tax losses brought forward, and — for the audited figure — the
// accounting profit itself.
//
// The schedule is computed and printed only. The provision JV is posted by
// the accountant through the normal JV screen; its number is recorded here.

const express = require("express");

const CT_CFG = {
  PL_PRIMARY_GROUP_FROM: "03",     // P&L report lines
  ZERO_BAND: 375000,               // taxable income taxed at 0%
  RATE: 0.09,                      // above the band
  LOSS_RELIEF_CAP: 0.75,           // losses b/f may offset up to 75% of taxable income
  SBR_REVENUE_LIMIT: 3000000,      // Small Business Relief revenue limit
  AUDIT_REVENUE_LIMIT: 50000000,   // audited financial statements required above this
};

const TREATMENTS = {
  ENT50: { label: "Entertainment — 50% disallowed", pct: 0.5, kind: "ADD" },
  DISALLOW: { label: "Not deductible (fines, penalties, donations…)", pct: 1, kind: "ADD" },
  CTEXP: { label: "Corporate tax booked in P&L", pct: 1, kind: "ADD" },
  EXEMPT: { label: "Exempt income", pct: 1, kind: "LESS" },
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => r2(String(v ?? "").replace(/,/g, ""));

/**
 * The schedule from the P&L account balances. Pure function (no DB).
 * @param {Array} accounts rows {ACC_CODE, ACC_HEAD, CT_TREATMENT, NET_CR}
 *   NET_CR = credits − debits in the year (income +, expense −)
 * @param {object} inp {basis:'PL'|'MANUAL', manualProfit, otherAdj, lossBf}
 */
function computeCt(accounts, inp = {}, cfg = CT_CFG) {
  const plProfit = r2(accounts.reduce((s, a) => s + Number(a.NET_CR || 0), 0));
  // Revenue for the threshold checks: income accounts (credit balances)
  const revenue = r2(accounts.reduce((s, a) => s + Math.max(0, Number(a.NET_CR || 0)), 0));
  const basis = inp.basis === "MANUAL" ? "MANUAL" : "PL";
  const profit = basis === "MANUAL" ? num(inp.manualProfit) : plProfit;

  // One line per treatment, with the accounts behind it
  const lines = Object.entries(TREATMENTS).map(([code, t]) => {
    const accs = accounts
      .filter((a) => String(a.CT_TREATMENT || "").trim().toUpperCase() === code)
      .map((a) => {
        // expense: booked = net debit; income: booked = net credit
        const booked = t.kind === "ADD" ? r2(-Number(a.NET_CR || 0)) : r2(Number(a.NET_CR || 0));
        return { ACC_CODE: a.ACC_CODE, ACC_HEAD: a.ACC_HEAD, BOOKED: booked, ADJ: r2(booked * t.pct) };
      });
    const booked = r2(accs.reduce((s, a) => s + a.BOOKED, 0));
    const adj = r2(accs.reduce((s, a) => s + a.ADJ, 0));
    return { code, label: t.label, kind: t.kind, pct: t.pct, booked, adj, accounts: accs };
  });

  const addBacks = r2(lines.filter((l) => l.kind === "ADD").reduce((s, l) => s + l.adj, 0));
  const exempt = r2(lines.filter((l) => l.kind === "LESS").reduce((s, l) => s + l.adj, 0));
  const otherAdj = num(inp.otherAdj);
  const beforeLoss = r2(profit + addBacks - exempt + otherAdj);

  // Losses brought forward: only against a positive income, capped at 75% of it
  const lossBf = Math.max(0, num(inp.lossBf));
  const lossCap = beforeLoss > 0 ? r2(beforeLoss * cfg.LOSS_RELIEF_CAP) : 0;
  const lossUsed = r2(Math.min(lossBf, lossCap));
  const taxable = r2(beforeLoss - lossUsed);
  const lossCf = r2(lossBf - lossUsed + (taxable < 0 ? -taxable : 0));

  const zeroBand = taxable > 0 ? Math.min(taxable, cfg.ZERO_BAND) : 0;
  const above = taxable > cfg.ZERO_BAND ? r2(taxable - cfg.ZERO_BAND) : 0;
  const tax = r2(above * cfg.RATE);

  return {
    basis, plProfit, profit, revenue,
    lines, addBacks, exempt, otherAdj,
    beforeLoss, lossBf, lossCap, lossUsed, taxable, lossCf,
    bands: [
      { label: `First AED ${cfg.ZERO_BAND.toLocaleString("en-US")}`, income: r2(zeroBand), rate: 0, tax: 0 },
      { label: `Above AED ${cfg.ZERO_BAND.toLocaleString("en-US")}`, income: above, rate: cfg.RATE, tax },
    ],
    tax,
    effRate: profit > 0 ? r2((tax / profit) * 100) : 0,
    checks: {
      sbrEligibleByRevenue: revenue <= cfg.SBR_REVENUE_LIMIT,
      auditRequired: revenue > cfg.AUDIT_REVENUE_LIMIT,
      sbrLimit: cfg.SBR_REVENUE_LIMIT,
      auditLimit: cfg.AUDIT_REVENUE_LIMIT,
    },
  };
}

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

  const yearRange = (y) => {
    const year = Number(y);
    if (!Number.isInteger(year) || year < 2023 || year > 2100) return null;
    return { year, from: `${year}-01-01`, to: `${year}-12-31` };
  };

  // P&L accounts with movement in the year
  const loadPlAccounts = (from, to) =>
    q(
      `SELECT a.ACC_CODE, a.ACC_HEAD, a.CT_TREATMENT, r.PRIMARY_GROUP,
              SUM(CASE WHEN t.DB_CR = 'C' THEN t.AMOUNT ELSE -t.AMOUNT END) AS NET_CR
         FROM acc_mst a
         JOIN rpln_mst r ON r.REPORT_LN = a.REPORT_LN
         JOIN tran_acc t ON t.ACC_CODE = a.ACC_CODE AND t.DATTE BETWEEN ? AND ? AND t.TRAN_TYPE <> '47'
        WHERE r.PRIMARY_GROUP >= ?
        GROUP BY a.ACC_CODE, a.ACC_HEAD, a.CT_TREATMENT, r.PRIMARY_GROUP
        ORDER BY a.ACC_CODE`,
      [from, to, CT_CFG.PL_PRIMARY_GROUP_FROM]
    );

  const loadSaved = async (year) => {
    const rows = await q(
      `SELECT TAX_YEAR, PROFIT_BASIS, MANUAL_PROFIT, LOSS_BF, OTHER_ADJ, OTHER_ADJ_NOTE, STATUS,
              SNAPSHOT_JSON, JV_NO, REMARKS, CREATED_BY, LAST_EDITED_BY,
              DATE_FORMAT(COALESCE(LAST_EDITED_ON, CREATED_ON), '%d/%m/%Y %H:%i') SAVED_AT
         FROM ct_sched_hdr WHERE TAX_YEAR = ?`,
      [year]
    );
    if (!rows.length) return null;
    const r = rows[0];
    const snap = r.SNAPSHOT_JSON == null ? null
      : typeof r.SNAPSHOT_JSON === "string" ? JSON.parse(r.SNAPSHOT_JSON) : r.SNAPSHOT_JSON;
    return { ...r, SNAPSHOT_JSON: snap };
  };

  const inputsFrom = (src = {}) => ({
    basis: String(src.PROFIT_BASIS ?? src.basis ?? "PL").toUpperCase() === "MANUAL" ? "MANUAL" : "PL",
    manualProfit: src.MANUAL_PROFIT ?? src.manualProfit ?? null,
    otherAdj: src.OTHER_ADJ ?? src.otherAdj ?? 0,
    lossBf: src.LOSS_BF ?? src.lossBf ?? 0,
  });

  // GET /api/ct-sched?year=2026
  router.get("/ct-sched", async (req, res) => {
    try {
      const yr = yearRange(req.query.year);
      if (!yr) return res.status(400).json({ message: "year must be 2023 or later" });
      const saved = await loadSaved(yr.year).catch((e) => {
        console.warn("ct_sched_hdr:", e.sqlMessage || e.message);
        return null;
      });
      const accounts = await loadPlAccounts(yr.from, yr.to);
      const result = computeCt(accounts, inputsFrom(saved || {}));
      res.json({
        year: yr.year, from: yr.from, to: yr.to,
        result,
        plAccountCount: accounts.length,
        saved,
        treatments: Object.entries(TREATMENTS).map(([code, t]) => ({ code, label: t.label })),
      });
    } catch (e) {
      console.error("ct-sched:", e);
      res.status(500).json({ message: e.sqlMessage || e.message || "Corporate tax schedule failed" });
    }
  });

  // GET /api/ct-sched/accounts?year=2026 — P&L accounts for the "Tag accounts" list
  router.get("/ct-sched/accounts", async (req, res) => {
    try {
      const yr = yearRange(req.query.year);
      if (!yr) return res.status(400).json({ message: "year must be 2023 or later" });
      const rows = await loadPlAccounts(yr.from, yr.to);
      res.json(rows.map((a) => ({
        ACC_CODE: a.ACC_CODE, ACC_HEAD: a.ACC_HEAD, PRIMARY_GROUP: a.PRIMARY_GROUP,
        CT_TREATMENT: a.CT_TREATMENT || "", NET_CR: r2(a.NET_CR),
      })));
    } catch (e) {
      console.error("ct-sched/accounts:", e);
      res.status(500).json({ message: e.sqlMessage || e.message || "Could not list accounts" });
    }
  });

  // POST /api/ct-sched/tag  { accCode, treatment }   treatment '' clears the tag
  router.post("/ct-sched/tag", async (req, res) => {
    try {
      const accCode = String(req.body?.accCode || "").trim();
      const t = String(req.body?.treatment || "").trim().toUpperCase();
      if (!accCode) return res.status(400).json({ message: "accCode is required" });
      if (t && !TREATMENTS[t]) return res.status(400).json({ message: `Unknown treatment ${t}` });
      const r = await q(`UPDATE acc_mst SET CT_TREATMENT = ? WHERE ACC_CODE = ?`, [t || null, accCode]);
      if (!r.affectedRows) return res.status(404).json({ message: `Account ${accCode} not found` });
      res.json({ message: "Saved", accCode, treatment: t });
    } catch (e) {
      console.error("ct-sched/tag:", e);
      res.status(500).json({ message: e.sqlMessage || e.message || "Tag failed" });
    }
  });

  // POST /api/ct-sched/save
  //   { year, basis, manualProfit, lossBf, otherAdj, otherAdjNote, status:'DRAFT'|'APPROVED', jvNo, remarks, user }
  router.post("/ct-sched/save", async (req, res) => {
    try {
      const b = req.body || {};
      const yr = yearRange(b.year);
      if (!yr) return res.status(400).json({ message: "year must be 2023 or later" });
      const status = String(b.status || "DRAFT").toUpperCase() === "APPROVED" ? "APPROVED" : "DRAFT";
      const user = String(req.user?.username || req.user?.USER_ID || b.user || "").slice(0, 30) || null;
      const inp = inputsFrom(b);
      if (inp.basis === "MANUAL" && String(b.manualProfit ?? "").trim() === "") {
        return res.status(400).json({ message: "Enter the audited profit, or switch the basis back to P&L" });
      }

      const saved = await loadSaved(yr.year);
      // An approved schedule can still take its JV No / remarks, but its figures are frozen
      if (saved?.STATUS === "APPROVED") {
        if (status !== "APPROVED") {
          return res.status(409).json({ message: "This schedule is Approved and cannot go back to Draft" });
        }
        await q(
          `UPDATE ct_sched_hdr SET JV_NO = ?, REMARKS = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()
            WHERE TAX_YEAR = ?`,
          [b.jvNo ? String(b.jvNo).trim().slice(0, 10) : null, b.remarks ? String(b.remarks).slice(0, 200) : null,
            user, yr.year]
        );
        return res.json({ message: "JV No / remarks updated", status });
      }

      const result = computeCt(await loadPlAccounts(yr.from, yr.to), inp);
      await q(
        `INSERT INTO ct_sched_hdr
            (TAX_YEAR, PERIOD_FROM, PERIOD_TO, PROFIT_BASIS, MANUAL_PROFIT, LOSS_BF, OTHER_ADJ, OTHER_ADJ_NOTE,
             STATUS, SNAPSHOT_JSON, JV_NO, REMARKS, CREATED_BY, CREATED_ON)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE
            PROFIT_BASIS = VALUES(PROFIT_BASIS), MANUAL_PROFIT = VALUES(MANUAL_PROFIT),
            LOSS_BF = VALUES(LOSS_BF), OTHER_ADJ = VALUES(OTHER_ADJ), OTHER_ADJ_NOTE = VALUES(OTHER_ADJ_NOTE),
            STATUS = VALUES(STATUS), SNAPSHOT_JSON = VALUES(SNAPSHOT_JSON),
            JV_NO = VALUES(JV_NO), REMARKS = VALUES(REMARKS),
            LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()`,
        [yr.year, yr.from, yr.to, inp.basis, inp.basis === "MANUAL" ? num(inp.manualProfit) : null,
          num(inp.lossBf), num(inp.otherAdj), b.otherAdjNote ? String(b.otherAdjNote).slice(0, 200) : null,
          status, JSON.stringify(result), b.jvNo ? String(b.jvNo).trim().slice(0, 10) : null,
          b.remarks ? String(b.remarks).slice(0, 200) : null, user, user]
      );
      res.json({ message: status === "APPROVED" ? "Schedule approved" : "Draft saved", status, result });
    } catch (e) {
      console.error("ct-sched/save:", e);
      res.status(500).json({ message: e.sqlMessage || e.message || "Save failed" });
    }
  });

  return router;
};

module.exports.computeCt = computeCt;
module.exports.CT_CFG = CT_CFG;
module.exports.TREATMENTS = TREATMENTS;
