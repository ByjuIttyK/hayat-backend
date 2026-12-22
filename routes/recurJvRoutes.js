// routes/recurJvRoutes.js - Recurring JV: schedules, monthly run, prepaid balance            22-Dec-2026
//
// Register in HayatDb.js, with the other routes that need login:
//   app.use("/api", require("./routes/recurJvRoutes")(connection));
//
// Tables (recurJv.sql)
//   recur_jv_hdr   one row per schedule. SCH_TYPE P = prepaid total spread over MONTHS, F = fixed amount every month.
//                  OPEN_UPTO = last month already expensed by hand before the schedule was entered here (no JV made).
//   recur_jv_post  one row per schedule and month. The primary key makes a second JV for the same month impossible.
//
// Posting   one JV per schedule, dated the last day of the month: Dr DR_ACC, Cr CR_ACC, tran type CFG.TT.
//           Months go in order. A month in a closed period is refused (checkPeriodOpen, and the tran_acc triggers).
// Unpost    only the schedule's last posted month. The JV is removed and its number is kept on recur_jv_post,
//           so posting that month again uses the same number.

const express = require("express");
const { checkPeriodOpen } = require("./periodLockApi");

const CFG = {
  TT: "45",             // tran type of these JVs, with its own number series (add it to tran_type, see recurJv.sql)
  VCHR_LEN: 10,         // tran_acc.VCHR_NO is varchar(10), zero padded
  NARR_LEN: 80,         // tran_acc.NARRATION1 / 2
  PREFIX: "RJ",         // schedule no RJ0001
  MAX_MONTHS: 120,
};
// vouchers header: each value goes to the first of these columns that exists in the table
const VOUCHER_FIELDS = {
  TRAN_TYPE: ["TRAN_TYPE"], VCHR_NO: ["VCHR_NO"], DATE: ["DATTE", "VCHR_DATE", "VCHR_DT"], NARRATION: ["NARRATION1", "NARRATION"],
  AMOUNT: ["AMOUNT"], REF_NO: ["REF_NO"], MAIN_SR_NO: ["MAIN_SR_NO"], CREATED_BY: ["CREATED_BY"], CREATED_ON: ["CREATED_ON"],
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n, w = 2) => String(n).padStart(w, "0");
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => String(v ?? "").trim().slice(0, max);
const isYm = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ""));
const isDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const MN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ymText = (ym) => `${MN[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const ymAdd = (ym, n) => { const k = Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1 + n; return `${Math.floor(k / 12)}-${pad((k % 12) + 1)}`; };
const daysIn = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
const monthEnd = (ym) => `${ym}-${pad(daysIn(ym))}`;
const dayNo = (iso) => Date.parse(`${iso}T00:00:00Z`) / 86400000;
const userOf = (req) => String((req.user && (req.user.USER_NAME || req.user.username || req.user.user_name)) || (req.body && req.body.user) || "ERP_USER").slice(0, 30);

/**
 * Month-wise amounts of a schedule: [{ ym, amount, days }]. hooks/useRecurJv.ts has the same function for the screen.
 * Prepaid: the last month takes the rounding difference, so the months always add up to the total.
 * Fixed: MONTHS = 0 runs until stopped, so the list is made up to the month `upTo`.
 */
function calcSchedule(s, upTo) {
  const first = s.start.slice(0, 7), out = [];
  if (s.type === "F") {
    const last = s.months > 0 ? ymAdd(first, s.months - 1) : upTo;
    for (let ym = first; ym <= last; ym = ymAdd(ym, 1)) out.push({ ym, amount: r2(s.total), days: null });
    return out;
  }
  let sum = 0;
  if (s.method === "E") {
    for (let i = 0; i < s.months; i++) {
      const amount = i < s.months - 1 ? r2(s.total / s.months) : r2(s.total - sum);
      sum = r2(sum + amount);
      out.push({ ym: ymAdd(first, i), amount, days: null });
    }
    return out;
  }
  // by days: from the start date to the day before the same date MONTHS later
  const endYm = ymAdd(first, s.months);
  const from = dayNo(s.start), to = dayNo(`${endYm}-${pad(Math.min(Number(s.start.slice(8, 10)), daysIn(endYm)))}`) - 1, all = to - from + 1;
  for (let ym = first; dayNo(`${ym}-01`) <= to; ym = ymAdd(ym, 1)) {
    const days = Math.min(to, dayNo(monthEnd(ym))) - Math.max(from, dayNo(`${ym}-01`)) + 1;
    const isLast = dayNo(monthEnd(ym)) >= to;
    const amount = isLast ? r2(s.total - sum) : r2((s.total * days) / all);
    sum = r2(sum + amount);
    out.push({ ym, amount, days });
  }
  return out;
}

/** a schedule with its posts -> what is charged, what comes next */
function figures(s, upTo) {
  const months = calcSchedule(s, upTo);
  const live = new Map(s.posts.filter((p) => p.status === "P").map((p) => [p.ym, p]));
  const isDone = (m) => (s.openUpto && m.ym <= s.openUpto) || live.has(m.ym);
  const next = months.find((m) => !isDone(m)) || null;
  return { months, live, isDone, next };
}

module.exports = function (connection) {
  const router = express.Router();
  const db = () => connection.promise();
  const fail = (res, e) => {
    if (!e.status) console.error("[recurJv]", e);
    if (e.code === "ER_NO_SUCH_TABLE") return res.status(500).send("The Recurring JV tables are missing. Run recurJv.sql first.");
    const dup = e.code === "ER_DUP_ENTRY";
    res.status(e.status || (dup ? 409 : 500)).send(dup ? "Another user saved at the same time. Refresh and try again." : e.sqlMessage || e.message);
  };
  const route = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (e) { fail(res, e); } };
  const inTx = async (fn) => {
    const conn = await db().getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      return out;
    } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  };

  async function loadSchedules(conn, nos, lock = false) {
    if (nos && !nos.length) return [];
    const [h] = await conn.query(
      `SELECT SCH_NO, DESCRIPTION, SCH_TYPE, TOTAL_AMT, DATE_FORMAT(START_DATE,'%Y-%m-%d') AS START_DATE, MONTHS, METHOD,
              DATE_FORMAT(OPEN_UPTO,'%Y-%m') AS OPEN_UPTO, DR_ACC, CR_ACC, REF_VCHR, REMARKS, STOPPED, VERSION,
              CREATED_BY, DATE_FORMAT(CREATED_ON,'%Y-%m') AS CREATED_YM, LAST_EDITED_BY
         FROM recur_jv_hdr ${nos ? "WHERE SCH_NO IN (?)" : ""} ORDER BY SCH_NO ${lock ? "FOR UPDATE" : ""}`, nos ? [nos] : []);
    const [p] = await conn.query(
      `SELECT SCH_NO, DATE_FORMAT(POST_MONTH,'%Y-%m') AS YM, AMOUNT, TRAN_TYPE, VCHR_NO, DATE_FORMAT(VCHR_DATE,'%Y-%m-%d') AS VCHR_DATE,
              STATUS, POSTED_BY, DATE_FORMAT(POSTED_ON,'%Y-%m-%d %H:%i') AS POSTED_ON
         FROM recur_jv_post ${nos ? "WHERE SCH_NO IN (?)" : ""} ORDER BY SCH_NO, POST_MONTH`, nos ? [nos] : []);
    const codes = [...new Set(h.flatMap((r) => [r.DR_ACC, r.CR_ACC]))];
    const heads = new Map();
    if (codes.length) {
      const [a] = await conn.query("SELECT ACC_CODE, ACC_HEAD FROM acc_mst WHERE ACC_CODE IN (?)", [codes]);
      a.forEach((r) => heads.set(r.ACC_CODE, r.ACC_HEAD));
    }
    const posts = new Map();
    p.forEach((r) => {
      if (!posts.has(r.SCH_NO)) posts.set(r.SCH_NO, []);
      posts.get(r.SCH_NO).push({ ym: r.YM, amount: r2(r.AMOUNT), tranType: r.TRAN_TYPE, vchrNo: r.VCHR_NO, vchrDate: r.VCHR_DATE, status: r.STATUS, by: r.POSTED_BY || "", on: r.POSTED_ON || "" });
    });
    return h.map((r) => ({
      no: r.SCH_NO, descr: r.DESCRIPTION, type: r.SCH_TYPE, total: r2(r.TOTAL_AMT), start: r.START_DATE, months: Number(r.MONTHS), method: r.METHOD,
      openUpto: r.OPEN_UPTO || null, drAcc: r.DR_ACC, drHead: heads.get(r.DR_ACC) || "Not in A/c master", crAcc: r.CR_ACC, crHead: heads.get(r.CR_ACC) || "Not in A/c master",
      refVchr: r.REF_VCHR || "", remarks: r.REMARKS || "", stopped: r.STOPPED === "Y", version: Number(r.VERSION), createdYm: r.CREATED_YM || null,
      editedBy: r.LAST_EDITED_BY || r.CREATED_BY || "", posts: posts.get(r.SCH_NO) || [],
    }));
  }

  const oneLocked = async (conn, no, version) => {
    const [s] = await loadSchedules(conn, [String(no || "")], true);
    if (!s) throw httpErr(404, `Schedule ${no} is not found`);
    if (version !== undefined && Number(version) !== s.version) throw httpErr(409, `${s.no} was changed by ${s.editedBy || "another user"}. Refresh and try again.`);
    return s;
  };

  // vouchers columns that exist in this database (read once)
  let vmap = null;
  const voucherMap = async (conn) => {
    if (vmap) return vmap;
    const [cols] = await conn.query(
      `SELECT UPPER(COLUMN_NAME) AS C, CHARACTER_MAXIMUM_LENGTH AS L FROM information_schema.columns
        WHERE table_schema = DATABASE() AND LOWER(table_name) = 'vouchers'`);
    const have = new Map(cols.map((c) => [c.C, c.L])), m = {};
    for (const [k, names] of Object.entries(VOUCHER_FIELDS)) {
      const col = names.find((c) => have.has(c));
      if (col) m[k] = { col, len: Number(have.get(col)) || 0 };
    }
    for (const k of ["TRAN_TYPE", "VCHR_NO", "DATE"]) if (!m[k]) throw httpErr(500, `The vouchers table has no ${VOUCHER_FIELDS[k].join(" / ")} column`);
    return (vmap = m);
  };

  // ---------- schedules ----------
  router.get("/recur-jv/list", route(() => loadSchedules(db())));

  router.get("/recur-jv/accounts", route(async () => {
    const [rows] = await db().query("SELECT ACC_CODE AS code, ACC_HEAD AS head FROM acc_mst ORDER BY ACC_CODE");
    return rows;
  }));

  router.post("/recur-jv/save", route(async (req) => {
    const b = req.body || {}, user = userOf(req);
    const s = {
      descr: text(b.descr, 50), type: b.type === "F" ? "F" : "P", total: r2(b.total), start: String(b.start || ""), months: Math.trunc(Number(b.months) || 0),
      method: b.type !== "F" && b.method === "D" ? "D" : "E", openUpto: b.openUpto || null, drAcc: text(b.drAcc, 20), crAcc: text(b.crAcc, 20),
      refVchr: text(b.refVchr, 30), remarks: text(b.remarks, 200),
    };
    if (!s.descr) throw httpErr(400, "Enter the description");
    if (!(s.total > 0)) throw httpErr(400, "Enter the amount");
    if (s.total > 9999999999.99) throw httpErr(400, "The amount is too large");
    if (!isDate(s.start)) throw httpErr(400, "Enter a valid start date");
    if (s.months < 0 || s.months > CFG.MAX_MONTHS || (s.type === "P" && s.months < 1)) throw httpErr(400, `No. of months must be 1 to ${CFG.MAX_MONTHS}`);
    if (s.openUpto && !isYm(s.openUpto)) throw httpErr(400, "Already expensed up to: choose a valid month");
    if (!s.drAcc || !s.crAcc) throw httpErr(400, "Select the Dr and Cr accounts");
    if (s.drAcc === s.crAcc) throw httpErr(400, "Dr and Cr accounts must be different");
    if (s.type === "P") {
      const m = calcSchedule(s);
      if (m.some((x) => x.amount <= 0)) throw httpErr(400, "The amount is too small for this number of months");
      if (s.openUpto && s.openUpto >= m[m.length - 1].ym) throw httpErr(400, "Already expensed up to: the whole schedule would be finished");
    }
    if (s.openUpto && s.openUpto < s.start.slice(0, 7)) throw httpErr(400, "Already expensed up to: this month is before the start date");

    return inTx(async (conn) => {
      const [acc] = await conn.query("SELECT ACC_CODE FROM acc_mst WHERE ACC_CODE IN (?)", [[s.drAcc, s.crAcc]]);
      for (const c of [s.drAcc, s.crAcc]) if (!acc.some((a) => a.ACC_CODE === c)) throw httpErr(400, `Account ${c} is not in the account master`);
      const vals = [s.descr, s.type, s.total, s.start, s.months, s.method, s.openUpto ? `${s.openUpto}-01` : null, s.drAcc, s.crAcc, s.refVchr || null, s.remarks || null, user];
      if (!b.no) {
        const [[m]] = await conn.query("SELECT MAX(CAST(SUBSTRING(SCH_NO, ?) AS UNSIGNED)) AS N FROM recur_jv_hdr FOR UPDATE", [CFG.PREFIX.length + 1]);
        const no = CFG.PREFIX + pad((Number(m.N) || 0) + 1, 4);
        await conn.query(
          `INSERT INTO recur_jv_hdr (DESCRIPTION, SCH_TYPE, TOTAL_AMT, START_DATE, MONTHS, METHOD, OPEN_UPTO, DR_ACC, CR_ACC, REF_VCHR, REMARKS, CREATED_BY, CREATED_ON, SCH_NO)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NOW(),?)`, [...vals, no]);
        return { no };
      }
      const old = await oneLocked(conn, b.no, b.version ?? -1);
      if (old.posts.some((p) => p.status === "P")) {
        const same = old.type === s.type && old.total === s.total && old.start === s.start && old.months === s.months && old.method === s.method && old.openUpto === s.openUpto && old.crAcc === s.crAcc;
        if (!same) throw httpErr(400, `${old.no} already has JVs, so its amount, period, method and Cr account can't be changed`);
      }
      await conn.query(
        `UPDATE recur_jv_hdr SET DESCRIPTION=?, SCH_TYPE=?, TOTAL_AMT=?, START_DATE=?, MONTHS=?, METHOD=?, OPEN_UPTO=?, DR_ACC=?, CR_ACC=?, REF_VCHR=?, REMARKS=?,
                LAST_EDITED_BY=?, LAST_EDITED_ON=NOW(), VERSION=VERSION+1 WHERE SCH_NO=?`, [...vals, old.no]);
      return { no: old.no };
    });
  }));

  router.post("/recur-jv/stop", route((req) => inTx(async (conn) => {
    const { no, version, stop } = req.body || {};
    const s = await oneLocked(conn, no, version ?? -1);
    await conn.query("UPDATE recur_jv_hdr SET STOPPED=?, LAST_EDITED_BY=?, LAST_EDITED_ON=NOW(), VERSION=VERSION+1 WHERE SCH_NO=?", [stop ? "Y" : "N", userOf(req), s.no]);
    return { no: s.no };
  })));

  router.delete("/recur-jv/schedule/:no", route((req) => inTx(async (conn) => {
    const s = await oneLocked(conn, req.params.no, req.query.version ?? -1);
    if (s.posts.length) throw httpErr(400, `${s.no} has JV numbers against it, so it can't be deleted. Stop it instead.`);
    await conn.query("DELETE FROM recur_jv_hdr WHERE SCH_NO = ?", [s.no]);
    return { no: s.no };
  })));

  // ---------- monthly run ----------
  const runRow = (s, ym) => {
    const f = figures(s, ym), i = f.months.findIndex((m) => m.ym === ym);
    if (i < 0) return null;
    const m = f.months[i], post = s.posts.find((p) => p.ym === ym);
    const state = s.openUpto && ym <= s.openUpto ? "open" : f.live.has(ym) ? "posted" : s.stopped ? "stopped" : f.next.ym === ym ? "ready" : "wait";
    const n = s.type === "P" || s.months ? f.months.length : 0;
    const later = [...f.live.keys()].some((x) => x > ym);
    return {
      no: s.no, descr: s.descr, type: s.type, drAcc: s.drAcc, drHead: s.drHead, crAcc: s.crAcc, crHead: s.crHead, seq: i + 1, count: n, amount: m.amount,
      balance: s.type === "P" ? r2(s.total - f.months.slice(0, i + 1).reduce((a, x) => a + x.amount, 0)) : null,
      narration: `${s.descr} ${ymText(ym)}${n ? ` (${i + 1}/${n})` : ""}`.slice(0, CFG.NARR_LEN),
      state, waitFor: state === "wait" ? f.next.ym : null, vchrNo: post ? post.vchrNo : "", postedBy: state === "posted" && post ? post.by : "", canUnpost: state === "posted" && !later,
    };
  };

  router.get("/recur-jv/run", route(async (req) => {
    const ym = String(req.query.month || "");
    if (!isYm(ym)) throw httpErr(400, "Choose the month");
    const all = await loadSchedules(db());
    const locked = await checkPeriodOpen(connection, CFG.TT, monthEnd(ym));
    const pending = all.filter((s) => !s.stopped).map((s) => figures(s, ym).next).filter((n) => n && n.ym < ym).map((n) => n.ym).sort();
    return { month: ym, vchrDate: monthEnd(ym), locked: locked || "", firstPending: pending[0] || null, rows: all.map((s) => runRow(s, ym)).filter(Boolean) };
  }));

  // body: { month, items: [{ no, amount }] }; amount = what the user saw, refused when the schedule has changed since
  router.post("/recur-jv/post", route(async (req) => {
    const { month, items } = req.body || {}, user = userOf(req);
    if (!isYm(month)) throw httpErr(400, "Choose the month");
    if (!Array.isArray(items) || !items.length) throw httpErr(400, "Tick at least one schedule");
    const date = monthEnd(month);
    const locked = await checkPeriodOpen(connection, CFG.TT, date);
    if (locked) throw httpErr(400, locked);
    const conn = await db().getConnection();
    let gotLock = false;
    try {
      const [[l]] = await conn.query("SELECT GET_LOCK('recur_jv_post', 15) AS OK");
      gotLock = Number(l.OK) === 1;
      if (!gotLock) throw httpErr(409, "Another user is posting recurring JVs. Try again in a minute.");
      await conn.beginTransaction();
      const list = await loadSchedules(conn, [...new Set(items.map((x) => String(x.no)))], true);
      const map = await voucherMap(conn);
      const [[per]] = await conn.query("SELECT Main_sr_no AS M FROM ac_period LIMIT 1");
      const msr = per ? per.M : null;
      const [[mx]] = await conn.query(
        `SELECT GREATEST(COALESCE((SELECT MAX(CAST(VCHR_NO AS UNSIGNED)) FROM vouchers      WHERE TRAN_TYPE = ?), 0),
                         COALESCE((SELECT MAX(CAST(VCHR_NO AS UNSIGNED)) FROM tran_acc      WHERE TRAN_TYPE = ?), 0),
                         COALESCE((SELECT MAX(CAST(VCHR_NO AS UNSIGNED)) FROM recur_jv_post WHERE TRAN_TYPE = ?), 0)) AS N`, [CFG.TT, CFG.TT, CFG.TT]);
      let last = Number(mx.N) || 0;
      const done = [];
      for (const it of items) {
        const s = list.find((x) => x.no === String(it.no));
        if (!s) throw httpErr(404, `Schedule ${it.no} is not found`);
        const row = runRow(s, month);
        if (!row) throw httpErr(409, `${s.no} has nothing for ${ymText(month)}. Refresh the list.`);
        if (row.state !== "ready") throw httpErr(409, `${s.no}: ${{ posted: `${ymText(month)} is already posted`, open: `${ymText(month)} is marked as already expensed`, stopped: "the schedule is stopped", wait: `post ${ymText(row.waitFor || month)} first` }[row.state]}. Nothing was posted.`);
        if (Math.abs(row.amount - r2(it.amount)) > 0.004) throw httpErr(409, `${s.no} was changed since you opened the list. Refresh and try again. Nothing was posted.`);
        const no = row.vchrNo || pad(++last, CFG.VCHR_LEN);
        const v = { TRAN_TYPE: CFG.TT, VCHR_NO: no, DATE: date, NARRATION: row.narration, AMOUNT: row.amount, REF_NO: s.no, MAIN_SR_NO: msr, CREATED_BY: user, CREATED_ON: new Date() };
        const keys = Object.keys(map);
        await conn.query(`INSERT INTO vouchers (${keys.map((k) => map[k].col).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
          keys.map((k) => (typeof v[k] === "string" && map[k].len ? v[k].slice(0, map[k].len) : v[k])));
        let sr = 0;
        for (const [acc, dbCr] of [[s.drAcc, "D"], [s.crAcc, "C"]]) {
          await conn.query(
            `INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, DATTE, SR_NO, ACC_CODE, AMOUNT, DB_CR, NARRATION1, NARRATION2, REF_NO, MAIN_SR_NO) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            [CFG.TT, no, date, ++sr, acc, row.amount, dbCr, row.narration, `Recurring JV ${s.no}${s.refVchr ? `, ${s.refVchr}` : ""}`.slice(0, CFG.NARR_LEN), s.no, msr]);
        }
        await conn.query(
          `INSERT INTO recur_jv_post (SCH_NO, POST_MONTH, AMOUNT, TRAN_TYPE, VCHR_NO, VCHR_DATE, STATUS, POSTED_BY, POSTED_ON) VALUES (?,?,?,?,?,?,'P',?,NOW())
           ON DUPLICATE KEY UPDATE AMOUNT = VALUES(AMOUNT), VCHR_DATE = VALUES(VCHR_DATE), STATUS = 'P', POSTED_BY = VALUES(POSTED_BY), POSTED_ON = NOW()`,
          [s.no, `${month}-01`, row.amount, CFG.TT, no, date, user]);
        done.push({ no: s.no, vchrNo: no, amount: row.amount });
      }
      await conn.commit();
      return { posted: done };
    } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally {
      if (gotLock) await conn.query("SELECT RELEASE_LOCK('recur_jv_post')").catch(() => {});
      conn.release();
    }
  }));

  router.post("/recur-jv/unpost", route((req) => inTx(async (conn) => {
    const { no, month } = req.body || {};
    if (!isYm(month)) throw httpErr(400, "Choose the month");
    const s = await oneLocked(conn, no);
    const live = s.posts.filter((p) => p.status === "P"), p = live.find((x) => x.ym === month);
    if (!p) throw httpErr(409, `${s.no} has no JV for ${ymText(month)}. Refresh the list.`);
    if (live.some((x) => x.ym > month)) throw httpErr(400, `Unpost the later months of ${s.no} first`);
    const locked = await checkPeriodOpen(connection, p.tranType, p.vchrDate);
    if (locked) throw httpErr(400, locked);
    const [au] = await conn.query("SELECT AUDITED_BY FROM vchr_audit WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [p.tranType, p.vchrNo])
      .catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[]]; throw e; });
    if (au.length) throw httpErr(400, `JV ${p.vchrNo} is audited by ${au[0].AUDITED_BY}. Revoke the audit first.`);
    await conn.query("DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [p.tranType, p.vchrNo]);
    await conn.query("DELETE FROM vouchers WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [p.tranType, p.vchrNo]);
    await conn.query("UPDATE recur_jv_post SET STATUS = 'R', REVOKED_BY = ?, REVOKED_ON = NOW() WHERE SCH_NO = ? AND POST_MONTH = ?", [userOf(req), s.no, `${month}-01`]);
    return { no: s.no, vchrNo: p.vchrNo };
  })));

  // ---------- prepaid balance against the G/L (all tran_acc up to the month end, as the Trial Balance) ----------
  router.get("/recur-jv/balance", route(async (req) => {
    const ym = String(req.query.month || "");
    if (!isYm(ym)) throw httpErr(400, "Choose the month");
    const list = (await loadSchedules(db())).filter((s) => s.type === "P" && (s.start.slice(0, 7) <= ym || (s.createdYm && s.createdYm <= ym)));
    const rows = list.map((s) => {
      const f = figures(s, ym);
      const charged = r2(f.months.filter((m) => m.ym <= ym && f.isDone(m)).reduce((a, m) => a + (f.live.has(m.ym) ? f.live.get(m.ym).amount : m.amount), 0));
      const due = f.months.filter((m) => m.ym <= ym && !f.isDone(m));
      return { no: s.no, descr: s.descr, crAcc: s.crAcc, crHead: s.crHead, total: s.total, charged, balance: r2(s.total - charged), notPosted: due.length, ends: f.months[f.months.length - 1].ym, stopped: s.stopped };
    });
    const codes = [...new Set(rows.map((r) => r.crAcc))];
    const gl = new Map();
    if (codes.length) {
      const [g] = await db().query(
        `SELECT ACC_CODE, SUM(CASE WHEN DB_CR = 'D' THEN AMOUNT ELSE -AMOUNT END) AS BAL FROM tran_acc
          WHERE ACC_CODE IN (?) AND DATTE < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY ACC_CODE`, [codes, monthEnd(ym)]);
      g.forEach((x) => gl.set(x.ACC_CODE, r2(x.BAL)));
    }
    return codes.sort().map((c) => {
      const l = rows.filter((r) => r.crAcc === c), bal = r2(l.reduce((a, r) => a + r.balance, 0)), book = gl.get(c) || 0;
      return { acc: c, head: l[0].crHead, rows: l, balance: bal, glBalance: book, diff: r2(book - bal) };
    });
  }));

  return router;
};
module.exports.calcSchedule = calcSchedule;
