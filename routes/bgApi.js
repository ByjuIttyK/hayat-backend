/* ══════════════════════════════════════════════════════════════════
   Bank Guarantee register — backend
   Register in HayatDb.js:
     app.use("/api", require("./routes/bgApi")(connection));
   Needs: sql/bg_tables.sql run once; lib/mailer.js (from Collection Follow-up) for the daily email.

   GET  /api/bg/list?status=OPEN|CLOSED|ALL      BGs with bank/customer names and flags
   GET  /api/bg/:id                               one BG + history
   POST /api/bg/save                              new (BG_ID empty) or edit
   POST /api/bg/:id/action  {ACTION, H_DATE, NEW_EXPIRY, NEW_AMT, CHARGES, BANK_BG_NO, ISSUE_DATE, REMARKS}
        ACTION: ISSUE | EXTEND | AMEND | RELEASE | ENCASH | CANCEL | NOTE
   GET  /api/bg/position                          per bank: limit, open BGs, margin, charges this year
   GET/POST /api/bg/banks                         banks used for BGs (code = G/L bank account) + BG limit
   GET  /api/bg/accounts?q=                       G/L accounts for picking a bank
   GET  /api/bg/customers                         customer list for the beneficiary
   GET  /api/bg/alarms                            expiring / expired / release due (for the bell)
   GET/POST /api/bg/settings                      alert days, daily email on/off, recipients

   STATUS: R requested, I issued (open), X released, E encashed, C cancelled
   Daily email (once a day after 08:00 UAE): BGs expiring within ALERT_DAYS, expired, release due.
   Set BG_SCHEDULER=off on all but one API process.
══════════════════════════════════════════════════════════════════ */
const express = require("express");

const TZ = process.env.COLL_TZ || "Asia/Dubai";
const APP_URL = (process.env.APP_URL || "https://hayaterp.cloud").replace(/\/$/, "");
const TYPES = { TND: "Tender / Bid bond", ADV: "Advance payment", PRF: "Performance", RET: "Retention", OTH: "Other" };
const ACTIONS = ["ISSUE", "EXTEND", "AMEND", "RELEASE", "ENCASH", "CANCEL", "NOTE"];

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const hourNow = () => Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hour12: false }).format(new Date()));
const isoOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const num = (v) => (v === "" || v == null || !isFinite(Number(v)) ? null : Number(v));
const money = (v) => r2(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const D = (c) => `DATE_FORMAT(${c},'%Y-%m-%d')`;
const LIST_SQL = `
  SELECT m.BG_ID, m.OUR_REF, m.BG_TYPE, m.BANK_CODE, b.BANK_NAME, m.BANK_BG_NO, m.CUST_CODE,
         COALESCE(c.CUST_NAME, m.BENEF_NAME) AS BENEFICIARY, m.BENEF_NAME, m.JOB_NO, m.QUOT_NO,
         m.CONTRACT_VAL, m.BG_PCT, m.AMOUNT, m.CUR_CODE, ${D("m.ISSUE_DATE")} AS ISSUE_DATE, ${D("m.EXPIRY_DATE")} AS EXPIRY_DATE,
         m.CLAIM_DAYS, m.MARGIN_PCT, m.MARGIN_AMT, m.COMM_PCT, m.CHARGES, ${D("m.REL_EXPECTED")} AS REL_EXPECTED,
         m.ORIGINAL_WITH, m.STATUS, ${D("m.CLOSED_ON")} AS CLOSED_ON, m.REMARKS, m.CREATED_BY,
         (SELECT COUNT(*) FROM bg_hist h WHERE h.BG_ID = m.BG_ID AND h.ACTION = 'EXTEND') AS EXT_N
    FROM bg_mst m
    LEFT JOIN bg_bank b ON b.BANK_CODE = m.BANK_CODE
    LEFT JOIN cus_mst c ON c.CUST_CODE = m.CUST_CODE`;

module.exports = function (connection) {
  const router = express.Router();
  const q = (sql, p = []) => new Promise((ok, ko) => connection.query(sql, p, (e, r) => (e ? ko(e) : ok(r))));
  const userOf = (req) => req.user?.username || req.user?.user_name || req.user?.USER_NAME || null;
  const fail = (res, where, err) => { console.error(where, err); res.status(500).json({ message: err.sqlMessage || err.message }); };
  let mailer = null;
  try { mailer = require("../lib/mailer")(connection); } catch { mailer = null; }

  const settings = async () => (await q(`SELECT ID, ALERT_DAYS, MAIL_ON, MAIL_TO, ${D("LAST_MAIL")} AS LAST_MAIL FROM bg_settings WHERE ID = 1`))[0]
    || { ALERT_DAYS: 30, MAIL_ON: "Y" };

  const shape = (r, t, alertDays) => {
    const open = r.STATUS === "I";
    const left = r.EXPIRY_DATE ? daysBetween(t, r.EXPIRY_DATE) : null;
    return {
      ...r,
      TYPE_NAME: TYPES[r.BG_TYPE] || r.BG_TYPE,
      CONTRACT_VAL: r.CONTRACT_VAL == null ? null : Number(r.CONTRACT_VAL), BG_PCT: r.BG_PCT == null ? null : Number(r.BG_PCT),
      AMOUNT: Number(r.AMOUNT), MARGIN_PCT: r.MARGIN_PCT == null ? null : Number(r.MARGIN_PCT), MARGIN_AMT: Number(r.MARGIN_AMT),
      COMM_PCT: r.COMM_PCT == null ? null : Number(r.COMM_PCT), CHARGES: Number(r.CHARGES), EXT_N: Number(r.EXT_N || 0),
      DAYS_LEFT: open ? left : null,
      expired: open && left != null && left < 0,
      expiring: open && left != null && left >= 0 && left <= alertDays,
      releaseDue: open && !!r.REL_EXPECTED && r.REL_EXPECTED <= t,
      // claim period over: the customer can no longer claim — ask for the original back / release
      claimOver: open && left != null && left < 0 && -left > Number(r.CLAIM_DAYS || 0),
    };
  };

  async function list(status = "OPEN") {
    const s = await settings();
    const where = status === "ALL" ? "" : status === "CLOSED" ? "WHERE m.STATUS IN ('X','E','C')" : "WHERE m.STATUS IN ('R','I')";
    const rows = await q(`${LIST_SQL} ${where} ORDER BY m.STATUS = 'I' DESC, m.EXPIRY_DATE IS NULL, m.EXPIRY_DATE, m.BG_ID DESC`);
    const t = today();
    return rows.map((r) => shape(r, t, Number(s.ALERT_DAYS || 30)));
  }

  const hist = (bgId, action, f, user) => q(
    `INSERT INTO bg_hist (BG_ID, H_DATE, ACTION, OLD_EXPIRY, NEW_EXPIRY, OLD_AMT, NEW_AMT, CHARGES, REMARKS, CREATED_BY, CREATED_ON)
     VALUES (?,?,?,?,?,?,?,?,?,?,NOW())`,
    [bgId, f.H_DATE || today(), action, f.OLD_EXPIRY || null, f.NEW_EXPIRY || null, f.OLD_AMT ?? null, f.NEW_AMT ?? null,
     f.CHARGES ?? null, (f.REMARKS || "").slice(0, 500) || null, user]);

  /* ── list / one ── */
  router.get("/bg/list", async (req, res) => {
    try { res.json({ today: today(), rows: await list(String(req.query.status || "OPEN").toUpperCase()) }); }
    catch (e) { fail(res, "bg/list:", e); }
  });

  router.get("/bg/:id", async (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next();
    try {
      const s = await settings();
      const [m] = await q(`${LIST_SQL} WHERE m.BG_ID = ?`, [req.params.id]);
      if (!m) return res.status(404).json({ message: "BG not found." });
      const h = await q(
        `SELECT HIST_ID, ${D("H_DATE")} AS H_DATE, ACTION, ${D("OLD_EXPIRY")} AS OLD_EXPIRY, ${D("NEW_EXPIRY")} AS NEW_EXPIRY,
                OLD_AMT, NEW_AMT, CHARGES, REMARKS, CREATED_BY
           FROM bg_hist WHERE BG_ID = ? ORDER BY H_DATE DESC, HIST_ID DESC`, [req.params.id]);
      res.json({ bg: shape(m, today(), Number(s.ALERT_DAYS || 30)),
        hist: h.map((x) => ({ ...x, OLD_AMT: x.OLD_AMT == null ? null : Number(x.OLD_AMT), NEW_AMT: x.NEW_AMT == null ? null : Number(x.NEW_AMT),
          CHARGES: x.CHARGES == null ? null : Number(x.CHARGES) })) });
    } catch (e) { fail(res, "bg/get:", e); }
  });

  /* ── save (new / edit) ── */
  router.post("/bg/save", async (req, res) => {
    try {
      const b = req.body || {};
      const user = userOf(req);
      if (!TYPES[b.BG_TYPE]) return res.status(400).json({ message: "Pick the BG type." });
      if (!b.BANK_CODE) return res.status(400).json({ message: "Pick the issuing bank." });
      if (!b.CUST_CODE && !String(b.BENEF_NAME || "").trim()) return res.status(400).json({ message: "Enter the beneficiary (customer)." });
      const amt = r2(b.AMOUNT);
      if (!(amt > 0)) return res.status(400).json({ message: "Enter the BG amount." });
      for (const k of ["ISSUE_DATE", "EXPIRY_DATE", "REL_EXPECTED"]) if (b[k] && !isoOk(b[k])) return res.status(400).json({ message: `${k} is not a valid date.` });
      if (b.ISSUE_DATE && b.EXPIRY_DATE && b.EXPIRY_DATE < b.ISSUE_DATE) return res.status(400).json({ message: "Expiry date is before the issue date." });

      const vals = [b.BG_TYPE, b.BANK_CODE, (b.BANK_BG_NO || "").trim() || null, b.CUST_CODE || null, (b.BENEF_NAME || "").trim() || null,
        (b.JOB_NO || "").trim() || null, (b.QUOT_NO || "").trim() || null, num(b.CONTRACT_VAL), num(b.BG_PCT), amt, b.CUR_CODE || "AED",
        b.ISSUE_DATE || null, b.EXPIRY_DATE || null, parseInt(b.CLAIM_DAYS, 10) || 0, num(b.MARGIN_PCT), r2(b.MARGIN_AMT),
        num(b.COMM_PCT), r2(b.CHARGES), b.REL_EXPECTED || null, (b.ORIGINAL_WITH || "").trim() || null, (b.REMARKS || "").slice(0, 500) || null];

      if (b.BG_ID) {
        const [cur] = await q("SELECT STATUS FROM bg_mst WHERE BG_ID = ?", [b.BG_ID]);
        if (!cur) return res.status(404).json({ message: "BG not found." });
        if (!["R", "I"].includes(cur.STATUS)) return res.status(400).json({ message: "A released, encashed or cancelled BG can't be changed." });
        // R → I when the bank's number and issue date arrive
        const status = cur.STATUS === "R" && b.BANK_BG_NO && b.ISSUE_DATE ? "I" : cur.STATUS;
        await q(`UPDATE bg_mst SET BG_TYPE=?, BANK_CODE=?, BANK_BG_NO=?, CUST_CODE=?, BENEF_NAME=?, JOB_NO=?, QUOT_NO=?, CONTRACT_VAL=?, BG_PCT=?,
                   AMOUNT=?, CUR_CODE=?, ISSUE_DATE=?, EXPIRY_DATE=?, CLAIM_DAYS=?, MARGIN_PCT=?, MARGIN_AMT=?, COMM_PCT=?, CHARGES=?,
                   REL_EXPECTED=?, ORIGINAL_WITH=?, REMARKS=?, STATUS=?, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW() WHERE BG_ID=?`,
          [...vals, status, user, b.BG_ID]);
        if (status !== cur.STATUS) await hist(b.BG_ID, "ISSUE", { H_DATE: b.ISSUE_DATE, NEW_EXPIRY: b.EXPIRY_DATE, NEW_AMT: amt, REMARKS: `Issued — bank BG no ${b.BANK_BG_NO}` }, user);
        return res.json({ BG_ID: Number(b.BG_ID), message: "BG saved." });
      }

      const year = (b.ISSUE_DATE || today()).slice(0, 4);
      const issued = !!(b.BANK_BG_NO && b.ISSUE_DATE);
      for (let attempt = 0; attempt < 3; attempt++) {
        const [mx] = await q("SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(OUR_REF, '/', -1) AS UNSIGNED)), 0) + 1 AS N FROM bg_mst WHERE OUR_REF LIKE ?", [`BG/${year}/%`]);
        const ref = `BG/${year}/${String(mx.N).padStart(3, "0")}`;
        try {
          const r = await q(`INSERT INTO bg_mst (OUR_REF, BG_TYPE, BANK_CODE, BANK_BG_NO, CUST_CODE, BENEF_NAME, JOB_NO, QUOT_NO, CONTRACT_VAL, BG_PCT,
                               AMOUNT, CUR_CODE, ISSUE_DATE, EXPIRY_DATE, CLAIM_DAYS, MARGIN_PCT, MARGIN_AMT, COMM_PCT, CHARGES,
                               REL_EXPECTED, ORIGINAL_WITH, REMARKS, STATUS, CREATED_BY, CREATED_ON)
                             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NOW())`,
            [ref, ...vals, issued ? "I" : "R", user]);
          await hist(r.insertId, "REQUEST", { REMARKS: `${TYPES[b.BG_TYPE]} for ${money(amt)} requested` }, user);
          if (issued) await hist(r.insertId, "ISSUE", { H_DATE: b.ISSUE_DATE, NEW_EXPIRY: b.EXPIRY_DATE, NEW_AMT: amt, CHARGES: r2(b.CHARGES) || null, REMARKS: `Issued — bank BG no ${b.BANK_BG_NO}` }, user);
          return res.json({ BG_ID: r.insertId, OUR_REF: ref, message: `BG ${ref} saved.` });
        } catch (e) { if (e.code !== "ER_DUP_ENTRY" || attempt === 2) throw e; }
      }
    } catch (e) { fail(res, "bg/save:", e); }
  });

  /* ── actions ── */
  router.post("/bg/:id/action", async (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next();
    try {
      const id = Number(req.params.id);
      const b = req.body || {};
      const act = String(b.ACTION || "").toUpperCase();
      const user = userOf(req);
      if (!ACTIONS.includes(act)) return res.status(400).json({ message: "Unknown action." });
      const [m] = await q(`SELECT STATUS, AMOUNT, ${D("EXPIRY_DATE")} AS EXPIRY_DATE, CHARGES FROM bg_mst WHERE BG_ID = ?`, [id]);
      if (!m) return res.status(404).json({ message: "BG not found." });
      const open = m.STATUS === "I", req_ = m.STATUS === "R";
      const hd = isoOk(b.H_DATE) ? b.H_DATE : today();
      const charges = r2(b.CHARGES) || null;

      if (act === "NOTE") {
        if (!String(b.REMARKS || "").trim()) return res.status(400).json({ message: "Type the note." });
        await hist(id, "NOTE", { H_DATE: hd, REMARKS: b.REMARKS }, user);
        return res.json({ message: "Note added." });
      }
      if (act === "ISSUE") {
        if (!req_) return res.status(400).json({ message: "Only a requested BG can be marked issued." });
        if (!b.BANK_BG_NO || !isoOk(b.ISSUE_DATE)) return res.status(400).json({ message: "Enter the bank's BG number and issue date." });
        await q(`UPDATE bg_mst SET STATUS='I', BANK_BG_NO=?, ISSUE_DATE=?, EXPIRY_DATE=COALESCE(?, EXPIRY_DATE), CHARGES=CHARGES+?,
                   LAST_EDITED_BY=?, LAST_EDITED_ON=NOW() WHERE BG_ID=?`,
          [b.BANK_BG_NO, b.ISSUE_DATE, isoOk(b.NEW_EXPIRY) ? b.NEW_EXPIRY : null, charges || 0, user, id]);
        await hist(id, "ISSUE", { H_DATE: b.ISSUE_DATE, NEW_EXPIRY: b.NEW_EXPIRY || m.EXPIRY_DATE, NEW_AMT: Number(m.AMOUNT), CHARGES: charges, REMARKS: b.REMARKS || `Issued — bank BG no ${b.BANK_BG_NO}` }, user);
        return res.json({ message: "BG marked issued." });
      }
      if (!open && act !== "CANCEL") return res.status(400).json({ message: "This action needs an issued (open) BG." });
      if (act === "CANCEL" && !(req_ || open)) return res.status(400).json({ message: "This BG is already closed." });

      if (act === "EXTEND") {
        if (!isoOk(b.NEW_EXPIRY)) return res.status(400).json({ message: "Enter the new expiry date." });
        if (m.EXPIRY_DATE && b.NEW_EXPIRY <= m.EXPIRY_DATE) return res.status(400).json({ message: "The new expiry must be after the current one." });
        await q("UPDATE bg_mst SET EXPIRY_DATE=?, CHARGES=CHARGES+?, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW() WHERE BG_ID=?", [b.NEW_EXPIRY, charges || 0, user, id]);
        await hist(id, "EXTEND", { H_DATE: hd, OLD_EXPIRY: m.EXPIRY_DATE, NEW_EXPIRY: b.NEW_EXPIRY, CHARGES: charges, REMARKS: b.REMARKS }, user);
        return res.json({ message: `Extended to ${dmy(b.NEW_EXPIRY)}.` });
      }
      if (act === "AMEND") {
        const na = r2(b.NEW_AMT);
        if (!(na > 0)) return res.status(400).json({ message: "Enter the new BG amount." });
        await q(`UPDATE bg_mst SET AMOUNT=?, EXPIRY_DATE=COALESCE(?, EXPIRY_DATE), CHARGES=CHARGES+?, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW() WHERE BG_ID=?`,
          [na, isoOk(b.NEW_EXPIRY) ? b.NEW_EXPIRY : null, charges || 0, user, id]);
        await hist(id, "AMEND", { H_DATE: hd, OLD_AMT: Number(m.AMOUNT), NEW_AMT: na, OLD_EXPIRY: isoOk(b.NEW_EXPIRY) ? m.EXPIRY_DATE : null,
          NEW_EXPIRY: isoOk(b.NEW_EXPIRY) ? b.NEW_EXPIRY : null, CHARGES: charges, REMARKS: b.REMARKS }, user);
        return res.json({ message: `Amount changed to ${money(na)}.` });
      }
      const to = { RELEASE: "X", ENCASH: "E", CANCEL: "C" }[act];
      await q("UPDATE bg_mst SET STATUS=?, CLOSED_ON=?, CHARGES=CHARGES+?, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW() WHERE BG_ID=?", [to, hd, charges || 0, user, id]);
      await hist(id, act, { H_DATE: hd, CHARGES: charges, NEW_AMT: act === "ENCASH" ? (r2(b.NEW_AMT) || Number(m.AMOUNT)) : null, REMARKS: b.REMARKS }, user);
      return res.json({ message: { RELEASE: "BG released — margin money is free.", ENCASH: "BG recorded as encashed.", CANCEL: "BG cancelled." }[act] });
    } catch (e) { fail(res, "bg/action:", e); }
  });

  /* ── bank position ── */
  router.get("/bg/position", async (_req, res) => {
    try {
      const s = await settings();
      const t = today(), yr = t.slice(0, 4);
      const rows = await q(
        `SELECT b.BANK_CODE, b.BANK_NAME, b.BG_LIMIT,
                COALESCE(SUM(CASE WHEN m.STATUS = 'I' THEN m.AMOUNT END), 0) AS OPEN_AMT,
                COUNT(CASE WHEN m.STATUS = 'I' THEN 1 END) AS OPEN_N,
                COALESCE(SUM(CASE WHEN m.STATUS = 'I' THEN m.MARGIN_AMT END), 0) AS MARGIN,
                COUNT(CASE WHEN m.STATUS = 'I' AND m.EXPIRY_DATE BETWEEN ? AND DATE_ADD(?, INTERVAL ? DAY) THEN 1 END) AS EXPIRING
           FROM bg_bank b LEFT JOIN bg_mst m ON m.BANK_CODE = b.BANK_CODE
          GROUP BY b.BANK_CODE, b.BANK_NAME, b.BG_LIMIT ORDER BY b.BANK_NAME`, [t, t, Number(s.ALERT_DAYS || 30)]);
      const ch = await q(
        `SELECT m.BANK_CODE, COALESCE(SUM(h.CHARGES), 0) AS CH FROM bg_hist h JOIN bg_mst m ON m.BG_ID = h.BG_ID
          WHERE YEAR(h.H_DATE) = ? GROUP BY m.BANK_CODE`, [yr]);
      const chMap = new Map(ch.map((c) => [c.BANK_CODE, Number(c.CH)]));
      res.json(rows.map((r) => ({ ...r, BG_LIMIT: Number(r.BG_LIMIT), OPEN_AMT: Number(r.OPEN_AMT), OPEN_N: Number(r.OPEN_N),
        MARGIN: Number(r.MARGIN), EXPIRING: Number(r.EXPIRING), FREE: r2(Number(r.BG_LIMIT) - Number(r.OPEN_AMT)), CHARGES_YR: chMap.get(r.BANK_CODE) || 0 })));
    } catch (e) { fail(res, "bg/position:", e); }
  });

  /* ── masters ── */
  router.get("/bg/banks", async (_req, res) => {
    try { res.json((await q("SELECT * FROM bg_bank ORDER BY BANK_NAME")).map((b) => ({ ...b, BG_LIMIT: Number(b.BG_LIMIT) }))); }
    catch (e) { fail(res, "bg/banks:", e); }
  });
  router.post("/bg/banks", async (req, res) => {
    try {
      for (const b of Array.isArray(req.body?.rows) ? req.body.rows : []) {
        const code = String(b.BANK_CODE || "").trim();
        if (!code) continue;
        if (b._delete) {
          const [u] = await q("SELECT COUNT(*) AS N FROM bg_mst WHERE BANK_CODE = ?", [code]);
          if (Number(u.N)) return res.status(400).json({ message: `${code} has BGs — it can't be removed.` });
          await q("DELETE FROM bg_bank WHERE BANK_CODE = ?", [code]);
          continue;
        }
        await q(`INSERT INTO bg_bank (BANK_CODE, BANK_NAME, BG_LIMIT, MARGIN_ACC) VALUES (?,?,?,?)
                 ON DUPLICATE KEY UPDATE BANK_NAME=VALUES(BANK_NAME), BG_LIMIT=VALUES(BG_LIMIT), MARGIN_ACC=VALUES(MARGIN_ACC)`,
          [code, String(b.BANK_NAME || code).slice(0, 100), r2(b.BG_LIMIT), (b.MARGIN_ACC || "").trim() || null]);
      }
      res.json({ message: "Banks saved." });
    } catch (e) { fail(res, "bg/banks save:", e); }
  });
  router.get("/bg/accounts", async (req, res) => {
    try {
      const s = `%${String(req.query.q || "").trim()}%`;
      res.json(await q("SELECT ACC_CODE, ACC_HEAD FROM acc_mst WHERE ACC_CODE LIKE ? OR ACC_HEAD LIKE ? ORDER BY ACC_CODE LIMIT 50", [s, s]));
    } catch (e) { fail(res, "bg/accounts:", e); }
  });
  router.get("/bg/customers", async (_req, res) => {
    try { res.json(await q("SELECT CUST_CODE, CUST_NAME FROM cus_mst ORDER BY CUST_NAME")); }
    catch (e) { fail(res, "bg/customers:", e); }
  });
  router.get("/bg/settings", async (_req, res) => {
    try { res.json(await settings()); } catch (e) { fail(res, "bg/settings:", e); }
  });
  router.post("/bg/settings", async (req, res) => {
    try {
      const b = req.body || {};
      await q("UPDATE bg_settings SET ALERT_DAYS=?, MAIL_ON=?, MAIL_TO=? WHERE ID=1",
        [Math.min(365, Math.max(1, parseInt(b.ALERT_DAYS, 10) || 30)), b.MAIL_ON === "N" ? "N" : "Y", (b.MAIL_TO || "").trim() || null]);
      res.json({ message: "Settings saved." });
    } catch (e) { fail(res, "bg/settings save:", e); }
  });

  /* ── alarms (bell) ── */
  const alarmItems = (rows) => {
    const out = [];
    for (const r of rows) {
      if (r.STATUS !== "I") continue;
      const who = `${r.OUR_REF} · ${r.BENEFICIARY || ""}`;
      if (r.expired) out.push({ kind: "BGEXP", id: r.BG_ID, name: who, text: `${r.TYPE_NAME} ${money(r.AMOUNT)} expired ${dmy(r.EXPIRY_DATE)}${r.claimOver ? " — claim period over, get it released" : ""}` });
      else if (r.expiring) out.push({ kind: "BGSOON", id: r.BG_ID, name: who, text: `${r.TYPE_NAME} ${money(r.AMOUNT)} expires in ${r.DAYS_LEFT} day${r.DAYS_LEFT === 1 ? "" : "s"} (${dmy(r.EXPIRY_DATE)})` });
      if (r.releaseDue) out.push({ kind: "BGREL", id: r.BG_ID, name: who, text: `Release expected from ${dmy(r.REL_EXPECTED)} — ask ${r.BENEFICIARY || "the customer"} to return it` });
    }
    return out;
  };
  router.get("/bg/alarms", async (_req, res) => {
    try { const items = alarmItems(await list("OPEN")); res.json({ count: items.length, items }); }
    catch (e) { fail(res, "bg/alarms:", e); }
  });

  /* ── daily email ── */
  async function dailyMail() {
    if (!mailer) return;
    const s = await settings();
    const t = today();
    if (s.MAIL_ON === "N" || s.LAST_MAIL === t || hourNow() < 8) return;
    if (!(await mailer.isReady())) return;
    let to = String(s.MAIL_TO || "").split(/[;,]/).map((x) => x.trim()).filter(Boolean);
    if (!to.length) {
      try { to = (await q("SELECT EMAIL FROM coll_collector WHERE IS_MANAGER = 'Y' AND ACTIVE = 'Y' AND EMAIL IS NOT NULL")).map((x) => x.EMAIL); } catch { to = []; }
    }
    if (!to.length) return;
    await q("UPDATE bg_settings SET LAST_MAIL = ? WHERE ID = 1", [t]);
    const rows = (await list("OPEN")).filter((r) => r.expired || r.expiring || r.releaseDue);
    if (!rows.length) return;
    const html = `<div style="font-family:Arial,sans-serif;font-size:13px;color:#14213d">
      <p>Bank guarantees needing attention (${dmy(t)}):</p>
      <table cellpadding="5" style="border-collapse:collapse;font-size:12px;width:100%">
        <tr style="background:#e8eef6;color:#1f3a60"><th align="left">Ref</th><th align="left">Type</th><th align="left">Beneficiary</th><th align="left">Bank</th><th align="right">Amount</th><th align="left">Expiry</th><th align="left">Why</th></tr>
        ${rows.map((r) => `<tr style="border-bottom:1px solid #e6ebf2"><td>${esc(r.OUR_REF)}</td><td>${esc(r.TYPE_NAME)}</td><td>${esc(r.BENEFICIARY)}</td><td>${esc(r.BANK_NAME || r.BANK_CODE)}</td>
          <td align="right">${money(r.AMOUNT)}</td><td>${dmy(r.EXPIRY_DATE)}</td>
          <td style="color:${r.expired ? "#b91c1c" : "#c2410c"}">${r.expired ? "Expired" : r.expiring ? `Expires in ${r.DAYS_LEFT} days` : ""}${r.releaseDue ? `${r.expired || r.expiring ? "; " : ""}release due` : ""}</td></tr>`).join("")}
      </table>
      <p><a href="${APP_URL}/BgRegister" style="background:#2b5288;color:#fff;padding:8px 14px;border-radius:5px;text-decoration:none">Open the BG register</a></p>
      <p style="color:#5b6576;font-size:11px">Sent by Telltron ERP.</p></div>`;
    try { await mailer.send({ to, subject: `Bank guarantees — ${rows.length} need attention`, html }); }
    catch (e) { console.error("bg daily mail:", e.message); }
  }
  if (process.env.BG_SCHEDULER !== "off") {
    const tick = () => dailyMail().catch((e) => console.error("bg scheduler:", e.sqlMessage || e.message));
    setTimeout(tick, 60000);
    setInterval(tick, 15 * 60000);
  }

  return router;
};
