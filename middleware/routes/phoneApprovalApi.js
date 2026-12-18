// routes/phoneApprovalApi.js — approve Bank PVs from the phone  18-Dec-2026
//
// Page: /approve (components/PhoneApprove.tsx). The rule (which PVs need approval)
// and the rights (who may approve) are those of pvApprovalApi.js.
//
//   GET  /api/phone-approval/pending            PVs waiting, newest first
//   GET  /api/phone-approval/pv/:no             one PV: entry, cheques, invoices, HASH
//   POST /api/phone-approval/unlock             { password } → { key } valid 10 minutes
//   POST /api/phone-approval/approve            { vchrNo, hash, key }
//   POST /api/phone-approval/send-back          { vchrNo, remark }
//   GET  /api/phone-approval/remark/:no         last "sent back" remark (desktop PV screen)
//   POST /api/phone-approval/corrected          { vchrNo } accounts has corrected it
//
// HASH is a fingerprint of everything the approver was shown. Approve works it out
// again with the voucher locked; if accounts changed the PV meanwhile, it is refused.
//
// Needs sql/approval_log.sql. In HayatDb.js, AFTER app.use("/api", authMiddleware):
//   app.use("/api", require("./routes/phoneApprovalApi")(connection));
const express = require("express");
const crypto = require("crypto");
const { canApprove, needingApproval, whoIs } = require("./pvApprovalApi");
let bcrypt;
try { bcrypt = require("bcrypt"); } catch { bcrypt = require("bcryptjs"); }

// ── Settings ────────────────────────────────────────────────────────────────
const PENDING_FROM = "2026-12-15";   // PVs dated earlier are not listed (approval started then)
const TT = "04";                     // Bank PV
const UNLOCK_MINUTES = 10;
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

const s = (v) => String(v ?? "").trim();
const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const q = async (c, sql, par) => (await c.query(sql, par))[0];

  const fail = (res, err, where) => {
    if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
    console.error(`[phone-approval] ${where}`, err.code || "", err.sqlMessage || err.message);
    const missing = err.code === "ER_NO_SUCH_TABLE" && /approval_log/i.test(err.sqlMessage || "");
    res.status(500).json({ error: missing ? "Table approval_log is missing — run approval_log.sql" : "Server error — please try again" });
  };
  const signedIn = (req, res, next) =>
    (req.user ? next() : res.status(401).json({ error: "Please sign in again" }));
  const approver = async (req, res, next) => {
    try {
      if (!req.user) return res.status(401).json({ error: "Please sign in again" });
      if (!(await canApprove(db, req))) return res.status(403).json({ error: "You do not have the right to approve PVs" });
      next();
    } catch (e) { fail(res, e, "rights"); }
  };

  const heads = async (c, codes) => {
    const list = [...new Set(codes.map(s).filter(Boolean))];
    if (!list.length) return new Map();
    const rows = await q(c, "SELECT AC_CODE, AC_HEAD FROM ac_list WHERE AC_CODE IN (?)", [list]);
    return new Map(rows.map((r) => [s(r.AC_CODE), s(r.AC_HEAD)]));
  };

  // last send-back / corrected entry per voucher
  const lastLog = async (c, nos) => {
    if (!nos.length) return new Map();
    const rows = await q(c,
      `SELECT l.VCHR_NO, l.ACTION, l.REMARK, l.USER_NAME, DATE_FORMAT(l.CREATED_ON, '%d/%m/%Y %H:%i') AS ON_DT
         FROM approval_log l
         JOIN (SELECT MAX(srno_row_id) AS id FROM approval_log
                WHERE TRAN_TYPE = ? AND VCHR_NO IN (?) GROUP BY VCHR_NO) x ON x.id = l.srno_row_id`, [TT, nos]);
    return new Map(rows.map((r) => [s(r.VCHR_NO), r]));
  };
  const note = (l) => (l && (l.ACTION === "S" || l.ACTION === "C")
    ? { state: l.ACTION, remark: s(l.REMARK), by: s(l.USER_NAME), on: l.ON_DT } : null);
  const log = (c, req, vchrNo, action, device, remark) => c.query(
    "INSERT INTO approval_log (TRAN_TYPE, VCHR_NO, ACTION, REMARK, USER_NAME, DEVICE) VALUES (?,?,?,?,?,?)",
    [TT, vchrNo, action, remark || null, whoIs(req), device]);

  // ── Pending list ──────────────────────────────────────────────────────────
  router.get("/phone-approval/pending", approver, async (req, res) => {
    try {
      const rows = await q(db,
        `SELECT v.VCHR_NO, DATE_FORMAT(v.DATTE, '%d/%m/%Y') AS DT, v.PAID_TO, v.BANK_NAME, v.BANK_TRF_NO
           FROM vouchers v
          WHERE v.TRAN_TYPE = ? AND v.DATTE >= ?
            AND COALESCE(v.APPROVED, 'N') <> 'Y' AND COALESCE(v.CAN_CEL, 'N') <> 'Y'
          ORDER BY v.VCHR_NO DESC`, [TT, PENDING_FROM]);
      const need = await needingApproval(db, TT, rows.map((r) => s(r.VCHR_NO)));
      const list = rows.filter((r) => need.has(s(r.VCHR_NO)));
      const nos = list.map((r) => s(r.VCHR_NO));
      if (!nos.length) return res.json({ user: whoIs(req), rows: [] });

      const dr = await q(db,
        `SELECT VCHR_NO, SUM(AMOUNT) AS AMT, COUNT(*) AS LINES_CNT, MIN(ACC_CODE) AS ACC
           FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO IN (?) AND DB_CR = 'D' GROUP BY VCHR_NO`, [TT, nos]);
      const drOf = new Map(dr.map((r) => [s(r.VCHR_NO), r]));
      const [head, logs] = [await heads(db, dr.map((r) => r.ACC)), await lastLog(db, nos)];
      res.json({
        user: whoIs(req),
        rows: list.map((r) => {
          const no = s(r.VCHR_NO), d = drOf.get(no) || {};
          return {
            no, date: r.DT, amount: n2(d.AMT), bank: s(r.BANK_NAME), transfer: !!s(r.BANK_TRF_NO),
            party: s(r.PAID_TO) || head.get(s(d.ACC)) || s(d.ACC), note: note(logs.get(no)),
          };
        }).filter((r) => r.amount > 0),          // amounts made 0 = cancelled PV
      });
    } catch (e) { fail(res, e, "pending"); }
  });

  // ── One voucher, as shown to the approver ─────────────────────────────────
  async function loadPv(c, no, lock) {
    const [h] = await q(c,
      `SELECT VCHR_NO, DATE_FORMAT(DATTE, '%d/%m/%Y') AS DT, PAID_TO, BANK_NAME, BANK_TRF_NO,
              DATE_FORMAT(BANK_TRF_DATE, '%d/%m/%Y') AS TRF_DT, COALESCE(APPROVED, 'N') AS APPROVED,
              APPROVED_BY, COALESCE(CAN_CEL, 'N') AS CAN_CEL
         FROM vouchers WHERE TRAN_TYPE = ? AND VCHR_NO = ?${lock ? " FOR UPDATE" : ""}`, [TT, no]);
    if (!h) throw new UserError(`PV ${no} not found`, 404);
    const lines = await q(c,
      `SELECT ACC_CODE, DB_CR, AMOUNT, JOB_NO, NARRATION1, NARRATION2
         FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ? ORDER BY DB_CR DESC, SR_NO`, [TT, no]);
    const cheques = await q(c,
      `SELECT CHQ_NO, DATE_FORMAT(CHQ_DATE, '%d/%m/%Y') AS DT, CHQ_BANK, AMOUNT FROM pdc_isu WHERE TRAN_TYPE = ? AND VCHR_NO = ?
       UNION ALL
       SELECT CHQ_NO, DATE_FORMAT(CHQ_DATE, '%d/%m/%Y'), CHQ_BANK, AMOUNT FROM current_chq WHERE TRAN_TYPE = ? AND VCHR_NO = ?`,
      [TT, no, TT, no]);
    const inv = await q(c,
      `SELECT a.STLD_DOC, DATE_FORMAT(a.STLD_DATE, '%d/%m/%Y') AS DT, ABS(a.STLD_AMT) AS AMT,
              (SELECT MAX(t.NARRATION1) FROM tran_acc t
                WHERE t.TRAN_TYPE = a.STLD_TYPE AND t.VCHR_NO = a.STLD_DOC AND t.ACC_CODE = a.ACC_CODE) AS NAR
         FROM adj_dtl a WHERE a.SOURCE_TYPE = ? AND a.SOURCE_DOC = ? ORDER BY a.STLD_DATE, a.STLD_DOC`, [TT, no]);
    const head = await heads(c, [...lines.map((l) => l.ACC_CODE), ...cheques.map((x) => x.CHQ_BANK)]);

    const pv = {
      no: s(h.VCHR_NO), date: h.DT, bank: s(h.BANK_NAME), trfNo: s(h.BANK_TRF_NO), trfDate: h.TRF_DT || "",
      lines: lines.map((l) => ({
        acc: s(l.ACC_CODE), head: head.get(s(l.ACC_CODE)) || "", side: s(l.DB_CR) === "C" ? "C" : "D",
        amount: n2(l.AMOUNT), job: s(l.JOB_NO), nar: s(l.NARRATION1) || s(l.NARRATION2),
      })),
      cheques: cheques.map((x) => ({ no: s(x.CHQ_NO), date: x.DT || "", bank: head.get(s(x.CHQ_BANK)) || s(x.CHQ_BANK), amount: n2(x.AMOUNT) })),
      invoices: inv.map((x) => ({ doc: s(x.STLD_DOC), date: x.DT || "", nar: s(x.NAR), amount: n2(x.AMT) })),
    };
    const sum = (side) => n2(pv.lines.filter((l) => l.side === side).reduce((t, l) => t + l.amount, 0));
    pv.amount = sum("D");
    pv.balanced = Math.abs(sum("D") - sum("C")) < 0.005;
    pv.party = s(h.PAID_TO) || pv.lines.find((l) => l.side === "D")?.head || "";
    const hash = crypto.createHash("sha256").update(JSON.stringify(pv)).digest("hex");
    return { ...pv, hash, approved: h.APPROVED === "Y", approvedBy: s(h.APPROVED_BY), cancelled: h.CAN_CEL === "Y" };
  }

  const vchr = (v) => {
    const no = s(v);
    if (!/^[A-Za-z0-9-]{1,10}$/.test(no)) throw new UserError("Voucher number is missing");
    return no;
  };

  router.get("/phone-approval/pv/:no", approver, async (req, res) => {
    try {
      const no = vchr(req.params.no);
      const pv = await loadPv(db, no, false);
      res.json({ ...pv, note: note((await lastLog(db, [no])).get(no)) });
    } catch (e) { fail(res, e, "pv"); }
  });

  // ── Password before approving ─────────────────────────────────────────────
  // In memory only: a server restart just asks for the password again.
  const keys = new Map();    // key → { user, till }
  const fails = new Map();   // user → { n, till }

  router.post("/phone-approval/unlock", approver, async (req, res) => {
    try {
      const user = whoIs(req), now = Date.now();
      for (const [k, v] of keys) if (v.till < now) keys.delete(k);
      const f = fails.get(user);
      if (f && f.till > now) {
        throw new UserError(`Too many wrong passwords. Try again in ${Math.ceil((f.till - now) / 60000)} minute(s)`, 429);
      }
      const [u] = await q(db, "SELECT password_hash FROM users WHERE username = ? AND is_active = 1", [user]);
      if (!u) throw new UserError("User not found or not active", 403);
      if (!(await bcrypt.compare(String(req.body?.password || ""), u.password_hash))) {
        const n = (f && !f.till ? f.n : 0) + 1, lock = n >= MAX_FAILS;
        fails.set(user, { n, till: lock ? now + LOCK_MINUTES * 60000 : 0 });
        throw new UserError(lock ? `Wrong password. Approval is locked for ${LOCK_MINUTES} minutes` : `Wrong password (${MAX_FAILS - n} tries left)`);
      }
      fails.delete(user);
      const key = crypto.randomBytes(24).toString("hex");
      keys.set(key, { user, till: now + UNLOCK_MINUTES * 60000 });
      res.json({ key, minutes: UNLOCK_MINUTES });
    } catch (e) { fail(res, e, "unlock"); }
  });

  const inTx = async (work) => {
    const c = await db.getConnection();
    try {
      await c.beginTransaction();
      const out = await work(c);
      await c.commit();
      return out;
    } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  };

  router.post("/phone-approval/approve", approver, async (req, res) => {
    try {
      const user = whoIs(req), no = vchr(req.body?.vchrNo);
      const k = keys.get(s(req.body?.key));
      if (!k || k.user !== user || k.till < Date.now()) return res.status(428).json({ error: "Enter your password" });
      await inTx(async (c) => {
        const pv = await loadPv(c, no, true);       // header row locked: a save running now finishes first
        if (pv.approved) throw new UserError(`PV ${no} is already approved by ${pv.approvedBy || "another user"}`, 409);
        if (pv.cancelled) throw new UserError(`PV ${no} is cancelled`, 409);
        if (pv.hash !== req.body?.hash) throw new UserError(`PV ${no} was changed after you opened it. Check it again`, 409);
        if (!pv.balanced || !(pv.amount > 0)) throw new UserError(`PV ${no}: debit and credit do not agree. Send it back to accounts`);
        if (!(await needingApproval(c, TT, [no])).has(no)) throw new UserError(`PV ${no} does not need approval`);
        await c.query(
          "UPDATE vouchers SET APPROVED = 'Y', APPROVED_BY = ?, APPROVED_ON = NOW() WHERE TRAN_TYPE = ? AND VCHR_NO = ?",
          [user, TT, no]);
        await log(c, req, no, "A", "PHONE");
      });
      res.json({ ok: true });
    } catch (e) { fail(res, e, "approve"); }
  });

  router.post("/phone-approval/send-back", approver, async (req, res) => {
    try {
      const no = vchr(req.body?.vchrNo), remark = s(req.body?.remark).slice(0, 200);
      if (!remark) throw new UserError("Write what accounts should correct");
      await inTx(async (c) => {
        const pv = await loadPv(c, no, true);
        if (pv.approved) throw new UserError(`PV ${no} is already approved`, 409);
        await log(c, req, no, "S", "PHONE", remark);
      });
      res.json({ ok: true });
    } catch (e) { fail(res, e, "send-back"); }
  });

  // ── Desktop PV screen ─────────────────────────────────────────────────────
  router.get("/phone-approval/remark/:no", signedIn, async (req, res) => {
    try {
      const no = vchr(req.params.no);
      res.json(note((await lastLog(db, [no])).get(no)));
    } catch (e) { fail(res, e, "remark"); }
  });
  router.post("/phone-approval/corrected", signedIn, async (req, res) => {
    try {
      const no = vchr(req.body?.vchrNo);
      if ((await lastLog(db, [no])).get(no)?.ACTION !== "S") throw new UserError(`PV ${no} is not sent back`, 409);
      await log(db, req, no, "C", "DESKTOP");
      res.json({ ok: true });
    } catch (e) { fail(res, e, "corrected"); }
  });

  return router;
};
