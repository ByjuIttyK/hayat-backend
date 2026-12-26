// routes/qualityRoutes.js
// ─────────────────────────────────────────────────────────────────────────────
// Quality Check and Defects.                                        26-Dec-2026
// Needs sql/quality.sql. Works with Panel Production (panel_stage), but a check can
// also be started by hand, so it does not depend on the stages being entered.
//
//   GET  /api/quality/setup                       checks, items, defect types, departments, rate
//   POST /api/quality/setup                       admin only
//   GET  /api/quality/list?from=YYYY-MM-DD        waiting, not finished, rework; passed since from
//   GET  /api/quality/jobs                        open jobs with panels, for the Job No list
//   GET  /api/quality/panels?job=                 panels of a job, for a new check
//   GET  /api/quality/sheet?job&panel&check       one check with its items and defects
//   POST /api/quality/save                        save, or finish (Passed / Rework)
//   POST /api/quality/reopen                      admin: correct a finished check
//   GET  /api/quality/panel?job&panel             phone: checks and open defects of one panel
//   GET  /api/quality/notice?job=                 open defects of a job, for other screens
//   GET  /api/quality/defects?from                all open; closed since from
//   POST /api/quality/defect/rework | recheck | cost
//   GET  /api/quality/report?from&to
//
// A failed check only warns. It never stops a stage or a D/O.
// One check per panel and check type. When its last defect is closed, it becomes Passed.
//
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/qualityRoutes")(connection));
// ─────────────────────────────────────────────────────────────────────────────
const express = require("express");

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const s = (v) => String(v ?? "").trim();
const pad = (v) => s(v).padStart(4, "0");
const key = (job, panel) => `${s(job)}|${pad(panel)}`;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const validDate = (d) => ISO.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
const plain = (v) => s(v).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const who = (req) => s(req.user?.username || req.user?.userName || req.user?.id || "unknown").slice(0, 30);
const isAdmin = (req) => s(req.user?.role || req.user?.ROLE || req.user?.role_name).toLowerCase() === "admin";
const D = (col) => `DATE_FORMAT(${col}, '%Y-%m-%d')`;

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const q = async (c, sql, par) => (await c.query(sql, par))[0];

  const run = (where, fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ message: e.message });
      console.error(`[quality] ${where}`, e.code || "", e.sqlMessage || e.message);
      res.status(500).json({
        message: e.code === "ER_NO_SUCH_TABLE" && /qc_/.test(e.sqlMessage || "")
          ? "The quality check tables are missing. Run quality.sql" : "Server error. Please try again",
      });
    }
  };
  // Numbers are MAX + 1 inside the save; a clash with another user is tried again.
  async function inTx(fn) {
    for (let i = 0; ; i++) {
      const c = await db.getConnection();
      try {
        await c.beginTransaction();
        const out = await fn(c);
        await c.commit();
        return out;
      } catch (e) {
        await c.rollback().catch(() => {});
        if (i < 4 && ["ER_DUP_ENTRY", "ER_LOCK_DEADLOCK"].includes(e.code)) continue;
        throw e;
      } finally { c.release(); }
    }
  }
  const nextNo = async (c, table, col, prefix) => {
    const [r] = await q(c, `SELECT MAX(CAST(SUBSTRING(${col}, ?) AS UNSIGNED)) AS N FROM ${table}`, [prefix.length + 1]);
    return Number(r.N || 0) + 1;
  };
  const numbered = (prefix, n) => prefix + String(n).padStart(4, "0");
  const log = (c, no, user, text) => c.query(
    "INSERT INTO qc_defect_log (DEFECT_NO, LOG_DATE, USER_NAME, ACTION_TEXT) VALUES (?, ?, ?, ?)", [no, todayIso(), user, text.slice(0, 250)]);

  const getChecks = (c, all) => q(c, `SELECT CHECK_CODE AS code, CHECK_NAME AS name, STAGE_CODE AS stage, ACTIVE AS active
      FROM qc_check_mst ${all ? "" : "WHERE ACTIVE = 'Y'"} ORDER BY SORT_ORD, CHECK_CODE`);

  // job_card / job_panels / cus_mst facts for these jobs (read apart: collations may differ)
  async function panelFacts(c, jobs) {
    const nos = [...new Set(jobs.map(s).filter(Boolean))], out = new Map();
    if (!nos.length) return out;
    const jc = await q(c, "SELECT JOB_NO, CUST_CODE, PROJ_NAME, IFNULL(CANCEL_IND, 'N') AS X, IFNULL(CLOSED, 'N') AS Z FROM job_card WHERE JOB_NO IN (?)", [nos]);
    const cu = [...new Set(jc.map((r) => r.CUST_CODE).filter(Boolean))];
    const cus = new Map((cu.length ? await q(c, "SELECT CUST_CODE, CUST_NAME FROM cus_mst WHERE CUST_CODE IN (?)", [cu]) : []).map((r) => [s(r.CUST_CODE), s(r.CUST_NAME)]));
    const jm = new Map(jc.map((r) => [s(r.JOB_NO), r]));
    (await q(c, "SELECT JOB_NO, SR_NO, PANEL_REF, QTY, DRAW_NO FROM job_panels WHERE JOB_NO IN (?)", [nos])).forEach((r) => {
      const j = jm.get(s(r.JOB_NO)); if (!j || !s(r.SR_NO)) return;
      out.set(key(r.JOB_NO, r.SR_NO), {
        jobNo: s(r.JOB_NO), panelNo: pad(r.SR_NO), ref: plain(r.PANEL_REF), qty: Number(r.QTY) || 1, drawNo: s(r.DRAW_NO),
        cust: cus.get(s(j.CUST_CODE)) || s(j.CUST_CODE), proj: plain(j.PROJ_NAME), open: j.X !== "Y" && j.Z !== "Y",
      });
    });
    return out;
  }
  const facts = (map, job, panel) => map.get(key(job, panel))
    || { jobNo: s(job), panelNo: pad(panel), ref: "", qty: 1, drawNo: "", cust: "", proj: "", open: true };

  // same delivered rule as the Panel Production Board
  async function deliveredQty(c, jobs) {
    const m = new Map(); if (!jobs.length) return m;
    (await q(c, `SELECT h.JOB_NO, IFNULL(d.INV_QTY, 0) AS Q,
                        COALESCE(NULLIF(TRIM(d.PANEL_NO), ''), IF(TRIM(d.ITEM_CODE) REGEXP '^[0-9]+$', TRIM(d.ITEM_CODE), NULL)) AS PNL
                   FROM fab_do_hdr h JOIN fab_do_dtl d ON d.INV_NO = h.INV_NO
                  WHERE h.JOB_NO IN (?) AND IFNULL(h.INV_CANCELLED, 'N') <> 'Y'`, [jobs]))
      .forEach((r) => { if (r.PNL !== null) { const k = key(r.JOB_NO, r.PNL); m.set(k, (m.get(k) || 0) + Number(r.Q)); } });
    return m;
  }

  // Panels whose last finished stage needs a check that is not started yet. An earlier check is not asked for
  // once the panel has gone past the next one, so old jobs do not fill the list.
  async function waiting(c, onlyJob) {
    const checks = (await getChecks(c)).filter((x) => s(x.stage));
    if (!checks.length) return [];
    let st;
    try {
      st = await q(c, `SELECT JOB_NO, PANEL_NO, STAGE_CODE, ${D("DONE_DATE")} AS D FROM panel_stage WHERE STAGE_CODE IN (?) ${onlyJob ? "AND JOB_NO = ?" : ""}`,
        onlyJob ? [checks.map((x) => x.stage), onlyJob] : [checks.map((x) => x.stage)]);
    } catch (e) { if (e.code === "ER_NO_SUCH_TABLE") return []; throw e; }
    const last = new Map();
    st.forEach((r) => {
      const i = checks.findIndex((x) => x.stage === r.STAGE_CODE), k = key(r.JOB_NO, r.PANEL_NO), had = last.get(k);
      if (!had || i > had.i) last.set(k, { i, jobNo: s(r.JOB_NO), panelNo: pad(r.PANEL_NO), date: r.D });
    });
    if (!last.size) return [];
    const jobs = [...new Set([...last.values()].map((r) => r.jobNo))];
    const made = new Set((await q(c, "SELECT JOB_NO, PANEL_NO, CHECK_CODE FROM qc_hdr WHERE JOB_NO IN (?)", [jobs])).map((r) => `${key(r.JOB_NO, r.PANEL_NO)}|${r.CHECK_CODE}`));
    const pm = await panelFacts(c, jobs), dl = await deliveredQty(c, jobs), out = [];
    last.forEach((r, k) => {
      const p = pm.get(k), ch = checks[r.i];
      if (!p || !p.open || made.has(`${k}|${ch.code}`) || (dl.get(k) || 0) >= p.qty) return;
      out.push({ ...p, check: ch.code, checkName: ch.name, date: r.date, status: "W", qcNo: "", defects: 0, openDefects: 0 });
    });
    return out;
  }

  // ── setup ─────────────────────────────────────────────────────────────────
  async function setup(c, all) {
    const act = all ? "" : "WHERE ACTIVE = 'Y'";
    const codes = await q(c, `SELECT CODE_TYPE, CODE_VAL FROM qc_code_mst WHERE ACTIVE = 'Y' ORDER BY SORT_ORD, CODE_VAL`);
    const pick = (t) => codes.filter((r) => r.CODE_TYPE === t).map((r) => r.CODE_VAL);
    return {
      checks: await getChecks(c, all), types: pick("TYPE"), depts: pick("DEPT"), rate: r2(pick("RATE")[0]),
      items: await q(c, `SELECT ITEM_ID AS id, CHECK_CODE AS \`check\`, ITEM_TEXT AS text, ACTIVE AS active FROM qc_item_mst ${act} ORDER BY CHECK_CODE, SORT_ORD, ITEM_ID`),
    };
  }
  router.get("/quality/setup", run("setup", async (req) => ({ ...(await setup(db, true)), admin: isAdmin(req), today: todayIso() })));

  router.post("/quality/setup", run("setup save", async (req) => {
    if (!isAdmin(req)) throw new UserError("Only an admin can change the checklist", 403);
    const b = req.body || {}, rate = Number(b.rate);
    if (!Array.isArray(b.items) || !Array.isArray(b.checks) || !Array.isArray(b.types) || !Array.isArray(b.depts)) throw new UserError("Nothing to save");
    if (!(rate >= 0 && rate < 100000)) throw new UserError("The hourly rate is not valid");
    const clean = (l) => [...new Set(l.map((x) => s(x).slice(0, 40)).filter(Boolean))];
    const types = clean(b.types), depts = clean(b.depts);
    if (!types.length || !depts.length) throw new UserError("Keep at least one defect type and one department");
    await inTx(async (c) => {
      const known = new Set((await getChecks(c, true)).map((x) => x.code));
      for (const x of b.checks) if (known.has(x.code)) await c.query("UPDATE qc_check_mst SET ACTIVE = ? WHERE CHECK_CODE = ?", [x.active === "N" ? "N" : "Y", x.code]);
      for (const code of known) {
        const mine = b.items.filter((x) => x.check === code && (s(x.text) || x.id));
        const live = mine.filter((x) => x.active !== "N");
        if (!live.length) throw new UserError("Every check needs at least one item");
        if (mine.some((x) => !s(x.text))) throw new UserError("A checklist item is blank");
        let n = 0;
        for (const x of mine) {
          n += 10;
          const par = [s(x.text).slice(0, 120), n, x.active === "N" ? "N" : "Y"];
          if (x.id) await c.query("UPDATE qc_item_mst SET ITEM_TEXT = ?, SORT_ORD = ?, ACTIVE = ? WHERE ITEM_ID = ? AND CHECK_CODE = ?", [...par, x.id, code]);
          else await c.query("INSERT INTO qc_item_mst (ITEM_TEXT, SORT_ORD, ACTIVE, CHECK_CODE) VALUES (?, ?, ?, ?)", [...par, code]);
        }
      }
      await c.query("UPDATE qc_code_mst SET ACTIVE = 'N'");
      for (const [t, l] of [["TYPE", types], ["DEPT", depts], ["RATE", [String(r2(rate))]]]) {
        for (let i = 0; i < l.length; i++) {
          await c.query("INSERT INTO qc_code_mst (CODE_TYPE, CODE_VAL, SORT_ORD) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE SORT_ORD = VALUES(SORT_ORD), ACTIVE = 'Y'", [t, l[i], (i + 1) * 10]);
        }
      }
    });
    return { ok: true };
  }));

  // ── list ──────────────────────────────────────────────────────────────────
  router.get("/quality/list", run("list", async (req) => {
    const from = s(req.query.from);
    if (!validDate(from)) throw new UserError("The date is not valid");
    const hs = await q(db, `SELECT QC_NO, JOB_NO, PANEL_NO, CHECK_CODE, STATUS, ${D("QC_DATE")} AS QD, ${D("PASSED_DATE")} AS PD
        FROM qc_hdr WHERE STATUS <> 'P' OR PASSED_DATE >= ?`, [from]);
    const nm = new Map((await getChecks(db, true)).map((x) => [x.code, x.name]));
    const cnt = new Map(hs.length ? (await q(db, "SELECT QC_NO, COUNT(*) AS N, SUM(STATUS <> 'C') AS O FROM qc_defect WHERE QC_NO IN (?) GROUP BY QC_NO", [hs.map((r) => r.QC_NO)])).map((r) => [r.QC_NO, r]) : []);
    const pm = await panelFacts(db, hs.map((r) => r.JOB_NO));
    const rows = hs.map((r) => ({
      ...facts(pm, r.JOB_NO, r.PANEL_NO), check: r.CHECK_CODE, checkName: nm.get(r.CHECK_CODE) || r.CHECK_CODE, qcNo: r.QC_NO, status: r.STATUS,
      date: r.STATUS === "P" ? r.PD : r.QD, defects: Number(cnt.get(r.QC_NO)?.N || 0), openDefects: Number(cnt.get(r.QC_NO)?.O || 0),
    }));
    const ord = { R: 0, D: 1, W: 2, P: 3 };
    return [...rows, ...(await waiting(db))].sort((a, b) => ord[a.status] - ord[b.status]
      || (a.status === "P" ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date)) || key(a.jobNo, a.panelNo).localeCompare(key(b.jobNo, b.panelNo)));
  }));

  router.get("/quality/jobs", run("jobs", async () => {
    const has = new Set((await q(db, "SELECT DISTINCT JOB_NO FROM job_panels")).map((r) => s(r.JOB_NO)));
    const l = (await q(db, "SELECT JOB_NO, CUST_CODE, PROJ_NAME FROM job_card WHERE IFNULL(CANCEL_IND, 'N') <> 'Y' AND IFNULL(CLOSED, 'N') <> 'Y'")).filter((r) => has.has(s(r.JOB_NO)));
    const cu = [...new Set(l.map((r) => r.CUST_CODE).filter(Boolean))];
    const cus = new Map((cu.length ? await q(db, "SELECT CUST_CODE, CUST_NAME FROM cus_mst WHERE CUST_CODE IN (?)", [cu]) : []).map((r) => [s(r.CUST_CODE), s(r.CUST_NAME)]));
    return l.map((r) => ({ jobNo: s(r.JOB_NO), cust: cus.get(s(r.CUST_CODE)) || s(r.CUST_CODE), proj: plain(r.PROJ_NAME) }))
      .sort((a, b) => b.jobNo.localeCompare(a.jobNo, undefined, { numeric: true }));
  }));

  router.get("/quality/panels", run("panels", async (req) => {
    const job = s(req.query.job), l = [...(await panelFacts(db, [job])).values()].sort((a, b) => a.panelNo.localeCompare(b.panelNo));
    if (!l.length) throw new UserError(`Job ${job} is not found or has no panels`, 404);
    return l;
  }));

  // ── one check ─────────────────────────────────────────────────────────────
  const defCols = `DEFECT_NO AS no, QC_NO AS qcNo, LINE_NO AS line, JOB_NO AS jobNo, PANEL_NO AS panelNo, CHECK_CODE AS \`check\`, WHAT AS what, DEF_TYPE AS type,
    SEVERITY AS sev, DEPT AS dept, STATUS AS status, ${D("FOUND_DATE")} AS found, FOUND_BY AS foundBy, HRS AS hrs, RATE AS rate, MAT_AMT AS mat, ${D("CLOSED_DATE")} AS closed`;
  const asDef = (r) => ({ ...r, hrs: Number(r.hrs), rate: Number(r.rate), mat: Number(r.mat), cost: r2(Number(r.hrs) * Number(r.rate) + Number(r.mat)) });
  async function withLogs(c, l) {
    if (!l.length) return [];
    const m = new Map();
    (await q(c, `SELECT DEFECT_NO, ${D("LOG_DATE")} AS date, USER_NAME AS user, ACTION_TEXT AS text FROM qc_defect_log WHERE DEFECT_NO IN (?) ORDER BY srno_row_id`, [l.map((x) => x.no)]))
      .forEach(({ DEFECT_NO, ...r }) => { if (!m.has(DEFECT_NO)) m.set(DEFECT_NO, []); m.get(DEFECT_NO).push(r); });
    return l.map((r) => ({ ...asDef(r), log: m.get(r.no) || [] }));
  }

  async function sheet(c, job, panel, code) {
    const ch = (await getChecks(c, true)).find((x) => x.code === code);
    if (!ch) throw new UserError("This check is not in the checklist setup", 404);
    const p = (await panelFacts(c, [job])).get(key(job, panel));
    const [h] = await q(c, `SELECT QC_NO, STATUS, VER, REMARKS, CHECKED_BY, PASSED_BY, ${D("QC_DATE")} AS QD, ${D("FIRST_DATE")} AS FD, ${D("PASSED_DATE")} AS PD
        FROM qc_hdr WHERE JOB_NO = ? AND PANEL_NO = ? AND CHECK_CODE = ?`, [job, pad(panel), code]);
    if (!p && !h) throw new UserError(`Panel ${pad(panel)} is not in job ${job}`, 404);
    const lines = h
      ? await q(c, `SELECT LINE_NO AS line, ITEM_ID AS itemId, ITEM_TEXT AS text, IFNULL(RESULT, '') AS result, IFNULL(WHAT, '') AS what, IFNULL(DEF_TYPE, '') AS type,
            IFNULL(SEVERITY, 'N') AS sev, IFNULL(DEPT, '') AS dept FROM qc_dtl WHERE QC_NO = ? ORDER BY LINE_NO`, [h.QC_NO])
      : (await q(c, "SELECT ITEM_ID, ITEM_TEXT FROM qc_item_mst WHERE CHECK_CODE = ? AND ACTIVE = 'Y' ORDER BY SORT_ORD, ITEM_ID", [code]))
        .map((r, i) => ({ line: i + 1, itemId: r.ITEM_ID, text: r.ITEM_TEXT, result: "", what: "", type: "", sev: "N", dept: "" }));
    const defects = h ? await withLogs(c, await q(c, `SELECT ${defCols} FROM qc_defect WHERE QC_NO = ? ORDER BY LINE_NO`, [h.QC_NO])) : [];
    return {
      ...(p || facts(new Map(), job, panel)), check: code, checkName: ch.name, qcNo: h?.QC_NO || "", status: h?.STATUS || "N", ver: h?.VER || 0,
      date: h?.QD || todayIso(), firstDate: h?.FD || "", passedDate: h?.PD || "", checkedBy: s(h?.CHECKED_BY), passedBy: s(h?.PASSED_BY), remarks: s(h?.REMARKS), lines, defects,
    };
  }
  router.get("/quality/sheet", run("sheet", async (req) => ({
    ...(await sheet(db, s(req.query.job), s(req.query.panel), s(req.query.check))), admin: isAdmin(req),
  })));

  // body: { jobNo, panelNo, check, ver, remarks, finish, lines: [{ itemId, result: O|D|N|"", what, type, sev, dept }] }
  router.post("/quality/save", run("save", async (req) => {
    const b = req.body || {}, job = s(b.jobNo), panel = pad(b.panelNo), code = s(b.check), user = who(req), today = todayIso();
    if (!Array.isArray(b.lines)) throw new UserError("Nothing to save");
    await inTx(async (c) => {
      const [j] = await q(c, "SELECT JOB_NO FROM job_card WHERE JOB_NO = ? FOR UPDATE", [job]);      // one save at a time for a job
      if (!j) throw new UserError(`Job ${job} is not found`, 404);
      const now = await sheet(c, job, panel, code);
      if (now.status !== "N" && now.status !== "D") throw new UserError("This check is already finished. Open it again", 409);
      if (Number(b.ver || 0) !== now.ver) throw new UserError("Another user has changed this check. Open it again", 409);
      if (!now.lines.length) throw new UserError("This check has no items. Add them in Checklist Setup");
      const got = new Map(b.lines.map((x) => [Number(x.itemId), x]));
      const lines = now.lines.map((l) => {
        const x = got.get(l.itemId);
        if (!x) return l;
        const result = ["O", "D", "N"].includes(x.result) ? x.result : "";
        return result === "D"
          ? { ...l, result, what: s(x.what).slice(0, 200), type: s(x.type).slice(0, 40), sev: x.sev === "S" ? "S" : "N", dept: s(x.dept).slice(0, 40) }
          : { ...l, result, what: "", type: "", sev: "N", dept: "" };
      });
      const bad = lines.filter((l) => l.result === "D");
      if (b.finish) {
        const left = lines.filter((l) => !l.result).length;
        if (left) throw new UserError(`${left} item${left > 1 ? "s are" : " is"} not checked yet`);
        const no = bad.find((l) => !l.what || !l.type || !l.dept);
        if (no) throw new UserError(`Item ${no.line}: enter what is wrong, the defect type and the department`);
        if (lines.every((l) => l.result === "N")) throw new UserError("All items are marked N.A.");
      }
      const status = !b.finish ? "D" : bad.length ? "R" : "P";
      let no = now.qcNo;
      const rest = [status, b.finish ? status : null, b.finish ? today : null, b.finish ? user : null, status === "P" ? today : null, status === "P" ? user : null, s(b.remarks).slice(0, 200) || null];
      if (!no) {
        no = numbered("QC-", await nextNo(c, "qc_hdr", "QC_NO", "QC-"));
        await c.query(`INSERT INTO qc_hdr (QC_NO, QC_DATE, JOB_NO, PANEL_NO, CHECK_CODE, CREATED_BY, STATUS, FIRST_RESULT, FIRST_DATE, CHECKED_BY, PASSED_DATE, PASSED_BY, REMARKS)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [no, today, job, panel, code, user, ...rest]);
        await c.query("INSERT INTO qc_dtl (QC_NO, LINE_NO, ITEM_ID, ITEM_TEXT) VALUES ?", [lines.map((l) => [no, l.line, l.itemId, l.text])]);
      } else {
        await c.query(`UPDATE qc_hdr SET STATUS = ?, FIRST_RESULT = ?, FIRST_DATE = ?, CHECKED_BY = ?, PASSED_DATE = ?, PASSED_BY = ?, REMARKS = ?,
            VER = VER + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE QC_NO = ?`, [...rest, user, no]);
      }
      for (const l of lines) {
        await c.query("UPDATE qc_dtl SET RESULT = ?, WHAT = ?, DEF_TYPE = ?, SEVERITY = ?, DEPT = ? WHERE QC_NO = ? AND LINE_NO = ?",
          [l.result || null, l.what || null, l.type || null, l.result === "D" ? l.sev : null, l.dept || null, no, l.line]);
      }
      if (b.finish && bad.length) {
        let n = await nextNo(c, "qc_defect", "DEFECT_NO", "DF-");
        for (const l of bad) {
          const df = numbered("DF-", n++);
          await c.query(`INSERT INTO qc_defect (DEFECT_NO, QC_NO, LINE_NO, JOB_NO, PANEL_NO, CHECK_CODE, WHAT, DEF_TYPE, SEVERITY, DEPT, FOUND_DATE, FOUND_BY)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [df, no, l.line, job, panel, code, l.what, l.type, l.sev, l.dept, today, user]);
          await log(c, df, user, "Defect found");
        }
      }
    });
    return sheet(db, job, panel, code);
  }));

  // Admin: a check finished by mistake goes back to Not finished, while no rework is entered on it.
  router.post("/quality/reopen", run("reopen", async (req) => {
    if (!isAdmin(req)) throw new UserError("Only an admin can reopen a check", 403);
    const no = s(req.body?.qcNo);
    return inTx(async (c) => {
      const [h] = await q(c, "SELECT STATUS, JOB_NO, PANEL_NO, CHECK_CODE FROM qc_hdr WHERE QC_NO = ? FOR UPDATE", [no]);
      if (!h) throw new UserError("The check is not found", 404);
      if (h.STATUS === "D") throw new UserError("This check is not finished yet", 409);
      const df = await q(c, "SELECT DEFECT_NO FROM qc_defect WHERE QC_NO = ? FOR UPDATE", [no]);
      if (df.length) {
        const nos = df.map((r) => r.DEFECT_NO);
        const [w] = await q(c, "SELECT COUNT(*) AS N FROM qc_defect_log WHERE DEFECT_NO IN (?) AND ACTION_TEXT <> 'Defect found'", [nos]);
        if (Number(w.N)) throw new UserError("Rework is already entered for this check, so it cannot be reopened");
        await c.query("DELETE FROM qc_defect_log WHERE DEFECT_NO IN (?)", [nos]);
        await c.query("DELETE FROM qc_defect WHERE QC_NO = ?", [no]);
      }
      await c.query(`UPDATE qc_hdr SET STATUS = 'D', FIRST_RESULT = NULL, FIRST_DATE = NULL, CHECKED_BY = NULL, PASSED_DATE = NULL, PASSED_BY = NULL,
          VER = VER + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE QC_NO = ?`, [who(req), no]);
      return { ok: true };
    });
  }));

  // ── phone, and notices on other screens ───────────────────────────────────
  router.get("/quality/panel", run("panel", async (req) => {
    const job = s(req.query.job), panel = pad(req.query.panel), p = (await panelFacts(db, [job])).get(key(job, panel));
    if (!p) throw new UserError(`Panel ${panel} is not in job ${job}. Ask the office for a new label`, 404);
    const hs = await q(db, "SELECT CHECK_CODE, STATUS FROM qc_hdr WHERE JOB_NO = ? AND PANEL_NO = ?", [job, panel]);
    const wt = (await waiting(db, job)).find((x) => x.panelNo === panel);
    const { types, depts } = await setup(db);
    return {
      ...p, types, depts,
      checks: (await getChecks(db)).map((x) => ({ ...x, status: hs.find((h) => h.CHECK_CODE === x.code)?.STATUS || (wt?.check === x.code ? "W" : "") })),
      defects: await withLogs(db, await q(db, `SELECT ${defCols} FROM qc_defect WHERE JOB_NO = ? AND PANEL_NO = ? AND STATUS <> 'C' ORDER BY DEFECT_NO`, [job, panel])),
    };
  }));
  router.get("/quality/notice", run("notice", async (req) => (await q(db,
    "SELECT PANEL_NO AS panelNo, COUNT(*) AS n, SUM(SEVERITY = 'S') AS serious FROM qc_defect WHERE JOB_NO = ? AND STATUS <> 'C' GROUP BY PANEL_NO ORDER BY PANEL_NO", [s(req.query.job)]))
    .map((r) => ({ panelNo: r.panelNo, n: Number(r.n), serious: Number(r.serious) }))));

  // ── defects ───────────────────────────────────────────────────────────────
  router.get("/quality/defects", run("defects", async (req) => {
    const from = s(req.query.from);
    if (!validDate(from)) throw new UserError("The date is not valid");
    const l = await withLogs(db, await q(db, `SELECT ${defCols} FROM qc_defect WHERE STATUS <> 'C' OR CLOSED_DATE >= ? ORDER BY DEFECT_NO DESC`, [from]));
    const pm = await panelFacts(db, l.map((x) => x.jobNo)), nm = new Map((await getChecks(db, true)).map((x) => [x.code, x.name]));
    return l.map((x) => { const p = facts(pm, x.jobNo, x.panelNo); return { ...x, ref: p.ref, cust: p.cust, proj: p.proj, checkName: nm.get(x.check) || x.check }; });
  }));

  const amounts = (b) => {
    const hrs = Number(b.hrs || 0), mat = Number(b.mat || 0);
    if (!(hrs >= 0 && hrs < 10000)) throw new UserError("Rework hours are not valid");
    if (!(mat >= 0 && mat < 1e9)) throw new UserError("Material amount is not valid");
    return [r2(hrs), r2(mat)];
  };
  // fn(c, defect, user) → text for the history
  const onDefect = (where, fn) => run(where, async (req) => {
    const no = s(req.body?.no), user = who(req);
    return inTx(async (c) => {
      const [key0] = await q(c, "SELECT QC_NO FROM qc_defect WHERE DEFECT_NO = ?", [no]);
      if (!key0) throw new UserError(`Defect ${no} is not found`, 404);
      await q(c, "SELECT QC_NO FROM qc_hdr WHERE QC_NO = ? FOR UPDATE", [key0.QC_NO]);          // two people on the last two defects
      const [d] = await q(c, `SELECT ${defCols} FROM qc_defect WHERE DEFECT_NO = ? FOR UPDATE`, [no]);
      if (!d) throw new UserError(`Defect ${no} is not found`, 404);
      await log(c, no, user, await fn(c, asDef(d), user, req.body || {}));
      const [out] = await withLogs(c, await q(c, `SELECT ${defCols} FROM qc_defect WHERE DEFECT_NO = ?`, [no]));
      return out;
    });
  });
  const needs = (d, st, text) => { if (d.status !== st) throw new UserError(text, 409); };

  router.post("/quality/defect/rework", onDefect("rework", async (c, d, user, b) => {
    needs(d, "O", "The rework of this defect is already entered. Refresh the list");
    const [hrs, mat] = amounts(b), { rate } = await setup(c);
    await c.query("UPDATE qc_defect SET STATUS = 'R', HRS = ?, MAT_AMT = ?, RATE = ? WHERE DEFECT_NO = ?", [hrs, mat, rate, d.no]);
    return `Rework finished by ${d.dept}. ${hrs} hours, material ${mat.toFixed(2)}`;
  }));
  router.post("/quality/defect/cost", onDefect("cost", async (c, d, user, b) => {
    if (d.status === "O") throw new UserError("Press Rework finished first", 409);
    const [hrs, mat] = amounts(b);
    await c.query("UPDATE qc_defect SET HRS = ?, MAT_AMT = ? WHERE DEFECT_NO = ?", [hrs, mat, d.no]);
    return `Cost corrected: ${hrs} hours, material ${mat.toFixed(2)}`;
  }));
  router.post("/quality/defect/recheck", onDefect("recheck", async (c, d, user, b) => {
    needs(d, "R", "This defect is not waiting for a check. Refresh the list");
    if (!b.ok) {
      const note = s(b.note).slice(0, 200);
      if (!note) throw new UserError("Enter what is still not OK");
      await c.query("UPDATE qc_defect SET STATUS = 'O' WHERE DEFECT_NO = ?", [d.no]);
      return `Checked again, still not OK: ${note}`;
    }
    await c.query("UPDATE qc_defect SET STATUS = 'C', CLOSED_DATE = ? WHERE DEFECT_NO = ?", [todayIso(), d.no]);
    const [left] = await q(c, "SELECT COUNT(*) AS N FROM qc_defect WHERE QC_NO = ? AND STATUS <> 'C'", [d.qcNo]);
    if (!Number(left.N)) {
      await c.query("UPDATE qc_hdr SET STATUS = 'P', PASSED_DATE = ?, PASSED_BY = ?, VER = VER + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE QC_NO = ?", [todayIso(), user, user, d.qcNo]);
    }
    return "Checked again, OK";
  }));

  // ── report ────────────────────────────────────────────────────────────────
  router.get("/quality/report", run("report", async (req) => {
    const from = s(req.query.from), to = s(req.query.to);
    if (!validDate(from) || !validDate(to) || from > to) throw new UserError("The period is not valid");
    const [ck] = await q(db, "SELECT COUNT(*) AS N, SUM(FIRST_RESULT = 'P') AS P FROM qc_hdr WHERE FIRST_DATE BETWEEN ? AND ?", [from, to]);
    const l = (await q(db, `SELECT ${defCols} FROM qc_defect WHERE FOUND_DATE BETWEEN ? AND ? ORDER BY DEFECT_NO`, [from, to])).map(asDef);
    const pm = await panelFacts(db, l.map((x) => x.jobNo)), nm = new Map((await getChecks(db, true)).map((x) => [x.code, x.name]));
    return { checks: Number(ck.N), first: Number(ck.P || 0), defects: l.map((x) => ({ ...x, ref: facts(pm, x.jobNo, x.panelNo).ref, checkName: nm.get(x.check) || x.check })) };
  }));

  return router;
};
