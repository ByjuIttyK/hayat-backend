// routes/pretNsApi.js — Purchase Return [Non-Stock]
//
// Register in HayatDb.js:
//   const pretNsApi = require("./routes/pretNsApi");
//   app.use("/api", pretNsApi(connection));
//
// Endpoints
//   GET  /api/pretns-next-no                 provisional next return no (RNS + 7 digits)
//   GET  /api/pretns-pjv-list?sup=&q=        non-stock PJVs for the picker, newest first
//   GET  /api/pretns-pjv/:pjvNo?exclude=     PJV header + lines with Returned / Balance qty
//   GET  /api/pretns/:pretNo                 a saved return (header + lines)
//   POST /api/save-pretns                    save (ADD / EDIT) + post to tran_acc
//   GET  /api/pretns-gl/:pretNo              the G/L lines posted for a return
//   GET  /api/pretns-acheads?codes=a,b       account heads (for the G/L preview)
//   GET  /api/pretns-list[/01]?fromDate=&toDate=   InfoGrid list (PRET_NS_HDR)
//   DELETE /api/pretns/:pretNo               delete a return + its G/L
//
// G/L posting (one voucher in tran_acc, VCHR_NO = return no):
//   Dr  Supplier A/c ................. Net Amount
//   Cr  Non-Stock Purchase A/c ....... Taxable Amount (gross − discount)
//         — the Dr a/c of each PJV line, else the PJV's Dr.Code, else 122-001-1-001
//   Cr  VAT A/c 142-004-0-001 ........ VAT Amount
//   Round Off (header, ±MAX_ROUND_OFF): added to the supplier debit;
//     + → Cr Round Off A/c, − → Dr Round Off A/c
//
// Line discount: from the PJV, unless the line comes with DISC_EDIT 'Y' — then its
// DISCOUNT (amount) is saved as keyed, between 0 and the line gross.
//
// Needs:  ALTER TABLE pret_ns_hdr ADD COLUMN ROUND_OFF DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER VAT_AMOUNT;
//
// Settlement (adj_dtl — the return settles its PJV, like a P.V. payment does):
//   SOURCE_TYPE '11' / SOURCE_DOC = return no, SOURCE_DATE = return date, ACC_CODE = supplier
//   STLD_TYPE   '07' / STLD_DOC   = PJV no,    STLD_DATE   = PJV date,    STLD_AMT = Net Amount

const express = require("express");

// ── Settings ────────────────────────────────────────────────────────────────
const PRET_TRAN_TYPE = "11";               // Purchase Return [Non-Stock] in tran_acc (also adj_dtl SOURCE_TYPE)
const PJV_STLD_TYPE = "07";                // adj_dtl STLD_TYPE of a purchase (PJV)
const ADJ_DBCR = "D";                      // supplier side debited — same as a P.V. payment's adj_dtl row
const NO_PREFIX = "RNS";                   // RNS + 7 digits = 10 chars (tran_acc.VCHR_NO limit)
const NO_DIGITS = 10 - NO_PREFIX.length;
const DEFAULT_PUR_AC = "122-001-1-001";    // Non-Stock Purchase A/c
const VAT_AC = "142-004-0-001";            // VAT A/c
const ROUND_OFF_AC = "6125";               // Purchase round off A/c (keep the same in hooks/usePurRetNs.ts)
const MAX_ROUND_OFF = 1;                   // Round Off may move the net by at most this much, either way

// ── Helpers ─────────────────────────────────────────────────────────────────
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round(num(n) * 100) / 100;
const r3 = (n) => Math.round(num(n) * 1000) / 1000;
const s = (v) => String(v ?? "").trim();
const dmy = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s(iso)); return m ? `${m[3]}/${m[2]}/${m[1]}` : ""; };

class UserError extends Error { constructor(msg) { super(msg); this.status = 400; } }

/** One line's money, rounded the same way on screen and here.
 *  discAmt (keyed discount) replaces qty × discUnit when given; never above the gross. */
function calcLine(qty, cost, discUnit, vatPerc, discAmt) {
  const gross = r2(qty * cost);
  const disc = discAmt !== undefined && discAmt !== null
    ? Math.min(r2(Math.max(0, num(discAmt))), gross)
    : r2(qty * discUnit);
  const taxable = r2(gross - disc);
  const vat = r2(taxable * vatPerc / 100);
  return { gross, disc, taxable, vat, amount: r2(taxable + vat) };
}

module.exports = function (connection) {
  const router = express.Router();
  const db = typeof connection.promise === "function" ? connection.promise() : connection;

  /**
   * PJV header + lines. Each line carries RETURNED_QTY (on other, uncancelled
   * returns — `excludeNo` leaves out the return being edited), BAL_QTY and
   * DISC_UNIT (discount per unit: the line's own discount, or — when the PJV
   * has no line discounts — its header discount shared pro-rata on gross).
   */
  async function loadPjv(q, pjvNo, excludeNo = "") {
    const [h] = await q.query(
      `SELECT h.PJV_NO, DATE_FORMAT(h.PJV_DATE,'%Y-%m-%d') AS PJV_DATE,
              h.SUP_CODE, s.SUP_NAME, h.INV_NO, DATE_FORMAT(h.INV_DATE,'%Y-%m-%d') AS INV_DATE,
              h.DR_CODE, h.NARRATION, h.DISCOUNT, h.VAT_PERC, h.SUP_INV_AMT, h.CAN_CEL
         FROM purchase_hdr_ns h
         LEFT JOIN sup_mst s ON s.SUP_CODE = h.SUP_CODE
        WHERE h.PJV_NO = ?`, [pjvNo]);
    if (!h.length) return null;
    const hdr = h[0];

    const [rows] = await q.query(
      `SELECT i.SR_NO, i.JOB_NO, i.PANEL_NO, i.LOC_CODE, i.ITEM_CODE, i.PART_NO,
              i.SUP_ITEM_DESC, i.QTY, i.ITEM_UNIT, i.UNIT_COST, i.DR_CODE, i.DISCOUNT, i.VAT_PERC,
              COALESCE((SELECT SUM(r.QTY)
                          FROM pret_ns_items r
                          JOIN pret_ns_hdr rh ON rh.PRET_NO = r.PRET_NO
                         WHERE rh.PJV_NO = i.PJV_NO
                           AND r.PJV_SR_NO = i.SR_NO
                           AND COALESCE(rh.CAN_CEL,'N') <> 'Y'
                           AND rh.PRET_NO <> ?), 0) AS RETURNED_QTY
         FROM purchase_items_ns i
        WHERE i.PJV_NO = ?
        ORDER BY CAST(i.SR_NO AS UNSIGNED)`, [excludeNo || "", pjvNo]);

    const grossTotal = rows.reduce((t, r) => t + num(r.QTY) * num(r.UNIT_COST), 0);
    const lineDiscTotal = rows.reduce((t, r) => t + num(r.DISCOUNT), 0);
    const hdrDisc = num(hdr.DISCOUNT);
    const shareHdrDisc = lineDiscTotal === 0 && hdrDisc > 0 && grossTotal > 0;

    const items = rows.map((r) => {
      const qty = num(r.QTY);
      const cost = num(r.UNIT_COST);
      const discTotal = shareHdrDisc ? hdrDisc * (qty * cost) / grossTotal : num(r.DISCOUNT);
      const returned = num(r.RETURNED_QTY);
      return {
        PJV_SR_NO: s(r.SR_NO),
        JOB_NO: s(r.JOB_NO), PANEL_NO: s(r.PANEL_NO), LOC_CODE: s(r.LOC_CODE),
        ITEM_CODE: s(r.ITEM_CODE), PART_NO: s(r.PART_NO), SUP_ITEM_DESC: s(r.SUP_ITEM_DESC),
        ITEM_UNIT: s(r.ITEM_UNIT),
        DR_CODE: s(r.DR_CODE) || s(hdr.DR_CODE) || DEFAULT_PUR_AC,
        QTY: qty,
        UNIT_COST: cost,
        DISC_UNIT: qty > 0 ? discTotal / qty : 0,
        VAT_PERC: r.VAT_PERC !== null && r.VAT_PERC !== undefined ? num(r.VAT_PERC) : num(hdr.VAT_PERC),
        RETURNED_QTY: r3(returned),
        BAL_QTY: r3(Math.max(0, qty - returned)),
      };
    });
    return { hdr, items };
  }

  async function nextNo(q) {
    const [r] = await q.query(
      `SELECT COALESCE(MAX(CAST(SUBSTRING(PRET_NO, ?) AS UNSIGNED)), 0) + 1 AS n
         FROM pret_ns_hdr WHERE PRET_NO LIKE ?`, [NO_PREFIX.length + 1, `${NO_PREFIX}%`]);
    return NO_PREFIX + String(r[0].n).padStart(NO_DIGITS, "0");
  }

  // ── Provisional number ───────────────────────────────────────────────────
  router.get("/pretns-next-no", async (_req, res) => {
    try { res.json({ PRET_NO: await nextNo(db) }); }
    catch (e) { console.error("pretns-next-no", e); res.status(500).json({ message: e.message }); }
  });

  // ── PJV picker list ──────────────────────────────────────────────────────
  router.get("/pretns-pjv-list", async (req, res) => {
    const sup = s(req.query.sup);
    const q = s(req.query.q);
    try {
      const [rows] = await db.query(
        `SELECT h.PJV_NO, DATE_FORMAT(h.PJV_DATE,'%Y-%m-%d') AS PJV_DATE, h.SUP_CODE, s.SUP_NAME,
                h.INV_NO, DATE_FORMAT(h.INV_DATE,'%Y-%m-%d') AS INV_DATE, h.SUP_INV_AMT
           FROM purchase_hdr_ns h
           LEFT JOIN sup_mst s ON s.SUP_CODE = h.SUP_CODE
          WHERE COALESCE(h.CAN_CEL,'N') <> 'Y'
            AND (? = '' OR h.SUP_CODE = ?)
            AND (? = '' OR h.PJV_NO LIKE ? OR h.INV_NO LIKE ?)
          ORDER BY h.PJV_DATE DESC, h.PJV_NO DESC
          LIMIT 200`,
        [sup, sup, q, `%${q}%`, `%${q}%`]);
      res.json(rows);
    } catch (e) { console.error("pretns-pjv-list", e); res.status(500).json({ message: e.message }); }
  });

  // ── One PJV with returnable balances ─────────────────────────────────────
  router.get("/pretns-pjv/:pjvNo", async (req, res) => {
    try {
      const pjv = await loadPjv(db, s(req.params.pjvNo), s(req.query.exclude));
      if (!pjv) return res.status(404).json({ message: `PJV ${req.params.pjvNo} not found` });
      if (s(pjv.hdr.CAN_CEL) === "Y") return res.status(400).json({ message: `PJV ${req.params.pjvNo} is cancelled` });
      res.json(pjv);
    } catch (e) { console.error("pretns-pjv", e); res.status(500).json({ message: e.message }); }
  });

  // ── A saved return ───────────────────────────────────────────────────────
  router.get("/pretns/:pretNo", async (req, res) => {
    try {
      const [h] = await db.query(
        `SELECT r.PRET_NO, DATE_FORMAT(r.PRET_DATE,'%Y-%m-%d') AS PRET_DATE, r.SUP_CODE, s.SUP_NAME,
                r.PJV_NO, r.INV_NO, DATE_FORMAT(r.INV_DATE,'%Y-%m-%d') AS INV_DATE, r.NARRATION,
                r.GROSS_AMT, r.DISCOUNT, r.TAXABLE_AMT, r.VAT_AMOUNT, r.ROUND_OFF, r.NET_AMOUNT, r.CAN_CEL
           FROM pret_ns_hdr r
           LEFT JOIN sup_mst s ON s.SUP_CODE = r.SUP_CODE
          WHERE r.PRET_NO = ?`, [s(req.params.pretNo)]);
      if (!h.length) return res.status(404).json({ message: `Purchase Return ${req.params.pretNo} not found` });
      const [items] = await db.query(
        `SELECT r.*, i.UNIT_COST AS PJV_COST
           FROM pret_ns_items r
           LEFT JOIN purchase_items_ns i ON i.PJV_NO = ? AND i.SR_NO = r.PJV_SR_NO
          WHERE r.PRET_NO = ?
          ORDER BY CAST(r.SR_NO AS UNSIGNED)`, [s(h[0].PJV_NO), s(req.params.pretNo)]);
      // RATE_EDIT 'Y' when any saved rate differs from the PJV cost — the screen turns its Edit Rate toggle on
      const rateEdited = items.some((it) => it.PJV_COST !== null && Math.abs(num(it.UNIT_COST) - num(it.PJV_COST)) > 0.0005);
      res.json({ hdr: { ...h[0], RATE_EDIT: rateEdited ? "Y" : "N" }, items });
    } catch (e) { console.error("pretns get", e); res.status(500).json({ message: e.message }); }
  });

  // ── Save ─────────────────────────────────────────────────────────────────
  router.post("/save-pretns", async (req, res) => {
    const { mode, hdr = {}, items = [] } = req.body || {};
    const isAdd = s(mode).toUpperCase() === "ADD";
    const user = s(req.user?.username || req.user?.USER_NAME || req.user?.user_id || "system").slice(0, 30);

    let conn;
    try {
      const pjvNo = s(hdr.PJV_NO);
      const supCode = s(hdr.SUP_CODE);
      const pretDate = s(hdr.PRET_DATE);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(pretDate)) throw new UserError("Return Date is required.");
      if (!pjvNo) throw new UserError("PJV No is required.");
      if (!supCode) throw new UserError("Supplier is required.");
      const wanted = (Array.isArray(items) ? items : []).filter((it) => num(it.QTY) > 0);
      // Edit Rate toggle on the screen: take the keyed rate; off: the PJV cost
      const rateEdit = s(hdr.RATE_EDIT).toUpperCase() === "Y";
      if (!wanted.length) throw new UserError("Enter a return qty on at least one line.");
      const roundOff = r2(hdr.ROUND_OFF);
      if (Math.abs(roundOff) > MAX_ROUND_OFF) throw new UserError(`Round Off can't be more than ${MAX_ROUND_OFF.toFixed(2)} either way.`);
      if (roundOff !== 0 && !ROUND_OFF_AC) throw new UserError("The Round Off A/c is not set up — ask the administrator.");

      conn = await db.getConnection();
      await conn.beginTransaction();

      let pretNo = s(hdr.PRET_NO);
      if (!isAdd) {
        const [ex] = await conn.query(`SELECT PRET_NO, CAN_CEL FROM pret_ns_hdr WHERE PRET_NO = ? FOR UPDATE`, [pretNo]);
        if (!ex.length) throw new UserError(`Purchase Return ${pretNo} not found.`);
        if (s(ex[0].CAN_CEL) === "Y") throw new UserError(`Purchase Return ${pretNo} is cancelled — it can't be changed.`);
      }

      // Lock the PJV so two returns against it can't both take the same balance.
      const [lk] = await conn.query(`SELECT PJV_NO FROM purchase_hdr_ns WHERE PJV_NO = ? FOR UPDATE`, [pjvNo]);
      if (!lk.length) throw new UserError(`PJV ${pjvNo} not found.`);
      const pjv = await loadPjv(conn, pjvNo, isAdd ? "" : pretNo);
      if (s(pjv.hdr.CAN_CEL) === "Y") throw new UserError(`PJV ${pjvNo} is cancelled.`);
      if (s(pjv.hdr.SUP_CODE) !== supCode) {
        throw new UserError(`PJV ${pjvNo} belongs to supplier ${s(pjv.hdr.SUP_CODE)}, not ${supCode}.`);
      }
      if (pjv.hdr.PJV_DATE && pretDate < pjv.hdr.PJV_DATE) {
        throw new UserError(`Return Date can't be before the PJV date (${dmy(pjv.hdr.PJV_DATE)}).`);
      }

      // Lines — VAT % and a/c always come from the PJV; the rate too, unless Edit Rate is on;
      // the discount too, unless the line was sent with DISC_EDIT 'Y'.
      const src = new Map(pjv.items.map((it) => [it.PJV_SR_NO, it]));
      const seen = new Set();
      const lines = wanted.map((it, i) => {
        const key = s(it.PJV_SR_NO);
        const p = src.get(key);
        if (!p) throw new UserError(`Line ${i + 1}: PJV line ${key} not found on ${pjvNo}.`);
        if (seen.has(key)) throw new UserError(`PJV line ${key} is entered twice.`);
        seen.add(key);
        const qty = r3(it.QTY);
        if (qty > p.BAL_QTY + 0.0005) {
          throw new UserError(
            `PJV line ${key} (${p.SUP_ITEM_DESC.slice(0, 40)}): return qty ${qty} is more than the balance ${p.BAL_QTY}` +
            (p.RETURNED_QTY > 0 ? ` (${p.RETURNED_QTY} already returned).` : "."));
        }
        let cost = p.UNIT_COST;
        if (rateEdit) {
          cost = Number(it.UNIT_COST);
          if (!Number.isFinite(cost) || cost <= 0) {
            throw new UserError(`PJV line ${key} (${p.SUP_ITEM_DESC.slice(0, 40)}): enter a rate above zero.`);
          }
          cost = r3(cost);
        }
        let discAmt;
        if (s(it.DISC_EDIT).toUpperCase() === "Y") {
          discAmt = Number(it.DISCOUNT);
          const gross = r2(qty * cost);
          if (!Number.isFinite(discAmt) || discAmt < 0) {
            throw new UserError(`PJV line ${key} (${p.SUP_ITEM_DESC.slice(0, 40)}): discount can't be negative.`);
          }
          discAmt = r2(discAmt);
          if (discAmt > gross + 0.005) {
            throw new UserError(`PJV line ${key} (${p.SUP_ITEM_DESC.slice(0, 40)}): discount ${discAmt.toFixed(2)} is more than the gross ${gross.toFixed(2)}.`);
          }
        }
        const m = calcLine(qty, cost, p.DISC_UNIT, p.VAT_PERC, discAmt);
        return { p, qty, cost, sr: String(i + 1), ...m };
      });

      const sum = (k) => r2(lines.reduce((t, l) => t + l[k], 0));
      const tot = { gross: sum("gross"), disc: sum("disc"), taxable: sum("taxable"), vat: sum("vat") };
      tot.roundOff = roundOff;
      tot.net = r2(tot.taxable + tot.vat + roundOff);   // what the supplier is debited with
      const invDate = pjv.hdr.INV_DATE || null;

      // Header
      if (isAdd) {
        for (let attempt = 0; ; attempt++) {
          pretNo = await nextNo(conn);
          try {
            await conn.query(
              `INSERT INTO pret_ns_hdr (PRET_NO, PRET_DATE, SUP_CODE, PJV_NO, INV_NO, INV_DATE, NARRATION,
                 GROSS_AMT, DISCOUNT, TAXABLE_AMT, VAT_AMOUNT, ROUND_OFF, NET_AMOUNT, CAN_CEL, CREATED_BY, CREATED_ON)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'N',?,NOW())`,
              [pretNo, pretDate, supCode, pjvNo, s(pjv.hdr.INV_NO) || null, invDate, s(hdr.NARRATION).slice(0, 150) || null,
                tot.gross, tot.disc, tot.taxable, tot.vat, tot.roundOff, tot.net, user]);
            break;
          } catch (e) {
            if (e.code === "ER_DUP_ENTRY" && attempt < 5) continue;   // someone took the number — try the next
            throw e;
          }
        }
      } else {
        await conn.query(
          `UPDATE pret_ns_hdr SET PRET_DATE=?, SUP_CODE=?, PJV_NO=?, INV_NO=?, INV_DATE=?, NARRATION=?,
             GROSS_AMT=?, DISCOUNT=?, TAXABLE_AMT=?, VAT_AMOUNT=?, ROUND_OFF=?, NET_AMOUNT=?, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW()
           WHERE PRET_NO=?`,
          [pretDate, supCode, pjvNo, s(pjv.hdr.INV_NO) || null, invDate, s(hdr.NARRATION).slice(0, 150) || null,
            tot.gross, tot.disc, tot.taxable, tot.vat, tot.roundOff, tot.net, user, pretNo]);
        await conn.query(`DELETE FROM pret_ns_items WHERE PRET_NO = ?`, [pretNo]);
      }

      await conn.query(
        `INSERT INTO pret_ns_items (PRET_NO, SR_NO, PJV_SR_NO, JOB_NO, PANEL_NO, LOC_CODE, ITEM_CODE, PART_NO,
           SUP_ITEM_DESC, QTY, ITEM_UNIT, UNIT_COST, CR_CODE, GROSS_AMT, DISCOUNT, VAT_PERC, VAT_AMOUNT, AMOUNT)
         VALUES ?`,
        [lines.map((l) => [pretNo, l.sr, l.p.PJV_SR_NO, l.p.JOB_NO || null, l.p.PANEL_NO || null, l.p.LOC_CODE || null,
          l.p.ITEM_CODE || null, l.p.PART_NO || null, l.p.SUP_ITEM_DESC || null, l.qty, l.p.ITEM_UNIT || null,
          l.cost, l.p.DR_CODE, l.gross, l.disc, l.p.VAT_PERC, l.vat, l.amount])]);

      // G/L — replace whatever this voucher posted before.
      const crByAc = new Map();
      lines.forEach((l) => crByAc.set(l.p.DR_CODE, r2((crByAc.get(l.p.DR_CODE) || 0) + l.taxable)));
      const gl = [{ ac: supCode, dc: "D", amt: tot.net }];
      crByAc.forEach((amt, ac) => { if (amt !== 0) gl.push({ ac, dc: "C", amt }); });
      if (tot.vat !== 0) gl.push({ ac: VAT_AC, dc: "C", amt: tot.vat });
      if (roundOff !== 0) gl.push({ ac: ROUND_OFF_AC, dc: roundOff > 0 ? "C" : "D", amt: Math.abs(roundOff) });

      const narration = `Pur. Return (NS) agst PJV ${pjvNo}`;
      const narration1 = `Inv ${s(pjv.hdr.INV_NO)} ${dmy(pjv.hdr.INV_DATE)}`.trim();
      await postGl(conn, pretNo, pretDate, gl, narration, narration1, user);

      // adj_dtl — the return settles the PJV by its net amount
      await postAdj(conn, {
        pretNo, pretDate, supCode, pjvNo, pjvDate: pjv.hdr.PJV_DATE || null, netAmt: tot.net,
      });

      await conn.commit();
      res.json({
        ok: true, PRET_NO: pretNo, totals: tot,
        message: `Purchase Return ${pretNo} ${isAdd ? "saved" : "updated"} — Net ${tot.net.toFixed(2)} debited to ${supCode}`,
      });
    } catch (e) {
      if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
      if (!(e instanceof UserError)) console.error("save-pretns", e);
      res.status(e.status || 500).json({ message: e.sqlMessage || e.message || "Save failed" });
    } finally {
      if (conn) conn.release();
    }
  });

  /**
   * The only place that writes tran_acc. If your tran_acc has other NOT NULL
   * columns (or SR_NO is named differently), line this up with save-ngp's insert.
   */
  // tran_acc: NARRATION1 = "Pur. Return (NS) agst PJV …", NARRATION2 = supplier Inv no + date
  // (both varchar(80)); USERNAME / TRANS_DATE / TRANS_TIME = who posted it and when.
  async function postGl(conn, vchrNo, date, gl, narration1, narration2, user) {
    await conn.query(`DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?`, [PRET_TRAN_TYPE, vchrNo]);
    const dr = r2(gl.filter((g) => g.dc === "D").reduce((t, g) => t + g.amt, 0));
    const cr = r2(gl.filter((g) => g.dc === "C").reduce((t, g) => t + g.amt, 0));
    if (dr !== cr) throw new Error(`G/L not balanced (Dr ${dr} / Cr ${cr})`);
    const now = new Date();
    const hhmmss = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
    await conn.query(
      `INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, SR_NO, DATTE, ACC_CODE, DB_CR, AMOUNT,
         NARRATION1, NARRATION2, USERNAME, TRANS_DATE, TRANS_TIME) VALUES ?`,
      [gl.map((g, i) => [PRET_TRAN_TYPE, vchrNo, String(i + 1), date, g.ac, g.dc, g.amt,
        s(narration1).slice(0, 80), s(narration2).slice(0, 80) || null, user, now, hhmmss])]);
  }

  /**
   * adj_dtl settlement row of a return (one row: return → PJV). Removes what the
   * return settled before, so an EDIT replaces it instead of adding a second row.
   */
  async function clearAdj(conn, pretNo) {
    await conn.query(`DELETE FROM adj_dtl WHERE SOURCE_TYPE = ? AND SOURCE_DOC = ?`, [PRET_TRAN_TYPE, pretNo]);
  }
  async function postAdj(conn, { pretNo, pretDate, supCode, pjvNo, pjvDate, netAmt }) {
    await clearAdj(conn, pretNo);
    const amt = r2(netAmt);
    if (amt <= 0) return;
    const [per] = await conn.query(`SELECT MAIN_SR_NO FROM ac_period LIMIT 1`);
    await conn.query(
      `INSERT INTO adj_dtl (SOURCE_DOC, SOURCE_TYPE, SOURCE_DATE, ACC_CODE,
         STLD_DOC, STLD_TYPE, STLD_DATE, STLD_AMT, STLD_DBCR, MAIN_SR_NO)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [pretNo, PRET_TRAN_TYPE, pretDate, supCode,
        pjvNo, PJV_STLD_TYPE, pjvDate, amt, ADJ_DBCR, per[0]?.MAIN_SR_NO ?? null]);
  }

  // ── Posted G/L lines ─────────────────────────────────────────────────────
  router.get("/pretns-gl/:pretNo", async (req, res) => {
    try {
      const [rows] = await db.query(
        `SELECT t.ACC_CODE, a.AC_HEAD, t.DB_CR, t.AMOUNT
           FROM tran_acc t
           LEFT JOIN ac_list a ON a.AC_CODE = t.ACC_CODE
          WHERE t.TRAN_TYPE = ? AND t.VCHR_NO = ?
          ORDER BY t.DB_CR DESC, t.srno_row_id`, [PRET_TRAN_TYPE, s(req.params.pretNo)]);
      res.json(rows);
    } catch (e) { console.error("pretns-gl", e); res.status(500).json({ message: e.message }); }
  });

  // ── InfoGrid list (/InfoGrid/PRET_NS_HDR/01) ─────────────────────────────
  // InfoGrid appends the list category (/01) and, with PERIOD_COL set, sends
  // ?fromDate=&toDate= (yyyy-mm-dd or dd/mm/yyyy). Dates go out as dd/mm/yyyy,
  // the shape InfoGrid's chart, date filter and period lock read.
  const toIso = (v) => {
    const t = s(v);
    let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
    return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
  };
  router.get("/pretns-list/:cat?", async (req, res) => {
    const from = toIso(req.query.fromDate);
    const to = toIso(req.query.toDate);
    try {
      const [rows] = await db.query(
        `SELECT r.PRET_NO,
                DATE_FORMAT(r.PRET_DATE,'%d/%m/%Y') AS PRET_DATE,
                r.PJV_NO, r.SUP_CODE, s.SUP_NAME, r.INV_NO,
                DATE_FORMAT(r.INV_DATE,'%d/%m/%Y') AS INV_DATE,
                r.NARRATION, r.GROSS_AMT, r.DISCOUNT, r.VAT_AMOUNT,
                r.NET_AMOUNT AS AMOUNT,
                r.CREATED_BY, DATE_FORMAT(r.CREATED_ON,'%d/%m/%Y %H:%i') AS CREATED_ON,
                r.LAST_EDITED_BY, DATE_FORMAT(r.LAST_EDITED_ON,'%d/%m/%Y %H:%i') AS LAST_EDITED_ON
           FROM pret_ns_hdr r
           LEFT JOIN sup_mst s ON s.SUP_CODE = r.SUP_CODE
          WHERE COALESCE(r.CAN_CEL,'N') <> 'Y'
            AND (? IS NULL OR r.PRET_DATE >= ?)
            AND (? IS NULL OR r.PRET_DATE <= ?)
          ORDER BY r.PRET_DATE DESC, r.PRET_NO DESC`,
        [from, from, to, to]);
      // DECIMALs come back as strings — send numbers so the Total row adds them
      res.json(rows.map((r) => ({
        ...r,
        GROSS_AMT: num(r.GROSS_AMT), DISCOUNT: num(r.DISCOUNT),
        VAT_AMOUNT: num(r.VAT_AMOUNT), AMOUNT: num(r.AMOUNT),
      })));
    } catch (e) { console.error("pretns-list", e); res.status(500).json({ message: e.message }); }
  });

  // ── Delete a return (header, lines, its G/L and adj_dtl) ─────────────────
  // The PJV balance comes back automatically: balances are summed from pret_ns_items.
  // A closed period still stops it through the tran_acc triggers.
  router.delete("/pretns/:pretNo", async (req, res) => {
    const pretNo = s(req.params.pretNo);
    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();
      const [ex] = await conn.query(`SELECT PRET_NO FROM pret_ns_hdr WHERE PRET_NO = ? FOR UPDATE`, [pretNo]);
      if (!ex.length) throw new UserError(`Purchase Return ${pretNo} not found.`);
      await conn.query(`DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?`, [PRET_TRAN_TYPE, pretNo]);
      await clearAdj(conn, pretNo);              // the PJV's settled amount goes back too
      await conn.query(`DELETE FROM pret_ns_items WHERE PRET_NO = ?`, [pretNo]);
      await conn.query(`DELETE FROM pret_ns_hdr WHERE PRET_NO = ?`, [pretNo]);
      await conn.commit();
      res.json({ ok: true, message: `Purchase Return ${pretNo} deleted` });
    } catch (e) {
      if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
      if (!(e instanceof UserError)) console.error("delete pretns", e);
      res.status(e.status || 500).json({ message: e.sqlMessage || e.message || "Delete failed" });
    } finally {
      if (conn) conn.release();
    }
  });

  // ── Account heads for the preview ────────────────────────────────────────
  router.get("/pretns-acheads", async (req, res) => {
    const codes = s(req.query.codes).split(",").map(s).filter(Boolean).slice(0, 50);
    if (!codes.length) return res.json([]);
    try {
      const [rows] = await db.query(`SELECT AC_CODE, AC_HEAD FROM ac_list WHERE AC_CODE IN (?)`, [codes]);
      res.json(rows);
    } catch (e) { console.error("pretns-acheads", e); res.status(500).json({ message: e.message }); }
  });

  return router;
};

module.exports.settings = { PRET_TRAN_TYPE, VAT_AC, DEFAULT_PUR_AC, ROUND_OFF_AC, MAX_ROUND_OFF };
