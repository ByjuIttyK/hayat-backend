// routes/expForecastRoutes.js
// Expense Forecast (preview only) — returns monthly expense actuals per G/L account
// for the base period and for the same months last year. All forecasting is done
// on the client so that changing the method does not need another round trip.
//
// Register in HayatDb.js:
//   const expForecastRoutes = require('./routes/expForecastRoutes');
//   app.use('/api', expForecastRoutes(connection));
//
// GET /api/exp-forecast?baseFrom=2026-06-01&baseTo=2026-11-30&fcFrom=2027-01&months=3&scope=04

const express = require('express');

// ---- adjust these to your schema -------------------------------------------
const AMT_COL = 'AMOUNT';           // tran_acc amount column (single amount + DB_CR flag)
const RL_DESC_COL = 'RP_HEAD';    // rpln_mst report-line description column
const EXCLUDE_TRAN_TYPES = ['47'];  // 47 = Year End JV, closes the income and expense accounts
// -----------------------------------------------------------------------------

const pad2 = (n) => String(n).padStart(2, '0');

function parseYm(ym) {
  const [y, m] = ym.split('-').map(Number);
  return { y, m };
}
function shiftYm(ym, delta) {
  const { y, m } = parseYm(ym);
  const t = y * 12 + (m - 1) + delta;
  return `${Math.floor(t / 12)}-${pad2((t % 12) + 1)}`;
}
function monthList(fromYm, count) {
  return Array.from({ length: count }, (_, i) => shiftYm(fromYm, i));
}
function monthsBetween(fromIso, toIso) {
  const a = fromIso.slice(0, 7);
  const b = toIso.slice(0, 7);
  const { y: y1, m: m1 } = parseYm(a);
  const { y: y2, m: m2 } = parseYm(b);
  const n = (y2 * 12 + m2) - (y1 * 12 + m1) + 1;
  return n > 0 ? monthList(a, Math.min(n, 36)) : [];
}
function lastDayIso(ym) {
  const { y, m } = parseYm(ym);
  const d = new Date(y, m, 0).getDate();
  return `${ym}-${pad2(d)}`;
}

module.exports = function (connection) {
  const router = express.Router();

  router.get('/exp-forecast', (req, res) => {
    const { baseFrom, baseTo, fcFrom } = req.query;
    const months = Math.min(Math.max(parseInt(req.query.months, 10) || 3, 1), 12);
    const scope = String(req.query.scope || '04');

    const isoRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!isoRe.test(baseFrom || '') || !isoRe.test(baseTo || '') || !/^\d{4}-\d{2}$/.test(fcFrom || '')) {
      return res.status(400).json({ error: 'baseFrom, baseTo (yyyy-mm-dd) and fcFrom (yyyy-mm) are required' });
    }

    const baseMonths = monthsBetween(baseFrom, baseTo);
    if (!baseMonths.length) return res.status(400).json({ error: 'Base period is empty' });

    const fcMonths = monthList(fcFrom, months);
    const lyMonths = fcMonths.map((m) => shiftYm(m, -12));
    const lyFrom = `${lyMonths[0]}-01`;
    const lyTo = lastDayIso(lyMonths[lyMonths.length - 1]);

    const groups = scope === 'ALL' ? ['03', '04'] : [scope];

    let sql = `
      SELECT t.ACC_CODE                         AS acc_code,
             a.ACC_HEAD                         AS acc_head,
             a.REPORT_LN                        AS report_ln,
             r.${RL_DESC_COL}                   AS rl_desc,
             r.PRIMARY_GROUP                    AS primary_group,
             DATE_FORMAT(t.DATTE, '%Y-%m')      AS ym,
             SUM(CASE WHEN t.DB_CR = 'D' THEN t.${AMT_COL} ELSE -t.${AMT_COL} END) AS net
        FROM tran_acc t
        JOIN acc_mst  a ON a.ACC_CODE  = t.ACC_CODE
        JOIN rpln_mst r ON r.REPORT_LN = a.REPORT_LN
       WHERE r.PRIMARY_GROUP IN (?)
         AND (   (t.DATTE >= ? AND t.DATTE < DATE_ADD(?, INTERVAL 1 DAY))
              OR (t.DATTE >= ? AND t.DATTE < DATE_ADD(?, INTERVAL 1 DAY)) )`;
    const params = [groups, baseFrom, baseTo, lyFrom, lyTo];

    if (EXCLUDE_TRAN_TYPES.length) {
      sql += ' AND t.TRAN_TYPE NOT IN (?)';
      params.push(EXCLUDE_TRAN_TYPES);
    }
    sql += `
       GROUP BY t.ACC_CODE, a.ACC_HEAD, a.REPORT_LN, r.${RL_DESC_COL}, r.PRIMARY_GROUP, ym`;

    connection.query(sql, params, (err, rows) => {
      if (err) {
        console.error('exp-forecast error:', err);
        return res.status(500).json({ error: err.message });
      }

      const map = new Map();
      for (const r of rows) {
        let acc = map.get(r.acc_code);
        if (!acc) {
          acc = {
            acc_code: r.acc_code,
            acc_head: r.acc_head,
            report_ln: r.report_ln,
            rl_desc: r.rl_desc || r.report_ln,
            primary_group: r.primary_group,
            base: Array(baseMonths.length).fill(0),
            ly: Array(months).fill(0),
          };
          map.set(r.acc_code, acc);
        }
        const net = Number(r.net) || 0;
        const bi = baseMonths.indexOf(r.ym);
        if (bi >= 0) acc.base[bi] += net;
        const li = lyMonths.indexOf(r.ym);
        if (li >= 0) acc.ly[li] += net;
      }

      // Keep expense-natured accounts only (net debit). Income accounts in
      // groups 03/04 come out credit (negative) and are dropped here.
      const sum = (a) => a.reduce((s, v) => s + v, 0);
      const accounts = [...map.values()]
        .filter((a) => sum(a.base) + sum(a.ly) > 0)
        .map((a) => ({
          ...a,
          base: a.base.map((v) => Math.round(v * 100) / 100),
          ly: a.ly.map((v) => Math.round(v * 100) / 100),
        }))
        .sort((x, y) =>
          String(x.report_ln).localeCompare(String(y.report_ln)) ||
          String(x.acc_code).localeCompare(String(y.acc_code)));

      res.json({ baseMonths, fcMonths, lyMonths, accounts });
    });
  });

  return router;
};
