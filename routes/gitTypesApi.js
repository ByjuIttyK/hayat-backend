// routes/gitTypesApi.js
// Landed Cost Exp master (git_types) — ADD / EDIT / DELETE
// Register in HayatDb.js:
//   const gitTypesApi = require("./routes/gitTypesApi");
//   app.use("/api", gitTypesApi(connection));

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();

  const q = (sql, params = []) =>
    new Promise((resolve, reject) => {
      connection.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
    });

  // Expense accounts allowed for landed cost: acc_mst rows whose REPORT_LN
  // belongs to primary group '04' in rpln_mst
  const LOV_SQL = `
    SELECT a.ACC_HEAD, a.ACC_CODE
      FROM acc_mst a
     WHERE a.REPORT_LN IN (SELECT r.REPORT_LN FROM rpln_mst r WHERE r.PRIMARY_GROUP = '04')`;

  // Tables that use git_types.TYPE_CODE — add them here so a used code
  // cannot be deleted. Example: { table: "srvfp_exp", col: "TYPE_CODE", label: "SRV Foreign" }
  const USAGE_CHECKS = [];

  const isValidAcc = async (accCode) => {
    const rows = await q(`${LOV_SQL} AND a.ACC_CODE = ?`, [accCode]);
    return rows.length > 0;
  };

  // ---------- List ----------
  router.get("/git-types", async (req, res) => {
    try {
      const rows = await q(
        `SELECT g.id, g.TYPE_CODE, g.TYPE_DES, g.ACC_CODE, a.ACC_HEAD
           FROM git_types g
           LEFT JOIN acc_mst a ON a.ACC_CODE = g.ACC_CODE
          ORDER BY g.TYPE_CODE`
      );
      res.json(rows);
    } catch (err) {
      console.error("git-types list:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ---------- Account LOV ----------
  router.get("/git-types/acc-lov", async (req, res) => {
    try {
      const rows = await q(`${LOV_SQL} ORDER BY a.ACC_HEAD`);
      res.json(rows);
    } catch (err) {
      console.error("git-types acc-lov:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ---------- Add ----------
  router.post("/git-types", async (req, res) => {
    try {
      const TYPE_CODE = String(req.body.TYPE_CODE || "").trim().toUpperCase();
      const TYPE_DES = String(req.body.TYPE_DES || "").trim().toUpperCase();
      const ACC_CODE = String(req.body.ACC_CODE || "").trim();

      if (!TYPE_CODE || TYPE_CODE.length > 2) return res.status(400).json({ error: "Type Code is required (max 2 chars)" });
      if (!TYPE_DES) return res.status(400).json({ error: "Description is required" });
      if (TYPE_DES.length > 30) return res.status(400).json({ error: "Description max 30 chars" });
      if (!ACC_CODE) return res.status(400).json({ error: "Expense A/c is required" });
      if (!(await isValidAcc(ACC_CODE))) return res.status(400).json({ error: `A/c ${ACC_CODE} is not an expense account (group 04)` });

      const dup = await q(`SELECT id FROM git_types WHERE TYPE_CODE = ?`, [TYPE_CODE]);
      if (dup.length) return res.status(409).json({ error: `Type Code ${TYPE_CODE} already exists` });

      const r = await q(`INSERT INTO git_types (TYPE_CODE, TYPE_DES, ACC_CODE) VALUES (?, ?, ?)`, [TYPE_CODE, TYPE_DES, ACC_CODE]);
      res.json({ success: true, id: r.insertId });
    } catch (err) {
      console.error("git-types add:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ---------- Edit (Type Code is not changed) ----------
  router.put("/git-types/:id", async (req, res) => {
    try {
      const id = Number(req.params.id);
      const TYPE_DES = String(req.body.TYPE_DES || "").trim().toUpperCase();
      const ACC_CODE = String(req.body.ACC_CODE || "").trim();

      if (!id) return res.status(400).json({ error: "Invalid id" });
      if (!TYPE_DES) return res.status(400).json({ error: "Description is required" });
      if (TYPE_DES.length > 30) return res.status(400).json({ error: "Description max 30 chars" });
      if (!ACC_CODE) return res.status(400).json({ error: "Expense A/c is required" });
      if (!(await isValidAcc(ACC_CODE))) return res.status(400).json({ error: `A/c ${ACC_CODE} is not an expense account (group 04)` });

      const r = await q(`UPDATE git_types SET TYPE_DES = ?, ACC_CODE = ? WHERE id = ?`, [TYPE_DES, ACC_CODE, id]);
      if (!r.affectedRows) return res.status(404).json({ error: "Record not found" });
      res.json({ success: true });
    } catch (err) {
      console.error("git-types edit:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ---------- Delete ----------
  router.delete("/git-types/:id", async (req, res) => {
    try {
      const id = Number(req.params.id);
      const rows = await q(`SELECT TYPE_CODE FROM git_types WHERE id = ?`, [id]);
      if (!rows.length) return res.status(404).json({ error: "Record not found" });
      const code = rows[0].TYPE_CODE;

      for (const u of USAGE_CHECKS) {
        const used = await q(`SELECT 1 FROM ${u.table} WHERE ${u.col} = ? LIMIT 1`, [code]);
        if (used.length) return res.status(409).json({ error: `Type ${code} is used in ${u.label}; cannot delete` });
      }

      await q(`DELETE FROM git_types WHERE id = ?`, [id]);
      res.json({ success: true });
    } catch (err) {
      console.error("git-types delete:", err);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
