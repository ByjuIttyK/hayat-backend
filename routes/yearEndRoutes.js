// routes/yearEndRoutes.js - Year End JV                                                   22-Dec-2026
//
// Register in HayatDb.js, with the other routes that need login:
//   app.use("/api", require("./routes/yearEndRoutes")(connection));
// Right to open the account, post and revoke: add { code: "YEAREND", name: "Year End JV" } to MODULES in approvalRightsApi.js.
//
// Open account  adds PROFIT & LOSS - yyyy to acc_mst under report line 256, GL code 001 (next code of 256-001-0-).
//               One per year: primary key of year_end_close, and the acc_mst triggers in yearEnd.sql.
// Post          one JV dated yyyy-12-31, tran type CFG.TT, number YE0000yyyy. Every acc_mst account whose report line is in
//               primary group 03 or 04 is brought to nil, and the net goes to the P&L account of the year.
//               Balances are all tran_acc entries up to the year end, the same as the Trial Balance.
// Revoke        removes the JV. The account stays and is used again.
//
// Nothing is stored between Generate and Post: the lines always come from the ledger as it is. Post sends back the stamp of
// what the user saw, and is refused when an entry has changed the balances since.
//
// Laptop testing before the year has ended: YEAR_END_TEST=Y in .env. Never set it on the live server.

const express = require("express");
const crypto = require("crypto");
const { checkPeriodOpen } = require("./periodLockApi");
const { canApprove } = require("./approvalRightsApi");
const { gate } = require("./yearEndCheckRoutes");          // Year-End Checklist, 25-Dec-2026

const CFG = {
  TT: "47", TT_NAME: "YEAR END JV",
  MODULE: "YEAREND",
  REPORT_LN: "256", GL_CODE: "001", SUB: "0",       // 256-001-0-006
  HEAD: (y) => `PROFIT & LOSS - ${y}`,
  GROUPS: ["03", "04"],                             // rpln_mst.PRIMARY_GROUP to be closed
  SMALL: 1,                                         // AED. A difference up to this is a warning, above it stops the posting
  NARR_LEN: 80,
};
const PREFIX = `${CFG.REPORT_LN}-${CFG.GL_CODE}-${CFG.SUB}-`;
// vouchers header: each value goes to the first of these columns that exists in the table
const VOUCHER_FIELDS = {
  TRAN_TYPE: ["TRAN_TYPE"], VCHR_NO: ["VCHR_NO"], DATE: ["DATTE", "VCHR_DATE", "VCHR_DT"], NARRATION: ["NARRATION1", "NARRATION"],
  AMOUNT: ["AMOUNT"], MAIN_SR_NO: ["MAIN_SR_NO"], CREATED_BY: ["CREATED_BY"], CREATED_ON: ["CREATED_ON"],
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n) => r2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userOf = (req) => String((req.user && (req.user.username || req.user.USER_NAME || req.user.user_name)) || "ERP_USER").slice(0, 30);
const yeDate = (y) => `${y}-12-31`;
const dmy = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
const vchrOf = (y) => `YE${String(y).padStart(8, "0")}`;
const yearIn = (head) => { const m = /20\d{2}/.exec(String(head || "")); return m ? Number(m[0]) : null; };
const todayUae = () => new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10);
const testMode = () => String(process.env.YEAR_END_TEST || "").toUpperCase() === "Y";
const SIGNED = "CASE WHEN t.DB_CR = 'D' THEN t.AMOUNT ELSE -t.AMOUNT END";

module.exports = function (connection) {
  const router = express.Router();
  const db = () => connection.promise();
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      if (!e.status) console.error("[yearEnd]", e);
      if (e.code === "ER_NO_SUCH_TABLE") return res.status(500).send(`${e.sqlMessage}. Run yearEnd.sql first.`);
      const dup = e.code === "ER_DUP_ENTRY", sig = e.sqlState === "45000";
      res.status(e.status || (dup ? 409 : sig ? 400 : 500)).send(dup ? "This year was already opened or posted by another user. Refresh the screen." : e.sqlMessage || e.message);
    }
  };
  const mustApprove = async (req) => { if (!(await canApprove(db(), req, CFG.MODULE))) throw httpErr(403, "You don't have the right to close the year. Ask admin to tick Year End JV in Access Rights, Approvals."); };
  const yearOf = (v) => {
    const y = Number(v);
    if (!Number.isInteger(y) || y < 2000 || y > 2099) throw httpErr(400, "Choose the year");
    return y;
  };
  /** one closing at a time, in one transaction */
  const locked = async (fn) => {
    const conn = await db().getConnection();
    let got = false;
    try {
      const [[l]] = await conn.query("SELECT GET_LOCK('year_end_close', 15) AS OK");
      got = Number(l.OK) === 1;
      if (!got) throw httpErr(409, "Another user is closing the year. Try again in a minute.");
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      return out;
    } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally {
      if (got) await conn.query("SELECT RELEASE_LOCK('year_end_close')").catch(() => {});
      conn.release();
    }
  };

  /** income and expense accounts with a balance up to a date: + debit (expense), - credit (income) */
  const balances = async (conn, date) => {
    const [rows] = await conn.query(
      `SELECT r.PRIMARY_GROUP AS grp, a.REPORT_LN AS rl, COALESCE(r.RP_HEAD, '') AS rlHead, a.ACC_CODE AS code, COALESCE(a.ACC_HEAD, '') AS head, b.BAL AS bal
         FROM acc_mst a
         JOIN (SELECT REPORT_LN, MIN(PRIMARY_GROUP) AS PRIMARY_GROUP, MAX(RP_HEAD) AS RP_HEAD FROM rpln_mst WHERE PRIMARY_GROUP IN (?) GROUP BY REPORT_LN) r ON r.REPORT_LN = a.REPORT_LN
         JOIN (SELECT t.ACC_CODE, ROUND(SUM(${SIGNED}), 2) AS BAL FROM tran_acc t WHERE t.DATTE < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY t.ACC_CODE) b ON b.ACC_CODE = a.ACC_CODE
        WHERE b.BAL <> 0 ORDER BY r.PRIMARY_GROUP, a.REPORT_LN, a.ACC_CODE`, [CFG.GROUPS, date]);
    return rows.map((x) => ({ ...x, bal: r2(x.bal) }));
  };
  const plAccounts = async (conn) => {
    const [rows] = await conn.query("SELECT ACC_CODE AS code, ACC_HEAD AS head FROM acc_mst WHERE REPORT_LN = ? AND GL_CODE = ? ORDER BY ACC_CODE", [CFG.REPORT_LN, CFG.GL_CODE]);
    return rows.map((r) => ({ ...r, year: yearIn(r.head) }));
  };
  const nextCode = async (conn) => {
    const [[m]] = await conn.query(
      "SELECT COALESCE(MAX(CAST(SUBSTRING(ACC_CODE, ?) AS UNSIGNED)), 0) + 1 AS N FROM acc_mst WHERE ACC_CODE LIKE ? AND SUBSTRING(ACC_CODE, ?) REGEXP '^[0-9]+$'",
      [PREFIX.length + 1, `${PREFIX}%`, PREFIX.length + 1]);
    return PREFIX + String(m.N).padStart(3, "0");
  };
  const closeRows = async (conn) => (await conn.query(
    `SELECT YEAR_NO AS year, ACC_CODE AS code, ACC_HEAD AS head, STATUS AS status, VCHR_NO AS vchrNo, POSTED_BY AS postedBy,
            DATE_FORMAT(POSTED_ON, '%d/%m/%Y %H:%i') AS postedOn FROM year_end_close ORDER BY YEAR_NO`))[0];
  const stampOf = (lines) => crypto.createHash("sha1").update(lines.map((l) => `${l.code}=${l.bal.toFixed(2)}`).join("|")).digest("hex");
  const netOf = (lines) => r2(lines.reduce((s, l) => s + l.bal, 0));          // + loss, - profit

  /** k: ok, warn (can still post) or stop */
  async function checks(conn, y, lines, closed, req) {
    const out = [], add = (k, t) => out.push({ k, t }), ye = yeDate(y), before = yeDate(y - 1);
    if (todayUae() > ye) add("ok", "The year has ended.");
    else if (testMode()) add("warn", "The year has not ended. Posting is allowed because this server is in test mode.");
    else add("stop", `The year has not ended. The JV can be posted from ${dmy(`${y + 1}-01-01`)}.`);

    const [[tt]] = await conn.query("SELECT TYPE_DES AS D FROM tran_type WHERE TRAN_TYPE = ?", [CFG.TT]);
    if (!tt) add("stop", `Tran type ${CFG.TT} is not in tran_type. Run yearEnd.sql.`);
    else if (String(tt.D).trim().toUpperCase() !== CFG.TT_NAME) add("stop", `Tran type ${CFG.TT} is already used for ${tt.D}. Choose another in yearEndRoutes.js.`);
    const per = await checkPeriodOpen(connection, CFG.TT, ye);
    if (per) add("stop", `${per}.`); else add("ok", `${dmy(ye)} is open for posting.`);

    const later = closed.find((c) => c.year > y && c.status === "P");
    if (later) add("stop", `${later.year} is already closed. Revoke it first.`);

    const [[tb]] = await conn.query(`SELECT ROUND(COALESCE(SUM(${SIGNED}), 0), 2) AS D FROM tran_acc t WHERE t.DATTE < DATE_ADD(?, INTERVAL 1 DAY)`, [ye]);
    const diff = Math.abs(r2(tb.D));
    if (!diff) add("ok", "Trial Balance tallies.");
    else add(diff > CFG.SMALL ? "stop" : "warn", `Trial Balance differs by ${money(diff)}. See Trial Balance Audit.`);

    const old = await balances(conn, before), worst = old.reduce((m, l) => Math.max(m, Math.abs(l.bal)), 0);
    if (!old.length) add("ok", `Years up to ${y - 1} are closed.`);
    else add(worst > CFG.SMALL ? "stop" : "warn", `${old.length} income or expense account(s) still have a balance at ${dmy(before)}, net ${money(Math.abs(netOf(old)))}. ${worst > CFG.SMALL ? `Close ${y - 1} first.` : `It will go to ${y}.`}`);

    const [un] = await conn.query(
      `SELECT x.ACC_CODE AS code FROM (SELECT t.ACC_CODE, ROUND(SUM(${SIGNED}), 2) AS BAL FROM tran_acc t WHERE t.DATTE < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY t.ACC_CODE) x
         LEFT JOIN ac_list l ON l.AC_CODE = x.ACC_CODE
         LEFT JOIN (SELECT DISTINCT REPORT_LN FROM rpln_mst) r ON r.REPORT_LN = l.REPORT_LN
        WHERE x.BAL <> 0 AND r.REPORT_LN IS NULL GROUP BY x.ACC_CODE ORDER BY x.ACC_CODE`, [ye]);
    if (un.length) add("warn", `${un.length} account(s) with a balance have no valid report line, so they are not closed: ${un.slice(0, 4).map((u) => u.code || "blank").join(", ")}${un.length > 4 ? " ..." : ""}`);

    const [other] = await conn.query("SELECT DISTINCT PRIMARY_GROUP AS G FROM rpln_mst WHERE PRIMARY_GROUP > ? ORDER BY PRIMARY_GROUP", [CFG.GROUPS[CFG.GROUPS.length - 1]]);
    if (other.length) add("warn", `Primary group ${other.map((o) => o.G).join(", ")} is not closed by this JV.`);

    const [[nd]] = await conn.query("SELECT COUNT(*) AS N FROM tran_acc WHERE DATTE IS NULL");
    if (Number(nd.N)) add("warn", `${nd.N} ledger line(s) have no date and are left out.`);

    const [[au]] = await conn.query(
      `SELECT COUNT(*) AS N FROM (SELECT DISTINCT t.TRAN_TYPE, t.VCHR_NO FROM tran_acc t WHERE t.DATTE >= ? AND t.DATTE < DATE_ADD(?, INTERVAL 1 DAY) AND t.TRAN_TYPE <> ?) v
         LEFT JOIN vchr_audit a ON a.TRAN_TYPE = v.TRAN_TYPE AND a.VCHR_NO = v.VCHR_NO WHERE a.VCHR_NO IS NULL`, [`${y}-01-01`, ye, CFG.TT])
      .catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[{ N: 0 }]]; throw e; });
    if (Number(au.N)) add("warn", `${Number(au.N).toLocaleString("en-US")} voucher(s) of ${y} are not audited yet.`);
    if (!lines.length) add("stop", "No income or expense balance to close.");

    // Year-End Checklist: the items needed for closing, unless admin has allowed it with a reason
    const cl = await gate(db(), req, y);
    if (cl.open.length) add("stop", `Year-End Checklist: ${cl.open.join(", ")} not finished.`);
    else if (cl.override) add("warn", `Year-End Checklist: items are open, allowed by ${cl.override.by} on ${cl.override.on}. ${cl.override.reason}`);
    else add("ok", "Year-End Checklist is complete.");
    return out;
  }

  /** the P&L account of a year: from year_end_close, else one already in acc_mst (as for 2021 to 2025) */
  const accountOf = (y, accs, closed) => {
    const c = closed.find((x) => x.year === y);
    if (c) return { code: c.code, head: c.head };
    const same = accs.filter((a) => a.year === y);
    if (same.length > 1) throw httpErr(409, `Account Master has ${same.length} P&L accounts for ${y}: ${same.map((a) => a.code).join(", ")}. Keep only one.`);
    return same[0] ? { code: same[0].code, head: same[0].head } : null;
  };

  router.get("/year-end/status", route(async (req) => {
    const y = yearOf(req.query.year), conn = db(), ye = yeDate(y);
    const accs = await plAccounts(conn), closed = await closeRows(conn), c = closed.find((x) => x.year === y), acc = accountOf(y, accs, closed);
    const now = Number(todayUae().slice(0, 4)), years = [...new Set([now - 1, now, y, ...accs.map((a) => a.year), ...closed.map((x) => x.year)])].filter((n) => n && n <= Math.max(now, y)).sort((a, b) => b - a);
    const base = { year: y, yeDate: ye, years, plAccounts: accs, acc, nextCode: acc ? "" : await nextCode(conn), nextHead: CFG.HEAD(y), tranType: CFG.TT, vchrNo: vchrOf(y), canPost: !!(await canApprove(conn, req, CFG.MODULE)) };
    const live = await balances(conn, ye);

    if (c && c.status === "P") {
      const [jv] = await conn.query("SELECT ACC_CODE, DB_CR, AMOUNT FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND ACC_CODE <> ? ORDER BY CAST(SR_NO AS UNSIGNED)", [CFG.TT, c.vchrNo, c.code]);
      const info = new Map(), codes = jv.map((x) => x.ACC_CODE);
      if (codes.length) (await conn.query(
        `SELECT a.ACC_CODE, a.ACC_HEAD, a.REPORT_LN, MIN(r.PRIMARY_GROUP) AS G, MAX(r.RP_HEAD) AS H FROM acc_mst a LEFT JOIN rpln_mst r ON r.REPORT_LN = a.REPORT_LN AND r.PRIMARY_GROUP IN (?)
          WHERE a.ACC_CODE IN (?) GROUP BY a.ACC_CODE, a.ACC_HEAD, a.REPORT_LN`, [CFG.GROUPS, codes]))[0].forEach((r) => info.set(r.ACC_CODE, r));
      const lines = jv.map((x) => { const i = info.get(x.ACC_CODE) || {}; return { grp: i.G || "", rl: i.REPORT_LN || "", rlHead: i.H || "", code: x.ACC_CODE, head: i.ACC_HEAD || "", bal: r2(x.DB_CR === "D" ? -x.AMOUNT : x.AMOUNT) }; });
      const list = live.length ? [{ k: "stop", t: `${live.length} account(s) have a balance again, net ${money(Math.abs(netOf(live)))}, because entries were added or changed after closing. Revoke, then post again.` }] : [{ k: "ok", t: "All income and expense accounts are nil at the year end." }];
      return { ...base, status: "P", lines, net: netOf(lines), stamp: "", checks: list, postedBy: c.postedBy || "", postedOn: c.postedOn || "" };
    }
    // an account from before this module, and nothing left to close: closed earlier
    if (acc && !c && !live.length) return { ...base, status: "C", lines: [], net: 0, stamp: "", checks: [{ k: "ok", t: "All income and expense accounts are nil at the year end." }] };
    return { ...base, status: acc ? "O" : "N", lines: live, net: netOf(live), stamp: stampOf(live), checks: await checks(conn, y, live, closed, req) };
  }));

  router.post("/year-end/open-account", route(async (req) => {
    await mustApprove(req);
    const y = yearOf(req.body && req.body.year), user = userOf(req);
    if (y > Number(todayUae().slice(0, 4))) throw httpErr(400, `${y} has not started`);
    return locked(async (conn) => {
      const accs = await plAccounts(conn), closed = await closeRows(conn), have = accountOf(y, accs, closed);
      if (have) throw httpErr(409, `The P&L account for ${dmy(yeDate(y))} is already open: ${have.code} ${have.head}`);
      const code = await nextCode(conn), head = CFG.HEAD(y);
      // same settings as last year's P&L account (type, sub ledger and so on), with no balances
      const [cols] = await conn.query(
        `SELECT COLUMN_NAME AS C, IS_NULLABLE AS N, LOWER(EXTRA) AS X FROM information_schema.columns WHERE table_schema = DATABASE() AND LOWER(table_name) = 'acc_mst'`);
      const [[last]] = accs.length ? await conn.query("SELECT * FROM acc_mst WHERE ACC_CODE = ?", [accs[accs.length - 1].code]) : [[null]];
      const fixed = { ACC_CODE: code, ACC_HEAD: head, REPORT_LN: CFG.REPORT_LN, GL_CODE: CFG.GL_CODE, OP_BAL: 0, CL_BAL: 0, MN_OPBAL: 0, YR_BUDGET: 0, CREATED_BY: user, CREATED_ON: new Date() };
      const clear = ["OP_DBCR", "CL_DBCR", "START_DATE", "LAST_EDITED_BY", "LAST_EDITED_ON"], row = {};
      for (const c of cols) {
        const u = c.C.toUpperCase();
        if (/auto_increment|generated/.test(c.X || "") && !/default_generated/.test(c.X)) continue;
        if (u in fixed) row[c.C] = fixed[u];
        else if (last && !(clear.includes(u) && c.N === "YES") && last[c.C] !== undefined) row[c.C] = last[c.C];
      }
      await conn.query("INSERT INTO acc_mst SET ?", [row]);
      await conn.query("INSERT INTO year_end_close (YEAR_NO, YE_DATE, ACC_CODE, ACC_HEAD, STATUS, CREATED_BY, CREATED_ON) VALUES (?,?,?,?,'O',?,NOW())", [y, yeDate(y), code, head, user]);
      return { code, head };
    });
  }));

  // body: { year, stamp }
  router.post("/year-end/post", route(async (req) => {
    await mustApprove(req);
    const y = yearOf(req.body && req.body.year), user = userOf(req), ye = yeDate(y), no = vchrOf(y);
    return locked(async (conn) => {
      const accs = await plAccounts(conn), closed = await closeRows(conn), acc = accountOf(y, accs, closed);
      if (!acc || !accs.some((a) => a.code === acc.code)) throw httpErr(400, `Create the P&L account for ${y} first`);
      if (closed.some((c) => c.year === y && c.status === "P")) throw httpErr(409, `${y} is already posted, JV ${no}`);
      const lines = await balances(conn, ye);
      const stop = (await checks(conn, y, lines, closed, req)).find((c) => c.k === "stop");
      if (stop) throw httpErr(400, stop.t);
      if (stampOf(lines) !== String(req.body.stamp || "")) throw httpErr(409, "An entry has changed the balances since the JV was generated. Generate again and check the lines. Nothing was posted.");
      const [[used]] = await conn.query("SELECT COUNT(*) AS N FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, no]);
      if (Number(used.N)) throw httpErr(409, `JV ${no} is already in the ledger`);

      const [cols] = await conn.query("SELECT UPPER(COLUMN_NAME) AS C, CHARACTER_MAXIMUM_LENGTH AS L FROM information_schema.columns WHERE table_schema = DATABASE() AND LOWER(table_name) = 'vouchers'");
      const haveCol = new Map(cols.map((c) => [c.C, Number(c.L) || 0]));
      const [[per]] = await conn.query("SELECT Main_sr_no AS M FROM ac_period LIMIT 1"), msr = per ? per.M : null;
      const net = netOf(lines), narr = `Year-end closing ${y}`, to = `Closed to ${acc.code} ${acc.head}`.slice(0, CFG.NARR_LEN);
      // income first (Dr), then expenses (Cr), then the P&L account
      const jv = [...lines.filter((l) => l.bal < 0), ...lines.filter((l) => l.bal > 0)].map((l) => [l.code, l.bal < 0 ? "D" : "C", Math.abs(l.bal), to]);
      if (net) jv.push([acc.code, net > 0 ? "D" : "C", Math.abs(net), `${net > 0 ? "Net loss" : "Net profit"} of ${y}`]);
      const side = (s) => r2(jv.filter((j) => j[1] === s).reduce((a, j) => a + j[2], 0));
      if (side("D") !== side("C")) throw httpErr(500, "The JV does not tally. Nothing was posted.");

      const v = { TRAN_TYPE: CFG.TT, VCHR_NO: no, DATE: ye, NARRATION: `${narr}, ${to}`, AMOUNT: side("D"), MAIN_SR_NO: msr, CREATED_BY: user, CREATED_ON: new Date() }, names = [], vals = [];
      for (const [k, list] of Object.entries(VOUCHER_FIELDS)) {
        const col = list.find((c) => haveCol.has(c));
        if (!col) { if (["TRAN_TYPE", "VCHR_NO", "DATE"].includes(k)) throw httpErr(500, `The vouchers table has no ${list.join(" / ")} column`); continue; }
        names.push(col); vals.push(typeof v[k] === "string" && haveCol.get(col) ? v[k].slice(0, haveCol.get(col)) : v[k]);
      }
      await conn.query(`INSERT INTO vouchers (${names.join(", ")}) VALUES (?)`, [vals]);
      await conn.query("INSERT INTO tran_acc (TRAN_TYPE, VCHR_NO, DATTE, SR_NO, ACC_CODE, DB_CR, AMOUNT, NARRATION1, NARRATION2, MAIN_SR_NO) VALUES ?",
        [jv.map((j, i) => [CFG.TT, no, ye, i + 1, j[0], j[1], j[2], narr, j[3], msr])]);
      await conn.query(
        `INSERT INTO year_end_close (YEAR_NO, YE_DATE, ACC_CODE, ACC_HEAD, STATUS, TRAN_TYPE, VCHR_NO, NET_AMOUNT, LINE_COUNT, CREATED_BY, CREATED_ON, POSTED_BY, POSTED_ON)
         VALUES (?,?,?,?,'P',?,?,?,?,?,NOW(),?,NOW())
         ON DUPLICATE KEY UPDATE STATUS = 'P', TRAN_TYPE = VALUES(TRAN_TYPE), VCHR_NO = VALUES(VCHR_NO), NET_AMOUNT = VALUES(NET_AMOUNT), LINE_COUNT = VALUES(LINE_COUNT), POSTED_BY = VALUES(POSTED_BY), POSTED_ON = NOW()`,
        [y, ye, acc.code, acc.head, CFG.TT, no, -net, jv.length, user, user]);
      return { vchrNo: no, lines: jv.length, net: -net };
    });
  }));

  router.post("/year-end/revoke", route(async (req) => {
    await mustApprove(req);
    const y = yearOf(req.body && req.body.year), ye = yeDate(y);
    return locked(async (conn) => {
      const closed = await closeRows(conn), c = closed.find((x) => x.year === y && x.status === "P");
      if (!c) throw httpErr(409, `${y} has no posted closing JV. Refresh the screen.`);
      const later = closed.find((x) => x.year > y && x.status === "P");
      if (later) throw httpErr(400, `Revoke ${later.year} first`);
      const per = await checkPeriodOpen(connection, CFG.TT, ye);
      if (per) throw httpErr(400, per);
      const [au] = await conn.query("SELECT AUDITED_BY FROM vchr_audit WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, c.vchrNo])
        .catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[]]; throw e; });
      if (au.length) throw httpErr(400, `JV ${c.vchrNo} is audited by ${au[0].AUDITED_BY}. Revoke the audit first.`);
      await conn.query("DELETE FROM tran_acc WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, c.vchrNo]);
      await conn.query("DELETE FROM vouchers WHERE TRAN_TYPE = ? AND VCHR_NO = ?", [CFG.TT, c.vchrNo]);
      await conn.query("UPDATE year_end_close SET STATUS = 'R', REVOKED_BY = ?, REVOKED_ON = NOW() WHERE YEAR_NO = ?", [userOf(req), y]);
      return { vchrNo: c.vchrNo };
    });
  }));

  return router;
};