// routes/masterCheckRoutes.js - Master Data Check: customers, suppliers, items                        26-Dec-2026
//
// Register in HayatDb.js:  app.use("/api", authMiddleware, require("./routes/masterCheckRoutes")(connection));
// Table: masterCheck.sql (only for "Mark OK"). The masters themselves are only read, never changed here.
//
//   GET  /api/master-check                                     all problems found
//   POST /api/master-check/ok     { check, key, value, reason }
//   POST /api/master-check/undo   { check, key }
//   GET  /api/master-check/trn?party=C&code=1CS1101&trn=...    used before saving a customer (C) or supplier (S)
//
// A mark holds only for the value it was given for: another wrong TRN, or a third code with the same TRN, is listed again.
const express = require("express");
const crypto = require("crypto");

const s = (v) => String(v ?? "").trim();
const up = (v) => s(v).toUpperCase();
const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round(n(v) * 100) / 100;
const YMD = (c) => `DATE_FORMAT(${c}, '%Y-%m-%d')`;
const userOf = (req) => s(req.user && (req.user.username || req.user.USER_NAME || req.user.user_name)).slice(0, 30) || "ERP_USER";
const httpErr = (status, message) => Object.assign(new Error(message), { status });

/** what is wrong with a TRN, "" when correct */
function trnFault(v) {
  const t = s(v);
  if (/\s/.test(t)) return "has spaces";
  if (/\D/.test(t)) return "has letters or signs";
  if (t.length !== 15) return `${t.length} digits`;
  if (t[0] !== "1") return "does not start with 1";
  return t.endsWith("03") ? "" : "does not end with 03";
}
const digits = (v) => s(v).replace(/\D/g, "");

const SHORT = { trdg: "trading", trad: "trading", contg: "contracting", cont: "contracting", contr: "contracting", engg: "engineering", eng: "engineering", elect: "electrical", elec: "electrical", electric: "electrical", ind: "industries", inds: "industries", industry: "industries", industrial: "industries", mfg: "manufacturing", equip: "equipment", tech: "technical", bldg: "building", gen: "general", intl: "international", svcs: "services", serv: "services" };
const DROP = new Set(["llc", "fze", "fzco", "fzc", "fz", "ltd", "limited", "co", "company", "est", "establishment", "wll", "pvt", "private", "spc", "the", "and", "ms"]);
/** name without spaces, signs and words such as LLC: "A.B.C. Trdg. L.L.C" -> "abctrading" */
function nameKey(v) {
  const t = s(v).toLowerCase().replace(/m\/s\.?/g, " ").replace(/[.'`]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\bl l c\b/g, "llc").trim();
  return t.split(" ").map((w) => SHORT[w] || w).filter((w) => !DROP.has(w)).join("");
}

module.exports = function (connection) {
  const router = express.Router();
  const q = async (sql, p) => (await connection.promise().query(sql, p))[0];
  const noTable = (e) => e.code === "ER_NO_SUCH_TABLE" && /master_check_ok/.test(e.sqlMessage || "");
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      if (noTable(e)) return res.status(500).send("Run masterCheck.sql first.");
      if (!e.status) console.error("[masterCheck]", e);
      res.status(e.status || 500).send(e.sqlMessage || e.message);
    }
  };
  const has = async (table, col) => (await q("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND LOWER(table_name) = ? AND UPPER(column_name) = ?", [table, col])).length > 0;

  router.get("/master-check", route(async () => {
    const sivDate = await has("siv_items", "SIV_DATE");
    const [cus, sup, itm, led, srv, siv, oks] = await Promise.all([
      q("SELECT CUST_CODE AS code, CUST_NAME AS name, VAT_REG_NO AS trn, CONCAT(IFNULL(CUST_ADR1, ''), IFNULL(CUST_ADR2, ''), IFNULL(CUST_ADR3, ''), IFNULL(CUST_ADR4, '')) AS adr, EMIRATE_CODE AS emi, COUNTRY_ISO AS iso, NATION_CODE AS nat, EINV_SCOPE AS scope, PAYMENT_TERMS AS terms, CR_LIMIT_DAYS AS days FROM cus_mst"),
      q("SELECT SUP_CODE AS code, SUP_NAME AS name, VAT_REG_NO AS trn, `LOCAL` AS loc, CR_PERIOD AS days FROM sup_mst"),
      q("SELECT ITEM_CODE AS code, MAX(ITEM_NAME1) AS name, MAX(ARTICLE_CODE) AS part, MAX(TRIM(IFNULL(ITEM_UNIT, ''))) AS unit, SUM(IFNULL(CL_STOCK, 0)) AS stock, MAX(IFNULL(COST_PRICE, 0)) AS cost, MAX(ITEM_TYPE) AS type FROM item_mst GROUP BY ITEM_CODE"),
      q(`SELECT ACC_CODE AS code, ${YMD("MAX(DATTE)")} AS d, SUM(CASE WHEN DB_CR = 'D' THEN AMOUNT ELSE -AMOUNT END) AS bal FROM tran_acc GROUP BY ACC_CODE`),
      q(`SELECT ITEM_CODE AS code, ${YMD("MAX(SRV_DATE)")} AS d FROM srv_items GROUP BY ITEM_CODE`),
      sivDate ? q(`SELECT ITEM_CODE AS code, ${YMD("MAX(SIV_DATE)")} AS d FROM siv_items GROUP BY ITEM_CODE`) : [],
      q("SELECT CHECK_ID AS id, KEY_CODE AS k, KEY_VALUE AS v, REASON AS reason, DONE_BY AS doneBy, DATE_FORMAT(DONE_ON, '%d/%m/%Y') AS doneOn FROM master_check_ok").catch((e) => { if (noTable(e)) return null; throw e; }),
    ]);

    const ledger = new Map(), moved = new Map();
    for (const r of led) { const k = up(r.code), o = ledger.get(k); ledger.set(k, { d: o && o.d > (r.d || "") ? o.d : r.d || "", bal: (o ? o.bal : 0) + n(r.bal) }); }
    for (const r of [...srv, ...siv]) { const k = up(r.code); if (r.d && r.d > (moved.get(k) || "")) moved.set(k, r.d); }
    const party = (list, sign) => list.filter((r) => s(r.code)).map((r) => { const l = ledger.get(up(r.code)); return { ...r, code: s(r.code), name: s(r.name), trn: s(r.trn), last: l ? l.d : "", amt: l ? r2(sign * l.bal) + 0 : 0 }; });
    const C = party(cus, 1), S = party(sup, -1);
    const I = itm.filter((r) => s(r.code)).map((r) => ({ ...r, code: s(r.code), name: s(r.name), last: moved.get(up(r.code)) || "", amt: r2(r.stock) }));

    const ok = new Map((oks || []).map((r) => [`${r.id}|${r.k}`, r]));
    const groups = [];                                         // { check, key, value, ok, rows }: one problem each
    const add = (check, key, value, rows) => {
      const k = s(key).slice(0, 120), v = s(value).length > 400 ? crypto.createHash("sha1").update(s(value)).digest("hex") : s(value), m = ok.get(`${check}|${k}`);
      groups.push({ check, key: k, value: v, ok: m && m.v === v ? { reason: m.reason, by: m.doneBy, on: m.doneOn } : null, rows: rows.map((r) => ({ code: r.code, name: r.name, show: r.show, last: r.last, amt: r.amt })) });
    };
    const one = (check, list, bad, show) => { for (const r of list) if (bad(r)) { const t = show(r); add(check, r.code, t, [{ ...r, show: t }]); } };
    const same = (check, list, keyOf, show, skip) => {
      const m = new Map();
      for (const r of list) { const k = keyOf(r); if (k) m.set(k, [...(m.get(k) || []), r]); }
      for (const [k, l] of m) if (l.length > 1 && !(skip && skip(l))) add(check, k, l.map((r) => r.code).sort().join(","), l.sort((a, b) => b.last.localeCompare(a.last)).map((r) => ({ ...r, show: show(r) })));
    };

    // customers outside the UAE have no TRN. Scope N (not subject) and X (export) as in the customer master
    const uae = (r) => (!s(r.nat) || up(r.nat) === "UAE") && (!s(r.iso) || up(r.iso) === "AE") && up(r.scope) !== "X";
    const local = (r) => up(r.loc) !== "F";
    const trnKey = (r) => { const d = digits(r.trn); return d.length >= 10 && /[1-9]/.test(d.slice(1)) ? d : ""; };
    const sameTrn = (l) => trnKey(l[0]) !== "" && l.every((r) => trnKey(r) === trnKey(l[0]));
    const longName = (r) => { const k = nameKey(r.name); return k.length > 3 ? k : ""; };
    const wrong = (r) => `${r.trn} (${trnFault(r.trn)})`;
    const lack = (r) => [!s(r.adr) && "Address", !s(r.emi) && "Emirate"].filter(Boolean).join(", ");

    one("ct", C, (r) => uae(r) && up(r.scope) !== "N" && !r.trn, () => "(blank)");
    one("cw", C, (r) => uae(r) && r.trn && trnFault(r.trn), wrong);
    same("cd", C, trnKey, (r) => r.trn);
    same("cn", C, longName, (r) => r.trn || "(blank)", sameTrn);
    one("ca", C, (r) => uae(r) && up(r.scope) !== "N" && lack(r), lack);
    one("cc", C, (r) => !s(r.terms) && !n(r.days), () => "(blank)");
    one("st", S, (r) => local(r) && !r.trn, () => "(blank)");
    one("sw", S, (r) => local(r) && r.trn && trnFault(r.trn), wrong);
    same("sd", S, trnKey, (r) => r.trn);
    same("sn", S, longName, (r) => r.trn || "(blank)", sameTrn);
    one("sc", S, (r) => !n(r.days), () => "(blank)");
    same("ip", I, (r) => up(r.part).replace(/\s+/g, ""), (r) => s(r.part));
    one("iu", I, (r) => !s(r.unit), () => "(blank)");
    one("ic", I, (r) => up(r.type) !== "N" && n(r.stock) > 0 && !n(r.cost), () => "0.00");

    return { groups, canMark: oks !== null };
  }));

  const CHECKS = /^(c[twdnac]|s[twdnc]|i[puc])$/;
  router.post("/master-check/ok", route(async (req) => {
    const b = req.body || {}, check = s(b.check), key = s(b.key), value = s(b.value), reason = s(b.reason).slice(0, 200);
    if (!CHECKS.test(check) || !key || key.length > 120 || value.length > 400) throw httpErr(400, "Nothing to mark");
    if (reason.length < 3) throw httpErr(400, "Enter the reason");
    await q(`INSERT INTO master_check_ok (CHECK_ID, KEY_CODE, KEY_VALUE, REASON, DONE_BY, DONE_ON) VALUES (?, ?, ?, ?, ?, NOW())
             ON DUPLICATE KEY UPDATE KEY_VALUE = VALUES(KEY_VALUE), REASON = VALUES(REASON), DONE_BY = VALUES(DONE_BY), DONE_ON = VALUES(DONE_ON)`, [check, key, value, reason, userOf(req)]);
    return { ok: true };
  }));

  router.post("/master-check/undo", route(async (req) => {
    await q("DELETE FROM master_check_ok WHERE CHECK_ID = ? AND KEY_CODE = ?", [s(req.body && req.body.check), s(req.body && req.body.key)]);
    return { ok: true };
  }));

  // changed: the TRN is not the one already saved for this code, so an old case is not asked again at every edit
  router.get("/master-check/trn", route(async (req) => {
    const trn = s(req.query.trn), code = up(req.query.code), sup = s(req.query.party) === "S";
    if (!trn) return { changed: false, fault: "", others: [] };
    const all = await q(sup ? "SELECT SUP_CODE AS code, SUP_NAME AS name, VAT_REG_NO AS trn FROM sup_mst WHERE IFNULL(VAT_REG_NO, '') <> ''" : "SELECT CUST_CODE AS code, CUST_NAME AS name, VAT_REG_NO AS trn FROM cus_mst WHERE IFNULL(VAT_REG_NO, '') <> ''");
    const mine = all.find((r) => up(r.code) === code), d = digits(trn);
    return {
      changed: !mine || s(mine.trn) !== trn, fault: trnFault(trn),
      others: d.length < 10 ? [] : all.filter((r) => up(r.code) !== code && digits(r.trn) === d).slice(0, 5).map((r) => ({ code: s(r.code), name: s(r.name) })),
    };
  }));

  return router;
};
