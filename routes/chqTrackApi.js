/**
 * Cheque Tracking [Issued] — where each issued cheque physically is.   20-Dec-2026
 * Screen: ChqTrack.tsx (hook hooks/useChqTrack.ts)
 *
 *   GET  /api/chq-track?months=3     issued cheques with their status
 *   GET  /api/chq-track/history      ?vchrNo&chqNo
 *   POST /api/chq-track/update       { action, date, ref1, ref2, remarks, items:[{vchrNo,chqNo}] }
 *   POST /api/chq-track/remarks      { vchrNo, chqNo, remarks }
 *   POST /api/chq-track/undo         { vchrNo, chqNo }
 *   POST /api/chq-track/printed      { vchrNo, chqNos:[...], date }   called by the cheque print button
 *
 * Reads pdc_isu and current_chq, writes only chq_track and chq_track_log.
 * The tracking has its own tables because an EDIT of the P.V. deletes and
 * re-inserts the cheque rows. Nothing in the accounts is changed here.
 *
 * Prepared  = on a saved P.V., nothing recorded yet
 * Realised  = PDC: pdc_isu.REALISED 'Y'; current cheque: matched in a saved
 *             bank reconciliation (gl_bank_txn_link)
 *
 * HayatDb.js:  app.use("/api", require("./routes/chqTrackApi")(connection));
 */
const express = require("express");

/** Cheques of P.V.s dated before this are not tracked. */
const TRACK_FROM = "2026-12-01";
const TT = "04"; // Bank P.V.

const SENT = ["Couriered", "By hand", "Deposited"];
const REF_LABEL = {
  Couriered: ["Courier company", "AWB No."], "By hand": ["Collected by", "Mobile"],
  Deposited: ["Bank / branch", "Slip No."], Returned: ["Returned by", "Reason"],
};

const s = (v) => String(v ?? "").trim();
const cut = (v, n) => s(v).slice(0, n) || null;
const userOf = (req) =>
  cut(req.user?.username || req.user?.USER_NAME || req.user?.user_name || req.user?.user_id, 30);
const keyOf = (v, c) => `${s(v)}|${s(c)}`;
const dmy = (iso) => iso.split("-").reverse().join("/");
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/** YYYY-MM-DD that is a real date and not after tomorrow (the server runs on UTC). */
function checkDate(v) {
  const iso = s(v);
  const d = new Date(`${iso}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || isNaN(d) || d.toISOString().slice(0, 10) !== iso) throw bad("Enter a valid date.");
  if (d.getTime() > Date.now() + 864e5) throw bad("The date cannot be in the future.");
  return iso;
}

// Plain cheque numbers only: older transfers were keyed into the cheque no. field
const CHQ_SQL = (table, type) => `
  SELECT '${type}' AS CHQ_TYPE, c.VCHR_NO, DATE_FORMAT(c.VCHR_DATE,'%Y-%m-%d') AS VCHR_DATE,
         TRIM(c.CHQ_NO) AS CHQ_NO, DATE_FORMAT(c.CHQ_DATE,'%Y-%m-%d') AS CHQ_DATE,
         c.CHQ_BANK, b.BANK_NAME, c.SUP_CODE, su.SUP_NAME, ac.ACC_HEAD, v.PAID_TO, c.AMOUNT, c.REALISED,
         DATE_FORMAT(c.JV_DATE_RLZ,'%Y-%m-%d') AS JV_DATE_RLZ
    FROM ${table} c
    LEFT JOIN vouchers v  ON v.TRAN_TYPE = c.TRAN_TYPE AND v.VCHR_NO = c.VCHR_NO
    LEFT JOIN bank_mst b  ON b.BANK_CODE = c.CHQ_BANK
    LEFT JOIN sup_mst  su ON su.SUP_CODE = c.SUP_CODE
    LEFT JOIN acc_mst  ac ON ac.ACC_CODE = c.SUP_CODE
   WHERE c.TRAN_TYPE = '${TT}' AND c.AMOUNT > 0
     AND TRIM(c.CHQ_NO) REGEXP '^[0-9]{1,10}$'
     AND COALESCE(TRIM(v.BANK_TRF_NO),'') = ''`;

module.exports = function (connection) {
  const router = express.Router();
  const pool = typeof connection.promise === "function" ? connection.promise() : connection;

  const fail = (res, e, what) => {
    if (!e.status) console.error(`chq-track ${what}:`, e);
    res.status(e.status || 500).json({ message: e.status ? e.message : `Could not ${what}: ${e.sqlMessage || e.message}` });
  };

  /** Cheque lines, filtered by P.V. date or by a list of voucher numbers, with the realised date. */
  async function readCheques(db, vchrNos) {
    if (vchrNos && !vchrNos.length) return [];
    const cond = vchrNos ? " AND c.VCHR_NO IN (?)" : " AND c.VCHR_DATE >= ?";
    const arg = [vchrNos || TRACK_FROM];
    const [pdc] = await db.query(CHQ_SQL("pdc_isu", "PDC") + cond, arg);
    const [cur] = await db.query(CHQ_SQL("current_chq", "Current") + cond, arg);

    const cleared = new Map();
    if (cur.length) {
      try {
        const [lnk] = await db.query(
          `SELECT VCHR_NO, GL_CHQ_NO, DATE_FORMAT(CHQ_BANKTXN_DATE,'%Y-%m-%d') AS DT
             FROM gl_bank_txn_link WHERE TRAN_TYPE = ? AND VCHR_NO IN (?)`,
          [TT, [...new Set(cur.map((r) => r.VCHR_NO))]]);
        lnk.forEach((l) => cleared.set(keyOf(l.VCHR_NO, l.GL_CHQ_NO), l.DT || ""));
      } catch (e) {
        console.error("chq-track: bank reconciliation links not read:", e.sqlMessage || e.message);
      }
    }
    const seen = new Set();
    return [...pdc, ...cur].map(({ SUP_NAME, ACC_HEAD, PAID_TO, ...r }) => {
      const k = keyOf(r.VCHR_NO, r.CHQ_NO);
      const rlz = r.CHQ_TYPE === "PDC" ? r.REALISED === "Y" : cleared.has(k);
      return { ...r, BANK_NAME: s(r.BANK_NAME) || s(r.CHQ_BANK), PAYEE: s(SUP_NAME) || s(ACC_HEAD) || s(PAID_TO) || s(r.SUP_CODE),
        AMOUNT: Number(r.AMOUNT), KEY: k, RLZ: rlz,
        RLZ_DATE: rlz ? (r.CHQ_TYPE === "PDC" ? r.JV_DATE_RLZ : cleared.get(k)) || null : null };
    }).filter((r) => !seen.has(r.KEY) && seen.add(r.KEY));
  }

  async function inTransaction(work) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const out = await work(conn);
      await conn.commit();
      return out;
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  }

  /** The tracking row, created if it is not there yet, locked until the transaction ends. */
  async function lockTrack(conn, vchrNo, chqNo) {
    await conn.query("INSERT IGNORE INTO chq_track (TRAN_TYPE, VCHR_NO, CHQ_NO) VALUES (?,?,?)", [TT, vchrNo, chqNo]);
    const [r] = await conn.query(
      `SELECT srno_row_id, STATUS, DATE_FORMAT(STATUS_DATE,'%Y-%m-%d') AS STATUS_DATE
         FROM chq_track WHERE TRAN_TYPE=? AND VCHR_NO=? AND CHQ_NO=? FOR UPDATE`, [TT, vchrNo, chqNo]);
    return r[0];
  }

  async function writeStep(conn, trk, it, step, user) {
    await conn.query(
      `UPDATE chq_track SET STATUS=?, SENT_MODE=?, STATUS_DATE=?, REF1=?, REF2=?,
              REMARKS=COALESCE(?, REMARKS), LAST_EDITED_BY=? WHERE srno_row_id=?`,
      [step.status, step.mode, step.date, step.ref1, step.ref2, step.remarks, user, trk.srno_row_id]);
    await conn.query(
      `INSERT INTO chq_track_log (TRAN_TYPE, VCHR_NO, CHQ_NO, STATUS, SENT_MODE, STATUS_DATE, REF1, REF2, CREATED_BY)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [TT, it.vchrNo, it.chqNo, step.status, step.mode, step.date, step.ref1, step.ref2, user]);
  }

  // ── List ──
  router.get("/chq-track", async (req, res) => {
    try {
      const months = Number(req.query.months);
      const chqs = await readCheques(pool);
      const trk = new Map();
      if (chqs.length) {
        const [t] = await pool.query(
          `SELECT VCHR_NO, CHQ_NO, STATUS, SENT_MODE, DATE_FORMAT(STATUS_DATE,'%Y-%m-%d') AS STATUS_DATE,
                  REF1, REF2, REMARKS FROM chq_track WHERE TRAN_TYPE=? AND VCHR_NO IN (?)`,
          [TT, [...new Set(chqs.map((r) => r.VCHR_NO))]]);
        t.forEach((r) => trk.set(keyOf(r.VCHR_NO, r.CHQ_NO), r));
      }
      let cutoff = "";
      if (months > 0) { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - months); cutoff = d.toISOString().slice(0, 10); }
      const rows = chqs
        .filter((r) => !(cutoff && r.RLZ && r.RLZ_DATE && r.RLZ_DATE < cutoff))
        .map(({ RLZ, REALISED, JV_DATE_RLZ, ...r }) => {
          const t = trk.get(r.KEY) || {};
          return { ...r, STATUS: RLZ ? "Realised" : t.STATUS || "Prepared",
            TRK_STATUS: t.STATUS || "Prepared", SENT_MODE: t.SENT_MODE || null, STATUS_DATE: t.STATUS_DATE || null,
            REF1: t.REF1 || "", REF2: t.REF2 || "", REMARKS: t.REMARKS || "" };
        })
        .sort((a, b) => b.VCHR_NO.localeCompare(a.VCHR_NO) || a.CHQ_NO.localeCompare(b.CHQ_NO));
      res.json({ rows, trackFrom: TRACK_FROM });
    } catch (e) { fail(res, e, "load the cheques"); }
  });

  router.get("/chq-track/history", async (req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT STATUS, SENT_MODE, DATE_FORMAT(STATUS_DATE,'%Y-%m-%d') AS STATUS_DATE, REF1, REF2, CREATED_BY
           FROM chq_track_log WHERE TRAN_TYPE=? AND VCHR_NO=? AND CHQ_NO=? AND UNDONE='N' ORDER BY srno_row_id`,
        [TT, s(req.query.vchrNo), s(req.query.chqNo)]);
      res.json(rows);
    } catch (e) { fail(res, e, "load the history"); }
  });

  // ── Update the ticked cheques: all of them or none ──
  router.post("/chq-track/update", async (req, res) => {
    try {
      const b = req.body || {};
      const action = s(b.action);
      if (action !== "Printed" && action !== "Returned" && !SENT.includes(action)) throw bad("Choose what happened to the cheques.");
      const items = [...new Map((Array.isArray(b.items) ? b.items : [])
        .map((i) => [keyOf(i.vchrNo, i.chqNo), { vchrNo: s(i.vchrNo), chqNo: s(i.chqNo) }])).values()]
        .sort((x, y) => keyOf(x.vchrNo, x.chqNo).localeCompare(keyOf(y.vchrNo, y.chqNo))); // same lock order for every user
      if (!items.length) throw bad("Tick at least one cheque.");
      const step = {
        status: SENT.includes(action) ? "Despatched" : action, mode: SENT.includes(action) ? action : null,
        date: checkDate(b.date), remarks: cut(b.remarks, 100),
        ref1: action === "Printed" ? null : cut(b.ref1, 60), ref2: action === "Printed" ? null : cut(b.ref2, 60),
      };
      if (action !== "Printed" && !step.ref1) throw bad(`Enter: ${REF_LABEL[action][0]}`);
      if (action === "Returned" && !step.ref2) throw bad("Enter the reason.");
      const from = { Printed: ["Prepared"], Despatched: ["Printed", "Returned"], Returned: ["Despatched"] }[step.status];
      const user = userOf(req);

      await inTransaction(async (conn) => {
        const live = new Map((await readCheques(conn, [...new Set(items.map((i) => i.vchrNo))])).map((r) => [r.KEY, r]));
        for (const it of items) {
          const c = live.get(keyOf(it.vchrNo, it.chqNo));
          if (!c) throw bad(`Cheque ${it.chqNo} is no longer on its P.V. Refresh the list.`, 409);
          if (c.RLZ) throw bad(`Cheque ${it.chqNo} is already realised.`, 409);
          const t = await lockTrack(conn, it.vchrNo, it.chqNo);
          if (!from.includes(t.STATUS))
            throw bad(`Cheque ${it.chqNo} is ${t.STATUS}. ${action === "Printed" ? "Mark as printed" : action} is allowed only for ${from.join(" or ")} cheques.`, 409);
          if (t.STATUS_DATE && step.date < t.STATUS_DATE)
            throw bad(`Cheque ${it.chqNo} was ${t.STATUS} on ${dmy(t.STATUS_DATE)}. The date cannot be earlier.`);
          await writeStep(conn, t, it, step, user);
        }
      });
      res.json({ ok: true, count: items.length });
    } catch (e) { fail(res, e, "save the status"); }
  });

  router.post("/chq-track/remarks", async (req, res) => {
    try {
      const { vchrNo, chqNo, remarks } = req.body || {};
      if (!s(vchrNo) || !s(chqNo)) throw bad("Cheque not given.");
      await pool.query(
        `INSERT INTO chq_track (TRAN_TYPE, VCHR_NO, CHQ_NO, REMARKS, LAST_EDITED_BY) VALUES (?,?,?,?,?)
         ON DUPLICATE KEY UPDATE REMARKS=VALUES(REMARKS), LAST_EDITED_BY=VALUES(LAST_EDITED_BY)`,
        [TT, s(vchrNo), s(chqNo), cut(remarks, 100), userOf(req)]);
      res.json({ ok: true });
    } catch (e) { fail(res, e, "save the remark"); }
  });

  // ── Undo the last step: the log row is marked, not deleted ──
  router.post("/chq-track/undo", async (req, res) => {
    try {
      const vchrNo = s(req.body?.vchrNo), chqNo = s(req.body?.chqNo), user = userOf(req);
      await inTransaction(async (conn) => {
        const t = await lockTrack(conn, vchrNo, chqNo);
        const [log] = await conn.query(
          `SELECT srno_row_id, STATUS, SENT_MODE, DATE_FORMAT(STATUS_DATE,'%Y-%m-%d') AS STATUS_DATE, REF1, REF2
             FROM chq_track_log WHERE TRAN_TYPE=? AND VCHR_NO=? AND CHQ_NO=? AND UNDONE='N'
            ORDER BY srno_row_id DESC LIMIT 2`, [TT, vchrNo, chqNo]);
        if (!log.length) throw bad("There is no step to undo.");
        const p = log[1] || { STATUS: "Prepared", SENT_MODE: null, STATUS_DATE: null, REF1: null, REF2: null };
        await conn.query("UPDATE chq_track_log SET UNDONE='Y', UNDONE_BY=?, UNDONE_ON=NOW() WHERE srno_row_id=?", [user, log[0].srno_row_id]);
        await conn.query("UPDATE chq_track SET STATUS=?, SENT_MODE=?, STATUS_DATE=?, REF1=?, REF2=?, LAST_EDITED_BY=? WHERE srno_row_id=?",
          [p.STATUS, p.SENT_MODE, p.STATUS_DATE, p.REF1, p.REF2, user, t.srno_row_id]);
      });
      res.json({ ok: true });
    } catch (e) { fail(res, e, "undo the step"); }
  });

  // ── From the cheque print button: Prepared → Printed, a reprint changes nothing ──
  router.post("/chq-track/printed", async (req, res) => {
    try {
      const vchrNo = s(req.body?.vchrNo);
      const chqNos = [...new Set((Array.isArray(req.body?.chqNos) ? req.body.chqNos : []).map(s).filter(Boolean))].sort();
      const date = checkDate(req.body?.date);
      let count = 0;
      await inTransaction(async (conn) => {
        const live = new Set((await readCheques(conn, vchrNo ? [vchrNo] : [])).map((r) => r.CHQ_NO));
        for (const chqNo of chqNos.filter((c) => live.has(c))) {
          const t = await lockTrack(conn, vchrNo, chqNo);
          if (t.STATUS !== "Prepared") continue;
          await writeStep(conn, t, { vchrNo, chqNo },
            { status: "Printed", mode: null, date, ref1: null, ref2: null, remarks: null }, userOf(req));
          count += 1;
        }
      });
      res.json({ ok: true, count });
    } catch (e) { fail(res, e, "mark the cheques printed"); }
  });

  return router;
};
