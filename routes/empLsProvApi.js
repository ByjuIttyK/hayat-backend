// routes/empLsProvApi.js — leave salary provision account of an employee (29-Nov-2026)
// Mount in hayatdb.js, passing the same mysql2/promise pool the other routes use:
//   app.use("/api/emp-ls-prov", require("./routes/empLsProvApi")(pool));
// Provision accounts: acc_mst rows with ACC_CODE LIKE '236-001%'. acc_mst.REF_NO holds the emp code
// of the employee the account belongs to (NULL = free). One account per employee, one employee per account.
//   GET  /                 all provision accounts with REF_NO and the employee's name
//   POST /:emp {acc_code}  link acc_code to the employee (clears the employee's old account);
//                          acc_code "" = clear the link (employee deleted / field emptied)
const express = require("express");

const LS_PROV_PREFIX = "236-001";

module.exports = (dbPool) => {
// hayatdb.js passes a callback-style mysql2 pool; use its promise wrapper for await / transactions
const pool = typeof dbPool.promise === "function" ? dbPool.promise() : dbPool;
const router = express.Router();

router.get("/", async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT a.ACC_CODE AS code, a.ACC_HEAD AS head, a.REF_NO AS ref_no, e.EMP_NAME AS ref_name
         FROM acc_mst a
         LEFT JOIN emp_mst e ON e.EMP_CODE = a.REF_NO
        WHERE a.ACC_CODE LIKE CONCAT(?, '%')
        ORDER BY a.ACC_CODE`,
      [LS_PROV_PREFIX]
    );
    res.json({ data: rows });
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
});

router.post("/:emp", async (req, res) => {
  const emp = String(req.params.emp || "").trim().toUpperCase();
  const acc = String(req.body?.acc_code || "").trim();
  if (!emp) return res.status(400).json({ message: "Employee code missing" });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    if (acc) {
      // the account must be a leave salary provision account, free or already this employee's
      const [[ac]] = await conn.query(
        `SELECT a.ACC_CODE, a.ACC_HEAD, a.REF_NO, e.EMP_NAME
           FROM acc_mst a LEFT JOIN emp_mst e ON e.EMP_CODE = a.REF_NO
          WHERE a.ACC_CODE = ? FOR UPDATE`,
        [acc]
      );
      if (!ac) throw Object.assign(new Error(`Account ${acc} not found`), { status: 400 });
      if (!String(ac.ACC_CODE).startsWith(LS_PROV_PREFIX)) {
        throw Object.assign(new Error(`${acc} is not a leave salary provision (${LS_PROV_PREFIX}…) account`), { status: 400 });
      }
      const owner = String(ac.REF_NO || "").trim().toUpperCase();
      if (owner && owner !== emp) {
        throw Object.assign(
          new Error(`${acc} ${ac.ACC_HEAD} is already linked to ${owner} ${ac.EMP_NAME || ""}`.trim()),
          { status: 409 }
        );
      }
    }

    // free the employee's previous provision account(s)
    await conn.query(
      `UPDATE acc_mst SET REF_NO = NULL
        WHERE REF_NO = ? AND ACC_CODE LIKE CONCAT(?, '%') AND ACC_CODE <> ?`,
      [emp, LS_PROV_PREFIX, acc]
    );
    if (acc) {
      await conn.query(`UPDATE acc_mst SET REF_NO = ? WHERE ACC_CODE = ?`, [emp, acc]);
    }

    await conn.commit();
    res.json({ message: acc ? `Provision A/c ${acc} linked to ${emp}` : `Provision A/c link of ${emp} cleared` });
  } catch (e) {
    await conn.rollback().catch(() => {});
    res.status(e.status || 500).json({ message: e.message });
  } finally {
    conn.release();
  }
});

return router;
};
