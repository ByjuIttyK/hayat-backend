// routes/copperRateRoutes.js - Copper Rates and Actual Cost                                   22-Dec-2026
//
// Register in HayatDb.js, with the other routes that need login:
//   app.use("/api", require("./routes/copperRateRoutes")(connection));
//
// .env of hayatApi
//   METALS_DEV_KEY=...        key of the metals.dev account. Never sent to the browser or written in the log.
//   COPPER_AUTO=Y             only on the live server: takes the rate by itself, Monday to Friday, after 09:00 and 18:00 UAE time.
//                             Leave it out on the laptop, or both computers use up the monthly requests.
//   COPPER_MONTH_LIMIT=90     optional. The free plan allows 100 requests a month.
//
// Tables (copperRate.sql)
//   copper_rate       one daily rate per date (SOURCE L, S or M) and, apart from it, one average per month (SOURCE A, dated the 1st)
//   copper_item       the item codes that are copper, with kg per unit
//   copper_fetch_log  one row per request, for the monthly limit and the last error
//
// Landed rate, AED per kg = USD_TON x USD_AED / 1000 + PREMIUM

const express = require("express");

const CFG = { URL: "https://api.metals.dev/v1/latest", TZ: "Asia/Dubai", USD_AED: 3.6725, SLOTS: [9, 18], TRIES: 3, TIMEOUT: 15000, MAX_GAP_DAYS: 7, LOW: 3000, HIGH: 60000, TOZ_PER_TON: 32150.7466 };
const LIMIT = () => Number(process.env.COPPER_MONTH_LIMIT) || 90;
const KEY = () => String(process.env.METALS_DEV_KEY || "").trim();
const AUTO = () => String(process.env.COPPER_AUTO || "").trim().toUpperCase() === "Y";
let started = false;

const r2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => String(v ?? "").trim().slice(0, max);
const isDate = (s) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false; const d = new Date(`${s}T00:00:00Z`); return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const gap = (a, b) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000;
const uaeDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: CFG.TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const uaeHour = (d) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: CFG.TZ, hour: "2-digit", hourCycle: "h23" }).format(d));
/** Saturday and Sunday have no LME price: the rate belongs to Friday */
const marketDay = (iso) => { const w = new Date(`${iso}T00:00:00Z`).getUTCDay(); return w === 6 ? addDays(iso, -1) : w === 0 ? addDays(iso, -2) : iso; };
const userOf = (req) => String((req.user && (req.user.USER_NAME || req.user.username || req.user.user_name)) || "ERP_USER").slice(0, 30);

/** a price per metric ton or per troy ounce -> US$ per metric ton, null when it can't be a copper price */
function perTon(v) {
  const n = Number(v);
  if (!(n > 0)) return null;
  const t = n < 5 ? n * CFG.TOZ_PER_TON : n;
  return t >= CFG.LOW && t <= CFG.HIGH ? r2(t) : null;
}

/** the rate that applies on a date: the last daily rate up to 7 days back, else the average of that month */
function rateFinder(rows) {
  const daily = rows.filter((r) => r.source !== "A").sort((a, b) => (a.date < b.date ? -1 : 1));
  const month = new Map(rows.filter((r) => r.source === "A").map((r) => [r.date.slice(0, 7), r]));
  return (iso) => {
    let lo = 0, hi = daily.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (daily[m].date <= iso) lo = m + 1; else hi = m; }
    const d = lo ? daily[lo - 1] : null;
    if (d && gap(d.date, iso) <= CFG.MAX_GAP_DAYS) return d;
    return month.get(iso.slice(0, 7)) || null;
  };
}

module.exports = function (connection) {
  const router = express.Router();
  const db = () => connection.promise();
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) {
      if (!e.status) console.error("[copper-rate]", e.message);
      res.status(e.status || 500).json({ message: e.code === "ER_NO_SUCH_TABLE" ? "Run copperRate.sql first" : e.status ? e.message : e.sqlMessage || e.message });
    }
  };
  const SEL = `SELECT DATE_FORMAT(RATE_DATE, '%Y-%m-%d') AS date, USD_TON AS usd, USD_AED AS fx, PREMIUM AS premium, SOURCE AS source,
                      COALESCE(LAST_EDITED_BY, CREATED_BY) AS byWho, DATE_FORMAT(COALESCE(FETCHED_ON, LAST_EDITED_ON, CREATED_ON), '%d/%m/%Y %H:%i') AS onTime FROM copper_rate`;
  const shape = (r) => { const usd = Number(r.usd), fx = Number(r.fx), premium = Number(r.premium), metal = (usd * fx) / 1000; return { ...r, usd, fx, premium, metal: r4(metal), landed: r4(metal + premium) }; };
  const allRates = async (c = db()) => (await c.query(`${SEL} ORDER BY RATE_DATE, SOURCE`))[0].map(shape);

  /** one daily row per date. The premium of a new date is copied from the date before it. */
  async function putRate(date, usd, source, { premium, user, fetched } = {}) {
    const c = await db().getConnection();
    try {
      await c.query("SELECT GET_LOCK('copper_rate', 10)");                           // two users saving the same date
      await c.beginTransaction();
      const [old] = await c.query("SELECT USD_TON, PREMIUM, SOURCE FROM copper_rate WHERE RATE_DATE = ? AND SOURCE <> 'A' FOR UPDATE", [date]);
      const [prev] = await c.query("SELECT PREMIUM FROM copper_rate WHERE SOURCE <> 'A' AND RATE_DATE < ? ORDER BY RATE_DATE DESC LIMIT 1", [date]);
      let done = "saved";
      if (old.length) {
        const typed = old[0].SOURCE === "M";
        if (fetched && typed) done = "kept";                                         // a typed rate is never replaced by the service
        else {
          const same = !fetched && r2(old[0].USD_TON) === r2(usd);                   // only the premium was changed
          await c.query(`UPDATE copper_rate SET USD_TON = ?, PREMIUM = ?, SOURCE = ?, FETCHED_ON = ${fetched ? "NOW()" : same ? "FETCHED_ON" : "NULL"}, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE RATE_DATE = ? AND SOURCE = ?`,
            [usd, premium ?? old[0].PREMIUM, same ? old[0].SOURCE : source, user, date, old[0].SOURCE]);
        }
      } else {
        await c.query(`INSERT INTO copper_rate (RATE_DATE, USD_TON, USD_AED, PREMIUM, SOURCE, FETCHED_ON, CREATED_BY, CREATED_ON) VALUES (?, ?, ?, ?, ?, ${fetched ? "NOW()" : "NULL"}, ?, NOW())`,
          [date, usd, CFG.USD_AED, premium ?? (prev.length ? prev[0].PREMIUM : 0), source, user]);
      }
      await c.commit();
      return done;
    } catch (e) { await c.rollback(); throw e; } finally { await c.query("SELECT RELEASE_LOCK('copper_rate')").catch(() => {}); c.release(); }
  }

  const usedThisMonth = async () => Number((await db().query("SELECT COUNT(*) AS N FROM copper_fetch_log WHERE REQ_ON >= DATE_FORMAT(NOW(), '%Y-%m-01')"))[0][0].N);

  let running = null;                                                                // two presses at the same time make one request
  const fetchRate = (kind, user) => (running = running || pull(kind, user).finally(() => { running = null; }));

  async function pull(kind, user) {
    if (!KEY()) throw httpErr(400, "The price service is not set up. Add METALS_DEV_KEY to the .env file of hayatApi, or type the rate.");
    if (typeof fetch !== "function") throw httpErr(500, "Node 18 or later is needed to take the rate from the internet");
    if ((await usedThisMonth()) >= LIMIT()) throw httpErr(429, `The monthly limit of ${LIMIT()} requests is reached. Type the rate until next month.`);
    const [log] = await db().query("INSERT INTO copper_fetch_log (REQ_ON, KIND, MESSAGE) VALUES (NOW(), ?, 'No reply')", [kind]);
    const end = (ok, msg) => db().query("UPDATE copper_fetch_log SET OK = ?, MESSAGE = ? WHERE srno_row_id = ?", [ok ? "Y" : "N", text(msg, 200), log.insertId]);
    try {
      let body;
      try {
        const res = await fetch(`${CFG.URL}?api_key=${encodeURIComponent(KEY())}&currency=USD&unit=mt`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(CFG.TIMEOUT) });
        body = await res.json();
      } catch { throw httpErr(502, "The price service did not answer. Check the internet connection, or type the rate."); }
      if (!body || body.status !== "success") {
        const why = { 1101: "the key is not valid", 1201: "the plan's payment failed", 1202: "the account is not active", 1203: "the plan's monthly requests are used up" }[body && body.error_code];
        throw httpErr(502, `The price service refused the request: ${why || text(body && body.error_message, 120) || "no reason given"}`);
      }
      const m = body.metals || {}, lme = perTon(m.lme_copper), spot = perTon(m.copper), usd = lme || spot;
      if (!usd) throw httpErr(502, "The price service sent no usable copper price");
      const stamp = new Date((body.timestamps && body.timestamps.metal) || body.timestamp || Date.now());
      const today = uaeDate(new Date()), given = isNaN(stamp.getTime()) ? today : uaeDate(stamp), date = marketDay(given > today ? today : given);
      const done = await putRate(date, usd, lme ? "L" : "S", { user, fetched: true });
      await end(true, `${date} US$ ${usd} ${lme ? "LME" : "market"}${done === "kept" ? ", typed rate kept" : ""}`);
      return { date, usd, source: lme ? "L" : "S", kept: done === "kept" };
    } catch (e) { await end(false, e.message).catch(() => {}); throw e; }
  }

  // ---------- automatic, live server only ----------
  async function tick() {
    try {
      if (!AUTO() || !KEY()) return;
      const now = new Date(), day = uaeDate(now), hour = uaeHour(now), slot = CFG.SLOTS.filter((h) => h <= hour).pop();
      if (slot === undefined || marketDay(day) !== day) return;
      const mins = Math.ceil((now - new Date(`${day}T${String(slot).padStart(2, "0")}:00:00+04:00`)) / 60000);
      const [[l]] = await db().query("SELECT COUNT(*) AS N, COALESCE(SUM(OK = 'Y'), 0) AS OKS FROM copper_fetch_log WHERE KIND = 'A' AND REQ_ON >= DATE_SUB(NOW(), INTERVAL ? MINUTE)", [mins]);
      if (Number(l.OKS) || Number(l.N) >= CFG.TRIES) return;
      const r = await fetchRate("A", "AUTO");
      console.log(`[copper-rate] ${r.date} US$ ${r.usd}`);
    } catch (e) { console.error("[copper-rate] automatic:", e.message); }
  }
  if (!started && AUTO()) { started = true; setTimeout(tick, 20000).unref(); setInterval(tick, 30 * 60000).unref(); }

  // ---------- rates ----------
  router.get("/copper-rate/list", route(async () => {
    const rows = await allRates();
    const [log] = await db().query("SELECT OK, MESSAGE, DATE_FORMAT(REQ_ON, '%d/%m/%Y %H:%i') AS T FROM copper_fetch_log ORDER BY srno_row_id DESC LIMIT 1");
    return { rows: rows.reverse(), today: uaeDate(new Date()), service: { ready: !!KEY(), auto: AUTO(), used: await usedThisMonth(), limit: LIMIT(), lastError: log.length && log[0].OK !== "Y" ? `${log[0].T}: ${log[0].MESSAGE}` : "" } };
  }));

  router.post("/copper-rate/save", route(async (req) => {
    const { date } = req.body || {}, usd = r2(req.body.usd), premium = Number(req.body.premium);
    if (!isDate(date)) throw httpErr(400, "Enter the date");
    if (date > uaeDate(new Date())) throw httpErr(400, "The date can't be after today");
    if (marketDay(date) !== date) throw httpErr(400, "LME has no price on Saturday and Sunday. Use Friday's date.");
    if (usd < CFG.LOW || usd > CFG.HIGH) throw httpErr(400, `Enter the copper price in US$ per metric ton, between ${CFG.LOW} and ${CFG.HIGH}`);
    if (!Number.isFinite(premium) || premium < 0 || premium > 100) throw httpErr(400, "Enter the premium in AED per kg, from 0 to 100");
    await putRate(date, usd, "M", { premium, user: userOf(req) });
    return { ok: true };
  }));

  /** one premium for every daily rate in a period, or for the monthly averages as well */
  router.post("/copper-rate/premium", route(async (req) => {
    const { from, to } = req.body || {}, premium = Number(req.body.premium);
    if (!isDate(from) || !isDate(to) || from > to) throw httpErr(400, "Enter the from and to dates");
    if (!Number.isFinite(premium) || premium < 0 || premium > 100) throw httpErr(400, "Enter the premium in AED per kg, from 0 to 100");
    const [r] = await db().query("UPDATE copper_rate SET PREMIUM = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE (SOURCE <> 'A' AND RATE_DATE BETWEEN ? AND ?) OR (SOURCE = 'A' AND RATE_DATE BETWEEN ? AND ?)",
      [premium, userOf(req), from, to, `${from.slice(0, 7)}-01`, to]);
    return { count: r.affectedRows };
  }));

  router.delete("/copper-rate/day/:date", route(async (req) => {
    if (!isDate(req.params.date)) throw httpErr(400, "Wrong date");
    const [r] = await db().query("DELETE FROM copper_rate WHERE RATE_DATE = ? AND SOURCE <> 'A'", [req.params.date]);
    if (!r.affectedRows) throw httpErr(404, "This rate is already deleted");
    return { ok: true };
  }));

  router.post("/copper-rate/fetch", route((req) => fetchRate("B", userOf(req))));

  // ---------- copper items ----------
  let unitCol;
  const itemUnit = async () => {
    if (unitCol === undefined) { const [c] = await db().query("SHOW COLUMNS FROM item_mst"); const have = c.map((x) => x.Field.toUpperCase()); unitCol = ["UNIT", "UOM", "UNIT_CODE", "UNITS"].find((x) => have.includes(x)) || null; }
    return unitCol ? `MAX(${unitCol})` : "''";
  };
  async function copperItems() {
    const [sel] = await db().query("SELECT ITEM_CODE, KG_PER_UNIT FROM copper_item ORDER BY ITEM_CODE");
    if (!sel.length) return [];
    const [names] = await db().query(`SELECT ITEM_CODE, MAX(ITEM_NAME1) AS NAME, ${await itemUnit()} AS UNIT FROM item_mst WHERE ITEM_CODE IN (?) GROUP BY ITEM_CODE`, [sel.map((x) => x.ITEM_CODE)]);
    const by = new Map(names.map((n) => [text(n.ITEM_CODE, 20), n]));
    return sel.map((x) => { const n = by.get(text(x.ITEM_CODE, 20)); return { code: x.ITEM_CODE, name: text(n && n.NAME, 200), unit: text(n && n.UNIT, 10), kg: Number(x.KG_PER_UNIT) }; });
  }
  router.get("/copper-rate/items", route(copperItems));

  router.get("/copper-rate/item-search", route(async (req) => {
    const words = text(req.query.q, 60).split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const like = (w) => `%${w.replace(/[\\%_]/g, "\\$&")}%`;
    const [r] = await db().query(`SELECT ITEM_CODE AS code, MAX(ITEM_NAME1) AS name, ${await itemUnit()} AS unit FROM item_mst
      WHERE ${words.map(() => "(ITEM_CODE LIKE ? OR ITEM_NAME1 LIKE ?)").join(" AND ")} GROUP BY ITEM_CODE ORDER BY ITEM_CODE LIMIT 200`, words.flatMap((w) => [like(w), like(w)]));
    return r.map((x) => ({ code: text(x.code, 20), name: text(x.name, 200), unit: text(x.unit, 10) }));
  }));

  router.post("/copper-rate/items", route(async (req) => {
    const list = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    if (!list.length || list.length > 200) throw httpErr(400, "Select the items");
    const rows = list.map((x) => ({ code: text(x.code, 20), kg: r4(x.kg) }));
    const bad = rows.find((x) => !x.code || !(x.kg > 0) || x.kg > 100000);
    if (bad) throw httpErr(400, `Enter the weight in kg of one unit of ${bad.code || "the item"}`);
    const [ok] = await db().query("SELECT DISTINCT ITEM_CODE FROM item_mst WHERE ITEM_CODE IN (?)", [rows.map((x) => x.code)]);
    const have = new Set(ok.map((x) => text(x.ITEM_CODE, 20)));
    const no = rows.find((x) => !have.has(x.code));
    if (no) throw httpErr(400, `${no.code} is not in the item master`);
    const u = userOf(req);
    await db().query("INSERT INTO copper_item (ITEM_CODE, KG_PER_UNIT, CREATED_BY, CREATED_ON) VALUES ? ON DUPLICATE KEY UPDATE KG_PER_UNIT = VALUES(KG_PER_UNIT), LAST_EDITED_BY = VALUES(CREATED_BY), LAST_EDITED_ON = NOW()", [rows.map((x) => [x.code, x.kg, u, new Date()])]);
    return { count: rows.length };
  }));

  router.delete("/copper-rate/items/:code", route(async (req) => { await db().query("DELETE FROM copper_item WHERE ITEM_CODE = ?", [req.params.code]); return { ok: true }; }));

  // ---------- actual cost: local purchase invoices (purchase_hdr / purchase_items) against the rate of the day ----------
  router.get("/copper-rate/compare", route(async (req) => {
    const { from, to } = req.query;
    if (!isDate(from) || !isDate(to) || from > to) throw httpErr(400, "Enter the from and to dates");
    const items = await copperItems();
    if (!items.length) return { items: 0, rows: [] };
    const kgOf = new Map(items.map((i) => [i.code.trim(), i]));
    const [p] = await db().query(
      `SELECT h.PJV_NO, DATE_FORMAT(h.PJV_DATE, '%Y-%m-%d') AS D, TRIM(h.SUP_CODE) AS SUP_CODE, sm.SUP_NAME, i.ITEM_CODE, i.QTY, i.COST
         FROM purchase_items i JOIN purchase_hdr h ON h.PJV_NO = i.PJV_NO
         LEFT JOIN sup_mst sm ON sm.SUP_CODE = h.SUP_CODE
        WHERE i.ITEM_CODE IN (?) AND h.PJV_DATE >= ? AND h.PJV_DATE < DATE_ADD(?, INTERVAL 1 DAY) AND i.QTY > 0 AND i.COST > 0
        ORDER BY h.PJV_DATE DESC, h.PJV_NO DESC LIMIT 5000`, [items.map((i) => i.code), from, to]);
    const find = rateFinder(await allRates());
    return { items: items.length, rows: p.map((x) => {
      const it = kgOf.get(text(x.ITEM_CODE, 20)) || { kg: 1, name: "", unit: "" }, kg = r4(Number(x.QTY) * it.kg), paid = Number(x.COST) / it.kg, r = find(x.D);
      return { pjv: x.PJV_NO, date: x.D, sup: x.SUP_CODE, supName: text(x.SUP_NAME, 100) || x.SUP_CODE, code: text(x.ITEM_CODE, 20), name: it.name, kg, paid: r4(paid), amount: r2(Number(x.QTY) * Number(x.COST)),
        rateDate: r ? r.date : null, source: r ? r.source : null, usd: r ? r.usd : null, metal: r ? r.metal : null, landed: r ? r.landed : null,
        over: r ? r4(paid - r.metal) : null, diff: r ? r4(paid - r.landed) : null, extra: r ? r2((paid - r.landed) * kg) : null };
    }) };
  }));

  return router;
};
module.exports._test = { perTon, marketDay, rateFinder, uaeDate };
