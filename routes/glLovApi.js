// routes/glLovApi.js — GL code lookup from gl_mst, filtered by report line
// Register in HayatDb.js:
//   const glLovApi = require("./routes/glLovApi");
//   app.use("/api", glLovApi(connection));
//
// GET /api/gl-lov?rl=506&exact=Y   → GL codes of report line 506
// GET /api/gl-lov?rl=5&exact=N     → GL codes of report lines starting with 5
// GET /api/gl-lov                  → all GL codes

const express = require("express");

module.exports = function (connection) {
  const router = express.Router();

  router.get("/gl-lov", (req, res) => {
    const rl = String(req.query.rl || "").trim().toUpperCase();
    const exact = String(req.query.exact || "N").toUpperCase() === "Y";

    let sql = `SELECT GL_CODE, GL_HEAD, REPORT_LN FROM gl_mst`;
    const params = [];
    if (rl) {
      if (exact) {
        sql += ` WHERE REPORT_LN = ?`;
        params.push(rl);
      } else {
        sql += ` WHERE REPORT_LN LIKE ?`;
        params.push(`${rl}%`);
      }
    }
    sql += ` ORDER BY REPORT_LN, GL_CODE`;

    connection.query(sql, params, (err, rows) => {
      if (err) {
        console.error("gl-lov:", err);
        return res.status(500).json({ error: err.message });
      }
      res.json(rows);
    });
  });

  return router;
};
