// routes/empFilesApi.js — employee photo and "Other Documents" (table emp_files)
// FILE_KIND: 'P' photo (one per employee), 'O' other document (any number)
// The Visa / Passport ... scans stay in emp_doc_files (empDocFilesApi.js). Same folder on disk: uploads/emp_docs/<emp code>/
//
//   GET    /api/emp-files/:emp              → { photo, others: [...] }
//   POST   /api/emp-files/:emp/photo        → set / replace the photo      (form field "file")
//   POST   /api/emp-files/:emp/other        → add a document               (form fields "file", "title", "remarks")
//   POST   /api/emp-files/:emp/:id/file     → replace the file of a document line
//   PUT    /api/emp-files/:emp/:id          → change description / remarks { title, remarks }
//   GET    /api/emp-files/:emp/:id/file     → the file itself
//   DELETE /api/emp-files/:emp/:id          → remove one file
//   DELETE /api/emp-files/:emp              → after the employee is deleted: remove everything kept for that code
//
// HayatDb.js:
//   const empFilesApi = require("./routes/empFilesApi");
//   app.use("/api", empFilesApi(connection));
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");

const ROOT = path.resolve(process.env.EMP_DOC_DIR || path.join(__dirname, "..", "uploads", "emp_docs"));
const IMG = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" };
const DOC = {
  ...IMG, ".pdf": "application/pdf",
  ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const safe = (s) => String(s || "").trim().replace(/[^A-Za-z0-9_-]/g, "");
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

module.exports = function (connection) {
  const router = express.Router();
  const q = (sql, params = []) => new Promise((ok, no) => connection.query(sql, params, (e, r) => (e ? no(e) : ok(r))));
  const COLS = "SRNO_ROW_ID, FILE_KIND, TITLE, REMARKS, FILE_NAME, MIME_TYPE, FILE_SIZE, UPLOADED_BY, UPLOADED_ON";

  const dirOf = (emp) => {
    const e = safe(emp);
    if (!e) throw new Error("Employee code is required");
    return path.join(ROOT, e);
  };
  const diskPath = (emp, stored) => path.join(dirOf(emp), path.basename(String(stored)));
  const unlink = (emp, stored) => { try { fs.unlinkSync(diskPath(emp, stored)); } catch { /* already gone */ } };
  const fail = (res, what, e) => { console.error(`emp-files ${what}:`, e); res.status(500).json({ error: e.sqlMessage || e.message }); };

  router.get("/emp-files/:emp", async (req, res) => {
    try {
      const rows = await q(`SELECT ${COLS} FROM emp_files WHERE EMP_CODE = ? ORDER BY SRNO_ROW_ID`, [req.params.emp]);
      res.json({ photo: rows.filter((r) => r.FILE_KIND === "P").pop() || null, others: rows.filter((r) => r.FILE_KIND === "O") });
    } catch (e) { fail(res, "list", e); }
  });

  const receive = (kind, allowed, typesText) => (req, res) => {
    upload.single("file")(req, res, async (mErr) => {
      if (mErr) return res.status(400).json({ error: mErr.code === "LIMIT_FILE_SIZE" ? "File is larger than 5 MB" : mErr.message });
      let stored = "";
      const emp = safe(req.params.emp);
      try {
        if (!req.file) return res.status(400).json({ error: "No file received" });
        const name = Buffer.from(req.file.originalname || "file", "latin1").toString("utf8");   // multer gives latin1
        const ext = path.extname(name).toLowerCase();
        if (!allowed[ext]) return res.status(400).json({ error: `Only ${typesText} files can be uploaded` });
        if (!(await q("SELECT 1 FROM emp_mst WHERE EMP_CODE = ? LIMIT 1", [emp])).length) return res.status(400).json({ error: "Save the employee first" });

        const line = kind === "R" ? (await q("SELECT * FROM emp_files WHERE SRNO_ROW_ID = ? AND EMP_CODE = ? AND FILE_KIND = 'O'", [req.params.id, emp]))[0] : null;
        if (kind === "R" && !line) return res.status(404).json({ error: "This line no longer exists" });
        const old = kind === "P" ? await q("SELECT SRNO_ROW_ID, STORED_NAME FROM emp_files WHERE EMP_CODE = ? AND FILE_KIND = 'P'", [emp]) : [];
        fs.mkdirSync(dirOf(emp), { recursive: true });
        stored = `${kind === "P" ? "PHOTO" : "OTHER"}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
        fs.writeFileSync(diskPath(emp, stored), req.file.buffer);

        if (line) {
          const u = req.user?.username || req.user?.user_name || req.user?.USER_NAME || null;
          await q("UPDATE emp_files SET FILE_NAME=?, STORED_NAME=?, MIME_TYPE=?, FILE_SIZE=?, UPLOADED_BY=?, UPLOADED_ON=NOW() WHERE SRNO_ROW_ID=?",
            [name.slice(-200), stored, allowed[ext], req.file.size, u && String(u).slice(0, 30), line.SRNO_ROW_ID]);
          unlink(emp, line.STORED_NAME);
          return res.json((await q(`SELECT ${COLS} FROM emp_files WHERE SRNO_ROW_ID = ?`, [line.SRNO_ROW_ID]))[0]);
        }
        const title = kind === "P" ? "Photo" : String(req.body.title || path.basename(name, path.extname(name))).trim().slice(0, 100);
        const user = req.user?.username || req.user?.user_name || req.user?.USER_NAME || null;
        const r = await q(
          `INSERT INTO emp_files (EMP_CODE, FILE_KIND, TITLE, REMARKS, FILE_NAME, STORED_NAME, MIME_TYPE, FILE_SIZE, UPLOADED_BY, UPLOADED_ON)
           VALUES (?,?,?,?,?,?,?,?,?,NOW())`,
          [emp, kind, title, String(req.body.remarks || "").trim().slice(0, 200) || null, name.slice(-200), stored, allowed[ext], req.file.size, user && String(user).slice(0, 30)]);
        // the new photo is in place: drop the old one
        for (const o of old) { await q("DELETE FROM emp_files WHERE SRNO_ROW_ID = ?", [o.SRNO_ROW_ID]); unlink(emp, o.STORED_NAME); }
        res.json((await q(`SELECT ${COLS} FROM emp_files WHERE SRNO_ROW_ID = ?`, [r.insertId]))[0]);
      } catch (e) {
        if (stored) {
          const kept = await q("SELECT 1 FROM emp_files WHERE STORED_NAME = ?", [stored]).catch(() => [1]);
          if (!kept.length) unlink(emp, stored);
        }
        fail(res, "upload", e);
      }
    });
  };
  router.post("/emp-files/:emp/photo", receive("P", IMG, "JPG or PNG"));
  router.post("/emp-files/:emp/other", receive("O", DOC, "PDF, JPG, PNG, Word or Excel"));
  router.post("/emp-files/:emp/:id/file", receive("R", DOC, "PDF, JPG, PNG, Word or Excel"));

  router.put("/emp-files/:emp/:id", async (req, res) => {
    try {
      const title = String(req.body?.title || "").trim().slice(0, 100);
      if (!title) return res.status(400).json({ error: "Enter the description" });
      const remarks = String(req.body?.remarks || "").trim().slice(0, 200) || null;
      const r = await q("UPDATE emp_files SET TITLE = ?, REMARKS = ? WHERE SRNO_ROW_ID = ? AND EMP_CODE = ? AND FILE_KIND = 'O'", [title, remarks, req.params.id, req.params.emp]);
      return r.affectedRows ? res.json({ ok: true }) : res.status(404).json({ error: "Document not found" });
    } catch (e) { fail(res, "rename", e); }
  });

  const one = async (req) => (await q("SELECT * FROM emp_files WHERE SRNO_ROW_ID = ? AND EMP_CODE = ?", [req.params.id, req.params.emp]))[0];

  router.get("/emp-files/:emp/:id/file", async (req, res) => {
    try {
      const f = await one(req);
      const p = f && diskPath(req.params.emp, f.STORED_NAME);
      if (!f || !fs.existsSync(p)) return res.status(404).json({ error: f ? "File is missing on the server" : "File not found" });
      res.setHeader("Content-Type", f.MIME_TYPE || "application/octet-stream");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      fs.createReadStream(p).on("error", (e) => { console.error("emp-files read:", e); res.destroy(); }).pipe(res);
    } catch (e) { fail(res, "open", e); }
  });

  router.delete("/emp-files/:emp/:id", async (req, res) => {
    try {
      const f = await one(req);
      if (!f) return res.status(404).json({ error: "File not found" });
      await q("DELETE FROM emp_files WHERE SRNO_ROW_ID = ?", [f.SRNO_ROW_ID]);
      unlink(req.params.emp, f.STORED_NAME);
      res.json({ ok: true });
    } catch (e) { fail(res, "delete", e); }
  });

  // Employee codes are MAX + 1, so a deleted code can be given out again: nothing of the old employee may stay under it.
  router.delete("/emp-files/:emp", async (req, res) => {
    try {
      const emp = safe(req.params.emp);
      if (!emp) return res.status(400).json({ error: "Employee code is required" });
      if ((await q("SELECT 1 FROM emp_mst WHERE EMP_CODE = ? LIMIT 1", [emp])).length) return res.status(409).json({ error: "The employee still exists" });
      await q("DELETE FROM emp_files WHERE EMP_CODE = ?", [emp]);
      await q("DELETE FROM emp_doc_files WHERE EMP_CODE = ?", [emp]).catch((e) => { if (e.code !== "ER_NO_SUCH_TABLE") throw e; });
      fs.rmSync(dirOf(emp), { recursive: true, force: true });
      res.json({ ok: true });
    } catch (e) { fail(res, "purge", e); }
  });

  return router;
};
