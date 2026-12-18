// routes/ngpRetApi.js — Purchase Return [Non-Goods]   (17-Dec-2026)
//
// Register in HayatDb.js, next to pretNsApi (after authMiddleware.init(connection)):
//   const ngpRetApi = require("./routes/ngpRetApi");
//   app.use("/api", ngpRetApi(connection));
// Tables + InfoGrid rows: sql/ngp_ret.sql
//
// Endpoints
//   GET    /api/ngpret-next-no                provisional next number (RNG + 7 digits)
//   GET    /api/ngpret-src-list?sup=&q=       Non-Goods Purchase vouchers for the picker
//   GET    /api/ngpret-src/:prchNo?exclude=   one voucher: lines with Returned / Balance, totals, settled
//   GET    /api/ngpret/:retNo                 a saved return
//   POST   /api/save-ngpret                   save (ADD / EDIT) — no A/c entry
//   DELETE /api/ngpret/:retNo                 delete a pending return
//   POST   /api/ngpret-printed/:retNo         record the print sent to the supplier
//   POST   /api/ngpret-approve/:retNo         { SUP_CRN_NO, SUP_CRN_DATE } → posts tran_acc + adj_dtl
//   POST   /api/ngpret-unapprove/:retNo       removes them, editable again
//   GET    /api/ngpret-gl/:retNo              posted entry, or the entry approval will post
//   GET    /api/ngpret-list[/:cat]            InfoGrid list (NGP_RET_HDR)
//
// A/c entry on approval (tran_acc type 11, VCHR_NO = return no, dated the return date)
// — the Non-Goods Purchase entry turned round:
//   Dr  Supplier ........................ Net
//   Dr  502-001-0-002 Discount .......... the discount share, if the voucher had one
//   Cr  each line's own A/c Code ........ Return amount
//   Cr  601-002-0-001 Courier ........... courier charge taken back, if any
//   Cr  VAT A/c ......................... the account the voucher's VAT was debited to
//   Cr/Dr 6125 Round Off

const express = require("express");
const { canApprove, userOf } = require("./approvalRightsApi");

// ── Settings ────────────────────────────────────────────────────────────────
const RET_TRAN_TYPE = "11";              // purchase returns (same as Non-Stock; numbers differ by prefix)
const SRC_TRAN_TYPE = "07";              // the Non-Goods Purchase voucher
const NO_PREFIX = "RNG";                 // RNG + 7 digits = 10 chars (tran_acc.VCHR_NO limit)
const APPR_MODULE = "NGPRET";            // module code in approval_rights
const DISC_AC = "502-001-0-002";
const COURIER_AC = "601-002-0-001";
const ROUND_OFF_AC = "6125";
const VAT_AC_LIKE = "142-004-%";         // input VAT accounts
const DEFAULT_VAT_AC = "142-004-0-002";  // used only when the voucher's own VAT posting isn't found
const MAX_ROUND_OFF = 1;
const ADJ_DBCR = "D";

// ── Helpers ─────────────────────────────────────────────────────────────────
const num = (v) => { const n = Number(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => { const x = num(n); return (Math.sign(x) * Math.round((Math.abs(x) + 1e-9) * 100)) / 100 || 0; };
const s = (v) => String(v ?? "").trim();
const isIso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
const dmy = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s(iso)); return m ? `${m[3]}/${m[2]}/${m[1]}` : ""; };
const toIso = (v) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s(v)); return m ? `${m[3]}-${m[2]}-${m[1]}` : (isIso(s(v)) ? s(v) : ""); };

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

/**
 * Totals of a return. hooks/useNgpRet.ts has the same function for the screen — keep them alike.
 * Discount and VAT follow the voucher in proportion; the return that takes back the last of the
 * voucher gets whatever discount / VAT is left, so full returns reverse it to the fils.
 *   src   { gross, disc, courier, vat }  the voucher
 *   prior { gross, disc, courier, vat }  already on other returns
 */
function calcReturn(src, prior, amounts, courierRet, roundOff) {
  const gross = r2(amounts.reduce((t, a) => t + num(a), 0));
  const courier = r2(courierRet);
  const last = Math.abs(src.gross - prior.gross - gross) < 0.005 && Math.abs(src.courier - prior.courier - courier) < 0.005;
  const discLeft = r2(src.disc - prior.disc);
  const vatLeft = r2(src.vat - prior.vat);
  const disc = last ? discLeft : Math.min(discLeft, src.gross ? r2((gross * src.disc) / src.gross) : 0);
  const taxable = r2(gross - disc + courier);
  const base = r2(src.gross - src.disc + src.courier);
  const vat = last ? vatLeft : Math.min(vatLeft, base ? r2((taxable * src.vat) / base) : 0);
  return { gross, disc, courier, taxable, vat, roundOff: r2(roundOff), net: r2(taxable + vat + r2(roundOff)) };
}

module.exports = function (connection) {
  const router = express.Router();
  const db = typeof connection.promise === "function" ? connection.promise() : connection;

  /** Run fn(conn, req) in a transaction and send its result. */
  const tx = (name, fn, needRight = false) => async (req, res) => {
    let conn;
    try {
      if (needRight && !(await canApprove(db, req, APPR_MODULE))) {
        throw new UserError("You don't have the right to approve Purchase Returns [Non-Goods].", 403);
      }
      conn = await db.getConnection();
      for (let attempt = 1; ; attempt++) {
        // READ COMMITTED: after waiting for a lock we must see what the other user just saved
        await conn.query(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`);
        await conn.beginTransaction();
        try {
          const out = await fn(conn, req);
          await conn.commit();
          res.json({ ok: true, ...out });
          break;
        } catch (e) {
          // another user took the return number — run the whole save again
          if (e.code !== "ER_DUP_ENTRY" || attempt >= 5) throw e;
          await conn.rollback();
        }
      }
    } catch (e) {
      if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
      if (!(e instanceof UserError)) console.error(name, e);
      // sqlMessage carries the tran_acc trigger messages (closed period)
      res.status(e.status || 500).json({ message: e.sqlMessage || e.message || `${name} failed` });
    } finally {
      if (conn) conn.release();
    }
  };
  const get = (name, fn) => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (e) {
      if (!(e instanceof UserError)) console.error(name, e);
      res.status(e.status || 500).json({ message: e.sqlMessage || e.message });
    }
  };

  const nextNo = async (q) => {
    const [r] = await q.query(
      `SELECT COALESCE(MAX(CAST(SUBSTRING(RET_NO, 4) AS UNSIGNED)), 0) + 1 AS n
         FROM ngp_ret_hdr WHERE RET_NO LIKE ?`, [`${NO_PREFIX}%`]);
    return NO_PREFIX + String(r[0].n).padStart(7, "0");
  };

  /** A Non-Goods Purchase voucher with what is still returnable. `exclude` = the return being edited. */
  async function loadSrc(q, prchNo, exclude = "") {
    const [h] = await q.query(
      `SELECT n.*, DATE_FORMAT(n.PRCH_DATE,'%Y-%m-%d') AS PRCH_DT, DATE_FORMAT(n.INV_DATE,'%Y-%m-%d') AS INV_DT,
              s.SUP_NAME
         FROM ngp_net n LEFT JOIN sup_mst s ON s.SUP_CODE = n.SUP_CODE
        WHERE n.PRCH_NO = ?`, [prchNo]);
    if (!h.length) return null;
    const n = h[0];
    const supCode = s(n.SUP_CODE);

    const [rows] = await q.query(
      `SELECT i.SR_NO, i.ACC_CODE, i.NARRATION, i.JOB_NO, i.AMOUNT,
              (SELECT MAX(a.AC_HEAD) FROM ac_list a WHERE a.AC_CODE = i.ACC_CODE) AS AC_HEAD
         FROM ngp_items i WHERE i.PRCH_NO = ? ORDER BY CAST(i.SR_NO AS UNSIGNED)`, [prchNo]);
    const [back] = await q.query(
      `SELECT r.PRCH_SR_NO, SUM(r.AMOUNT) AS AMT
         FROM ngp_ret_items r JOIN ngp_ret_hdr rh ON rh.RET_NO = r.RET_NO
        WHERE rh.PRCH_NO = ? AND rh.RET_NO <> ? GROUP BY r.PRCH_SR_NO`, [prchNo, exclude || ""]);
    const [pr] = await q.query(
      `SELECT COALESCE(SUM(GROSS_AMT),0) AS gross, COALESCE(SUM(DISCOUNT),0) AS disc,
              COALESCE(SUM(COURIER_CHG),0) AS courier, COALESCE(SUM(VAT_AMOUNT),0) AS vat,
              COALESCE(SUM(NET_AMOUNT),0) AS net
         FROM ngp_ret_hdr WHERE PRCH_NO = ? AND RET_NO <> ?`, [prchNo, exclude || ""]);
    // What the voucher really posted as VAT, and to which account.
    const [gv] = await q.query(
      `SELECT ACC_CODE, SUM(AMOUNT) AS AMT FROM tran_acc
        WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND DB_CR = 'D' AND ACC_CODE LIKE ?
        GROUP BY ACC_CODE ORDER BY AMT DESC`, [SRC_TRAN_TYPE, prchNo, VAT_AC_LIKE]);
    const [st] = await q.query(
      `SELECT COALESCE(SUM(STLD_AMT),0) AS AMT,
              COALESCE(SUM(CASE WHEN SOURCE_TYPE = ? AND SOURCE_DOC = ? THEN STLD_AMT ELSE 0 END),0) AS OWN
         FROM adj_dtl WHERE STLD_TYPE = ? AND STLD_DOC = ? AND ACC_CODE = ?`,
      [RET_TRAN_TYPE, exclude || "", SRC_TRAN_TYPE, prchNo, supCode]);

    // Migrated Oracle vouchers carry the VAT as a grid row — it is VAT here, not a returnable line.
    const isVat = (r) => s(r.ACC_CODE).startsWith(VAT_AC_LIKE.replace("%", ""));
    const real = rows.filter((r) => s(r.ACC_CODE) && num(r.AMOUNT) !== 0);
    const rowVat = r2(real.filter(isVat).reduce((t, r) => t + num(r.AMOUNT), 0));
    const glVat = r2(gv.reduce((t, r) => t + num(r.AMT), 0));
    const returned = new Map(back.map((b) => [s(b.PRCH_SR_NO), num(b.AMT)]));

    const items = real.filter((r) => !isVat(r)).map((r) => {
      const amt = r2(r.AMOUNT);
      const ret = r2(returned.get(s(r.SR_NO)) || 0);
      return {
        PRCH_SR_NO: s(r.SR_NO), ACC_CODE: s(r.ACC_CODE), AC_HEAD: s(r.AC_HEAD), NARRATION: s(r.NARRATION),
        JOB_NO: s(r.JOB_NO), AMOUNT: amt, RETURNED: ret, BAL: r2(amt - ret),
      };
    });
    const src = {
      gross: r2(items.reduce((t, i) => t + i.AMOUNT, 0)),
      disc: r2(n.DISCOUNT), courier: r2(n.COURIER_CHG),
      vat: glVat || Math.max(rowVat, r2(n.VAT_AMOUNT)),
    };
    const prior = { gross: r2(pr[0].gross), disc: r2(pr[0].disc), courier: r2(pr[0].courier), vat: r2(pr[0].vat) };
    const net = r2(n.AMOUNT);
    const own = r2(st[0].OWN);                // settled by the return being edited
    const settled = r2(num(st[0].AMT) - own);
    return {
      hdr: {
        PRCH_NO: s(n.PRCH_NO), PRCH_DATE: n.PRCH_DT, SUP_CODE: supCode, SUP_NAME: s(n.SUP_NAME),
        INV_NO: s(n.INV_NO), INV_DATE: n.INV_DT, NARRATION: s(n.NARRATION),
        NET: net, SETTLED: settled, OPEN: r2(net - settled), OWN_SETTLED: own, RETURNED_NET: r2(pr[0].net),
        VAT_AC: s(gv[0]?.ACC_CODE) || DEFAULT_VAT_AC,
      },
      items, src, prior,
    };
  }

  /** Check the wanted lines against the voucher's balances. Returns them with the voucher's line. */
  function checkLines(v, wanted, courier) {
    const by = new Map(v.items.map((i) => [i.PRCH_SR_NO, i]));
    const seen = new Set();
    const lines = wanted.map((w) => {
      const key = s(w.PRCH_SR_NO);
      const p = by.get(key);
      const amt = r2(w.AMOUNT);
      if (!p) throw new UserError(`Line ${key} is no longer on voucher ${v.hdr.PRCH_NO}.`);
      if (seen.has(key)) throw new UserError(`Line ${key} is entered twice.`);
      seen.add(key);
      if (amt * p.AMOUNT < 0 || Math.abs(amt) > Math.abs(p.BAL) + 0.004) {
        throw new UserError(`Line ${key} (${p.AC_HEAD || p.ACC_CODE}): return ${amt.toFixed(2)} is more than the balance ${p.BAL.toFixed(2)}.`);
      }
      return { p, amt };
    });
    const cLeft = r2(v.src.courier - v.prior.courier);
    if (courier < 0 || courier > cLeft + 0.004) throw new UserError(`Courier charge can't be more than ${cLeft.toFixed(2)} on this voucher.`);
    return lines;
  }

  const lockSrc = async (conn, prchNo) => {
    const [r] = await conn.query(`SELECT PRCH_NO FROM ngp_net WHERE PRCH_NO = ? FOR UPDATE`, [prchNo]);
    if (!r.length) throw new UserError(`Non-Goods Purchase ${prchNo} not found.`);
  };

  const HDR_SQL = `
    SELECT r.*, s.SUP_NAME,
           DATE_FORMAT(r.RET_DATE,'%Y-%m-%d') AS RET_DATE, DATE_FORMAT(r.INV_DATE,'%Y-%m-%d') AS INV_DATE,
           DATE_FORMAT(r.SUP_CRN_DATE,'%Y-%m-%d') AS SUP_CRN_DATE,
           DATE_FORMAT(r.PRINTED_ON,'%d/%m/%Y %H:%i') AS PRINTED_ON,
           DATE_FORMAT(r.APPROVED_ON,'%d/%m/%Y %H:%i') AS APPROVED_ON
      FROM ngp_ret_hdr r LEFT JOIN sup_mst s ON s.SUP_CODE = r.SUP_CODE
     WHERE r.RET_NO = ?`;

  const getHdr = async (q, retNo, lock = false) => {
    if (lock) await q.query(`SELECT RET_NO FROM ngp_ret_hdr WHERE RET_NO = ? FOR UPDATE`, [retNo]);
    const [h] = await q.query(HDR_SQL, [retNo]);
    if (!h.length) throw new UserError(`Purchase Return ${retNo} not found.`, 404);
    return h[0];
  };
  const getItems = async (q, retNo) => (await q.query(
    `SELECT i.*, (SELECT MAX(a.AC_HEAD) FROM ac_list a WHERE a.AC_CODE = i.ACC_CODE) AS AC_HEAD
       FROM ngp_ret_items i WHERE i.RET_NO = ? ORDER BY CAST(i.SR_NO AS UNSIGNED)`, [retNo]))[0];

  /** The A/c entry of a return, from its saved header and lines. Signed: + Dr, − Cr. */
  function buildGl(h, items) {
    const legs = [
      [s(h.SUP_CODE), r2(h.NET_AMOUNT)],
      [DISC_AC, r2(h.DISCOUNT)],
      ...items.map((i) => [s(i.ACC_CODE), -r2(i.AMOUNT)]),
      [COURIER_AC, -r2(h.COURIER_CHG)],
      [s(h.VAT_AC) || DEFAULT_VAT_AC, -r2(h.VAT_AMOUNT)],
      [ROUND_OFF_AC, -r2(h.ROUND_OFF)],
    ].filter(([, a]) => a !== 0);
    const diff = legs.reduce((t, [, a]) => t + Math.round(a * 100), 0);
    if (diff !== 0) throw new Error(`A/c entry doesn't balance (difference ${(diff / 100).toFixed(2)})`);
    return legs.map(([ac, a]) => ({ ACC_CODE: ac, DB_CR: a > 0 ? "D" : "C", AMOUNT: Math.abs(a) }));
  }

  const clearPosting = async (conn, retNo) => {
    await conn.query(`DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?`, [RET_TRAN_TYPE, retNo]);
    await conn.query(`DELETE FROM adj_dtl WHERE SOURCE_TYPE = ? AND SOURCE_DOC = ?`, [RET_TRAN_TYPE, retNo]);
  };

  // ── Reads ────────────────────────────────────────────────────────────────
  router.get("/ngpret-next-no", get("ngpret-next-no", async () => ({ RET_NO: await nextNo(db) })));

  router.get("/ngpret-src-list", get("ngpret-src-list", async (req) => {
    const sup = s(req.query.sup), q = s(req.query.q);
    const [rows] = await db.query(
      `SELECT n.PRCH_NO, DATE_FORMAT(n.PRCH_DATE,'%Y-%m-%d') AS PRCH_DATE, n.SUP_CODE, s.SUP_NAME,
              n.INV_NO, n.NARRATION, n.AMOUNT
         FROM ngp_net n LEFT JOIN sup_mst s ON s.SUP_CODE = n.SUP_CODE
        WHERE (? = '' OR n.SUP_CODE = ?)
          AND (? = '' OR n.PRCH_NO LIKE ? OR n.INV_NO LIKE ? OR n.NARRATION LIKE ? OR s.SUP_NAME LIKE ?)
        ORDER BY n.PRCH_DATE DESC, n.PRCH_NO DESC LIMIT 200`,
      [sup, sup, q, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`]);
    return rows;
  }));

  router.get("/ngpret-src/:prchNo", get("ngpret-src", async (req) => {
    const v = await loadSrc(db, s(req.params.prchNo), s(req.query.exclude));
    if (!v) throw new UserError(`Non-Goods Purchase ${req.params.prchNo} not found`, 404);
    return v;
  }));

  router.get("/ngpret/:retNo", get("ngpret", async (req) => {
    const hdr = await getHdr(db, s(req.params.retNo));
    return { hdr, items: await getItems(db, hdr.RET_NO) };
  }));

  router.get("/ngpret-gl/:retNo", get("ngpret-gl", async (req) => {
    const h = await getHdr(db, s(req.params.retNo));
    let [rows] = await db.query(
      `SELECT ACC_CODE, DB_CR, AMOUNT FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ? ORDER BY srno_row_id`,
      [RET_TRAN_TYPE, h.RET_NO]);
    const posted = rows.length > 0;
    if (!posted) rows = buildGl(h, await getItems(db, h.RET_NO));
    const [heads] = await db.query(
      `SELECT AC_CODE, MAX(AC_HEAD) AS AC_HEAD FROM ac_list WHERE AC_CODE IN (?) GROUP BY AC_CODE`,
      [rows.map((r) => r.ACC_CODE)]);
    const hm = new Map(heads.map((r) => [s(r.AC_CODE), r.AC_HEAD]));
    return { posted, rows: rows.map((r) => ({ ...r, AMOUNT: num(r.AMOUNT), AC_HEAD: hm.get(s(r.ACC_CODE)) || "" })) };
  }));

  router.get(["/ngpret-list", "/ngpret-list/:cat"], get("ngpret-list", async (req) => {
    const from = toIso(req.query.fromDate), to = toIso(req.query.toDate);
    const [rows] = await db.query(
      `SELECT r.RET_NO, DATE_FORMAT(r.RET_DATE,'%d/%m/%Y') AS RET_DATE, r.PRCH_NO, r.SUP_CODE, s.SUP_NAME, r.INV_NO,
              r.NARRATION, r.VAT_AMOUNT, r.NET_AMOUNT AS AMOUNT,
              CASE WHEN r.APPR_STATUS = 'A' THEN 'Approved' WHEN r.PRINT_COUNT > 0 THEN 'Sent to supplier' ELSE 'To print' END AS APPR_STATUS,
              r.SUP_CRN_NO, DATE_FORMAT(r.SUP_CRN_DATE,'%d/%m/%Y') AS SUP_CRN_DATE, r.APPROVED_BY
         FROM ngp_ret_hdr r LEFT JOIN sup_mst s ON s.SUP_CODE = r.SUP_CODE
        WHERE (? = '' OR r.RET_DATE >= ?) AND (? = '' OR r.RET_DATE <= ?)
        ORDER BY r.RET_NO DESC`, [from, from || null, to, to || null]);
    return rows;
  }));

  // ── Save ─────────────────────────────────────────────────────────────────
  router.post("/save-ngpret", tx("save-ngpret", async (conn, req) => {
    const { mode, hdr = {}, items = [] } = req.body || {};
    const isAdd = s(mode).toUpperCase() === "ADD";
    const user = userOf(req) || "system";
    const prchNo = s(hdr.PRCH_NO);
    const retDate = s(hdr.RET_DATE);
    const courier = r2(hdr.COURIER_CHG);
    const roundOff = r2(hdr.ROUND_OFF);
    let retNo = s(hdr.RET_NO);
    if (!isIso(retDate)) throw new UserError("Return Date is required.");
    if (!prchNo) throw new UserError("Select the Non-Goods Purchase voucher.");
    if (Math.abs(roundOff) > MAX_ROUND_OFF) throw new UserError(`Round Off can't be more than ${MAX_ROUND_OFF.toFixed(2)}.`);
    const wanted = (Array.isArray(items) ? items : []).filter((i) => r2(i.AMOUNT) !== 0);
    if (!wanted.length && !courier) throw new UserError("Enter a return amount on at least one line.");

    if (!isAdd) {
      const h = await getHdr(conn, retNo, true);
      if (h.APPR_STATUS === "A") throw new UserError(`Purchase Return ${retNo} is approved — un-approve it before changing it.`);
    }
    await lockSrc(conn, prchNo);                      // two returns can't take the same balance
    const v = await loadSrc(conn, prchNo, isAdd ? "" : retNo);
    if (retDate < v.hdr.PRCH_DATE) throw new UserError(`Return Date can't be before the voucher date (${dmy(v.hdr.PRCH_DATE)}).`);
    const lines = checkLines(v, wanted, courier);
    const t = calcReturn(v.src, v.prior, lines.map((l) => l.amt), courier, roundOff);
    if (t.net <= 0) throw new UserError("The return's Net Amount must be more than zero.");

    const cols = {
      RET_DATE: retDate, SUP_CODE: v.hdr.SUP_CODE, PRCH_NO: prchNo, INV_NO: v.hdr.INV_NO || null, INV_DATE: v.hdr.INV_DATE || null,
      NARRATION: s(hdr.NARRATION).slice(0, 150) || null, GROSS_AMT: t.gross, DISCOUNT: t.disc, COURIER_CHG: t.courier,
      TAXABLE_AMT: t.taxable, VAT_AMOUNT: t.vat, VAT_AC: v.hdr.VAT_AC, ROUND_OFF: t.roundOff, NET_AMOUNT: t.net,
    };
    if (isAdd) {
      retNo = await nextNo(conn);                     // a clash makes tx() run this save again
      await conn.query(`INSERT INTO ngp_ret_hdr SET ?, CREATED_ON = NOW()`, [{ RET_NO: retNo, ...cols, CREATED_BY: user }]);
    } else {
      // a changed return has to be printed and sent again before approval
      await conn.query(
        `UPDATE ngp_ret_hdr SET ?, PRINT_COUNT = 0, PRINTED_BY = NULL, PRINTED_ON = NULL, LAST_EDITED_ON = NOW() WHERE RET_NO = ?`,
        [{ ...cols, LAST_EDITED_BY: user }, retNo]);
      await conn.query(`DELETE FROM ngp_ret_items WHERE RET_NO = ?`, [retNo]);
    }
    if (lines.length) {
      await conn.query(
        `INSERT INTO ngp_ret_items (RET_NO, SR_NO, PRCH_SR_NO, ACC_CODE, NARRATION, JOB_NO, AMOUNT) VALUES ?`,
        [lines.map((l, i) => [retNo, String(i + 1), l.p.PRCH_SR_NO, l.p.ACC_CODE, l.p.NARRATION.slice(0, 200) || null, l.p.JOB_NO || null, l.amt])]);
    }
    return { RET_NO: retNo, totals: t, message: `Purchase Return ${retNo} ${isAdd ? "saved" : "updated"} — print it for the supplier; the A/c entry is posted on approval` };
  }));

  router.delete("/ngpret/:retNo", tx("ngpret delete", async (conn, req) => {
    const h = await getHdr(conn, s(req.params.retNo), true);
    if (h.APPR_STATUS === "A") throw new UserError(`Purchase Return ${h.RET_NO} is approved — un-approve it before deleting.`);
    await conn.query(`DELETE FROM ngp_ret_hdr WHERE RET_NO = ?`, [h.RET_NO]);   // lines go with it
    return { message: `Purchase Return ${h.RET_NO} deleted` };
  }));

  // ── Print / approve / un-approve ─────────────────────────────────────────
  router.post("/ngpret-printed/:retNo", tx("ngpret-printed", async (conn, req) => {
    const h = await getHdr(conn, s(req.params.retNo), true);
    await conn.query(`UPDATE ngp_ret_hdr SET PRINT_COUNT = PRINT_COUNT + 1, PRINTED_BY = ?, PRINTED_ON = NOW() WHERE RET_NO = ?`,
      [userOf(req) || "system", h.RET_NO]);
    return {};
  }));

  router.post("/ngpret-approve/:retNo", tx("ngpret-approve", async (conn, req) => {
    const retNo = s(req.params.retNo);
    const crnNo = s(req.body?.SUP_CRN_NO), crnDate = s(req.body?.SUP_CRN_DATE);
    if (!crnNo || crnNo.length > 30) throw new UserError("Enter the supplier's Credit Note No (up to 30 characters).");
    if (!isIso(crnDate)) throw new UserError("Enter the supplier's Credit Note Date.");
    const h = await getHdr(conn, retNo, true);
    if (h.APPR_STATUS === "A") throw new UserError(`Purchase Return ${retNo} is already approved by ${s(h.APPROVED_BY)}.`);
    if (h.PRINT_COUNT < 1) throw new UserError(`Print ${retNo} and send it to the supplier first (it was changed or never printed).`);
    if (crnDate < h.RET_DATE) throw new UserError(`Credit Note Date can't be before the return date (${dmy(h.RET_DATE)}).`);

    // The voucher may have been edited since the return was saved.
    await lockSrc(conn, h.PRCH_NO);
    const items = await getItems(conn, retNo);
    const v = await loadSrc(conn, h.PRCH_NO, retNo);
    const lines = checkLines(v, items, r2(h.COURIER_CHG));
    const t = calcReturn(v.src, v.prior, lines.map((l) => l.amt), h.COURIER_CHG, h.ROUND_OFF);
    if (v.hdr.SUP_CODE !== s(h.SUP_CODE) || v.hdr.VAT_AC !== s(h.VAT_AC) || t.net !== r2(h.NET_AMOUNT)
      || lines.some((l, i) => l.p.ACC_CODE !== s(items[i].ACC_CODE))) {
      throw new UserError(`Voucher ${h.PRCH_NO} or another return on it has changed since ${retNo} was saved — open ${retNo}, check it and Save again.`);
    }

    const user = userOf(req) || "system";
    const narr1 = `Pur.Return (NG) agst ${h.PRCH_NO}`.slice(0, 60);
    const narr2 = `Inv ${s(h.INV_NO)} ${dmy(h.INV_DATE)} / Sup CrN ${crnNo} ${dmy(crnDate)}`.replace(/\s+/g, " ").slice(0, 100);
    await clearPosting(conn, retNo);
    await conn.query(
      `INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, SR_NO, DATTE, ACC_CODE, AMOUNT, DB_CR, NARRATION1, NARRATION2) VALUES ?`,
      [buildGl(h, items).map((g, i) =>
        [RET_TRAN_TYPE, retNo, String(i + 1).padStart(4, "0"), h.RET_DATE, g.ACC_CODE, g.AMOUNT, g.DB_CR, narr1, narr2])]);

    // Settle the voucher, but only up to what is still open on it (it may be paid already).
    const stl = Math.min(t.net, Math.max(0, v.hdr.OPEN));
    if (stl > 0) {
      const [per] = await conn.query(`SELECT MAIN_SR_NO AS M FROM ac_period LIMIT 1`);
      await conn.query(
        `INSERT INTO adj_dtl (SOURCE_DOC, SOURCE_TYPE, SOURCE_DATE, ACC_CODE, STLD_DOC, STLD_TYPE, STLD_DATE, STLD_AMT, STLD_DBCR, MAIN_SR_NO)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [retNo, RET_TRAN_TYPE, h.RET_DATE, s(h.SUP_CODE), h.PRCH_NO, SRC_TRAN_TYPE, v.hdr.PRCH_DATE, stl, ADJ_DBCR, per[0]?.M ?? null]);
    }
    await conn.query(
      `UPDATE ngp_ret_hdr SET APPR_STATUS='A', SUP_CRN_NO=?, SUP_CRN_DATE=?, APPROVED_BY=?, APPROVED_ON=NOW() WHERE RET_NO=?`,
      [crnNo, crnDate, user, retNo]);
    const free = r2(t.net - stl);
    return {
      settled: stl, unsettled: free,
      message: `${retNo} approved — ${t.net.toFixed(2)} debited to ${s(h.SUP_CODE)}`
        + (free > 0 ? `. ${free.toFixed(2)} is not set off: ${h.PRCH_NO} is already settled, so adjust it against another invoice` : ""),
    };
  }, true));

  router.post("/ngpret-unapprove/:retNo", tx("ngpret-unapprove", async (conn, req) => {
    const h = await getHdr(conn, s(req.params.retNo), true);
    if (h.APPR_STATUS !== "A") throw new UserError(`Purchase Return ${h.RET_NO} is not approved.`);
    await clearPosting(conn, h.RET_NO);
    await conn.query(
      `UPDATE ngp_ret_hdr SET APPR_STATUS='N', APPROVED_BY=NULL, APPROVED_ON=NULL, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW() WHERE RET_NO=?`,
      [userOf(req) || "system", h.RET_NO]);
    return { message: `${h.RET_NO} un-approved — its A/c entry was removed` };
  }, true));

  return router;
};
