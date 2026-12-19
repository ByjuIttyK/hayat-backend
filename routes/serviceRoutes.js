// routes/serviceRoutes.js
// ─────────────────────────────────────────────────────────────────────────────
// Warranty register and service calls. Needs sql/warranty_service.sql.
//   GET  /api/service/register?from=YYYY-MM-DD   delivered panels: delivered from this date, still in
//                                                warranty, or with an open call
//   GET  /api/service/register?job=3901          all panels of one job, delivered or not
//   POST /api/service/job-terms                  months / start date of one job
//   GET | POST /api/service/setup                default months and the certificate terms
//   GET  /api/service/call/:no    POST /api/service/call        one call: read / save
//   POST /api/service/visit                      phone: update of a visit
//   GET  /api/service/calls?from&to              open calls + calls closed in the period
//   GET  /api/service/siv/:no                    items of a Store Issue Voucher
//   POST /api/service/file/:call?kind=PHOTO|SIGN (image as the body)   GET /api/service/file/:id
//   POST /api/service/file-delete/:id
//
// Panels come from job_panels and the D/Os (fab_do_hdr / fab_do_dtl); items from siv_items.
// Nothing is written to those tables and nothing is posted to tran_acc.
// The new tables are never joined to the old ones in SQL (their collations may differ).
//
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/serviceRoutes")(connection));
// ─────────────────────────────────────────────────────────────────────────────
const express = require("express");

const STATUS = ["NEW", "PLANNED", "WAITING", "CLOSED", "CANCELLED"];
const OPEN = ["NEW", "PLANNED", "WAITING"];
const MAX_PHOTOS = 10;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

const s = (v) => String(v ?? "").trim();
const pad = (v) => s(v).padStart(4, "0");
const key = (job, panel) => `${s(job)}|${pad(panel)}`;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };
const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0; };
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const validDate = (d) => ISO.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const addMonths = (d, n) => {                       // 31/01 + 1 month = 28/02
  const [y, m, day] = d.split("-").map(Number);
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(day, last))).toISOString().slice(0, 10);
};
const warrantyEnd = (start, months) => addDays(addMonths(start, months), -1);
const dmy = (d) => d.split("-").reverse().join("/");
const plain = (v) => s(v).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const who = (req) => s(req.user?.username || req.user?.userName || req.user?.id || "unknown").slice(0, 30);

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();

  const wrap = (where, fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ message: e.message });
      console.error(`[service] ${where}`, e);
      res.status(500).json({
        message: e.code === "ER_NO_SUCH_TABLE" && /warranty_|service_call/.test(e.sqlMessage || "")
          ? "The warranty tables are missing. Run warranty_service.sql" : "Server error. Please try again",
      });
    }
  };
  async function tx(fn) {
    const c = await db.getConnection();
    try { await c.beginTransaction(); const r = await fn(c); await c.commit(); return r; }
    catch (e) { await c.rollback().catch(() => {}); throw e; } finally { c.release(); }
  }
  const setup = async () => {
    const [[r]] = await db.query("SELECT DEF_MONTHS, TERMS FROM warranty_setup WHERE ID = 1");
    return { months: r ? r.DEF_MONTHS : 12, terms: r ? s(r.TERMS) : "" };
  };
  // a panel can be on several D/Os; old D/O lines keep the panel no. in ITEM_CODE
  const PNL = "COALESCE(NULLIF(TRIM(d.PANEL_NO), ''), IF(TRIM(d.ITEM_CODE) REGEXP '^[0-9]+$', TRIM(d.ITEM_CODE), NULL))";

  // ── panels of the given jobs with delivery, warranty and calls ──
  async function panelsOf(nos, def) {
    const today = todayIso();
    const [jobs] = await db.query("SELECT JOB_NO, CUST_CODE, PROJ_NAME FROM job_card WHERE JOB_NO IN (?)", [nos]);
    const custs = [...new Set(jobs.map((j) => j.CUST_CODE).filter(Boolean))];
    const [[rows], [dlv], [terms], [calls], [cus]] = await Promise.all([
      db.query("SELECT JOB_NO, SR_NO, PANEL_REF, QTY, DRAW_NO FROM job_panels WHERE JOB_NO IN (?)", [nos]),
      db.query(`SELECT h.JOB_NO, h.INV_NO, DATE_FORMAT(h.INV_DATE, '%Y-%m-%d') AS D, IFNULL(d.INV_QTY, 0) AS Q, ${PNL} AS PNL
                  FROM fab_do_hdr h JOIN fab_do_dtl d ON d.INV_NO = h.INV_NO
                 WHERE h.JOB_NO IN (?) AND IFNULL(h.INV_CANCELLED, 'N') <> 'Y' AND h.INV_DATE IS NOT NULL`, [nos]),
      db.query("SELECT JOB_NO, MONTHS, DATE_FORMAT(START_DATE, '%Y-%m-%d') AS D FROM warranty_job WHERE JOB_NO IN (?)", [nos]),
      db.query(`SELECT CALL_NO, JOB_NO, PANEL_NO, DATE_FORMAT(CALL_DATE, '%Y-%m-%d') AS D, COMPLAINT, STATUS, CAUSE, WORK_DONE, TECHNICIAN,
                       DATE_FORMAT(VISIT_DATE, '%Y-%m-%d') AS V, DATE_FORMAT(CLOSED_DATE, '%Y-%m-%d') AS C, REV
                  FROM service_call_hdr WHERE JOB_NO IN (?) AND STATUS <> 'CANCELLED' ORDER BY CALL_NO DESC`, [nos]),
      custs.length ? db.query("SELECT CUST_CODE, CUST_NAME FROM cus_mst WHERE CUST_CODE IN (?)", [custs]) : [[]],
    ]);
    const jobMap = new Map(jobs.map((j) => [s(j.JOB_NO), j]));
    const cusMap = new Map(cus.map((r) => [s(r.CUST_CODE), s(r.CUST_NAME)]));
    const termMap = new Map(terms.map((r) => [s(r.JOB_NO), r]));
    const map = new Map();
    const get = (job, panel) => {
      const k = key(job, panel);
      if (!map.has(k)) map.set(k, { job: s(job), panel: pad(panel), q: 0, d: null, no: "", calls: [] });
      return map.get(k);
    };
    rows.filter((r) => s(r.SR_NO)).forEach((r) => { get(r.JOB_NO, r.SR_NO).row = r; });
    dlv.filter((r) => r.PNL && num(r.Q) > 0).forEach((r) => {
      const o = get(r.JOB_NO, r.PNL);
      o.q += num(r.Q); if (!o.d || r.D > o.d) { o.d = r.D; o.no = s(r.INV_NO); }
    });
    calls.forEach((r) => get(r.JOB_NO, r.PANEL_NO).calls.push({
      no: r.CALL_NO, date: r.D, complaint: s(r.COMPLAINT), status: r.STATUS, cause: s(r.CAUSE), work: s(r.WORK_DONE),
      technician: s(r.TECHNICIAN), visit: r.V, closed: r.C, rev: r.REV }));
    return [...map.values()].map((o) => {
      const j = jobMap.get(o.job) || {}, t = termMap.get(o.job), r = o.row || {};
      const months = t ? t.MONTHS : def;
      const start = o.d ? (t && t.D) || o.d : null;       // last D/O date, unless a start date is set for the job
      const till = start ? warrantyEnd(start, months) : null;
      const left = till ? daysBetween(today, till) : 0;
      return {
        jobNo: o.job, panelNo: o.panel, ref: plain(r.PANEL_REF), drawNo: s(r.DRAW_NO), qty: num(r.QTY) || 1, dlvQty: o.q,
        cust: cusMap.get(s(j.CUST_CODE)) || s(j.CUST_CODE), proj: plain(j.PROJ_NAME), doNo: o.no, doDate: o.d,
        months, start, till, left, ownTerms: !!t, jobStart: t ? t.D : null,
        state: !till ? "none" : left < 0 ? "exp" : left <= 90 ? "soon" : "ok", calls: o.calls,
        open: o.calls.filter((c) => OPEN.includes(c.status)).length,
      };
    }).sort((a, b) => b.jobNo.localeCompare(a.jobNo, "en", { numeric: true }) || a.panelNo.localeCompare(b.panelNo));
  }

  router.get("/service/register", wrap("register", async (req, res) => {
    const job = s(req.query.job), from = s(req.query.from), today = todayIso(), st = await setup();
    if (job) {
      const panels = await panelsOf([job], st.months);
      if (!panels.length) throw new UserError(`Job ${job} is not found or has no panels`, 404);
      return res.json({ today, setup: st, panels });
    }
    if (!validDate(from)) throw new UserError("The date is not valid");
    const back = addMonths(today, -st.months), since = from < back ? from : back;
    const [[a], [b], [c]] = await Promise.all([
      db.query("SELECT DISTINCT JOB_NO FROM fab_do_hdr WHERE INV_DATE >= ? AND IFNULL(INV_CANCELLED, 'N') <> 'Y' AND JOB_NO IS NOT NULL", [since]),
      db.query("SELECT JOB_NO FROM warranty_job"),
      db.query("SELECT DISTINCT JOB_NO FROM service_call_hdr WHERE STATUS IN (?)", [OPEN]),
    ]);
    const nos = [...new Set([...a, ...b, ...c].map((r) => s(r.JOB_NO)).filter(Boolean))];
    const all = nos.length ? await panelsOf(nos, st.months) : [];
    res.json({ today, setup: st, panels: all.filter((p) => (p.till && (p.start >= from || p.left >= 0)) || p.open) });
  }));

  // ── warranty settings ──
  const monthsOf = (v) => { const n = num(v); if (!Number.isInteger(n) || n < 1 || n > 120) throw new UserError("Months must be from 1 to 120"); return n; };
  router.get("/service/setup", wrap("setup", async (req, res) => res.json(await setup())));
  router.post("/service/setup", wrap("setup save", async (req, res) => {
    const m = monthsOf(req.body?.months), t = s(req.body?.terms);
    if (t.length > 6000) throw new UserError("The terms are too long (maximum 6000 characters)");
    await db.query(`INSERT INTO warranty_setup (ID, DEF_MONTHS, TERMS, LAST_EDITED_BY, LAST_EDITED_ON) VALUES (1, ?, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE DEF_MONTHS = VALUES(DEF_MONTHS), TERMS = VALUES(TERMS), LAST_EDITED_BY = VALUES(LAST_EDITED_BY), LAST_EDITED_ON = NOW()`, [m, t || null, who(req)]);
    res.json({ ok: true });
  }));
  // body: { jobNo, months, start: date | null }   months null = back to the default
  router.post("/service/job-terms", wrap("job terms", async (req, res) => {
    const job = s(req.body?.jobNo), start = s(req.body?.start) || null;
    const [j] = await db.query("SELECT JOB_NO FROM job_card WHERE JOB_NO = ?", [job]);
    if (!j.length) throw new UserError(`Job ${job} is not found`, 404);
    if (req.body?.months === null) await db.query("DELETE FROM warranty_job WHERE JOB_NO = ?", [job]);
    else {
      const m = monthsOf(req.body?.months);
      if (start && !validDate(start)) throw new UserError("The start date is not valid");
      await db.query(`INSERT INTO warranty_job (JOB_NO, MONTHS, START_DATE, LAST_EDITED_BY, LAST_EDITED_ON) VALUES (?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE MONTHS = VALUES(MONTHS), START_DATE = VALUES(START_DATE), LAST_EDITED_BY = VALUES(LAST_EDITED_BY), LAST_EDITED_ON = NOW()`, [job, m, start, who(req)]);
    }
    res.json({ ok: true });
  }));

  // ── one call ──
  const CALL = `SELECT CALL_NO AS no, DATE_FORMAT(CALL_DATE, '%Y-%m-%d') AS date, JOB_NO AS jobNo, PANEL_NO AS panelNo, COMPLAINT AS complaint,
    REPORTED_BY AS reportedBy, MOBILE AS mobile, STATUS AS status, TECHNICIAN AS technician, DATE_FORMAT(VISIT_DATE, '%Y-%m-%d') AS visit,
    CAUSE AS cause, WORK_DONE AS work, LABOUR_AMT + 0 AS labour, CHARGEABLE AS chargeable, BILLED_AMT + 0 AS billed, INVOICE_NO AS invoiceNo,
    DATE_FORMAT(CLOSED_DATE, '%Y-%m-%d') AS closed, REV AS rev, CREATED_BY AS createdBy FROM service_call_hdr`;
  const tidy = (r) => ({ ...r, labour: num(r.labour), billed: num(r.billed), reportedBy: s(r.reportedBy), mobile: s(r.mobile),
    technician: s(r.technician), cause: s(r.cause), work: s(r.work), invoiceNo: s(r.invoiceNo) });

  router.get("/service/call/:no", wrap("call", async (req, res) => {
    const no = id(req.params.no);
    const [[call], [items], [files]] = await Promise.all([
      db.query(`${CALL} WHERE CALL_NO = ?`, [no]),
      db.query("SELECT ITEM_CODE AS code, ITEM_DESC AS descr, QTY AS qty, RATE AS rate, SIV_NO AS siv FROM service_call_item WHERE CALL_NO = ? ORDER BY SR_NO", [no]),
      db.query("SELECT srno_row_id AS id, KIND AS kind, CREATED_BY AS user, DATE_FORMAT(CREATED_ON, '%Y-%m-%d') AS date FROM service_call_file WHERE CALL_NO = ? ORDER BY srno_row_id", [no]),
    ]);
    if (!call.length) throw new UserError(`Call ${s(req.params.no)} is not found`, 404);
    res.json({ ...tidy(call[0]), items: items.map((i) => ({ code: s(i.code), descr: s(i.descr), qty: num(i.qty), rate: num(i.rate), siv: s(i.siv) })), files });
  }));
  router.get("/service/technicians", wrap("technicians", async (req, res) => {
    const [r] = await db.query("SELECT DISTINCT TECHNICIAN AS t FROM service_call_hdr WHERE TECHNICIAN IS NOT NULL AND TECHNICIAN <> '' ORDER BY t LIMIT 200");
    res.json(r.map((x) => x.t));
  }));

  async function checkPanel(c, job, panel) {
    const [j] = await c.query("SELECT JOB_NO FROM job_card WHERE JOB_NO = ?", [job]);
    if (!j.length) throw new UserError(`Job ${job} is not found`);
    const [p] = await c.query("SELECT SR_NO FROM job_panels WHERE JOB_NO = ?", [job]);
    if (p.some((x) => pad(x.SR_NO) === panel)) return;
    const [d] = await c.query(`SELECT DISTINCT ${PNL} AS P FROM fab_do_hdr h JOIN fab_do_dtl d ON d.INV_NO = h.INV_NO WHERE h.JOB_NO = ?`, [job]);
    if (!d.some((x) => x.P && pad(x.P) === panel)) throw new UserError(`Panel ${panel} is not in job ${job}`);
  }
  const text = (v, max, name) => { const t = s(v); if (t.length > max) throw new UserError(`${name} is too long (maximum ${max} characters)`); return t || null; };
  const money = (v, name) => { const n = num(v || 0); if (Number.isNaN(n) || n < 0 || n > 9999999) throw new UserError(`${name} is not valid`); return r2(n); };
  // the rules that hold for the desk and the phone
  function checkState(h, today) {
    if (!STATUS.includes(h.status)) throw new UserError("The status is not valid");
    if (!validDate(h.date)) throw new UserError("The call date is not valid");
    if (h.date > today) throw new UserError("The call date is a future date");
    if (h.visit && !validDate(h.visit)) throw new UserError("The visit date is not valid");
    if (h.visit && h.visit < h.date) throw new UserError("The visit date is before the call date");
    if (h.status === "PLANNED" && !h.visit) throw new UserError("Enter the visit date");
    if (h.status === "CLOSED") {
      if (!h.cause) throw new UserError("Select the cause before closing the call");
      if (!h.work) throw new UserError("Enter the work done before closing the call");
      if (!h.visit) throw new UserError("Enter the visit date before closing the call");
      if (h.visit > today) throw new UserError("The visit date is a future date. The call cannot be closed");
    }
  }
  // CLOSED_DATE = the last visit date, so that an old call entered later falls in its own month
  async function lockCall(c, no, rev) {
    const [[r]] = await c.query(`${CALL} WHERE CALL_NO = ? FOR UPDATE`, [no]);
    if (!r) throw new UserError("This call is not found", 404);
    if (Number(rev) !== r.rev) throw new UserError("Another user has changed this call. Open it again", 409);
    return r;
  }

  // body: { no?, rev?, date, jobNo, panelNo, complaint, ..., items: [{code, descr, qty, rate, siv}] }
  router.post("/service/call", wrap("call save", async (req, res) => {
    const b = req.body || {}, today = todayIso(), user = who(req);
    const h = {
      date: s(b.date), complaint: text(b.complaint, 250, "Complaint"), reportedBy: text(b.reportedBy, 60, "Reported by"), mobile: text(b.mobile, 30, "Mobile"),
      status: s(b.status) || "NEW", technician: text(b.technician, 60, "Technician"), visit: s(b.visit) || null, cause: text(b.cause, 40, "Cause"),
      work: text(b.work, 500, "Work done"), labour: money(b.labour, "Labour"), chargeable: b.chargeable === "Y" ? "Y" : "N",
      invoiceNo: text(b.invoiceNo, 20, "Invoice No"),
    };
    h.billed = h.chargeable === "Y" ? money(b.billed, "Billed amount") : 0;
    if (h.chargeable !== "Y") h.invoiceNo = null;
    if (!h.complaint) throw new UserError("Enter the complaint");
    checkState(h, today);
    const items = (Array.isArray(b.items) ? b.items : []).map((i, n) => {
      const q = num(i.qty), r = num(i.rate || 0), descr = text(i.descr, 200, `Line ${n + 1}: description`);
      if (!descr) throw new UserError(`Line ${n + 1}: enter the description`);
      if (!(q > 0) || q > 999999) throw new UserError(`Line ${n + 1}: the quantity is not valid`);
      if (Number.isNaN(r) || r < 0 || r > 9999999) throw new UserError(`Line ${n + 1}: the rate is not valid`);
      return [n + 1, text(i.code, 30, "Item code"), descr, q, r, text(i.siv, 10, "SIV No")];
    });
    const cols = [h.date, h.complaint, h.reportedBy, h.mobile, h.status, h.technician, h.visit, h.cause, h.work, h.labour, h.chargeable, h.billed, h.invoiceNo];
    const save = () => tx(async (c) => {
      let no = b.no ? id(b.no) : 0;
      if (no) {
        const old = await lockCall(c, no, b.rev);
        const closed = h.status === "CLOSED" ? h.visit : null;
        await c.query(`UPDATE service_call_hdr SET CALL_DATE = ?, COMPLAINT = ?, REPORTED_BY = ?, MOBILE = ?, STATUS = ?, TECHNICIAN = ?, VISIT_DATE = ?, CAUSE = ?,
          WORK_DONE = ?, LABOUR_AMT = ?, CHARGEABLE = ?, BILLED_AMT = ?, INVOICE_NO = ?, CLOSED_DATE = ?, REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()
          WHERE CALL_NO = ?`, [...cols, closed, user, no]);
        await c.query("DELETE FROM service_call_item WHERE CALL_NO = ?", [no]);
      } else {
        const job = s(b.jobNo), panel = pad(b.panelNo);
        await checkPanel(c, job, panel);
        const [[m]] = await c.query("SELECT IFNULL(MAX(CALL_NO), 0) + 1 AS n FROM service_call_hdr");
        no = Number(m.n);
        await c.query(`INSERT INTO service_call_hdr (CALL_DATE, COMPLAINT, REPORTED_BY, MOBILE, STATUS, TECHNICIAN, VISIT_DATE, CAUSE, WORK_DONE, LABOUR_AMT,
          CHARGEABLE, BILLED_AMT, INVOICE_NO, CLOSED_DATE, CREATED_BY, CALL_NO, JOB_NO, PANEL_NO) VALUES (?)`, [[...cols, h.status === "CLOSED" ? h.visit : null, user, no, job, panel]]);
      }
      if (items.length) await c.query("INSERT INTO service_call_item (CALL_NO, SR_NO, ITEM_CODE, ITEM_DESC, QTY, RATE, SIV_NO) VALUES ?", [items.map((i) => [no, ...i])]);
      return no;
    });
    // two new calls saved together can take the same number: the key stops one, which is tried again
    let no;
    for (let n = 0; ; n += 1) {
      try { no = await save(); break; } catch (e) {
        if (b.no || n >= 12 || !["ER_DUP_ENTRY", "ER_LOCK_DEADLOCK"].includes(e.code)) throw e;
        await new Promise((ok) => setTimeout(ok, Math.random() * 60 * (n + 1)));
      }
    }
    res.json({ no });
  }));

  // phone. body: { no, rev, status: PLANNED (no change) | WAITING | CLOSED, cause, work }
  router.post("/service/visit", wrap("visit", async (req, res) => {
    const b = req.body || {}, today = todayIso(), user = who(req);
    await tx(async (c) => {
      const old = await lockCall(c, id(b.no), b.rev);
      if (!OPEN.includes(old.status)) throw new UserError("This call is already closed", 409);
      const status = b.status === "CLOSED" || b.status === "WAITING" ? b.status : old.status;
      const h = { date: old.date, status, visit: !old.visit || old.visit > today || status === "CLOSED" ? today : old.visit, cause: text(b.cause, 40, "Cause"), work: text(b.work, 500, "Work done") };
      checkState(h, today);
      await c.query(`UPDATE service_call_hdr SET STATUS = ?, VISIT_DATE = ?, CAUSE = ?, WORK_DONE = ?, CLOSED_DATE = ?, TECHNICIAN = IF(IFNULL(TECHNICIAN, '') = '', ?, TECHNICIAN),
        REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE CALL_NO = ?`, [status, h.visit, h.cause, h.work, status === "CLOSED" ? today : null, user, user, old.no]);
    });
    res.json({ ok: true });
  }));

  // ── lists for the reports ──
  router.get("/service/calls", wrap("calls", async (req, res) => {
    const from = s(req.query.from), to = s(req.query.to);
    if (!validDate(from) || !validDate(to) || from > to) throw new UserError("The period is not valid");
    const [rows] = await db.query(`${CALL} WHERE STATUS IN (?) OR (STATUS = 'CLOSED' AND CLOSED_DATE BETWEEN ? AND ?) ORDER BY CALL_NO`, [OPEN, from, to]);
    if (!rows.length) return res.json({ today: todayIso(), calls: [] });
    const [mat] = await db.query("SELECT CALL_NO, SUM(ROUND(QTY * RATE, 2)) AS M FROM service_call_item WHERE CALL_NO IN (?) GROUP BY CALL_NO", [rows.map((r) => r.no)]);
    const m = new Map(mat.map((r) => [r.CALL_NO, num(r.M)]));
    const panels = new Map((await panelsOf([...new Set(rows.map((r) => r.jobNo))], (await setup()).months)).map((p) => [key(p.jobNo, p.panelNo), p]));
    res.json({ today: todayIso(), calls: rows.map((r) => {
      const p = panels.get(key(r.jobNo, r.panelNo)) || {};
      return { ...tidy(r), material: m.get(r.no) || 0, ref: p.ref || "", cust: p.cust || "", proj: p.proj || "", till: p.till || null };
    }) });
  }));

  router.get("/service/siv/:no", wrap("siv", async (req, res) => {
    const t = s(req.params.no), no = /^\d+$/.test(t) ? t.padStart(10, "0") : t;
    const [h] = await db.query("SELECT SIV_NO, JOB_NO, PANEL_NO FROM siv_hdr WHERE SIV_NO IN (?)", [[no, t]]);
    if (!h.length) throw new UserError(`SIV ${t} is not found`, 404);
    const [i] = await db.query("SELECT ITEM_CODE, QTY, STD_COST FROM siv_items WHERE SIV_NO = ? AND IFNULL(QTY, 0) > 0 ORDER BY SR_NO", [h[0].SIV_NO]);
    const codes = [...new Set(i.map((x) => x.ITEM_CODE).filter(Boolean))];
    const [n] = codes.length ? await db.query("SELECT ITEM_CODE, ITEM_NAME1 FROM item_mst WHERE ITEM_CODE IN (?)", [codes]) : [[]];
    const name = new Map(n.map((x) => [s(x.ITEM_CODE), plain(x.ITEM_NAME1)]));
    res.json({ no: s(h[0].SIV_NO), jobNo: s(h[0].JOB_NO), panelNo: s(h[0].PANEL_NO) ? pad(h[0].PANEL_NO) : "",
      items: i.map((x) => ({ code: s(x.ITEM_CODE), descr: (name.get(s(x.ITEM_CODE)) || s(x.ITEM_CODE) || "Item").slice(0, 200), qty: num(x.QTY), rate: num(x.STD_COST) || 0, siv: s(h[0].SIV_NO) })) });
  }));

  // ── photos and signature. Sent as the image itself, so the JSON size limit does not apply ──
  router.post("/service/file/:call", express.raw({ type: ["image/jpeg", "image/png"], limit: "4mb" }), wrap("file save", async (req, res) => {
    const no = id(req.params.call), kind = s(req.query.kind), buf = req.body;
    const jpg = Buffer.isBuffer(buf) && buf[0] === 0xff && buf[1] === 0xd8, png = Buffer.isBuffer(buf) && buf.length > 8 && buf.toString("latin1", 1, 4) === "PNG";
    if (!jpg && !png) throw new UserError("The picture could not be read");
    if (!["PHOTO", "SIGN"].includes(kind)) throw new UserError("The picture type is not valid");
    await tx(async (c) => {
      const [[h]] = await c.query("SELECT STATUS FROM service_call_hdr WHERE CALL_NO = ? FOR UPDATE", [no]);
      if (!h) throw new UserError("This call is not found", 404);
      if (h.STATUS === "CANCELLED") throw new UserError("This call is cancelled");
      if (kind === "SIGN") await c.query("DELETE FROM service_call_file WHERE CALL_NO = ? AND KIND = 'SIGN'", [no]);
      else {
        const [[n]] = await c.query("SELECT COUNT(*) AS n FROM service_call_file WHERE CALL_NO = ? AND KIND = 'PHOTO'", [no]);
        if (n.n >= MAX_PHOTOS) throw new UserError(`Only ${MAX_PHOTOS} photos can be kept for a call`);
      }
      await c.query("INSERT INTO service_call_file (CALL_NO, KIND, MIME, DATA, CREATED_BY) VALUES (?, ?, ?, ?, ?)", [no, kind, jpg ? "image/jpeg" : "image/png", buf, who(req)]);
    });
    res.json({ ok: true });
  }));
  router.get("/service/file/:id", wrap("file", async (req, res) => {
    const [[f]] = await db.query("SELECT MIME, DATA FROM service_call_file WHERE srno_row_id = ?", [id(req.params.id)]);
    if (!f) throw new UserError("The picture is not found", 404);
    res.set({ "Content-Type": f.MIME, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" }).send(f.DATA);
  }));
  router.post("/service/file-delete/:id", wrap("file delete", async (req, res) => {
    await db.query("DELETE FROM service_call_file WHERE srno_row_id = ?", [id(req.params.id)]);
    res.json({ ok: true });
  }));
  router.panelsOf = panelsOf; router.warrantySetup = setup;      // used by askRoutes.js
  return router;
};
