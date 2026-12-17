/* ══════════════════════════════════════════════════════════════════
   Supplier Payment Proposal — backend
   Register in HayatDb.js:
     app.use("/api", require("./routes/payPropApi")(connection));
   Tables: sql/pay_prop_tables.sql (pay_prop_hdr, pay_prop_dtl)

   GET  /api/pay-prop/due?as_on=yyyy-mm-dd&exclude=PROP_NO
        Unpaid supplier invoices from v_sup_unpaid_inv (Cr − Dr > 0, as in Supplier Ageing),
        with sup_mst CR_PERIOD and CASHFLOW_CRDAYS so the screen can work out the due date.
        unadj : per supplier, vouchers with a debit balance (advances / debit notes not yet
                adjusted) — shown as information, not proposed.
        taken : invoices already in another Draft/Approved proposal.
   GET  /api/pay-prop/list                       proposals, newest first
   GET  /api/pay-prop/:no                        header + lines; CUR_BAL = payable now
                                                 (a line is settled once CUR_BAL <= INV_BAL - PAY_AMT)
   POST /api/pay-prop/save    { PROP_NO|null, PROP_DATE, PAY_BY_DATE, DUE_BASIS, REMARKS, lines:[…] }
        Draft only. New proposal gets MAX(PROP_NO)+1.
   POST /api/pay-prop/:no/status  { status: "A" | "D" | "P" | "X" }
        D→A approve, A→D back to draft, A→P mark paid, D/A→X cancel.
══════════════════════════════════════════════════════════════════ */
const express = require("express");

const STATUS_NAME = { D: "Draft", A: "Approved", P: "Paid", X: "Cancelled" };
const MOVES = { A: ["D"], D: ["A"], P: ["A"], X: ["D", "A"] };   // new status ← allowed from

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params) =>
    new Promise((resolve, reject) =>
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
  const isoOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
  const userOf = (req) => req.user?.username || req.user?.user_name || req.user?.USER_NAME || null;
  const fail = (res, where, err) => {
    console.error(where, err);
    res.status(500).json({ message: err.sqlMessage || err.message });
  };

  /* ── What is really payable ──
     Open invoices (v_sup_unpaid_inv) limited to the supplier's ledger balance. Payments posted but not
     settled against an invoice (on account in rcp_on_acc, or with no settlement record at all) are in the
     ledger, so they are taken off here: the oldest invoices are treated as paid first.
     Ledger = credits up to asOn less ALL debits, so a payment made after an old draft's date still counts.
     inv[].BAL = payable amount, unadj = debit not yet adjusted per supplier (already deducted, shown for information). */
  async function openPayable(asOn, sups) {
    if (sups && !sups.length) return { inv: [], unadj: {} };
    const rows = await q(
      `SELECT v.Acc_code AS SUP_CODE, s.SUP_NAME, s.CR_PERIOD, s.CASHFLOW_CRDAYS,
              v.Vchr_no AS VCHR_NO, v.Tran_type AS TRAN_TYPE,
              DATE_FORMAT(COALESCE(MIN(CASE WHEN v.Cr_amt > 0 THEN v.Datte END), MIN(v.Datte)), '%Y-%m-%d') AS INV_DATE,
              SUM(v.Cr_amt) - SUM(v.Dr_amt) AS BAL
         FROM v_sup_unpaid_inv v
         JOIN sup_mst s ON s.SUP_CODE = v.Acc_code
        WHERE v.Datte <= ?${sups ? " AND v.Acc_code IN (?)" : ""}
        GROUP BY v.Acc_code, s.SUP_NAME, s.CR_PERIOD, s.CASHFLOW_CRDAYS, v.Vchr_no, v.Tran_type
       HAVING ABS(BAL) >= 0.005`,
      sups ? [asOn, sups] : [asOn]);
    const led = await q(
      `SELECT t.ACC_CODE, SUM(CASE WHEN t.DB_CR = 'C' THEN CASE WHEN t.DATTE <= ? THEN IFNULL(t.AMOUNT,0) ELSE 0 END
                                   ELSE -IFNULL(t.AMOUNT,0) END) AS B
         FROM tran_acc t JOIN sup_mst s ON s.SUP_CODE = t.ACC_CODE
        ${sups ? "WHERE t.ACC_CODE IN (?)" : ""}
        GROUP BY t.ACC_CODE`,
      sups ? [asOn, sups] : [asOn]);
    const room = new Map();
    for (const l of led) { const c = String(l.ACC_CODE).trim(); room.set(c, (room.get(c) || 0) + (Number(l.B) || 0)); }

    const inv = [], unadj = {};
    rows.sort((a, b) => String(b.INV_DATE).localeCompare(String(a.INV_DATE)) || String(b.VCHR_NO).localeCompare(String(a.VCHR_NO)));
    for (const r of rows) {                                    // newest first
      const bal = Math.round(Number(r.BAL) * 100) / 100;
      if (bal < 0) { unadj[r.SUP_CODE] = Math.round(((unadj[r.SUP_CODE] || 0) - bal) * 100) / 100; continue; }
      const c = String(r.SUP_CODE).trim();
      const left = room.get(c) || 0;
      const pay = left < 1 ? 0 : Math.round(Math.min(left, bal) * 100) / 100;      // under 1.00 = rounding difference
      room.set(c, left - pay);
      if (pay < 0.005) continue;                               // already paid in the ledger
      inv.push({
        SUP_CODE: r.SUP_CODE, SUP_NAME: r.SUP_NAME,
        CR_PERIOD: r.CR_PERIOD == null ? null : Number(r.CR_PERIOD),
        CASHFLOW_CRDAYS: r.CASHFLOW_CRDAYS == null ? null : Number(r.CASHFLOW_CRDAYS),
        VCHR_NO: String(r.VCHR_NO), TRAN_TYPE: String(r.TRAN_TYPE), INV_DATE: r.INV_DATE, BAL: pay,
      });
    }
    inv.sort((a, b) => String(a.SUP_NAME).localeCompare(String(b.SUP_NAME)) || a.INV_DATE.localeCompare(b.INV_DATE) || a.VCHR_NO.localeCompare(b.VCHR_NO));
    return { inv, unadj };
  }
  const currentBal = async (codes) => {
    const { inv } = await openPayable("2999-12-31", [...new Set(codes)]);
    return new Map(inv.map((i) => [`${String(i.SUP_CODE).trim()}|${i.TRAN_TYPE}|${i.VCHR_NO}`, i.BAL]));
  };

  /* ── Unpaid invoices ── */
  router.get("/pay-prop/due", async (req, res) => {
    try {
      const asOn = isoOk(req.query.as_on) ? req.query.as_on : new Date().toISOString().slice(0, 10);
      const exclude = Number(req.query.exclude) || 0;
      const { inv, unadj } = await openPayable(asOn);
      const taken = await q(
        `SELECT d.SUP_CODE, d.VCHR_NO, d.TRAN_TYPE, DATE_FORMAT(d.INV_DATE, '%Y-%m-%d') AS INV_DATE,
                h.PROP_NO, h.STATUS
           FROM pay_prop_dtl d
           JOIN pay_prop_hdr h ON h.PROP_NO = d.PROP_NO
          WHERE h.STATUS IN ('D','A') AND h.PROP_NO <> ?`,
        [exclude]);

      res.json({ asOn, rows: inv, unadj,
        taken: taken.map((t) => ({ ...t, VCHR_NO: String(t.VCHR_NO), TRAN_TYPE: String(t.TRAN_TYPE) })) });
    } catch (err) { fail(res, "pay-prop/due:", err); }
  });

  /* ── Proposal list ── */
  router.get("/pay-prop/list", async (_req, res) => {
    try {
      const rows = await q(
        `SELECT PROP_NO, DATE_FORMAT(PROP_DATE,'%Y-%m-%d') AS PROP_DATE,
                DATE_FORMAT(PAY_BY_DATE,'%Y-%m-%d') AS PAY_BY_DATE, DUE_BASIS, STATUS,
                REMARKS, TOTAL_AMT, SUP_COUNT, CREATED_BY, APPROVED_BY
           FROM pay_prop_hdr ORDER BY PROP_NO DESC LIMIT 500`, []);
      res.json(rows.map((r) => ({ ...r, TOTAL_AMT: Number(r.TOTAL_AMT) })));
    } catch (err) { fail(res, "pay-prop/list:", err); }
  });

  /* ── One proposal ── */
  router.get("/pay-prop/:no", async (req, res, next) => {
    if (!/^\d+$/.test(req.params.no)) return next();
    try {
      const no = Number(req.params.no);
      const [hdr] = await q(
        `SELECT PROP_NO, DATE_FORMAT(PROP_DATE,'%Y-%m-%d') AS PROP_DATE,
                DATE_FORMAT(PAY_BY_DATE,'%Y-%m-%d') AS PAY_BY_DATE, DUE_BASIS, STATUS, REMARKS,
                TOTAL_AMT, SUP_COUNT, CREATED_BY, CREATED_ON, LAST_EDITED_BY, LAST_EDITED_ON,
                APPROVED_BY, APPROVED_ON, PAID_ON
           FROM pay_prop_hdr WHERE PROP_NO = ?`, [no]);
      if (!hdr) return res.status(404).json({ message: `Proposal ${no} not found.` });
      const lines = await q(
        `SELECT d.LINE_NO, d.SUP_CODE, s.SUP_NAME, d.VCHR_NO, d.TRAN_TYPE,
                DATE_FORMAT(d.INV_DATE,'%Y-%m-%d') AS INV_DATE, DATE_FORMAT(d.DUE_DATE,'%Y-%m-%d') AS DUE_DATE,
                d.INV_BAL, d.PAY_AMT, d.LINE_NOTE
           FROM pay_prop_dtl d LEFT JOIN sup_mst s ON s.SUP_CODE = d.SUP_CODE
          WHERE d.PROP_NO = ? ORDER BY s.SUP_NAME, d.INV_DATE, d.VCHR_NO`, [no]);
      const cur = await currentBal(lines.map((l) => String(l.SUP_CODE).trim()));
      res.json({ hdr: { ...hdr, TOTAL_AMT: Number(hdr.TOTAL_AMT) },
        lines: lines.map((l) => ({ ...l, VCHR_NO: String(l.VCHR_NO), TRAN_TYPE: String(l.TRAN_TYPE),
          INV_BAL: Number(l.INV_BAL), PAY_AMT: Number(l.PAY_AMT),
          CUR_BAL: cur.get(`${String(l.SUP_CODE).trim()}|${l.TRAN_TYPE}|${l.VCHR_NO}`) || 0 })) });
    } catch (err) { fail(res, "pay-prop/get:", err); }
  });

  /* ── Save (draft only) ── */
  router.post("/pay-prop/save", (req, res) => {
    const b = req.body || {};
    const lines = Array.isArray(b.lines) ? b.lines : [];
    if (!isoOk(b.PROP_DATE) || !isoOk(b.PAY_BY_DATE)) return res.status(400).json({ message: "Proposal date and pay-by date are required." });
    if (!lines.length) return res.status(400).json({ message: "Select at least one invoice." });
    for (const l of lines) {
      const p = Number(l.PAY_AMT), bal = Number(l.INV_BAL);
      if (!l.SUP_CODE || !l.VCHR_NO || !l.TRAN_TYPE || !isoOk(l.INV_DATE))
        return res.status(400).json({ message: "A line is missing supplier, voucher or date." });
      if (!(p > 0) || (bal > 0 && p > bal + 0.005))
        return res.status(400).json({ message: `Pay amount for ${l.VCHR_NO} must be above 0 and not more than its balance.` });
    }
    const basis = b.DUE_BASIS === "CP" ? "CP" : "CF";
    const user = userOf(req);
    const total = Math.round(lines.reduce((s, l) => s + Number(l.PAY_AMT), 0) * 100) / 100;
    const sups = new Set(lines.map((l) => l.SUP_CODE)).size;

    connection.getConnection((err, conn) => {
      if (err) return res.status(500).json({ message: err.message });
      const cq = (sql, p) => new Promise((ok, ko) => conn.query(sql, p, (e, r) => (e ? ko(e) : ok(r))));
      (async () => {
        try {
          await cq("START TRANSACTION");
          let no = Number(b.PROP_NO) || 0;
          if (no) {
            const [h] = await cq("SELECT STATUS FROM pay_prop_hdr WHERE PROP_NO = ? FOR UPDATE", [no]);
            if (!h) throw Object.assign(new Error(`Proposal ${no} not found.`), { code400: true });
            if (h.STATUS !== "D") throw Object.assign(new Error(`Proposal ${no} is ${STATUS_NAME[h.STATUS] || h.STATUS} — only a Draft can be changed.`), { code400: true });
            await cq(
              `UPDATE pay_prop_hdr SET PROP_DATE=?, PAY_BY_DATE=?, DUE_BASIS=?, REMARKS=?, TOTAL_AMT=?, SUP_COUNT=?,
                      LAST_EDITED_BY=?, LAST_EDITED_ON=NOW() WHERE PROP_NO=?`,
              [b.PROP_DATE, b.PAY_BY_DATE, basis, b.REMARKS || null, total, sups, user, no]);
            await cq("DELETE FROM pay_prop_dtl WHERE PROP_NO = ?", [no]);
          } else {
            const [m] = await cq("SELECT COALESCE(MAX(PROP_NO),0)+1 AS N FROM pay_prop_hdr FOR UPDATE", []);
            no = Number(m.N);
            await cq(
              `INSERT INTO pay_prop_hdr (PROP_NO, PROP_DATE, PAY_BY_DATE, DUE_BASIS, STATUS, REMARKS, TOTAL_AMT, SUP_COUNT, CREATED_BY, CREATED_ON)
               VALUES (?,?,?,?, 'D', ?,?,?,?, NOW())`,
              [no, b.PROP_DATE, b.PAY_BY_DATE, basis, b.REMARKS || null, total, sups, user]);
          }
          // the same invoice must not sit in two open proposals
          const clash = await cq(
            `SELECT d.VCHR_NO, d.PROP_NO FROM pay_prop_dtl d JOIN pay_prop_hdr h ON h.PROP_NO = d.PROP_NO
              WHERE h.STATUS IN ('D','A') AND d.PROP_NO <> ?
                AND (d.SUP_CODE, d.TRAN_TYPE, d.VCHR_NO) IN (${lines.map(() => "(?,?,?)").join(",")}) LIMIT 1`,
            [no, ...lines.flatMap((l) => [l.SUP_CODE, l.TRAN_TYPE, String(l.VCHR_NO)])]);
          if (clash.length) throw Object.assign(new Error(`Invoice ${clash[0].VCHR_NO} is already in proposal ${clash[0].PROP_NO}.`), { code400: true });

          let ln = 0;
          for (const l of lines) {
            await cq(
              `INSERT INTO pay_prop_dtl (PROP_NO, LINE_NO, SUP_CODE, VCHR_NO, TRAN_TYPE, INV_DATE, DUE_DATE, INV_BAL, PAY_AMT, LINE_NOTE)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
              [no, ++ln, l.SUP_CODE, String(l.VCHR_NO), String(l.TRAN_TYPE), l.INV_DATE,
               isoOk(l.DUE_DATE) ? l.DUE_DATE : null,
               Math.round(Number(l.INV_BAL) * 100) / 100, Math.round(Number(l.PAY_AMT) * 100) / 100,
               l.LINE_NOTE ? String(l.LINE_NOTE).slice(0, 150) : null]);
          }
          await cq("COMMIT");
          res.json({ PROP_NO: no, message: `Proposal ${no} saved — ${ln} invoice${ln === 1 ? "" : "s"}, ${sups} supplier${sups === 1 ? "" : "s"}.` });
        } catch (e) {
          await cq("ROLLBACK").catch(() => {});
          if (e.code400) return res.status(400).json({ message: e.message });
          fail(res, "pay-prop/save:", e);
        } finally { conn.release(); }
      })();
    });
  });

  /* ── Status change ── */
  router.post("/pay-prop/:no/status", async (req, res, next) => {
    if (!/^\d+$/.test(req.params.no)) return next();
    try {
      const no = Number(req.params.no);
      const to = String(req.body?.status || "");
      if (!MOVES[to]) return res.status(400).json({ message: "Unknown status." });
      const [h] = await q("SELECT STATUS FROM pay_prop_hdr WHERE PROP_NO = ?", [no]);
      if (!h) return res.status(404).json({ message: `Proposal ${no} not found.` });
      if (!MOVES[to].includes(h.STATUS))
        return res.status(400).json({ message: `A ${STATUS_NAME[h.STATUS] || h.STATUS} proposal can't be set to ${STATUS_NAME[to]}.` });
      if (to === "A") {                                        // never approve more than is payable now
        const ls = await q("SELECT SUP_CODE, VCHR_NO, TRAN_TYPE, PAY_AMT FROM pay_prop_dtl WHERE PROP_NO = ?", [no]);
        const cur = await currentBal(ls.map((l) => String(l.SUP_CODE).trim()));
        const bad = ls.filter((l) => Number(l.PAY_AMT) > (cur.get(`${String(l.SUP_CODE).trim()}|${l.TRAN_TYPE}|${l.VCHR_NO}`) || 0) + 0.005);
        if (bad.length) return res.status(400).json({ message: `Not approved — already paid (fully or partly) as per the ledger: ${bad.slice(0, 8).map((l) => l.VCHR_NO).join(", ")}${bad.length > 8 ? " …" : ""}. Reopen the draft, correct these and save.` });
      }
      const user = userOf(req);
      const extra = to === "A" ? ", APPROVED_BY = ?, APPROVED_ON = NOW()"
        : to === "D" ? ", APPROVED_BY = NULL, APPROVED_ON = NULL"
        : to === "P" ? ", PAID_ON = NOW()" : "";
      await q(`UPDATE pay_prop_hdr SET STATUS = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()${extra} WHERE PROP_NO = ?`,
        to === "A" ? [to, user, user, no] : [to, user, no]);
      res.json({ STATUS: to, message: `Proposal ${no} is now ${STATUS_NAME[to]}.` });
    } catch (err) { fail(res, "pay-prop/status:", err); }
  });

  return router;
};
