// routes/rakStatementPdf.js — RAK Bank "Your Bank Statement" PDF → transaction rows (server side)
//
// Layout (current RAK statement):
//   Date | Description | Cheque/Transaction ID | Withdrawal | Deposit | Balance ("408,456.91 Cr.")
//   The date sits on one line; description and IDs run above and below it.
//   Cheque no. (6 digits) is printed above the Txn ID (M…/S…).
// Each text piece is given to the transaction whose date line is nearest vertically.
//
// Needs: npm i pdfjs-dist@4   (ESM — loaded with dynamic import from CommonJS)

const MONTHS = { JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06", JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12" };
const DATE_RX = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/;
const AMT_RX = /^-?[\d,]+\.\d{2}$/;
const BAL_RX = /^([\d,]+\.\d{2})\s*(Cr|Dr)\.?$/i;
const ARABIC = /[؀-ۿ]/;

const num = (s) => Number(String(s).replace(/,/g, ""));
const isoDate = (m) => `${m[3]}-${MONTHS[m[2].toUpperCase()]}-${m[1]}`;

let pdfjsP = null;
const loadPdfjs = () => (pdfjsP ||= import("pdfjs-dist/legacy/build/pdf.mjs"));

async function pageItems(page) {
  const tc = await page.getTextContent();
  return tc.items
    .filter((it) => it.str && it.str.trim() && !ARABIC.test(it.str))
    .map((it) => ({ s: it.str.trim(), x: it.transform[4], y: it.transform[5] }));
}

function balanceFrom(text, label) {
  const m = text.match(new RegExp(label + "[^\\d]*AED\\s*([\\d,]+\\.\\d{2})\\s*(Cr|Dr)?", "i"));
  if (!m) return null;
  return num(m[1]) * (/dr/i.test(m[2] || "") ? -1 : 1);
}

/** @returns {Promise<{rows, openingBalance, closingBalance, period, accountNo, warnings}>} */
async function parseRakStatement(buffer) {
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), disableFontFace: true, verbosity: 0 }).promise;
  const rows = [];
  let summaryText = "";

  for (let p = 1; p <= doc.numPages; p++) {
    const items = await pageItems(await doc.getPage(p));
    if (p === 1) summaryText = items.map((i) => i.s).join(" ");

    const hdr = (name) => items.find((i) => i.s === name);
    const hDate = hdr("Date"), hW = hdr("Withdrawal"), hD = hdr("Deposit"), hB = hdr("Balance");
    if (!hDate || !hW || !hD || !hB) continue;                 // no transaction table on this page
    const hId = items.find((i) => /^Cheque\/Transaction/i.test(i.s));
    const topY = hDate.y - 4;

    // column edges from the header positions
    const xDescFrom = hDate.x + 40;
    const xIdFrom = hId ? hId.x + 20 : 235;
    const xWFrom = hW.x - 25;
    const xWdSplit = (hW.x + hD.x) / 2 + 10;
    const xBalFrom = hB.x - 20;

    const anchors = items
      .filter((i) => i.y < topY && i.x < xDescFrom && DATE_RX.test(i.s))
      .sort((a, b) => b.y - a.y);
    if (!anchors.length) continue;

    const blocks = anchors.map((a) => ({ a, desc: [], ids: [], debit: 0, credit: 0, bal: null }));
    const lowest = anchors[anchors.length - 1].y - 25;

    for (const it of items) {
      if (it.y >= topY || it.y < lowest || anchors.includes(it)) continue;
      // nearest date line
      let best = null, bd = Infinity;
      for (const b of blocks) { const d = Math.abs(b.a.y - it.y); if (d < bd) { bd = d; best = b; } }
      if (!best || bd > 22) continue;

      if (it.x >= xBalFrom) {
        const m = it.s.match(BAL_RX);
        if (m) best.bal = num(m[1]) * (/dr/i.test(m[2]) ? -1 : 1);
      } else if (it.x >= xWFrom && AMT_RX.test(it.s)) {
        if (it.x < xWdSplit) best.debit = num(it.s); else best.credit = num(it.s);
      } else if (it.x >= xIdFrom && it.x < xWFrom) {
        best.ids.push(it);
      } else if (it.x >= xDescFrom && it.x < xIdFrom) {
        best.desc.push(it);
      }
    }

    for (const b of blocks) {
      if (!b.debit && !b.credit) continue;
      const byTop = (u, v) => b.a.y - u.y - (b.a.y - v.y) || u.x - v.x;   // top to bottom
      const desc = b.desc.sort(byTop).map((i) => i.s).join(" ").replace(/\s+/g, " ").trim();
      const idTexts = b.ids.sort(byTop).map((i) => i.s);
      const chqNo = idTexts.find((s) => /^\d{4,8}$/.test(s)) || "";
      const ref = idTexts.find((s) => /^[A-Z]{1,2}\d{5,}$/.test(s)) || idTexts.find((s) => s !== chqNo) || "";
      rows.push({ date: isoDate(b.a.s.match(DATE_RX)), desc, chqNo, ref, debit: b.debit, credit: b.credit, balance: b.bal });
    }
  }

  // Statement is newest first — check each line against the running balance.
  const warnings = [];
  for (let i = 0; i < rows.length - 1; i++) {
    const cur = rows[i], older = rows[i + 1];
    if (cur.balance == null || older.balance == null) continue;
    const expect = Math.round((older.balance + cur.credit - cur.debit) * 100) / 100;
    if (Math.abs(expect - cur.balance) > 0.01) warnings.push(`Balance does not follow on ${cur.date} ${cur.ref} (${cur.desc.slice(0, 30)})`);
  }

  rows.reverse();                                            // oldest first, as entered
  rows.forEach((r, i) => { r.sr = i + 1; });

  const period = summaryText.match(/Statement Period:\s*(\d{2}-[A-Za-z]{3}-\d{4})\s*TO\s*(\d{2}-[A-Za-z]{3}-\d{4})/i);
  return {
    rows,
    openingBalance: balanceFrom(summaryText, "Opening Balance"),
    closingBalance: balanceFrom(summaryText, "Closing Balance"),
    period: period ? { from: isoDate(period[1].match(DATE_RX)), to: isoDate(period[2].match(DATE_RX)) } : null,
    accountNo: (summaryText.match(/Account Number:\s*(\d{6,})/i) || [])[1] || "",
    warnings,
  };
}

module.exports = { parseRakStatement };
