// routes/vehMstRoutes.js — Vehicle Master: vehicles with registration, insurance, ADNOC card, Salik tag and other documents   21-Dec-2026
//
//   GET  /api/vehmst/list      vehicles, their documents (current and earlier periods), scans, types, company name
//   POST /api/vehmst/save      the vehicle and its changed documents, in one transaction
//   POST /api/vehmst/delete    { code }  only a vehicle that has no documents
//
// The documents are rows of comp_docs with VEH_CODE set and a type with APPLIES_TO = 'V', so the
// scans use /api/compdocs/file... and the history (PREV_ID, STATUS R) works as for company documents.
//
// HayatDb.js:
//   app.use("/api", authMiddleware, require("./routes/vehMstRoutes")(connection));
const express = require("express");

const SLOTS = ["VEHREG", "VEHINS", "ADNOC", "SALIK"];   // one current document of each per vehicle
const OTHER = "VEHOTH";                                // typed name, any number per vehicle

class UserError extends Error { constructor(m, code = 400) { super(m); this.status = code; } }
const s = (v) => (v === null || v === undefined ? "" : String(v).trim());
const int = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0; };
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
const who = (req) => s(req.user?.username || req.user?.user_name || req.user?.USER_NAME).slice(0, 30) || null;
const validDate = (d) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false; const x = new Date(`${d}T00:00:00Z`); return !isNaN(x) && x.toISOString().slice(0, 10) === d && d >= "1990-01-01" && d <= "2099-12-31"; };
const text = (v, max, name, must) => {
  const t = s(v);
  if (must && !t) throw new UserError(`Enter ${name}`);
  if (t.length > max) throw new UserError(`${name[0].toUpperCase()}${name.slice(1)} can have only ${max} characters`);
  return t || null;
};
const days = (v, name) => { const t = s(v); if (!t) return null; if (!/^\d{1,3}$/.test(t)) throw new UserError(`${name} must be 0 to 999`); return Number(t); };
const amount = (v, name) => { const t = s(v).replace(/,/g, ""); if (!t) return null; if (!/^\d{1,12}(\.\d{1,2})?$/.test(t)) throw new UserError(`${name} is not valid`); return Number(t); };

module.exports = function (connection) {
  const router = express.Router();
  const db = connection.promise();
  const wrap = (what, fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ message: e.message });
      console.error(`vehmst ${what}:`, e);
      const missing = ["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(e.code);
      res.status(500).json({ message: missing ? "The tables are not ready. Run veh_mst.sql first." : "Something went wrong on the server. Please try again." });
    }
  };
  const tx = async (fn) => {
    const c = await db.getConnection();
    try { await c.beginTransaction(); const r = await fn(c); await c.commit(); return r; }
    catch (e) { await c.rollback().catch(() => {}); throw e; } finally { c.release(); }
  };

  router.get("/vehmst/list", wrap("list", async (req, res) => {
    const [[types], [vehicles], [docs], [files], company] = await Promise.all([
      db.query("SELECT DOC_TYPE AS code, DOC_NAME AS name, REMIND_DAYS AS remind FROM doc_type_mst WHERE APPLIES_TO = 'V' ORDER BY DOC_NAME"),
      db.query(`SELECT VEH_CODE AS code, VEH_TYPE AS type, PLATE_NO AS plate, IFNULL(PLATE_EMIRATE, '') AS emirate, IFNULL(MAKE_MODEL, '') AS model, MAKE_YEAR AS year,
        IFNULL(COLOUR, '') AS colour, IFNULL(CHASSIS_NO, '') AS chassis, IFNULL(USED_BY, '') AS usedBy, IFNULL(FA_CODE, '') AS faCode, ACTIVE AS active, IFNULL(REMARKS, '') AS remarks
        FROM comp_vehicle ORDER BY VEH_CODE`),
      db.query(`SELECT d.DOC_ID AS id, d.DOC_TYPE AS type, IFNULL(d.DOC_NO, '') AS no, IFNULL(d.DESCRIPTION, '') AS descr, IFNULL(d.AUTHORITY, '') AS authority,
        DATE_FORMAT(d.ISSUE_DT, '%Y-%m-%d') AS issue, DATE_FORMAT(d.EXPIRY_DT, '%Y-%m-%d') AS expiry, d.STATUS AS status, IFNULL(d.REMARKS, '') AS remarks,
        d.VEH_CODE AS veh, d.REMIND_DAYS AS remind, d.RENEW_COST AS cost, d.AMOUNT AS amount, IFNULL(d.PV_NO, '') AS pvNo, d.PREV_ID AS prevId, d.REV AS rev
        FROM comp_docs d JOIN doc_type_mst t ON t.DOC_TYPE = d.DOC_TYPE AND t.APPLIES_TO = 'V'
        WHERE d.STATUS IN ('A', 'R') AND d.VEH_CODE IS NOT NULL ORDER BY d.EXPIRY_DT, d.DOC_ID`),
      db.query(`SELECT f.srno_row_id AS id, f.DOC_ID AS docId, f.FILE_NAME AS name, f.MIME AS mime
        FROM comp_doc_files f JOIN comp_docs d ON d.DOC_ID = f.DOC_ID WHERE d.VEH_CODE IS NOT NULL ORDER BY f.srno_row_id`),
      db.query("SELECT NAME FROM company LIMIT 1").then(([r]) => s(r[0]?.NAME)).catch(() => ""),
    ]);
    const fileOf = new Map();
    files.forEach((f) => fileOf.set(f.docId, [...(fileOf.get(f.docId) || []), { id: f.id, name: f.name, mime: f.mime }]));
    res.json({
      today: todayIso(), company, types, vehicles,
      docs: docs.map((d) => ({ ...d, cost: d.cost === null ? null : Number(d.cost), amount: d.amount === null ? null : Number(d.amount), files: fileOf.get(d.id) || [] })),
    });
  }));

  // body: { isNew, vehicle: { code, type, plate, emirate, model, year, colour, chassis, usedBy, faCode, active, remarks },
  //         docs: [{ key, type, id (edit) | renewOf (renew) | neither (new), rev, no, authority, descr, issue, expiry, remind, cost, amount, pvNo, remarks }],
  //         drop: [{ id, rev }] }          → { ids: { key: DOC_ID } }, used to send the scans held on screen
  router.post("/vehmst/save", wrap("save", async (req, res) => {
    const b = req.body || {}, v = b.vehicle || {}, user = who(req), code = s(v.code).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]{0,9}$/.test(code)) throw new UserError("The vehicle code can have up to 10 letters, digits or hyphens");
    const yearText = s(v.year);
    if (yearText && !/^(19[5-9]\d|20\d\d)$/.test(yearText)) throw new UserError("The year is not valid");
    const veh = {
      VEH_TYPE: text(v.type, 30, "the vehicle type", true), PLATE_NO: text(v.plate, 30, "the plate number", true), PLATE_EMIRATE: text(v.emirate, 20, "the plate emirate"),
      MAKE_MODEL: text(v.model, 60, "make and model"), MAKE_YEAR: yearText ? Number(yearText) : null, COLOUR: text(v.colour, 20, "the colour"),
      CHASSIS_NO: text(v.chassis, 30, "the chassis number"), USED_BY: text(v.usedBy, 60, "used by"), FA_CODE: text(v.faCode, 20, "the fixed asset code"),
      ACTIVE: v.active === "N" ? "N" : "Y", REMARKS: text(v.remarks, 200, "the remarks"),
    };
    const responsible = veh.USED_BY ? veh.USED_BY.slice(0, 40) : null;

    // check every document before anything is written
    const list = (Array.isArray(b.docs) ? b.docs : []).map((d) => {
      const type = s(d.type), issue = s(d.issue) || null, expiry = s(d.expiry), label = type === OTHER ? s(d.descr) || "the other document" : type;
      if (!expiry) throw new UserError(`Enter the expiry date of ${label}`);
      if (!validDate(expiry) || (issue && !validDate(issue))) throw new UserError(`A date of ${label} is not valid`);
      if (issue && issue >= expiry) throw new UserError(`The expiry date of ${label} must be after its start date`);
      return {
        key: s(d.key), type, editId: int(d.id), renewOf: int(d.id) ? 0 : int(d.renewOf), rev: Number(d.rev),
        f: {
          DOC_NO: text(d.no, 40, "the number"), AUTHORITY: text(d.authority, 80, "issued by"), ISSUE_DT: issue, EXPIRY_DT: expiry,
          DESCRIPTION: text(d.descr, 120, type === OTHER ? "the document name" : "the description", type === OTHER),
          REMIND_DAYS: days(d.remind, "Reminder days"), RENEW_COST: amount(d.cost, "The cost"), AMOUNT: amount(d.amount, "The amount"),
          PV_NO: text(d.pvNo, 20, "the voucher number"), REMARKS: text(d.remarks, 200, "the remarks"), RESPONSIBLE: responsible,
        },
      };
    });
    const drop = (Array.isArray(b.drop) ? b.drop : []).map((d) => ({ id: int(d.id), rev: Number(d.rev) })).filter((d) => d.id);

    const ids = await tx(async (c) => {
      if (b.isNew) {
        try { await c.query("INSERT INTO comp_vehicle SET ?", [{ VEH_CODE: code, ...veh, CREATED_BY: user }]); }
        catch (e) { if (e.code === "ER_DUP_ENTRY") throw new UserError(`The vehicle code ${code} is already used`, 409); throw e; }
      } else {
        const [r] = await c.query("UPDATE comp_vehicle SET ?, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE VEH_CODE = ?", [veh, user, code]);
        if (!r.affectedRows) throw new UserError("This vehicle is not found", 404);
      }
      const [typeRows] = await c.query("SELECT DOC_TYPE, DOC_NAME FROM doc_type_mst WHERE APPLIES_TO = 'V'");
      const typeName = new Map(typeRows.map((t) => [t.DOC_TYPE, t.DOC_NAME]));

      // removed periods: the one before becomes current again, as in Company Documents
      for (const d of drop) {
        const [[o]] = await c.query("SELECT STATUS, REV, PREV_ID, VEH_CODE FROM comp_docs WHERE DOC_ID = ? FOR UPDATE", [d.id]);
        if (!o || o.VEH_CODE !== code) throw new UserError("A document to remove is not found. Open the vehicle again.", 404);
        if (o.STATUS !== "A" || o.REV !== d.rev) throw new UserError("Another user has changed this vehicle's documents. Open it again.", 409);
        await c.query("UPDATE comp_docs SET STATUS = 'C', REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE DOC_ID = ?", [user, d.id]);
        if (o.PREV_ID) await c.query("UPDATE comp_docs SET STATUS = 'A', REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE DOC_ID = ? AND STATUS = 'R'", [user, o.PREV_ID]);
      }

      const out = {};
      for (const d of list) {
        const name = typeName.get(d.type);
        if (!name) throw new UserError("A document type is not set up. Run veh_mst.sql first.");
        const oldId = d.editId || d.renewOf;
        if (oldId) {
          const [[o]] = await c.query("SELECT DOC_TYPE, STATUS, REV, VEH_CODE, PREV_ID, DATE_FORMAT(EXPIRY_DT, '%Y-%m-%d') AS EXP FROM comp_docs WHERE DOC_ID = ? FOR UPDATE", [oldId]);
          if (!o || o.VEH_CODE !== code) throw new UserError(`${name} is not found. Open the vehicle again.`, 404);
          if (o.STATUS !== "A") throw new UserError(`${name} is already renewed or removed. Open the vehicle again.`, 409);
          if (o.REV !== d.rev) throw new UserError(`Another user has changed ${name}. Open the vehicle again.`, 409);
          if (o.DOC_TYPE !== d.type) throw new UserError(`${name} cannot change its type`);
          if (d.renewOf && d.f.EXPIRY_DT <= o.EXP) throw new UserError(`The new expiry date of ${name} must be after the old one`);
          if (d.editId && o.PREV_ID) {
            const [[p]] = await c.query("SELECT DATE_FORMAT(EXPIRY_DT, '%Y-%m-%d') AS EXP FROM comp_docs WHERE DOC_ID = ?", [o.PREV_ID]);
            if (p && d.f.EXPIRY_DT <= p.EXP) throw new UserError(`The expiry date of ${name} must be after that of its earlier period`);
          }
        }
        if (SLOTS.includes(d.type)) {
          const [same] = await c.query("SELECT DOC_ID FROM comp_docs WHERE STATUS = 'A' AND DOC_TYPE = ? AND VEH_CODE = ? AND DOC_ID <> ? FOR UPDATE", [d.type, code, oldId]);
          if (same.length) throw new UserError(`${code} already has a ${name}. Use Renew on it.`, 409);
        }
        const row = { DOC_TYPE: d.type, VEH_CODE: code, ...d.f };
        if (d.editId) {
          await c.query("UPDATE comp_docs SET ?, REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE DOC_ID = ?", [row, user, d.editId]);
          out[d.key] = d.editId;
          continue;
        }
        if (d.renewOf) await c.query("UPDATE comp_docs SET STATUS = 'R', REV = REV + 1, LAST_EDITED_BY = ?, LAST_EDITED_ON = NOW() WHERE DOC_ID = ?", [user, d.renewOf]);
        const [r] = await c.query("INSERT INTO comp_docs SET ?", [{ ...row, STATUS: "A", PREV_ID: d.renewOf || null, CREATED_BY: user }]);
        out[d.key] = r.insertId;
      }
      // the person using the vehicle is the one responsible for its papers
      await c.query("UPDATE comp_docs SET RESPONSIBLE = ? WHERE VEH_CODE = ? AND STATUS = 'A' AND NOT (RESPONSIBLE <=> ?)", [responsible, code, responsible]);
      return out;
    });
    res.json({ ids });
  }));

  router.post("/vehmst/delete", wrap("delete", async (req, res) => {
    const code = s(req.body?.code).toUpperCase();
    await tx(async (c) => {
      const [[n]] = await c.query("SELECT COUNT(*) AS n FROM comp_docs WHERE VEH_CODE = ? AND STATUS <> 'C'", [code]);
      if (n.n) throw new UserError("This vehicle has documents, so it is kept for its history. Untick In use instead.", 409);
      const [r] = await c.query("DELETE FROM comp_vehicle WHERE VEH_CODE = ?", [code]);
      if (!r.affectedRows) throw new UserError("This vehicle is not found", 404);
    });
    res.json({ ok: true });
  }));

  return router;
};
