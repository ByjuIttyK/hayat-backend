// routes/retentionRoutes.js — Retention Register (Manufacturing Sales)        21-Dec-2026, 22-Dec-2026
// Register in HayatDb.js:  app.use("/api", require("./routes/retentionRoutes")(connection));
// Needs:                   retentionReg.sql (RET_PERC, RET_MONTHS, HANDOVER_DATE, RET_CLAIM_* on job_card)
//
//   GET  /api/retention/list?received=1      one row per job with retention terms, with its invoices
//   GET  /api/retention/job/:jobNo           one job: terms, customer and its invoices (Set retention window)
//   GET  /api/retention/jobs?q=              Job No. dropdown: up to 60 jobs matching no. / project / customer
//   POST /api/retention/terms                { jobNo, retPerc, retMonths, handoverDate, remarks }
//   POST /api/retention/remove               { jobNo }   takes the job off the register (clears its retention fields only)
//   POST /api/retention/claim                { jobNo, claimDate, claimRef }   claimDate null = not claimed
//
// How the figures are worked out (decisions of 21-Dec-2026):
//   • Retention % and the defects period are set on the Mfg. Job; every fabrication invoice of the job
//     (fab_inv_hdr, not cancelled) holds that % of its value BEFORE VAT.
//   • The retention stays in the customer's balance — no separate G/L account. So what is still held
//     on an invoice is read from its settlements:  held = MIN(retention, invoice amount − settled).
//     A customer who pays the invoice less the retention leaves exactly the retention open; when the
//     retention is paid and settled against the invoice, held drops to 0.
//   • Release due = HANDOVER_DATE + RET_MONTHS months (full release, default 12 months).

const express = require("express");

// ── CHECK THESE AGAINST YOUR DATABASE ─────────────────────────────────────────
const CFG = {
  // fab_inv_hdr.NET_AMT holds the invoice total INCLUDING VAT → VAT is taken off for the retention base.
  // If NET_AMT is the value before VAT, set this to false.
  NET_INCLUDES_VAT: true,
  DEFAULT_MONTHS: 12,
  LOCAL_CUR: ["01", "AED", ""],          // fab_inv_hdr.CURR_CODE of an AED invoice
};
// job_card column holding the project / job description — the first one that exists is used
const JOB_DESC_COLS = ["PROJECT_NAME", "PROJECT", "PROJECT_DETAIL", "JOB_DESC", "JOB_NAME", "DESCRIPTION", "NARRATION"];
// ──────────────────────────────────────────────────────────────────────────────

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isoDate = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || "").trim()) ? String(d).trim() : null);
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userOf = (req) =>
  String((req.user && (req.user.USER_NAME || req.user.username || req.user.user_name)) || (req.body && req.body.user) || "ERP_USER").slice(0, 30);

module.exports = function (connection) {
  const router = express.Router();
  const db = () => connection.promise();
  const fail = (res, e) => {
    if (!e.status) console.error("[retention]", e);
    res.status(e.status || 500).send(e.status ? e.message : e.sqlMessage || e.message);
  };

  // job description column, read once from information_schema
  let descCol;
  const jobDescCol = async () => {
    if (descCol !== undefined) return descCol;
    const [cols] = await db().query(
      `SELECT UPPER(COLUMN_NAME) AS C FROM information_schema.columns
        WHERE table_schema = DATABASE() AND LOWER(table_name) = 'job_card'`);
    const have = new Set(cols.map((c) => c.C));
    if (!have.has("RET_PERC")) throw httpErr(500, "job_card has no RET_PERC column — run retentionReg.sql and restart the backend");
    descCol = JOB_DESC_COLS.find((c) => have.has(c)) || null;
    return descCol;
  };

  // customer column of job_card (a job without invoices still shows its customer)
  let custCol;
  const jobCustCol = async () => {
    if (custCol !== undefined) return custCol;
    const [cols] = await db().query(
      `SELECT UPPER(COLUMN_NAME) AS C FROM information_schema.columns
        WHERE table_schema = DATABASE() AND LOWER(table_name) = 'job_card'`);
    const have = new Set(cols.map((c) => c.C));
    custCol = ["CUST_CODE", "CUSTOMER_CODE", "CUS_CODE"].find((c) => have.has(c)) || null;
    return custCol;
  };

  /** invoices of these jobs with what is still open on each (AED) */
  async function invoicesOf(jobNos) {
    if (!jobNos.length) return [];
    const [rows] = await db().query(
      `SELECT f.INV_NO, DATE_FORMAT(f.INV_DATE,'%Y-%m-%d') AS INV_DATE, f.CUST_CODE, f.JOB_NO,
              f.NET_AMT, f.VAT_AMOUNT, f.CURR_CODE, f.CONVERT_RATE,
              (SELECT SUM(t.AMOUNT) FROM tran_acc t
                WHERE t.VCHR_NO = f.INV_NO AND t.ACC_CODE = f.CUST_CODE AND t.DB_CR = 'D') AS AR_AMT,
              (SELECT SUM(a.STLD_AMT) FROM adj_dtl a
                WHERE a.STLD_DOC = f.INV_NO AND a.ACC_CODE = f.CUST_CODE) AS STLD_AMT,
              (SELECT DATE_FORMAT(MAX(a.SOURCE_DATE),'%Y-%m-%d') FROM adj_dtl a
                WHERE a.STLD_DOC = f.INV_NO AND a.ACC_CODE = f.CUST_CODE) AS LAST_STLD
         FROM fab_inv_hdr f
        WHERE f.JOB_NO IN (?) AND IFNULL(f.INV_CANCELLED,'N') <> 'Y'
        ORDER BY f.INV_DATE, f.INV_NO`, [jobNos]);
    return rows;
  }

  /** one invoice → its retention figures (AED) */
  const invFigures = (inv, perc) => {
    const cur = String(inv.CURR_CODE ?? "").trim().toUpperCase();
    const rate = CFG.LOCAL_CUR.includes(cur) ? 1 : Number(inv.CONVERT_RATE) || 1;
    const net = r2(Number(inv.NET_AMT) * rate);
    const vat = r2(Number(inv.VAT_AMOUNT) * rate);
    const base = r2(CFG.NET_INCLUDES_VAT ? net - vat : net);
    const total = inv.AR_AMT != null ? r2(inv.AR_AMT) : r2(CFG.NET_INCLUDES_VAT ? net : net + vat);
    const open = Math.max(0, r2(total - r2(inv.STLD_AMT)));
    const retention = r2(base * perc / 100);
    const held = r2(Math.min(retention, open));
    return {
      invNo: inv.INV_NO, invDate: inv.INV_DATE, custCode: inv.CUST_CODE,
      value: base, vat, gross: r2(CFG.NET_INCLUDES_VAT ? net : net + vat), total, open, retention, held, received: r2(retention - held), lastSettled: inv.LAST_STLD || null,
    };
  };

  async function jobs(where, args) {
    const dc = await jobDescCol();
    const cc = await jobCustCol();
    const [jobsRows] = await db().query(
      `SELECT j.JOB_NO, ${dc ? `j.${dc}` : "NULL"} AS JOB_DESC, ${cc ? `j.${cc}` : "NULL"} AS JOB_CUST, j.RET_PERC, j.RET_MONTHS,
              DATE_FORMAT(j.HANDOVER_DATE,'%Y-%m-%d') AS HANDOVER_DATE,
              DATE_FORMAT(j.RET_CLAIM_DATE,'%Y-%m-%d') AS CLAIM_DATE, j.RET_CLAIM_REF, j.RET_REMARKS,
              DATE_FORMAT(DATE_ADD(j.HANDOVER_DATE, INTERVAL IFNULL(j.RET_MONTHS, ${CFG.DEFAULT_MONTHS}) MONTH),'%Y-%m-%d') AS DUE_DATE
         FROM job_card j WHERE ${where}`, args);
    const invs = await invoicesOf(jobsRows.map((j) => j.JOB_NO));
    const codes = [...new Set([...invs.map((i) => i.CUST_CODE), ...jobsRows.map((j) => j.JOB_CUST)].filter(Boolean))];
    const names = new Map();
    if (codes.length) {
      const [n] = await db().query("SELECT AC_CODE, AC_HEAD FROM ac_list WHERE AC_CODE IN (?)", [codes]);
      n.forEach((r) => names.set(r.AC_CODE, r.AC_HEAD));
    }
    return jobsRows.map((j) => {
      const perc = Number(j.RET_PERC) || 0;
      const lines = invs.filter((i) => i.JOB_NO === j.JOB_NO).map((i) => invFigures(i, perc));
      const sum = (k) => r2(lines.reduce((s, l) => s + l[k], 0));
      const cust = lines[0]?.custCode || j.JOB_CUST || "";
      const lastRcv = lines.filter((l) => l.received > 0).map((l) => l.lastSettled).filter(Boolean).sort().pop() || null;
      return {
        jobNo: j.JOB_NO, jobDesc: j.JOB_DESC || "", custCode: cust, custName: names.get(cust) || "",
        retPerc: perc, retMonths: j.RET_MONTHS == null ? CFG.DEFAULT_MONTHS : Number(j.RET_MONTHS),
        handoverDate: j.HANDOVER_DATE, dueDate: j.HANDOVER_DATE ? j.DUE_DATE : null,
        claimDate: j.CLAIM_DATE, claimRef: j.RET_CLAIM_REF || "", remarks: j.RET_REMARKS || "",
        invValue: sum("value"), retention: sum("retention"), held: sum("held"), received: sum("received"),
        lastReceived: lastRcv, invoices: lines,
      };
    });
  }

  // ── job search for the Job No. dropdown: ?q= matches job no., project or customer ──
  router.get("/retention/jobs", async (req, res) => {
    try {
      const dc = await jobDescCol();
      const cc = await jobCustCol();
      const q = String(req.query.q || "").trim();
      const like = `%${q}%`;
      const where = q
        ? `WHERE j.JOB_NO LIKE ?${dc ? ` OR j.${dc} LIKE ?` : ""}${cc ? " OR a.AC_HEAD LIKE ?" : ""}`
        : "";
      const args = q ? [like, ...(dc ? [like] : []), ...(cc ? [like] : [])] : [];
      const [rows] = await db().query(
        `SELECT j.JOB_NO, ${dc ? `j.${dc}` : "NULL"} AS JOB_DESC, ${cc ? `j.${cc}` : "NULL"} AS CUST_CODE,
                ${cc ? "a.AC_HEAD" : "NULL"} AS CUST_NAME, IFNULL(j.RET_PERC,0) AS RET_PERC
           FROM job_card j ${cc ? `LEFT JOIN ac_list a ON a.AC_CODE = j.${cc}` : ""}
          ${where}
          ORDER BY j.JOB_NO DESC
          LIMIT 60`, args);
      res.json(rows.map((r) => ({
        jobNo: r.JOB_NO, jobDesc: r.JOB_DESC || "", custCode: r.CUST_CODE || "", custName: r.CUST_NAME || "", retPerc: Number(r.RET_PERC) || 0,
      })));
    } catch (e) { fail(res, e); }
  });

  router.get("/retention/list", async (req, res) => {
    try {
      const all = await jobs("IFNULL(j.RET_PERC,0) > 0", []);
      const showReceived = String(req.query.received || "") === "1";
      res.json(all.filter((j) => showReceived || j.held > 0.005 || j.retention === 0));
    } catch (e) { fail(res, e); }
  });

  router.get("/retention/job/:jobNo", async (req, res) => {
    try {
      const [j] = await jobs("j.JOB_NO = ?", [String(req.params.jobNo).trim()]);
      if (!j) return res.status(404).send(`Job ${req.params.jobNo} not found`);
      res.json(j);
    } catch (e) { fail(res, e); }
  });

  router.post("/retention/terms", async (req, res) => {
    try {
      await jobDescCol();
      const { jobNo, retPerc, retMonths, handoverDate, remarks } = req.body || {};
      const no = String(jobNo || "").trim();
      if (!no) throw httpErr(400, "Job no. is required");
      const perc = Number(retPerc);
      if (!(perc >= 0 && perc <= 100)) throw httpErr(400, "Retention % must be between 0 and 100");
      const months = retMonths === "" || retMonths == null ? CFG.DEFAULT_MONTHS : Math.trunc(Number(retMonths));
      if (!(months >= 0 && months <= 120)) throw httpErr(400, "Defects period must be 0–120 months");
      if (handoverDate && !isoDate(handoverDate)) throw httpErr(400, "Handover date is not valid");
      const [r] = await db().query(
        `UPDATE job_card SET RET_PERC = ?, RET_MONTHS = ?, HANDOVER_DATE = ?, RET_REMARKS = ? WHERE JOB_NO = ?`,
        [perc || null, months, isoDate(handoverDate), String(remarks ?? "").trim().slice(0, 200) || null, no]);
      if (!r.affectedRows) throw httpErr(404, `Job ${no} not found`);
      console.log(`[retention] terms of job ${no} set by ${userOf(req)}: ${perc}% / ${months} months / handover ${handoverDate || "-"}`);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // Delete on the register: clears the retention fields of the job. The job, its invoices and the G/L are not touched.
  router.post("/retention/remove", async (req, res) => {
    try {
      await jobDescCol();
      const no = String((req.body && req.body.jobNo) || "").trim();
      if (!no) throw httpErr(400, "Job no. is required");
      const [[old]] = await db().query(
        `SELECT RET_PERC, RET_MONTHS, DATE_FORMAT(HANDOVER_DATE,'%Y-%m-%d') AS HANDOVER_DATE,
                DATE_FORMAT(RET_CLAIM_DATE,'%Y-%m-%d') AS RET_CLAIM_DATE, RET_REMARKS
           FROM job_card WHERE JOB_NO = ?`, [no]);
      if (!old) throw httpErr(404, `Job ${no} not found`);
      if (old.RET_CLAIM_DATE) throw httpErr(409, `A release request was sent for job ${no}. Use Clear request first, then delete.`);
      const [r] = await db().query(
        `UPDATE job_card SET RET_PERC = NULL, RET_MONTHS = NULL, HANDOVER_DATE = NULL, RET_CLAIM_REF = NULL, RET_REMARKS = NULL
          WHERE JOB_NO = ? AND RET_CLAIM_DATE IS NULL`, [no]);
      if (!r.affectedRows) throw httpErr(409, `Job ${no} was changed by another user. Refresh and try again.`);
      // old values go to the PM2 log, so a wrong delete can be keyed in again
      console.log(`[retention] job ${no} removed from the register by ${userOf(req)}; was ${JSON.stringify(old)}`);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  router.post("/retention/claim", async (req, res) => {
    try {
      await jobDescCol();
      const { jobNo, claimDate, claimRef } = req.body || {};
      const no = String(jobNo || "").trim();
      if (!no) throw httpErr(400, "Job no. is required");
      if (claimDate && !isoDate(claimDate)) throw httpErr(400, "Request date is not valid");
      const d = isoDate(claimDate);
      const [r] = await db().query(
        "UPDATE job_card SET RET_CLAIM_DATE = ?, RET_CLAIM_REF = ? WHERE JOB_NO = ?",
        [d, d ? String(claimRef ?? "").trim().slice(0, 40) || null : null, no]);
      if (!r.affectedRows) throw httpErr(404, `Job ${no} not found`);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  return router;
};
