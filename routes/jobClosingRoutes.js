// routes/jobClosingRoutes.js - Job Closing: one JV per job, tran type 49                              26-Dec-2026
//
// Register in HayatDb.js, below your other authMiddleware lines:
//   app.use("/api", authMiddleware, require("./routes/jobClosingRoutes")(connection));
// approvalRightsApi.js, in the MODULES list:  { code: "JOBCLOSE", name: "Job Closing" },
// Table and tran type: jobClosing.sql
//
//   GET  /api/job-closing?date=2026-12-31                 jobs with invoiced value and W.I.P. up to the date, and closings done
//   GET  /api/job-closing/job/3401                       is this job closed? (warning in the SIV screens)
//   POST /api/job-closing/post     { date, jobs: [{ job, wip }] }    all jobs or none
//   POST /api/job-closing/revoke   { id }
//
// JV of a job:  Dr 501-101 / 102 / 103-<job>  cost     Cr 126-001 / 002 / 003-<job>  W.I.P.     (material, labour, other)
// A job without W.I.P. is closed without a JV. Cost that reaches W.I.P. after closing (a late SIV) is moved by a further JV.
const express = require("express");
const { checkPeriodOpen } = require("./periodLockApi");
const { canApprove } = require("./approvalRightsApi");

const CFG = {
  TT: "49", MODULE: "JOBCLOSE", VCHR_LEN: 10, NARR_LEN: 80, HEAD_LEN: 48,
  SMALL: 1,                    // AED: difference allowed between contract value and invoices
  MAX: 200,                    // jobs in one posting
  WIP: /^126-00([123])-(.+)-\d+$/, WIP_LINE: "126",
  COST: (n, job) => `501-10${n}-${job}-${n}`, COST_LINE: "501",
  HEADS: { 1: "Material Cost", 2: "Labour Cost", 3: "Other Cost" },
};
// vouchers header: each value goes to the first of these columns that exists in the table
const VOUCHER_FIELDS = {
  TRAN_TYPE: ["TRAN_TYPE"], VCHR_NO: ["VCHR_NO"], DATE: ["DATTE", "VCHR_DATE", "VCHR_DT"], NARRATION: ["NARRATION1", "NARRATION"],
  AMOUNT: ["AMOUNT"], JOB_NO: ["JOB_NO"], MAIN_SR_NO: ["MAIN_SR_NO"], CREATED_BY: ["CREATED_BY"], CREATED_ON: ["CREATED_ON"],
};
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const s = (v) => String(v ?? "").trim();
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userOf = (req) => s(req.user && (req.user.username || req.user.USER_NAME || req.user.user_name)).slice(0, 30) || "ERP_USER";
const todayUae = () => new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10);
const dmy = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const SIGNED = "CASE WHEN t.DB_CR = 'D' THEN t.AMOUNT ELSE -t.AMOUNT END";

module.exports = function (connection) {
  const router = express.Router();
  const db = () => connection.promise();
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      if (!e.status) console.error("[jobClosing]", e);
      if (e.code === "ER_NO_SUCH_TABLE" && /job_close/.test(e.sqlMessage || "")) return res.status(500).send("Run jobClosing.sql first.");
      res.status(e.status || (e.code === "ER_DUP_ENTRY" ? 409 : 500)).send(e.sqlMessage || e.message);
    }
  };
  const right = (req) => canApprove(db(), req, CFG.MODULE);
  const mustRight = async (req) => { if (!(await right(req))) throw httpErr(403, "You don't have the right to close jobs. Ask admin to tick Job Closing in Access Rights, Approvals."); };
  const dateOf = (v) => {
    const d = s(v);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) throw httpErr(400, "Enter a valid JV date");
    return d;
  };
  const columns = async (conn, table) => {
    const [rows] = await conn.query(
      "SELECT COLUMN_NAME AS C, IS_NULLABLE AS N, LOWER(EXTRA) AS X, CHARACTER_MAXIMUM_LENGTH AS L FROM information_schema.columns WHERE table_schema = DATABASE() AND LOWER(table_name) = ?", [table]);
    return rows.map((r) => ({ name: r.C, up: r.C.toUpperCase(), nullable: r.N === "YES", extra: r.X || "", len: Number(r.L) || 0 }));
  };

  /** W.I.P. balance per job and head up to a date: Map job -> { 1, 2, 3, accs: [{ acc, n, bal }] } */
  const wipByJob = async (conn, date, job) => {
    const [rows] = await conn.query(
      `SELECT t.ACC_CODE AS a, ROUND(SUM(${SIGNED}), 2) AS b FROM tran_acc t WHERE t.ACC_CODE LIKE ? AND t.DATTE < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY t.ACC_CODE HAVING b <> 0`,
      [job ? `${CFG.WIP_LINE}-00_-${job}-%` : `${CFG.WIP_LINE}-%`, date]);
    const map = new Map(), other = [];
    for (const r of rows) {
      const m = CFG.WIP.exec(s(r.a)), bal = r2(r.b);
      if (!m) { other.push({ acc: s(r.a), bal }); continue; }
      const w = map.get(m[2]) || { 1: 0, 2: 0, 3: 0, accs: [] };
      w[m[1]] = r2(w[m[1]] + bal); w.accs.push({ acc: s(r.a), n: m[1], bal });
      map.set(m[2], w);
    }
    return { map, other };
  };
  const totalOf = (w) => (w ? r2(w[1] + w[2] + w[3]) : 0);
  const hasWip = (w) => !!w && w.accs.length > 0;

  /** year closed by the Year End JV, or period not open */
  const blocked = async (conn, date) => {
    const [yr] = await conn.query("SELECT VCHR_NO FROM year_end_close WHERE YEAR_NO = ? AND STATUS = 'P'", [Number(date.slice(0, 4))]).catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[]]; throw e; });
    if (yr.length) return `${date.slice(0, 4)} is closed by Year End JV ${yr[0].VCHR_NO}. Revoke it first, or use a later date.`;
    return checkPeriodOpen(connection, CFG.TT, date);
  };

  router.get("/job-closing", route(async (req) => {
    const date = dateOf(req.query.date), conn = db(), cols = await columns(conn, "job_card"), vat = cols.some((c) => c.up === "VAT_PERC");
    const [[jobs], wip, [done], stop] = await Promise.all([
      conn.query(
        `SELECT j.JOB_NO AS job, COALESCE(j.PROJ_NAME, '') AS proj, COALESCE(m.CUST_NAME, j.CUST_CODE, '') AS cust, IFNULL(j.CLOSED, 'N') AS closed, IFNULL(j.CANCEL_IND, 'N') AS cancelled,
                ROUND((IFNULL(j.CONTRACT_AMT, 0) + IFNULL(v.AMT, 0)) * (1 + ${vat ? "IFNULL(j.VAT_PERC, 5)" : "5"} / 100), 2) AS val, IFNULL(i.AMT, 0) AS inv, DATE_FORMAT(i.D, '%d/%m/%Y') AS last
           FROM job_card j
           LEFT JOIN (SELECT JOB_NO, SUM(IFNULL(NET_AMT, 0)) AS AMT, MAX(INV_DATE) AS D FROM fab_inv_hdr WHERE IFNULL(INV_CANCELLED, 'N') <> 'Y' AND INV_DATE < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY JOB_NO) i ON i.JOB_NO = j.JOB_NO
           LEFT JOIN (SELECT JOB_NO, SUM(IFNULL(AMOUNT, 0)) AS AMT FROM job_variations GROUP BY JOB_NO) v ON v.JOB_NO = j.JOB_NO
           LEFT JOIN cus_mst m ON m.CUST_CODE = j.CUST_CODE ORDER BY i.D DESC, j.JOB_NO DESC`, [date]),
      wipByJob(conn, date),
      conn.query(
        `SELECT c.srno_row_id AS id, c.JOB_NO AS job, c.KIND AS kind, DATE_FORMAT(c.CLOSE_DATE, '%d/%m/%Y') AS date, c.VCHR_NO AS vchrNo, c.AMOUNT AS amount, c.POSTED_BY AS postedBy,
                DATE_FORMAT(c.POSTED_ON, '%d/%m/%Y %H:%i') AS postedOn, COALESCE(j.PROJ_NAME, '') AS proj, COALESCE(m.CUST_NAME, '') AS cust
           FROM job_close c LEFT JOIN job_card j ON j.JOB_NO = c.JOB_NO LEFT JOIN cus_mst m ON m.CUST_CODE = j.CUST_CODE WHERE c.STATUS = 'P' ORDER BY c.srno_row_id DESC LIMIT 2000`),
      blocked(conn, date),
    ]);
    const known = new Set(), rows = [];
    for (const j of jobs) {
      const job = s(j.job), w = wip.map.get(job), val = r2(j.val), inv = r2(j.inv);
      known.add(job);
      const closed = j.closed === "Y", full = val > 0 && inv >= val - CFG.SMALL;
      if (closed ? !hasWip(w) : !hasWip(w) && (inv <= 0 || j.cancelled === "Y")) continue;
      rows.push({ job, proj: j.proj, cust: j.cust, last: j.last, val, inv, mat: w ? w[1] : 0, lab: w ? w[2] : 0, oth: w ? w[3] : 0, wip: totalOf(w), cancelled: j.cancelled === "Y", view: closed ? "late" : full && j.cancelled !== "Y" ? "full" : "other" });
    }
    const loose = [...wip.other, ...[...wip.map].filter(([k]) => !known.has(k)).flatMap(([, w]) => w.accs)].map((x) => ({ acc: x.acc, bal: x.bal }));
    return { date, rows, done: done.map((d) => ({ ...d, amount: r2(d.amount) })), loose, stop: stop || (date > todayUae() ? "The JV date is after today" : ""), canPost: !!(await right(req)) };
  }));

  router.get("/job-closing/job/:job", route(async (req) => {
    const job = s(req.params.job);
    const [[j]] = await db().query("SELECT IFNULL(CLOSED, 'N') AS c FROM job_card WHERE JOB_NO = ?", [job]);
    if (!j || j.c !== "Y") return { job, closed: false };
    const [[c]] = await db().query("SELECT DATE_FORMAT(CLOSE_DATE, '%d/%m/%Y') AS date, VCHR_NO AS vchrNo FROM job_close WHERE JOB_NO = ? AND KIND = 'C' AND STATUS = 'P' ORDER BY srno_row_id DESC LIMIT 1", [job])
      .catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[]]; throw e; });
    return { job, closed: true, date: c ? c.date : null, vchrNo: c ? c.vchrNo : null };
  }));

  const locked = async (fn) => {
    const conn = await db().getConnection();
    let got = false;
    try {
      const [[l]] = await conn.query("SELECT GET_LOCK('job_close', 15) AS OK");
      got = Number(l.OK) === 1;
      if (!got) throw httpErr(409, "Another user is closing jobs. Try again in a minute.");
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      return out;
    } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally {
      if (got) await conn.query("SELECT RELEASE_LOCK('job_close')").catch(() => {});
      conn.release();
    }
  };

  /** cost account of the job; created like the one of an earlier job when it is missing */
  async function costAccount(conn, n, job, proj, user) {
    const code = CFG.COST(n, job);
    const [have] = await conn.query("SELECT ACC_CODE FROM acc_mst WHERE ACC_CODE = ?", [code]);
    if (have.length) return code;
    const cols = await columns(conn, "acc_mst"), len = (cols.find((c) => c.up === "ACC_HEAD") || {}).len || CFG.HEAD_LEN;
    const [[like]] = await conn.query("SELECT * FROM acc_mst WHERE ACC_CODE LIKE ? ORDER BY ACC_CODE DESC LIMIT 1", [`${CFG.COST_LINE}-10${n}-%`]);
    if (!like) throw httpErr(400, `Cost account ${code} is not in Account Master. Add it and try again. Nothing was posted.`);
    const fixed = { ACC_CODE: code, ACC_HEAD: `${CFG.HEADS[n]} - Job : ${job} ${proj}`.replace(/\s+/g, " ").trim().slice(0, Math.min(len, CFG.HEAD_LEN)), REPORT_LN: CFG.COST_LINE, OP_BAL: 0, CL_BAL: 0, MN_OPBAL: 0, YR_BUDGET: 0, CREATED_BY: user, CREATED_ON: new Date() };
    const clear = ["OP_DBCR", "CL_DBCR", "START_DATE", "LAST_EDITED_BY", "LAST_EDITED_ON"], row = {};
    for (const c of cols) {
      if (/auto_increment/.test(c.extra) || (/generated/.test(c.extra) && !/default_generated/.test(c.extra))) continue;
      if (c.up in fixed) row[c.name] = fixed[c.up];
      else if (!(clear.includes(c.up) && c.nullable) && like[c.name] !== undefined) row[c.name] = like[c.name];
    }
    await conn.query("INSERT INTO acc_mst SET ?", [row]);
    return code;
  }

  router.post("/job-closing/post", route(async (req) => {
    await mustRight(req);
    const b = req.body || {}, date = dateOf(b.date), user = userOf(req), list = Array.isArray(b.jobs) ? b.jobs : [];
    const want = new Map(list.map((x) => [s(x && x.job), r2(x && x.wip)]).filter(([k]) => k));
    if (!want.size) throw httpErr(400, "Tick the jobs first");
    if (want.size > CFG.MAX) throw httpErr(400, `Close up to ${CFG.MAX} jobs at a time`);
    if (date > todayUae()) throw httpErr(400, "The JV date is after today");
    return locked(async (conn) => {
      const stop = await blocked(conn, date);
      if (stop) throw httpErr(400, stop);
      const vcols = new Map((await columns(conn, "vouchers")).map((c) => [c.up, c.len]));
      const [[per]] = await conn.query("SELECT Main_sr_no AS M FROM ac_period LIMIT 1"), msr = per ? per.M : null;
      const [[mx]] = await conn.query(
        `SELECT GREATEST(COALESCE((SELECT MAX(CAST(VCHR_NO AS UNSIGNED)) FROM vouchers WHERE TRAN_TYPE = ?), 0), COALESCE((SELECT MAX(CAST(VCHR_NO AS UNSIGNED)) FROM tran_acc WHERE TRAN_TYPE = ?), 0),
                COALESCE((SELECT MAX(CAST(VCHR_NO AS UNSIGNED)) FROM job_close WHERE TRAN_TYPE = ?), 0)) AS N`, [CFG.TT, CFG.TT, CFG.TT]);
      let last = Number(mx.N) || 0;
      const done = [];
      for (const [job, seen] of [...want].sort((x, y) => x[0].localeCompare(y[0], "en", { numeric: true }))) {
        const [[j]] = await conn.query("SELECT JOB_NO, COALESCE(PROJ_NAME, '') AS proj, IFNULL(CLOSED, 'N') AS closed FROM job_card WHERE JOB_NO = ? FOR UPDATE", [job]);
        if (!j) throw httpErr(404, `Job ${job} is not found. Nothing was posted.`);
        const w = (await wipByJob(conn, date, job)).map.get(job), total = totalOf(w), kind = j.closed === "Y" ? "L" : "C";
        if (kind === "L" && !hasWip(w)) throw httpErr(409, `Job ${job} is already closed. Refresh the list. Nothing was posted.`);
        if (Math.abs(total - seen) > 0.004) throw httpErr(409, `The W.I.P. of job ${job} has changed since you opened the list. Refresh and try again. Nothing was posted.`);
        let no = null, amount = 0;
        if (hasWip(w)) {
          no = String(++last).padStart(CFG.VCHR_LEN, "0");
          const n1 = (kind === "C" ? `Job ${job} closed, W.I.P. to cost` : `Job ${job}, cost after closing`).slice(0, CFG.NARR_LEN), n2 = j.proj.slice(0, CFG.NARR_LEN) || null, jv = [];
          for (const n of ["1", "2", "3"]) if (w[n]) jv.push([await costAccount(conn, n, job, j.proj, user), w[n] > 0 ? "D" : "C", Math.abs(w[n])]);
          for (const a of w.accs) jv.push([a.acc, a.bal > 0 ? "C" : "D", Math.abs(a.bal)]);
          jv.sort((x, y) => (x[1] === y[1] ? 0 : x[1] === "D" ? -1 : 1));
          const side = (k) => r2(jv.filter((l) => l[1] === k).reduce((t, l) => t + l[2], 0));
          if (side("D") !== side("C")) throw httpErr(500, `The JV of job ${job} does not tally. Nothing was posted.`);
          const v = { TRAN_TYPE: CFG.TT, VCHR_NO: no, DATE: date, NARRATION: n2 ? `${n1}. ${n2}` : n1, AMOUNT: side("D"), JOB_NO: job, MAIN_SR_NO: msr, CREATED_BY: user, CREATED_ON: new Date() }, names = [], vals = [];
          for (const [k, opts] of Object.entries(VOUCHER_FIELDS)) {
            const col = opts.find((c) => vcols.has(c));
            if (!col) { if (["TRAN_TYPE", "VCHR_NO", "DATE"].includes(k)) throw httpErr(500, `The vouchers table has no ${opts.join(" / ")} column`); continue; }
            names.push(col); vals.push(typeof v[k] === "string" && vcols.get(col) ? v[k].slice(0, vcols.get(col)) : v[k]);
          }
          await conn.query(`INSERT INTO vouchers (${names.join(", ")}) VALUES (?)`, [vals]);
          await conn.query("INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, DATTE, SR_NO, ACC_CODE, DB_CR, AMOUNT, NARRATION1, NARRATION2, JOB_NO, MAIN_SR_NO) VALUES ?",
            [jv.map((l, i) => [CFG.TT, no, date, String(i + 1).padStart(3, "0"), l[0], l[1], l[2], n1, n2, job, msr])]);
          amount = total;
        }
        if (kind === "C") await conn.query("UPDATE job_card SET CLOSED = 'Y' WHERE JOB_NO = ?", [job]);
        await conn.query("INSERT INTO job_close (JOB_NO, KIND, CLOSE_DATE, TRAN_TYPE, VCHR_NO, AMOUNT, STATUS, POSTED_BY, POSTED_ON) VALUES (?,?,?,?,?,?,'P',?,NOW())", [job, kind, date, no ? CFG.TT : null, no, amount, user]);
        done.push({ job, vchrNo: no, amount });
      }
      return { done, jvs: done.filter((d) => d.vchrNo).length };
    });
  }));

  router.post("/job-closing/revoke", route(async (req) => {
    await mustRight(req);
    const id = Number(req.body && req.body.id);
    return locked(async (conn) => {
      const [[c]] = await conn.query("SELECT JOB_NO AS job, KIND AS kind, DATE_FORMAT(CLOSE_DATE, '%Y-%m-%d') AS date, VCHR_NO AS no FROM job_close WHERE srno_row_id = ? AND STATUS = 'P' FOR UPDATE", [id]);
      if (!c) throw httpErr(409, "This closing is already revoked. Refresh the list.");
      const [later] = await conn.query("SELECT VCHR_NO AS no FROM job_close WHERE JOB_NO = ? AND STATUS = 'P' AND srno_row_id > ? ORDER BY srno_row_id DESC LIMIT 1", [c.job, id]);
      if (later.length) throw httpErr(400, `Revoke the later JV ${later[0].no} of job ${c.job} first`);
      if (c.no) {
        const stop = await blocked(conn, c.date);
        if (stop) throw httpErr(400, stop);
        const [au] = await conn.query("SELECT AUDITED_BY FROM vchr_audit WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, c.no]).catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[]]; throw e; });
        if (au.length) throw httpErr(400, `JV ${c.no} is audited by ${au[0].AUDITED_BY}. Revoke the audit first.`);
        await conn.query("DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, c.no]);
        await conn.query("DELETE FROM vouchers WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, c.no]);
      }
      if (c.kind === "C") await conn.query("UPDATE job_card SET CLOSED = 'N' WHERE JOB_NO = ?", [c.job]);
      await conn.query("UPDATE job_close SET STATUS = 'R', REVOKED_BY = ?, REVOKED_ON = NOW() WHERE srno_row_id = ?", [userOf(req), id]);
      return { job: c.job, vchrNo: c.no, date: dmy(c.date), reopened: c.kind === "C" };
    });
  }));

  return router;
};
