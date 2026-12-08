// routes/bankStEntry.js — Bank Statement Entries (RV / PV / Bank-charge JV from the statement)
// Register in HayatDb.js:  app.use("/api", require("./routes/bankStEntry")(connection));
// Needs:                   npm i pdfjs-dist@4   (statement PDF is read on the server, rakStatementPdf.js)
//
//   GET  /api/bank-st-entry/config
//   GET  /api/bank-st-entry/ac-search?q=
//   POST /api/bank-st-entry/parse-pdf        (body = PDF bytes)                → statement rows
//   POST /api/bank-st-entry/check            { bankCode, refs[] }      → posted refs + saved rules
//   GET  /api/bank-st-entry/open-docs/:acCode?side=C|S                 → open invoices for settlement
//   POST /api/bank-st-entry/generate         { bankCode, user, vouchers[], jvDays[], rules[] }

const express = require("express");
const { parseRakStatement } = require("./rakStatementPdf");

// ── CHECK THESE AGAINST YOUR DATABASE ─────────────────────────────────────────
const CFG = {
  TT: { RV: "03", PV: "04", JV: "05" },
  // JV numbers are unique across JV types: list every tran type that shares the JV series.
  JV_SERIES: ["05"],
  VCHR_LEN: 10,                                   // tran_acc.VCHR_NO is varchar(10), zero-padded
  INPUT_VAT_ACC: process.env.INPUT_VAT_ACC || "", // Input VAT G/L code for "INCL. VAT" charges
  NARR_LEN: 100,                                  // tran_acc.NARRATION1/2 length
  REF_LEN: 30,                                    // tran_acc.REF_NO / vouchers.REF_NO length
};
// vouchers header columns written on each new voucher
const VOUCHER_COLS = ["TRAN_TYPE", "VCHR_NO", "VCHR_DATE", "NARRATION", "REF_NO", "CREATED_BY", "CREATED_ON"];
// ──────────────────────────────────────────────────────────────────────────────

const isCustomer = (c) => /^.[A-Za-z]{2}/.test(c || "");
const isSupplier = (c) => /^.[A-Za-z][0-9]/.test(c || "");
const cut = (s, n) => String(s ?? "").slice(0, n);
const r2 = (n) => Math.round(Number(n) * 100) / 100;

module.exports = function (connection) {
  const router = express.Router();
  const pool = () => connection.promise();

  // PDF bytes in the body (Content-Type: application/pdf) — not JSON, so the global
  // express.json() size limit does not apply.
  router.post("/bank-st-entry/parse-pdf",
    express.raw({ type: "application/pdf", limit: "25mb" }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).send("No PDF received");
      try {
        res.json(await parseRakStatement(req.body));
      } catch (e) {
        res.status(422).send(`Could not read the PDF: ${e.message}`);
      }
    });

  router.get("/bank-st-entry/config", async (_req, res) => {
    try {
      let inputVatHead = "";
      if (CFG.INPUT_VAT_ACC) {
        const [r] = await pool().query("SELECT AC_HEAD FROM ac_list WHERE AC_CODE = ?", [CFG.INPUT_VAT_ACC]);
        inputVatHead = r[0]?.AC_HEAD || "";
      }
      res.json({ inputVatAcc: CFG.INPUT_VAT_ACC, inputVatHead, tt: CFG.TT });
    } catch (e) { res.status(500).send(e.message); }
  });

  router.get("/bank-st-entry/ac-search", async (req, res) => {
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return res.json([]);
    try {
      const like = `%${q}%`;
      const [rows] = await pool().query(
        `SELECT AC_CODE, AC_HEAD FROM ac_list
          WHERE AC_CODE LIKE ? OR AC_HEAD LIKE ?
          ORDER BY (AC_CODE = ?) DESC, AC_HEAD LIMIT 60`, [like, like, q]);
      res.json(rows.map(r => ({
        code: r.AC_CODE, head: r.AC_HEAD,
        kind: isCustomer(r.AC_CODE) ? "C" : isSupplier(r.AC_CODE) ? "S" : "G",
      })));
    } catch (e) { res.status(500).send(e.message); }
  });

  router.post("/bank-st-entry/check", async (req, res) => {
    const { bankCode, refs = [] } = req.body || {};
    if (!bankCode) return res.status(400).send("bankCode required");
    try {
      let posted = [];
      if (refs.length) {
        const [r] = await pool().query(
          `SELECT DISTINCT REF_NO, TRAN_TYPE, VCHR_NO FROM tran_acc
            WHERE ACC_CODE = ? AND REF_NO IN (?)`, [bankCode, refs]);
        posted = r;
      }
      const [rules] = await pool().query(
        `SELECT KEY_TYPE, RULE_KEY, NEED_WORD, ENTRY_TYPE, ACC_CODE, ACC_HEAD, VAT_SPLIT
           FROM bank_st_rule WHERE BANK_CODE = ?
          ORDER BY USE_COUNT DESC, IFNULL(LAST_EDITED_ON, CREATED_ON) DESC`, [bankCode]);
      res.json({ posted, rules });
    } catch (e) { res.status(500).send(e.message); }
  });

  // Open documents of a party: customer = Dr lines, supplier = Cr lines, less what adj_dtl has settled.
  router.get("/bank-st-entry/open-docs/:acCode", async (req, res) => {
    const acCode = req.params.acCode;
    const dbcr = req.query.side === "S" ? "C" : "D";
    try {
      const [rows] = await pool().query(
        `SELECT t.TRAN_TYPE, t.VCHR_NO, DATE_FORMAT(t.DATTE,'%Y-%m-%d') AS DT, t.NARRATION1, t.AMOUNT,
                t.AMOUNT - IFNULL((SELECT SUM(a.STLD_AMT) FROM adj_dtl a
                                    WHERE a.ACC_CODE = t.ACC_CODE AND a.STLD_DOC = t.VCHR_NO
                                      AND a.STLD_TYPE = t.TRAN_TYPE), 0) AS BAL
           FROM tran_acc t
          WHERE t.ACC_CODE = ? AND t.DB_CR = ?
         HAVING BAL > 0.005
          ORDER BY t.DATTE, t.VCHR_NO
          LIMIT 500`, [acCode, dbcr]);
      res.json(rows.map(r => ({ ...r, AMOUNT: Number(r.AMOUNT), BAL: r2(r.BAL) })));
    } catch (e) { res.status(500).send(e.message); }
  });

  // ── Generate ────────────────────────────────────────────────────────────────
  // vouchers[] : { kind:'RV'|'PV', date, ref, desc, amount, accCode, settle:[{tranType,vchrNo,amt}] }
  // jvDays[]   : { date, lines:[{ ref, desc, amount, accCode, vatSplit }] }   one JV per day
  // rules[]    : { keyType, ruleKey, needWord, entryType, accCode, accHead, vatSplit }
  router.post("/bank-st-entry/generate", async (req, res) => {
    const { bankCode, user = "ERP_USER", vouchers = [], jvDays = [], rules = [] } = req.body || {};
    if (!bankCode) return res.status(400).send("bankCode required");
    if (!vouchers.length && !jvDays.length) return res.status(400).send("Nothing selected");

    // validate input before touching the database
    for (const v of vouchers) {
      if (!["RV", "PV"].includes(v.kind) || !v.accCode || !(Number(v.amount) > 0) || !v.ref)
        return res.status(400).send(`Incomplete line ${v.ref || ""}`);
      const st = (v.settle || []).reduce((s, x) => s + Number(x.amt || 0), 0);
      if (st - Number(v.amount) > 0.005) return res.status(400).send(`Settlement exceeds amount on ${v.ref}`);
    }
    for (const d of jvDays) for (const l of d.lines) {
      if (!l.accCode || !(Number(l.amount) > 0) || !l.ref) return res.status(400).send(`Incomplete charge line ${l.ref || ""}`);
      if (l.vatSplit && !CFG.INPUT_VAT_ACC) return res.status(400).send("INPUT_VAT_ACC is not set on the server");
    }

    for (let attempt = 1; attempt <= 3; attempt++) {
      const conn = await pool().getConnection();
      try {
        await conn.beginTransaction();
        const created = await generate(conn, { bankCode, user, vouchers, jvDays, rules });
        await conn.commit();
        conn.release();
        return res.json({ ok: true, created });
      } catch (e) {
        await conn.rollback().catch(() => {});
        conn.release();
        if (e.code === "ER_DUP_ENTRY" && attempt < 3) continue;  // number taken by another user — retry
        return res.status(e.status || 500).send(e.message);
      }
    }
  });

  async function generate(conn, { bankCode, user, vouchers, jvDays, rules }) {
    const [[per]] = await conn.query("SELECT START_DATE, END_DATE, Main_sr_no AS MSR FROM ac_period");
    const ds = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
    const pFrom = ds(per.START_DATE), pTo = ds(per.END_DATE), msr = per.MSR;
    const allDates = [...vouchers.map(v => v.date), ...jvDays.map(d => d.date)];
    const bad = allDates.find(d => d < pFrom || d > pTo);
    if (bad) throw Object.assign(new Error(`Date ${bad} is outside the accounting period ${pFrom} – ${pTo}`), { status: 400 });

    // duplicate check inside the transaction
    const refs = [...vouchers.map(v => v.ref), ...jvDays.flatMap(d => d.lines.map(l => l.ref))].map(r => cut(r, CFG.REF_LEN));
    const [dup] = await conn.query(
      "SELECT REF_NO, TRAN_TYPE, VCHR_NO FROM tran_acc WHERE ACC_CODE = ? AND REF_NO IN (?) LIMIT 5", [bankCode, refs]);
    if (dup.length)
      throw Object.assign(new Error(`Already posted: ${dup.map(d => `${d.REF_NO} (${d.TRAN_TYPE}/${d.VCHR_NO})`).join(", ")}`), { status: 409 });

    // next numbers — MAX+1 from the vouchers header, PK catches a clash (caller retries)
    const nextNo = {};
    const seriesOf = (tt) => (tt === CFG.TT.JV ? CFG.JV_SERIES : [tt]);
    const take = async (tt) => {
      if (nextNo[tt] === undefined) {
        const [[m]] = await conn.query(
          "SELECT IFNULL(MAX(CAST(VCHR_NO AS UNSIGNED)),0) AS N FROM vouchers WHERE TRAN_TYPE IN (?)", [seriesOf(tt)]);
        nextNo[tt] = Number(m.N);
      }
      nextNo[tt] += 1;
      return String(nextNo[tt]).padStart(CFG.VCHR_LEN, "0");
    };

    const insVoucher = (tt, no, date, narr, ref) => {
      const vals = { TRAN_TYPE: tt, VCHR_NO: no, VCHR_DATE: date, NARRATION: cut(narr, CFG.NARR_LEN), REF_NO: cut(ref, CFG.REF_LEN), CREATED_BY: user, CREATED_ON: new Date() };
      return conn.execute(
        `INSERT INTO vouchers (${VOUCHER_COLS.join(",")}) VALUES (${VOUCHER_COLS.map(() => "?").join(",")})`,
        VOUCHER_COLS.map(c => vals[c]));
    };
    const insTran = (tt, no, date, sr, acc, amt, dbcr, n1, ref) => conn.execute(
      `INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, DATTE, SR_NO, ACC_CODE, AMOUNT, DB_CR, NARRATION1, NARRATION2, REF_NO, MAIN_SR_NO)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [tt, no, date, sr, acc, r2(amt), dbcr, cut(n1, CFG.NARR_LEN), cut(`Bank St. ${ref}`, CFG.NARR_LEN), cut(ref, CFG.REF_LEN), msr]);

    const created = [];

    // RV / PV — one voucher per statement line
    for (const v of vouchers) {
      const tt = CFG.TT[v.kind];
      const no = await take(tt);
      const amt = r2(v.amount);
      await insVoucher(tt, no, v.date, v.desc, v.ref);
      if (v.kind === "RV") {
        await insTran(tt, no, v.date, 1, bankCode, amt, "D", v.desc, v.ref);
        await insTran(tt, no, v.date, 2, v.accCode, amt, "C", v.desc, v.ref);
      } else {
        await insTran(tt, no, v.date, 1, v.accCode, amt, "D", v.desc, v.ref);
        await insTran(tt, no, v.date, 2, bankCode, amt, "C", v.desc, v.ref);
      }
      let settled = 0;
      for (const s of v.settle || []) {
        const a = r2(s.amt);
        if (a <= 0) continue;
        await conn.execute(
          `INSERT INTO adj_dtl (SOURCE_DOC, SOURCE_TYPE, SOURCE_DATE, ACC_CODE, STLD_DOC, STLD_TYPE, STLD_AMT, STLD_DBCR, STLD_DATE, MAIN_SR_NO, REF_NO)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          [no, tt, v.date, v.accCode, s.vchrNo, s.tranType, a, v.kind === "RV" ? "C" : "D", v.date, msr, cut(v.ref, CFG.REF_LEN)]);
        settled += a;
      }
      const left = r2(amt - settled);
      if (v.kind === "RV" && isCustomer(v.accCode) && left > 0.005) {
        await conn.execute(
          `INSERT INTO rcp_on_acc (DOC_NO, DOC_TYPE, DOC_DATE, CUST_CODE, AMOUNT, DB_CR, STLD_AMT, STLD_TYPE, MAIN_SR_NO)
           VALUES (?,?,?,?,?,?,?,?,?)`, [no, tt, v.date, v.accCode, left, "C", 0, null, msr]);
      }
      created.push({ ref: v.ref, tranType: tt, vchrNo: no });
    }

    // Bank charges — one JV per day; each charge its own Dr (and VAT) line and its own Cr bank line
    for (const d of jvDays) {
      const tt = CFG.TT.JV;
      const no = await take(tt);
      await insVoucher(tt, no, d.date, `Bank charges ${d.date}`, d.lines.map(l => l.ref).join(","));
      let sr = 0;
      for (const l of d.lines) {
        const amt = r2(l.amount);
        const base = l.vatSplit ? r2(amt / 1.05) : amt;
        const vat = r2(amt - base);
        await insTran(tt, no, d.date, ++sr, l.accCode, base, "D", l.desc, l.ref);
        if (vat > 0) await insTran(tt, no, d.date, ++sr, CFG.INPUT_VAT_ACC, vat, "D", `VAT on ${l.desc}`, l.ref);
        await insTran(tt, no, d.date, ++sr, bankCode, amt, "C", l.desc, l.ref);
        created.push({ ref: l.ref, tranType: tt, vchrNo: no });
      }
    }

    // learn rules
    for (const r of rules) {
      if (!r.ruleKey || !r.accCode) continue;
      await conn.execute(
        `INSERT INTO bank_st_rule (BANK_CODE, KEY_TYPE, RULE_KEY, NEED_WORD, ENTRY_TYPE, ACC_CODE, ACC_HEAD, VAT_SPLIT, CREATED_BY, CREATED_ON)
         VALUES (?,?,?,?,?,?,?,?,?,NOW())
         ON DUPLICATE KEY UPDATE ACC_CODE=VALUES(ACC_CODE), ACC_HEAD=VALUES(ACC_HEAD),
           VAT_SPLIT=VALUES(VAT_SPLIT), USE_COUNT=USE_COUNT+1, LAST_EDITED_BY=VALUES(CREATED_BY), LAST_EDITED_ON=NOW()`,
        [bankCode, r.keyType, cut(r.ruleKey, 60), cut(r.needWord || "", 20), r.entryType, r.accCode, cut(r.accHead, 100), r.vatSplit ? "Y" : "N", user]);
    }
    return created;
  }

  return router;
};
