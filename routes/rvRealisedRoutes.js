// routes/rvRealisedRoutes.js - an R.V. whose cheque is already realised can't be edited   25-Dec-2026
//
// Register in HayatDb.js, ABOVE the saveRcpRoutes line (the order matters):
//   app.use("/api", require("./routes/rvRealisedRoutes")(connection));
//
//   GET  /api/rv-realised/:tranType/:vchrNo   realised cheques of the R.V. ([] = it can be edited)
//   POST /api/save-rcp                        EDIT is refused (409) when there is one; otherwise it
//                                             goes on to saveRcpRoutes.js, which is not changed
const express = require("express");

const SQL =
  "SELECT 'PDC' AS CHQ_TYPE, CHQ_NO, AMOUNT, JV_NO_RLZ, DATE_FORMAT(JV_DATE_RLZ,'%d/%m/%Y') AS RLZ_DATE " +
  "  FROM pdc_rcd WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND REALISED = 'Y' " +
  "UNION ALL " +
  "SELECT 'Current', CHQ_NO, AMOUNT, JV_NO_RLZ, DATE_FORMAT(JV_DATE_RLZ,'%d/%m/%Y') " +
  "  FROM current_chq WHERE TRAN_TYPE = ? AND VCHR_NO = ? AND REALISED = 'Y'";

module.exports = function (connection) {
  const router = express.Router();

  const realised = (tranType, vchrNo) =>
    new Promise((resolve, reject) =>
      connection.query(SQL, [tranType, vchrNo, tranType, vchrNo], (err, rows) => (err ? reject(err) : resolve(rows))));

  router.get("/rv-realised/:tranType/:vchrNo", async (req, res) => {
    try {
      res.json(await realised(req.params.tranType, req.params.vchrNo));
    } catch (e) {
      console.error("[rv-realised]", e);
      res.status(500).json({ message: "Could not check whether the cheques are realised" });
    }
  });

  // Also catches a cheque realised while the R.V. was open on someone's screen.
  router.post("/save-rcp", async (req, res, next) => {
    const v = req.body?.vchrData;
    if (!v?.TranType || String(v.Mode || "").toUpperCase() === "ADD") return next();
    try {
      const rows = await realised(v.TranType, v.VchrNo);
      if (!rows.length) return next();
      const nos = rows.map((r) => String(r.CHQ_NO ?? "").trim()).join(", ");
      const message = `R.V. ${v.VchrNo} is not saved. Cheque already realised: ${nos}`;
      res.status(409).json({ message, error: message });
    } catch (e) {
      console.error("[save-rcp] realised check", e);
      res.status(500).json({ message: "R.V. is not saved. Could not check whether the cheques are realised" });
    }
  });

  return router;
};
