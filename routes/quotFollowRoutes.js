// routes/quotFollowRoutes.js
// ─────────────────────────────────────────────────────────────────────────────
// Quotation Follow-up.                                              26-Dec-2026
// Needs sql/quot_followup.sql. Only reads quot_hdr, quot_item, job_card, cus_mst, eng_mst.
//
//   GET  /api/quotfollow/list                 open and lost quotations of this login, with settings
//   GET  /api/quotfollow/one?base=            one quotation with all its follow-ups
//   POST /api/quotfollow/save                 a new follow-up
//   POST /api/quotfollow/delete { no }        the last follow-up: who entered it, same day; or admin
//   GET  /api/quotfollow/setup                POST: admin only
//
// A quotation is followed up once, by its latest revision. State comes from the data:
//   Won   a job (not cancelled) has any of its revisions in QUOT_REF
//   Lost  the last follow-up says Lost, and no newer revision was made after it
//   Open  everything else, dated from the start date in the settings
//
// Register in HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/quotFollowRoutes")(connection));
// ─────────────────────────────────────────────────────────────────────────────
const express = require("express");

const s = (v) => String(v ?? "").trim();
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const plain = (v) => s(v).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const baseOf = (no) => { const b = s(no).split("/")[0].trim(); return /^\d+$/.test(b) ? b.padStart(10, "0") : b; };
const asStored = (l) => l.flatMap((b) => [b, b.replace(/^0+(?=\d)/, "")]);              // numbers saved without the leading zeros too
const revOf = (no) => { const r = s(no).split("/")[1]; return r ? parseInt(r, 10) || 0 : 0; };
const who = (req) => s(req.user?.username || req.user?.userName || req.user?.id || "unknown").slice(0, 30);
const isAdmin = (req) => s(req.user?.role || req.user?.ROLE || req.user?.role_name).toLowerCase() === "admin";
const D = (c) => `DATE_FORMAT(${c}, '%Y-%m-%d')`;
const MODES = ["Phone", "WhatsApp", "E-mail", "Visit"];
const USD = 3.6725;

class UserError extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const q = async (c, sql, par) => (await c.query(sql, par))[0];

  const run = (where, fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ message: e.message });
      console.error(`[quotfollow] ${where}`, e.code || "", e.sqlMessage || e.message);
      res.status(500).json({ message: e.code === "ER_NO_SUCH_TABLE" && /quot_f/.test(e.sqlMessage || "") ? "The follow-up tables are missing. Run quot_followup.sql" : "Server error. Please try again" });
    }
  };
  async function inTx(fn) {                                   // MAX + 1; a clash is tried again
    for (let i = 0; ; i++) {
      const c = await db.getConnection();
      try { await c.beginTransaction(); const out = await fn(c); await c.commit(); return out; } catch (e) {
        await c.rollback().catch(() => {});
        if (i < 4 && ["ER_DUP_ENTRY", "ER_LOCK_DEADLOCK"].includes(e.code)) continue;
        throw e;
      } finally { c.release(); }
    }
  }

  async function settings() {
    const l = await q(db, "SELECT SET_TYPE, SET_VAL FROM quot_fu_set ORDER BY SORT_ORD, SET_VAL");
    const one = (t, d) => l.find((r) => r.SET_TYPE === t)?.SET_VAL ?? d;
    return { start: one("START", "2026-10-01"), first: Number(one("FIRST", 3)), close: Number(one("CLOSE", 60)), reasons: l.filter((r) => r.SET_TYPE === "REASON").map((r) => r.SET_VAL) };
  }
  // null = all quotations, else the salesman codes of this login
  async function scope(req) {
    if (isAdmin(req)) return null;
    const me = who(req).toLowerCase();
    const l = (await q(db, "SELECT LOGIN_USER, ENG_CODE FROM quot_fu_user")).filter((r) => s(r.LOGIN_USER).toLowerCase() === me).map((r) => s(r.ENG_CODE));
    return l.includes("*") ? null : l;
  }

  const fuCols = `FU_NO AS no, ${D("FU_DATE")} AS date, QUOT_BASE, QUOT_NO AS quotNo, FU_MODE AS mode, IFNULL(SPOKE_TO, '') AS spoke, SAID AS said, RESULT AS result,
    ${D("NEXT_DATE")} AS next, IFNULL(CHANCE, '') AS chance, IFNULL(EXP_MONTH, '') AS month, IFNULL(LOST_REASON, '') AS reason, IFNULL(LOST_TO, '') AS lostTo, CREATED_BY AS user`;

  // every quotation from the start date (or already followed up), latest revision only
  async function quotations(req, onlyBase) {
    const set = await settings(), mine = await scope(req), today = todayIso();
    const fu = new Map();
    (await q(db, `SELECT ${fuCols} FROM quot_followup ${onlyBase ? "WHERE QUOT_BASE = ?" : ""} ORDER BY srno_row_id`, [onlyBase]))
      .forEach(({ QUOT_BASE, ...r }) => { if (!fu.has(QUOT_BASE)) fu.set(QUOT_BASE, []); fu.get(QUOT_BASE).push(r); });
    const cols = `SELECT QUOT_NO, ${D("QUOT_DATE")} AS QD, CUST_CODE, PROJECT_NAME, SUBJECT, ATTN, TEL_NO, ENGG_CODE, AMOUNT, CURR_CODE, CANCELLED FROM quot_hdr`;
    const raw = onlyBase ? await q(db, `${cols} WHERE SUBSTRING_INDEX(QUOT_NO, '/', 1) IN (?)`, [asStored([onlyBase])])
      : await q(db, `${cols} WHERE QUOT_DATE >= ? ${fu.size ? "OR SUBSTRING_INDEX(QUOT_NO, '/', 1) IN (?)" : ""}`, [set.start, asStored([...fu.keys()])]);
    const last = new Map();
    raw.forEach((r) => { const b = baseOf(r.QUOT_NO), o = last.get(b); if (!o || revOf(r.QUOT_NO) > revOf(o.QUOT_NO)) last.set(b, r); });
    let l = [...last.entries()].filter(([, r]) => s(r.CANCELLED).toUpperCase() !== "Y" && r.QD);
    if (mine) l = l.filter(([, r]) => mine.includes(s(r.ENGG_CODE)));
    if (!l.length) return { set, mine, today, rows: [] };

    const jobs = new Map();
    (await q(db, "SELECT JOB_NO, QUOT_REF FROM job_card WHERE QUOT_REF IS NOT NULL AND QUOT_REF <> '' AND IFNULL(CANCEL_IND, 'N') <> 'Y'"))
      .forEach((r) => { const b = baseOf(r.QUOT_REF); jobs.set(b, [...(jobs.get(b) || []), s(r.JOB_NO)]); });
    const names = async (codes, sql) => { const u = [...new Set(codes.map(s).filter(Boolean))]; return new Map(u.length ? (await q(db, sql, [u])).map((r) => [s(r.C), s(r.N)]) : []); };
    const cus = await names(l.map(([, r]) => r.CUST_CODE), "SELECT CUST_CODE AS C, CUST_NAME AS N FROM cus_mst WHERE CUST_CODE IN (?)");
    const eng = await names(l.map(([, r]) => r.ENGG_CODE), "SELECT ENG_CODE AS C, ENG_NAME AS N FROM eng_mst WHERE ENG_CODE IN (?)");
    // old quotations have no AMOUNT in the header: take the lines
    const zero = l.filter(([, r]) => !Number(r.AMOUNT)).map(([, r]) => r.QUOT_NO);
    const sums = new Map(zero.length ? (await q(db, "SELECT QUOT_NO, SUM(IFNULL(QTY, 0) * IFNULL(RATE, 0)) AS A FROM quot_item WHERE QUOT_NO IN (?) GROUP BY QUOT_NO", [zero])
      .catch((e) => { console.error("[quotfollow] line amounts", e.sqlMessage || e.message); return []; })).map((r) => [r.QUOT_NO, Number(r.A) || 0]) : []);

    const rows = l.map(([base, r]) => {
      const log = fu.get(base) || [], f = log[log.length - 1], job = (jobs.get(base) || []).join(", ");
      const amt = Math.round((Number(r.AMOUNT) || sums.get(r.QUOT_NO) || 0) * 100) / 100, usd = /^US/i.test(s(r.CURR_CODE));
      const state = job ? "W" : f?.result === "L" && revOf(f.quotNo) >= revOf(r.QUOT_NO) ? "L" : "O";
      // after a lost quotation is revised, the first follow-up falls due again
      const next = f?.result === "O" ? f.next : addDays(r.QD, set.first);
      return {
        base, quotNo: s(r.QUOT_NO), date: r.QD, cust: cus.get(s(r.CUST_CODE)) || s(r.CUST_CODE), proj: plain(r.PROJECT_NAME) || plain(r.SUBJECT), attn: s(r.ATTN), tel: s(r.TEL_NO),
        man: eng.get(s(r.ENGG_CODE)) || s(r.ENGG_CODE) || "Not entered", amt, cur: usd ? "USD" : "AED", aed: usd ? Math.round(amt * USD * 100) / 100 : amt,
        state, job, n: log.length, last: f?.date || "", next: state === "O" ? next : "", chance: f?.chance || "", month: f?.month || "",
        reason: state === "L" ? f.reason : "", lostTo: state === "L" ? f.lostTo : "", lostOn: state === "L" ? f.date : "",
        toClose: state === "O" && addDays(r.QD, set.close) < today && next <= today,
        ...(onlyBase ? { log: [...log].reverse() } : {}),
      };
    });
    return { set, mine, today, rows };
  }

  router.get("/quotfollow/list", run("list", async (req) => {
    const { set, mine, today, rows } = await quotations(req);
    return {
      today, start: set.start, close: set.close, reasons: set.reasons, admin: isAdmin(req), linked: !mine || mine.length > 0,
      rows: rows.filter((r) => r.state !== "W" && (r.n || r.date >= set.start)).sort((a, b) => (a.next || "9").localeCompare(b.next || "9") || a.base.localeCompare(b.base)),
    };
  }));

  async function one(req, base) {
    const { set, today, rows } = await quotations(req, base);
    if (!rows.length) throw new UserError("This quotation is not found, is cancelled, or belongs to another salesman", 404);
    return { ...rows[0], today, reasons: set.reasons, admin: isAdmin(req), me: who(req) };
  }
  router.get("/quotfollow/one", run("one", (req) => one(req, baseOf(req.query.base))));

  // body: { base, n, mode, spoke, said, result: O|L, next, chance, month, reason, lostTo };  n = follow-ups seen on the screen
  router.post("/quotfollow/save", run("save", async (req) => {
    const b = req.body || {}, base = baseOf(b.base), cur = await one(req, base), lost = b.result === "L";
    const said = s(b.said).slice(0, 500), next = s(b.next), month = s(b.month);
    if (cur.state === "W") throw new UserError(`Job ${cur.job} is already created from this quotation`, 409);
    if (!MODES.includes(b.mode)) throw new UserError("Select how you contacted the customer");
    if (!said) throw new UserError("Enter what the customer said");
    if (lost ? !cur.reasons.includes(s(b.reason)) : !validDate(next)) throw new UserError(lost ? "Select why it is lost" : "Enter the next follow-up date");
    if (!lost && next < cur.today) throw new UserError("The next follow-up date is already over");
    if (!lost && !["H", "M", "L"].includes(b.chance)) throw new UserError("Select the chance of an order");
    if (!lost && month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new UserError("The expected month is not valid");
    await inTx(async (c) => {
      const [k] = await q(c, "SELECT COUNT(*) AS N FROM quot_followup WHERE QUOT_BASE = ? FOR UPDATE", [base]);
      if (Number(k.N) !== Number(b.n)) throw new UserError("Another follow-up was entered for this quotation. Open it again", 409);
      const [m] = await q(c, "SELECT MAX(CAST(SUBSTRING(FU_NO, 4) AS UNSIGNED)) AS N FROM quot_followup");
      await c.query(`INSERT INTO quot_followup (FU_NO, FU_DATE, QUOT_BASE, QUOT_NO, FU_MODE, SPOKE_TO, SAID, RESULT, NEXT_DATE, CHANCE, EXP_MONTH, LOST_REASON, LOST_TO, CREATED_BY)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [`QF-${String(Number(m.N || 0) + 1).padStart(4, "0")}`, cur.today, base, cur.quotNo, b.mode, s(b.spoke).slice(0, 60) || null, said,
        lost ? "L" : "O", lost ? null : next, lost ? null : b.chance, lost ? null : month || null, lost ? s(b.reason) : null, lost ? s(b.lostTo).slice(0, 60) || null : null, who(req)]);
    });
    return one(req, base);
  }));

  router.post("/quotfollow/delete", run("delete", async (req) => {
    const no = s(req.body?.no), [f] = await q(db, "SELECT QUOT_BASE FROM quot_followup WHERE FU_NO = ?", [no]);
    if (!f) throw new UserError("This follow-up is not found", 404);
    const cur = await one(req, f.QUOT_BASE), top = cur.log[0];
    if (top.no !== no) throw new UserError("Only the last follow-up can be deleted");
    if (!isAdmin(req) && (top.user !== who(req) || top.date !== cur.today)) throw new UserError("Only the person who entered it can delete it, on the same day. Ask an admin", 403);
    await db.query("DELETE FROM quot_followup WHERE FU_NO = ?", [no]);
    return one(req, f.QUOT_BASE);
  }));

  router.get("/quotfollow/setup", run("setup", async (req) => {
    const men = await q(db, "SELECT ENG_CODE, ENG_NAME FROM eng_mst"), users = await q(db, "SELECT * FROM users");
    const pick = (u) => { const k = Object.keys(u).find((x) => /^(user_?name|login|login_name)$/i.test(x)); return k ? s(u[k]) : ""; };
    return {
      ...(await settings()), admin: isAdmin(req), men: men.map((r) => ({ code: s(r.ENG_CODE), name: s(r.ENG_NAME) })).filter((r) => r.code).sort((a, b) => a.name.localeCompare(b.name)),
      logins: [...new Set(users.map(pick).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
      links: (await q(db, "SELECT LOGIN_USER AS login, ENG_CODE AS code FROM quot_fu_user ORDER BY LOGIN_USER, ENG_CODE")),
    };
  }));
  router.post("/quotfollow/setup", run("setup save", async (req) => {
    if (!isAdmin(req)) throw new UserError("Only an admin can change the settings", 403);
    const b = req.body || {}, first = Number(b.first), close = Number(b.close);
    if (!validDate(s(b.start))) throw new UserError("The start date is not valid");
    if (!(Number.isInteger(first) && first >= 0 && first <= 60)) throw new UserError("First follow-up: enter 0 to 60 days");
    if (!(Number.isInteger(close) && close >= 1 && close <= 999)) throw new UserError("To be closed: enter 1 to 999 days");
    const uniq = (l) => { const m = new Map(); l.forEach((x) => { if (x && !m.has(x.toLowerCase())) m.set(x.toLowerCase(), x); }); return [...m.values()]; };
    const reasons = uniq((Array.isArray(b.reasons) ? b.reasons : []).map((x) => s(x).slice(0, 40)));
    if (!reasons.length) throw new UserError("Keep at least one reason");
    const links = uniq((Array.isArray(b.links) ? b.links : []).map((x) => (s(x.login) && s(x.code) ? `${s(x.login)}\t${s(x.code)}` : ""))).map((x) => x.split("\t"));
    await inTx(async (c) => {
      await c.query("DELETE FROM quot_fu_set");
      await c.query("INSERT INTO quot_fu_set (SET_TYPE, SET_VAL, SORT_ORD) VALUES ?", [[["START", s(b.start), 0], ["FIRST", String(first), 0], ["CLOSE", String(close), 0], ...reasons.map((r, i) => ["REASON", r, (i + 1) * 10])]]);
      await c.query("DELETE FROM quot_fu_user");
      if (links.length) await c.query("INSERT INTO quot_fu_user (LOGIN_USER, ENG_CODE) VALUES ?", [links]);
    });
    return { ok: true };
  }));

  return router;
};
