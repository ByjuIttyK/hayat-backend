// =====================================================================
// stlApi.js — Short Term Loan (STL) register + AI scan of bank advice
// Register in HayatDb.js:
//    const stlApi = require("./routes/stlApi");
//    app.use("/api", stlApi(connection));
// Needs: multer (already used for uploads), GEMINI_API_KEY in .env
//        optional GEMINI_MODEL (default gemini-2.5-flash)
// =====================================================================
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const ATTACH_DIR = path.join(__dirname, "..", "uploads", "stl");
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const OK_MIME = ["application/pdf", "image/png", "image/jpeg", "image/jpg", "image/webp"];

// ---------- helpers ----------
const MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const p2 = (v) => String(v).padStart(2, "0");

// accepts dd/mm/yyyy, yyyy-mm-dd, dd-MON-yyyy  -> yyyy-mm-dd (or null)
function toDb(d) {
  if (!d) return null;
  const s = String(d).trim();
  let m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return `${m[1]}-${p2(m[2])}-${p2(m[3])}`;
  if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/))) return `${m[3]}-${p2(m[2])}-${p2(m[1])}`;
  if ((m = s.match(/^(\d{1,2})[\-\s]([A-Za-z]{3})[A-Za-z]*[\-\s](\d{4})$/))) {
    const mo = MON[m[2].toUpperCase()];
    if (mo) return `${m[3]}-${p2(mo)}-${p2(m[1])}`;
  }
  return null;
}
const toDmy = (iso) => {
  const m = iso && String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
};
const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ""));
  return isNaN(n) ? null : n;
};
const str = (v, len) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim().slice(0, len));
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// ---------- monthly interest ----------
// The bank debits STL interest every month. The total interest is shared over the instalments by days.
//   "VALUE_DAY" : every month on the value-date day (26/10 -> 26/11, 26/12 ...), the last one at maturity
//   "MONTH_END" : on the last day of every month, the last one at maturity
// Keep the same setting in hooks/useStlEntry.ts (INT_BASIS).
const INT_BASIS = "VALUE_DAY";
function interestPlan(valueIso, matIso, total) {
  const amt = Number(total) || 0;
  if (!valueIso || !matIso || !(amt > 0)) return [];
  const days = dayDiff(valueIso, matIso);
  if (!(days > 0)) return [];
  const [y, m, d] = valueIso.split("-").map(Number);
  const cuts = [];
  for (let k = 0; k < 120; k++) {
    const last = new Date(Date.UTC(y, m + k, 0)).getUTCDate(); // last day of month (value month + k)
    const iso = new Date(Date.UTC(y, m - 1 + k, INT_BASIS === "MONTH_END" ? last : Math.min(d, last))).toISOString().slice(0, 10);
    if (iso >= matIso) break;
    if (iso > valueIso) cuts.push(iso);
  }
  cuts.push(matIso);
  let done = 0;
  return cuts.map((D) => {
    const upTo = Math.round((amt * dayDiff(valueIso, D) / days) * 100) / 100;
    const A = Math.round((upTo - done) * 100) / 100;
    done = upTo;
    return { D, A };
  });
}

const getUser = (req) =>
  String(req.user?.username || req.user?.user_name || req.user?.userId || req.body?.USER || "system").slice(0, 30);
const userErr = (msg) => Object.assign(new Error(msg), { userErr: true });

// header columns: [name, type, maxLen]
const HDR = [
  ["STL_DATE", "D"], ["BANK_ACC_CODE", "S", 20], ["BANK_NAME", "S", 100], ["FACILITY_TYPE", "S", 60],
  ["BANK_REF", "S", 60], ["YOUR_REF", "S", 40], ["CUSTOMER_ID", "S", 20], ["TRAN_DATE", "D"],
  ["VALUE_DATE", "D"], ["MATURITY_DATE", "D"], ["TENOR_DAYS", "N"], ["CURRENCY", "S", 3],
  ["PRINCIPAL_AMT", "N"], ["MARGIN_AMT", "N"], ["BASE_RATE", "N"],
  ["MARGIN_RATE", "N"], ["TOTAL_RATE", "N"], ["MIN_RATE", "N"], ["INTEREST_AMT", "N"],
  ["PROCESSING_FEE", "N"], ["PENAL_RATE_PRIN", "N"], ["PENAL_RATE_INT", "N"], ["SUP_CODE", "S", 20],
  ["BENEFICIARY", "S", 150], ["BENEF_BANK", "S", 150], ["CREDIT_ACCOUNT", "S", 40], ["SUP_INV_REF", "S", 60],
  ["STATUS", "S", 10], ["SETTLED_DATE", "D"], ["SETTLED_PRIN", "N"], ["SETTLED_INT", "N"],
  ["PENAL_INT", "N"], ["SETTLE_REF", "S", 40], ["REMARKS", "S", 500], ["AI_SCANNED", "S", 1],
];
const HDR_COLS = HDR.map((c) => c[0]);
const hdrValues = (h) =>
  HDR.map(([c, t, len]) => (t === "D" ? toDb(h[c]) : t === "N" ? num(h[c]) : str(h[c], len)));
const hdrSelect = HDR.map(([c, t]) => (t === "D" ? `DATE_FORMAT(h.${c},'%d/%m/%Y') ${c}` : `h.${c}`)).join(", ");

const AI_PROMPT = `You are reading a UAE bank advice for a short term loan / trade finance loan
(e.g. ADCB "Invoice Financing - Purchase", trust receipt, import loan).
Return ONLY a JSON object with these keys (use null when not present, numbers without commas,
rates as plain percent numbers e.g. 11.0, dates as yyyy-mm-dd):
{
 "BANK_NAME": full bank name, "BANK_SHORT": short bank name e.g. ADCB,
 "FACILITY_TYPE": the loan / product title e.g. "INVOICE FINANCING - PURCHASE",
 "BANK_REF": the bank's "OUR REFERENCE", "YOUR_REF": "YOUR REFERENCE", "CUSTOMER_ID": bank customer id,
 "TRAN_DATE", "VALUE_DATE", "MATURITY_DATE", "TENOR_DAYS": integer,
 "CURRENCY": 3-letter code, "PRINCIPAL_AMT", "MARGIN_AMT": margin recovered,
 "BASE_RATE", "MARGIN_RATE", "TOTAL_RATE", "MIN_RATE": minimum interest rate applied,
 "INTEREST_AMT": interest on principal, "PROCESSING_FEE": loan processing fees,
 "PENAL_RATE_PRIN", "PENAL_RATE_INT",
 "BENEFICIARY": beneficiary name, "BENEF_BANK": beneficiary bank, "CREDIT_ACCOUNT": credit account / IBAN,
 "SUP_INV_REF": supplier invoice number(s) if shown,
 "SCHEDULE": [ { "DUE_DATE": yyyy-mm-dd, "COMPONENT": "PRINCIPAL" | "INTEREST" | "FEE", "CURRENCY", "AMOUNT" } ]
}
Read the repayment schedule table carefully: each row has a due date, a component, a currency and an amount.`;

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();

  // ---------------------------------------------------------------- LOV
  // GET /api/stl-lov/accounts?kind=GL|SUP&q=
  router.get("/stl-lov/accounts", async (req, res) => {
    try {
      const q = `%${(req.query.q || "").trim()}%`;
      const sql =
        req.query.kind === "SUP"
          ? "SELECT sup_code CODE, sup_name NAME FROM sup_mst WHERE sup_code LIKE ? OR sup_name LIKE ? ORDER BY sup_name LIMIT 40"
          : "SELECT acc_code CODE, acc_head NAME FROM acc_mst WHERE acc_code LIKE ? OR acc_head LIKE ? ORDER BY acc_head LIMIT 40";
      const [rows] = await db.query(sql, [q, q]);
      res.json(rows);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------- LIST / REPORT
  // GET /api/stl/list?status=OPEN|SETTLED|CANCELLED|ALL&bank=&matFrom=&matTo=&asOn=&q=
  router.get("/stl/list", async (req, res) => {
    try {
      const asOn = toDb(req.query.asOn) || new Date().toISOString().slice(0, 10);
      const where = [];
      const args = [asOn];
      const status = (req.query.status || "OPEN").toUpperCase();
      if (status !== "ALL") { where.push("h.STATUS = ?"); args.push(status); }
      if (req.query.bank) { where.push("h.BANK_ACC_CODE = ?"); args.push(req.query.bank); }
      if (toDb(req.query.matFrom)) { where.push("h.MATURITY_DATE >= ?"); args.push(toDb(req.query.matFrom)); }
      if (toDb(req.query.matTo)) { where.push("h.MATURITY_DATE <= ?"); args.push(toDb(req.query.matTo)); }
      if (req.query.q) {
        where.push("(h.BANK_REF LIKE ? OR h.YOUR_REF LIKE ? OR h.BENEFICIARY LIKE ? OR h.SUP_INV_REF LIKE ?)");
        const q = `%${req.query.q}%`;
        args.push(q, q, q, q);
      }
      const [rows] = await db.query(
        `SELECT h.STL_NO, h.BANK_ACC_CODE, h.BANK_NAME, h.FACILITY_TYPE, h.BANK_REF, h.YOUR_REF,
                DATE_FORMAT(h.VALUE_DATE,'%d/%m/%Y') VALUE_DATE,
                DATE_FORMAT(h.MATURITY_DATE,'%d/%m/%Y') MATURITY_DATE,
                DATE_FORMAT(h.MATURITY_DATE,'%Y-%m') MAT_MONTH,
                h.TENOR_DAYS, h.CURRENCY, h.PRINCIPAL_AMT, h.MARGIN_AMT, h.INTEREST_AMT, h.PROCESSING_FEE, h.TOTAL_RATE,
                IFNULL(h.PRINCIPAL_AMT,0) + IFNULL(h.INTEREST_AMT,0) TOTAL_PAYABLE,
                h.SUP_CODE, COALESCE(h.BENEFICIARY, s.sup_name) BENEFICIARY, h.SUP_INV_REF, h.STATUS,
                DATE_FORMAT(h.SETTLED_DATE,'%d/%m/%Y') SETTLED_DATE,
                DATEDIFF(h.MATURITY_DATE, ?) DAYS_LEFT
           FROM stl_hdr h
           LEFT JOIN sup_mst s ON s.sup_code = h.SUP_CODE
          ${where.length ? "WHERE " + where.join(" AND ") : ""}
          ORDER BY h.MATURITY_DATE, h.STL_NO`,
        args
      );
      const [banks] = await db.query(
        `SELECT h.BANK_ACC_CODE CODE, MAX(COALESCE(a.acc_head, h.BANK_NAME)) NAME
           FROM stl_hdr h LEFT JOIN acc_mst a ON a.acc_code = h.BANK_ACC_CODE
          WHERE h.BANK_ACC_CODE IS NOT NULL GROUP BY h.BANK_ACC_CODE ORDER BY 2`
      );
      const [[co]] = await db.query("SELECT NAME FROM company LIMIT 1");
      res.json({ rows, banks, company: co?.NAME || "", asOn: toDmy(asOn) });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------- AI SCAN
  // POST /api/stl/ai-scan   (multipart, field "file")
  router.post("/stl/ai-scan", upload.single("file"), async (req, res) => {
    try {
      if (!req.file) throw userErr("No file received");
      const mime = req.file.mimetype === "image/jpg" ? "image/jpeg" : req.file.mimetype;
      if (!OK_MIME.includes(mime)) throw userErr("Upload the bank advice as PDF, PNG, JPG or WEBP");
      const key = process.env.GEMINI_API_KEY;
      if (!key) throw new Error("GEMINI_API_KEY is not set on the server");

      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{
              role: "user",
              parts: [
                { inline_data: { mime_type: mime, data: req.file.buffer.toString("base64") } },
                { text: AI_PROMPT },
              ],
            }],
            generationConfig: { responseMimeType: "application/json", temperature: 0 },
          }),
        }
      );
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error?.message || `AI service error ${r.status}`);
      const text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
      let ai;
      try {
        ai = JSON.parse(text.replace(/^\s*```(json)?/i, "").replace(/```\s*$/, ""));
      } catch {
        throw userErr("AI could not read this document — please check it is the STL advice");
      }

      // ---- normalise to screen format
      const f = {};
      for (const [c, t] of HDR) {
        if (ai[c] === undefined || ai[c] === null || ai[c] === "") continue;
        if (t === "D") f[c] = toDmy(toDb(ai[c]));
        else if (t === "N") f[c] = num(ai[c]);
        else f[c] = String(ai[c]).trim();
      }
      f.BANK_NAME = ai.BANK_SHORT || ai.BANK_NAME || null;
      f.CURRENCY = (f.CURRENCY || "AED").toUpperCase().slice(0, 3);
      f.AI_SCANNED = "Y";
      if (f.BENEFICIARY) f.BENEFICIARY = f.BENEFICIARY.replace(/\.+$/, "").trim();

      const vIso = toDb(f.VALUE_DATE);
      const mIso = toDb(f.MATURITY_DATE);
      const warnings = [];

      // ---- cross-checks
      if (vIso && mIso) {
        const d = dayDiff(vIso, mIso);
        if (!f.TENOR_DAYS) f.TENOR_DAYS = d;
        else if (Number(f.TENOR_DAYS) !== d) warnings.push(`Tenor on advice is ${f.TENOR_DAYS} days but dates give ${d} days`);
      }
      const rate = Math.max(Number(f.TOTAL_RATE || 0), Number(f.MIN_RATE || 0));
      if (f.PRINCIPAL_AMT && rate && f.TENOR_DAYS) {
        const calc = +((f.PRINCIPAL_AMT * rate) / 100 * f.TENOR_DAYS / 360).toFixed(2);
        if (!f.INTEREST_AMT) f.INTEREST_AMT = calc;
        else if (Math.abs(calc - f.INTEREST_AMT) > 1)
          warnings.push(`Interest on advice ${f.INTEREST_AMT} differs from calculated ${calc} (Actual/360 at ${rate}%)`);
      }

      let sched = (Array.isArray(ai.SCHEDULE) ? ai.SCHEDULE : [])
        .map((s, i) => ({
          SR_NO: i + 1,
          DUE_DATE: toDmy(toDb(s.DUE_DATE)),
          COMPONENT: String(s.COMPONENT || "PRINCIPAL").toUpperCase().includes("INT") ? "INTEREST"
            : String(s.COMPONENT || "").toUpperCase().includes("FEE") ? "FEE" : "PRINCIPAL",
          CURRENCY: (s.CURRENCY || f.CURRENCY).toUpperCase().slice(0, 3),
          AMOUNT: num(s.AMOUNT),
          PAID: "N",
        }))
        .filter((s) => s.AMOUNT);

      // one interest line for the whole loan -> monthly instalments (the bank debits interest every month)
      const ints = sched.filter((s) => s.COMPONENT === "INTEREST");
      if (ints.length === 1 && vIso && mIso) {
        const plan = interestPlan(vIso, mIso, ints[0].AMOUNT);
        if (plan.length > 1) {
          sched = [
            ...plan.map((p) => ({ ...ints[0], DUE_DATE: toDmy(p.D), AMOUNT: p.A })),
            ...sched.filter((s) => s.COMPONENT !== "INTEREST"),
          ].map((s, i) => ({ ...s, SR_NO: i + 1 }));
          warnings.push(`Interest ${ints[0].AMOUNT} is one line on the advice — split into ${plan.length} monthly instalments in the schedule`);
        }
      }

      // ---- duplicate check
      if (f.BANK_REF) {
        const [d] = await db.query("SELECT STL_NO FROM stl_hdr WHERE BANK_REF = ?", [f.BANK_REF]);
        if (d.length) warnings.unshift(`This advice is already entered as STL No ${d[0].STL_NO}`);
      }

      // ---- match bank loan G/L: previous STL of same bank first, then acc_mst
      let bankOptions = [];
      if (f.BANK_NAME) {
        const [prev] = await db.query(
          `SELECT h.BANK_ACC_CODE CODE, a.acc_head NAME FROM stl_hdr h
             JOIN acc_mst a ON a.acc_code = h.BANK_ACC_CODE
            WHERE h.BANK_NAME = ? ORDER BY h.STL_NO DESC LIMIT 1`, [f.BANK_NAME]);
        const [cand] = await db.query(
          `SELECT acc_code CODE, acc_head NAME,
                  (acc_head LIKE '%STL%' OR acc_head LIKE '%SHORT TERM%' OR acc_head LIKE '%LOAN%'
                   OR acc_head LIKE '%TRUST%' OR acc_head LIKE '%FINANC%') is_loan
             FROM acc_mst WHERE acc_head LIKE ? ORDER BY is_loan DESC, acc_head LIMIT 15`,
          [`%${f.BANK_NAME}%`]);
        bankOptions = [...prev, ...cand.filter((c) => !prev.some((p) => p.CODE === c.CODE))]
          .map(({ CODE, NAME }) => ({ CODE, NAME }));
        if (prev.length || (cand.length && cand[0].is_loan)) f.BANK_ACC_CODE = bankOptions[0].CODE;
      }

      // ---- match supplier: previous STL with same beneficiary, then sup_mst by name words
      let supOptions = [];
      if (f.BENEFICIARY) {
        const [prev] = await db.query(
          `SELECT h.SUP_CODE CODE, s.sup_name NAME FROM stl_hdr h JOIN sup_mst s ON s.sup_code = h.SUP_CODE
            WHERE h.BENEFICIARY = ? ORDER BY h.STL_NO DESC LIMIT 1`, [f.BENEFICIARY]);
        const words = f.BENEFICIARY.toUpperCase().split(/[^A-Z0-9]+/)
          .filter((w) => w.length > 2 && !["LLC", "THE", "GENERAL", "TRADING", "FZE", "FZCO", "LTD", "CO"].includes(w));
        let cand = [];
        if (words.length) {
          [cand] = await db.query(
            `SELECT sup_code CODE, sup_name NAME FROM sup_mst WHERE ${words.slice(0, 2).map(() => "UPPER(sup_name) LIKE ?").join(" AND ")} LIMIT 10`,
            words.slice(0, 2).map((w) => `%${w}%`));
          if (!cand.length)
            [cand] = await db.query("SELECT sup_code CODE, sup_name NAME FROM sup_mst WHERE UPPER(sup_name) LIKE ? LIMIT 10", [`%${words[0]}%`]);
        }
        supOptions = [...prev, ...cand.filter((c) => !prev.some((p) => p.CODE === c.CODE))];
        if (supOptions.length === 1 || prev.length) f.SUP_CODE = supOptions[0].CODE;
        else if (supOptions.length > 1) warnings.push("More than one supplier matches the beneficiary — please pick the right one");
        else warnings.push(`Beneficiary "${f.BENEFICIARY}" not found in supplier master`);
      }
      if (!f.BANK_ACC_CODE) warnings.push("Select the STL loan G/L account for this bank");

      res.json({ fields: f, sched, warnings, bankOptions, supOptions });
    } catch (e) {
      res.status(e.userErr ? 400 : 500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------- ATTACHMENT
  router.post("/stl/:no/attach", upload.single("file"), async (req, res) => {
    try {
      if (!req.file) throw userErr("No file received");
      const no = parseInt(req.params.no, 10);
      fs.mkdirSync(ATTACH_DIR, { recursive: true });
      const ext = (path.extname(req.file.originalname || "") || ".pdf").toLowerCase().replace(/[^.a-z0-9]/g, "");
      const name = `STL_${no}${ext}`;
      fs.writeFileSync(path.join(ATTACH_DIR, name), req.file.buffer);
      await db.query("UPDATE stl_hdr SET DOC_FILE = ? WHERE STL_NO = ?", [name, no]);
      res.json({ ok: true, DOC_FILE: name });
    } catch (e) {
      res.status(e.userErr ? 400 : 500).json({ error: e.message });
    }
  });

  router.get("/stl/:no/attach", async (req, res) => {
    try {
      const [[r]] = await db.query("SELECT DOC_FILE FROM stl_hdr WHERE STL_NO = ?", [parseInt(req.params.no, 10)]);
      const file = r?.DOC_FILE && path.join(ATTACH_DIR, path.basename(r.DOC_FILE));
      if (!file || !fs.existsSync(file)) return res.status(404).json({ error: "No advice attached" });
      res.sendFile(file);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------- GET ONE
  router.get("/stl/:no", async (req, res) => {
    try {
      const no = parseInt(req.params.no, 10);
      const [[hdr]] = await db.query(
        `SELECT h.STL_NO, ${hdrSelect}, h.DOC_FILE, a.acc_head BANK_ACC_NAME, s.sup_name SUP_NAME
           FROM stl_hdr h
           LEFT JOIN acc_mst a ON a.acc_code = h.BANK_ACC_CODE
           LEFT JOIN sup_mst s ON s.sup_code = h.SUP_CODE
          WHERE h.STL_NO = ?`, [no]);
      if (!hdr) return res.status(404).json({ error: `STL No ${no} not found` });
      const [sched] = await db.query(
        `SELECT SR_NO, DATE_FORMAT(DUE_DATE,'%d/%m/%Y') DUE_DATE, COMPONENT, CURRENCY, AMOUNT, PAID
           FROM stl_sched WHERE STL_NO = ? ORDER BY SR_NO`, [no]);
      res.json({ hdr, sched });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ---------------------------------------------------------------- SAVE
  // POST /api/stl/save  { mode: "ADD"|"EDIT", hdr: {...}, sched: [...] }
  router.post("/stl/save", async (req, res) => {
    const { mode, hdr = {}, sched = [] } = req.body || {};
    const user = getUser(req);
    let conn;
    try {
      // validation
      if (!hdr.BANK_ACC_CODE) throw userErr("Bank / loan account is required");
      if (!toDb(hdr.VALUE_DATE)) throw userErr("Value date is required");
      if (!toDb(hdr.MATURITY_DATE)) throw userErr("Maturity date is required");
      if (toDb(hdr.MATURITY_DATE) <= toDb(hdr.VALUE_DATE)) throw userErr("Maturity date must be after value date");
      if (!(num(hdr.PRINCIPAL_AMT) > 0)) throw userErr("Principal amount is required");
      if (hdr.STATUS === "SETTLED" && !toDb(hdr.SETTLED_DATE)) throw userErr("Settled date is required for a settled STL");
      hdr.TENOR_DAYS = dayDiff(toDb(hdr.VALUE_DATE), toDb(hdr.MATURITY_DATE));
      hdr.STATUS = hdr.STATUS || "OPEN";
      hdr.CURRENCY = hdr.CURRENCY || "AED";
      if (!hdr.STL_DATE) hdr.STL_DATE = toDmy(new Date().toISOString().slice(0, 10));

      conn = await db.getConnection();
      await conn.beginTransaction();

      const editNo = mode === "EDIT" ? parseInt(hdr.STL_NO, 10) : -1;
      if (hdr.BANK_REF) {
        const [d] = await conn.query("SELECT STL_NO FROM stl_hdr WHERE BANK_REF = ? AND STL_NO <> ?", [hdr.BANK_REF, editNo]);
        if (d.length) throw userErr(`Bank reference ${hdr.BANK_REF} is already entered in STL No ${d[0].STL_NO}`);
      }

      const vals = hdrValues(hdr);
      let stlNo = editNo;
      if (mode === "EDIT") {
        const [r] = await conn.query(
          `UPDATE stl_hdr SET ${HDR_COLS.map((c) => `${c} = ?`).join(", ")},
                  LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE STL_NO = ?`,
          [...vals, user, stlNo]);
        if (!r.affectedRows) throw userErr(`STL No ${stlNo} not found`);
      } else {
        for (let attempt = 0; ; attempt++) {
          const [[n]] = await conn.query("SELECT IFNULL(MAX(STL_NO),0) + 1 n FROM stl_hdr");
          stlNo = n.n;
          try {
            await conn.query(
              `INSERT INTO stl_hdr (STL_NO, ${HDR_COLS.join(", ")}, CREATED_BY, CREATED_ON)
               VALUES (?, ${HDR_COLS.map(() => "?").join(", ")}, ?, NOW())`,
              [stlNo, ...vals, user]);
            break;
          } catch (e) {
            if (e.code === "ER_DUP_ENTRY" && /PRIMARY/i.test(e.message) && attempt < 3) continue;
            throw e;
          }
        }
      }

      // schedule — rebuild; default to monthly interest + principal at maturity
      let lines = (sched || []).filter((s) => num(s.AMOUNT));
      if (!lines.length) {
        lines = interestPlan(toDb(hdr.VALUE_DATE), toDb(hdr.MATURITY_DATE), num(hdr.INTEREST_AMT))
          .map((p) => ({ DUE_DATE: p.D, COMPONENT: "INTEREST", AMOUNT: p.A }));
        lines.push({ DUE_DATE: hdr.MATURITY_DATE, COMPONENT: "PRINCIPAL", AMOUNT: hdr.PRINCIPAL_AMT });
      }
      await conn.query("DELETE FROM stl_sched WHERE STL_NO = ?", [stlNo]);
      const paidAll = hdr.STATUS === "SETTLED";
      const rows = lines.map((s, i) => [
        stlNo, i + 1, toDb(s.DUE_DATE) || toDb(hdr.MATURITY_DATE), str(s.COMPONENT, 12) || "PRINCIPAL",
        str(s.CURRENCY, 3) || hdr.CURRENCY, num(s.AMOUNT), paidAll ? "Y" : s.PAID === "Y" ? "Y" : "N",
      ]);
      await conn.query("INSERT INTO stl_sched (STL_NO, SR_NO, DUE_DATE, COMPONENT, CURRENCY, AMOUNT, PAID) VALUES ?", [rows]);

      await conn.commit();
      res.json({ ok: true, STL_NO: stlNo });
    } catch (e) {
      if (conn) await conn.rollback().catch(() => {});
      res.status(e.userErr ? 400 : 500).json({ error: e.message });
    } finally {
      if (conn) conn.release();
    }
  });

  // ---------------------------------------------------------------- DELETE
  router.delete("/stl/:no", async (req, res) => {
    try {
      const no = parseInt(req.params.no, 10);
      const [[r]] = await db.query("SELECT STATUS, DOC_FILE FROM stl_hdr WHERE STL_NO = ?", [no]);
      if (!r) throw userErr(`STL No ${no} not found`);
      if (r.STATUS === "SETTLED") throw userErr("A settled STL cannot be deleted");
      await db.query("DELETE FROM stl_hdr WHERE STL_NO = ?", [no]); // schedule cascades
      if (r.DOC_FILE) fs.rm(path.join(ATTACH_DIR, path.basename(r.DOC_FILE)), { force: true }, () => {});
      res.json({ ok: true });
    } catch (e) {
      res.status(e.userErr ? 400 : 500).json({ error: e.message });
    }
  });

  return router;
};

module.exports.interestPlan = interestPlan; // also used by cashFlowApi.js (Cash Flow Forecast)
