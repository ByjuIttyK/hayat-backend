// routes/chqReturnRoutes.js - Returned Cheque (Received)                                      22-Dec-2026
//
// Register in HayatDb.js, with the other routes that need login:
//   app.use("/api", require("./routes/chqReturnRoutes")(connection));
// Approval: add { code: "CHQRET", name: "Returned Cheque (Received)" } to MODULES in approvalRightsApi.js.
//
// Save      keeps a draft (chq_return_hdr / chq_return_inv). Nothing is posted.
// Approve   posts tran type CFG.TT under the return no (RCQ0000001). The R.V itself is never changed.
//   G/L       Dr customer, Cr the bank (current cheque, or PDC already realised) or Cr P.D.C. Receivable (PDC not realised).
//             Bank charge: Dr charge a/c + VAT, Cr bank. Recovered: Dr customer, Cr charge a/c.
//   adj_dtl   SOURCE = the return: a minus line on each reopened invoice, and one plus line on the return itself.
//             The customer statement and ageing take every customer debit as an open item, so without the plus line
//             the cheque would show twice (once as the return, once as the invoices).
//   pdc_rcd   PDC not realised only: REALISED = 'Y' with this return as the closing entry, so it leaves every pending list.
//             CHQ_BANK is set to the PDC a/c, because v_bank_reco_lines would otherwise count it as money in the bank.
// Revoke    removes all of the above. Refused when a reopened invoice has been paid again.

const express = require("express");
const { checkPeriodOpen } = require("./periodLockApi");
const { canApprove } = require("./approvalRightsApi");

const CFG = {
  TT: "46",                                   // tran type (add it to tran_type, see chqReturn.sql)
  MODULE: "CHQRET",                           // approval right
  PREFIX: "RCQ", NO_LEN: 10,                  // RCQ0000001 = tran_acc.VCHR_NO varchar(10)
  RV_TYPES: ["01", "03"],
  CHARGE_ACC: "616-004-0-001",                // BANK CHARGES - RAK BANK A/C (default)
  CHARGE_LIKE: "616-004-%",                   // choices on the screen
  VAT_ACC: process.env.INPUT_VAT_ACC || "142-004-0-003",
  VAT_PERC: 5,
  NARR_LEN: 80,
};
const REASONS = ["Insufficient funds", "Signature differs", "Account closed", "Payment stopped", "Date or amount error", "Other"];
const STEPS = ["Ask for replacement", "Deposit again", "Cash / transfer promised", "Legal action"];
const VOUCHER_FIELDS = {
  TRAN_TYPE: ["TRAN_TYPE"], VCHR_NO: ["VCHR_NO"], DATE: ["DATTE", "VCHR_DATE", "VCHR_DT"], NARRATION: ["NARRATION1", "NARRATION"], AMOUNT: ["AMOUNT"],
  CUST_CODE: ["CUST_CODE"], CHEQUE_NO: ["CHEQUE_NO"], REF_NO: ["REF_NO"], MAIN_SR_NO: ["MAIN_SR_NO"], CREATED_BY: ["CREATED_BY"], CREATED_ON: ["CREATED_ON"],
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const text = (v, max) => String(v ?? "").trim().slice(0, max);
const money = (n) => r2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const shortNo = (v) => String(v || "").replace(/^0+(?=\d)/, "");
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const isDate = (s) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false; const d = new Date(`${s}T00:00:00Z`); return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };
const dmy = (s) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : "");
const userOf = (req) => String((req.user && (req.user.username || req.user.USER_NAME || req.user.user_name)) || "ERP_USER").slice(0, 30);
const D = (c, a) => `DATE_FORMAT(${c},'%Y-%m-%d') AS ${a}`;
const keyOf = (src, t, no, chq) => `${src}|${t}|${no}|${chq}`;

module.exports = function (connection) {
  const router = express.Router();
  const db = () => connection.promise();
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      if (!e.status) console.error("[chqReturn]", e);
      if (e.code === "ER_NO_SUCH_TABLE") return res.status(500).send(`${e.sqlMessage}. Run chqReturn.sql first.`);
      const dup = e.code === "ER_DUP_ENTRY";
      res.status(e.status || (dup ? 409 : 500)).send(dup ? "This cheque is already in the returned list, or another user saved at the same time. Refresh and check." : e.sqlMessage || e.message);
    }
  };
  const inTx = async (fn) => {
    const conn = await db().getConnection();
    try { await conn.beginTransaction(); const out = await fn(conn); await conn.commit(); return out; }
    catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  };
  const mustApprove = async (req) => { if (!(await canApprove(db(), req, CFG.MODULE))) throw httpErr(403, "You don't have the right to approve returned cheques"); };
  const headsOf = async (conn, codes) => {
    const l = [...new Set(codes.filter(Boolean))], m = new Map();
    if (l.length) (await conn.query("SELECT AC_CODE, AC_HEAD FROM ac_list WHERE AC_CODE IN (?)", [l]))[0].forEach((r) => m.set(r.AC_CODE, r.AC_HEAD));
    return m;
  };

  /** the cheque as it stands now, with the account to credit and the invoices its R.V settled */
  async function readCheque(conn, src, rvType, rvNo, chqNo, exceptNo, lock) {
    if (!["CUR", "PDC"].includes(src) || !CFG.RV_TYPES.includes(rvType)) throw httpErr(400, "Select the cheque");
    const [c] = src === "PDC"
      ? await conn.query(`SELECT CHQ_NO, ${D("CHQ_DATE", "CHQ_DATE")}, ${D("VCHR_DATE", "RV_DATE")}, CHQ_BANK, PDC_CODE, CUST_CODE, AMOUNT, REALISED, JV_NO_RLZ, JV_TYPE
                            FROM pdc_rcd WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND CHQ_NO = ? ${lock ? "FOR UPDATE" : ""}`, [rvType, rvNo, chqNo])
      : await conn.query(`SELECT CHQ_NO, ${D("CHQ_DATE", "CHQ_DATE")}, ${D("VCHR_DATE", "RV_DATE")}, CHQ_BANK, PDC_CODE, SUP_CODE AS CUST_CODE, AMOUNT, REALISED, JV_NO_RLZ
                            FROM current_chq WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND CHQ_NO = ? ${lock ? "FOR UPDATE" : ""}`, [rvType, rvNo, chqNo]);
    if (!c.length) throw httpErr(404, `Cheque ${chqNo} is not found on R.V ${shortNo(rvNo)}`);
    if (c.length > 1) throw httpErr(400, `R.V ${shortNo(rvNo)} has ${c.length} lines with cheque no. ${chqNo}. Correct the R.V first.`);
    const q = c[0], amount = r2(q.AMOUNT);
    const [t] = await conn.query("SELECT ACC_CODE, DB_CR, SUM(AMOUNT) AS AMT FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ? GROUP BY ACC_CODE, DB_CR", [rvType, rvNo]);
    const dr = t.filter((x) => x.DB_CR === "D").map((x) => x.ACC_CODE), cr = t.filter((x) => x.DB_CR === "C").map((x) => x.ACC_CODE);
    const cust = text(q.CUST_CODE, 20) || (cr.length === 1 ? cr[0] : "");
    const realised = String(q.REALISED || "N").toUpperCase() === "Y";
    const stage = src === "CUR" ? "CUR" : realised ? "RLZ" : "PDC";
    // which account the R.V (or the PDC realisation JV) debited with this cheque
    let crAcc = stage === "PDC" ? q.PDC_CODE : q.CHQ_BANK;
    if (stage !== "RLZ" && !dr.includes(crAcc)) {
      if (dr.length !== 1) throw httpErr(400, `R.V ${shortNo(rvNo)} did not debit ${crAcc || "a bank account"}, so the account to credit is not clear. Check the R.V.`);
      crAcc = dr[0];
    }
    if (!cust || !cr.includes(cust)) throw httpErr(400, `R.V ${shortNo(rvNo)} did not credit ${cust || "a customer"} with this cheque. Check the customer on its cheque line.`);
    const [inv] = await conn.query(
      `SELECT STLD_TYPE, STLD_DOC, ${D("STLD_DATE", "STLD_DATE")}, SUM(STLD_AMT) AS AMT FROM adj_dtl
        WHERE SOURCE_TYPE = ? AND SOURCE_DOC = ? AND ACC_CODE = ? GROUP BY STLD_TYPE, STLD_DOC, STLD_DATE`, [rvType, rvNo, cust]);
    // reopened already by another returned cheque of the same R.V
    const [ro] = await conn.query(
      `SELECT i.STLD_TYPE, i.STLD_DOC, SUM(i.REOPEN_AMT) AS AMT FROM chq_return_inv i JOIN chq_return_hdr h ON h.RCQ_NO = i.RCQ_NO
        WHERE h.RV_TYPE = ? AND h.RV_NO = ? AND h.CUST_CODE = ? AND h.STATUS IN ('A','C') AND h.RCQ_NO <> ? GROUP BY i.STLD_TYPE, i.STLD_DOC`, [rvType, rvNo, cust, exceptNo || ""]);
    const docs = inv.map((x) => x.STLD_DOC);
    const [amts] = docs.length ? await conn.query("SELECT TRAN_TYPE, VCHR_NO, SUM(AMOUNT) AS AMT FROM tran_acc WHERE ACC_CODE = ? AND DB_CR = 'D' AND VCHR_NO IN (?) GROUP BY TRAN_TYPE, VCHR_NO", [cust, docs]) : [[]];
    const invoices = inv.map((x) => {
      const used = ro.find((o) => o.STLD_TYPE === x.STLD_TYPE && o.STLD_DOC === x.STLD_DOC), a = amts.find((o) => o.TRAN_TYPE === x.STLD_TYPE && o.VCHR_NO === x.STLD_DOC);
      return { type: x.STLD_TYPE, doc: x.STLD_DOC, date: x.STLD_DATE, amount: a ? r2(a.AMT) : null, settled: r2(r2(x.AMT) - r2(used && used.AMT)) };
    }).filter((x) => x.settled > 0.004 && x.date).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.doc < b.doc ? 1 : -1));
    const [[oth]] = await conn.query(
      `SELECT (SELECT COUNT(*) FROM pdc_rcd WHERE TRAN_TYPE = ? AND VCHR_NO = ?) + (SELECT COUNT(*) FROM current_chq WHERE TRAN_TYPE = ? AND VCHR_NO = ?) AS N`, [rvType, rvNo, rvType, rvNo]);
    const h = await headsOf(conn, [cust, crAcc, q.CHQ_BANK]);
    const canReopen = r2(Math.min(amount, invoices.reduce((s, x) => s + x.settled, 0)));
    return {
      src, stage, rvType, rvNo, rvDate: q.RV_DATE, chqNo: q.CHQ_NO, chqDate: q.CHQ_DATE, ownBank: q.CHQ_BANK || crAcc, ownBankHead: h.get(q.CHQ_BANK) || "", custCode: cust, custName: h.get(cust) || cust,
      amount, crAcc, crHead: h.get(crAcc) || "", rlzJv: stage === "RLZ" ? q.JV_NO_RLZ || "" : "", otherCheques: Math.max(0, Number(oth.N) - 1), invoices, canReopen,
    };
  }

  const loadDocs = async (conn, no, lock) => {
    const [h] = await conn.query(
      `SELECT h.*, ${D("h.RCQ_DATE", "D_RCQ")}, ${D("h.RV_DATE", "D_RV")}, ${D("h.CHQ_DATE", "D_CHQ")}, DATE_FORMAT(h.APPROVED_ON,'%Y-%m-%d %H:%i') AS D_APP, ${D("h.CLOSED_ON", "D_CLOSED")}
         FROM chq_return_hdr h ${no ? "WHERE h.RCQ_NO = ?" : ""} ORDER BY h.RCQ_DATE DESC, h.RCQ_NO DESC ${no ? "" : "LIMIT 2000"} ${lock ? "FOR UPDATE" : ""}`, no ? [no] : []);
    const heads = await headsOf(conn, h.flatMap((r) => [r.CUST_CODE, r.CR_ACC, r.OWN_BANK, r.CHARGE_ACC]));
    return h.map((r) => ({
      no: r.RCQ_NO, date: r.D_RCQ, src: r.SRC, stage: r.STAGE, rvType: r.RV_TYPE, rvNo: r.RV_NO, rvDate: r.D_RV, chqNo: r.CHQ_NO, chqDate: r.D_CHQ,
      ownBank: r.OWN_BANK, ownBankHead: heads.get(r.OWN_BANK) || "", custCode: r.CUST_CODE, custName: heads.get(r.CUST_CODE) || r.CUST_CODE, amount: r2(r.AMOUNT), crAcc: r.CR_ACC, crHead: heads.get(r.CR_ACC) || "",
      reason: r.REASON, charge: r2(r.BANK_CHARGE), vat: r2(r.CHARGE_VAT), chargeAcc: r.CHARGE_ACC || CFG.CHARGE_ACC, chargeHead: heads.get(r.CHARGE_ACC) || "", recover: r.RECOVER === "Y",
      nextStep: r.NEXT_STEP || "", remarks: r.REMARKS || "", status: r.STATUS, approvedBy: r.APPROVED_BY || "", approvedOn: r.D_APP || "", closedRv: r.CLOSED_RV || "", closedOn: r.D_CLOSED || "",
      version: Number(r.VERSION), by: r.LAST_EDITED_BY || r.CREATED_BY || "",
    }));
  };
  const loadInv = async (conn, no) => (await conn.query(`SELECT STLD_TYPE, STLD_DOC, ${D("STLD_DATE", "STLD_DATE")}, REOPEN_AMT FROM chq_return_inv WHERE RCQ_NO = ? ORDER BY STLD_DATE DESC, STLD_DOC DESC`, [no]))[0]
    .map((x) => ({ type: x.STLD_TYPE, doc: x.STLD_DOC, date: x.STLD_DATE, reopen: r2(x.REOPEN_AMT) }));
  const oneLocked = async (conn, no, version) => {
    const [d] = await loadDocs(conn, String(no || ""), true);
    if (!d) throw httpErr(404, `${no} is not found`);
    if (Number(version) !== d.version) throw httpErr(409, `${d.no} was changed by ${d.by || "another user"}. Refresh and try again.`);
    return d;
  };

  // ---------- lists ----------
  router.get("/chq-return/list", route(async (req) => ({ rows: await loadDocs(db()), canApprove: await canApprove(db(), req, CFG.MODULE) })));

  router.get("/chq-return/setup", route(async () => {
    const [a] = await db().query("SELECT ACC_CODE AS code, ACC_HEAD AS head FROM acc_mst WHERE ACC_CODE LIKE ? ORDER BY ACC_CODE", [CFG.CHARGE_LIKE]);
    const [v] = await db().query("SELECT ACC_HEAD AS head FROM acc_mst WHERE ACC_CODE = ?", [CFG.VAT_ACC]);
    return { chargeAccounts: a, chargeAcc: CFG.CHARGE_ACC, vatAcc: CFG.VAT_ACC, vatHead: v[0] ? v[0].head : "", vatPerc: CFG.VAT_PERC, reasons: REASONS, steps: STEPS };
  }));

  // cheques received; without a search, those of the last 60 days
  router.get("/chq-return/cheques", route(async (req) => {
    const s = text(req.query.q, 40), like = `%${s}%`;
    const part = (src, tbl, cust) => `SELECT '${src}' AS SRC, c.TRAN_TYPE, c.VCHR_NO, ${D("c.VCHR_DATE", "RV_DATE")}, c.CHQ_NO, ${D("c.CHQ_DATE", "CHQ_DATE")}, c.CHQ_BANK, c.${cust} AS CUST_CODE, m.CUST_NAME, c.AMOUNT, c.REALISED
         FROM ${tbl} c LEFT JOIN cus_mst m ON m.CUST_CODE = c.${cust}
        WHERE c.TRAN_TYPE IN (?) AND c.AMOUNT > 0 AND IFNULL(TRIM(c.CHQ_NO),'') <> ''
          AND ${s ? `(c.CHQ_NO LIKE ? OR c.VCHR_NO LIKE ? OR c.${cust} LIKE ? OR m.CUST_NAME LIKE ?)` : "c.CHQ_DATE BETWEEN DATE_SUB(CURDATE(), INTERVAL 60 DAY) AND CURDATE()"}
        ORDER BY c.CHQ_DATE DESC LIMIT 150`;
    const p = s ? [CFG.RV_TYPES, like, like, like, like] : [CFG.RV_TYPES];
    const [[a], [b], [done]] = await Promise.all([db().query(part("PDC", "pdc_rcd", "CUST_CODE"), p), db().query(part("CUR", "current_chq", "SUP_CODE"), p),
      db().query("SELECT SRC, RV_TYPE, RV_NO, CHQ_NO FROM chq_return_hdr")]);
    const used = new Set(done.map((x) => keyOf(x.SRC, x.RV_TYPE, x.RV_NO, x.CHQ_NO)));
    return [...a, ...b].filter((x) => !used.has(keyOf(x.SRC, x.TRAN_TYPE, x.VCHR_NO, x.CHQ_NO))).sort((x, y) => (x.CHQ_DATE < y.CHQ_DATE ? 1 : -1)).slice(0, 150).map((x) => ({
      src: x.SRC, stage: x.SRC === "CUR" ? "CUR" : String(x.REALISED || "N").toUpperCase() === "Y" ? "RLZ" : "PDC", rvType: x.TRAN_TYPE, rvNo: x.VCHR_NO, rvDate: x.RV_DATE,
      chqNo: x.CHQ_NO, chqDate: x.CHQ_DATE, custCode: x.CUST_CODE || "", custName: x.CUST_NAME || "", amount: r2(x.AMOUNT) }));
  }));

  router.get("/chq-return/cheque", route((req) => { const q = req.query; return readCheque(db(), String(q.src), String(q.rvType), String(q.rvNo), String(q.chqNo)); }));

  router.get("/chq-return/doc/:no", route(async (req) => {
    const [d] = await loadDocs(db(), req.params.no);
    if (!d) throw httpErr(404, `${req.params.no} is not found`);
    const lines = await loadInv(db(), d.no);
    // a draft shows the cheque as it is now, a posted one as it was posted
    const cheque = d.status === "D" ? await readCheque(db(), d.src, d.rvType, d.rvNo, d.chqNo, d.no) : null;
    return { doc: d, lines, cheque };
  }));

  // ---------- save / delete a draft ----------
  router.post("/chq-return/save", route(async (req) => {
    const b = req.body || {}, k = b.cheque || {}, user = userOf(req);
    const f = { date: String(b.date || ""), reason: text(b.reason, 40), charge: r2(b.charge), chargeAcc: text(b.chargeAcc, 20) || CFG.CHARGE_ACC, nextStep: text(b.nextStep, 40), remarks: text(b.remarks, 200) };
    if (!isDate(f.date)) throw httpErr(400, "Enter a valid return date");
    if (!REASONS.includes(f.reason)) throw httpErr(400, "Select the reason");
    if (f.charge < 0 || f.charge > 99999) throw httpErr(400, "Check the bank charge");
    const vat = r2((f.charge * CFG.VAT_PERC) / 100), recover = f.charge > 0 && b.recover ? "Y" : "N";
    return inTx(async (conn) => {
      const old = b.no ? await oneLocked(conn, b.no, b.version) : null;
      if (old && old.status !== "D") throw httpErr(400, `${old.no} is approved, so it can't be changed`);
      const c = await readCheque(conn, String(k.src), String(k.rvType), String(k.rvNo), String(k.chqNo), old && old.no, true);
      if (c.rvDate && f.date < c.rvDate) throw httpErr(400, `The return date is before the R.V date ${dmy(c.rvDate)}`);
      if (f.charge > 0) {
        const [a] = await conn.query("SELECT ACC_CODE FROM acc_mst WHERE ACC_CODE IN (?)", [[f.chargeAcc, CFG.VAT_ACC]]);
        for (const x of [f.chargeAcc, CFG.VAT_ACC]) if (!a.some((y) => y.ACC_CODE === x)) throw httpErr(400, `Account ${x} is not in the account master`);
      }
      const lines = checkLines(c, b.lines);
      const vals = [f.date, c.src, c.stage, c.rvType, c.rvNo, c.rvDate, c.chqNo, c.chqDate, c.ownBank, c.custCode, c.amount, c.crAcc, f.reason, f.charge, vat, f.charge > 0 ? f.chargeAcc : null, recover, f.nextStep || null, f.remarks || null, user];
      const cols = ["RCQ_DATE", "SRC", "STAGE", "RV_TYPE", "RV_NO", "RV_DATE", "CHQ_NO", "CHQ_DATE", "OWN_BANK", "CUST_CODE", "AMOUNT", "CR_ACC", "REASON", "BANK_CHARGE", "CHARGE_VAT", "CHARGE_ACC", "RECOVER", "NEXT_STEP", "REMARKS"];
      let no = old && old.no;
      if (old) {
        await conn.query(`UPDATE chq_return_hdr SET ${cols.map((x) => `${x}=?`).join(", ")}, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW(), VERSION=VERSION+1 WHERE RCQ_NO=?`, [...vals, no]);
        await conn.query("DELETE FROM chq_return_inv WHERE RCQ_NO = ?", [no]);
      } else {
        const [[m]] = await conn.query("SELECT MAX(CAST(SUBSTRING(RCQ_NO, ?) AS UNSIGNED)) AS N FROM chq_return_hdr FOR UPDATE", [CFG.PREFIX.length + 1]);
        no = CFG.PREFIX + String((Number(m.N) || 0) + 1).padStart(CFG.NO_LEN - CFG.PREFIX.length, "0");
        await conn.query(`INSERT INTO chq_return_hdr (${cols.join(", ")}, CREATED_BY, CREATED_ON, RCQ_NO) VALUES (${cols.map(() => "?").join(",")},?,NOW(),?)`, [...vals, no]);
      }
      if (lines.length) await conn.query("INSERT INTO chq_return_inv (RCQ_NO, STLD_TYPE, STLD_DOC, STLD_DATE, REOPEN_AMT) VALUES ?", [lines.map((l) => [no, l.type, l.doc, l.date, l.reopen])]);
      return { no };
    });
  }));

  /** the amounts to reopen, checked against what the R.V settled */
  function checkLines(c, given) {
    const out = [];
    for (const l of Array.isArray(given) ? given : []) {
      const a = r2(l.reopen);
      if (!a) continue;
      const v = c.invoices.find((x) => x.type === l.type && x.doc === l.doc && x.date === l.date);
      if (!v) throw httpErr(409, `Invoice ${shortNo(l.doc)} is no longer settled by R.V ${shortNo(c.rvNo)}. Open the cheque again.`);
      if (a < 0 || a > v.settled + 0.004) throw httpErr(400, `Invoice ${shortNo(l.doc)}: the amount to reopen can't be more than ${money(v.settled)}`);
      out.push({ ...v, reopen: a });
    }
    const t = r2(out.reduce((s, x) => s + x.reopen, 0));
    if (Math.abs(t - c.canReopen) > 0.004) throw httpErr(400, `The amounts to reopen must total ${money(c.canReopen)}. They total ${money(t)}.`);
    return out;
  }

  router.delete("/chq-return/doc/:no", route((req) => inTx(async (conn) => {
    const d = await oneLocked(conn, req.params.no, req.query.version);
    if (d.status !== "D") throw httpErr(400, `${d.no} is approved. Revoke it first.`);
    await conn.query("DELETE FROM chq_return_inv WHERE RCQ_NO = ?", [d.no]);
    await conn.query("DELETE FROM chq_return_hdr WHERE RCQ_NO = ?", [d.no]);
    return { no: d.no };
  })));

  // ---------- approve ----------
  let vmap = null;
  const voucherMap = async (conn) => {
    if (vmap) return vmap;
    const [cols] = await conn.query("SELECT UPPER(COLUMN_NAME) AS C, CHARACTER_MAXIMUM_LENGTH AS L FROM information_schema.columns WHERE table_schema = DATABASE() AND LOWER(table_name) = 'vouchers'");
    const have = new Map(cols.map((c) => [c.C, c.L])), m = {};
    for (const [k, names] of Object.entries(VOUCHER_FIELDS)) { const col = names.find((c) => have.has(c)); if (col) m[k] = { col, len: Number(have.get(col)) || 0 }; }
    return (vmap = m);
  };

  router.post("/chq-return/approve", route(async (req) => {
    await mustApprove(req);
    const { no, version } = req.body || {}, user = userOf(req);
    const out = await inTx(async (conn) => {
      const d = await oneLocked(conn, no, version);
      if (d.status !== "D") throw httpErr(400, `${d.no} is already approved`);
      const locked = await checkPeriodOpen(connection, CFG.TT, d.date);
      if (locked) throw httpErr(400, locked);
      const c = await readCheque(conn, d.src, d.rvType, d.rvNo, d.chqNo, d.no, true);
      if (c.stage !== d.stage || c.crAcc !== d.crAcc || c.amount !== d.amount || c.custCode !== d.custCode) throw httpErr(409, `The cheque has changed since ${d.no} was saved (for example, the PDC was realised). Open it, check the entry and save again.`);
      const lines = checkLines(c, await loadInv(conn, d.no));

      const what = `Chq ${d.chqNo} returned, ${d.reason}`, ref = `R.V ${shortNo(d.rvNo)} ${d.custName}`;
      const gl = [[d.custCode, "D", d.amount, what], [d.crAcc, "C", d.amount, what]];
      if (d.charge > 0) {
        const n = `Bank charge, chq ${d.chqNo} returned`;
        gl.push([d.chargeAcc, "D", d.charge, n]);
        if (d.vat > 0) gl.push([CFG.VAT_ACC, "D", d.vat, `VAT, ${n}`]);
        gl.push([d.ownBank, "C", r2(d.charge + d.vat), n]);
        if (d.recover) gl.push([d.custCode, "D", d.charge, `${n}, recovered`], [d.chargeAcc, "C", d.charge, `${n}, recovered`]);
      }
      const [[per]] = await conn.query("SELECT Main_sr_no AS M FROM ac_period LIMIT 1");
      const msr = per ? per.M : null, map = await voucherMap(conn);
      const v = { TRAN_TYPE: CFG.TT, VCHR_NO: d.no, DATE: d.date, NARRATION: what, AMOUNT: d.amount, CUST_CODE: d.custCode, CHEQUE_NO: d.chqNo, REF_NO: shortNo(d.rvNo), MAIN_SR_NO: msr, CREATED_BY: user, CREATED_ON: new Date() };
      const keys = Object.keys(map);
      await conn.query(`INSERT INTO vouchers (${keys.map((k) => map[k].col).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, keys.map((k) => (typeof v[k] === "string" && map[k].len ? v[k].slice(0, map[k].len) : v[k])));
      let sr = 0;
      for (const [acc, dbCr, amt, n1] of gl) {
        await conn.query("INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, DATTE, SR_NO, ACC_CODE, AMOUNT, DB_CR, NARRATION1, NARRATION2, REF_NO, MAIN_SR_NO) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [CFG.TT, d.no, d.date, ++sr, acc, amt, dbCr, n1.slice(0, CFG.NARR_LEN), ref.slice(0, CFG.NARR_LEN), shortNo(d.rvNo), msr]);
      }
      const adj = (doc, type, date, amt) => conn.query(
        "INSERT INTO adj_dtl (SOURCE_DOC, SOURCE_TYPE, SOURCE_DATE, ACC_CODE, STLD_DOC, STLD_TYPE, STLD_AMT, STLD_DBCR, STLD_DATE, MAIN_SR_NO, REF_NO) VALUES (?,?,?,?,?,?,?,'D',?,?,?)",
        [d.no, CFG.TT, d.date, d.custCode, doc, type, amt, date, msr, shortNo(d.rvNo)]);
      for (const l of lines) await adj(l.doc, l.type, l.date, -l.reopen);
      const total = r2(lines.reduce((s, x) => s + x.reopen, 0));
      if (total > 0) await adj(d.no, CFG.TT, d.date, total);
      if (d.stage === "PDC") {
        const [u] = await conn.query("UPDATE pdc_rcd SET REALISED = 'Y', JV_NO_RLZ = ?, JV_DATE_RLZ = ?, JV_TYPE = ?, CHQ_BANK = ? WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND CHQ_NO = ? AND IFNULL(REALISED,'N') <> 'Y'",
          [d.no, d.date, CFG.TT, d.crAcc, d.rvType, d.rvNo, d.chqNo]);
        if (u.affectedRows !== 1) throw httpErr(409, "The PDC was changed by another user. Nothing was posted.");
      }
      await conn.query("UPDATE chq_return_hdr SET STATUS='A', APPROVED_BY=?, APPROVED_ON=NOW(), VERSION=VERSION+1 WHERE RCQ_NO=?", [user, d.no]);
      return d;
    });
    // the follow-up line is a help only: the approval stands even if it can't be written
    let note = "";
    try {
      const [[m]] = await db().query("SELECT * FROM cus_mst WHERE CUST_CODE = ?", [out.custCode]);
      if (m) await db().query("INSERT INTO coll_followup (CUST_CODE, FU_DATE, MODE, OUTCOME, REMARKS, COLLECTOR, CREATED_BY) VALUES (?, NOW(), 'SYS', 'NOTE', ?, ?, ?)",
        [out.custCode, `${out.no}: cheque ${out.chqNo} for ${money(out.amount)} returned, ${out.reason}. ${out.nextStep}${out.remarks ? `. ${out.remarks}` : ""}`.slice(0, 500), m.COLLECTOR || m.SMAN_CODE || null, user]);
    } catch (e) { console.error("[chqReturn] follow-up", e.message); note = "The note in Collection Follow-up could not be added."; }
    return { no: out.no, note };
  }));

  // ---------- revoke ----------
  router.post("/chq-return/revoke", route(async (req) => {
    await mustApprove(req);
    const { no, version } = req.body || {}, user = userOf(req);
    const d = await inTx(async (conn) => {
      const x = await oneLocked(conn, no, version);
      if (x.status !== "A") throw httpErr(400, x.status === "C" ? `${x.no} is closed. Open it again first.` : `${x.no} is not approved`);
      const locked = await checkPeriodOpen(connection, CFG.TT, x.date);
      if (locked) throw httpErr(400, locked);
      const [au] = await conn.query("SELECT AUDITED_BY FROM vchr_audit WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, x.no]).catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[]]; throw e; });
      if (au.length) throw httpErr(400, `${x.no} is audited by ${au[0].AUDITED_BY}. Revoke the audit first.`);
      const [own] = await conn.query("SELECT SOURCE_DOC FROM adj_dtl WHERE STLD_TYPE = ? AND STLD_DOC = ? AND ACC_CODE = ? AND NOT (SOURCE_TYPE = ? AND SOURCE_DOC = ?) LIMIT 1", [CFG.TT, x.no, x.custCode, CFG.TT, x.no]);
      if (own.length) throw httpErr(400, `Voucher ${shortNo(own[0].SOURCE_DOC)} is settled against ${x.no}. Remove that settlement first.`);
      for (const l of await loadInv(conn, x.no)) {
        const [[s]] = await conn.query("SELECT COALESCE(SUM(STLD_AMT),0) AS AMT FROM adj_dtl WHERE STLD_TYPE = ? AND STLD_DOC = ? AND ACC_CODE = ?", [l.type, l.doc, x.custCode]);
        const [[i]] = await conn.query("SELECT SUM(AMOUNT) AS AMT FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND ACC_CODE = ? AND DB_CR = 'D'", [l.type, l.doc, x.custCode]);
        if (i.AMT !== null && r2(r2(s.AMT) + l.reopen) > r2(i.AMT) + 0.004) throw httpErr(400, `Invoice ${shortNo(l.doc)} has been paid again since the return, so ${x.no} can't be revoked. Remove the new settlement first.`);
      }
      await conn.query("DELETE FROM adj_dtl WHERE SOURCE_TYPE = ? AND SOURCE_DOC = ?", [CFG.TT, x.no]);
      await conn.query("DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, x.no]);
      await conn.query("DELETE FROM vouchers WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, x.no]);
      if (x.stage === "PDC") await conn.query("UPDATE pdc_rcd SET REALISED = 'N', JV_NO_RLZ = NULL, JV_DATE_RLZ = NULL, JV_TYPE = NULL, CHQ_BANK = ? WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND CHQ_NO = ? AND JV_NO_RLZ = ?", [x.ownBank, x.rvType, x.rvNo, x.chqNo, x.no]);
      await conn.query("UPDATE chq_return_hdr SET STATUS='D', APPROVED_BY=NULL, APPROVED_ON=NULL, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW(), VERSION=VERSION+1 WHERE RCQ_NO=?", [user, x.no]);
      return x;
    });
    await db().query("DELETE FROM coll_followup WHERE CUST_CODE = ? AND MODE = 'SYS' AND REMARKS LIKE ?", [d.custCode, `${d.no}:%`]).catch(() => {});
    return { no: d.no };
  }));

  // ---------- close when the money has come, or open again ----------
  router.post("/chq-return/close", route((req) => inTx(async (conn) => {
    const { no, version, close, rvNo } = req.body || {}, user = userOf(req), d = await oneLocked(conn, no, version);
    if (d.status !== (close ? "A" : "C")) throw httpErr(400, close ? `${d.no} is not open` : `${d.no} is not closed`);
    let rv = null;
    if (close && text(rvNo, 10)) {
      rv = /^\d+$/.test(text(rvNo, 10)) ? text(rvNo, 10).padStart(10, "0") : text(rvNo, 10);
      const [r] = await conn.query("SELECT 1 FROM tran_acc WHERE TRAN_TYPE IN (?) AND VCHR_NO = ? AND ACC_CODE = ? AND DB_CR = 'C' LIMIT 1", [CFG.RV_TYPES, rv, d.custCode]);
      if (!r.length) throw httpErr(400, `R.V ${shortNo(rv)} is not a receipt from ${d.custName}`);
      if (rv === d.rvNo) throw httpErr(400, "This is the R.V of the returned cheque. Enter the new R.V.");
    }
    await conn.query(`UPDATE chq_return_hdr SET STATUS=?, CLOSED_RV=?, CLOSED_BY=?, CLOSED_ON=${close ? "NOW()" : "NULL"}, VERSION=VERSION+1 WHERE RCQ_NO=?`, [close ? "C" : "A", rv, close ? user : null, d.no]);
    return { no: d.no };
  })));

  return router;
};
