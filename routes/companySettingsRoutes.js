// routes/companySettingsRoutes.js — Company Settings (Utilities › Company Settings)   21-Dec-2026
//
//   GET  /api/settings               every setting with its description, type and last change; isAdmin
//   GET  /api/settings/values        { KEY: value } for all settings — any signed-in user (screens read this)
//   POST /api/settings/save          { changes: [{ key, value }] }   admin only; checks each value; logs old → new
//   GET  /api/settings/log?key=      last 200 changes (of one setting, or all)
//
// Other route files read a setting with the helper:
//   const { getSetting } = require("./companySettingsRoutes");
//   const limit = Number(await getSetting(db, "PR_APPROVAL_LIMIT", 5000));
// Values are cached for 60 seconds and the cache is cleared on every save.
//
// HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/companySettingsRoutes")(connection));
const express = require("express");
const { isAdmin, userOf } = require("./approvalRightsApi");

class UserError extends Error { constructor(m, code = 400) { super(m); this.status = code; } }
const s = (v) => (v === null || v === undefined ? "" : String(v).trim());

// ---- cache shared by every route file -------------------------------------------------
let cache = null, cachedAt = 0;
const TTL = 60 * 1000;
async function allValues(db) {
  if (cache && Date.now() - cachedAt < TTL) return cache;
  const [rows] = await db.query("SELECT SETTING_KEY, SETTING_VALUE, DEFAULT_VALUE FROM company_settings");
  cache = new Map(rows.map((r) => [r.SETTING_KEY, r.SETTING_VALUE === null ? r.DEFAULT_VALUE : r.SETTING_VALUE]));
  cachedAt = Date.now();
  return cache;
}
/** Value of one setting as text; `fallback` when the table or the key is missing. */
async function getSetting(db, key, fallback) {
  try {
    const v = (await allValues(db)).get(key);
    return v === undefined || v === null ? fallback : v;
  } catch (e) {
    if (e.code === "ER_NO_SUCH_TABLE") return fallback;   // before company_settings.sql is run
    throw e;
  }
}
const clearCache = () => { cache = null; };

// ---- value checks by type --------------------------------------------------------------
function clean(row, raw) {
  const v = s(raw);
  switch (row.VALUE_TYPE) {
    case "number": {
      const n = Number(v.replace(/,/g, ""));
      if (v === "" || !Number.isFinite(n)) throw new UserError(`${row.LABEL}: enter a number`);
      if (row.MIN_VAL !== null && n < Number(row.MIN_VAL)) throw new UserError(`${row.LABEL}: the lowest allowed is ${Number(row.MIN_VAL)}`);
      if (row.MAX_VAL !== null && n > Number(row.MAX_VAL)) throw new UserError(`${row.LABEL}: the highest allowed is ${Number(row.MAX_VAL)}`);
      return String(n);
    }
    case "yesno":
      if (v !== "Y" && v !== "N") throw new UserError(`${row.LABEL}: choose Yes or No`);
      return v;
    case "choice": {
      const opts = s(row.OPTIONS).split("|");
      if (!opts.includes(v)) throw new UserError(`${row.LABEL}: choose one of ${opts.join(", ")}`);
      return v;
    }
    case "list": {
      const items = [...new Set(v.split(",").map((x) => x.trim()).filter(Boolean))];
      if (!items.length) throw new UserError(`${row.LABEL}: keep at least one entry`);
      if (items.some((x) => x.length > 40)) throw new UserError(`${row.LABEL}: each entry can have only 40 characters`);
      const out = items.join(",");
      if (out.length > 1000) throw new UserError(`${row.LABEL}: the list is too long`);
      return out;
    }
    default:
      if (v.length > 300) throw new UserError(`${row.LABEL}: only 300 characters allowed`);
      return v;
  }
}

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const wrap = (what, fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ message: e.message });
      console.error(`settings ${what}:`, e);
      const missing = ["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(e.code);
      res.status(500).json({ message: missing ? "The settings tables are not ready. Run company_settings.sql first." : "Something went wrong on the server. Please try again." });
    }
  };

  router.get("/settings", wrap("list", async (req, res) => {
    const [rows] = await db.query(`SELECT SETTING_KEY AS \`key\`, MODULE AS module, GRP AS grp, LABEL AS label, IFNULL(DESCRIPTION, '') AS description,
        VALUE_TYPE AS type, IFNULL(SETTING_VALUE, IFNULL(DEFAULT_VALUE, '')) AS value, IFNULL(DEFAULT_VALUE, '') AS def, IFNULL(OPTIONS, '') AS options,
        IFNULL(UNIT, '') AS unit, MIN_VAL AS min, MAX_VAL AS max, IN_USE = 'Y' AS inUse, IFNULL(LAST_EDITED_BY, '') AS editedBy,
        DATE_FORMAT(LAST_EDITED_ON, '%Y-%m-%d %H:%i') AS editedOn
      FROM company_settings ORDER BY FIELD(MODULE, 'PUR', 'SAL', 'ACC', 'DOC', 'PAY', 'PRN', 'EINV'), SORT_NO, SETTING_KEY`);
    res.json({
      isAdmin: isAdmin(req),
      rows: rows.map((r) => ({ ...r, inUse: !!Number(r.inUse), min: r.min === null ? null : Number(r.min), max: r.max === null ? null : Number(r.max) })),
    });
  }));

  router.get("/settings/values", wrap("values", async (_req, res) => {
    res.json(Object.fromEntries(await allValues(db)));
  }));

  router.post("/settings/save", wrap("save", async (req, res) => {
    if (!isAdmin(req)) throw new UserError("Only admin can change company settings.", 403);
    const changes = Array.isArray(req.body?.changes) ? req.body.changes : [];
    if (!changes.length) throw new UserError("Nothing to save.");
    const keys = [...new Set(changes.map((c) => s(c.key)))];
    const [rows] = await db.query("SELECT * FROM company_settings WHERE SETTING_KEY IN (?)", [keys]);
    const byKey = new Map(rows.map((r) => [r.SETTING_KEY, r]));
    const ready = changes.map((c) => {
      const row = byKey.get(s(c.key));
      if (!row) throw new UserError(`Setting ${s(c.key)} is not found`);
      return { row, value: clean(row, c.value) };
    });
    const user = userOf(req);
    const conn = await db.getConnection();
    let saved = 0;
    try {
      await conn.beginTransaction();
      for (const { row, value } of ready) {
        const old = row.SETTING_VALUE === null ? s(row.DEFAULT_VALUE) : s(row.SETTING_VALUE);
        if (old === value) continue;
        await conn.query("UPDATE company_settings SET SETTING_VALUE = ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE SETTING_KEY = ?", [value, user, row.SETTING_KEY]);
        await conn.query("INSERT INTO company_settings_log (SETTING_KEY, OLD_VALUE, NEW_VALUE, USER_NAME) VALUES (?, ?, ?, ?)", [row.SETTING_KEY, old, value, user]);
        saved++;
      }
      await conn.commit();
    } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
    clearCache();
    res.json({ saved });
  }));

  router.get("/settings/log", wrap("log", async (req, res) => {
    const key = s(req.query.key);
    const [rows] = await db.query(`SELECT l.SETTING_KEY AS \`key\`, IFNULL(c.LABEL, l.SETTING_KEY) AS label, IFNULL(l.OLD_VALUE, '') AS oldValue,
        IFNULL(l.NEW_VALUE, '') AS newValue, IFNULL(l.USER_NAME, '') AS user, DATE_FORMAT(l.CHANGED_ON, '%Y-%m-%d %H:%i') AS at
      FROM company_settings_log l LEFT JOIN company_settings c ON c.SETTING_KEY = l.SETTING_KEY
      ${key ? "WHERE l.SETTING_KEY = ?" : ""} ORDER BY l.srno_row_id DESC LIMIT 200`, key ? [key] : []);
    res.json(rows);
  }));

  return router;
};
module.exports.getSetting = getSetting;
module.exports.clearSettingsCache = clearCache;
