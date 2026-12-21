// routes/purReqRoutes.js — Purchase Requisition with approval, then LPOs from it   21-Dec-2026
//
//   GET  /api/pr/next                  provisional number for a new requisition
//   GET  /api/pr/me                    the user's name and approval rights
//   GET  /api/pr/list?from=&to=        requisitions in the period (and every open one), plus the user's approval rights
//   GET  /api/pr/doc/:no               one requisition: header, lines (with stock and on-order), approval log
//   GET  /api/pr/item/:code            item details for a line: name, unit, part no, stock, on order, default supplier
//   GET  /api/pr/items?q=              item search (location 01), for the item picker
//   GET  /api/pr/suppliers             supplier list for the supplier field
//   POST /api/pr/save                  { isNew, send, rev, hdr, lines }  → { no }   (only Draft or Rejected can change)
//   POST /api/pr/act                   { no, rev, action: "approve" | "reject" | "revoke" | "cancel", remarks }
//        revoke: an approver takes back a check/approval (no LPO made yet) → waiting for check again
//        cancel: the requester or an approver drops a sent/approved/rejected requisition (no LPO made yet) → X
//   POST /api/pr/delete                { no, rev }  only a Draft
//   POST /api/pr/link/:no?sup=CODE     { LPO_NO }  called by Lpoent after it saves an LPO made from this requisition
//
// Approval (rights from Access Rights → Approvals, approvalRightsApi.js):
//   PR1  check by the Purchase Manager, every requisition
//   PR2  final approval by the General Manager, only when the estimated total is over the limit
//        (Company Settings › Purchase › PR_APPROVAL_LIMIT; 5,000 if the setting is missing)
//   admin can do either step.
//
// HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/purReqRoutes")(connection));
const express = require("express");
const { canApprove, userOf } = require("./approvalRightsApi");
const { getSetting } = require("./companySettingsRoutes");

const PR_LIMIT = 5000;                     // AED; used only when the setting PR_APPROVAL_LIMIT is missing
const LOC = "01";                          // stock is kept in location 01 only

class UserError extends Error { constructor(m, code = 400) { super(m); this.status = code; } }
const s = (v) => (v === null || v === undefined ? "" : String(v).trim());
const num = (v) => { const n = Number(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : NaN; };
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const text = (v, max, name, must) => {
  const t = s(v);
  if (must && !t) throw new UserError(`Enter ${name}`);
  if (t.length > max) throw new UserError(`${name[0].toUpperCase()}${name.slice(1)} can have only ${max} characters`);
  return t || null;
};

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const wrap = (what, fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ message: e.message });
      console.error(`pr ${what}:`, e);
      const missing = ["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(e.code);
      res.status(500).json({ message: missing ? "The tables are not ready. Run pur_req.sql first." : "Something went wrong on the server. Please try again." });
    }
  };
  const tx = async (fn) => {
    const c = await db.getConnection();
    try { await c.beginTransaction(); const r = await fn(c); await c.commit(); return r; }
    catch (e) { await c.rollback().catch(() => {}); throw e; } finally { c.release(); }
  };
  const prLimit = async () => { const n = Number(await getSetting(db, "PR_APPROVAL_LIMIT", PR_LIMIT)); return Number.isFinite(n) && n >= 0 ? n : PR_LIMIT; };
  const rights = async (req) => ({ user: userOf(req), limit: await prLimit(), canCheck: await canApprove(db, req, "PR1"), canFinal: await canApprove(db, req, "PR2") });
  const log = (c, no, action, user, remarks) => c.query("INSERT INTO pr_log (PR_NO, ACTION, USER_NAME, REMARKS) VALUES (?, ?, ?, ?)", [no, action, user, remarks || null]);

  // stock in location 01, quantity still to come on open LPOs of the last 12 months, default supplier
  const itemInfo = async (codes) => {
    const list = [...new Set(codes.map(s).filter(Boolean))];
    const out = new Map();
    if (!list.length) return out;
    const [[items], [orders]] = await Promise.all([
      db.query(`SELECT i.ITEM_CODE, i.ITEM_NAME1, i.ITEM_UNIT, i.ARTICLE_CODE, IFNULL(i.CL_STOCK, 0) AS CL_STOCK, i.SUP_CODE, sm.SUP_NAME
        FROM item_mst i LEFT JOIN sup_mst sm ON sm.SUP_CODE = i.SUP_CODE WHERE i.LOC_CODE = ? AND i.ITEM_CODE IN (?)`, [LOC, list]),
      db.query(`SELECT li.ITEM_CODE, SUM(GREATEST(li.QTY - IFNULL(r.RQ, 0), 0)) AS ON_ORDER
        FROM lpo_items li
        JOIN lpo_net n ON n.LPO_NO = li.LPO_NO
        LEFT JOIN (SELECT LPO_NO, ITEM_CODE, SUM(ABS(QTY)) AS RQ FROM srv_items WHERE LPO_NO IS NOT NULL AND ITEM_CODE IN (?) GROUP BY LPO_NO, ITEM_CODE) r
          ON r.LPO_NO = li.LPO_NO AND r.ITEM_CODE = li.ITEM_CODE
        WHERE li.ITEM_CODE IN (?) AND IFNULL(n.CANCELLED, 'N') <> 'Y' AND n.lpo_date >= DATE_SUB(CURDATE(), INTERVAL 12 MONTH)
        GROUP BY li.ITEM_CODE`, [list, list]),
    ]);
    const due = new Map(orders.map((o) => [o.ITEM_CODE, Number(o.ON_ORDER) || 0]));
    items.forEach((i) => out.set(i.ITEM_CODE, {
      ITEM_CODE: i.ITEM_CODE, ITEM_NAME: i.ITEM_NAME1 || "", UNIT: i.ITEM_UNIT || "", PART_NO: i.ARTICLE_CODE || "",
      STOCK: Number(i.CL_STOCK) || 0, ON_ORDER: due.get(i.ITEM_CODE) || 0, SUP_CODE: i.SUP_CODE || "", SUP_NAME: i.SUP_NAME || "",
    }));
    return out;
  };

  // provisional number for a new requisition; the real one is taken inside the save, so it can change
  router.get("/pr/next", wrap("next", async (_req, res) => {
    const [[m]] = await db.query("SELECT IFNULL(MAX(CAST(PR_NO AS UNSIGNED)), 0) + 1 AS n FROM pr_hdr");
    res.json({ no: String(m.n) });
  }));

  router.get("/pr/me", wrap("me", async (req, res) => { res.json(await rights(req)); }));

  router.get("/pr/list", wrap("list", async (req, res) => {
    const from = validDate(s(req.query.from)) ? s(req.query.from) : "1990-01-01", to = validDate(s(req.query.to)) ? s(req.query.to) : "2099-12-31";
    const [rows] = await db.query(`SELECT h.PR_NO AS no, DATE_FORMAT(h.PR_DATE, '%Y-%m-%d') AS date, h.REQ_BY AS reqBy, IFNULL(h.DEPT, '') AS dept, IFNULL(h.JOB_NO, '') AS jobNo,
        DATE_FORMAT(h.NEED_BY, '%Y-%m-%d') AS needBy, h.PRIORITY AS priority, IFNULL(h.REMARKS, '') AS remarks, h.STATUS AS status, h.EST_AMOUNT AS amount, h.REV AS rev,
        IFNULL(h.CHECKED_BY, '') AS checkedBy, DATE_FORMAT(h.CHECKED_ON, '%Y-%m-%d %H:%i') AS checkedOn, IFNULL(h.APPROVED_BY, '') AS approvedBy,
        DATE_FORMAT(h.APPROVED_ON, '%Y-%m-%d %H:%i') AS approvedOn, IFNULL(h.CREATED_BY, '') AS createdBy,
        COUNT(d.SR_NO) AS nLines, SUM(d.LPO_NO IS NOT NULL) AS linked, GROUP_CONCAT(DISTINCT d.LPO_NO ORDER BY d.LPO_NO SEPARATOR ', ') AS lpos
      FROM pr_hdr h LEFT JOIN pr_dtl d ON d.PR_NO = h.PR_NO
      WHERE h.PR_DATE BETWEEN ? AND ? OR h.STATUS IN ('S', 'C', 'A')
      GROUP BY h.PR_NO ORDER BY h.PR_DATE DESC, CAST(h.PR_NO AS UNSIGNED) DESC`, [from, to]);
    const [last] = rows.length ? await db.query(`SELECT l.PR_NO, l.ACTION, l.USER_NAME, l.REMARKS FROM pr_log l
      JOIN (SELECT PR_NO, MAX(srno_row_id) AS id FROM pr_log WHERE PR_NO IN (?) GROUP BY PR_NO) m ON m.id = l.srno_row_id`, [rows.map((r) => r.no)]) : [[]];
    const lastOf = new Map(last.map((l) => [l.PR_NO, { action: l.ACTION, user: l.USER_NAME || "", remarks: l.REMARKS || "" }]));
    res.json({ ...(await rights(req)), rows: rows.map((r) => ({ ...r, amount: Number(r.amount), lines: Number(r.nLines), linked: Number(r.linked) || 0, lpos: r.lpos || "", last: lastOf.get(r.no) || null })) });
  }));

  // Pur.Req. Register: one row per item line in the date range (a PR with no lines gives one row with empty item fields)
  router.get("/pr/register", wrap("register", async (req, res) => {
    const from = validDate(s(req.query.from)) ? s(req.query.from) : "1990-01-01", to = validDate(s(req.query.to)) ? s(req.query.to) : "2099-12-31";
    const dept = s(req.query.dept);
    const [rows] = await db.query(`SELECT h.PR_NO AS no, DATE_FORMAT(h.PR_DATE, '%Y-%m-%d') AS date, h.REQ_BY AS reqBy, IFNULL(h.DEPT, '') AS dept, IFNULL(h.JOB_NO, '') AS jobNo,
        DATE_FORMAT(h.NEED_BY, '%Y-%m-%d') AS needBy, h.PRIORITY AS priority, IFNULL(h.REMARKS, '') AS remarks, h.STATUS AS status, h.EST_AMOUNT AS amount,
        IFNULL(h.APPROVED_BY, '') AS approvedBy, DATE_FORMAT(h.APPROVED_ON, '%Y-%m-%d') AS approvedOn, DATEDIFF(h.APPROVED_ON, h.PR_DATE) AS daysToApprove,
        d.SR_NO AS sr, IFNULL(d.ITEM_CODE, '') AS itemCode, IFNULL(d.ITEM_NAME, '') AS itemName, IFNULL(d.UNIT, '') AS unit, IFNULL(d.QTY, 0) AS qty, IFNULL(d.RATE, 0) AS rate,
        IFNULL(d.SUP_CODE, '') AS supCode, IFNULL(sm.SUP_NAME, '') AS supName, IFNULL(d.LPO_NO, '') AS lpoNo
      FROM pr_hdr h LEFT JOIN pr_dtl d ON d.PR_NO = h.PR_NO LEFT JOIN sup_mst sm ON sm.SUP_CODE = d.SUP_CODE
      WHERE h.PR_DATE BETWEEN ? AND ? ${dept ? "AND h.DEPT = ?" : ""}
      ORDER BY h.PR_DATE, CAST(h.PR_NO AS UNSIGNED), d.SR_NO`, dept ? [from, to, dept] : [from, to]);
    res.json(rows.map((r) => ({ ...r, amount: Number(r.amount), qty: Number(r.qty), rate: Number(r.rate), sr: r.sr === null ? null : Number(r.sr),
      daysToApprove: r.daysToApprove === null ? null : Number(r.daysToApprove) })));
  }));

  router.get("/pr/doc/:no", wrap("doc", async (req, res) => {
    const no = s(req.params.no);
    const [[h]] = await db.query(`SELECT PR_NO AS no, DATE_FORMAT(PR_DATE, '%Y-%m-%d') AS date, REQ_BY AS reqBy, IFNULL(DEPT, '') AS dept, IFNULL(JOB_NO, '') AS jobNo,
      DATE_FORMAT(NEED_BY, '%Y-%m-%d') AS needBy, PRIORITY AS priority, IFNULL(REMARKS, '') AS remarks, STATUS AS status, EST_AMOUNT AS amount, REV AS rev,
      IFNULL(CREATED_BY, '') AS createdBy FROM pr_hdr WHERE PR_NO = ?`, [no]);
    if (!h) throw new UserError(`Requisition ${no} is not found`, 404);
    const [[lines], [logRows]] = await Promise.all([
      db.query(`SELECT d.SR_NO, IFNULL(d.ITEM_CODE, '') AS ITEM_CODE, d.ITEM_NAME, IFNULL(d.PART_NO, '') AS PART_NO, IFNULL(d.UNIT, '') AS UNIT, d.QTY, d.RATE,
        IFNULL(d.SUP_CODE, '') AS SUP_CODE, IFNULL(sm.SUP_NAME, '') AS SUP_NAME, IFNULL(d.REMARKS, '') AS REMARKS, IFNULL(d.LPO_NO, '') AS LPO_NO
        FROM pr_dtl d LEFT JOIN sup_mst sm ON sm.SUP_CODE = d.SUP_CODE WHERE d.PR_NO = ? ORDER BY d.SR_NO`, [no]),
      db.query("SELECT ACTION AS action, IFNULL(USER_NAME, '') AS user, DATE_FORMAT(ACT_ON, '%Y-%m-%d %H:%i') AS at, IFNULL(REMARKS, '') AS remarks FROM pr_log WHERE PR_NO = ? ORDER BY srno_row_id", [no]),
    ]);
    const info = await itemInfo(lines.map((l) => l.ITEM_CODE));
    res.json({
      ...(await rights(req)), hdr: { ...h, amount: Number(h.amount) }, log: logRows,
      lines: lines.map((l) => ({ ...l, QTY: Number(l.QTY), RATE: Number(l.RATE), STOCK: info.get(l.ITEM_CODE)?.STOCK ?? null, ON_ORDER: info.get(l.ITEM_CODE)?.ON_ORDER ?? null })),
    });
  }));

  router.get("/pr/item/:code", wrap("item", async (req, res) => {
    const i = [...(await itemInfo([req.params.code])).values()][0];
    if (!i) throw new UserError(`Item ${s(req.params.code)} is not in the Item Master`, 404);
    res.json(i);
  }));

  router.get("/pr/items", wrap("items", async (req, res) => {
    const q = `%${s(req.query.q).replace(/[%_]/g, "")}%`;
    const [rows] = await db.query(`SELECT ITEM_CODE, ITEM_NAME1 AS ITEM_NAME, IFNULL(ITEM_UNIT, '') AS UNIT, IFNULL(ARTICLE_CODE, '') AS PART_NO, IFNULL(CL_STOCK, 0) AS STOCK
      FROM item_mst WHERE LOC_CODE = ? AND (ITEM_CODE LIKE ? OR ITEM_NAME1 LIKE ? OR ARTICLE_CODE LIKE ?) ORDER BY ITEM_NAME1 LIMIT 60`, [LOC, q, q, q]);
    res.json(rows.map((r) => ({ ...r, STOCK: Number(r.STOCK) })));
  }));

  router.get("/pr/suppliers", wrap("suppliers", async (_req, res) => {
    const [rows] = await db.query("SELECT SUP_CODE AS code, SUP_NAME AS name FROM sup_mst ORDER BY SUP_NAME");
    res.json(rows);
  }));

  // body: { isNew, send, rev, hdr: { no, date, reqBy, dept, jobNo, needBy, priority, remarks }, lines: [{ ITEM_CODE, ITEM_NAME, PART_NO, UNIT, QTY, RATE, SUP_CODE, REMARKS }] }
  router.post("/pr/save", wrap("save", async (req, res) => {
    const b = req.body || {}, h = b.hdr || {}, user = userOf(req);
    const date = s(h.date), needBy = s(h.needBy) || null;
    if (!validDate(date)) throw new UserError("Enter the date");
    if (needBy && !validDate(needBy)) throw new UserError("The needed-by date is not valid");
    if (needBy && needBy < date) throw new UserError("The needed-by date is before the requisition date");
    const head = { PR_DATE: date, REQ_BY: text(h.reqBy, 40, "who is asking", true), DEPT: text(h.dept, 30, "the department"), JOB_NO: text(h.jobNo, 10, "the job no."),
      NEED_BY: needBy, PRIORITY: h.priority === "U" ? "U" : "N", REMARKS: text(h.remarks, 200, "the remarks") };
    const lines = (Array.isArray(b.lines) ? b.lines : []).filter((l) => s(l.ITEM_CODE) || s(l.ITEM_NAME)).map((l, i) => {
      const qty = num(l.QTY), rate = s(l.RATE) ? num(l.RATE) : 0;
      if (!(qty > 0)) throw new UserError(`Line ${i + 1}: enter the quantity`);
      if (!(rate >= 0)) throw new UserError(`Line ${i + 1}: the rate is not valid`);
      return { SR_NO: i + 1, ITEM_CODE: text(l.ITEM_CODE, 20, "the item code"), ITEM_NAME: text(l.ITEM_NAME, 100, "the item name", true), PART_NO: text(l.PART_NO, 30, "the part no."),
        UNIT: text(l.UNIT, 5, "the unit"), QTY: Math.round(qty * 100) / 100, RATE: Math.round(rate * 1000) / 1000, SUP_CODE: text(l.SUP_CODE, 9, "the supplier code"), REMARKS: text(l.REMARKS, 100, "the line remarks") };
    });
    if (!lines.length) throw new UserError("Enter at least one item");
    const coded = lines.filter((l) => l.ITEM_CODE).map((l) => l.ITEM_CODE);
    if (coded.length) {
      const [found] = await db.query("SELECT ITEM_CODE FROM item_mst WHERE LOC_CODE = ? AND ITEM_CODE IN (?)", [LOC, coded]);
      const ok = new Set(found.map((f) => f.ITEM_CODE.toUpperCase()));
      const bad = lines.find((l) => l.ITEM_CODE && !ok.has(l.ITEM_CODE.toUpperCase()));
      if (bad) throw new UserError(`Line ${bad.SR_NO}: item ${bad.ITEM_CODE} is not in the Item Master`);
    }
    const sups = [...new Set(lines.map((l) => l.SUP_CODE).filter(Boolean))];
    if (sups.length) {
      const [found] = await db.query("SELECT SUP_CODE FROM sup_mst WHERE SUP_CODE IN (?)", [sups]);
      const ok = new Set(found.map((f) => f.SUP_CODE));
      const bad = lines.find((l) => l.SUP_CODE && !ok.has(l.SUP_CODE));
      if (bad) throw new UserError(`Line ${bad.SR_NO}: supplier ${bad.SUP_CODE} is not found`);
    }
    const amount = Math.round(lines.reduce((t, l) => t + l.QTY * l.RATE, 0) * 100) / 100;

    const no = await tx(async (c) => {
      let prNo = s(h.no);
      if (b.isNew) {
        for (let tries = 0; ; tries++) {
          const [[m]] = await c.query("SELECT IFNULL(MAX(CAST(PR_NO AS UNSIGNED)), 0) + 1 AS n FROM pr_hdr");
          prNo = String(m.n);
          try { await c.query("INSERT INTO pr_hdr SET ?", [{ PR_NO: prNo, ...head, STATUS: "D", EST_AMOUNT: amount, CREATED_BY: user }]); break; }
          catch (e) { if (e.code !== "ER_DUP_ENTRY" || tries > 3) throw e; }
        }
      } else {
        const [[o]] = await c.query("SELECT STATUS, REV FROM pr_hdr WHERE PR_NO = ? FOR UPDATE", [prNo]);
        if (!o) throw new UserError(`Requisition ${prNo} is not found`, 404);
        if (!["D", "R"].includes(o.STATUS)) throw new UserError("Only a draft or a rejected requisition can be changed.", 409);
        if (o.REV !== Number(b.rev)) throw new UserError("Another user has changed this requisition. Open it again.", 409);
        await c.query("UPDATE pr_hdr SET ?, STATUS = 'D', EST_AMOUNT = ?, CHECKED_BY = NULL, CHECKED_ON = NULL, APPROVED_BY = NULL, APPROVED_ON = NULL, REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE PR_NO = ?",
          [head, amount, user, prNo]);
        if (o.STATUS === "R") await log(c, prNo, "Reopened", user);
        await c.query("DELETE FROM pr_dtl WHERE PR_NO = ?", [prNo]);
      }
      await c.query("INSERT INTO pr_dtl (PR_NO, SR_NO, ITEM_CODE, ITEM_NAME, PART_NO, UNIT, QTY, RATE, SUP_CODE, REMARKS) VALUES ?",
        [lines.map((l) => [prNo, l.SR_NO, l.ITEM_CODE, l.ITEM_NAME, l.PART_NO, l.UNIT, l.QTY, l.RATE, l.SUP_CODE, l.REMARKS])]);
      if (b.send) {
        await c.query("UPDATE pr_hdr SET STATUS = 'S', REV = REV + 1 WHERE PR_NO = ?", [prNo]);
        await log(c, prNo, "Sent", user, `Estimated AED ${amount.toFixed(2)}`);
      }
      return prNo;
    });
    res.json({ no });
  }));

  router.post("/pr/act", wrap("act", async (req, res) => {
    const b = req.body || {}, no = s(b.no), user = userOf(req), remarks = text(b.remarks, 200, "the comment");
    const r = await rights(req);
    const result = await tx(async (c) => {
      const [[h]] = await c.query("SELECT STATUS, REV, EST_AMOUNT, CREATED_BY FROM pr_hdr WHERE PR_NO = ? FOR UPDATE", [no]);
      if (!h) throw new UserError(`Requisition ${no} is not found`, 404);
      if (h.REV !== Number(b.rev)) throw new UserError("Another user has changed this requisition. Open the list again.", 409);
      if (b.action === "revoke" || b.action === "cancel") {
        const [[lk]] = await c.query("SELECT COUNT(*) AS n FROM pr_dtl WHERE PR_NO = ? AND LPO_NO IS NOT NULL", [no]);
        if (lk.n) throw new UserError("An LPO is already made from this requisition, so it can't be revoked or cancelled.", 409);
        if (!remarks) throw new UserError(`Write the reason for ${b.action === "revoke" ? "revoking the approval" : "cancelling it"}`);
      }
      if (b.action === "revoke") {
        if (!["C", "A"].includes(h.STATUS)) throw new UserError("This requisition is not checked or approved.", 409);
        const need = h.STATUS === "A" && Number(h.EST_AMOUNT) > r.limit ? r.canFinal : r.canCheck;
        if (!need) throw new UserError("You don't have the right to revoke this approval (Access Rights › Approvals).", 403);
        await c.query("UPDATE pr_hdr SET STATUS = 'S', CHECKED_BY = NULL, CHECKED_ON = NULL, APPROVED_BY = NULL, APPROVED_ON = NULL, REV = REV + 1 WHERE PR_NO = ?", [no]);
        await log(c, no, "Approval revoked", user, remarks);
        return "S";
      }
      if (b.action === "cancel") {
        if (!["S", "C", "A", "R"].includes(h.STATUS)) throw new UserError(h.STATUS === "D" ? "A draft is deleted, not cancelled." : "This requisition can't be cancelled.", 409);
        if (h.CREATED_BY !== user && !r.canCheck && !r.canFinal) throw new UserError("Only the person who made it, or an approver, can cancel it.", 403);
        await c.query("UPDATE pr_hdr SET STATUS = 'X', REV = REV + 1 WHERE PR_NO = ?", [no]);
        await log(c, no, "Cancelled", user, remarks);
        return "X";
      }
      if (!["S", "C"].includes(h.STATUS)) throw new UserError("This requisition is not waiting for approval.", 409);
      const step = h.STATUS === "S" ? "check" : "final";
      if (step === "check" && !r.canCheck) throw new UserError("You don't have the right to check requisitions (Access Rights › Approvals).", 403);
      if (step === "final" && !r.canFinal) throw new UserError("Only the General Manager can give the final approval (Access Rights › Approvals).", 403);
      if (b.action === "reject") {
        if (!remarks) throw new UserError("Write the reason for rejecting it");
        await c.query("UPDATE pr_hdr SET STATUS = 'R', REV = REV + 1 WHERE PR_NO = ?", [no]);
        await log(c, no, "Rejected", user, remarks);
        return "R";
      }
      if (b.action !== "approve") throw new UserError("Unknown action");
      if (step === "check") {
        const next = Number(h.EST_AMOUNT) > r.limit ? "C" : "A";
        await c.query(`UPDATE pr_hdr SET STATUS = ?, CHECKED_BY = ?, CHECKED_ON = NOW()${next === "A" ? ", APPROVED_BY = ?, APPROVED_ON = NOW()" : ""}, REV = REV + 1 WHERE PR_NO = ?`,
          next === "A" ? [next, user, user, no] : [next, user, no]);
        await log(c, no, next === "A" ? "Approved" : "Checked", user, remarks);
        return next;
      }
      await c.query("UPDATE pr_hdr SET STATUS = 'A', APPROVED_BY = ?, APPROVED_ON = NOW(), REV = REV + 1 WHERE PR_NO = ?", [user, no]);
      await log(c, no, "Approved", user, remarks);
      return "A";
    });
    res.json({ status: result });
  }));

  router.post("/pr/delete", wrap("delete", async (req, res) => {
    const no = s(req.body?.no);
    await tx(async (c) => {
      const [[h]] = await c.query("SELECT STATUS, REV FROM pr_hdr WHERE PR_NO = ? FOR UPDATE", [no]);
      if (!h) throw new UserError(`Requisition ${no} is not found`, 404);
      if (h.STATUS !== "D") throw new UserError("Only a draft can be deleted.", 409);
      if (h.REV !== Number(req.body?.rev)) throw new UserError("Another user has changed this requisition. Open the list again.", 409);
      await c.query("DELETE FROM pr_dtl WHERE PR_NO = ?", [no]);
      await c.query("DELETE FROM pr_log WHERE PR_NO = ?", [no]);
      await c.query("DELETE FROM pr_hdr WHERE PR_NO = ?", [no]);
    });
    res.json({ ok: true });
  }));

  // Lpoent posts here after saving an LPO made from this requisition (lpoDraft.source.linkUrl)
  router.post("/pr/link/:no", wrap("link", async (req, res) => {
    const no = s(req.params.no), sup = s(req.query.sup), lpo = s(req.body?.LPO_NO), user = userOf(req);
    if (!lpo) throw new UserError("No LPO number was sent");
    const out = await tx(async (c) => {
      const [[h]] = await c.query("SELECT STATUS FROM pr_hdr WHERE PR_NO = ? FOR UPDATE", [no]);
      if (!h) throw new UserError(`Requisition ${no} is not found`, 404);
      if (!["A", "L"].includes(h.STATUS)) throw new UserError(`Requisition ${no} is not approved`, 409);
      const [r] = await c.query("UPDATE pr_dtl SET LPO_NO = ? WHERE PR_NO = ? AND LPO_NO IS NULL AND IFNULL(SUP_CODE, '') = ?", [lpo, no, sup]);
      await c.query("UPDATE lpo_net SET REQ_NO = ? WHERE LPO_NO = ? AND (REQ_NO IS NULL OR REQ_NO = '')", [no, lpo]);
      const [[left]] = await c.query("SELECT COUNT(*) AS n FROM pr_dtl WHERE PR_NO = ? AND LPO_NO IS NULL", [no]);
      if (!left.n) await c.query("UPDATE pr_hdr SET STATUS = 'L', REV = REV + 1 WHERE PR_NO = ?", [no]);
      await log(c, no, "LPO made", user, `LPO ${lpo}, ${r.affectedRows} line(s)`);
      return { lines: r.affectedRows, done: !left.n };
    });
    res.json(out);
  }));

  return router;
};
