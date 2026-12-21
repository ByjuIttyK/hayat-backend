// routes/bankStEntry.js — Bank Statement Entries (RV / PV / Bank-charge JV from the statement)
// Register in HayatDb.js:  app.use("/api", require("./routes/bankStEntry")(connection));
// Needs:                   npm i pdfjs-dist@4   (statement PDF is read on the server, rakStatementPdf.js)
//
//   GET    /api/bank-st-entry/config
//   GET    /api/bank-st-entry/ac-search?q=
//   POST   /api/bank-st-entry/parse-pdf             (body = PDF bytes)               → statement rows
//   POST   /api/bank-st-entry/check                 { bankCode, refs[], lines[{ref,date}] } → posted refs + saved rules
//   GET    /api/bank-st-entry/next-nos                                       → provisional numbers
//   GET    /api/bank-st-entry/open-docs/:acCode?side=C|S                     → open invoices for settlement (+ due date)
//   GET    /api/bank-st-entry/overlap?bankCode=&from=&to=                    → saved batches covering that period
//
// 08-Dec-2026 — one statement upload = one BATCH (bank_st_batch + bank_st_batch_dtl), see bankStBatch.sql
//   GET    /api/bank-st-entry/list?from=&to=        list screen (BankStList) — one row per upload
//   GET    /api/bank-st-entry/batch/:no             batch + its lines (EDIT / VIEW)
//   POST   /api/bank-st-entry/batch/save            { batchNo?, version?, hdr, lines[] }          Save: batch only
//   POST   /api/bank-st-entry/batch/approve         { batchNo?, version?, hdr, lines[], rules[] } Save + post
//   POST   /api/bank-st-entry/batch/:no/approve     { version }  Approve from the list (the batch as saved)
//   POST   /api/bank-st-entry/batch/:no/revoke      { version }  delete its vouchers, back to Saved
//   DELETE /api/bank-st-entry/batch/:no?version=    batch and the vouchers it generated
//
//   Save    writes the batch and its lines. Nothing goes to vouchers / tran_acc.
//   Approve saves, then posts every ticked line that has a type and an account:
//             RV 03 / PV 04 — one voucher per line;  Bank charges JV 26 — one JV per voucher date.
//           The voucher no. is stored on the line (TRAN_TYPE, VCHR_NO). Approving again after an EDIT
//           regenerates each voucher whose content changed UNDER ITS STORED NUMBER; unchanged vouchers are
//           left untouched. A charge line moved to another date joins that date's JV (its number if the
//           batch has one, else a new one); a JV left with no lines is deleted. An unticked line loses its
//           voucher.
//   Locked  a voucher matched in Bank Reconciliation (gl_bank_txn_link), settled against by another
//           document (adj_dtl) or with its on-account balance used (rcp_on_acc) cannot be changed or
//           deleted from here — Save / Approve / Delete are refused until that is undone.
//   Period  every voucher created, changed or deleted must fall inside ac_period.
//   Revoke  deletes the vouchers and releases their numbers; the lines keep accounts, dates and ticks.
//   Users   bank_st_batch.VERSION: a batch changed by another user since it was opened is refused (409).
//   bank_st_entry_log is no longer written — bank_st_batch_dtl holds the same information.
//
// 09-Dec-2026 vouchers header filled for RV / PV, so the voucher opens complete in RvEntBank / PvEnt:
//   ACC_CODE = Dr a/c, CUST_CODE = Cr a/c   (PV: party / bank · RV: bank / party)
//   AMOUNT = AMOUNT_FRGN = the line amount, CUR_CODE = 01 (AED), CONV_RATE = 1
//   PAID_TO (PV) = bank_st_batch_dtl.PAID_TO — entered on the screen, defaults to the account name
//   Written on Approve for every RV / PV of the batch (also unchanged ones — so a re-approve fills
//   vouchers posted before this change). Save copies a changed Paid To onto an already posted PV.
//   Paid To is header text only: it is not part of the voucher signature, so changing it never
//   regenerates the voucher (and is allowed on a reconciled one).
//   Needs: ALTER TABLE bank_st_batch_dtl ADD COLUMN PAID_TO VARCHAR(120) NULL AFTER ACC_HEAD;
//
// 09-Dec-2026 Regenerate chosen lines: a posted line sent with regen = true has its voucher rebuilt
//   under its number on Approve even when nothing changed (tran_acc, adj_dtl, rcp_on_acc rewritten,
//   vouchers header updated). A bank-charge JV is rebuilt whole when any of its lines is marked.
//   Same rules as any change: a reconciled / settled voucher or one outside ac_period is refused.
//   Ignored on Save; nothing is stored — the mark is for that Approve only.
//
// 17-Dec-2026 Bank transfer on RV / PV lines: Trf tick, Trf No, Trf Date (bank_st_batch_dtl.TRF_YN, TRF_NO,
//   TRF_DATE) → vouchers.BANK_TRF_NO, BANK_TRF_DATE.  Needs bankStTrf.sql.
//   Like Paid To, it is header text only: not in the voucher signature, so it never regenerates a voucher,
//   and Save writes it straight onto a posted RV / PV. A line without a Trf No leaves the voucher's own
//   value alone (it may have been typed in the voucher screen); it is cleared only when this batch had set it.
//   POST /api/bank-st-entry/read-trf   (multipart, field "file")  → { trfNo, trfDate, amounts[] }
//        A PDF that contains text is read here on the server, at once and without the AI. A photo, a scanned
//        PDF, or a layout the server does not recognise goes to Gemini (GEMINI_API_KEY, as stlApi.js):
//        GEMINI_MODEL first, then GEMINI_FALLBACK_MODEL if that is slow or busy. The file is not stored here.
//
// 18-Dec-2026 Statement as CSV or PDF (routes/rakStatement.js); parse-pdf accepts both.
//   Already posted = same Txn ID / amount AND the same statement date (within CFG.SAME_LINE_DAYS): RAK's M… numbers
//   seem to start again each day, so a 4.20 charge can meet an older one with the same Txn ID.
//   The statement date of a posted line comes from bank_st_batch_dtl, else bank_st_entry_log (before batches).
//   When neither has it, the line counts as posted, as before. check takes lines[] { ref, date };
//   called with refs[] only, it works as before (no date check).

const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const { parseRakStatement } = require("./rakStatement");      // CSV or PDF, decided by the file content

// ── CHECK THESE AGAINST YOUR DATABASE ─────────────────────────────────────────
const CFG = {
  TT: { RV: "03", PV: "04", JV: "26" },           // bank-charge JVs: tran type 26 (was 05, 08-Dec-2026)
  // JV numbers: every tran type that shares the bank-charge JV number series (26 has its own series)
  JV_SERIES: ["26"],
  VCHR_LEN: 10,                                   // tran_acc.VCHR_NO is varchar(10), zero-padded
  INPUT_VAT_ACC: process.env.INPUT_VAT_ACC || "", // Input VAT G/L code for "INCL. VAT" charges
  NARR_LEN: 80,                                   // tran_acc.NARRATION1/2 varchar(80)
  REF_LEN: 20,                                    // tran_acc.REF_NO varchar(20)
  BATCH_PREFIX: "BSE",                            // batch no. BSE-2026-0001
  RECO_TABLE: "gl_bank_txn_link",                 // Bank Reconciliation matches (TRAN_TYPE, VCHR_NO)
  CUR_LOCAL: "01",                                // vouchers.CUR_CODE of a local-currency (AED) voucher
  PAID_TO_LEN: 120,                               // vouchers.PAID_TO / bank_st_batch_dtl.PAID_TO
  SAME_LINE_DAYS: 3,                              // same Txn ID / amount within these days = the same bank line
  TRF_NO_LEN: 40,                                 // vouchers.BANK_TRF_NO / bank_st_batch_dtl.TRF_NO
};
// vouchers header: each value goes to the first of its candidate columns that exists in the table
// (read from information_schema once), so the insert follows the real table.
const VOUCHER_FIELDS = {
  TRAN_TYPE:      ["TRAN_TYPE"],
  VCHR_NO:        ["VCHR_NO"],
  DATE:           ["DATTE", "VCHR_DATE", "VCHR_DT"],
  NARRATION:      ["NARRATION", "NARRATION1"],
  REF_NO:         ["REF_NO"],
  MAIN_SR_NO:     ["MAIN_SR_NO"],
  CREATED_BY:     ["CREATED_BY"],
  CREATED_ON:     ["CREATED_ON"],
  LAST_EDITED_BY: ["LAST_EDITED_BY"],
  LAST_EDITED_ON: ["LAST_EDITED_ON"],
  // header figures the RV / PV entry screens read (09-Dec-2026)
  ACC_CODE:       ["ACC_CODE"],
  CUST_CODE:      ["CUST_CODE"],
  AMOUNT:         ["AMOUNT"],
  PAID_TO:        ["PAID_TO"],
  CUR_CODE:       ["CUR_CODE"],
  CONV_RATE:      ["CONV_RATE"],
  AMOUNT_FRGN:    ["AMOUNT_FRGN"],
  BANK_TRF_NO:    ["BANK_TRF_NO"],
  BANK_TRF_DATE:  ["BANK_TRF_DATE"],
};
// ──────────────────────────────────────────────────────────────────────────────

// ── transfer note → Trf No / Trf Date (Gemini) ────────────────────────────────
const noteUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite";
const NOTE_WAIT = [25000, 40000];                  // ms allowed to the first and the second model
const NOTE_MIME = ["application/pdf", "image/png", "image/jpeg", "image/webp"];
const NOTE_PROMPT = `You are reading a UAE bank document for ONE money movement: a bank transfer note, fund transfer
confirmation, remittance or credit advice, card payment receipt, or a loan settlement advice.
Return ONLY a JSON object (null when not shown on the document; never guess):
{
 "REFS": array of { "LABEL", "VALUE" } - EVERY reference number printed on the document, with its label
   exactly as printed, e.g. { "LABEL": "Our reference", "VALUE": "STL2602438322" },
   { "LABEL": "Bank Reference Number", "VALUE": "LN11619632293801" },
   { "LABEL": "Transaction Reference", "VALUE": "196887463" }. The value may be beside or below its label.
 "TRF_NO": the one of these that the bank gave this transaction, whatever it is called on this bank's format.
   Copy it exactly, with its letters and leading zeros, without spaces. It is NOT an account number, IBAN,
   card number, customer id, tax registration number, invoice number, phone number, or the "Reason" /
   "Purpose" of the payment.
 "TRF_DATE": the date of the transaction (value date if shown, else the transaction date) as yyyy-mm-dd.
   Dates written with numbers only are day first (dd/mm/yyyy).
 "AMOUNTS": array of every money amount on the document, plain numbers without commas or currency
}`;
/** labels that hold the transfer no., best first; a label matching NOT_REF never does */
const REF_LABELS = [
  /trans(action|fer|\.)?\s*(ref|no|num|id)/i,          // Transaction Reference, Transfer No, Transaction ID
  /bank('s)?\s*ref/i,                                  // Bank Reference Number
  /our\s*ref/i,                                        // Our reference
  /\b(ft|utr|rrn|swift|uetr)\b/i,                      // FT No, UTR
  /(payment|remittance|advice|confirmation|receipt|approval|auth\w*)\s*(ref|no|num|code|id)/i,
  /\bref(\b|erence|no|num)/i,                                            // Reference, Reference No, Ref #
];
const NOT_REF = /your|customer|client|account|a\/c|iban|card|invoice|tax|trn|beneficiary|purpose|reason/i;
const cleanRef = (v) => String(v ?? "").replace(/\s+/g, "").replace(/^[:#-]+|[.,;:]+$/g, "");
/** transfer no. from the references on the note: by label, else the AI's own choice */
function pickTrfNo(ai) {
  const refs = (Array.isArray(ai.REFS) ? ai.REFS : [])
    .map(x => ({ label: String(x?.LABEL ?? ""), value: cleanRef(x?.VALUE) }))
    .filter(x => /\d{3}/.test(x.value) && !NOT_REF.test(x.label));
  for (const re of REF_LABELS) {
    const hit = refs.find(x => re.test(x.label));
    if (hit) return hit.value;
  }
  return cleanRef(ai.TRF_NO);
}
const MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
/** yyyy-mm-dd, dd/mm/yyyy or dd-MON-yyyy → yyyy-mm-dd; null when it is not a real date */
function noteDate(v) {
  const s = String(v || "").trim();
  let y, m, d, x;
  if ((x = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) [, y, m, d] = x;
  else if ((x = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) [, d, m, y] = x;
  else if ((x = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[A-Za-z]*[-\s,]+(\d{4})$/))) { [, d, m, y] = x; m = MON[m.toUpperCase()]; }
  const t = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (isNaN(t) || t.getUTCMonth() !== Number(m) - 1 || t.getUTCDate() !== Number(d)) return null;
  return t.toISOString().slice(0, 10);
}

/** text of a PDF as lines of cells: [[{ x, t }]] — a scanned PDF gives none */
async function pdfCells(buf) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: 0, useSystemFonts: true }).promise;
  const lines = [];
  try {
    for (let p = 1; p <= Math.min(doc.numPages, 3); p++) {
      const items = (await (await doc.getPage(p)).getTextContent()).items
        .filter(i => i.str && i.str.trim()).map(i => ({ x: i.transform[4], y: i.transform[5], w: i.width, t: i.str }));
      const rows = [];
      for (const it of items.sort((a, b) => b.y - a.y)) {
        const row = rows.find(q => Math.abs(q.y - it.y) < 3);
        if (row) row.items.push(it); else rows.push({ y: it.y, items: [it] });
      }
      for (const { items: its } of rows) {
        const cells = [];
        let end = null;
        for (const it of its.sort((a, b) => a.x - b.x)) {
          const gap = end === null ? Infinity : it.x - end;
          if (gap > 9) cells.push({ x: it.x, t: it.t });
          else cells[cells.length - 1].t += (gap > 0.8 ? " " : "") + it.t;
          end = it.x + it.w;
        }
        lines.push(cells.map(c => ({ x: c.x, t: c.t.replace(/\s+/g, " ").trim() })).filter(c => c.t));
      }
    }
  } finally { await doc.destroy(); }
  return lines;
}
/** { REFS, TRF_DATE, AMOUNTS } found by label in the text of a PDF (same shape as the AI's answer) */
function readNoteText(lines) {
  const isLabel = (t) => REF_LABELS.some(re => re.test(t)) && !/\d{3}/.test(t) && t.length < 60;
  const valueOf = (t) => {
    const m = String(t || "").match(/^[:#\s-]*([A-Z0-9][A-Z0-9/-]{4,39})[.,]?$/i);
    return m && /\d{3}/.test(m[1]) && !noteDate(m[1]) ? m[1] : null;
  };
  const DATE = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|\d{1,2}[-\s][A-Za-z]{3,9}[-\s,]+\d{4})/;
  const REFS = [];
  const dates = [];
  lines.forEach((cells, i) => {
    /** what stands to the right of cell k, else just below it */
    const beside = (k, read) => {
      const right = cells.slice(k + 1).find(c => !/^[:#-]$/.test(c.t));
      const v = right ? read(right.t) : null;
      if (v) return v;
      for (const next of lines.slice(i + 1, i + 3)) {
        const c = next.find(q => Math.abs(q.x - cells[k].x) < 25);
        if (c) return read(c.t);
      }
      return null;
    };
    cells.forEach((c, k) => {
      const m = c.t.match(/^(.*?[A-Za-z.)])\s*[:#]\s*(.+)$/);       // "label : value" in one cell
      const label = m ? m[1] : c.t.replace(/[:#\s]+$/, "");
      if (isLabel(label)) {
        const v = m ? valueOf(m[2]) : beside(k, valueOf);
        if (v) REFS.push({ LABEL: label.slice(-45), VALUE: v });
      }
      if (/date/i.test(label) && !/maturity|due|birth|expiry|print|statement/i.test(label) && label.length < 45) {
        const read = (t) => noteDate((String(t).match(DATE) || [])[1]);
        const d = m ? read(m[2]) : read(c.t) || beside(k, read);
        if (d) dates.push({ d, rank: /value/i.test(label) ? 0 : /trans|payment|settle|credit|debit/i.test(label) ? 1 : 2 });
      }
    });
  });
  const all = lines.map(cs => cs.map(c => c.t).join("  ")).join("\n");
  return {
    REFS, TRF_NO: null,
    TRF_DATE: dates.sort((a, b) => a.rank - b.rank)[0]?.d || null,
    AMOUNTS: (all.match(/\d[\d,]*\.\d{2,3}(?!\d)/g) || []),
  };
}
/** asks Gemini; a model that is slow, busy or withdrawn is followed by the second one */
async function askGemini(mime, buf) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw httpErr(500, "GEMINI_API_KEY is not set on the server");
  const models = [...new Set([GEMINI_MODEL, GEMINI_FALLBACK_MODEL])];
  let last = null;
  for (let i = 0; i < 2; i++) {
    const model = models[i] || models[0];
    const t0 = Date.now();
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        signal: AbortSignal.timeout(NOTE_WAIT[i]),
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime, data: buf.toString("base64") } }, { text: NOTE_PROMPT }] }],
          generationConfig: {
            responseMimeType: "application/json", temperature: 0,
            ...(/^gemini-2\.5-flash/.test(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),   // no "thinking": much faster
          },
        }),
      });
      const j = await r.json().catch((e) => { if (e.name === "TimeoutError") throw e; return {}; });
      if (!r.ok) throw httpErr(502, j?.error?.message || `AI service error ${r.status}`);
      const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
      let ai = null;
      try { ai = JSON.parse(text.replace(/^\s*```(json)?/i, "").replace(/```\s*$/, "")); } catch { /* not JSON */ }
      if (Array.isArray(ai)) ai = ai[0];
      if (!ai) throw httpErr(422, "the AI could not read this document");
      return ai;
    } catch (e) {
      last = e.name === "TimeoutError" ? httpErr(504, "the AI service did not answer in time")
        : e.status ? e : httpErr(502, `the server cannot reach the AI service — check its internet connection (${e.cause?.code || e.message})`);
      console.warn(`[bank-st-entry] read-trf ${model}: ${last.message} after ${Date.now() - t0} ms`);
    }
  }
  throw last;
}

const POSTABLE = ["RV", "PV", "JV"];
const isCustomer = (c) => /^.[A-Za-z]{2}/.test(c || "");
const isSupplier = (c) => /^.[A-Za-z][0-9]/.test(c || "");
const cut = (s, n) => String(s ?? "").slice(0, n);
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const isoDate = (d) => (/^\d{4}-\d{2}-\d{2}/.test(String(d || "")) ? String(d).slice(0, 10) : null);
const keyOf = (tt, no) => `${tt}|${no}`;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userOf = (req) =>
  cut((req.user && (req.user.USER_NAME || req.user.username || req.user.user_name)) || (req.body && req.body.user) || "ERP_USER", 30);
const lineAmt = (l) => r2(Number(l.credit || 0) + Number(l.debit || 0));
const settleKey = (s) => (s || []).filter(x => Number(x.amt) > 0)
  .map(x => [String(x.tranType), String(x.vchrNo), r2(x.amt)]).sort((a, b) => String(a).localeCompare(String(b)));
/** fingerprint of a voucher's content — stored on its lines when posted, compared on the next Approve */
const voucherSig = (v) => crypto.createHash("sha1").update(JSON.stringify([
  v.tt, v.date, v.lines.map(l => [l.lineNo, l.accCode, lineAmt(l), l.vat ? 1 : 0, l.desc, l.ref, settleKey(l.settle)]),
])).digest("hex");

/** bank transfer details — RV / PV lines only, and only while Trf is ticked */
const trfOf = (l) => {
  const on = !!l.trf && (l.type === "RV" || l.type === "PV");
  return {
    trf: on,
    trfNo: on ? cut(String(l.trfNo ?? "").trim(), CFG.TRF_NO_LEN) || null : null,
    trfDate: on ? isoDate(l.trfDate) : null,
  };
};
/** a statement line from the screen → normalised */
const normLine = (l, i) => ({
  lineNo: Number(l.lineNo) || i + 1,
  txnDate: isoDate(l.txnDate || l.date),
  txnId: cut(l.txnId, 20) || null,
  chqNo: cut(l.chqNo, 20) || null,
  ref: cut(l.ref || l.txnId, CFG.REF_LEN),
  desc: cut(l.desc, 250),
  debit: r2(l.debit || 0),
  credit: r2(l.credit || 0),
  type: ["RV", "PV", "JV", "CHQ"].includes(l.type) ? l.type : "CHQ",
  accCode: l.accCode ? cut(String(l.accCode).trim(), 20) : null,
  accHead: cut(l.accHead, 100) || null,
  paidTo: cut(String(l.paidTo ?? "").trim(), CFG.PAID_TO_LEN) || null,
  ...trfOf(l),
  vat: !!l.vat,
  vchrDate: isoDate(l.vchrDate) || isoDate(l.txnDate || l.date),
  settle: Array.isArray(l.settle) ? l.settle.filter(s => Number(s.amt) > 0) : [],
  fromRule: cut(l.fromRule, 5) || null,
  sel: !!l.sel,
  regen: !!l.regen,              // Approve: rebuild this line's voucher even if unchanged
});
/** bank_st_batch_dtl row → line */
const dtlToLine = (r) => ({
  lineNo: r.LINE_NO, txnDate: r.TXN_DATE, txnId: r.TXN_ID, chqNo: r.CHQ_NO, ref: r.REF_NO, desc: r.DESCRIPTION || "",
  debit: Number(r.DEBIT) || 0, credit: Number(r.CREDIT) || 0, type: r.LINE_TYPE, accCode: r.ACC_CODE, accHead: r.ACC_HEAD,
  paidTo: r.PAID_TO || null,
  trf: r.TRF_YN === "Y", trfNo: r.TRF_NO || null, trfDate: r.TRF_DATE || null,
  vat: r.VAT_SPLIT === "Y", vchrDate: r.VCHR_DATE,
  settle: (() => { try { return JSON.parse(r.SETTLE_JSON || "[]"); } catch { return []; } })(),
  fromRule: r.FROM_RULE || "", sel: r.SELECTED === "Y",
  tranType: r.TRAN_TYPE || null, vchrNo: r.VCHR_NO || null, postedSig: r.POSTED_SIG || null,
});
/** two statement dates of the same bank line (a few days apart is allowed: PDF and CSV may date a line differently) */
const sameLineDate = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= CFG.SAME_LINE_DAYS * 86400000;
/** line will be posted on Approve */
const isPosting = (l) =>
  l.sel && POSTABLE.includes(l.type) && !!l.accCode && lineAmt(l) > 0 &&
  (l.type === "RV" ? l.credit > 0 : l.debit > 0);

module.exports = function (connection) {
  const router = express.Router();
  const pool = () => connection.promise();

  // vouchers columns → { col, len } per VOUCHER_FIELDS key (cached)
  let voucherMap = null;
  const getVoucherMap = async (conn) => {
    if (voucherMap) return voucherMap;
    const [cols] = await conn.query(
      `SELECT UPPER(COLUMN_NAME) AS C, CHARACTER_MAXIMUM_LENGTH AS L FROM information_schema.columns
        WHERE table_schema = DATABASE() AND LOWER(table_name) = 'vouchers'`);
    const have = new Map(cols.map(c => [c.C, c.L]));
    const m = {};
    for (const [k, cands] of Object.entries(VOUCHER_FIELDS)) {
      const col = cands.find(c => have.has(c));
      if (col) m[k] = { col, len: have.get(col) };
    }
    for (const need of ["TRAN_TYPE", "VCHR_NO", "DATE"])
      if (!m[need]) throw new Error(`vouchers table has no ${VOUCHER_FIELDS[need].join(" / ")} column`);
    return (voucherMap = m);
  };

  /** runs fn(conn) in a transaction; a number taken by another user at the same moment → retried */
  async function inTx(fn) {
    for (let attempt = 1; ; attempt++) {
      const conn = await pool().getConnection();
      try {
        await conn.beginTransaction();
        const out = await fn(conn);
        await conn.commit();
        return out;
      } catch (e) {
        await conn.rollback().catch(() => {});
        const clash = !e.status && (e.code === "ER_DUP_ENTRY" || e.code === "ER_LOCK_DEADLOCK");
        if (clash && attempt < 3) continue;
        if (clash) throw httpErr(409, "Another user is posting at the same moment — please try again");
        throw e;
      } finally {
        conn.release();
      }
    }
  }
  const fail = (res, e) => {
    if (!e.status) console.error("[bank-st-entry]", e);
    res.status(e.status || 500).send(e.status ? e.message : e.sqlMessage || e.message);
  };

  // Statement file (CSV or PDF) as raw bytes in the body — not JSON, so the global
  // express.json() size limit does not apply.
  router.post("/bank-st-entry/parse-pdf",
    express.raw({ type: ["application/pdf", "text/csv", "application/vnd.ms-excel", "application/octet-stream"], limit: "25mb" }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).send("No statement file received");
      try {
        res.json(await parseRakStatement(req.body));
      } catch (e) {
        res.status(422).send(`Could not read the statement: ${e.message}`);
      }
    });

  // Transfer note (PDF / photo) → Trf No, Trf Date and the amounts on it. Nothing is stored.
  const oneNote = (req, res, next) => noteUpload.single("file")(req, res, (e) =>
    e ? res.status(400).send(e.code === "LIMIT_FILE_SIZE" ? "The note is larger than 10 MB" : e.message) : next());
  router.post("/bank-st-entry/read-trf", oneNote, async (req, res) => {
    try {
      if (!req.file) throw httpErr(400, "No file received");
      const mime = req.file.mimetype === "image/jpg" ? "image/jpeg" : req.file.mimetype;
      if (!NOTE_MIME.includes(mime)) throw httpErr(400, "Only a PDF, PNG, JPG or WEBP note can be read");
      // 1) the PDF's own text   2) Gemini
      let note = null;
      if (mime === "application/pdf") {
        try { note = readNoteText(await pdfCells(req.file.buffer)); }
        catch (e) { console.warn(`[bank-st-entry] read-trf: PDF text not read (${e.message})`); }
      }
      const complete = note && pickTrfNo(note) && note.TRF_DATE;
      let ai = note;
      if (!complete) {
        try { ai = await askGemini(mime, req.file.buffer); }
        catch (e) { if (!note || !pickTrfNo(note)) throw e; }     // number found in the text: use it without the date
      }
      res.json({
        trfNo: cut(pickTrfNo(ai), CFG.TRF_NO_LEN),
        trfDate: noteDate(ai.TRF_DATE) || "",
        amounts: (Array.isArray(ai.AMOUNTS) ? ai.AMOUNTS : []).map(a => Number(String(a).replace(/[^0-9.-]/g, ""))).filter(a => a > 0).map(r2),
      });
    } catch (e) { fail(res, e); }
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
    const { bankCode, refs = [], lines } = req.body || {};
    if (!bankCode) return res.status(400).send("bankCode required");
    try {
      const ask = Array.isArray(lines) && lines.length ? lines : refs.map(ref => ({ ref }));
      const posted = [];
      for (const p of await postedRefs(pool(), bankCode, ask.map(l => l.ref))) {
        if (ask.some(l => l.ref === p.REF_NO && isSameLine(p, l.date)))
          posted.push({ REF_NO: p.REF_NO, TRAN_TYPE: p.TRAN_TYPE, VCHR_NO: p.VCHR_NO, VCHR_DATE: p.D, TXN_DATES: p.txnDates });
      }
      const [rules] = await pool().query(
        `SELECT KEY_TYPE, RULE_KEY, NEED_WORD, ENTRY_TYPE, ACC_CODE, ACC_HEAD, VAT_SPLIT
           FROM bank_st_rule WHERE BANK_CODE = ?
          ORDER BY USE_COUNT DESC, IFNULL(LAST_EDITED_ON, CREATED_ON) DESC`, [bankCode]);
      res.json({ posted, rules });
    } catch (e) { res.status(500).send(e.message); }
  });

  // Next free number of each series — for the provisional numbers shown on screen.
  // The real numbers are taken at Approve (another user may post in between).
  router.get("/bank-st-entry/next-nos", async (_req, res) => {
    try {
      const out = {};
      for (const [k, tt] of Object.entries(CFG.TT)) {
        const series = k === "JV" ? CFG.JV_SERIES : [tt];
        const [[m]] = await pool().query(
          "SELECT IFNULL(MAX(CAST(VCHR_NO AS UNSIGNED)),0) + 1 AS N FROM vouchers WHERE TRAN_TYPE IN (?)", [series]);
        out[k] = Number(m.N);
      }
      res.json(out);
    } catch (e) { res.status(500).send(e.message); }
  });

  // Open documents of a party: customer = Dr lines, supplier = Cr lines, less what adj_dtl has settled.
  // 21-Dec-2026 Due date (customer side): fabrication invoice INV_DATE + CR_DAYS (fab_inv_hdr), matched on
  //   the invoice no. AND the customer, so another document with the same number cannot match.
  //   DUE_DT is null when the document is not a fabrication invoice or its CR_DAYS is empty.
  router.get("/bank-st-entry/open-docs/:acCode", async (req, res) => {
    const acCode = req.params.acCode;
    const cust = req.query.side !== "S";
    const dbcr = cust ? "D" : "C";
    try {
      const [rows] = await pool().query(
        `SELECT t.TRAN_TYPE, t.VCHR_NO, DATE_FORMAT(t.DATTE,'%Y-%m-%d') AS DT, t.NARRATION1, t.AMOUNT,
                ${cust ? "f.CR_DAYS, DATE_FORMAT(DATE_ADD(f.INV_DATE, INTERVAL f.CR_DAYS DAY),'%Y-%m-%d')"
                       : "NULL AS CR_DAYS, NULL"} AS DUE_DT,
                t.AMOUNT - IFNULL((SELECT SUM(a.STLD_AMT) FROM adj_dtl a
                                    WHERE a.ACC_CODE = t.ACC_CODE AND a.STLD_DOC = t.VCHR_NO
                                      AND a.STLD_TYPE = t.TRAN_TYPE), 0) AS BAL
           FROM tran_acc t
           ${cust ? "LEFT JOIN fab_inv_hdr f ON f.INV_NO = t.VCHR_NO AND f.CUST_CODE = t.ACC_CODE AND f.CR_DAYS IS NOT NULL" : ""}
          WHERE t.ACC_CODE = ? AND t.DB_CR = ?
         HAVING BAL > 0.005
          ORDER BY t.DATTE, t.VCHR_NO
          LIMIT 500`, [acCode, dbcr]);
      res.json(rows.map(r => ({
        ...r, AMOUNT: Number(r.AMOUNT), BAL: r2(r.BAL),
        CR_DAYS: r.CR_DAYS === null || r.CR_DAYS === undefined ? null : Number(r.CR_DAYS), DUE_DT: r.DUE_DT || null,
      })));
    } catch (e) { res.status(500).send(e.message); }
  });

  // 21-Dec-2026 Statement already uploaded? Saved batches of the same bank whose period overlaps from–to.
  //   GET /api/bank-st-entry/overlap?bankCode=&from=&to=   → [{ BATCH_NO, ST_FROM, ST_TO, …, SAME }]
  //   SAME = 'Y' when the period is exactly the same. A batch with no period counts by its batch date.
  router.get("/bank-st-entry/overlap", async (req, res) => {
    const bankCode = cut(String(req.query.bankCode || "").trim(), 20);
    const from = isoDate(req.query.from);
    const to = isoDate(req.query.to) || from;
    if (!bankCode || !from) return res.status(400).send("bankCode and from are required");
    try {
      const [rows] = await pool().query(
        `SELECT h.BATCH_NO, DATE_FORMAT(h.ST_FROM,'%Y-%m-%d') AS ST_FROM, DATE_FORMAT(h.ST_TO,'%Y-%m-%d') AS ST_TO,
                h.FILE_NAME, h.STATUS, h.LINE_COUNT, h.POSTED_COUNT, h.CREATED_BY,
                DATE_FORMAT(h.CREATED_ON,'%d/%m/%Y') AS CREATED_ON,
                CASE WHEN h.ST_FROM = ? AND h.ST_TO = ? THEN 'Y' ELSE 'N' END AS SAME
           FROM bank_st_batch h
          WHERE h.BANK_CODE = ?
            AND COALESCE(h.ST_FROM, h.BATCH_DATE) <= ?
            AND COALESCE(h.ST_TO, h.BATCH_DATE) >= ?
          ORDER BY h.ST_FROM, h.BATCH_NO
          LIMIT 20`, [from, to, bankCode, to, from]);
      res.json(rows.map(r => ({ ...r, LINE_COUNT: Number(r.LINE_COUNT), POSTED_COUNT: Number(r.POSTED_COUNT) })));
    } catch (e) { fail(res, e); }
  });

  // ══ Batches ════════════════════════════════════════════════════════════════

  // ---------- list screen (BankStList) — one row per statement upload ----------
  //   ?from=&to=  statement period overlapping the range (batch date for an upload without one)
  router.get("/bank-st-entry/list", async (req, res) => {
    try {
      const from = isoDate(req.query.from);
      const to = isoDate(req.query.to);
      const where = [];
      const args = [];
      if (from) { where.push("COALESCE(h.ST_TO, h.BATCH_DATE) >= ?"); args.push(from); }
      if (to) { where.push("COALESCE(h.ST_FROM, h.BATCH_DATE) <= ?"); args.push(to); }
      const [rows] = await pool().query(
        `SELECT h.BATCH_NO, DATE_FORMAT(h.BATCH_DATE,'%Y-%m-%d') AS BATCH_DATE, h.BANK_CODE, a.AC_HEAD AS BANK_HEAD,
                DATE_FORMAT(h.ST_FROM,'%Y-%m-%d') AS ST_FROM, DATE_FORMAT(h.ST_TO,'%Y-%m-%d') AS ST_TO, h.FILE_NAME,
                h.LINE_COUNT, h.POSTED_COUNT, h.STATUS, h.VERSION,
                IFNULL(s.RV_CNT,0) AS RV_CNT, IFNULL(s.PV_CNT,0) AS PV_CNT, IFNULL(s.JV_CNT,0) AS JV_CNT,
                IFNULL(s.RV_AMT,0) AS RV_AMT, IFNULL(s.PV_AMT,0) AS PV_AMT, IFNULL(s.JV_AMT,0) AS JV_AMT,
                h.CREATED_BY, DATE_FORMAT(h.CREATED_ON,'%d/%m/%Y %H:%i') AS CREATED_ON,
                h.LAST_EDITED_BY, DATE_FORMAT(h.LAST_EDITED_ON,'%d/%m/%Y %H:%i') AS LAST_EDITED_ON,
                h.APPROVED_BY, DATE_FORMAT(h.APPROVED_ON,'%d/%m/%Y %H:%i') AS APPROVED_ON
           FROM bank_st_batch h
           LEFT JOIN ac_list a ON a.AC_CODE = h.BANK_CODE
           LEFT JOIN (SELECT BATCH_NO,
                             COUNT(DISTINCT CASE WHEN LINE_TYPE = 'RV' THEN VCHR_NO END) AS RV_CNT,
                             COUNT(DISTINCT CASE WHEN LINE_TYPE = 'PV' THEN VCHR_NO END) AS PV_CNT,
                             COUNT(DISTINCT CASE WHEN LINE_TYPE = 'JV' THEN VCHR_NO END) AS JV_CNT,
                             SUM(CASE WHEN LINE_TYPE = 'RV' AND VCHR_NO IS NOT NULL THEN CREDIT ELSE 0 END) AS RV_AMT,
                             SUM(CASE WHEN LINE_TYPE = 'PV' AND VCHR_NO IS NOT NULL THEN DEBIT  ELSE 0 END) AS PV_AMT,
                             SUM(CASE WHEN LINE_TYPE = 'JV' AND VCHR_NO IS NOT NULL THEN DEBIT  ELSE 0 END) AS JV_AMT
                        FROM bank_st_batch_dtl GROUP BY BATCH_NO) s ON s.BATCH_NO = h.BATCH_NO
          ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY h.BATCH_DATE DESC, h.BATCH_NO DESC`, args);
      res.json(rows.map(r => ({
        ...r,
        LINE_COUNT: Number(r.LINE_COUNT), POSTED_COUNT: Number(r.POSTED_COUNT), VERSION: Number(r.VERSION),
        RV_CNT: Number(r.RV_CNT), PV_CNT: Number(r.PV_CNT), JV_CNT: Number(r.JV_CNT),
        RV_AMT: r2(r.RV_AMT), PV_AMT: r2(r.PV_AMT), JV_AMT: r2(r.JV_AMT),
      })));
    } catch (e) { fail(res, e); }
  });

  // ---------- one batch (EDIT / VIEW) ----------
  async function loadHdr(conn, batchNo, lock = false) {
    const [h] = await conn.query(
      `SELECT h.BATCH_NO, DATE_FORMAT(h.BATCH_DATE,'%Y-%m-%d') AS BATCH_DATE, h.BANK_CODE, h.FILE_NAME,
              DATE_FORMAT(h.ST_FROM,'%Y-%m-%d') AS ST_FROM, DATE_FORMAT(h.ST_TO,'%Y-%m-%d') AS ST_TO,
              h.OPENING_BAL, h.CLOSING_BAL, h.LINE_COUNT, h.POSTED_COUNT, h.STATUS, h.VERSION, h.REMARKS,
              h.CREATED_BY, h.LAST_EDITED_BY, h.APPROVED_BY,
              DATE_FORMAT(h.APPROVED_ON,'%d/%m/%Y %H:%i') AS APPROVED_ON
         FROM bank_st_batch h WHERE h.BATCH_NO = ?${lock ? " FOR UPDATE" : ""}`, [batchNo]);
    return h[0] || null;
  }
  async function loadLines(conn, batchNo) {
    const [rows] = await conn.query(
      `SELECT LINE_NO, DATE_FORMAT(TXN_DATE,'%Y-%m-%d') AS TXN_DATE, TXN_ID, CHQ_NO, REF_NO, DESCRIPTION, DEBIT, CREDIT,
              LINE_TYPE, ACC_CODE, ACC_HEAD, PAID_TO, TRF_YN, TRF_NO, DATE_FORMAT(TRF_DATE,'%Y-%m-%d') AS TRF_DATE, VAT_SPLIT, DATE_FORMAT(VCHR_DATE,'%Y-%m-%d') AS VCHR_DATE, SETTLE_JSON,
              FROM_RULE, SELECTED, TRAN_TYPE, VCHR_NO, POSTED_SIG
         FROM bank_st_batch_dtl WHERE BATCH_NO = ? ORDER BY LINE_NO`, [batchNo]);
    return rows.map(dtlToLine);
  }

  /**
   * Vouchers that may not be changed or deleted from here: matched in Bank Reconciliation,
   * settled against by another document, or with their on-account balance used. key → reason
   */
  async function lockedVouchers(conn, keys) {
    const out = new Map();
    if (!keys.length) return out;
    const pairs = keys.map(k => k.split("|"));
    const add = (rows, reason) => rows.forEach(r => {
      const k = keyOf(r.TT, r.NO);
      if (!out.has(k)) out.set(k, reason);
    });
    try {
      const [rec] = await conn.query(
        `SELECT DISTINCT TRAN_TYPE AS TT, VCHR_NO AS NO FROM ${CFG.RECO_TABLE} WHERE (TRAN_TYPE, VCHR_NO) IN (?)`, [pairs]);
      add(rec, "matched in Bank Reconciliation");
    } catch (e) {
      if (e.code !== "ER_NO_SUCH_TABLE") throw e;
    }
    const [adj] = await conn.query(
      "SELECT DISTINCT STLD_TYPE AS TT, STLD_DOC AS NO FROM adj_dtl WHERE (STLD_TYPE, STLD_DOC) IN (?)", [pairs]);
    add(adj, "another document is settled against it");
    const [roa] = await conn.query(
      "SELECT DISTINCT DOC_TYPE AS TT, DOC_NO AS NO FROM rcp_on_acc WHERE (DOC_TYPE, DOC_NO) IN (?) AND IFNULL(STLD_AMT,0) > 0", [pairs]);
    add(roa, "its on-account balance has been used");
    return out;
  }

  /** dates of existing vouchers, key → yyyy-mm-dd */
  async function voucherDates(conn, keys) {
    const out = new Map();
    if (!keys.length) return out;
    const [rows] = await conn.query(
      "SELECT TRAN_TYPE AS TT, VCHR_NO AS NO, DATE_FORMAT(DATTE,'%Y-%m-%d') AS D FROM vouchers WHERE (TRAN_TYPE, VCHR_NO) IN (?)",
      [keys.map(k => k.split("|"))]);
    rows.forEach(r => out.set(keyOf(r.TT, r.NO), r.D));
    return out;
  }

  /** vouchers on the bank a/c carrying these refs, each with the statement date(s) it was posted from */
  async function postedRefs(conn, bankCode, refsIn) {
    const refs = [...new Set(refsIn.filter(Boolean))];
    if (!refs.length) return [];
    const [rows] = await conn.query(
      `SELECT REF_NO, TRAN_TYPE, VCHR_NO, DATE_FORMAT(MIN(DATTE),'%Y-%m-%d') AS D FROM tran_acc
        WHERE ACC_CODE = ? AND REF_NO IN (?) GROUP BY REF_NO, TRAN_TYPE, VCHR_NO`, [bankCode, refs]);
    if (!rows.length) return [];
    const hit = [...new Set(rows.map(r => r.REF_NO))];
    const dates = new Map();
    const add = (list) => list.forEach(r => {
      const k = `${r.REF_NO}|${keyOf(r.TRAN_TYPE, r.VCHR_NO)}`;
      if (!dates.has(k)) dates.set(k, new Set());
      dates.get(k).add(r.TD);
    });
    const [dtl] = await conn.query(
      `SELECT d.REF_NO, d.TRAN_TYPE, d.VCHR_NO, DATE_FORMAT(d.TXN_DATE,'%Y-%m-%d') AS TD
         FROM bank_st_batch_dtl d JOIN bank_st_batch h ON h.BATCH_NO = d.BATCH_NO
        WHERE h.BANK_CODE = ? AND d.REF_NO IN (?) AND d.VCHR_NO IS NOT NULL AND d.TXN_DATE IS NOT NULL`, [bankCode, hit]);
    add(dtl);
    try {
      const [log] = await conn.query(
        `SELECT REF_NO, TRAN_TYPE, VCHR_NO, DATE_FORMAT(TXN_DATE,'%Y-%m-%d') AS TD FROM bank_st_entry_log
          WHERE BANK_CODE = ? AND REF_NO IN (?) AND TXN_DATE IS NOT NULL`, [bankCode, hit]);
      add(log);
    } catch (e) {
      if (e.code !== "ER_NO_SUCH_TABLE") throw e;
    }
    return rows.map(r => ({ ...r, txnDates: [...(dates.get(`${r.REF_NO}|${keyOf(r.TRAN_TYPE, r.VCHR_NO)}`) || [])] }));
  }
  /** posted voucher p is for the statement line of this date; a date not known on either side counts as the same line */
  const isSameLine = (p, date) => !isoDate(date) || !p.txnDates.length || p.txnDates.some(d => sameLineDate(d, date));

  /** lines already posted OUTSIDE this batch, lineNo → { ref, text: "PV 0000004121", date } */
  async function postedElsewhere(conn, bankCode, lines, ownKeys) {
    const out = new Map();
    const label = Object.fromEntries(Object.entries(CFG.TT).map(([k, v]) => [v, k]));
    const posted = (await postedRefs(conn, bankCode, lines.map(l => l.ref)))
      .filter(r => !ownKeys.has(keyOf(r.TRAN_TYPE, r.VCHR_NO)));
    for (const l of lines) {
      const r = posted.find(p => p.REF_NO === l.ref && isSameLine(p, l.txnDate));
      if (r) out.set(l.lineNo, { ref: l.ref, text: `${label[r.TRAN_TYPE] || r.TRAN_TYPE} ${r.VCHR_NO}`, tranType: r.TRAN_TYPE, vchrNo: r.VCHR_NO, date: r.D });
    }
    return out;
  }

  /** batch + lines as the screen needs them */
  async function batchForScreen(conn, batchNo) {
    const hdr = await loadHdr(conn, batchNo);
    if (!hdr) return null;
    const lines = await loadLines(conn, batchNo);
    const ownKeys = new Set(lines.filter(l => l.vchrNo).map(l => keyOf(l.tranType, l.vchrNo)));
    const [locked, dates, elsewhere, acc] = await Promise.all([
      lockedVouchers(conn, [...ownKeys]),
      voucherDates(conn, [...ownKeys]),
      postedElsewhere(conn, hdr.BANK_CODE, lines, ownKeys),
      conn.query("SELECT AC_HEAD FROM ac_list WHERE AC_CODE = ?", [hdr.BANK_CODE]),
    ]);
    hdr.BANK_HEAD = acc[0][0]?.AC_HEAD || "";
    hdr.OPENING_BAL = hdr.OPENING_BAL === null ? null : Number(hdr.OPENING_BAL);
    hdr.CLOSING_BAL = hdr.CLOSING_BAL === null ? null : Number(hdr.CLOSING_BAL);
    return {
      hdr,
      lines: lines.map(({ postedSig, ...l }) => {
        const k = l.vchrNo ? keyOf(l.tranType, l.vchrNo) : null;
        const ext = !l.vchrNo ? elsewhere.get(l.lineNo) : null;
        return {
          ...l,
          postedDate: k ? dates.get(k) || null : null,
          locked: k ? locked.get(k) || null : null,       // own voucher that can no longer change
          postedElsewhere: ext ? ext.text : null,          // posted by another batch / screen
          postedElsewhereDate: ext ? ext.date : null,
        };
      }),
    };
  }

  router.get("/bank-st-entry/batch/:no", async (req, res) => {
    try {
      const out = await batchForScreen(pool(), req.params.no);
      if (!out) return res.status(404).send(`Batch ${req.params.no} not found`);
      res.json(out);
    } catch (e) { fail(res, e); }
  });

  /**
   * What Approve would post, compared with what is posted now.
   *   vouchers[] : { kind, tt, no|null, date, lines[], sig, state: 'new' | 'changed' | 'same' }
   *   removed[]  : existing vouchers of the batch that no line posts any more
   * Numbers: a line keeps its voucher no. for the same tran type; a charge JV takes the stored no. of a
   * JV of the same date first, then any stored JV no. its lines carry, else a new one.
   */
  function planPosting(lines, oldLines, oldDates) {
    const oldByLine = new Map(oldLines.map(l => [l.lineNo, l]));
    const old = new Map();
    for (const l of oldLines) {
      if (!l.vchrNo) continue;
      const k = keyOf(l.tranType, l.vchrNo);
      if (!old.has(k)) old.set(k, { key: k, tt: l.tranType, no: l.vchrNo, sig: l.postedSig, date: oldDates.get(k) || l.vchrDate, lineNos: [] });
      old.get(k).lineNos.push(l.lineNo);
    }
    const claimed = new Set();
    const claim = (tt, no) => {
      const k = keyOf(tt, no);
      if (!old.has(k) || claimed.has(k)) return null;
      claimed.add(k);
      return no;
    };
    const posting = lines.filter(isPosting);
    const vouchers = [];

    for (const l of posting.filter(x => x.type !== "JV")) {
      const tt = CFG.TT[l.type];
      const o = oldByLine.get(l.lineNo);
      const no = o && o.tranType === tt && o.vchrNo ? claim(tt, o.vchrNo) : null;
      vouchers.push({ kind: l.type, tt, no, date: l.vchrDate, lines: [l] });
    }

    const ttJ = CFG.TT.JV;
    const byDate = new Map();
    posting.filter(x => x.type === "JV").forEach(l => {
      if (!byDate.has(l.vchrDate)) byDate.set(l.vchrDate, []);
      byDate.get(l.vchrDate).push(l);
    });
    const jvs = [...byDate.keys()].sort().map(date => ({
      kind: "JV", tt: ttJ, no: null, date, lines: byDate.get(date).sort((a, b) => a.lineNo - b.lineNo),
    }));
    const oldJvKeys = (g) => g.lines.map(l => oldByLine.get(l.lineNo))
      .filter(o => o && o.tranType === ttJ && o.vchrNo).map(o => keyOf(ttJ, o.vchrNo));
    for (const g of jvs) {                       // 1) the JV this batch already has for that date
      const k = oldJvKeys(g).find(x => old.get(x).date === g.date && !claimed.has(x));
      if (k) g.no = claim(ttJ, old.get(k).no);
    }
    for (const g of jvs) {                       // 2) the batch's JV of that date, even if its lines moved away
      if (g.no) continue;
      const o = [...old.values()].find(x => x.tt === ttJ && x.date === g.date && !claimed.has(x.key));
      if (o) g.no = claim(ttJ, o.no);
    }
    for (const g of jvs) {                       // 3) any stored JV no. its lines carry (date changed)
      if (g.no) continue;
      const k = oldJvKeys(g).find(x => !claimed.has(x));
      if (k) g.no = claim(ttJ, old.get(k).no);
    }
    vouchers.push(...jvs);

    for (const v of vouchers) {
      v.sig = voucherSig(v);
      v.key = v.no ? keyOf(v.tt, v.no) : null;
      v.state = !v.key ? "new" : old.get(v.key).sig === v.sig ? "same" : "changed";
    }
    const removed = [...old.values()].filter(o => !claimed.has(o.key));
    return { vouchers, removed, old };
  }

  const describeKey = (k) => {
    const [tt, no] = k.split("|");
    const label = Object.fromEntries(Object.entries(CFG.TT).map(([a, b]) => [b, a]));
    return `${label[tt] || tt} ${no}`;
  };

  /**
   * Save (approve = false) or Save + post (approve = true) — one transaction.
   * Returns { batchNo, version, status }.
   */
  async function saveBatch(conn, body, user, approve) {
    const hdrIn = body.hdr || {};
    const bankCode = cut(hdrIn.bankCode || body.bankCode, 20);
    if (!bankCode) throw httpErr(400, "Select the bank account");
    const linesIn = Array.isArray(body.lines) ? body.lines : [];
    if (!linesIn.length) throw httpErr(400, "The statement has no lines");
    const lines = linesIn.map(normLine);
    const seen = new Set();
    for (const l of lines) {
      if (seen.has(l.lineNo)) throw httpErr(400, `Line ${l.lineNo} sent twice`);
      seen.add(l.lineNo);
      if (!l.txnDate) throw httpErr(400, `Line ${l.lineNo}: statement date missing`);
    }

    // ---- existing batch: lock it, check nobody changed it meanwhile ----
    let batchNo = body.batchNo ? cut(body.batchNo, 15) : null;
    let hdr = null;
    if (batchNo) {
      hdr = await loadHdr(conn, batchNo, true);
      if (!hdr) throw httpErr(404, `Batch ${batchNo} not found — it may have been deleted by another user`);
      const v = body.version;
      if (v !== undefined && v !== null && Number(v) !== Number(hdr.VERSION))
        throw httpErr(409, `Batch ${batchNo} was changed by ${hdr.LAST_EDITED_BY || "another user"} after you opened it — reopen it; nothing was saved`);
      if (hdr.BANK_CODE !== bankCode) throw httpErr(400, `Batch ${batchNo} is for bank ${hdr.BANK_CODE} — the bank cannot be changed`);
    }
    const oldLines = batchNo ? await loadLines(conn, batchNo) : [];
    const oldDates = await voucherDates(conn, [...new Set(oldLines.filter(l => l.vchrNo).map(l => keyOf(l.tranType, l.vchrNo)))]);
    const plan = planPosting(lines, oldLines, oldDates);
    // lines marked "regenerate" (Approve only): their unchanged vouchers are rebuilt under their numbers
    let regenerated = 0;
    if (approve) {
      for (const v of plan.vouchers) {
        if (v.state === "same" && v.lines.some(l => l.regen)) { v.state = "changed"; regenerated++; }
      }
    }
    const touched = [...plan.vouchers.filter(v => v.state === "changed").map(v => v.key), ...plan.removed.map(o => o.key)];

    // ---- vouchers that can no longer change ----
    const locked = await lockedVouchers(conn, touched);
    if (locked.size) {
      const list = [...locked].map(([k, why]) => `${describeKey(k)} (${why})`).join(", ");
      throw httpErr(409, `These vouchers cannot be changed from here: ${list}. Undo that first, or put the lines back as they were; nothing was saved.`);
    }

    // ---- Approve: checks before posting ----
    if (approve) {
      const [[per]] = await conn.query("SELECT START_DATE, END_DATE, Main_sr_no AS MSR FROM ac_period");
      const ds = (d) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : String(d).slice(0, 10));
      const pFrom = ds(per.START_DATE), pTo = ds(per.END_DATE);
      const outside = (d) => !d || d < pFrom || d > pTo;
      for (const v of plan.vouchers.filter(x => x.state !== "same"))
        if (outside(v.date)) throw httpErr(400, `${v.kind} dated ${v.date || "?"} (line ${v.lines[0].lineNo}) is outside the accounting period ${pFrom} – ${pTo}`);
      for (const k of touched) {
        const d = oldDates.get(k);
        if (d && outside(d)) throw httpErr(400, `${describeKey(k)} is dated ${d}, outside the accounting period — it cannot be changed or deleted`);
      }
      for (const l of lines.filter(x => x.sel && POSTABLE.includes(x.type) && !isPosting(x)))
        throw httpErr(400, `Line ${l.lineNo} (${l.ref}): ${!l.accCode ? "select the account" : "amount does not suit the entry type"}`);
      for (const v of plan.vouchers) for (const l of v.lines) {
        const st = l.settle.reduce((s, x) => s + Number(x.amt || 0), 0);
        if (st - lineAmt(l) > 0.005) throw httpErr(400, `Line ${l.lineNo} (${l.ref}): settlement is more than the amount`);
        if (l.vat && !CFG.INPUT_VAT_ACC) throw httpErr(400, "INPUT_VAT_ACC is not set on the server");
      }
      if (!plan.vouchers.length && !plan.removed.length) throw httpErr(400, "Nothing to post — tick the lines and select their accounts");

      // posted by another batch / screen meanwhile?
      const newLines = plan.vouchers.filter(v => v.state !== "same").flatMap(v => v.lines);
      const ownKeys = new Set(plan.old.keys());
      const dup = await postedElsewhere(conn, bankCode, newLines, ownKeys);
      if (dup.size)
        throw httpErr(409, `Already posted: ${[...dup.values()].slice(0, 5).map(x => `${x.ref} (${x.text})`).join(", ")}`);

      await postVouchers(conn, { bankCode, user, plan, msr: per.MSR });
    }

    // ---- what each line holds after this save ----
    const postedOf = new Map();               // lineNo → { tranType, vchrNo, postedSig }
    if (approve) {
      for (const v of plan.vouchers) for (const l of v.lines) postedOf.set(l.lineNo, { tranType: v.tt, vchrNo: v.no, postedSig: v.sig });
    } else {
      for (const l of oldLines) if (l.vchrNo) postedOf.set(l.lineNo, { tranType: l.tranType, vchrNo: l.vchrNo, postedSig: l.postedSig });
    }
    // a line of an old voucher that is no longer sent keeps the voucher (only possible from an old screen)
    if (!approve) for (const l of oldLines) if (l.vchrNo && !seen.has(l.lineNo)) lines.push({ ...l });

    const pending = plan.vouchers.some(v => v.state !== "same") || plan.removed.length > 0;
    const status = approve ? "A" : hdr && hdr.STATUS === "A" && !pending ? "A" : "D";
    const postedCount = lines.filter(l => postedOf.get(l.lineNo)?.vchrNo).length;

    // ---- header ----
    const vals = {
      FILE_NAME: cut(hdrIn.fileName, 200) || (hdr && hdr.FILE_NAME) || null,
      ST_FROM: isoDate(hdrIn.stFrom) || (hdr && hdr.ST_FROM) || null,
      ST_TO: isoDate(hdrIn.stTo) || (hdr && hdr.ST_TO) || null,
      OPENING_BAL: hdrIn.opening === undefined || hdrIn.opening === null ? (hdr ? hdr.OPENING_BAL : null) : r2(hdrIn.opening),
      CLOSING_BAL: hdrIn.closing === undefined || hdrIn.closing === null ? (hdr ? hdr.CLOSING_BAL : null) : r2(hdrIn.closing),
      REMARKS: hdrIn.remarks !== undefined ? cut(hdrIn.remarks, 200) || null : hdr ? hdr.REMARKS : null,
    };
    let version;
    if (!hdr) {
      const [[t]] = await conn.query("SELECT DATE_FORMAT(CURDATE(),'%Y-%m-%d') AS D");
      const pre = `${CFG.BATCH_PREFIX}-${t.D.slice(0, 4)}-`;
      const [[m]] = await conn.query(
        "SELECT IFNULL(MAX(CAST(SUBSTRING(BATCH_NO, ?) AS UNSIGNED)),0) + 1 AS N FROM bank_st_batch WHERE BATCH_NO LIKE ?",
        [pre.length + 1, `${pre}%`]);
      batchNo = `${pre}${String(m.N).padStart(4, "0")}`;
      version = 1;
      await conn.execute(
        `INSERT INTO bank_st_batch (BATCH_NO, BATCH_DATE, BANK_CODE, FILE_NAME, ST_FROM, ST_TO, OPENING_BAL, CLOSING_BAL,
                                    LINE_COUNT, POSTED_COUNT, STATUS, VERSION, REMARKS, CREATED_BY, CREATED_ON, APPROVED_BY, APPROVED_ON)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NOW(),?,${approve ? "NOW()" : "NULL"})`,
        [batchNo, t.D, bankCode, vals.FILE_NAME, vals.ST_FROM, vals.ST_TO, vals.OPENING_BAL, vals.CLOSING_BAL,
         lines.length, postedCount, status, version, vals.REMARKS, user, approve ? user : null]);
    } else {
      version = Number(hdr.VERSION) + 1;
      await conn.execute(
        `UPDATE bank_st_batch SET FILE_NAME = ?, ST_FROM = ?, ST_TO = ?, OPENING_BAL = ?, CLOSING_BAL = ?, LINE_COUNT = ?,
                POSTED_COUNT = ?, STATUS = ?, VERSION = ?, REMARKS = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()
                ${approve ? ", APPROVED_BY = ?, APPROVED_ON = NOW()" : ""}
          WHERE BATCH_NO = ?`,
        [vals.FILE_NAME, vals.ST_FROM, vals.ST_TO, vals.OPENING_BAL, vals.CLOSING_BAL, lines.length, postedCount, status,
         version, vals.REMARKS, user, ...(approve ? [user] : []), batchNo]);
    }

    // ---- lines (replaced; voucher nos. come from the server, never from the screen) ----
    await conn.execute("DELETE FROM bank_st_batch_dtl WHERE BATCH_NO = ?", [batchNo]);
    const rows = lines.sort((a, b) => a.lineNo - b.lineNo).map(l => {
      const p = postedOf.get(l.lineNo) || {};
      return [batchNo, l.lineNo, l.txnDate, l.txnId, l.chqNo, l.ref, l.desc, l.debit, l.credit, l.type, l.accCode, l.accHead,
        l.paidTo || null, l.trf ? "Y" : "N", l.trfNo || null, l.trfDate || null, l.vat ? "Y" : "N", l.vchrDate, JSON.stringify(l.settle || []), l.fromRule, l.sel ? "Y" : "N",
        p.tranType || null, p.vchrNo || null, p.postedSig || null];
    });
    for (let i = 0; i < rows.length; i += 200) {
      const part = rows.slice(i, i + 200);
      await conn.query(
        `INSERT INTO bank_st_batch_dtl (BATCH_NO, LINE_NO, TXN_DATE, TXN_ID, CHQ_NO, REF_NO, DESCRIPTION, DEBIT, CREDIT, LINE_TYPE,
                                        ACC_CODE, ACC_HEAD, PAID_TO, TRF_YN, TRF_NO, TRF_DATE, VAT_SPLIT, VCHR_DATE, SETTLE_JSON, FROM_RULE, SELECTED, TRAN_TYPE, VCHR_NO, POSTED_SIG)
         VALUES ?`, [part]);
    }

    // ---- vouchers header of the batch's RV / PV (09-Dec-2026) ----
    //   Approve: every RV / PV of the plan gets its full header (Dr / Cr a/c, amount, currency, Paid To).
    //   Save:    only Paid To (PV) and the bank transfer no. / date of an already posted RV / PV
    //            (accounts / amounts change only through Approve).
    // vouchers whose transfer no. was set by this batch — these are cleared when it is taken off the line
    const trfSet = new Set(oldLines.filter(l => l.vchrNo && l.trfNo).map(l => keyOf(l.tranType, l.vchrNo)));
    if (approve) {
      for (const v of plan.vouchers) if (v.kind !== "JV" && v.no) await setVoucherHdr(conn, v, bankCode, false, trfSet);
    } else {
      for (const l of lines) {
        const p = postedOf.get(l.lineNo);
        if (p && p.vchrNo && (l.type === "RV" || l.type === "PV") && p.tranType === CFG.TT[l.type])
          await setVoucherHdr(conn, { kind: l.type, tt: p.tranType, no: p.vchrNo, lines: [l] }, bankCode, true, trfSet);
      }
    }

    // ---- learn account rules (Approve only) ----
    if (approve) {
      for (const r of body.rules || []) {
        if (!r.ruleKey || !r.accCode) continue;
        await conn.execute(
          `INSERT INTO bank_st_rule (BANK_CODE, KEY_TYPE, RULE_KEY, NEED_WORD, ENTRY_TYPE, ACC_CODE, ACC_HEAD, VAT_SPLIT, CREATED_BY, CREATED_ON)
           VALUES (?,?,?,?,?,?,?,?,?,NOW())
           ON DUPLICATE KEY UPDATE ACC_CODE=VALUES(ACC_CODE), ACC_HEAD=VALUES(ACC_HEAD),
             VAT_SPLIT=VALUES(VAT_SPLIT), USE_COUNT=USE_COUNT+1, LAST_EDITED_BY=VALUES(CREATED_BY), LAST_EDITED_ON=NOW()`,
          [bankCode, r.keyType, cut(r.ruleKey, 60), cut(r.needWord || "", 20), r.entryType, r.accCode, cut(r.accHead, 100), r.vatSplit ? "Y" : "N", user]);
      }
    }
    const summary = {
      created: plan.vouchers.filter(v => v.state === "new").length,
      changed: plan.vouchers.filter(v => v.state === "changed").length,
      unchanged: plan.vouchers.filter(v => v.state === "same").length,
      deleted: plan.removed.length,
      regenerated,                // of `changed`: rebuilt only because the user marked them
    };
    return { batchNo, version, status, summary };
  }

  /**
   * vouchers header of one RV / PV: ACC_CODE = Dr a/c, CUST_CODE = Cr a/c, AMOUNT, AED currency, Paid To.
   * textOnly: just PAID_TO and the bank transfer no. / date (Save of a posted RV / PV).
   * trfSet: keys of vouchers whose transfer no. this batch had set. Columns missing in vouchers are skipped.
   */
  async function setVoucherHdr(conn, v, bankCode, textOnly, trfSet) {
    const vmap = await getVoucherMap(conn);
    const l = v.lines[0];
    const amt = lineAmt(l);
    const paidTo = v.kind === "PV" ? cut(l.paidTo || l.accHead || "", CFG.PAID_TO_LEN) || null : undefined;
    const trf = l.trf && l.trfNo ? { BANK_TRF_NO: l.trfNo, BANK_TRF_DATE: l.trfDate || null }
      : trfSet && trfSet.has(keyOf(v.tt, v.no)) ? { BANK_TRF_NO: null, BANK_TRF_DATE: null } : {};
    if (trf.BANK_TRF_NO && !vmap.BANK_TRF_NO) throw httpErr(500, "vouchers.BANK_TRF_NO is missing — run bankStTrf.sql and restart the backend");
    const vals = textOnly
      ? { PAID_TO: paidTo, ...trf }
      : {
          ...trf,
          ACC_CODE: v.kind === "RV" ? bankCode : l.accCode,  // Dr
          CUST_CODE: v.kind === "RV" ? l.accCode : bankCode, // Cr
          AMOUNT: amt,
          AMOUNT_FRGN: amt,
          CUR_CODE: CFG.CUR_LOCAL,
          CONV_RATE: 1,
          ...(v.kind === "PV" ? { PAID_TO: paidTo } : {}),
        };
    const keys = Object.keys(vals).filter((k) => vmap[k] && vals[k] !== undefined);
    if (!keys.length) return;
    const fit = (k, x) => (typeof x === "string" && vmap[k].len ? cut(x, vmap[k].len) : x);
    await conn.execute(
      `UPDATE vouchers SET ${keys.map((k) => `${vmap[k].col} = ?`).join(", ")} WHERE ${vmap.TRAN_TYPE.col} = ? AND ${vmap.VCHR_NO.col} = ?`,
      [...keys.map((k) => fit(k, vals[k])), v.tt, v.no]);
  }

  /** writes the vouchers of a plan: new ones numbered, changed ones rebuilt under their number, removed ones deleted */
  async function postVouchers(conn, { bankCode, user, plan, msr }) {
    const vmap = await getVoucherMap(conn);
    const fit = (k, v) => (typeof v === "string" && vmap[k] && vmap[k].len ? cut(v, vmap[k].len) : v);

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

    const clearLines = async (tt, no) => {
      await conn.execute("DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [tt, no]);
      await conn.execute("DELETE FROM adj_dtl WHERE SOURCE_TYPE = ? AND SOURCE_DOC = ?", [tt, no]);
      await conn.execute("DELETE FROM rcp_on_acc WHERE DOC_TYPE = ? AND DOC_NO = ?", [tt, no]);
    };
    const insVoucher = (tt, no, date, narr, ref) => {
      const vals = { TRAN_TYPE: tt, VCHR_NO: no, DATE: date, NARRATION: narr, REF_NO: ref, MAIN_SR_NO: msr, CREATED_BY: user, CREATED_ON: new Date() };
      const keys = Object.keys(vals).filter(k => vmap[k]);
      return conn.execute(
        `INSERT INTO vouchers (${keys.map(k => vmap[k].col).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
        keys.map(k => fit(k, vals[k])));
    };
    const updVoucher = (tt, no, date, narr, ref) => {
      const vals = { DATE: date, NARRATION: narr, REF_NO: ref, LAST_EDITED_BY: user, LAST_EDITED_ON: new Date() };
      const keys = Object.keys(vals).filter(k => vmap[k]);
      return conn.execute(
        `UPDATE vouchers SET ${keys.map(k => `${vmap[k].col} = ?`).join(", ")} WHERE ${vmap.TRAN_TYPE.col} = ? AND ${vmap.VCHR_NO.col} = ?`,
        [...keys.map(k => fit(k, vals[k])), tt, no]);
    };
    const insTran = (tt, no, date, sr, acc, amt, dbcr, n1, ref) => conn.execute(
      `INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, DATTE, SR_NO, ACC_CODE, AMOUNT, DB_CR, NARRATION1, NARRATION2, REF_NO, MAIN_SR_NO)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [tt, no, date, sr, acc, r2(amt), dbcr, cut(n1, CFG.NARR_LEN), cut(`Bank St. ${ref}`, CFG.NARR_LEN), cut(ref, CFG.REF_LEN), msr]);

    // vouchers no line posts any more
    for (const o of plan.removed) {
      await clearLines(o.tt, o.no);
      await conn.execute(`DELETE FROM vouchers WHERE ${vmap.TRAN_TYPE.col} = ? AND ${vmap.VCHR_NO.col} = ?`, [o.tt, o.no]);
    }

    for (const v of plan.vouchers) {
      if (v.state === "same") continue;
      const narr = v.kind === "JV" ? `Bank charges ${v.date}` : v.lines[0].desc;
      const ref = v.lines.map(l => l.ref).join(",");
      if (v.state === "new") {
        v.no = await take(v.tt);
        v.key = keyOf(v.tt, v.no);
        await insVoucher(v.tt, v.no, v.date, narr, ref);
      } else {
        await clearLines(v.tt, v.no);
        await updVoucher(v.tt, v.no, v.date, narr, ref);
      }

      if (v.kind === "JV") {
        // one JV per day; each charge its own Dr (and VAT) line and its own Cr bank line
        let sr = 0;
        for (const l of v.lines) {
          const amt = lineAmt(l);
          const base = l.vat ? r2(amt / 1.05) : amt;
          const vat = r2(amt - base);
          await insTran(v.tt, v.no, v.date, ++sr, l.accCode, base, "D", l.desc, l.ref);
          if (vat > 0) await insTran(v.tt, v.no, v.date, ++sr, CFG.INPUT_VAT_ACC, vat, "D", `VAT on ${l.desc}`, l.ref);
          await insTran(v.tt, v.no, v.date, ++sr, bankCode, amt, "C", l.desc, l.ref);
        }
        continue;
      }

      // RV / PV — one voucher per statement line
      const l = v.lines[0];
      const amt = lineAmt(l);
      if (v.kind === "RV") {
        await insTran(v.tt, v.no, v.date, 1, bankCode, amt, "D", l.desc, l.ref);
        await insTran(v.tt, v.no, v.date, 2, l.accCode, amt, "C", l.desc, l.ref);
      } else {
        await insTran(v.tt, v.no, v.date, 1, l.accCode, amt, "D", l.desc, l.ref);
        await insTran(v.tt, v.no, v.date, 2, bankCode, amt, "C", l.desc, l.ref);
      }
      let settled = 0;
      for (const s of l.settle || []) {
        const a = r2(s.amt);
        if (a <= 0) continue;
        await conn.execute(
          `INSERT INTO adj_dtl (SOURCE_DOC, SOURCE_TYPE, SOURCE_DATE, ACC_CODE, STLD_DOC, STLD_TYPE, STLD_AMT, STLD_DBCR, STLD_DATE, MAIN_SR_NO, REF_NO)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          [v.no, v.tt, v.date, l.accCode, s.vchrNo, s.tranType, a, v.kind === "RV" ? "C" : "D", v.date, msr, cut(l.ref, CFG.REF_LEN)]);
        settled += a;
      }
      const left = r2(amt - settled);
      if (v.kind === "RV" && isCustomer(l.accCode) && left > 0.005) {
        await conn.execute(
          `INSERT INTO rcp_on_acc (DOC_NO, DOC_TYPE, DOC_DATE, CUST_CODE, AMOUNT, DB_CR, STLD_AMT, STLD_TYPE, MAIN_SR_NO)
           VALUES (?,?,?,?,?,?,?,?,?)`, [v.no, v.tt, v.date, l.accCode, left, "C", 0, null, msr]);
      }
    }
    // (the voucher no. is not part of the signature, so the signatures taken before numbering stay valid)
  }

  router.post("/bank-st-entry/batch/save", async (req, res) => {
    try {
      const out = await inTx((conn) => saveBatch(conn, req.body || {}, userOf(req), false));
      const screen = await batchForScreen(pool(), out.batchNo);
      res.json({ ok: true, ...out, ...screen });
    } catch (e) { fail(res, e); }
  });

  router.post("/bank-st-entry/batch/approve", async (req, res) => {
    try {
      const out = await inTx((conn) => saveBatch(conn, req.body || {}, userOf(req), true));
      const screen = await batchForScreen(pool(), out.batchNo);
      res.json({ ok: true, ...out, ...screen });
    } catch (e) { fail(res, e); }
  });

  /** batch locked for change, checked against the version the screen loaded */
  async function lockBatch(conn, batchNo, version, verb) {
    const hdr = await loadHdr(conn, batchNo, true);
    if (!hdr) throw httpErr(404, `Batch ${batchNo} not found — it may have been deleted by another user`);
    if (version !== undefined && version !== null && version !== "" && Number(version) !== Number(hdr.VERSION))
      throw httpErr(409, `Batch ${batchNo} was changed by ${hdr.LAST_EDITED_BY || "another user"} — refresh the list; nothing was ${verb}`);
    return hdr;
  }

  /** deletes every voucher the batch generated (Revoke / Delete); refused for locked or closed-period vouchers */
  async function unpostBatch(conn, hdr, lines, user, what) {
    const keys = [...new Set(lines.filter(l => l.vchrNo).map(l => keyOf(l.tranType, l.vchrNo)))];
    if (!keys.length) return 0;
    const locked = await lockedVouchers(conn, keys);
    if (locked.size)
      throw httpErr(409, `${what} refused: ${[...locked].map(([k, why]) => `${describeKey(k)} (${why})`).join(", ")}`);
    const [[per]] = await conn.query("SELECT DATE_FORMAT(START_DATE,'%Y-%m-%d') AS F, DATE_FORMAT(END_DATE,'%Y-%m-%d') AS T FROM ac_period");
    const dates = await voucherDates(conn, keys);
    const out = keys.find(k => dates.get(k) && (dates.get(k) < per.F || dates.get(k) > per.T));
    if (out) throw httpErr(400, `${what} refused: ${describeKey(out)} is dated ${dates.get(out)}, outside the accounting period`);
    const removed = keys.map(k => { const [tt, no] = k.split("|"); return { key: k, tt, no }; });
    await postVouchers(conn, { bankCode: hdr.BANK_CODE, user, plan: { vouchers: [], removed }, msr: null });
    return keys.length;
  }

  // ---------- Approve from the list: posts the batch as it was saved ----------
  router.post("/bank-st-entry/batch/:no/approve", async (req, res) => {
    const batchNo = req.params.no;
    try {
      const out = await inTx(async (conn) => {
        const hdr = await lockBatch(conn, batchNo, req.body && req.body.version, "approved");
        const lines = await loadLines(conn, batchNo);
        return saveBatch(conn, { batchNo, version: hdr.VERSION, hdr: { bankCode: hdr.BANK_CODE }, lines }, userOf(req), true);
      });
      res.json({ ok: true, ...out });
    } catch (e) { fail(res, e); }
  });

  // ---------- Revoke: deletes the batch's vouchers, batch back to Saved ----------
  //   The voucher numbers are released (the lines keep their accounts, dates and ticks);
  //   Approve again posts them under new numbers.
  router.post("/bank-st-entry/batch/:no/revoke", async (req, res) => {
    const batchNo = req.params.no;
    const user = userOf(req);
    try {
      const out = await inTx(async (conn) => {
        const hdr = await lockBatch(conn, batchNo, req.body && req.body.version, "revoked");
        const lines = await loadLines(conn, batchNo);
        if (!lines.some(l => l.vchrNo)) throw httpErr(409, `Batch ${batchNo} has no vouchers to revoke`);
        const n = await unpostBatch(conn, hdr, lines, user, "Revoke");
        await conn.execute("UPDATE bank_st_batch_dtl SET TRAN_TYPE = NULL, VCHR_NO = NULL, POSTED_SIG = NULL WHERE BATCH_NO = ?", [batchNo]);
        await conn.execute(
          `UPDATE bank_st_batch SET STATUS = 'D', POSTED_COUNT = 0, VERSION = VERSION + 1, APPROVED_BY = NULL, APPROVED_ON = NULL,
                  LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE BATCH_NO = ?`, [user, batchNo]);
        return { vouchersDeleted: n };
      });
      res.json({ ok: true, batchNo, ...out });
    } catch (e) { fail(res, e); }
  });

  // ---------- delete a batch and the vouchers it generated ----------
  router.delete("/bank-st-entry/batch/:no", async (req, res) => {
    const batchNo = req.params.no;
    try {
      const out = await inTx(async (conn) => {
        const hdr = await lockBatch(conn, batchNo, req.query.version, "deleted");
        const lines = await loadLines(conn, batchNo);
        const n = await unpostBatch(conn, hdr, lines, userOf(req), "Delete");
        await conn.execute("DELETE FROM bank_st_batch_dtl WHERE BATCH_NO = ?", [batchNo]);
        await conn.execute("DELETE FROM bank_st_batch WHERE BATCH_NO = ?", [batchNo]);
        return { vouchersDeleted: n };
      });
      res.json({ ok: true, batchNo, ...out });
    } catch (e) { fail(res, e); }
  });

    // ── Paid To list (F9 on the Paid To cell): suppliers + acc_mst REPORT_LN 201 ──
  router.get("/paidto-lov", async (req, res) => {
    try {
      const [rows] = await connection.promise().query(
        `SELECT 'S' AS SRC, TRIM(s.SUP_CODE) AS CODE, TRIM(s.SUP_NAME) AS NAME
           FROM sup_mst s
          WHERE TRIM(COALESCE(s.SUP_NAME, '')) <> ''
         UNION ALL
         SELECT 'A' AS SRC, TRIM(a.ACC_CODE) AS CODE, TRIM(a.ACC_HEAD) AS NAME
           FROM acc_mst a
          WHERE a.REPORT_LN = 201
            AND TRIM(COALESCE(a.ACC_HEAD, '')) <> ''
         ORDER BY NAME`
      );
      res.json(rows);
    } catch (err) {
      console.warn("paidto-lov error:", err.message);
      res.status(500).json({ message: err.sqlMessage || err.message });
    }
  });
  router.planPosting = planPosting; // exposed for tests
  router.readNote = async (buf) => { const n = readNoteText(await pdfCells(buf)); return { ...n, pick: pickTrfNo(n) }; };
  return router;
};
