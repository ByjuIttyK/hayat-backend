/* ══════════════════════════════════════════════════════════════════
   Customer Collection Follow-up — backend
   Register in HayatDb.js (once):
     app.use("/api", require("./routes/collFollowupApi")(connection));
   Needs:  sql/coll_tables.sql run once,  npm install nodemailer,  lib/mailer.js

   GET  /api/coll/me                      the logged-in user's collector code and manager flag
   GET  /api/coll/worklist?collector=X    customers with money due / promises / follow-ups, with flags
                                          (collector = code, "ALL", or blank = mine)
   GET  /api/coll/log/:cust               follow-up history + receipts (RVs) of one customer
   POST /api/coll/followup                save a follow-up (new promise supersedes the open one)
   POST /api/coll/assign  {codes[], collector}
   GET  /api/coll/alarms?collector=X      the bell: due follow-ups, promises due, broken, no contact, escalated
   GET/POST /api/coll/collectors          collector master (code, name, email, login user, manager)
   POST /api/coll/collectors/add-salesmen  salesman codes found on cus_mst become collectors
   GET/POST /api/coll/rules               alarm / escalation rules (one row)
   GET/POST /api/coll/mail                SMTP settings (password never returned)
   POST /api/coll/mail/test {to}
   POST /api/coll/run-now {daily?}        run promise checks + escalation (and the daily mail) now

   Scheduler: every 5 minutes, in this process — promises kept/broken from RVs, escalation
   (at most once an hour), daily collector email at DAILY_TIME (UAE time, COLL_TZ).
   Run one API process (not a pm2 cluster), or set COLL_SCHEDULER=off on all but one.
══════════════════════════════════════════════════════════════════ */
const express = require("express");

const RV_TYPES = ["03", "01"];
const TZ = process.env.COLL_TZ || "Asia/Dubai";
const APP_URL = (process.env.APP_URL || "https://hayaterp.cloud").replace(/\/$/, "");
const OUTCOMES = ["PROMISE", "CALLBACK", "DISPUTE", "NOREACH", "PAID", "NOTE"];
const MODES = ["CALL", "EMAIL", "VISIT", "WHATSAPP"];

/* ── local date/time in TZ ── */
const parts = (d = new Date()) => {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false }).formatToParts(d);
  const g = (t) => f.find((x) => x.type === t)?.value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, hm: `${g("hour") === "24" ? "00" : g("hour")}:${g("minute")}`,
    dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(g("weekday")) };
};
const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const money = (v) => r2(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");

/* cus_mst column names differ between installs — pick the first that exists */
const pick = (row, names) => { for (const n of names) { const k = Object.keys(row).find((x) => x.toUpperCase() === n); if (k && row[k] != null && String(row[k]).trim() !== "") return String(row[k]).trim(); } return ""; };
const SMAN_COLS = ["SMAN_CODE", "SMAN_CD", "SALESMAN", "SMAN", "SALES_MAN", "SLSMAN_CODE"];
const CONTACT_COLS = ["CONTACT_PERSON", "CONTACT", "CONT_PERSON", "ATTN"];
const PHONE_COLS = ["MOBILE", "MOBILE_NO", "PHONE", "PHONE_NO", "TEL_NO", "TELEPHONE", "TEL"];
const EMAIL_COLS = ["EMAIL", "E_MAIL", "EMAIL_ID", "EMAIL_ADDR"];

module.exports = function (connection) {
  const router = express.Router();
  const mailer = require("../lib/mailer")(connection);
  const q = (sql, p = []) => new Promise((ok, ko) => connection.query(sql, p, (e, r) => (e ? ko(e) : ok(r))));
  const userOf = (req) => req.user?.username || req.user?.user_name || req.user?.USER_NAME || null;
  const fail = (res, where, err) => { console.error(where, err); res.status(500).json({ message: err.sqlMessage || err.message }); };
  const nowStr = () => { const p = parts(); return `${p.date} ${p.hm}:00`; };
  const ymd = (v) => (v == null ? null : v instanceof Date ? parts(v).date : String(v).slice(0, 10));
  const ymdhm = (v) => { if (v == null) return null; if (v instanceof Date) { const p = parts(v); return `${p.date} ${p.hm}`; } return String(v).slice(0, 16); };

  const getRules = async () => (await q("SELECT * FROM coll_rules WHERE ID = 1"))[0] || {};
  const getCollectors = async () => q("SELECT * FROM coll_collector ORDER BY COLL_NAME");

  /* ════ Promise check: kept when RVs from the promise date's making up to date+grace cover it ════ */
  async function evalPromises() {
    const rules = await getRules();
    const today = parts().date;
    const grace = Number(rules.GRACE_DAYS ?? 2);
    const open = await q(
      `SELECT f.FU_ID, f.CUST_CODE, DATE_FORMAT(f.FU_DATE,'%Y-%m-%d') AS MADE, DATE_FORMAT(f.PROMISE_DATE,'%Y-%m-%d') AS PDATE,
              f.PROMISE_AMT, f.COLLECTOR,
              (SELECT COALESCE(SUM(t.AMOUNT),0) FROM tran_acc t
                WHERE t.ACC_CODE = f.CUST_CODE AND t.DB_CR = 'C' AND t.TRAN_TYPE IN (?)
                  AND t.DATTE >= DATE(f.FU_DATE) AND t.DATTE <= DATE_ADD(f.PROMISE_DATE, INTERVAL ? DAY)) AS RCVD
         FROM coll_followup f WHERE f.PROMISE_STATUS = 'O'`, [RV_TYPES, grace]);
    let kept = 0, broken = 0;
    for (const p of open) {
      const amt = Number(p.PROMISE_AMT) || 0, rcvd = Number(p.RCVD) || 0;
      if (amt > 0 && rcvd >= amt - 0.5) {
        await q("UPDATE coll_followup SET PROMISE_STATUS = 'K' WHERE FU_ID = ?", [p.FU_ID]);
        await q(`INSERT INTO coll_followup (CUST_CODE, FU_DATE, MODE, OUTCOME, REMARKS, COLLECTOR, CREATED_BY)
                 VALUES (?, ?, 'SYS', 'KEPT', ?, ?, 'SYSTEM')`,
          [p.CUST_CODE, nowStr(), `Promise of ${money(amt)} for ${dmy(p.PDATE)} kept — ${money(rcvd)} received.`, p.COLLECTOR]);
        kept++;
      } else if (addDays(p.PDATE, grace) < today) {
        await q("UPDATE coll_followup SET PROMISE_STATUS = 'B' WHERE FU_ID = ?", [p.FU_ID]);
        await q(`INSERT INTO coll_followup (CUST_CODE, FU_DATE, MODE, OUTCOME, REMARKS, COLLECTOR, CREATED_BY)
                 VALUES (?, ?, 'SYS', 'BROKEN', ?, ?, 'SYSTEM')`,
          [p.CUST_CODE, nowStr(), `Promise of ${money(amt)} for ${dmy(p.PDATE)} not received${rcvd ? ` (only ${money(rcvd)})` : ""} — marked broken.`, p.COLLECTOR]);
        broken++;
      }
    }
    return { kept, broken };
  }

  /* ════ Worklist: one row per customer that needs attention, with flags ════ */
  async function buildWorklist() {
    const rules = await getRules();
    const today = parts().date;
    const ncAge = Number(rules.NOCONTACT_AGE ?? 90), escAge = Number(rules.ESC_AGE ?? 120);
    const [cus, bal, lastFu, openP, brk, escRows, nextRows] = await Promise.all([
      q("SELECT * FROM cus_mst"),
      q(`SELECT t.ACC_CODE,
                SUM(IF(t.DB_CR = 'D', t.AMOUNT, -t.AMOUNT)) AS BAL,
                SUM(IF(t.DB_CR = 'D' AND t.DATTE > DATE_SUB(?, INTERVAL ? DAY), t.AMOUNT, 0)) AS D_NC,
                SUM(IF(t.DB_CR = 'D' AND t.DATTE > DATE_SUB(?, INTERVAL ? DAY), t.AMOUNT, 0)) AS D_ESC,
                DATE_FORMAT(MAX(IF(t.DB_CR = 'C' AND t.TRAN_TYPE IN (?), t.DATTE, NULL)),'%Y-%m-%d') AS LAST_RV
           FROM tran_acc t JOIN cus_mst c ON c.CUST_CODE = t.ACC_CODE
          GROUP BY t.ACC_CODE`, [today, ncAge, today, escAge, RV_TYPES]),
      q(`SELECT f.FU_ID, f.CUST_CODE, f.MODE, f.OUTCOME, f.REMARKS, f.PROMISE_AMT,
                DATE_FORMAT(f.FU_DATE,'%Y-%m-%d') AS FU_DATE, DATE_FORMAT(f.PROMISE_DATE,'%Y-%m-%d') AS PROMISE_DATE FROM coll_followup f
           JOIN (SELECT CUST_CODE, MAX(FU_ID) AS M FROM coll_followup WHERE MODE <> 'SYS' GROUP BY CUST_CODE) x ON x.M = f.FU_ID`),
      q(`SELECT f.FU_ID, f.CUST_CODE, f.MODE, f.OUTCOME, f.REMARKS, f.PROMISE_AMT,
                DATE_FORMAT(f.FU_DATE,'%Y-%m-%d') AS FU_DATE, DATE_FORMAT(f.PROMISE_DATE,'%Y-%m-%d') AS PROMISE_DATE FROM coll_followup f
           JOIN (SELECT CUST_CODE, MAX(FU_ID) AS M FROM coll_followup WHERE PROMISE_STATUS = 'O' GROUP BY CUST_CODE) x ON x.M = f.FU_ID`),
      q(`SELECT CUST_CODE, COUNT(*) AS N, MAX(FU_ID) AS LAST_ID FROM coll_followup
          WHERE PROMISE_STATUS = 'B' AND PROMISE_DATE >= DATE_SUB(?, INTERVAL 90 DAY) GROUP BY CUST_CODE`, [today]),
      q(`SELECT CUST_CODE, DATE_FORMAT(MAX(FU_DATE),'%Y-%m-%d') AS D FROM coll_followup WHERE OUTCOME = 'ESCALATED' GROUP BY CUST_CODE`),
      q(`SELECT f.CUST_CODE, DATE_FORMAT(f.NEXT_FU,'%Y-%m-%d %H:%i') AS NEXT_FU FROM coll_followup f
           JOIN (SELECT CUST_CODE, MAX(FU_ID) AS M FROM coll_followup WHERE NEXT_DONE = 'N' AND NEXT_FU IS NOT NULL GROUP BY CUST_CODE) x
             ON x.M = f.FU_ID`),
    ]);
    const by = (rows) => new Map(rows.map((r) => [String(r.CUST_CODE ?? r.ACC_CODE), r]));
    const mBal = by(bal), mLast = by(lastFu), mOpen = by(openP), mBrk = by(brk), mEsc = by(escRows), mNext = by(nextRows);

    const out = [];
    for (const c of cus) {
      const code = String(c.CUST_CODE);
      const b = mBal.get(code), lf = mLast.get(code), op = mOpen.get(code), bk = mBrk.get(code), nx = mNext.get(code);
      const balance = r2(b?.BAL);
      if (balance <= 0.005 && !op && !nx) continue;
      const old90 = Math.max(0, r2(balance - Number(b?.D_NC || 0)));
      const old120 = Math.max(0, r2(balance - Number(b?.D_ESC || 0)));
      const sman = pick(c, SMAN_COLS);
      const collector = String(c.COLLECTOR || "").trim() || sman;
      const lastDate = lf ? ymd(lf.FU_DATE) : null;
      const sinceDays = lastDate ? daysBetween(lastDate, today) : null;
      const dispute = lf?.OUTCOME === "DISPUTE";
      const nextFu = nx ? ymdhm(nx.NEXT_FU) : null;
      const promDate = op ? ymd(op.PROMISE_DATE) : null;
      const brokenN = Number(bk?.N || 0);
      const brokenOpen = brokenN > 0 && (!lf || Number(lf.FU_ID) < Number(bk.LAST_ID));   // broken, not followed up since
      const escAt = mEsc.get(code) ? ymd(mEsc.get(code).D) : null;
      const f = {
        dueToday: !!nextFu && nextFu.slice(0, 10) <= today,
        promiseDue: !!promDate && promDate <= addDays(today, Number(rules.REMIND_BEFORE ?? 0)),
        broken: brokenOpen,
        noContact: old90 > 0 && !dispute && (sinceDays == null || sinceDays >= Number(rules.NOCONTACT_DAYS ?? 14)),
        dispute,
        escalate: !dispute && (brokenN >= Number(rules.ESC_BROKEN ?? 2) ||
          (old120 > 0 && (sinceDays == null || sinceDays >= Number(rules.ESC_NOCONTACT ?? 7)))),
        escalated: !!escAt && daysBetween(escAt, today) <= 30,
      };
      out.push({
        CUST_CODE: code, CUST_NAME: c.CUST_NAME, SMAN: sman, COLLECTOR: collector,
        CONTACT: pick(c, CONTACT_COLS), PHONE: pick(c, PHONE_COLS), EMAIL: pick(c, EMAIL_COLS),
        CR_LIMIT: c.CR_LIMIT == null ? null : Number(c.CR_LIMIT),
        BALANCE: balance, OLD90: old90, OLD120: old120, LAST_RV: b?.LAST_RV || null,
        LAST_FU_DATE: lastDate, LAST_FU_MODE: lf?.MODE || null, LAST_OUTCOME: lf?.OUTCOME || null,
        LAST_REMARKS: lf?.REMARKS || null, SINCE_DAYS: sinceDays,
        PROMISE_DATE: promDate, PROMISE_AMT: op ? r2(op.PROMISE_AMT) : null,
        NEXT_FU: nextFu, BROKEN_N: brokenN, ESCALATED_ON: escAt, ...f,
        ATTENTION: f.dueToday || f.promiseDue || f.broken || f.noContact,
      });
    }
    return { today, rules, rows: out };
  }

  const forCollector = (rows, coll) => (coll && coll !== "ALL" ? rows.filter((r) => r.COLLECTOR === coll) : rows);

  async function myCollector(req) {
    const u = userOf(req);
    if (!u) return { collector: null, manager: false, user: null };
    const [c] = await q("SELECT * FROM coll_collector WHERE UPPER(USER_NAME) = UPPER(?) AND ACTIVE = 'Y' LIMIT 1", [u]);
    return { collector: c?.COLLECTOR || null, name: c?.COLL_NAME || null, manager: c?.IS_MANAGER === "Y", user: u };
  }

  /* ════ Escalation (rows that meet the rule and were not escalated in the last 7 days) ════ */
  async function runEscalation() {
    const { today, rules, rows } = await buildWorklist();
    const colls = await getCollectors();
    const cMap = new Map(colls.map((c) => [c.COLLECTOR, c]));
    const managers = colls.filter((c) => c.ACTIVE === "Y" && (c.IS_MANAGER === "Y" || c.COLLECTOR === rules.MANAGER) && c.EMAIL);
    const fresh = rows.filter((x) => x.escalate && (!x.ESCALATED_ON || daysBetween(x.ESCALATED_ON, today) >= 7));
    const whyOf = (r) => (r.BROKEN_N >= Number(rules.ESC_BROKEN ?? 2)
      ? `${r.BROKEN_N} broken promises in 90 days`
      : `money over ${rules.ESC_AGE ?? 120} days (${money(r.OLD120)}) and no follow-up ${r.SINCE_DAYS == null ? "yet" : `for ${r.SINCE_DAYS} days`}`);
    for (const r of fresh) {
      await q(`INSERT INTO coll_followup (CUST_CODE, FU_DATE, MODE, OUTCOME, REMARKS, COLLECTOR, CREATED_BY)
               VALUES (?, ?, 'SYS', 'ESCALATED', ?, ?, 'SYSTEM')`, [r.CUST_CODE, nowStr(), `Escalated to manager: ${whyOf(r)}.`, r.COLLECTOR]);
    }
    // One digest email per run (not one per customer), copied to the collectors concerned
    if (fresh.length && rules.ESC_MAIL_ON !== "N" && managers.length && (await mailer.isReady())) {
      const cc = [...new Set(fresh.map((r) => cMap.get(r.COLLECTOR)?.EMAIL).filter(Boolean))]
        .filter((e) => !managers.some((m) => m.EMAIL === e));
      const html = `<div style="font-family:Arial,sans-serif;font-size:13px;color:#14213d">
        <p>${fresh.length} customer${fresh.length === 1 ? " has" : "s have"} been escalated by the collection rules:</p>
        <table cellpadding="5" style="border-collapse:collapse;font-size:12px;width:100%">
          <tr style="background:#e8eef6;color:#1f3a60"><th align="left">Customer</th><th align="right">Outstanding</th><th align="right">Over ${esc(rules.ESC_AGE ?? 120)} d</th><th align="left">Reason</th><th align="left">Last contact</th><th align="left">Collector</th></tr>
          ${fresh.map((r) => `<tr style="border-bottom:1px solid #e6ebf2">
            <td><a href="${APP_URL}/CollFollowup?cust=${encodeURIComponent(r.CUST_CODE)}">${esc(r.CUST_NAME)}</a></td>
            <td align="right">${money(r.BALANCE)}</td><td align="right" style="color:#b91c1c">${money(r.OLD120)}</td>
            <td>${esc(whyOf(r))}</td>
            <td>${r.LAST_FU_DATE ? `${dmy(r.LAST_FU_DATE)} — ${esc(r.LAST_REMARKS || "")}` : "none"}</td>
            <td>${esc(cMap.get(r.COLLECTOR)?.COLL_NAME || r.COLLECTOR)}</td></tr>`).join("")}
        </table>
        <p><a href="${APP_URL}/CollFollowup" style="background:#b91c1c;color:#fff;padding:8px 14px;border-radius:5px;text-decoration:none">Open the worklist</a></p>
        <p style="color:#5b6576;font-size:11px">Sent by Telltron ERP — collection escalation rules.</p></div>`;
      try {
        await mailer.send({ to: managers.map((m) => m.EMAIL), cc,
          subject: `Collection escalation — ${fresh.length} customer${fresh.length === 1 ? "" : "s"}`, html });
      } catch (e) { console.error("coll escalation mail:", e.message); }
    }
    const n = fresh.length;
    return n;
  }

  /* ════ Daily email to each collector ════ */
  async function sendDaily(force = false) {
    const rules = await getRules();
    const now = parts();
    if (!force) {
      if (rules.DAILY_ON === "N") return 0;
      if (ymd(rules.LAST_DAILY) === now.date) return 0;
      if (now.hm < String(rules.DAILY_TIME || "08:00")) return 0;
      if (!String(rules.DAILY_DAYS ?? "0,1,2,3,4,5").split(",").map(Number).includes(now.dow)) return 0;
    }
    if (!(await mailer.isReady())) return 0;
    await q("UPDATE coll_rules SET LAST_DAILY = ? WHERE ID = 1", [now.date]);     // once a day, even if a mail fails
    const { rows } = await buildWorklist();
    const colls = (await getCollectors()).filter((c) => c.ACTIVE === "Y" && c.EMAIL);
    let sent = 0;
    for (const c of colls) {
      const mine = rows.filter((r) => r.COLLECTOR === c.COLLECTOR);
      const prom = mine.filter((r) => r.promiseDue), brk = mine.filter((r) => r.broken);
      const due = mine.filter((r) => r.dueToday && !r.promiseDue), nc = mine.filter((r) => r.noContact && !r.dueToday && !r.promiseDue && !r.broken);
      if (!prom.length && !brk.length && !due.length && !nc.length) continue;
      const tbl = (title, colour, list, cols) => !list.length ? "" : `
        <p style="margin:14px 0 4px;font-weight:bold;color:${colour}">${title} (${list.length})</p>
        <table cellpadding="5" style="border-collapse:collapse;font-size:12px;width:100%">
          <tr style="background:#e8eef6;color:#1f3a60">${cols.map((h) => `<th align="left">${h[0]}</th>`).join("")}</tr>
          ${list.map((r) => `<tr style="border-bottom:1px solid #e6ebf2">${cols.map((h) => `<td>${h[1](r)}</td>`).join("")}</tr>`).join("")}
        </table>`;
      const html = `<div style="font-family:Arial,sans-serif;font-size:13px;color:#14213d">
        <p>Good morning ${esc(c.COLL_NAME)},<br>Your collection follow-ups for ${dmy(now.date)}:</p>
        ${tbl("Promises due", "#c2410c", prom, [["Customer", (r) => esc(r.CUST_NAME)], ["Promised", (r) => money(r.PROMISE_AMT)], ["Date", (r) => dmy(r.PROMISE_DATE)], ["Outstanding", (r) => money(r.BALANCE)]])}
        ${tbl("Broken promises", "#b91c1c", brk, [["Customer", (r) => esc(r.CUST_NAME)], ["Times (90 d)", (r) => r.BROKEN_N], ["Outstanding", (r) => money(r.BALANCE)]])}
        ${tbl("Follow-ups due", "#1f3a60", due, [["Customer", (r) => esc(r.CUST_NAME)], ["When", (r) => esc((r.NEXT_FU || "").slice(11) || "today")], ["Last note", (r) => esc(r.LAST_REMARKS || "")]])}
        ${tbl("No contact for a while", "#8a5d06", nc, [["Customer", (r) => esc(r.CUST_NAME)], ["Last contact", (r) => r.LAST_FU_DATE ? dmy(r.LAST_FU_DATE) : "never"], ["Over 90 d", (r) => money(r.OLD90)]])}
        <p style="margin-top:16px"><a href="${APP_URL}/CollFollowup" style="background:#2b5288;color:#fff;padding:8px 14px;border-radius:5px;text-decoration:none">Open my worklist</a></p>
        <p style="color:#5b6576;font-size:11px">Sent by Telltron ERP.</p></div>`;
      try {
        await mailer.send({ to: c.EMAIL, subject: `Your collection follow-ups for ${dmy(now.date)} — ${prom.length} promises due, ${brk.length} broken, ${due.length + nc.length} to call`, html });
        sent++;
      } catch (e) { console.error("coll daily mail:", c.EMAIL, e.message); }
    }
    return sent;
  }

  /* ════ Scheduler ════ */
  let running = false, lastEsc = 0;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await evalPromises();
      if (Date.now() - lastEsc > 3600000) { lastEsc = Date.now(); await runEscalation(); }
      await sendDaily(false);
    } catch (e) { console.error("coll scheduler:", e.sqlMessage || e.message); }
    finally { running = false; }
  }
  if (process.env.COLL_SCHEDULER !== "off") {
    setTimeout(tick, 30000);
    setInterval(tick, 5 * 60000);
  }

  /* ════ Routes ════ */
  router.get("/coll/me", async (req, res) => {
    try { res.json(await myCollector(req)); } catch (e) { fail(res, "coll/me:", e); }
  });

  router.get("/coll/worklist", async (req, res) => {
    try {
      await evalPromises();
      const me = await myCollector(req);
      const want = String(req.query.collector || "").trim() || me.collector || "ALL";
      const w = await buildWorklist();
      res.json({ today: w.today, rules: w.rules, collector: want, me, rows: forCollector(w.rows, want) });
    } catch (e) { fail(res, "coll/worklist:", e); }
  });

  router.get("/coll/log/:cust", async (req, res) => {
    try {
      const cust = req.params.cust;
      const [fu, rv] = await Promise.all([
        q(`SELECT FU_ID, DATE_FORMAT(FU_DATE,'%Y-%m-%d %H:%i') AS FU_DATE, MODE, CONTACT, OUTCOME, REMARKS,
                  DATE_FORMAT(PROMISE_DATE,'%Y-%m-%d') AS PROMISE_DATE, PROMISE_AMT, PROMISE_STATUS,
                  DATE_FORMAT(NEXT_FU,'%Y-%m-%d %H:%i') AS NEXT_FU, COLLECTOR, CREATED_BY
             FROM coll_followup WHERE CUST_CODE = ? ORDER BY FU_ID DESC LIMIT 300`, [cust]),
        q(`SELECT DATE_FORMAT(DATTE,'%Y-%m-%d') AS DATTE, TRAN_TYPE, VCHR_NO, SUM(AMOUNT) AS AMOUNT
             FROM tran_acc WHERE ACC_CODE = ? AND DB_CR = 'C' AND TRAN_TYPE IN (?)
              AND DATTE >= DATE_SUB(?, INTERVAL 12 MONTH)
            GROUP BY DATTE, TRAN_TYPE, VCHR_NO ORDER BY DATTE DESC LIMIT 100`, [cust, RV_TYPES, parts().date]),
      ]);
      res.json({
        followups: fu.map((f) => ({ ...f, PROMISE_AMT: f.PROMISE_AMT == null ? null : Number(f.PROMISE_AMT) })),
        receipts: rv.map((r) => ({ ...r, VCHR_NO: String(r.VCHR_NO), AMOUNT: Number(r.AMOUNT) })),
      });
    } catch (e) { fail(res, "coll/log:", e); }
  });

  router.post("/coll/followup", async (req, res) => {
    try {
      const b = req.body || {};
      const mode = String(b.MODE || "").toUpperCase(), outcome = String(b.OUTCOME || "").toUpperCase();
      if (!b.CUST_CODE) return res.status(400).json({ message: "Customer is missing." });
      if (!MODES.includes(mode)) return res.status(400).json({ message: "Pick how you contacted the customer." });
      if (!OUTCOMES.includes(outcome)) return res.status(400).json({ message: "Pick the outcome." });
      const isProm = outcome === "PROMISE";
      const pAmt = r2(b.PROMISE_AMT);
      if (isProm && (!/^\d{4}-\d{2}-\d{2}$/.test(b.PROMISE_DATE || "") || !(pAmt > 0)))
        return res.status(400).json({ message: "A promise needs a date and an amount." });
      const next = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(b.NEXT_FU || "") ? (b.NEXT_FU.length === 10 ? `${b.NEXT_FU} 09:00` : b.NEXT_FU) : null;
      const [c] = await q("SELECT * FROM cus_mst WHERE CUST_CODE = ?", [b.CUST_CODE]);
      if (!c) return res.status(400).json({ message: `Customer ${b.CUST_CODE} not found.` });
      const collector = String(c.COLLECTOR || "").trim() || pick(c, SMAN_COLS) || null;

      await q("UPDATE coll_followup SET NEXT_DONE = 'Y' WHERE CUST_CODE = ? AND NEXT_DONE = 'N'", [b.CUST_CODE]);
      if (isProm) await q("UPDATE coll_followup SET PROMISE_STATUS = 'S' WHERE CUST_CODE = ? AND PROMISE_STATUS = 'O'", [b.CUST_CODE]);
      if (outcome === "PAID") await q("UPDATE coll_followup SET PROMISE_STATUS = 'K' WHERE CUST_CODE = ? AND PROMISE_STATUS = 'O'", [b.CUST_CODE]);
      const r = await q(
        `INSERT INTO coll_followup (CUST_CODE, FU_DATE, MODE, CONTACT, OUTCOME, REMARKS, PROMISE_DATE, PROMISE_AMT, PROMISE_STATUS,
                                    NEXT_FU, REMIND_SMAN, COLLECTOR, CREATED_BY)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [b.CUST_CODE, nowStr(), mode, (b.CONTACT || "").slice(0, 80) || null, outcome, (b.REMARKS || "").slice(0, 500) || null,
         isProm ? b.PROMISE_DATE : null, isProm ? pAmt : null, isProm ? "O" : null,
         next, b.REMIND_SMAN === "Y" ? "Y" : "N", collector, userOf(req)]);
      res.json({ FU_ID: r.insertId, message: "Follow-up saved." });
    } catch (e) { fail(res, "coll/followup:", e); }
  });

  router.post("/coll/assign", async (req, res) => {
    try {
      const codes = Array.isArray(req.body?.codes) ? req.body.codes.filter(Boolean) : [];
      const coll = String(req.body?.collector || "").trim() || null;
      if (!codes.length) return res.status(400).json({ message: "No customers selected." });
      const r = await q(`UPDATE cus_mst SET COLLECTOR = ? WHERE CUST_CODE IN (?)`, [coll, codes]);
      res.json({ message: `${r.affectedRows} customer${r.affectedRows === 1 ? "" : "s"} ${coll ? `assigned to ${coll}` : "set back to their salesman"}.` });
    } catch (e) { fail(res, "coll/assign:", e); }
  });

  router.get("/coll/alarms", async (req, res) => {
    try {
      const me = await myCollector(req);
      const want = String(req.query.collector || "").trim() || me.collector || "ALL";
      const w = await buildWorklist();
      const mine = forCollector(w.rows, want);
      const items = [];
      const nowHm = parts().hm;
      for (const r of (me.manager ? w.rows : [])) if (r.escalated && r.ESCALATED_ON && daysBetween(r.ESCALATED_ON, w.today) <= 7)
        items.push({ kind: "ESC", cust: r.CUST_CODE, name: r.CUST_NAME, text: `Escalated ${dmy(r.ESCALATED_ON)} — ${money(r.BALANCE)} outstanding` });
      for (const r of mine) {
        if (r.broken) items.push({ kind: "BROKEN", cust: r.CUST_CODE, name: r.CUST_NAME, text: `Promise broken (${r.BROKEN_N}× in 90 days)` });
        if (r.promiseDue) items.push({ kind: "PROMISE", cust: r.CUST_CODE, name: r.CUST_NAME, text: `Promised ${money(r.PROMISE_AMT)} for ${dmy(r.PROMISE_DATE)}` });
        if (r.dueToday) items.push({ kind: "DUE", cust: r.CUST_CODE, name: r.CUST_NAME, at: r.NEXT_FU,
          text: `Follow-up ${r.NEXT_FU.slice(0, 10) < w.today ? `overdue since ${dmy(r.NEXT_FU)}` : `today ${r.NEXT_FU.slice(11)}`}`,
          now: r.NEXT_FU.slice(0, 10) === w.today && r.NEXT_FU.slice(11) <= nowHm });
        if (r.noContact && !r.dueToday && !r.promiseDue && !r.broken) items.push({ kind: "NOCONTACT", cust: r.CUST_CODE, name: r.CUST_NAME,
          text: `No contact ${r.SINCE_DAYS == null ? "yet" : `for ${r.SINCE_DAYS} days`} · ${money(r.OLD90)} over 90 days` });
      }
      res.json({ today: w.today, collector: want, count: items.length, items });
    } catch (e) { fail(res, "coll/alarms:", e); }
  });

  router.get("/coll/collectors", async (_req, res) => {
    try { res.json(await getCollectors()); } catch (e) { fail(res, "coll/collectors:", e); }
  });
  router.post("/coll/collectors", async (req, res) => {
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      for (const r of rows) {
        const code = String(r.COLLECTOR || "").trim().toUpperCase();
        if (!code) continue;
        if (r._delete) { await q("DELETE FROM coll_collector WHERE COLLECTOR = ?", [code]); continue; }
        await q(`INSERT INTO coll_collector (COLLECTOR, COLL_NAME, EMAIL, USER_NAME, IS_MANAGER, ACTIVE) VALUES (?,?,?,?,?,?)
                 ON DUPLICATE KEY UPDATE COLL_NAME = VALUES(COLL_NAME), EMAIL = VALUES(EMAIL), USER_NAME = VALUES(USER_NAME),
                                         IS_MANAGER = VALUES(IS_MANAGER), ACTIVE = VALUES(ACTIVE)`,
          [code, String(r.COLL_NAME || code).slice(0, 60), r.EMAIL || null, r.USER_NAME || null,
           r.IS_MANAGER === "Y" ? "Y" : "N", r.ACTIVE === "N" ? "N" : "Y"]);
      }
      res.json({ message: "Collectors saved." });
    } catch (e) { fail(res, "coll/collectors save:", e); }
  });
  router.post("/coll/collectors/add-salesmen", async (_req, res) => {
    try {
      const cus = await q("SELECT * FROM cus_mst");
      const codes = [...new Set(cus.map((c) => pick(c, SMAN_COLS)).filter(Boolean))];
      let n = 0;
      for (const s of codes) { const r = await q("INSERT IGNORE INTO coll_collector (COLLECTOR, COLL_NAME) VALUES (?, ?)", [s, s]); n += r.affectedRows; }
      res.json({ message: codes.length ? `${n} salesman code${n === 1 ? "" : "s"} added. Fill in their names and emails.` : "No salesman column found on cus_mst." });
    } catch (e) { fail(res, "coll/add-salesmen:", e); }
  });

  /* ERP users for the Login user list — column names picked from what the users table has */
  router.get("/coll/users", async (_req, res) => {
    try {
      const rows = await q("SELECT * FROM users");
      const out = rows.map((u) => ({
        USER_NAME: pick(u, ["USERNAME", "USER_NAME", "LOGIN", "LOGIN_NAME", "USER_ID", "USERID"]),
        FULL_NAME: pick(u, ["FULL_NAME", "FULLNAME", "DISPLAY_NAME", "NAME", "EMP_NAME"]),
        EMAIL: pick(u, ["EMAIL", "E_MAIL", "EMAIL_ID"]),
        ACTIVE: pick(u, ["IS_ACTIVE", "ACTIVE", "STATUS"]),
      })).filter((u) => u.USER_NAME).sort((a, b) => a.USER_NAME.localeCompare(b.USER_NAME));
      res.json(out);
    } catch (e) { fail(res, "coll/users:", e); }
  });

  router.get("/coll/rules", async (_req, res) => {
    try { res.json(await getRules()); } catch (e) { fail(res, "coll/rules:", e); }
  });
  router.post("/coll/rules", async (req, res) => {
    try {
      const b = req.body || {};
      const int = (v, d, lo = 0, hi = 999) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
      const time = /^\d{2}:\d{2}$/.test(b.DAILY_TIME || "") ? b.DAILY_TIME : "08:00";
      const days = String(b.DAILY_DAYS ?? "0,1,2,3,4,5").split(",").map((x) => parseInt(x, 10)).filter((x) => x >= 0 && x <= 6).join(",");
      await q(`UPDATE coll_rules SET REMIND_BEFORE=?, GRACE_DAYS=?, NOCONTACT_DAYS=?, NOCONTACT_AGE=?, ESC_BROKEN=?, ESC_AGE=?,
                 ESC_NOCONTACT=?, MANAGER=?, DAILY_TIME=?, DAILY_DAYS=?, DAILY_ON=?, ESC_MAIL_ON=? WHERE ID = 1`,
        [int(b.REMIND_BEFORE, 0, 0, 30), int(b.GRACE_DAYS, 2, 0, 30), int(b.NOCONTACT_DAYS, 14, 1), int(b.NOCONTACT_AGE, 90, 1),
         int(b.ESC_BROKEN, 2, 1, 20), int(b.ESC_AGE, 120, 1), int(b.ESC_NOCONTACT, 7, 1), b.MANAGER || null, time, days,
         b.DAILY_ON === "N" ? "N" : "Y", b.ESC_MAIL_ON === "N" ? "N" : "Y"]);
      res.json({ message: "Rules saved." });
    } catch (e) { fail(res, "coll/rules save:", e); }
  });

  router.get("/coll/mail", async (_req, res) => {
    try {
      const [s] = await q("SELECT SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, MAIL_FROM, (SMTP_PASS IS NOT NULL AND SMTP_PASS <> '') AS HAS_PASS FROM mail_settings WHERE ID = 1");
      res.json({ ...(s || {}), HAS_PASS: !!s?.HAS_PASS });
    } catch (e) { fail(res, "coll/mail:", e); }
  });
  router.post("/coll/mail", async (req, res) => {
    try {
      const b = req.body || {};
      await q(`UPDATE mail_settings SET SMTP_HOST=?, SMTP_PORT=?, SMTP_SECURE=?, SMTP_USER=?, MAIL_FROM=?
                 ${b.SMTP_PASS ? ", SMTP_PASS = ?" : ""} WHERE ID = 1`,
        [b.SMTP_HOST || null, parseInt(b.SMTP_PORT, 10) || 587, b.SMTP_SECURE === "Y" ? "Y" : "N", b.SMTP_USER || null, b.MAIL_FROM || null,
         ...(b.SMTP_PASS ? [b.SMTP_PASS] : [])]);
      mailer.forget();
      res.json({ message: "Mail settings saved." });
    } catch (e) { fail(res, "coll/mail save:", e); }
  });
  router.post("/coll/mail/test", async (req, res) => {
    try {
      await mailer.send({ to: req.body?.to, subject: "Telltron ERP — test email",
        html: `<p style="font-family:Arial">This is a test email from Telltron ERP. Mail settings are working.</p>` });
      res.json({ message: `Test email sent to ${req.body?.to}.` });
    } catch (e) { res.status(400).json({ message: e.message }); }
  });

  router.post("/coll/run-now", async (req, res) => {
    try {
      const p = await evalPromises();
      const e = await runEscalation();
      lastEsc = Date.now();
      const d = req.body?.daily ? await sendDaily(true) : 0;
      res.json({ message: `Promises kept ${p.kept}, broken ${p.broken}; escalated ${e}${req.body?.daily ? `; daily emails sent ${d}` : ""}.` });
    } catch (err) { fail(res, "coll/run-now:", err); }
  });

  return router;
};
