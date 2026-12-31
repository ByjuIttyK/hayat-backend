// routes/jobFinance.js
// Receipts (R.V.) settled against a job's invoices, traced through adj_dtl.
// R.V.s carry no Job No, so the link is:  adj_dtl.STLD_DOC = invoice no,
// adj_dtl.SOURCE_DOC = R.V. no.  The frontend sends the job's invoice numbers
// (from /api/fabinvjob/:jobNo) plus the customer code to keep invoice numbers
// of other parties/series from matching.
// STLD_AMT is in AED. RV_CUR / RV_RATE / RV_AMT / RV_AMT_FC come from the receipt
// voucher, so the screen can also show the settled share in the receipt's currency.
//
// Register in HayatDb.js:
//   const jobFinance = require('./routes/jobFinance');
//   app.use('/api', jobFinance(connection));
const express = require('express');

module.exports = function (connection) {
    const router = express.Router();

    // POST /api/job-rcp-dtl   body: { invNos: string[], custCode?: string }
    router.post('/job-rcp-dtl', (req, res) => {
        const invNos = Array.isArray(req.body?.invNos)
            ? req.body.invNos.map(String).filter(Boolean)
            : [];
        const custCode = (req.body?.custCode || '').trim();
        if (invNos.length === 0) return res.json([]);

        let sql = `
            SELECT a.SOURCE_DOC, a.SOURCE_TYPE, a.SOURCE_DATE,
                   a.STLD_DOC, a.STLD_TYPE, a.STLD_DATE,
                   a.STLD_DBCR, a.STLD_AMT, a.ACC_CODE,
                   v.CUR_CODE    AS RV_CUR,
                   v.CONV_RATE   AS RV_RATE,
                   v.AMOUNT      AS RV_AMT,
                   v.AMOUNT_FRGN AS RV_AMT_FC
              FROM adj_dtl a
              LEFT JOIN vouchers v
                ON v.TRAN_TYPE = a.SOURCE_TYPE
               AND v.VCHR_NO   = a.SOURCE_DOC
             WHERE a.STLD_DOC IN (?)`;
        const params = [invNos];
        if (custCode) {
            sql += ` AND a.ACC_CODE = ?`;
            params.push(custCode);
        }
        sql += ` ORDER BY a.SOURCE_DATE, a.SOURCE_DOC, a.STLD_DOC`;

        connection.query(sql, params, (err, rows) => {
            if (err) {
                console.error('job-rcp-dtl error:', err);
                return res.status(500).json({ error: 'Failed to load job receipts' });
            }
            res.json(rows);
        });
    });

    return router;
};
