// routes/compDocsRoutes.js — company, insurance and vehicle documents with expiry dates
//
//   GET  /api/compdocs/list               all documents, types, vehicles, company name
//   POST /api/compdocs/save               add, edit or renew a document
//   POST /api/compdocs/remove             { id, rev }  cancels it; the period before it becomes current again
//   POST /api/compdocs/type               add or change a document type
//   POST /api/compdocs/vehicle            add or change a vehicle
//   POST /api/compdocs/file/:docId?name=  scan (PDF, JPG, PNG), sent as the file itself
//   GET  /api/compdocs/file/:id           the scan
//   POST /api/compdocs/file-delete/:id
//
// HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/compDocsRoutes")(connection));
//
// comp_docs.STATUS: A = current, R = renewed (an earlier period), C = cancelled
// doc_type_mst.APPLIES_TO: C = company, I = insurance, V = vehicle, E = employee (not used here)
const express = require("express");

const GROUPS = ["C", "I", "V"];
const NOT_HERE = ["BG"];                       // kept in the Bank Guarantee Register
const MAX_FILES = 10, MAX_MB = 5;

class UserError extends Error { constructor(m, code = 400) { super(m); this.status = code; } }
const s = (v) => (v === null || v === undefined ? "" : String(v).trim());
const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0; };
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
const who = (req) => s(req.user?.username || req.user?.user_name || req.user?.USER_NAME).slice(0, 20) || null;
const validDate = (d) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false; const x = new Date(`${d}T00:00:00Z`); return !isNaN(x) && x.toISOString().slice(0, 10) === d && d >= "1990-01-01" && d <= "2099-12-31"; };
const text = (v, max, name, must) => {
  const t = s(v);
  if (must && !t) throw new UserError(`Enter ${name}`);
  if (t.length > max) throw new UserError(`${name[0].toUpperCase()}${name.slice(1)} can have only ${max} characters`);
  return t || null;
};
const days = (v, name) => { const t = s(v); if (!t) return null; if (!/^\d{1,3}$/.test(t)) throw new UserError(`${name} must be 0 to 999`); return Number(t); };
const kindOf = (b) => {
  if (!Buffer.isBuffer(b) || b.length < 8) return "";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b.toString("latin1", 1, 4) === "PNG") return "image/png";
  return b.toString("latin1", 0, 5) === "%PDF-" ? "application/pdf" : "";
};

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const wrap = (what, fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ message: e.message });
      console.error(`compdocs ${what}:`, e);
      const missing = ["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(e.code);
      res.status(500).json({ message: missing ? "The tables are not ready. Run comp_docs.sql first." : "Something went wrong on the server. Please try again." });
    }
  };
  const tx = async (fn) => {
    const c = await db.getConnection();
    try { await c.beginTransaction(); const r = await fn(c); await c.commit(); return r; }
    catch (e) { await c.rollback().catch(() => {}); throw e; } finally { c.release(); }
  };

  router.get("/compdocs/list", wrap("list", async (req, res) => {
    const [[types], [vehicles], [docs], [files], company] = await Promise.all([
      db.query("SELECT DOC_TYPE AS code, DOC_NAME AS name, APPLIES_TO AS grp, REMIND_DAYS AS remind FROM doc_type_mst WHERE APPLIES_TO IN (?) AND DOC_TYPE NOT IN (?) ORDER BY DOC_NAME", [GROUPS, NOT_HERE]),
      db.query("SELECT VEH_CODE AS code, VEH_TYPE AS type, PLATE_NO AS plate, IFNULL(MAKE_MODEL, '') AS model, IFNULL(USED_BY, '') AS usedBy, IFNULL(FA_CODE, '') AS faCode, ACTIVE AS active, IFNULL(REMARKS, '') AS remarks FROM comp_vehicle ORDER BY VEH_CODE"),
      db.query(`SELECT DOC_ID AS id, DOC_TYPE AS type, IFNULL(DOC_NO, '') AS no, IFNULL(DESCRIPTION, '') AS descr, IFNULL(AUTHORITY, '') AS authority, DATE_FORMAT(ISSUE_DT, '%Y-%m-%d') AS issue,
        DATE_FORMAT(EXPIRY_DT, '%Y-%m-%d') AS expiry, STATUS AS status, IFNULL(REMARKS, '') AS remarks, IFNULL(VEH_CODE, '') AS veh, REMIND_DAYS AS remind, IFNULL(RESPONSIBLE, '') AS responsible,
        RENEW_COST AS cost, IFNULL(PV_NO, '') AS pvNo, PREV_ID AS prevId, REV AS rev FROM comp_docs WHERE STATUS IN ('A', 'R') ORDER BY EXPIRY_DT, DOC_ID`),
      db.query("SELECT srno_row_id AS id, DOC_ID AS docId, FILE_NAME AS name, MIME AS mime FROM comp_doc_files ORDER BY srno_row_id"),
      db.query("SELECT NAME FROM company LIMIT 1").then(([r]) => s(r[0]?.NAME)).catch(() => ""),
    ]);
    const known = new Set(types.map((t) => t.code)), fileOf = new Map();
    files.forEach((f) => fileOf.set(f.docId, [...(fileOf.get(f.docId) || []), { id: f.id, name: f.name, mime: f.mime }]));
    res.json({ today: todayIso(), company, types, vehicles,
      docs: docs.filter((d) => known.has(d.type)).map((d) => ({ ...d, cost: d.cost === null ? null : Number(d.cost), files: fileOf.get(d.id) || [] })) });
  }));

  // body: { id (edit) | renewOf (renew), rev, type, veh, no, descr, authority, issue, expiry, remind, responsible, cost, pvNo, remarks }
  router.post("/compdocs/save", wrap("save", async (req, res) => {
    const b = req.body || {}, user = who(req), editId = id(b.id), renewOf = editId ? 0 : id(b.renewOf), type = s(b.type);
    const issue = s(b.issue) || null, expiry = s(b.expiry), costText = s(b.cost).replace(/,/g, "");
    if (!expiry) throw new UserError("Enter the expiry date");
    if (!validDate(expiry) || (issue && !validDate(issue))) throw new UserError("The date is not valid");
    if (issue && issue >= expiry) throw new UserError("The expiry date must be after the valid from date");
    if (costText && !/^\d{1,12}(\.\d{1,2})?$/.test(costText)) throw new UserError("The renewal cost is not valid");
    const f = { DOC_NO: text(b.no, 40, "the number"), DESCRIPTION: text(b.descr, 120, "the description"), AUTHORITY: text(b.authority, 80, "issued by"), ISSUE_DT: issue, EXPIRY_DT: expiry,
      REMARKS: text(b.remarks, 200, "the remarks"), REMIND_DAYS: days(b.remind, "Reminder days"), RESPONSIBLE: text(b.responsible, 40, "responsible"),
      RENEW_COST: costText ? Number(costText) : null, PV_NO: text(b.pvNo, 20, "the voucher number") };
    const newId = await tx(async (c) => {
      const [[t]] = await c.query("SELECT DOC_TYPE, DOC_NAME, APPLIES_TO FROM doc_type_mst WHERE DOC_TYPE = ?", [type]);
      if (!t || !GROUPS.includes(t.APPLIES_TO) || NOT_HERE.includes(t.DOC_TYPE)) throw new UserError("Select the document type");
      let veh = null;
      if (t.APPLIES_TO === "V") {
        const [[v]] = await c.query("SELECT VEH_CODE FROM comp_vehicle WHERE VEH_CODE = ? FOR UPDATE", [s(b.veh)]);   // the lock keeps two users from adding the same one
        if (!v) throw new UserError("Select the vehicle");
        veh = v.VEH_CODE;
      }
      const oldId = editId || renewOf;
      let old = null;
      if (oldId) {
        [[old]] = await c.query("SELECT DOC_ID, DOC_TYPE, STATUS, REV, VEH_CODE, PREV_ID, DATE_FORMAT(EXPIRY_DT, '%Y-%m-%d') AS EXP FROM comp_docs WHERE DOC_ID = ? FOR UPDATE", [oldId]);
        if (!old) throw new UserError("This document is not found", 404);
        if (old.STATUS !== "A") throw new UserError("This document is already renewed or removed. Open the list again.", 409);
        if (old.REV !== Number(b.rev)) throw new UserError("Another user has changed this document. Open it again.", 409);
        if (renewOf && (old.DOC_TYPE !== t.DOC_TYPE || s(old.VEH_CODE) !== s(veh))) throw new UserError("A renewal must keep the same document type and vehicle");
        if (renewOf && expiry <= old.EXP) throw new UserError("The new expiry date must be after the old one");
        if (editId && old.PREV_ID) {
          const [[p]] = await c.query("SELECT DATE_FORMAT(EXPIRY_DT, '%Y-%m-%d') AS EXP FROM comp_docs WHERE DOC_ID = ?", [old.PREV_ID]);
          if (p && expiry <= p.EXP) throw new UserError("The expiry date must be after that of the earlier period");
        }
      }
      if (veh) {
        const [same] = await c.query("SELECT DOC_ID FROM comp_docs WHERE STATUS = 'A' AND DOC_TYPE = ? AND VEH_CODE = ? AND DOC_ID <> ? FOR UPDATE", [t.DOC_TYPE, veh, oldId]);
        if (same.length) throw new UserError(`${veh} already has a ${t.DOC_NAME}. Use Renew on that one.`, 409);
      }
      const row = { DOC_TYPE: t.DOC_TYPE, VEH_CODE: veh, ...f };
      if (editId) {
        await c.query("UPDATE comp_docs SET ?, REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE DOC_ID = ?", [row, user, editId]);
        return editId;
      }
      if (renewOf) await c.query("UPDATE comp_docs SET STATUS = 'R', REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE DOC_ID = ?", [user, renewOf]);
      const [r] = await c.query("INSERT INTO comp_docs SET ?", [{ ...row, STATUS: "A", PREV_ID: renewOf || null, CREATED_BY: user }]);
      return r.insertId;
    });
    res.json({ id: newId });
  }));

  router.post("/compdocs/remove", wrap("remove", async (req, res) => {
    const b = req.body || {}, user = who(req);
    await tx(async (c) => {
      const [[d]] = await c.query("SELECT STATUS, REV, PREV_ID FROM comp_docs WHERE DOC_ID = ? FOR UPDATE", [id(b.id)]);
      if (!d) throw new UserError("This document is not found", 404);
      if (d.STATUS !== "A" || d.REV !== Number(b.rev)) throw new UserError("Another user has changed this document. Open the list again.", 409);
      await c.query("UPDATE comp_docs SET STATUS = 'C', REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE DOC_ID = ?", [user, id(b.id)]);
      if (d.PREV_ID) await c.query("UPDATE comp_docs SET STATUS = 'A', REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE DOC_ID = ? AND STATUS = 'R'", [user, d.PREV_ID]);
    });
    res.json({ ok: true });
  }));

  router.post("/compdocs/type", wrap("type", async (req, res) => {
    const b = req.body || {}, code = s(b.code).toUpperCase(), name = text(b.name, 60, "the document name", true), remind = days(b.remind, "Reminder days");
    if (remind === null) throw new UserError("Enter the reminder days");
    const [[old]] = await db.query("SELECT APPLIES_TO FROM doc_type_mst WHERE DOC_TYPE = ?", [code]);
    if (b.isNew) {
      if (!/^[A-Z0-9]{2,10}$/.test(code)) throw new UserError("The code must be 2 to 10 letters or digits");
      if (old) throw new UserError(`The code ${code} is already used`, 409);
      if (!GROUPS.includes(b.grp)) throw new UserError("Select the group");
      await db.query("INSERT INTO doc_type_mst (DOC_TYPE, DOC_NAME, APPLIES_TO, REMIND_DAYS) VALUES (?, ?, ?, ?)", [code, name, b.grp, remind]);
    } else {
      if (!old || !GROUPS.includes(old.APPLIES_TO)) throw new UserError("This document type is not found", 404);
      await db.query("UPDATE doc_type_mst SET DOC_NAME = ?, REMIND_DAYS = ? WHERE DOC_TYPE = ?", [name, remind, code]);
    }
    res.json({ ok: true });
  }));

  router.post("/compdocs/vehicle", wrap("vehicle", async (req, res) => {
    const b = req.body || {}, code = s(b.code).toUpperCase(), user = who(req);
    if (!/^[A-Z0-9][A-Z0-9-]{0,9}$/.test(code)) throw new UserError("The vehicle code can have up to 10 letters, digits or hyphens");
    const f = { VEH_TYPE: text(b.type, 30, "the vehicle type", true), PLATE_NO: text(b.plate, 30, "the plate number", true), MAKE_MODEL: text(b.model, 60, "make and model"),
      USED_BY: text(b.usedBy, 60, "used by"), FA_CODE: text(b.faCode, 20, "the fixed asset code"), ACTIVE: b.active === "N" ? "N" : "Y", REMARKS: text(b.remarks, 200, "the remarks") };
    if (b.isNew) {
      try { await db.query("INSERT INTO comp_vehicle SET ?", [{ VEH_CODE: code, ...f, CREATED_BY: user }]); }
      catch (e) { if (e.code === "ER_DUP_ENTRY") throw new UserError(`The vehicle code ${code} is already used`, 409); throw e; }
    } else {
      const [r] = await db.query("UPDATE comp_vehicle SET ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE VEH_CODE = ?", [f, user, code]);
      if (!r.affectedRows) throw new UserError("This vehicle is not found", 404);
    }
    res.json({ ok: true });
  }));

  // ── scans: kept in the database, so the backup and the replica carry them too ──
  router.post("/compdocs/file/:docId", express.raw({ type: () => true, limit: `${MAX_MB}mb` }), wrap("file save", async (req, res) => {
    const doc = id(req.params.docId), mime = kindOf(req.body), name = s(req.query.name).slice(-200) || "Scan";
    if (!mime) throw new UserError("Only PDF, JPG and PNG files can be uploaded");
    const fid = await tx(async (c) => {
      const [[d]] = await c.query("SELECT STATUS FROM comp_docs WHERE DOC_ID = ? FOR UPDATE", [doc]);
      if (!d || d.STATUS === "C") throw new UserError("This document is not found", 404);
      const [[n]] = await c.query("SELECT COUNT(*) AS n FROM comp_doc_files WHERE DOC_ID = ?", [doc]);
      if (n.n >= MAX_FILES) throw new UserError(`Only ${MAX_FILES} files can be kept for a document`);
      const [r] = await c.query("INSERT INTO comp_doc_files (DOC_ID, FILE_NAME, MIME, DATA, CREATED_BY) VALUES (?, ?, ?, ?, ?)", [doc, name, mime, req.body, who(req)]);
      return r.insertId;
    });
    res.json({ id: fid });
  }));
  router.get("/compdocs/file/:id", wrap("file", async (req, res) => {
    const [[f]] = await db.query("SELECT MIME, DATA FROM comp_doc_files WHERE srno_row_id = ?", [id(req.params.id)]);
    if (!f) throw new UserError("The file is not found", 404);
    res.set({ "Content-Type": f.MIME, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" }).send(f.DATA);
  }));
  router.post("/compdocs/file-delete/:id", wrap("file delete", async (req, res) => {
    await db.query("DELETE FROM comp_doc_files WHERE srno_row_id = ?", [id(req.params.id)]);
    res.json({ ok: true });
  }));

  // a file over the size limit stops in express.raw, before the route above
  router.use("/compdocs", (err, req, res, next) => {
    if (err?.type === "entity.too.large") return res.status(413).json({ message: `The file is larger than ${MAX_MB} MB` });
    next(err);
  });
  return router;
};
