// routes/offerLetterApi.js — Offer Letter (HR) for Telltron ERP
// Register in HayatDb.js:
//   const offerLetterApi = require("./routes/offerLetterApi");
//   app.use("/api", offerLetterApi(connection));
const express = require("express");

// Automatic Ref No: OFR/<year of offer date>/<4-digit serial within the year>, e.g. OFR/2026/0001
const REF_PREFIX = "OFR";

module.exports = function (connection) {
  const router = express.Router();
  const pool = connection.promise ? connection.promise() : connection;

  const userOf = (req) =>
    String(
      (req.user && (req.user.user_name || req.user.username || req.user.USER_ID || req.user.userId)) ||
        "system"
    ).slice(0, 30);

  // Defence in depth — the screen already sanitises, but never store script/handlers.
  const cleanHtml = (html) =>
    String(html || "")
      .replace(/<\s*(script|style|iframe|object|embed|link|meta)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
      .replace(/<\s*(script|style|iframe|object|embed|link|meta)[^>]*\/?>/gi, "")
      .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/javascript\s*:/gi, "");

  const num = (v) => {
    const n = parseFloat(String(v ?? "").replace(/,/g, ""));
    return isNaN(n) ? 0 : n;
  };
  const intOrNull = (v) => {
    const n = parseInt(v, 10);
    return isNaN(n) ? null : n;
  };
  // put the real Offer No / Ref No into their field chips inside the saved letter text
  const setChip = (html, key, val) =>
    String(html || "").replace(
      new RegExp(`(<span[^>]*data-var="${key}"[^>]*>)[^<]*(</span>)`, "g"),
      `$1${String(val).replace(/&/g, "&amp;").replace(/</g, "&lt;")}$2`
    );

  const str = (v, len) => (v === undefined || v === null || v === "" ? null : String(v).slice(0, len));

  // next Ref No for a year: OFR/<year>/<serial>
  const nextRef = async (db, year) => {
    const [[rs]] = await db.query(
      `SELECT IFNULL(MAX(CAST(SUBSTRING_INDEX(REF_NO, '/', -1) AS UNSIGNED)), 0) + 1 AS NEXT_SR
         FROM offer_letter_hdr WHERE REF_NO LIKE ?`,
      [`${REF_PREFIX}/${year}/%`]
    );
    return `${REF_PREFIX}/${year}/${String(rs.NEXT_SR).padStart(4, "0")}`;
  };

  // provisional Ref No shown on a new letter (the final one is taken at save)
  router.get("/offer-letter-next-ref", async (req, res) => {
    const year = /^\d{4}/.test(String(req.query.date || "")) ? String(req.query.date).slice(0, 4) : String(new Date().getFullYear());
    try {
      res.json({ REF_NO: await nextRef(pool, year) });
    } catch (err) {
      console.error("offer-letter-next-ref:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- company (letter defaults) ----------------
  router.get("/offer-letter-company", async (req, res) => {
    try {
      const [rows] = await pool.query("SELECT * FROM company LIMIT 1");
      res.json(rows[0] || {});
    } catch (err) {
      console.error("offer-letter-company:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- templates ----------------
  router.get("/offer-letter-tmpl", async (req, res) => {
    try {
      const [rows] = await pool.query(
        "SELECT TMPL_CODE, TMPL_NAME FROM offer_letter_tmpl ORDER BY TMPL_CODE"
      );
      res.json(rows);
    } catch (err) {
      console.error("offer-letter-tmpl list:", err);
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/offer-letter-tmpl/:code", async (req, res) => {
    try {
      const [rows] = await pool.query("SELECT * FROM offer_letter_tmpl WHERE TMPL_CODE = ?", [
        req.params.code,
      ]);
      if (!rows.length) return res.status(404).json({ error: "Template not found" });
      res.json(rows[0]);
    } catch (err) {
      console.error("offer-letter-tmpl get:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // Upsert a template (Save as Template)
  router.post("/save-offer-letter-tmpl", async (req, res) => {
    const { TMPL_CODE, TMPL_NAME, BODY_HTML } = req.body || {};
    if (!TMPL_CODE || !TMPL_NAME || !BODY_HTML)
      return res.status(400).json({ error: "Template code, name and text are required" });
    const user = userOf(req);
    try {
      await pool.query(
        `INSERT INTO offer_letter_tmpl (TMPL_CODE, TMPL_NAME, BODY_HTML, CREATED_BY, CREATED_ON)
         VALUES (?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE TMPL_NAME = VALUES(TMPL_NAME), BODY_HTML = VALUES(BODY_HTML),
           LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()`,
        [String(TMPL_CODE).toUpperCase().slice(0, 10), String(TMPL_NAME).slice(0, 100), cleanHtml(BODY_HTML), user, user]
      );
      res.json({ success: true });
    } catch (err) {
      console.error("save-offer-letter-tmpl:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- offer letters ----------------
  router.get("/offer-letter-list", async (req, res) => {
    const q = `%${(req.query.q || "").trim()}%`;
    try {
      const [rows] = await pool.query(
        `SELECT OFFER_NO, DATE_FORMAT(OFFER_DATE, '%d/%m/%Y') AS OFFER_DATE, CAND_NAME, NATIONALITY,
                DESIGNATION, TOTAL_SAL, STATUS
           FROM offer_letter_hdr
          WHERE CAND_NAME LIKE ? OR DESIGNATION LIKE ? OR CAST(OFFER_NO AS CHAR) LIKE ?
          ORDER BY OFFER_NO DESC
          LIMIT 300`,
        [q, q, q]
      );
      res.json(rows);
    } catch (err) {
      console.error("offer-letter-list:", err);
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/offer-letter/:no", async (req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT h.*, DATE_FORMAT(h.OFFER_DATE, '%d/%m/%Y') AS OFFER_DATE_DMY
           FROM offer_letter_hdr h WHERE h.OFFER_NO = ?`,
        [req.params.no]
      );
      if (!rows.length) return res.status(404).json({ error: "Offer letter not found" });
      res.json(rows[0]);
    } catch (err) {
      console.error("offer-letter get:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ADD / EDIT — number = MAX+1 inside the transaction, PK catches clashes, retry (save-fabinv pattern)
  router.post("/save-offer-letter", async (req, res) => {
    const b = req.body || {};
    const mode = String(b.mode || "ADD").toUpperCase();
    if (!b.CAND_NAME || !String(b.CAND_NAME).trim())
      return res.status(400).json({ error: "Candidate name is required" });
    if (!b.OFFER_DATE) return res.status(400).json({ error: "Offer date is required" });

    const user = userOf(req);
    const basic = num(b.BASIC_SAL);
    const allow = num(b.ALLOW_AMT);
    const fields = {
      OFFER_DATE: b.OFFER_DATE, // yyyy-mm-dd from the screen
      TMPL_CODE: str(b.TMPL_CODE, 10),
      STATUS: str(b.STATUS, 1) || "D",
      CAND_NAME: String(b.CAND_NAME).trim().slice(0, 100),
      NATIONALITY: str(b.NATIONALITY, 50),
      DESIGNATION: str(b.DESIGNATION, 100),
      COMPANY_NAME: str(b.COMPANY_NAME, 150),
      BASIC_SAL: basic,
      ALLOW_DESC: str(b.ALLOW_DESC, 100),
      ALLOW_AMT: allow,
      TOTAL_SAL: basic + allow,
      ACCOMMODATION: str(b.ACCOMMODATION, 200),
      PROBATION_MONTHS: intOrNull(b.PROBATION_MONTHS),
      CONTRACT_YEARS: intOrNull(b.CONTRACT_YEARS),
      LEAVE_TERMS: str(b.LEAVE_TERMS, 300),
      WORKING_HOURS: str(b.WORKING_HOURS, 300),
      WEEKLY_HOLIDAY: str(b.WEEKLY_HOLIDAY, 50),
      SIGNATORY: str(b.SIGNATORY, 100),
      EMP_CODE: str(b.EMP_CODE, 10),
      BODY_HTML: cleanHtml(b.BODY_HTML),
    };

    let conn;
    try {
      conn = await pool.getConnection();

      if (mode === "EDIT") {
        const offerNo = parseInt(b.OFFER_NO, 10);
        if (!offerNo) return res.status(400).json({ error: "Offer No missing" });
        // Ref No is never changed in EDIT; keep the chips showing the stored one
        const [[cur]] = await conn.query("SELECT REF_NO FROM offer_letter_hdr WHERE OFFER_NO = ?", [offerNo]);
        if (!cur) return res.status(404).json({ error: "Offer letter not found" });
        fields.BODY_HTML = setChip(setChip(fields.BODY_HTML, "OFFER_NO", offerNo), "REF_NO", cur.REF_NO || "");
        const cols = Object.keys(fields);
        const [r] = await conn.query(
          `UPDATE offer_letter_hdr SET ${cols.map((c) => `${c} = ?`).join(", ")},
                  LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW()
            WHERE OFFER_NO = ?`,
          [...cols.map((c) => fields[c]), user, offerNo]
        );
        if (!r.affectedRows) return res.status(404).json({ error: "Offer letter not found" });
        return res.json({ success: true, OFFER_NO: offerNo, REF_NO: cur.REF_NO });
      }

      for (let attempt = 1; attempt <= 5; attempt++) {
        try {
          await conn.beginTransaction();
          const [[m]] = await conn.query(
            "SELECT IFNULL(MAX(OFFER_NO), 0) + 1 AS NEXT_NO FROM offer_letter_hdr"
          );
          const offerNo = m.NEXT_NO;
          const refNo = await nextRef(conn, String(fields.OFFER_DATE).slice(0, 4));
          const row = {
            ...fields,
            REF_NO: refNo,
            BODY_HTML: setChip(setChip(fields.BODY_HTML, "OFFER_NO", offerNo), "REF_NO", refNo),
          };
          const cols = ["OFFER_NO", ...Object.keys(row), "CREATED_BY", "CREATED_ON"];
          const vals = [offerNo, ...Object.values(row), user];
          await conn.query(
            `INSERT INTO offer_letter_hdr (${cols.join(", ")})
             VALUES (${vals.map(() => "?").join(", ")}, NOW())`,
            vals
          );
          await conn.commit();
          return res.json({ success: true, OFFER_NO: offerNo, REF_NO: refNo });
        } catch (err) {
          await conn.rollback();
          if (err.code === "ER_DUP_ENTRY" && attempt < 5) continue;
          throw err;
        }
      }
    } catch (err) {
      console.error("save-offer-letter:", err);
      res.status(500).json({ error: err.message });
    } finally {
      if (conn) conn.release();
    }
  });

  router.delete("/offer-letter/:no", async (req, res) => {
    try {
      const [r] = await pool.query("DELETE FROM offer_letter_hdr WHERE OFFER_NO = ?", [req.params.no]);
      res.json({ success: r.affectedRows > 0 });
    } catch (err) {
      console.error("delete offer-letter:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
