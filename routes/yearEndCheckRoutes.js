// routes/yearEndCheckRoutes.js - Year-End Checklist                                        25-Dec-2026
//
// Register in HayatDb.js, below your other authMiddleware lines (the admin override needs the login):
//   app.use("/api", authMiddleware, require("./routes/yearEndCheckRoutes")(connection));
// Tables: yearEndCheck.sql.  Right to confirm, accept and close jobs: YEAREND in the Approvals tab (same as Year End JV).
//
//   GET  /api/year-end-check?year=2026       all items with their result
//   POST /api/year-end-check/mark            { year, item, remarks }   user confirmation, or acceptance with a reason
//   POST /api/year-end-check/unmark          { year, item }
//   POST /api/year-end-check/override        { year, remarks }         admin only: post the Year End JV with items open
//   POST /api/year-end-check/jobs            { year, jobs[], close }   close / reopen jobs (job_card.CLOSED)
//
// yearEndRoutes.js calls gate() before posting, so the block can't be passed from the screen.
//
// MUST items are needed before the Year End JV. HAND items can't be checked by the ERP; a user confirms them.
// Other items can be accepted as they are, with a reason. If more becomes pending later, the item opens again.
// Ageing, VAT and Exception Centre figures are read from those screens' own routes, so they always agree with them.
const express = require("express");
const http = require("http");
const https = require("https");
const { canApprove } = require("./approvalRightsApi");

const CFG = {
  MODULE: "YEAREND",
  BANKS: ["111-011-0-001"],              // bank accounts that must be reconciled: RAK BANK (AED)
  PDC_ISSUED: "201-002-0-001",
  WIP_LINE: "126", WIP_JOB: /^126-001-(.+)-\d+$/,      // W.I.P. account of a job: 126-001-<job>-1
  VAT_TOL: 0.05,                          // VAT difference per document that is only rounding
  SMALL: 1,                               // AED
  ROWS: 300,                              // detail lines sent to the screen; the count is always the full count
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n) => r2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const s = (v) => String(v ?? "").trim();
const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString("en-US")} ${Number(n) === 1 ? one : many}`;
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userOf = (req) => s(req.user && (req.user.username || req.user.USER_NAME || req.user.user_name)).slice(0, 30) || "ERP_USER";
const todayUae = () => new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10);
const SIGNED = "CASE WHEN t.DB_CR = 'D' THEN t.AMOUNT ELSE -t.AMOUNT END";
const D = (c) => `DATE_FORMAT(${c}, '%d/%m/%Y')`;

/** GET one of this server's own routes with the user's login */
const own = (req, path) => new Promise((resolve, reject) => {
  const headers = {};
  for (const h of ["authorization", "cookie"]) if (req.headers[h]) headers[h] = req.headers[h];
  const tls = !!req.socket.encrypted;                 // same address and port that this request came in on
  const q = (tls ? https : http).get({ host: req.socket.localAddress, port: req.socket.localPort, path, headers, timeout: 90000, ...(tls ? { rejectUnauthorized: false } : {}) }, (r) => {
    let b = "";
    r.setEncoding("utf8"); r.on("data", (x) => { b += x; });
    r.on("end", () => {
      if (r.statusCode !== 200) return reject(new Error(`${path.split("?")[0]} answered ${r.statusCode}`));
      try { resolve(JSON.parse(b)); } catch { reject(new Error(`${path.split("?")[0]} did not return data`)); }
    });
  });
  q.on("timeout", () => q.destroy(new Error(`${path.split("?")[0]} took too long`)));
  q.on("error", reject);
});

const colCache = new Map();
/** first of these columns that the table has */
async function pick(q, table, names) {
  if (!colCache.has(table)) {
    const rows = await q("SELECT UPPER(COLUMN_NAME) AS C FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?", [table]);
    if (!rows.length) return null;
    colCache.set(table, new Set(rows.map((r) => r.C)));
  }
  return names.find((n) => colCache.get(table).has(n)) || null;
}

// ── result helpers ────────────────────────────────────────────────────────
// p = number pending (0 = done), r = text on the list, cols/rows = detail. num = columns shown as amounts
const res = (p, r, cols, rows, num = []) => ({ p, r, ...(cols && rows.length ? { cols, num, rows: rows.slice(0, CFG.ROWS), total: rows.length } : {}) });

/** employee categories that have employees now */
const categories = (c, acCol) => c.q(
  `SELECT g.catg_code AS code, g.catg_name AS name ${acCol ? `, g.${acCol} AS ac` : ""} FROM emp_catg_mst g
    WHERE EXISTS (SELECT 1 FROM emp_mst e WHERE e.EMP_CATG = g.catg_code AND e.EMP_STATUS IN ('A','L')) ORDER BY g.catg_code`);

async function provision(c, type, name) {
  const acCol = await pick(c.q, "emp_catg_mst", [name]);
  let cats = await categories(c, acCol);
  if (cats.some((x) => s(x.ac))) cats = cats.filter((x) => s(x.ac));       // only categories that carry this provision
  const runs = await c.q("SELECT EMP_CATG AS catg, PROV_NO AS no, STATUS AS st, VCHR_NO AS v, TOTAL_PROV AS amt FROM eosb_prov_hdr WHERE PROV_TYPE = ? AND AS_ON_DT = ?", [type, c.to]);
  const rows = cats.map((x) => { const r = runs.find((y) => s(y.catg) === s(x.code)); return [`${x.code} ${x.name || ""}`, !r ? "Not started" : r.st === "P" ? `Posted, JV ${r.v || ""}` : `Draft run ${r.no}`, r ? r2(r.amt) : ""]; });
  const done = rows.filter((r) => r[1].startsWith("Posted")).length;
  return res(rows.length ? rows.length - done : 1, rows.length ? `${done} of ${plural(rows.length, "category", "categories")}` : "No employee category found", ["Category", "Run", "Provision"], rows, [2]);
}

/** open jobs invoiced in full: contract + variations + VAT, as in Balance To Invoice of the Job List */
async function jobsToClose(c) {
  const vat = await pick(c.q, "job_card", ["VAT_PERC"]);
  const jobs = await c.q(
    `SELECT j.JOB_NO AS job, COALESCE(j.PROJ_NAME, '') AS proj, COALESCE(m.CUST_NAME, j.CUST_CODE, '') AS cust, i.AMT AS inv, DATE_FORMAT(i.D, '%d/%m/%Y') AS last,
            ROUND((IFNULL(j.CONTRACT_AMT, 0) + IFNULL(v.AMT, 0)) * (1 + ${vat ? "IFNULL(j.VAT_PERC, 5)" : "5"} / 100), 2) AS val
       FROM job_card j
       JOIN (SELECT JOB_NO, SUM(IFNULL(NET_AMT, 0)) AS AMT, MAX(INV_DATE) AS D FROM fab_inv_hdr WHERE IFNULL(INV_CANCELLED, 'N') <> 'Y' AND INV_DATE < ? GROUP BY JOB_NO) i ON i.JOB_NO = j.JOB_NO
       LEFT JOIN (SELECT JOB_NO, SUM(IFNULL(AMOUNT, 0)) AS AMT FROM job_variations GROUP BY JOB_NO) v ON v.JOB_NO = j.JOB_NO
       LEFT JOIN cus_mst m ON m.CUST_CODE = j.CUST_CODE
      WHERE IFNULL(j.CLOSED, 'N') <> 'Y' AND IFNULL(j.CANCEL_IND, 'N') <> 'Y' HAVING val > 0 AND inv >= val - ? ORDER BY i.D DESC, j.JOB_NO DESC`, [c.next, CFG.SMALL]);
  const wip = await wipByJob(c);
  return jobs.map((j) => ({ ...j, job: s(j.job), inv: r2(j.inv), wip: wip.get(s(j.job)) || 0 }));
}
async function wipByJob(c) {
  const map = new Map();
  for (const r of await c.q(`SELECT t.ACC_CODE AS a, SUM(${SIGNED}) AS b FROM tran_acc t JOIN acc_mst m ON m.ACC_CODE = t.ACC_CODE WHERE m.REPORT_LN = ? AND t.DATTE < ? GROUP BY t.ACC_CODE`, [CFG.WIP_LINE, c.next])) {
    const m = CFG.WIP_JOB.exec(s(r.a)), k = m ? m[1] : `A/c ${s(r.a)}`;
    map.set(k, r2((map.get(k) || 0) + Number(r.b)));
  }
  return map;
}
const ledgerOf = (c, line, gl) => c.q(
  `SELECT m.ACC_CODE AS a, m.ACC_HEAD AS h, ROUND(SUM(${SIGNED}), 2) AS b FROM acc_mst m JOIN tran_acc t ON t.ACC_CODE = m.ACC_CODE
    WHERE m.REPORT_LN = ? AND m.GL_CODE = ? AND t.DATTE < ? GROUP BY m.ACC_CODE, m.ACC_HEAD ORDER BY m.ACC_CODE`, [line, gl, c.next]);

// ── the items ─────────────────────────────────────────────────────────────
// c = { q(sql, params), own(path), from, to, next, year }   all dates yyyy-mm-dd; next = the day after the year end
const ITEMS = [
  { id: "tb", must: true, async run(c) {
    const [t] = await c.q(`SELECT ROUND(COALESCE(SUM(${SIGNED}), 0), 2) AS d FROM tran_acc t WHERE t.DATTE < ?`, [c.next]);
    const bad = await c.q(
      `SELECT z.tt, z.v, ${D("z.o")} AS d, z.x FROM (SELECT t.TRAN_TYPE AS tt, t.VCHR_NO AS v, MIN(t.DATTE) AS o, ROUND(SUM(${SIGNED}), 2) AS x FROM tran_acc t WHERE t.DATTE >= ? AND t.DATTE < ?
          GROUP BY t.TRAN_TYPE, t.VCHR_NO) z WHERE ABS(z.x) > 0.01 ORDER BY ABS(z.x) DESC`, [c.from, c.next]);
    const lost = await c.q(
      `SELECT x.a, x.n FROM (SELECT t.ACC_CODE AS a, COUNT(*) AS n FROM tran_acc t WHERE t.DATTE >= ? AND t.DATTE < ? GROUP BY t.ACC_CODE) x
         LEFT JOIN ac_list l ON l.AC_CODE = x.a WHERE l.AC_CODE IS NULL`, [c.from, c.next]);
    const [nd] = await c.q("SELECT COUNT(*) AS n FROM tran_acc WHERE DATTE IS NULL");
    const rows = [...bad.map((b) => ["Debit and credit differ", `${b.tt} / ${b.v}, ${b.d}`, r2(b.x)]), ...lost.map((l) => ["Account not in the master", s(l.a) || "(blank)", ""]),
      ...(Number(nd.n) ? [["Voucher lines without a date", `${nd.n}`, ""]] : [])];
    const diff = Math.abs(r2(t.d));
    return res(rows.length + (diff > CFG.SMALL && !rows.length ? 1 : 0), rows.length ? `${plural(rows.length, "error")}, difference ${money(diff)}` : `Difference ${money(diff)}`, ["Error", "Voucher / account", "Difference"], rows, [2]);
  } },
  { id: "apr", must: true, async run(c) {
    const rows = [];
    // Bank PVs count from the day the first approval was given (bulk approvals by SYSTEM don't count)
    const [st] = await c.q("SELECT DATE_FORMAT(MIN(APPROVED_ON), '%Y-%m-%d') AS d FROM vouchers WHERE TRAN_TYPE = '04' AND APPROVED = 'Y' AND IFNULL(APPROVED_BY, '') <> 'SYSTEM'");
    const from = st.d && st.d > c.from ? st.d : c.from;
    if (st.d) (await c.q(
      `SELECT v.VCHR_NO AS no, ${D("v.DATTE")} AS d, SUM(t.AMOUNT) AS a FROM vouchers v
         JOIN tran_acc t ON t.TRAN_TYPE = v.TRAN_TYPE AND t.VCHR_NO = v.VCHR_NO AND t.DB_CR = 'C'
         JOIN acc_mst m ON m.ACC_CODE = t.ACC_CODE AND ((m.REPORT_LN = '111' AND m.GL_CODE = '011') OR m.ACC_CODE = ?)
        WHERE v.TRAN_TYPE = '04' AND IFNULL(v.APPROVED, 'N') <> 'Y' AND v.DATTE >= ? AND v.DATTE < ?
        GROUP BY v.VCHR_NO, v.DATTE HAVING a <> 0 ORDER BY v.DATTE, v.VCHR_NO`, [CFG.PDC_ISSUED, from, c.next])).forEach((r) => rows.push([`Bank PV ${r.no}`, r.d, r2(r.a)]));
    for (const [table, label, no, date, amt] of [
      ["pret_ns_hdr", "Purchase return", ["PRET_NO"], ["PRET_DATE"], ["NET_AMOUNT"]],
      ["ngp_ret_hdr", "Purchase return", ["RET_NO"], ["RET_DATE"], ["NET_AMOUNT"]]]) {
      const n = await pick(c.q, table, no), d = await pick(c.q, table, date), a = await pick(c.q, table, amt);
      if (n && d && await pick(c.q, table, ["APPR_STATUS"])) (await c.q(`SELECT ${n} AS no, ${D(d)} AS d, ${a || 0} AS a FROM ${table} WHERE APPR_STATUS <> 'A' ${await pick(c.q, table, ["CAN_CEL"]) ? "AND IFNULL(CAN_CEL, 'N') <> 'Y'" : ""} AND ${d} >= ? AND ${d} < ? ORDER BY ${d}, ${n}`, [c.from, c.next]))
        .forEach((r) => rows.push([`${label} ${r.no}`, r.d, r2(r.a)]));
    }
    return res(rows.length, rows.length ? `${rows.length} waiting, ${money(rows.reduce((t, r) => t + r[2], 0))}` : "None waiting", ["Voucher", "Date", "Amount"], rows, [2]);
  } },
  { id: "aud", async run(c) {
    const l = await c.q(
      `SELECT v.TRAN_TYPE AS tt, COALESCE(MAX(y.TYPE_DES), '') AS des, COUNT(*) AS n, SUM(a.VCHR_NO IS NULL) AS o
         FROM (SELECT DISTINCT TRAN_TYPE, VCHR_NO FROM tran_acc WHERE DATTE >= ? AND DATTE < ? AND TRAN_TYPE <> '47') v
         LEFT JOIN vchr_audit a ON a.TRAN_TYPE = v.TRAN_TYPE AND a.VCHR_NO = v.VCHR_NO LEFT JOIN tran_type y ON y.TRAN_TYPE = v.TRAN_TYPE
        GROUP BY v.TRAN_TYPE ORDER BY o DESC`, [c.from, c.next]);
    const all = l.reduce((t, r) => t + Number(r.n), 0), open = l.reduce((t, r) => t + Number(r.o), 0);
    return res(open, open ? `${open.toLocaleString("en-US")} of ${all.toLocaleString("en-US")}` : `All ${all.toLocaleString("en-US")} audited`, ["Voucher type", "Vouchers", "Not audited"], l.filter((r) => Number(r.o)).map((r) => [`${r.tt} ${r.des}`.trim(), Number(r.n).toLocaleString("en-US"), Number(r.o).toLocaleString("en-US")]));
  } },
  { id: "rec", must: true, async run(c) {
    const rows = [];
    for (const b of CFG.BANKS) {
      const [a] = await c.q("SELECT ACC_HEAD AS h FROM acc_mst WHERE ACC_CODE = ?", [b]);
      const l = await c.q("SELECT ST_NO AS no, DATE_FORMAT(TO_DATE, '%Y-%m-%d') AS d, IFNULL(VARIANCE, 0) AS v FROM bank_st_hdr WHERE BANK_CODE = ? ORDER BY TO_DATE DESC, ST_NO DESC", [b]);
      const ok = l.find((x) => x.d >= c.to && Math.abs(Number(x.v)) < 0.01), last = ok || l[0];
      rows.push([a ? a.h : b, last ? dmy(last.d) : "Never", last ? r2(last.v) : "", !!ok]);
    }
    const open = rows.filter((r) => !r[3]).length, one = rows[0];
    return res(open, !open ? `Reconciled up to ${one[1]}` : rows.length > 1 ? `${rows.length - open} of ${rows.length} banks done` : `Last one up to ${one[1]}${Number(one[2]) ? `, difference ${money(one[2])}` : ""}`,
      ["Bank account", "Reconciled up to", "Difference"], rows.map((r) => r.slice(0, 3)), [2]);
  } },
  { id: "pdc", async run(c) {
    const upto = todayUae() < c.to ? todayUae() : c.to;
    const l = await c.q(
      `SELECT 'Received' AS k, CHQ_NO AS no, CHQ_DATE AS dt, ${D("CHQ_DATE")} AS d, VCHR_NO AS v, AMOUNT AS a FROM pdc_rcd WHERE IFNULL(REALISED, 'N') <> 'Y' AND CHQ_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND IFNULL(AMOUNT, 0) <> 0
       UNION ALL SELECT 'Issued', CHQ_NO, CHQ_DATE, ${D("CHQ_DATE")}, VCHR_NO, AMOUNT FROM pdc_isu WHERE IFNULL(REALISED, 'N') <> 'Y' AND CHQ_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND IFNULL(AMOUNT, 0) <> 0 ORDER BY dt DESC`, [upto, upto]);
    return res(l.length, l.length ? `${plural(l.length, "cheque")}, ${money(l.reduce((t, r) => t + Number(r.a), 0))}` : "None", ["Cheque", "Date", "Voucher", "Amount"], l.map((r) => [`${r.k} ${s(r.no)}`, r.d, r.v, r2(r.a)]), [3]);
  } },
  { id: "csh", hand: true, async run(c) {
    const l = await ledgerOf(c, "111", "001");
    return res(1, `Ledger balance ${money(l.reduce((t, r) => t + Number(r.b), 0))}`, ["Cash account", "Balance"], l.map((r) => [r.h, r2(r.b)]), [1]);
  } },
  { id: "age", async run(c) {
    const [age, led] = await Promise.all([c.own(`/api/CusAgeingInv?as_at_date=${c.to}`),
      c.q(`SELECT m.CUST_CODE AS a, m.CUST_NAME AS h, ROUND(SUM(${SIGNED}), 2) AS b FROM cus_mst m JOIN tran_acc t ON t.ACC_CODE = m.CUST_CODE WHERE t.DATTE < ? GROUP BY m.CUST_CODE, m.CUST_NAME`, [c.next])]);
    const map = new Map();
    for (const r of Array.isArray(age) ? age : []) if (r.Row_Type === "SUBTOTAL") map.set(s(r.Acc_code), r2((map.get(s(r.Acc_code)) || 0) + Number(r.Total_Balance)));
    const rows = led.map((r) => [`${s(r.a)} ${r.h || ""}`, r2(r.b), map.get(s(r.a)) || 0]).filter((r) => Math.abs(r[1] - r[2]) >= 0.01).sort((x, y) => Math.abs(y[1] - y[2]) - Math.abs(x[1] - x[2]));
    return res(rows.length, rows.length ? `${plural(rows.length, "customer")} ${rows.length === 1 ? "differs" : "differ"}` : "Agrees", ["Customer", "Ledger", "Ageing"], rows, [1, 2]);
  } },
  { id: "srv", async run(c) {
    const l = await exception(c, "srv_no_pjv");
    return res(l.length, l.length ? `${plural(l.length, "SRV")}, ${money(l.reduce((t, r) => t + Number(r.amount || 0), 0))}` : "None", ["SRV", "Date", "Supplier", "Value"], l.map((r) => [r.srvNo, r.date, r.party, r2(r.amount)]), [3]);
  } },
  { id: "dob", async run(c) {
    const l = await c.q(
      `SELECT h.INV_NO AS no, ${D("h.INV_DATE")} AS d, COALESCE(h.JOB_NO, '') AS j, COALESCE(m.CUST_NAME, h.CUST_CODE, '') AS cust FROM fab_do_hdr h
         LEFT JOIN (SELECT DISTINCT JOB_NO FROM fab_inv_hdr WHERE IFNULL(INV_CANCELLED, 'N') <> 'Y') i ON i.JOB_NO = h.JOB_NO LEFT JOIN cus_mst m ON m.CUST_CODE = h.CUST_CODE
        WHERE IFNULL(h.INV_CANCELLED, 'N') <> 'Y' AND h.INV_DATE >= ? AND h.INV_DATE < ? AND i.JOB_NO IS NULL ORDER BY h.INV_DATE DESC, h.INV_NO DESC`, [c.from, c.next]);
    return res(l.length, l.length ? plural(l.length, "D/O") : "None", ["D/O", "Date", "Job", "Customer"], l.map((r) => [r.no, r.d, r.j, r.cust]));
  } },
  { id: "neg", async run(c) {
    const l = await exception(c, "negative_stock");
    return res(l.length, l.length ? plural(l.length, "item") : "None", ["Item", "Description", "Stock"], l.map((r) => [r.itemCode, r.itemName, String(r.qty)]));
  } },
  { id: "phy", must: true, async run(c) {
    const l = await c.q(`SELECT vchr_no AS no, IFNULL(posted, 'N') AS p, COALESCE(narration, '') AS n FROM phy_stk_hdr WHERE stock_date >= ? AND stock_date < ? ORDER BY vchr_no`, [c.to, c.next]);
    const open = l.filter((r) => r.p !== "Y").length;
    return res(l.length ? open : 1, !l.length ? `No count dated ${dmy(c.to)}` : open ? `${plural(open, "count")} not approved` : `${plural(l.length, "count")} approved`, ["Voucher", "Narration", "Status"], l.map((r) => [r.no, r.n, r.p === "Y" ? "Approved" : "Not approved"]));
  } },
  { id: "job", async run(c) {
    const l = await jobsToClose(c);
    const closed = await c.q(
      `SELECT l.REF_NO AS job, MAX(l.DONE_ON) AS o, ${D("MAX(l.DONE_ON)")} AS d, COALESCE(MAX(j.PROJ_NAME), '') AS proj FROM year_end_check_log l JOIN job_card j ON j.JOB_NO = l.REF_NO AND j.CLOSED = 'Y'
        WHERE l.YEAR_NO = ? AND l.ITEM = 'job' AND l.ACTION = 'CLOSE' GROUP BY l.REF_NO ORDER BY o DESC`, [c.year]);
    return { ...res(l.length, l.length ? `${plural(l.length, "job")} invoiced in full, still open` : "None open", ["Job", "Project", "Customer", "Last invoice", "Invoiced", "W.I.P."], l.map((j) => [j.job, j.proj, j.cust, j.last, j.inv, j.wip]), [4, 5]),
      closed: closed.map((x) => [x.job, x.proj, x.d]) };
  } },
  { id: "wip", hand: true, async run(c) {
    const l = [...await wipByJob(c)].filter(([, b]) => Math.abs(b) >= 0.01).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
    return res(1, `W.I.P. balance ${money(l.reduce((t, r) => t + r[1], 0))}`, ["Job", "Balance"], l, [1]);
  } },
  { id: "sal", must: true, async run(c) {
    const m = `${c.year}-12-01`, jv = await c.q("SELECT CATG_CODE AS g, VCHR_NO AS v, TOTAL_AMT AS a FROM salary_jv_hdr WHERE SAL_MONTH = ?", [m]);
    const rows = (await categories(c)).map((x) => { const l = jv.filter((r) => s(r.g) === s(x.code)); return [`${x.code} ${x.name || ""}`, l.length ? `JV ${l.map((r) => r.v).join(", ")}` : "Not posted", l.length ? r2(l.reduce((t, r) => t + Number(r.a), 0)) : ""]; });
    const open = rows.filter((r) => r[1] === "Not posted").length;
    return res(rows.length ? open : 1, rows.length ? `${rows.length - open} of ${plural(rows.length, "category", "categories")}` : "No employee category found", ["Category", "December salary", "Amount"], rows, [2]);
  } },
  { id: "grt", must: true, run: (c) => provision(c, "G", "GRAT_EXP_AC") },
  { id: "lsp", must: true, run: (c) => provision(c, "L", "LS_EXP_AC") },
  { id: "dep", must: true, hand: true, async run(c) {
    const l = await c.q(
      `SELECT m.ACC_CODE AS a, m.ACC_HEAD AS h, ${D("MAX(t.DATTE)")} AS d, MAX(t.DATTE) AS o, ROUND(SUM(${SIGNED}), 2) AS b FROM acc_mst m JOIN tran_acc t ON t.ACC_CODE = m.ACC_CODE
        WHERE m.ACC_HEAD LIKE '%DEPREC%' AND m.REPORT_LN IN (SELECT REPORT_LN FROM rpln_mst WHERE PRIMARY_GROUP >= '03') AND t.TRAN_TYPE <> '47' AND t.DATTE >= ? AND t.DATTE < ?
        GROUP BY m.ACC_CODE, m.ACC_HEAD ORDER BY o DESC`, [c.from, c.next]);
    return res(1, l.length ? `${money(l.reduce((t, r) => t + Number(r.b), 0))} posted, last on ${l[0].d}` : "No depreciation posted this year", ["Depreciation account", "Last entry", "This year"], l.map((r) => [r.h, r.d, r2(r.b)]), [2]);
  } },
  { id: "rjv", async run(c) {
    const l = await c.q("SELECT SCH_NO AS no, DESCRIPTION AS d, DATE_FORMAT(START_DATE, '%Y-%m') AS st, IFNULL(MONTHS, 0) AS m, DATE_FORMAT(OPEN_UPTO, '%Y-%m') AS o FROM recur_jv_hdr WHERE STOPPED <> 'Y'");
    const done = new Set((await c.q("SELECT SCH_NO AS no, DATE_FORMAT(POST_MONTH, '%Y-%m') AS ym FROM recur_jv_post WHERE STATUS = 'P'")).map((r) => `${r.no}|${r.ym}`)), rows = [];
    for (const r of l) {
      let [y, m] = r.st.split("-").map(Number);
      for (let i = 0; !Number(r.m) || i < Number(r.m); i++) {
        const ym = `${y}-${String(m).padStart(2, "0")}`;
        if (ym > `${c.year}-12`) break;
        if ((!r.o || ym > r.o) && !done.has(`${r.no}|${ym}`)) rows.push([r.no, r.d, `${ym.slice(5)}/${ym.slice(0, 4)}`]);
        if (++m > 12) { m = 1; y += 1; }
      }
    }
    return res(rows.length, rows.length ? plural(rows.length, "month not posted", "months not posted") : "All posted", ["Schedule", "Description", "Month"], rows);
  } },
  { id: "acr", hand: true, run: async () => res(1, "To be confirmed") },
  { id: "vat", must: true, async run(c) {
    const [sa, pu] = await Promise.all([c.own(`/api/sales-vat-recon?dt1=${c.from}&dt2=${c.to}`), c.own(`/api/pur-vat-recon?from=${c.from}&to=${c.to}`)]);
    const off = (r) => Math.abs(Number(r.variance) || 0) > CFG.VAT_TOL, rows = [];
    sa.rows.filter(off).forEach((r) => rows.push([`Sales ${r.inv_no}`, r.cust_name || r.note || "", r2(r.vat), r2(r.gl_vat), r2(r.variance)]));
    // vouchers only in the G/L (non-goods purchases, bank charges, VAT payment) are not register differences
    pu.rows.filter((r) => off(r) && (Number(r.vat) || Number(r.taxable))).forEach((r) => rows.push([`Purchase ${r.pjv_no || r.vchr_no || r.inv_no || ""}`, r.sup_name || "", r2(r.vat), r2(r.gl_vat), r2(r.variance)]));
    return res(rows.length, rows.length ? `${plural(rows.length, "document")} ${rows.length === 1 ? "differs" : "differ"}, net ${money(rows.reduce((t, r) => t + r[4], 0))}` : "Registers agree", ["Document", "Party", "Register", "Ledger", "Difference"], rows, [2, 3, 4]);
  } },
  { id: "cts", hand: true, last: true, run: async () => res(1, "After all other entries") },
  { id: "yej", close: true, async run(c) {
    const [r] = await c.q("SELECT VCHR_NO AS v, POSTED_BY AS u, " + D("POSTED_ON") + " AS d FROM year_end_close WHERE YEAR_NO = ? AND STATUS = 'P'", [c.year]);
    return res(r ? 0 : 1, r ? `JV ${r.v}, ${r.u || ""} ${r.d || ""}` : "Not posted");
  } },
  { id: "per", close: true, async run(c) {
    const [r] = await c.q("SELECT DATE_FORMAT(START_DATE, '%Y-%m-%d') AS f, DATE_FORMAT(END_DATE, '%Y-%m-%d') AS t FROM ac_period LIMIT 1");
    return res(r && r.f > c.to ? 0 : 1, r ? `Now ${dmy(r.f)} to ${dmy(r.t)}` : "No financial period");
  } },
];
const NAMES = { tb: "Trial Balance", apr: "vouchers waiting for approval", rec: "bank reconciliation", phy: "physical stock", sal: "December salaries", grt: "gratuity provision", lsp: "leave salary provision", dep: "depreciation", vat: "VAT registers" };

async function exception(c, key) {
  const d = await c.own(`/api/exception-centre?from=${c.from}&to=${c.to}&only=${key}`), x = (d.checks || []).find((k) => k.key === key);
  if (!x) throw new Error("Exception Centre has no such check");
  if (x.error) throw new Error(x.error);
  const rows = x.rows || [];
  while (rows.length < Number(x.count)) rows.push({});       // it sends 1,000 rows at most; keep the full count
  return rows;
}

const context = (db, req, year) => ({
  year, from: `${year}-01-01`, to: `${year}-12-31`, next: `${year + 1}-01-01`,
  q: async (sql, p) => (await db.query(sql, p))[0], own: (path) => own(req, path),
});

async function runItem(c, it) {
  try { return { id: it.id, ...await it.run(c) }; } catch (e) {
    console.error(`[yearEndCheck] ${it.id}:`, e.sqlMessage || e.message);
    return { id: it.id, p: 1, r: "Could not be checked", err: e.sqlMessage || e.message };
  }
}
/** four at a time, so the other users keep their connections */
async function runAll(c, items) {
  const out = new Array(items.length); let i = 0;
  await Promise.all([1, 2, 3, 4].map(async () => { while (i < items.length) { const k = i++; out[k] = await runItem(c, items[k]); } }));
  return out;
}
const marksOf = async (c) => new Map((await c.q(
  `SELECT ITEM AS item, KIND AS kind, PENDING AS pending, RESULT AS result, REMARKS AS remarks, DONE_BY AS doneBy, DATE_FORMAT(DONE_ON, '%d/%m/%Y %H:%i') AS doneOn FROM year_end_check WHERE YEAR_NO = ?`, [c.year])).map((m) => [m.item, m]));

/** D done, S needed before closing, W to do, L later, E could not be checked */
function stateOf(it, x, mark, mustOpen) {
  if (it.hand) return mark ? "D" : it.last && mustOpen ? "L" : it.must ? "S" : "W";
  if (!x.p) return "D";
  if (it.close) return "L";
  if (it.must) return x.err ? "E" : "S";
  if (mark && !x.err && x.p <= mark.pending) return "D";
  return x.err ? "E" : "W";
}

/**
 * For yearEndRoutes.js. Returns { open: [names], override }:
 * open = needed items not done and not covered by an admin override.
 */
async function gate(db, req, year) {
  const c = context(db, req, year), must = ITEMS.filter((i) => i.must), marks = await marksOf(c), found = await runAll(c, must);
  const open = must.filter((it, k) => stateOf(it, found[k], marks.get(it.id), true) !== "D"), ov = marks.get("OVERRIDE");
  const covered = new Set(ov ? s(ov.result).split(",") : []);
  return { open: open.filter((i) => !covered.has(i.id)).map((i) => NAMES[i.id]), override: ov && open.length ? { by: ov.doneBy, on: ov.doneOn, reason: ov.remarks } : null };
}

module.exports = function (connection) {
  const router = express.Router();
  const db = () => connection.promise();
  const route = (fn) => async (req, rs) => {
    try { rs.json(await fn(req)); } catch (e) {
      if (!e.status) console.error("[yearEndCheck]", e);
      if (e.code === "ER_NO_SUCH_TABLE" && /year_end_check/.test(e.sqlMessage || "")) return rs.status(500).send("Run yearEndCheck.sql first.");
      rs.status(e.status || 500).send(e.sqlMessage || e.message);
    }
  };
  const yearOf = (v) => { const y = Number(v); if (!Number.isInteger(y) || y < 2000 || y > 2099) throw httpErr(400, "Choose the year"); return y; };
  const right = (req) => canApprove(db(), req, CFG.MODULE);
  const mustRight = async (req) => { if (!(await right(req))) throw httpErr(403, "You don't have the right to do this. Ask admin to tick Year End JV in Access Rights, Approvals."); };
  const isAdmin = async (req) => {
    if (s(req.user && req.user.role).toLowerCase() === "admin") return true;
    const u = userOf(req);
    if (u === "ERP_USER") return false;
    const [r] = await db().query("SELECT role FROM users WHERE username = ?", [u]);
    return s(r[0] && r[0].role).toLowerCase() === "admin";
  };
  const mustBeOpen = async (y) => {
    const [r] = await db().query("SELECT VCHR_NO FROM year_end_close WHERE YEAR_NO = ? AND STATUS = 'P'", [y]);
    if (r.length) throw httpErr(400, `${y} is closed by JV ${r[0].VCHR_NO}. Revoke it first.`);
  };
  const log = (conn, y, item, action, remarks, req, ref = null) => conn.query("INSERT INTO year_end_check_log (YEAR_NO, ITEM, ACTION, REF_NO, REMARKS, DONE_BY, DONE_ON) VALUES (?,?,?,?,?,?,NOW())", [y, item, action, ref, remarks || null, userOf(req)]);
  const tx = async (fn) => {
    const conn = await db().getConnection();
    try { await conn.beginTransaction(); const out = await fn(conn); await conn.commit(); return out; } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  };
  const put = (y, item, kind, pending, result, remarks, req, action) => tx(async (conn) => {
    await conn.query(
      `INSERT INTO year_end_check (YEAR_NO, ITEM, KIND, PENDING, RESULT, REMARKS, DONE_BY, DONE_ON) VALUES (?,?,?,?,?,?,?,NOW())
       ON DUPLICATE KEY UPDATE KIND = VALUES(KIND), PENDING = VALUES(PENDING), RESULT = VALUES(RESULT), REMARKS = VALUES(REMARKS), DONE_BY = VALUES(DONE_BY), DONE_ON = NOW()`,
      [y, item, kind, pending, s(result).slice(0, 200), remarks || null, userOf(req)]);
    await log(conn, y, item, action, remarks, req);
    return { ok: true };
  });

  router.get("/year-end-check", route(async (req) => {
    const y = yearOf(req.query.year), c = context(db(), req, y), marks = await marksOf(c), found = await runAll(c, ITEMS);
    const mustOpen = ITEMS.some((it, k) => it.must && stateOf(it, found[k], marks.get(it.id), true) !== "D");
    const ov = marks.get("OVERRIDE"), covered = new Set(ov ? s(ov.result).split(",") : []);
    const items = ITEMS.map((it, k) => ({ ...found[k], must: !!it.must, hand: !!it.hand, close: !!it.close, s: stateOf(it, found[k], marks.get(it.id), mustOpen), mark: marks.get(it.id) || null }));
    const open = items.filter((i) => i.must && i.s !== "D");
    const now = Number(todayUae().slice(0, 4));
    return { year: y, years: [now, now - 1], today: dmy(todayUae()), items, canMark: !!(await right(req)), admin: await isAdmin(req), closed: items.find((i) => i.id === "yej").p === 0,
      open: open.length, override: ov && open.length ? { by: ov.doneBy, on: ov.doneOn, reason: ov.remarks, all: open.every((i) => covered.has(i.id)) } : null };
  }));

  router.post("/year-end-check/mark", route(async (req) => {
    await mustRight(req);
    const y = yearOf(req.body && req.body.year), it = ITEMS.find((i) => i.id === req.body.item), remarks = s(req.body.remarks).slice(0, 300);
    if (!it || it.close || (it.must && !it.hand)) throw httpErr(400, "This item can't be marked by hand");
    await mustBeOpen(y);
    if (!it.hand && !remarks) throw httpErr(400, "Type the reason");
    const x = await runItem(context(db(), req, y), it);
    if (!it.hand && x.err) throw httpErr(400, `The item could not be checked: ${x.err}`);
    return put(y, it.id, it.hand ? "C" : "A", x.p, x.r, remarks, req, it.hand ? "CONFIRM" : "ACCEPT");
  }));

  router.post("/year-end-check/unmark", route(async (req) => {
    const y = yearOf(req.body && req.body.year), item = s(req.body.item);
    if (item === "OVERRIDE") { if (!(await isAdmin(req))) throw httpErr(403, "Only admin can remove the override"); } else await mustRight(req);
    await mustBeOpen(y);
    return tx(async (conn) => {
      const [r] = await conn.query("DELETE FROM year_end_check WHERE YEAR_NO = ? AND ITEM = ?", [y, item]);
      if (r.affectedRows) await log(conn, y, item, "UNDO", null, req);
      return { ok: true };
    });
  }));

  router.post("/year-end-check/override", route(async (req) => {
    if (!(await isAdmin(req))) throw httpErr(403, "Only admin can allow the Year End JV with items open");
    const y = yearOf(req.body && req.body.year), remarks = s(req.body.remarks).slice(0, 300);
    if (!remarks) throw httpErr(400, "Type the reason");
    await mustBeOpen(y);
    const c = context(db(), req, y), must = ITEMS.filter((i) => i.must), marks = await marksOf(c), found = await runAll(c, must);
    const open = must.filter((it, k) => stateOf(it, found[k], marks.get(it.id), true) !== "D");
    if (!open.length) throw httpErr(400, "Nothing is pending, so no override is needed");
    return put(y, "OVERRIDE", "O", open.length, open.map((i) => i.id).join(","), remarks, req, "OVERRIDE");
  }));

  router.post("/year-end-check/jobs", route(async (req) => {
    await mustRight(req);
    const y = yearOf(req.body && req.body.year), close = req.body.close !== false, want = [...new Set((Array.isArray(req.body.jobs) ? req.body.jobs : []).map(s).filter(Boolean))];
    if (!want.length) throw httpErr(400, "Tick the jobs first");
    const c = context(db(), req, y);
    const allowed = new Set(close ? (await jobsToClose(c)).map((j) => j.job)
      : (await c.q("SELECT DISTINCT REF_NO AS j FROM year_end_check_log WHERE YEAR_NO = ? AND ITEM = 'job' AND ACTION = 'CLOSE'", [y])).map((r) => s(r.j)));
    const bad = want.filter((j) => !allowed.has(j));
    if (bad.length) throw httpErr(409, `Job ${bad.slice(0, 5).join(", ")} has changed. Check again.`);
    return tx(async (conn) => {
      await conn.query("UPDATE job_card SET CLOSED = ? WHERE JOB_NO IN (?)", [close ? "Y" : "N", want]);
      const u = userOf(req), now = new Date();
      await conn.query("INSERT INTO year_end_check_log (YEAR_NO, ITEM, ACTION, REF_NO, DONE_BY, DONE_ON) VALUES ?", [want.map((j) => [y, "job", close ? "CLOSE" : "REOPEN", j, u, now])]);
      return { count: want.length };
    });
  }));

  return router;
};
module.exports.gate = gate;
