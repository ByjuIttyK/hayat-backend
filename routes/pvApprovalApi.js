// routes/pvApprovalApi.js
// ─────────────────────────────────────────────────────────────────────────────
// Bank PV (TRAN_TYPE '04') Approve / Revoke.
//
// WHICH PVs NEED APPROVAL (15-Dec-2026)
//   Only when the PV has a CHEQUE NO. (26-Dec-2026) and is paid from (Credit side):
//     • a bank account     — acc_mst.REPORT_LN = '111' and GL_CODE = '011', or
//     • the PDC Issued a/c — 201-002-0-001
//   Any other credit account (credit card etc.) needs no approval: no Approve
//   button, prints allowed at once, not shown as Pending on the list.
//   Change the rule in APPROVAL_RULE below; the screens read it from here.
//
// The flag lives on the voucher header (vouchers). Run once, laptop and VPS:
//
//   ALTER TABLE vouchers
//     ADD COLUMN APPROVED    CHAR(1)     NOT NULL DEFAULT 'N',
//     ADD COLUMN APPROVED_BY VARCHAR(30) NULL,
//     ADD COLUMN APPROVED_ON DATETIME    NULL,
//     ADD COLUMN REVOKED_BY  VARCHAR(30) NULL,
//     ADD COLUMN REVOKED_ON  DATETIME    NULL;
//
// WHO MAY APPROVE / REVOKE
//   • any user whose role is 'admin', or
//   • a user granted the right PV_APPROVE in user_rights:
//
//   CREATE TABLE user_rights (
//     srno_row_id BIGINT AUTO_INCREMENT PRIMARY KEY,
//     USER_NAME   VARCHAR(30) NOT NULL,
//     RIGHT_CODE  VARCHAR(30) NOT NULL,
//     GRANTED_BY  VARCHAR(30) NULL,
//     GRANTED_ON  DATETIME    NULL DEFAULT CURRENT_TIMESTAMP,
//     UNIQUE KEY uq_user_right (USER_NAME, RIGHT_CODE)
//   );
//   -- grant:  INSERT INTO user_rights (USER_NAME, RIGHT_CODE, GRANTED_BY) VALUES ('ravi', 'PV_APPROVE', 'admin');
//   -- remove: DELETE FROM user_rights WHERE USER_NAME = 'ravi' AND RIGHT_CODE = 'PV_APPROVE';
//
// To use the Access Rights tables (role_permissions / user_permission_overrides)
// instead, change only canApprove() below.
//
// Routes (mounted under /api):
//   GET  /pv-approval-accounts            → ['111-011-0-001', …] credit accounts that need approval
//   GET  /pv-approval/:tranType/:vchrNo   → { APPROVED, APPROVED_BY, APPROVED_ON, REVOKED_BY, REVOKED_ON, REQUIRED, CAN_APPROVE }
//   POST /pv-approval/approve  { tranType, vchrNo }    403 unless canApprove, 400 when no approval is needed
//   POST /pv-approval/revoke   { tranType, vchrNo }    403 unless canApprove
//   POST /pv-approval-list     { tranType, vchrNos[] }  → status of many vouchers (InfoGrid);
//                                                         PVs that need no approval are left out
//
// Also exports assertNotApproved(db, tranType, vchrNo) for the PV save and
// delete routes, so an approved voucher cannot be changed even from an old
// screen or a direct call.
//
// Register in HayatDb.js:
//   app.use('/api', require('./routes/pvApprovalApi')(connection));
// ─────────────────────────────────────────────────────────────────────────────
const express = require('express');

const APPROVABLE = new Set(['04']);          // Bank PV only
const APPROVAL_RULE = { reportLn: '111', glCode: '011', accCodes: ['201-002-0-001'] };
const APPROVE_RIGHT = 'PV_APPROVE';

// The signed-in user from the JWT middleware. Match this to however
// CREATED_BY is filled in the other save routes if the field name differs.
function whoIs(req) {
  const u = req.user || {};
  const name = u.username || u.USER_NAME || u.user_name || u.userId || u.USER_ID || u.id || 'unknown';
  return String(name).substring(0, 30);
}

// Role name(s) from the JWT payload, lower-cased. Covers the usual spellings;
// trim it to the one field your token actually carries.
function roleNames(req) {
  const u = req.user || {};
  const list = [u.role, u.ROLE, u.role_name, u.ROLE_NAME, u.roleName,
    ...(Array.isArray(u.roles) ? u.roles : [])];
  return list
    .filter(Boolean)
    .map((r) => (typeof r === 'object' ? (r.name || r.role_name || r.ROLE_NAME || '') : r))
    .map((r) => String(r).trim().toLowerCase());
}

/** Admin role, or the PV_APPROVE right granted to this user. */
async function canApprove(db, req) {
  if (roleNames(req).includes('admin')) return true;
  const user = whoIs(req);
  if (!user || user === 'unknown') return false;
  try {
    const [rows] = await db.execute(
      'SELECT 1 FROM user_rights WHERE USER_NAME = ? AND RIGHT_CODE = ? LIMIT 1',
      [user, APPROVE_RIGHT]
    );
    return rows.length > 0;
  } catch (err) {
    // user_rights not created yet → only admins can approve; don't break the screen
    if (err.code === 'ER_NO_SUCH_TABLE') {
      console.warn('[pv-approval] user_rights table missing — run the CREATE TABLE at the top of pvApprovalApi.js');
      return false;
    }
    throw err;
  }
}

// Turns "column not there" into a message that says what to run.
function explain(err) {
  if (err && err.code === 'ER_BAD_FIELD_ERROR' && /APPROVED|REVOKED/i.test(err.sqlMessage || '')) {
    return 'vouchers has no APPROVED columns yet — run the ALTER TABLE at the top of pvApprovalApi.js';
  }
  return (err && err.sqlMessage) || (err && err.message) || 'PV approval failed';
}

/** Credit accounts that make a Bank PV need approval (see APPROVAL_RULE). */
async function approvalAccounts(db) {
  const [rows] = await db.query(
    'SELECT ACC_CODE FROM acc_mst WHERE TRIM(REPORT_LN) = ? AND TRIM(GL_CODE) = ?',
    [APPROVAL_RULE.reportLn, APPROVAL_RULE.glCode]
  );
  return [...new Set([...APPROVAL_RULE.accCodes, ...rows.map((r) => String(r.ACC_CODE).trim())])];
}

/**
 * Of these vouchers, the ones that need approval (26-Dec-2026): the PV has a
 * cheque no. (pdc_isu or current_chq) AND is credited to a bank / PDC Issued
 * account. Bank transfers and credit card payments need no approval.
 * Used by the PV screen, the PV list, phone approval and the weekly summary.
 */
async function needingApproval(db, tranType, vchrNos) {
  if (!vchrNos.length) return new Set();
  const [chq] = await db.query(
    `SELECT VCHR_NO FROM pdc_isu
      WHERE TRAN_TYPE = ? AND VCHR_NO IN (?) AND TRIM(COALESCE(CHQ_NO, '')) <> ''
     UNION
     SELECT VCHR_NO FROM current_chq
      WHERE TRAN_TYPE = ? AND VCHR_NO IN (?) AND TRIM(COALESCE(CHQ_NO, '')) <> ''`,
    [tranType, vchrNos, tranType, vchrNos]
  );
  if (!chq.length) return new Set();
  const [rows] = await db.query(
    `SELECT DISTINCT VCHR_NO FROM tran_acc
      WHERE TRAN_TYPE = ? AND VCHR_NO IN (?) AND DB_CR = 'C' AND TRIM(ACC_CODE) IN (?)`,
    [tranType, chq.map((r) => r.VCHR_NO), await approvalAccounts(db)]
  );
  return new Set(rows.map((r) => String(r.VCHR_NO).trim()));
}

async function readStatus(db, tranType, vchrNo, { lock = false } = {}) {
  const [rows] = await db.execute(
    `SELECT COALESCE(APPROVED,'N') AS APPROVED, APPROVED_BY, APPROVED_ON, REVOKED_BY, REVOKED_ON
       FROM vouchers WHERE TRAN_TYPE = ? AND VCHR_NO = ?${lock ? ' FOR UPDATE' : ''}`,
    [tranType, vchrNo]
  );
  return rows[0] || null;
}

/**
 * Throws (status 409, code PV_APPROVED) if the voucher is an approved Bank PV.
 * `db` = pool.promise() or a transaction connection. Inside a transaction the
 * header row is read FOR UPDATE, so an Approve pressed while the save is
 * running waits for it and then approves what was saved.
 */
async function assertNotApproved(db, tranType, vchrNo) {
  if (!APPROVABLE.has(String(tranType)) || !vchrNo) return;
  const s = await readStatus(db, tranType, vchrNo, { lock: true });
  if (s && s.APPROVED === 'Y') {
    const e = new Error(`PV ${vchrNo} is approved by ${s.APPROVED_BY || 'another user'} — revoke the approval before changing it.`);
    e.code = 'PV_APPROVED';
    e.status = 409;
    throw e;
  }
}

function factory(connection) {
  const router = express.Router();
  const db = connection.promise();

  router.get('/pv-approval-accounts', async (_req, res) => {
    try {
      res.json(await approvalAccounts(db));
    } catch (err) {
      console.error('[pv-approval-accounts]', err.code, err.sqlMessage || err.message);
      res.status(500).json({ error: explain(err) });
    }
  });

  router.get('/pv-approval/:tranType/:vchrNo', async (req, res) => {
    const { tranType, vchrNo } = req.params;
    try {
      const s = await readStatus(db, tranType, vchrNo);
      if (!s) return res.status(404).json({ error: 'Voucher not found' });
      const need = await needingApproval(db, tranType, [vchrNo]);
      res.json({ ...s, REQUIRED: need.size > 0, CAN_APPROVE: await canApprove(db, req) });
    } catch (err) {
      console.error('[pv-approval] get', err.code, err.sqlMessage || err.message);
      res.status(500).json({ error: explain(err) });
    }
  });

  const setFlag = (approve) => async (req, res) => {
    const { tranType, vchrNo } = req.body || {};
    if (!APPROVABLE.has(String(tranType)) || !vchrNo) {
      return res.status(400).json({ error: 'Only a saved Bank PV can be approved or revoked' });
    }
    try {
      if (!(await canApprove(db, req))) {
        return res.status(403).json({ error: 'You do not have the right to approve or revoke PVs' });
      }
      const required = (await needingApproval(db, tranType, [vchrNo])).size > 0;
      // Revoke stays open for any approved PV, so an earlier approval can always be taken back
      if (approve && !required) {
        return res.status(400).json({ error: `PV ${vchrNo} as saved has no cheque from a bank or PDC Issued account — no approval is needed` });
      }
      const user = whoIs(req);
      // The WHERE on APPROVED makes it safe when two users press at once:
      // only one update lands, the other gets the "already" message below.
      const [r] = approve
        ? await db.execute(
          `UPDATE vouchers SET APPROVED = 'Y', APPROVED_BY = ?, APPROVED_ON = NOW()
            WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND COALESCE(APPROVED,'N') <> 'Y'`,
          [user, tranType, vchrNo])
        : await db.execute(
          `UPDATE vouchers SET APPROVED = 'N', REVOKED_BY = ?, REVOKED_ON = NOW()
            WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND APPROVED = 'Y'`,
          [user, tranType, vchrNo]);

      const s = await readStatus(db, tranType, vchrNo);
      if (!s) return res.status(404).json({ error: `PV ${vchrNo} not found` });
      const status = { ...s, REQUIRED: required, CAN_APPROVE: true };
      if (!r.affectedRows) {
        return res.status(409).json({
          error: approve ? `PV ${vchrNo} is already approved` : `PV ${vchrNo} is not approved`,
          status,
        });
      }
      res.json(status);
    } catch (err) {
      console.error('[pv-approval]', approve ? 'approve' : 'revoke', err.code, err.sqlMessage || err.message);
      res.status(500).json({ error: explain(err) });
    }
  };

  // ── Approval status for a list of vouchers (InfoGrid Bank PV list) ───────
  // POST /pv-approval-list  { tranType: '04', vchrNos: ['0000004327', ...] }
  //   → [{ VCHR_NO, APPROVED, APPROVED_BY, APPROVED_ON }]
  // A PV that needs no approval (and was not approved earlier) is not returned,
  // so the list shows no chip, no amber tint and does not count it as Pending.
  // POST rather than GET: a list can carry a few thousand voucher numbers.
  router.post('/pv-approval-list', async (req, res) => {
    const { tranType, vchrNos } = req.body || {};
    if (!APPROVABLE.has(String(tranType)) || !Array.isArray(vchrNos)) return res.json([]);
    const nos = [...new Set(vchrNos.map((v) => String(v ?? '').trim()).filter(Boolean))];
    try {
      const out = [];
      for (let i = 0; i < nos.length; i += 1000) {          // IN (...) in chunks
        const part = nos.slice(i, i + 1000);
        const need = await needingApproval(db, tranType, part);
        const [rows] = await db.query(
          `SELECT VCHR_NO, COALESCE(APPROVED,'N') AS APPROVED, APPROVED_BY,
                  DATE_FORMAT(APPROVED_ON, '%d/%m/%Y %H:%i') AS APPROVED_ON
             FROM vouchers
            WHERE TRAN_TYPE = ? AND VCHR_NO IN (?)`,
          [tranType, part]
        );
        out.push(...rows.filter((r) => r.APPROVED === 'Y' || need.has(String(r.VCHR_NO).trim())));
      }
      res.json(out);
    } catch (err) {
      console.error('[pv-approval-list]', err.code, err.sqlMessage || err.message);
      res.status(500).json({ error: explain(err) });
    }
  });

  router.post('/pv-approval/approve', setFlag(true));
  router.post('/pv-approval/revoke', setFlag(false));

  return router;
}

module.exports = factory;
module.exports.assertNotApproved = assertNotApproved;
// used by routes/phoneApprovalApi.js, so the phone follows the same rule and rights
Object.assign(module.exports, { canApprove, needingApproval, whoIs });
