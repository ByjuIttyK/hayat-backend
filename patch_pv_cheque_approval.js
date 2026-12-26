// Bank PV approval: needed only when the PV has a cheque (26-Dec-2026).
// Run once in E:\hayatApi :   node patch_pv_cheque_approval.js
// Changes routes\pvApprovalApi.js only; the old file is kept as pvApprovalApi.js.bak
const fs = require("fs"), path = require("path");
const file = path.join(process.cwd(), "routes", "pvApprovalApi.js");
const stop = (m) => { console.error("NOT CHANGED: " + m); process.exit(1); };
if (!fs.existsSync(file)) stop("routes\\pvApprovalApi.js not found. Run this inside E:\\hayatApi");
const old = fs.readFileSync(file, "utf8"), crlf = old.includes("\r\n");
let s = old.replace(/\r\n/g, "\n");
if (s.includes("FROM pdc_isu")) { console.log("Already done - nothing to change."); process.exit(0); }

const FN = /(?:\/\*\*[^\n]*\*\/\n)?async function needingApproval\([^)]*\) \{\n[\s\S]*?\n\}\n/g;
if ((s.match(FN) || []).length !== 1) stop("function needingApproval was not found as expected. Send me the file.");
s = s.replace(FN, () => `/**
 * Of these vouchers, the ones that need approval (26-Dec-2026): the PV has a
 * cheque no. (pdc_isu or current_chq) AND is credited to a bank / PDC Issued
 * account. Bank transfers and credit card payments need no approval.
 * Used by the PV screen, the PV list, phone approval and the weekly summary.
 */
async function needingApproval(db, tranType, vchrNos) {
  if (!vchrNos.length) return new Set();
  const [chq] = await db.query(
    \`SELECT VCHR_NO FROM pdc_isu
      WHERE TRAN_TYPE = ? AND VCHR_NO IN (?) AND TRIM(COALESCE(CHQ_NO, '')) <> ''
     UNION
     SELECT VCHR_NO FROM current_chq
      WHERE TRAN_TYPE = ? AND VCHR_NO IN (?) AND TRIM(COALESCE(CHQ_NO, '')) <> ''\`,
    [tranType, vchrNos, tranType, vchrNos]
  );
  if (!chq.length) return new Set();
  const [rows] = await db.query(
    \`SELECT DISTINCT VCHR_NO FROM tran_acc
      WHERE TRAN_TYPE = ? AND VCHR_NO IN (?) AND DB_CR = 'C' AND TRIM(ACC_CODE) IN (?)\`,
    [tranType, chq.map((r) => r.VCHR_NO), await approvalAccounts(db)]
  );
  return new Set(rows.map((r) => String(r.VCHR_NO).trim()));
}
`);
// wording only
s = s.replace("as saved is not paid from a bank or PDC Issued account — no approval is needed",
  "as saved has no cheque from a bank or PDC Issued account — no approval is needed");
s = s.replace("//   Only when the PV is paid from (Credit side):",
  "//   Only when the PV has a CHEQUE NO. (26-Dec-2026) and is paid from (Credit side):");

fs.writeFileSync(file + ".bak", old);
fs.writeFileSync(file, crlf ? s.replace(/\n/g, "\r\n") : s);
console.log("Done: routes\\pvApprovalApi.js changed. Now restart the backend.");
