// routes/approvalRightsApi.js — who may approve which document
//
// Register in HayatDb.js, after accessRightsRoutes:
//   app.use("/api", require("./routes/approvalRightsApi")(connection));
//
// Rule: the admin role can always approve. Other users can approve a document only
// when they have a row in approval_rights (MODULE_CODE, USER_NAME = users.username).
// Maintained in Access Rights → Approvals tab.
//
// Endpoints
//   GET  /api/approval-rights/can/:module   any logged-in user → { canApprove, isAdmin, user }
//   GET  /api/approval-rights-modules       documents with approval + number of approvers   (read: as Access Rights)
//   GET  /api/approval-rights/:module       users with their approve right                  (read: as Access Rights)
//   POST /api/approval-rights/:module       { users:[username,...] } replaces the list       (admin only)
//
// Other routes use canApprove(db, req, module) from this file for the server-side check.

const express = require("express");
const authMiddleware = require("../middleware/authMiddleware");

/** Documents that go through approval. Add a row when another screen gets approval. */
const MODULES = [
  { code: "PRETNS", name: "Purchase Return [Non-Stock]", note: "Approving posts the A/c entry" },
  { code: "NGPRET", name: "Purchase Return [Non-Goods]" },
  { code: "PR1", name: "Purchase Requisition — check", note: "Purchase Manager: checks every requisition" },
  { code: "PR2", name: "Purchase Requisition — final approval", note: "General Manager: requisitions over AED 5,000" },
  { code: "CHQRET", name: "Returned Cheque (Received)" },
  { code: "YEAREND", name: "Year End JV" },
  { code: "JOBCLOSE", name: "Job Closing" },
];

const s = (v) => String(v ?? "").trim();
const userOf = (req) => s(req.user?.username).slice(0, 30);
const isAdmin = (req) => req.user?.role === "admin";

/** True when the logged-in user may approve documents of this module. */
async function canApprove(db, req, moduleCode) {
  if (isAdmin(req)) return true;
  const user = userOf(req);
  if (!user) return false;
  const [r] = await db.query(
    `SELECT 1 FROM approval_rights WHERE MODULE_CODE = ? AND USER_NAME = ? LIMIT 1`, [moduleCode, user]);
  return r.length > 0;
}

module.exports = function (connection) {
  const router = express.Router();
  const db = typeof connection.promise === "function" ? connection.promise() : connection;
  const known = (code) => MODULES.find((m) => m.code === s(code).toUpperCase());

  // same read rule as the Access Rights screen: admin, or View on User Access Rights / Utilities
  const canRead = async (req, res, next) => {
    try {
      if (isAdmin(req)) return next();
      const p = await authMiddleware.getPermissions(req.user.role, req.user.username);
      if (p?.useraccess?.can_view === "Y" || p?.utilities?.can_view === "Y") return next();
      return res.status(403).json({ message: "Access denied: Access Rights" });
    } catch (e) { return res.status(500).json({ message: e.message }); }
  };
  const adminOnly = (req, res, next) =>
    isAdmin(req) ? next() : res.status(403).json({ message: "Only admin can change approval rights." });

  router.get("/approval-rights/can/:module", async (req, res) => {
    try {
      const m = known(req.params.module);
      if (!m) return res.status(404).json({ message: `Unknown document ${req.params.module}` });
      res.json({ canApprove: await canApprove(db, req, m.code), isAdmin: isAdmin(req), user: userOf(req) });
    } catch (e) { console.error("approval-rights can", e); res.status(500).json({ message: e.message }); }
  });

  router.get("/approval-rights-modules", canRead, async (_req, res) => {
    try {
      const [cnt] = await db.query(
        `SELECT a.MODULE_CODE, COUNT(*) AS n
           FROM approval_rights a JOIN users u ON u.username = a.USER_NAME AND u.role <> 'admin'
          GROUP BY a.MODULE_CODE`);
      const by = new Map(cnt.map((r) => [r.MODULE_CODE, Number(r.n)]));
      res.json(MODULES.map((m) => ({ ...m, approvers: by.get(m.code) || 0 })));
    } catch (e) { console.error("approval-rights-modules", e); res.status(500).json({ message: e.message }); }
  });

  router.get("/approval-rights/:module", canRead, async (req, res) => {
    try {
      const m = known(req.params.module);
      if (!m) return res.status(404).json({ message: `Unknown document ${req.params.module}` });
      const [rows] = await db.query(
        `SELECT u.username, u.role, u.is_active,
                CASE WHEN u.role = 'admin' OR a.USER_NAME IS NOT NULL THEN 'Y' ELSE 'N' END AS can_approve
           FROM users u
           LEFT JOIN approval_rights a ON a.MODULE_CODE = ? AND a.USER_NAME = u.username
          ORDER BY (u.role = 'admin') DESC, u.username`, [m.code]);
      res.json(rows);
    } catch (e) { console.error("approval-rights list", e); res.status(500).json({ message: e.message }); }
  });

  router.post("/approval-rights/:module", adminOnly, async (req, res) => {
    const m = known(req.params.module);
    if (!m) return res.status(404).json({ message: `Unknown document ${req.params.module}` });
    const users = [...new Set((Array.isArray(req.body?.users) ? req.body.users : []).map(s).filter(Boolean))];
    let conn;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();
      await conn.query(`DELETE FROM approval_rights WHERE MODULE_CODE = ?`, [m.code]);
      if (users.length) {
        // only real, non-admin users (admin approves anyway)
        const [ok] = await conn.query(`SELECT username FROM users WHERE username IN (?) AND role <> 'admin'`, [users]);
        if (ok.length) {
          await conn.query(
            `INSERT INTO approval_rights (MODULE_CODE, USER_NAME, CREATED_BY, CREATED_ON) VALUES ?`,
            [ok.map((u) => [m.code, u.username, userOf(req), new Date()])]);
        }
      }
      await conn.commit();
      res.json({ message: `Approvers saved for ${m.name}.` });
    } catch (e) {
      if (conn) { try { await conn.rollback(); } catch (_) { /* ignore */ } }
      console.error("approval-rights save", e);
      res.status(500).json({ message: e.sqlMessage || e.message });
    } finally {
      if (conn) conn.release();
    }
  });

  return router;
};

module.exports.canApprove = canApprove;
module.exports.userOf = userOf;
module.exports.isAdmin = isAdmin;
module.exports.MODULES = MODULES;
