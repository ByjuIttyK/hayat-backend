// patch_forecast_debit.js - run once:  node patch_forecast_debit.js      25-Dec-2026
// Cash Flow Forecast: expense accounts are shown and forecast by their DEBIT TOTAL, not the balance (Dr - Cr).
// An account is listed when it has any debit in the period, even if its balance is zero.
// Changes 4 files, all or none. Keeps a .bak4 copy of each. Safe to run again.
const fs = require("fs"), vm = require("vm"), path = require("path");
const API = process.argv[2] || "E:\\hayatApi", WEB = process.argv[3] || "E:\\hayatprgs";
const cf = path.join(WEB, "src", "components", "cf");
const jobs = [
  { file: path.join(API, "routes", "cashFlowApi.js"), done: "T: r2(Math.max(0, Number(a.CHG) || 0)), M:", js: true, edits: [
    ["debits only", /(SUM\(CASE WHEN t\.DB_CR = 'D' THEN t\.AMOUNT ELSE )-t\.AMOUNT( END\)\s+FROM tran_acc t\s+WHERE t\.ACC_CODE = a\.ACC_CODE)/, "KEEP0"],
    ["debit total in the reply", /M: r2\(Math\.max\(0, Number\(a\.CHG\) \|\| 0\) \/ n\)/, "T: r2(Math.max(0, Number(a.CHG) || 0)), M: r2(Math.max(0, Number(a.CHG) || 0) / n)"],
    ["comment", /average ledger charge \(Dr - Cr\) of the last full months\./, "average debit total of the last full months (credits are not deducted)."],
  ] },
  { file: path.join(API, "routes", "fcOtherExpApi.js"), done: "THEN AMOUNT ELSE 0 END) AS CHG", js: true, edits: [
    ["debits only", /THEN AMOUNT ELSE -AMOUNT END\) AS CHG/, "THEN AMOUNT ELSE 0 END) AS CHG"],
    ["comment 1", /with their charge of the last 12 full months/, "with their debit total of the last 12 full months"],
    ["comment 2", /Accounts with no charge are left out\./, "CHG = debits only, credits are not deducted. Accounts with no debit are left out."],
  ] },
  { file: path.join(cf, "FcSchedule.tsx"), done: "debit: a.T", edits: [
    ["account type", /export interface ExpAcc \{ C: string; P: string; M: number;/, "export interface ExpAcc { C: string; P: string; T?: number; M: number;"],
    ["row type", /name: string; monthly: number \| null;/, "name: string; debit?: number; monthly: number | null;"],
    ["row", /monthly: a\.M, vals/, "debit: a.T, monthly: a.M, vals"],
    ["note", /Average per month = ledger charge of the last/, "Debit = total debits, credits not deducted. The average per month is over the last"],
    ["heading", /<th scope="col">Avg \/ month<\/th>/, "<th scope=\"col\">Debit, {months} month{months === 1 ? \"\" : \"s\"}</th><th scope=\"col\">Avg / month</th>"],
    ["span", /colSpan=\{buckets\.length \+ 3\}/, "colSpan={buckets.length + 4}"],
    ["figure", /<td>\{r\.monthly === null/, "<td>{r.debit === undefined ? \"\" : fmt(r.debit)}</td><td>{r.monthly === null"],
    ["total row", /Total, as in the forecast<\/th><td \/><td \/>/, "Total, as in the forecast</th><td /><td>{fmt(sum(k.rows.map((r) => r.debit || 0)))}</td><td />"],
  ] },
  { file: path.join(cf, "FcOther.tsx"), done: "Debit, {months} months", edits: [
    ["heading", /<th scope="col">Last \{months\} months<\/th>/, "<th scope=\"col\">Debit, {months} months</th>"],
    ["message", /has a charge in the last/, "has a debit in the last"],
  ] },
];
const out = [];
let bad = false;
for (const j of jobs) {
  try {
    const raw = fs.readFileSync(j.file, "utf8"), crlf = raw.includes("\r\n");
    let s = raw.replace(/\r\n/g, "\n");
    if (s.includes(j.done)) { console.log("ALREADY DONE " + j.file); continue; }
    for (const [what, re, to] of j.edits) {
      const n = (s.match(new RegExp(re.source, "g")) || []).length;
      if (n !== 1) throw new Error(`"${what}" found ${n} times, expected once`);
      s = to === "KEEP0" ? s.replace(re, (_, a, b) => a + "0" + b) : s.replace(re, () => to);
    }
    if (j.js) new vm.Script(`(function(exports,require,module){${s}\n})`, { filename: j.file });
    out.push({ file: j.file, raw, text: crlf ? s.replace(/\n/g, "\r\n") : s });
  } catch (e) { bad = true; console.log("DOES NOT FIT " + j.file + "\n   " + e.message); }
}
if (bad) console.log("\nNOTHING WAS CHANGED. Send me the file(s) named above and I will make the change in them.");
else for (const o of out) { fs.writeFileSync(o.file + ".bak4", o.raw); fs.writeFileSync(o.file, o.text); console.log("CHANGED " + o.file + "   (old copy: .bak4)"); }
