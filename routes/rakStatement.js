// routes/rakStatement.js — RAK Bank statement file (CSV or PDF) → transaction rows
//
// parseRakStatement(buffer) looks at the file content:
//   CSV ("Account_Transactions_CSV...") → read here
//   PDF                                → passed to rakStatementPdf.js, unchanged
// Both return { rows, openingBalance, closingBalance, period, accountNo, warnings }
//   rows: { sr, date (ISO), desc, chqNo, ref (bank Txn ID), debit, credit, balance }, oldest first
//
// CSV columns are found by heading name, not position. If RAK renames a heading, add the new name below.

const HEADINGS = {
  date:    ["date", "transaction date"],
  ref:     ["transaction id", "txn id"],
  chqNo:   ["cheque number", "cheque no", "cheque no."],
  desc:    ["description"],
  debit:   ["withdrawal", "debit"],
  credit:  ["deposit", "credit"],
  balance: ["balance"],
};

const fail = (msg) => { throw new Error(msg); };
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const money = (n) => (n / 100).toFixed(2);

/** "442,753.31" → 44275331 (whole fils, so there are no rounding differences) */
function fils(text, where) {
  const s = clean(text).replace(/,/g, "");
  if (!s) return 0;
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) fail(`${where}: "${clean(text)}" is not an amount`);
  return Math.round(Number(s) * 100);
}

/** dd/mm/yyyy → yyyy-mm-dd */
function isoDate(text, where) {
  const m = clean(text).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const iso = m ? `${m[3]}-${m[2]}-${m[1]}` : "";
  const d = new Date(`${iso}T00:00:00Z`);
  if (!m || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso)
    fail(`${where}: date "${clean(text)}" is not dd/mm/yyyy. Upload the CSV as downloaded, not re-saved from Excel`);
  return iso;
}

/** CSV text → array of rows. Handles quotes, commas and line breaks inside a cell. */
function readCsv(text) {
  const out = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); out.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (quoted) fail("The CSV file is incomplete (a quote is not closed). Download it again");
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out;
}

/** Cheque no. of a deposited cheque is only in the description */
function depositChqNo(rawDesc) {
  if (!/CHEQUE\s+DEPO/i.test(rawDesc)) return "";
  const m = rawDesc.match(/(?:^|\s)(\d{6});/) || rawDesc.match(/\s(\d{6})\s*$/);
  return m ? m[1] : "";
}

function parseRakCsv(buffer) {
  const lines = readCsv(buffer.toString("utf8").replace(/^\uFEFF/, ""));

  // heading row
  const names = (r) => r.map((c) => clean(c).toLowerCase());
  const at = lines.findIndex((r) => { const n = names(r); return HEADINGS.ref.some((h) => n.includes(h)); });
  if (at < 0) fail("No 'Transaction ID' heading found. This is not a RAK Bank transactions CSV");
  const head = names(lines[at]);
  const col = {};
  for (const [key, list] of Object.entries(HEADINGS)) {
    col[key] = head.findIndex((h) => list.includes(h));
    if (col[key] < 0) fail(`Column "${list[0]}" not found in the CSV. Headings in the file: ${head.filter(Boolean).join(", ")}`);
  }

  // Name / Account Id / From Date / To Date above the heading row
  const info = {};
  for (const r of lines.slice(0, at)) {
    const v = r.map(clean).filter(Boolean);
    if (v.length > 1) info[v[0].toLowerCase()] = v[1];
  }
  const period = info["from date"] && info["to date"]
    ? { from: isoDate(info["from date"], "From Date"), to: isoDate(info["to date"], "To Date") } : null;

  const warnings = [];
  let rows = [], total = null;
  for (const r of lines.slice(at + 1)) {
    if (!r.some((c) => clean(c))) continue;
    if (r.some((c) => /^total$/i.test(clean(c)))) {
      total = { debit: fils(r[col.debit], "Total"), credit: fils(r[col.credit], "Total") };
      continue;
    }
    const ref = clean(r[col.ref]);
    const where = `Line ${rows.length + 1} (${ref || "no Txn ID"})`;
    if (!ref) fail(`${where}: Transaction ID is missing`);
    if (!clean(r[col.balance])) fail(`${where}: balance is missing`);
    const date = isoDate(r[col.date], where);
    if (period && (date < period.from || date > period.to))
      fail(`${where}: date ${clean(r[col.date])} is outside the statement period. Upload the CSV as downloaded, not re-saved from Excel`);
    const debit = fils(r[col.debit], where), credit = fils(r[col.credit], where);
    if ((debit > 0) === (credit > 0)) fail(`${where}: expected either a withdrawal or a deposit`);
    const rawDesc = String(r[col.desc] ?? "").trim();
    let chqNo = clean(r[col.chqNo]);
    if (/^\d{1,5}$/.test(chqNo)) chqNo = chqNo.padStart(6, "0");      // zeros lost in Excel
    rows.push({ date, desc: clean(rawDesc), chqNo: chqNo || depositChqNo(rawDesc), ref, debit, credit, balance: fils(r[col.balance], where) });
  }
  if (!rows.length) fail("No transactions in this CSV");

  // Every line must follow from the running balance. RAK gives newest first; accept either order.
  const breakAt = (list) => list.findIndex((x, i) => i > 0 && list[i - 1].balance + x.credit - x.debit !== x.balance);
  const newestFirst = [...rows].reverse();
  const bad = breakAt(newestFirst);
  if (bad < 0) rows = newestFirst;
  else if (breakAt(rows) >= 0) {
    const x = newestFirst[bad], p = newestFirst[bad - 1];
    fail(`Balance does not follow at ${x.date} ${x.ref} (${x.desc.slice(0, 40)}): expected ${money(p.balance + x.credit - x.debit)}, file has ${money(x.balance)}. Nothing was loaded`);
  }

  const sum = (k) => rows.reduce((s, x) => s + x[k], 0);
  if (!total) warnings.push("The CSV has no Total line, so the totals could not be checked");
  else if (total.debit !== sum("debit") || total.credit !== sum("credit"))
    fail(`Totals do not agree: file ${money(total.debit)} / ${money(total.credit)}, lines ${money(sum("debit"))} / ${money(sum("credit"))}. Nothing was loaded`);

  // The screen identifies a line by Txn ID + amount
  const seen = new Set();
  for (const x of rows) {
    const key = `${x.ref}/${money(x.credit || x.debit)}`;
    if (seen.has(key)) warnings.push(`${key} appears twice in this statement. Check both lines before saving`);
    seen.add(key);
  }

  const first = rows[0];
  return {
    openingBalance: (first.balance - first.credit + first.debit) / 100,
    closingBalance: rows[rows.length - 1].balance / 100,
    period,
    accountNo: ((info["account id"] || "").match(/\d{10,}/) || [""])[0],
    warnings,
    rows: rows.map((x, i) => ({ sr: i + 1, ...x, debit: x.debit / 100, credit: x.credit / 100, balance: x.balance / 100 })),
  };
}

async function parseRakStatement(buffer) {
  const start = buffer.subarray(0, 1024).toString("latin1");
  if (start.includes("%PDF-")) return require("./rakStatementPdf").parseRakStatement(buffer);
  if (start.startsWith("PK") || start.startsWith("\xD0\xCF")) fail("This is an Excel file. Upload the CSV file as downloaded from RAK Bank");
  return parseRakCsv(buffer);
}

module.exports = { parseRakStatement, parseRakCsv };
