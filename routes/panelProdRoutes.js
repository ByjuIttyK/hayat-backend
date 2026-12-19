// routes/panelProdRoutes.js
// ─────────────────────────────────────────────────────────────────────────────
// Panel Production Tracking. Needs sql/panel_prod.sql.
//   GET  /api/panel-prod?from=YYYY-MM-DD      panels of open jobs started from this date,
//                                             plus every older open job already being tracked
//   GET  /api/panel-prod?job=3901             all panels of one job
//   POST /api/panel-prod/save                 stage entry screen (one job)
//   POST /api/panel-prod/finish | /undo       phone: one stage of one panel
//   GET  /api/panel-prod/stage-time?from&to   average days per stage
//   GET  /api/panel-prod/labels?job&origin    QR pictures for the labels
//
// Panels, dates and customer come from job_panels / job_card; "Delivered" comes from the
// D/O (fab_do_hdr / fab_do_dtl). Nothing is written to those tables.
// The new tables are never joined to the old ones in SQL (their collations may differ).
//
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/panelProdRoutes")(connection));
// ─────────────────────────────────────────────────────────────────────────────
const express = require("express");
const QRCode = require("qrcode");

const KEEP_DELIVERED_DAYS = 14;        // delivered panels leave the board after this
const ISO = /^\d{4}-\d{2}-\d{2}$/;

const s = (v) => String(v ?? "").trim();
const pad = (v) => s(v).padStart(4, "0");
const key = (job, panel) => `${s(job)}|${pad(panel)}`;
const validDate = (d) => ISO.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const dmy = (d) => d.split("-").reverse().join("/");
// PANEL_REF can hold formatted text from the quotation
const plain = (v) => s(v).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const who = (req) => s(req.user?.username || req.user?.userName || req.user?.id || "unknown").slice(0, 30);

// Present stage = the one after the last finished stage. A stage added to the master later is
// therefore not asked for on panels that have already passed it.
const lastDone = (stages, done) => stages.reduce((r, x, i) => (done[x.code] ? i : r), -1);
// stages left blank although a later one is finished
const gaps = (stages, done) => stages.slice(0, lastDone(stages, done) + 1).filter((x) => !done[x.code]);

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();

  const fail = (res, e, where) => {
    if (e instanceof UserError) return res.status(e.status).json({ message: e.message });
    console.error(`[panel-prod] ${where}`, e);
    res.status(500).json({
      message: e.code === "ER_NO_SUCH_TABLE" && /panel_|prod_stage/.test(e.sqlMessage || "")
        ? "The production tables are missing. Run panel_prod.sql" : "Server error. Please try again",
    });
  };

  const getStages = async (c) => (await c.query(
    "SELECT STAGE_CODE AS code, STAGE_NAME AS name, STD_DAYS AS days FROM prod_stage_mst WHERE ACTIVE = 'Y' ORDER BY SORT_ORD, STAGE_CODE"))[0];

  // ── panels with their stage, worked out here so board, phone and reports always agree ──
  async function loadPanels(c, { job, from }) {
    const stages = await getStages(c);
    const today = todayIso();
    const cols = `JOB_NO, CUST_CODE, PROJ_NAME, DATE_FORMAT(START_DATE, '%Y-%m-%d') AS START_D`;
    let jobs;
    if (job) {
      [jobs] = await c.query(`SELECT ${cols} FROM job_card WHERE JOB_NO = ?`, [job]);
    } else {
      const [tr] = await c.query("SELECT DISTINCT JOB_NO FROM panel_stage");
      const tracked = tr.map((r) => r.JOB_NO);
      [jobs] = await c.query(
        `SELECT ${cols} FROM job_card
          WHERE IFNULL(CANCEL_IND, 'N') <> 'Y' AND IFNULL(CLOSED, 'N') <> 'Y'
            AND (START_DATE >= ? ${tracked.length ? "OR JOB_NO IN (?)" : ""})`,
        tracked.length ? [from, tracked] : [from]);
    }
    if (!jobs.length) return { today, stages, panels: [] };
    const nos = jobs.map((j) => j.JOB_NO);
    const custs = [...new Set(jobs.map((j) => j.CUST_CODE).filter(Boolean))];

    const [[rows], [done], [info], [dlv], [cus]] = await Promise.all([
      c.query(`SELECT JOB_NO, SR_NO, PANEL_REF, QTY, DRAW_NO, DATE_FORMAT(DELIVERY_REQ, '%Y-%m-%d') AS DUE
                 FROM job_panels WHERE JOB_NO IN (?)`, [nos]),
      c.query(`SELECT JOB_NO, PANEL_NO, STAGE_CODE, DATE_FORMAT(DONE_DATE, '%Y-%m-%d') AS D, CREATED_BY, SOURCE
                 FROM panel_stage WHERE JOB_NO IN (?)`, [nos]),
      c.query("SELECT JOB_NO, PANEL_NO, DELAY_REASON, REMARKS FROM panel_prod WHERE JOB_NO IN (?)", [nos]),
      // same panel rule as Qty Dlv on the Job Query screen (old D/O lines keep the panel no. in ITEM_CODE)
      c.query(`SELECT JOB_NO, PNL, SUM(Q) AS Q, DATE_FORMAT(MAX(D), '%Y-%m-%d') AS D FROM (
                 SELECT h.JOB_NO, IFNULL(d.INV_QTY, 0) AS Q, h.INV_DATE AS D,
                        COALESCE(NULLIF(TRIM(d.PANEL_NO), ''), IF(TRIM(d.ITEM_CODE) REGEXP '^[0-9]+$', TRIM(d.ITEM_CODE), NULL)) AS PNL
                   FROM fab_do_hdr h JOIN fab_do_dtl d ON d.INV_NO = h.INV_NO
                  WHERE h.JOB_NO IN (?) AND IFNULL(h.INV_CANCELLED, 'N') <> 'Y') x
                WHERE PNL IS NOT NULL GROUP BY JOB_NO, PNL`, [nos]),
      custs.length ? c.query("SELECT CUST_CODE, CUST_NAME FROM cus_mst WHERE CUST_CODE IN (?)", [custs]) : [[]],
    ]);

    const jobMap = new Map(jobs.map((j) => [s(j.JOB_NO), j]));
    const cusMap = new Map(cus.map((r) => [s(r.CUST_CODE), s(r.CUST_NAME)]));
    const infoMap = new Map(info.map((r) => [key(r.JOB_NO, r.PANEL_NO), r]));
    const doneMap = new Map(), dlvMap = new Map();
    done.forEach((r) => {
      const k = key(r.JOB_NO, r.PANEL_NO);
      if (!doneMap.has(k)) doneMap.set(k, {});
      doneMap.get(k)[r.STAGE_CODE] = { date: r.D, by: r.CREATED_BY, phone: r.SOURCE === "PHONE" };
    });
    dlv.forEach((r) => {
      const k = key(r.JOB_NO, r.PNL), o = dlvMap.get(k) || { q: 0, d: null };
      o.q += Number(r.Q) || 0; if (!o.d || r.D > o.d) o.d = r.D;
      dlvMap.set(k, o);
    });

    const N = stages.length;
    const panels = rows.filter((r) => s(r.SR_NO)).map((r) => {
      const k = key(r.JOB_NO, r.SR_NO), j = jobMap.get(s(r.JOB_NO)) || {};
      const dn = doneMap.get(k) || {}, dv = dlvMap.get(k) || { q: 0, d: null }, inf = infoMap.get(k) || {};
      const qty = Number(r.QTY) || 1;
      const delivered = dv.q >= qty;
      const last = lastDone(stages, dn);
      const st = delivered ? N + 1 : last + 1;              // N = ready, N + 1 = delivered
      const since = delivered ? dv.d : last >= 0 ? dn[stages[last].code].date : j.START_D || null;
      const days = since ? Math.max(daysBetween(since, today), 0) : 0;
      const left = st >= N ? 0 : Math.max(stages[st].days - days, 0) + stages.slice(st + 1).reduce((t, x) => t + x.days, 0);
      const expected = addDays(today, left);
      const due = r.DUE || null;
      const state = delivered ? "done" : !due ? "nodate" : due < today ? "late" : expected > due ? "risk" : "ok";
      return {
        jobNo: s(r.JOB_NO), panelNo: pad(r.SR_NO), ref: plain(r.PANEL_REF), drawNo: s(r.DRAW_NO),
        qty, dlvQty: dv.q, dlvDate: dv.d, due, cust: cusMap.get(s(j.CUST_CODE)) || s(j.CUST_CODE), proj: plain(j.PROJ_NAME),
        done: dn, st, since, days, expected, state,
        late: state === "late" ? daysBetween(due, today) : 0, slip: state === "risk" ? daysBetween(due, expected) : 0,
        reason: s(inf.DELAY_REASON), remarks: s(inf.REMARKS),
      };
    }).filter((p) => job || p.state !== "done" || !p.dlvDate || daysBetween(p.dlvDate, today) <= KEEP_DELIVERED_DAYS)
      .sort((a, b) => a.jobNo.localeCompare(b.jobNo, "en", { numeric: true }) || a.panelNo.localeCompare(b.panelNo));
    return { today, stages, panels };
  }

  router.get("/panel-prod", async (req, res) => {
    try {
      const job = s(req.query.job), from = s(req.query.from);
      if (!job && !validDate(from)) throw new UserError("from must be YYYY-MM-DD");
      const out = await loadPanels(db, { job, from });
      if (job && !out.panels.length) throw new UserError(`Job ${job} is not found or has no panels`, 404);
      res.json(out);
    } catch (e) { fail(res, e, "list"); }
  });

  // ── writing ───────────────────────────────────────────────────────────────
  // One job at a time, with its job card row locked, so two people can't cross each other.
  async function inJob(jobNo, fn) {
    const c = await db.getConnection();
    try {
      await c.beginTransaction();
      const [j] = await c.query("SELECT JOB_NO FROM job_card WHERE JOB_NO = ? FOR UPDATE", [jobNo]);
      if (!j.length) throw new UserError(`Job ${jobNo} is not found`, 404);
      const [p] = await c.query("SELECT SR_NO FROM job_panels WHERE JOB_NO = ?", [jobNo]);
      const [d] = await c.query(
        "SELECT PANEL_NO, STAGE_CODE, DATE_FORMAT(DONE_DATE, '%Y-%m-%d') AS D, CREATED_BY, DATE_FORMAT(CREATED_ON, '%Y-%m-%d %H:%i:%s') AS AT FROM panel_stage WHERE JOB_NO = ?", [jobNo]);
      await fn(c, { known: new Set(p.map((x) => pad(x.SR_NO))), rows: d, stages: await getStages(c), today: todayIso() });
      await c.commit();
    } catch (e) { await c.rollback().catch(() => {}); throw e; }
    finally { c.release(); }
  }

  // changes: { STAGE: "yyyy-mm-dd" | null } for one panel
  async function applyPanel(c, ctx, jobNo, panelNo, changes, user, source) {
    if (!ctx.known.has(panelNo)) throw new UserError(`Panel ${panelNo} is not in job ${jobNo}`);
    const cur = {};
    ctx.rows.filter((r) => r.PANEL_NO === panelNo).forEach((r) => { cur[r.STAGE_CODE] = r.D; });
    const next = { ...cur };
    for (const [code, v] of Object.entries(changes)) {
      const stg = ctx.stages.find((x) => x.code === code);
      if (!stg) throw new UserError(`Stage ${code} is not in use`);
      if (v === null) { delete next[code]; continue; }
      if (!validDate(s(v))) throw new UserError(`Panel ${panelNo}, ${stg.name}: the date is not valid`);
      if (v > ctx.today) throw new UserError(`Panel ${panelNo}, ${stg.name}: ${dmy(v)} is a future date`);
      next[code] = v;
    }
    const old = gaps(ctx.stages, cur), gap = gaps(ctx.stages, next).find((x) => !old.includes(x));
    if (gap) {
      const after = ctx.stages.slice(ctx.stages.indexOf(gap)).find((x) => next[x.code]);
      throw new UserError(`Panel ${panelNo}: ${after.name} cannot be finished before ${gap.name}`);
    }
    let prev = null;
    for (const st of ctx.stages) {
      const d = next[st.code];
      if (!d) continue;
      if (prev && d < prev.d) throw new UserError(`Panel ${panelNo}: ${st.name} (${dmy(d)}) is before ${prev.name} (${dmy(prev.d)})`);
      prev = { d, name: st.name };
    }
    const added = Object.keys(changes).filter((k) => next[k] && next[k] !== cur[k]);
    for (const code of Object.keys(changes)) {
      if (!next[code]) {
        await c.query("DELETE FROM panel_stage WHERE JOB_NO = ? AND PANEL_NO = ? AND STAGE_CODE = ?", [jobNo, panelNo, code]);
      } else if (next[code] !== cur[code]) {
        const bulk = added.filter((k) => next[k] === next[code]).length > 1 ? "Y" : "N";
        await c.query(
          `INSERT INTO panel_stage (JOB_NO, PANEL_NO, STAGE_CODE, DONE_DATE, CATCH_UP, SOURCE, CREATED_BY) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE DONE_DATE = VALUES(DONE_DATE), CATCH_UP = VALUES(CATCH_UP), SOURCE = VALUES(SOURCE),
                                   CREATED_BY = VALUES(CREATED_BY), CREATED_ON = NOW()`,
          [jobNo, panelNo, code, next[code], bulk, source, user]);
      }
    }
  }
  const saveInfo = (c, jobNo, panelNo, reason, remarks, user) => c.query(
    `INSERT INTO panel_prod (JOB_NO, PANEL_NO, DELAY_REASON, REMARKS, LAST_EDITED_BY, LAST_EDITED_ON) VALUES (?, ?, ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE DELAY_REASON = VALUES(DELAY_REASON), REMARKS = VALUES(REMARKS),
                             LAST_EDITED_BY = VALUES(LAST_EDITED_BY), LAST_EDITED_ON = NOW()`,
    [jobNo, panelNo, s(reason).slice(0, 40) || null, s(remarks).slice(0, 200) || null, user]);

  // body: { jobNo, items: [{ panelNo, dates?: {STAGE: date|null}, reason?, remarks? }] }
  router.post("/panel-prod/save", async (req, res) => {
    try {
      const jobNo = s(req.body?.jobNo), items = req.body?.items;
      if (!jobNo || !Array.isArray(items) || !items.length) throw new UserError("Nothing to save");
      await inJob(jobNo, async (c, ctx) => {
        for (const it of items) {
          const p = pad(it.panelNo);
          await applyPanel(c, ctx, jobNo, p, it.dates || {}, who(req), "DESK");
          if (it.reason !== undefined || it.remarks !== undefined) await saveInfo(c, jobNo, p, it.reason, it.remarks, who(req));
        }
      });
      res.json({ ok: true });
    } catch (e) { fail(res, e, "save"); }
  });

  // body: { jobNo, panelNo, stage?, reason, remarks }   no stage = only reason / remarks
  router.post("/panel-prod/finish", async (req, res) => {
    try {
      const jobNo = s(req.body?.jobNo), p = pad(req.body?.panelNo), stage = s(req.body?.stage);
      await inJob(jobNo, async (c, ctx) => {
        if (stage) {
          const got = ctx.rows.find((r) => r.PANEL_NO === p && r.STAGE_CODE === stage);
          if (got) throw new UserError(`Already finished by ${got.CREATED_BY} on ${dmy(got.D)}`, 409);
          await applyPanel(c, ctx, jobNo, p, { [stage]: ctx.today }, who(req), "PHONE");
        } else if (!ctx.known.has(p)) throw new UserError(`Panel ${p} is not in job ${jobNo}`);
        await saveInfo(c, jobNo, p, req.body?.reason, req.body?.remarks, who(req));
      });
      res.json({ ok: true });
    } catch (e) { fail(res, e, "finish"); }
  });

  // Phone undo: only the last stage, only the user's own entry of the same day
  router.post("/panel-prod/undo", async (req, res) => {
    try {
      const jobNo = s(req.body?.jobNo), p = pad(req.body?.panelNo), stage = s(req.body?.stage);
      await inJob(jobNo, async (c, ctx) => {
        const got = ctx.rows.find((r) => r.PANEL_NO === p && r.STAGE_CODE === stage);
        if (!got) throw new UserError("This stage is not finished", 409);
        if (got.CREATED_BY !== who(req) || got.D !== ctx.today) throw new UserError("Only your own entry of today can be undone here. Ask the office");
        await applyPanel(c, ctx, jobNo, p, { [stage]: null }, who(req), "PHONE");
      });
      res.json({ ok: true });
    } catch (e) { fail(res, e, "undo"); }
  });

  // ── average days per stage, for stages finished in the period ──
  router.get("/panel-prod/stage-time", async (req, res) => {
    try {
      const from = s(req.query.from), to = s(req.query.to);
      if (!validDate(from) || !validDate(to) || from > to) throw new UserError("The period is not valid");
      const stages = await getStages(db);
      const [all] = await db.query(
        `SELECT a.JOB_NO, a.PANEL_NO, a.STAGE_CODE, DATE_FORMAT(a.DONE_DATE, '%Y-%m-%d') AS D, a.CATCH_UP
           FROM panel_stage a
           JOIN (SELECT DISTINCT JOB_NO, PANEL_NO FROM panel_stage WHERE DONE_DATE BETWEEN ? AND ?) b
             ON b.JOB_NO = a.JOB_NO AND b.PANEL_NO = a.PANEL_NO`, [from, to]);
      const jobs = [...new Set(all.map((r) => r.JOB_NO))];
      const [st] = jobs.length
        ? await db.query("SELECT JOB_NO, DATE_FORMAT(START_DATE, '%Y-%m-%d') AS D FROM job_card WHERE JOB_NO IN (?)", [jobs]) : [[]];
      const start = new Map(st.map((r) => [s(r.JOB_NO), r.D]));
      const pan = new Map();
      all.forEach((r) => { const k = key(r.JOB_NO, r.PANEL_NO); if (!pan.has(k)) pan.set(k, { job: s(r.JOB_NO) }); pan.get(k)[r.STAGE_CODE] = r; });
      const sum = stages.map(() => ({ n: 0, d: 0 }));
      pan.forEach((p) => stages.forEach((x, i) => {
        const me = p[x.code]; if (!me || me.CATCH_UP === "Y" || me.D < from || me.D > to) return;
        const before = i ? p[stages[i - 1].code] : null;
        if (i && (!before || before.CATCH_UP === "Y")) return;
        const b = i ? before.D : start.get(p.job);
        if (!b || b > me.D) return;
        sum[i].n += 1; sum[i].d += daysBetween(b, me.D);
      }));
      res.json(stages.map((x, i) => ({ ...x, count: sum[i].n, avg: sum[i].n ? Math.round((sum[i].d / sum[i].n) * 10) / 10 : null })));
    } catch (e) { fail(res, e, "stage-time"); }
  });

  // ── QR pictures. origin = the address people open the ERP with ──
  router.get("/panel-prod/labels", async (req, res) => {
    try {
      const job = s(req.query.job);
      let origin;
      try { origin = new URL(s(req.query.origin)).origin; } catch { throw new UserError("The web address for the labels is missing"); }
      const { panels } = await loadPanels(db, { job });
      res.json(await Promise.all(panels.map(async (p) => ({
        ...p, qr: await QRCode.toDataURL(`${origin}/m/panel/${encodeURIComponent(p.jobNo)}/${p.panelNo}`, { margin: 1, width: 400, errorCorrectionLevel: "M" }),
      }))));
    } catch (e) { fail(res, e, "labels"); }
  });

  router.loadPanels = loadPanels;      // used by askRoutes.js
  return router;
};
