///https://www.js-tutorials.com/nodejs-tutorial/node-js-rest-api-add-edit-delete-record-mysql-using-express/

//https://www.youtube.com/watch?v=LmIsbzt-S_E
require('dotenv').config();
const cors = require("cors");
var http = require("http");
var express = require("express");
var app = express();
//old
//var mysql = require("mysql2");  // Import MySQL client
// 👇 new version for async/await queries
//const mysqlPromise = require("mysql2/promise");

const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

var bodyParser = require("body-parser");
const { error } = require("console");
const JWT_SECRET = process.env.JWT_SECRET;
const auditContext = require("./auditContext");
//const express = require('express');
//const app = express();

//app.use(express.json());  // ✅ Enables JSON request body parsing
//app.use(express.urlencoded({ extended: true })); // ✅ Parses URL-encoded data

// The next 2 lines are added for Cheque .pdf scanning using Ai (claude)

app.use(express.json({ limit: "10mb" }));  // ✅ JSON parsing, 10mb for cheque scans
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

dbIp = process.env.DB_HOST;
const dbPort = '3306';
console.log('dbIp===>', process.env.DB_HOST);
//var dbIp = "192.168.1.11";  // MySQL server IP
//var dbIp = "192.168.162.69";  // MySQL server IP
//var dbPort = "3306";         // Default MySQL port
var dbAddr = "http://" + dbIp + ":" + dbPort;
var clientAddr = "http://" + process.env.DB_HOST + ":3000";  // Client address for CORS
//var clientAddr = "http://192.168.1.11:3000";  // Client address for CORS
// MySQL connection details

// Use CORS
app.use(cors());
app.use(function (req, res, next) {
  res.setHeader("Access-Control-Allow-Origin", clientAddr);  // React port
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  //res.setHeader("Access-Control-Allow-Headers", "X-Requested-With,content-type");
  res.setHeader("Access-Control-Allow-Headers", "X-Requested-With,content-type,Authorization");
  res.setHeader("Access-Control-Allow-Credentials", true);
  next();
});

// Start body-parser configuration
//  Commented on 22/2/2025 -start 
//app.use(express.json());
///app.use(bodyParser.json());
///app.use(bodyParser.urlencoded({ extended: true }));
/// End body-parser configuration
//  Commented on 22/2/2025 - end 
// Create app server

//var server = app.listen(3001, '0.0.0.0', function () {
var server = app.listen(process.env.PORT || 3001, '0.0.0.0', function () {
  var host = server.address().address;
  var port = server.address().port;

  console.log("Server listening at http://%s:%s", host, port);
});

const connection = require('./db/connection');

auditContext.patchPool(connection);
app.use(auditContext.middleware);
const authMiddleware = require("./middleware/authMiddleware");




// ─── Helper to convert DD/MM/YYYY to YYYY-MM-DD ──────────────────────
const toMySQLDate = (dateStr) => {
  if (!dateStr) return null;
  // If already in YYYY-MM-DD format, return as is
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) return dateStr.substring(0, 10);
  // Convert DD/MM/YYYY to YYYY-MM-DD
  const parts = dateStr.split('/');
  if (parts.length === 3) return `${parts[2]}-${parts[1]}-${parts[0]}`;
  return null;
};

/* Public API (NO token required) */
app.post("/api/login", (req, res) => {
  const { username, password } = req.body;

  connection.query(
    "SELECT * FROM users WHERE username = ? AND is_active = 1",
    [username],
    async (err, rows) => {

      if (err) {
        console.error("DB Error:", err);
        return res.status(500).json({ message: "Database error" });
      }

      if (rows.length === 0) {
        return res
          .status(401)
          .json({ message: "Invalid username or password" });
      }

      const user = rows[0];
      //  console.log("user =", user);

      try {
        const match = await bcrypt.compare(password, user.password_hash);

        if (!match) {
          return res
            .status(401)
            .json({ message: "Invalid username or password" });
        }
        // console.log("JWT_SECRET =", process.env.JWT_SECRET);

        const token = jwt.sign(
          { id: user.id, username: user.username, role: user.role },
          JWT_SECRET,
          { expiresIn: "8h" }
        );

        res.json({
          token,
          user: {
            username: user.username,
            role: user.role,
            ui_style: user.ui_style === 'STD' ? 'STD' : 'BAS',
          },
        });

      } catch (bcryptErr) {
        console.error("Bcrypt error:", bcryptErr);
        res.status(500).json({ message: "Password check failed" });
      }
    }
  );
});
/* Public API (NO token required) */
//app.post("/api/register", async (req, res) => {
app.post("/api/register", authMiddleware, authMiddleware.requireAdmin, async (req, res) => {
  const { username, password, role = "user" } = req.body;

  if (!username || !password) {
    return res.status(400).json({ message: "Username and password are required" });
  }

  if (password.length < 6) {
    return res.status(400).json({ message: "Password must be at least 6 characters" });
  }

  try {
    const saltRounds = 10;
    const password_hash = await bcrypt.hash(password, saltRounds);

    connection.query(
      "INSERT INTO users (username, password_hash, role, is_active) VALUES (?, ?, ?, 1)",
      [username, password_hash, role],
      (err, result) => {
        if (err) {
          // MySQL duplicate entry error
          if (err.code === "ER_DUP_ENTRY") {
            return res.status(409).json({ message: "Username already exists" });
          }
          console.error("DB Error:", err);
          return res.status(500).json({ message: "Database error" });
        }

        res.status(201).json({
          message: "User created successfully",
          userId: result.insertId,
        });
      }
    );
  } catch (err) {
    console.error("Bcrypt error:", err);
    res.status(500).json({ message: "Password hashing failed" });
  }
});
//mobile qrcode before authMiddleware
const voiceRoutes = require("./routes/voiceRoutes");
app.use("/voicepair", voiceRoutes.pairing());

const scanPairApi = require("./routes/scanPairApi");
app.use("/api", scanPairApi(connection));
app.use("/api", require("./routes/doSignApi").phone(connection));


// ── Company details from the company table (public — used by the login page) ──
const COMPANY = require("./config/company");
COMPANY.load(connection);
app.get("/api/company-info", async (req, res) => {
  if (!COMPANY.NAME) await COMPANY.load(connection);
  res.json(COMPANY);
});

/* Protect everything below */
app.use("/api", authMiddleware);
authMiddleware.init(connection);
app.use("/api", require("./routes/accessRightsRoutes")(connection));

app.get('/api/column-metadata/:tableId', (req, res) => {
  //  console.log("Fetching column metadata");
  const { tableId } = req.params;

  const query = 'SELECT * FROM column_metadata WHERE module_name = ? ORDER BY column_id ';

  connection.query(query, [tableId], (err, rows) => {
    if (err) {
      console.error("Error executing query:", err);
      return res.status(500).json({ error: "Failed to fetch data" });
    }

    try {
      const metadata = {
        table_id: tableId,
        columns: rows.map(row => ({
          field: row.field,
          headerName: row.header_name,
          sortable: Boolean(row.sortable),
          editable: Boolean(row.editable),
          flex: row.flex,
          pinSide: row.pin_side,
          cellStyle: (() => {
            if (!row.cell_style) return {}; // Handle NULL
            try {
              return JSON.parse(row.cell_style);
            } catch (e) {
              console.error(`Invalid JSON in cell_style for field ${row.field}:`, e);
              return {}; // Return empty object on error
            }
          })(),
        })),
      };
      ////  console.log("column_metadata", metadata);
      res.json(metadata);
    } catch (err) {
      console.error("Error processing metadata:", err);
      res.status(500).json({ error: "Failed to process metadata" });
    }

  });
});

app.get('/api/smart-grid-columns/:tableId', (req, res) => {
  const { tableId } = req.params;

  if (!tableId) {
    console.error("Invalid tableId provided");
    return res.status(400).json({ error: "Invalid tableId" });
  }

  console.log("FETCHING ** smart_grid_columns metadata for tableId:", tableId);

  const query = 'SELECT * FROM smart_grid_columns WHERE module_name = ? order by column_id';

  connection.query(query, [tableId], (err, rows) => {
    if (err) {
      console.error("Error executing query:", err);
      return res.status(500).json({ error: "Failed to fetch data" });
    }
    try {
      const metadata = {
        table_id: tableId,
        columns: rows.map(row => ({
          field: row.field,
          headerName: row.header_name,
          sortable: Boolean(row.sortable),
          editable: Boolean(row.editable),
          hide: Boolean(row.hide),
          flex: row.flex,
          width: row.width,
          cellStyle: (() => {
            if (!row.cell_style) return {}; // Handle NULL
            try {
              return JSON.parse(row.cell_style);
            } catch (e) {
              console.error(`Invalid JSON in cell_style for field ${row.field}:`, e);
              return {}; // Return empty object on error
            }
          })(),
        })),
      };

      return res.json(metadata);
    } catch (err) {
      console.error("Error processing metadata:", err);
      return res.status(500).json({ error: "Failed to process metadata" });
    }
    // console.log("Rows fetched successfully:", rows);
    // return res.json(rows);
  });
});


app.get('/api/gridoptionsmst/:tableId', (req, res) => {
  console.log("Fetching gridOptionsMst", req.params.tableId);
  //const { tableId } = req.params.tableId;
  const query = 'SELECT * FROM grid_option_mst WHERE module_name = ?';

  connection.query(query, [req.params.tableId], (err, rows, fields) => {
    if (err) {
      console.error("Error executing query:", err);
      return res.status(500).json({ error: "Failed to fetch grid_Option_Mst data" });
    }
    //  console.log('GRID =', rows);
    res.json(rows);
  });
});

app.get('/api/fetchentryform/:tableId/:submodule', (req, res) => {
  console.log("Fetching gridOptionsMst  ===>", req.params.tableId, req.params.submodule);
  const { tableId } = req.params.tableId;
  const query = 'SELECT * FROM grid_option_mst WHERE module_name = ? and  sub_module = ?';

  connection.query(query, [req.params.tableId, req.params.submodule], (err, rows, fields) => {
    if (err) {
      console.error("Error executing query:", err);
      return res.status(500).json({ error: "Failed to fetch grid_Option_Mst data" });
    }
    // console.log('fetchentryform =', rows);
    res.json(rows);
  });
});
app.get('/api/report_parameters/:rep', (req, res) => {
  console.log("Fetching report_parameters", req.params.rep);
  // const { tableId } = req.params.rep;
  const query = 'SELECT * FROM report_parameters WHERE module_name = ?';
  connection.query(query, [req.params.rep], (err, rows, fields) => {
    if (err) {
      console.error("Error executing query:", err);
      return res.status(500).json({ error: "Failed to fetch report_parameters" });
    }
    console.log('GRID =', rows);
    res.json(rows);
  });
});
app.get('/api/lovmetadata/:rep', (req, res) => {
  console.log("Fetching Lov metatdata", req.params.rep);
  const query = 'SELECT * FROM column_metadata_lov WHERE lovHdr = ?';

  connection.query(query, [req.params.rep], (err, rows, fields) => {
    if (err) {
      console.error("Error executing query:", err);
      return res.status(500).json({ error: "Failed to fetch column_metedata_lov" });
    }
    console.log('LOV Column_metatdata ,rep =', rows, req.params.rep);

    if (!rows.length) {
      return res.json(rows); // unchanged behavior — let the frontend handle "not found" same as before
    }

    // Extra display columns, ordered — empty array for any lovHdr not yet
    // migrated to lov_columns_mst, so ModalLov's legacy col3_fld/col3_hdr
    // fallback still works exactly as before.
    const colsQuery = 'SELECT FIELD_NAME, COL_HDR, COL_WIDTH, ALIGN FROM lov_columns_mst WHERE lovHdr = ? ORDER BY SR_NO';

    connection.query(colsQuery, [req.params.rep], (err2, colRows) => {
      if (err2) {
        console.error("Error fetching lov_columns_mst:", err2);
        return res.status(500).json({ error: "Failed to fetch lov_columns_mst" });
      }
      rows[0].columns = colRows; // [] when nothing configured yet
      res.json(rows);
    });
  });
});

// ─── Add this route to your existing Express app (server.js) ─────────────────
// Place after the authMiddleware require line

// GET /api/job-list
// Returns all records from job_card table, ordered by START_DATE desc
app.get("/api/job-list", (req, res) => {
  const sql = `
SELECT
  a.JOB_NO,
  DATE_FORMAT(a.START_DATE, '%Y-%m-%d')       AS START_DATE,
  a.CUST_CODE, b.CUST_NAME,
  a.LPO_NO,
  DATE_FORMAT(a.LPO_DATE, '%Y-%m-%d')         AS LPO_DATE,
  a.CONTRACT_AMT,
  a.CONTRACT_AMT * (1+a.VAT_PERC/100) AS NET_CONTRACT_AMT,
  a.DESIGNER,
  a.DURATION,
  DATE_FORMAT(a.COMMISSION_DATE, '%Y-%m-%d')  AS COMMISSION_DATE,
  a.PROJ_NAME,
  a.DETAILS,
  a.CANCEL_IND,
  a.DIV_CODE,
  a.CLOSED,
  DATE_FORMAT(a.DATE_OF_APPROVAL, '%Y-%m-%d') AS DATE_OF_APPROVAL,
  a.SMAN_CODE,
  a.REVISION_NO,
  a.QUOT_REF,
  a.PLACE_OF_DLV,
  a.MEANS_TRANSPORT,
  a.MEANS_PAYMENTS,
  a.CONTACT_PER,
  a.CONTACT_NO,
  a.ALLOTTED_MAT_COST,
  a.JOB_APPROVED,
  a.APPROVED_BY,
  a.COMMISSION_AMT,
  a.UNALLOC_EXP,
  DATE_FORMAT(a.CLOSED_DATE, '%Y-%m-%d')      AS CLOSED_DATE,
  a.REV_NO,
  a.CURR_CODE,
  a.FOR_AMOUNT,
  a.CONVERT_RATE,
  a.VAT_PERC,
  a.COMPO_EST_COST,
  a.BUS_BAR_EST_COST,
  a.CONSU_EST_COST,
  a.LABOUR_EST_COST,
  a.CONSULTANT,
  f.InvAmt AS TOT_INV_AMT,
  ((a.CONTRACT_AMT * (1+a.VAT_PERC/100) )- f.InvAmt) as BALANCE_TO_invoice
FROM job_card a
LEFT JOIN cus_mst b ON a.CUST_CODE = b.CUST_CODE
LEFT JOIN (
  SELECT job_no, SUM(NET_AMT) AS InvAmt
  FROM fab_inv_hdr
  GROUP BY job_no
) f ON f.job_no = a.JOB_NO
ORDER BY a.JOB_NO DESC;
  `;

  connection.query(sql, (err, rows) => {
    if (err) {
      console.error("job-list query error:", err);
      return res.status(500).json({ message: "Database error", error: err.message });
    }
    //  console.log('job-list', rows);
    res.json(rows);
  });
});
app.post("/api/jobcard-save", async (req, res) => {
  try {
    console.log("jobcard-save ==>", req.body);

    const { jobCard, jobPanel } = req.body;

    if (!jobCard || !jobCard.jobNo) {
      return res.status(400).json({ message: "Invalid job card data format" });
    }
    const jobNo = jobCard.jobNo;

    // currency: AED when blank; rate 1 for AED, else what the screen sent (NULL if none)
    const currCode = String(jobCard.currCode || 'AED').trim().toUpperCase() || 'AED';
    const hasRate = jobCard.convertRate !== undefined && jobCard.convertRate !== null && String(jobCard.convertRate).trim() !== '';
    const convertRate = hasRate ? Number(jobCard.convertRate) : (currCode === 'AED' ? 1 : null);

    // panels sent by the screen (rows without a Panel No are ignored)
    const panels = ((jobPanel && jobPanel.panels) || []).filter((p) => String(p.srNo ?? '').trim() !== '');
    const newSrNos = panels.map((p) => String(p.srNo).trim());
    const dupSrNo = newSrNos.find((s, i) => newSrNos.indexOf(s) !== i);
    if (dupSrNo) {
      return res.status(400).json({ message: `Panel No ${dupSrNo} appears twice — each panel needs its own number. Nothing was saved.` });
    }

    connection.getConnection((err, conn) => {
      if (err) {
        console.error("Error getting connection:", err);
        return res.status(500).json({ message: "Error getting connection" });
      }

      const q = (sql, params) =>
        new Promise((resolve, reject) => conn.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));

      conn.beginTransaction(async (err) => {
        if (err) {
          console.error("Transaction Error:", err);
          conn.release();
          return res.status(500).json({ message: "Transaction error", error: err });
        }

        try {
          // ---------- Step 1: Insert/Update job_card ----------
          const jobCardQuery = `
            INSERT INTO job_card (
              JOB_NO, START_DATE, CUST_CODE, LPO_NO, LPO_DATE,
              CONTRACT_AMT, DESIGNER, DURATION,
              PROJ_NAME, DATE_OF_APPROVAL, SMAN_CODE,
              REVISION_NO, QUOT_REF, PLACE_OF_DLV,
              MEANS_TRANSPORT, MEANS_PAYMENTS,
              CONTACT_PER, CONTACT_NO,
              ALLOTTED_MAT_COST, JOB_APPROVED, APPROVED_BY,
              COMMISSION_AMT, CURR_CODE, FOR_AMOUNT,
              CONVERT_RATE, VAT_PERC, CONSULTANT
            )
            VALUES (?, ?, ?, ?, ?,  ?, ?, ?, ?, ?,  ?, ?, ?, ?, ?,  ?, ?, ?, ?, ?,  ?, ?, ?, ?, ?,  ?, ?)
            ON DUPLICATE KEY UPDATE
              START_DATE        = VALUES(START_DATE),
              CUST_CODE         = VALUES(CUST_CODE),
              LPO_NO            = VALUES(LPO_NO),
              LPO_DATE          = VALUES(LPO_DATE),
              CONTRACT_AMT      = VALUES(CONTRACT_AMT),
              DESIGNER          = VALUES(DESIGNER),
              DURATION          = VALUES(DURATION),
              PROJ_NAME         = VALUES(PROJ_NAME),
              DATE_OF_APPROVAL  = VALUES(DATE_OF_APPROVAL),
              SMAN_CODE         = VALUES(SMAN_CODE),
              REVISION_NO       = VALUES(REVISION_NO),
              QUOT_REF          = VALUES(QUOT_REF),
              PLACE_OF_DLV      = VALUES(PLACE_OF_DLV),
              MEANS_TRANSPORT   = VALUES(MEANS_TRANSPORT),
              MEANS_PAYMENTS    = VALUES(MEANS_PAYMENTS),
              CONTACT_PER       = VALUES(CONTACT_PER),
              CONTACT_NO        = VALUES(CONTACT_NO),
              ALLOTTED_MAT_COST = VALUES(ALLOTTED_MAT_COST),
              JOB_APPROVED      = COALESCE(VALUES(JOB_APPROVED), JOB_APPROVED),
              APPROVED_BY       = COALESCE(VALUES(APPROVED_BY), APPROVED_BY),
              COMMISSION_AMT    = VALUES(COMMISSION_AMT),
              CURR_CODE         = VALUES(CURR_CODE),
              FOR_AMOUNT        = VALUES(FOR_AMOUNT),
              CONVERT_RATE      = VALUES(CONVERT_RATE),
              VAT_PERC          = VALUES(VAT_PERC),
              CONSULTANT        = VALUES(CONSULTANT);
          `;

          await q(jobCardQuery, [
            jobNo,
            toMySQLDate(jobCard.startDate),
            jobCard.customerCode || null,
            jobCard.lpoNo || null,
            toMySQLDate(jobCard.lpoDate),
            jobCard.contractAmountGrossDHS || null,   // CONTRACT_AMT = Amount Gross (DHS)
            jobCard.engineerDesigner || null,
            jobCard.duration || null,
            jobCard.project || null,
            toMySQLDate(jobCard.dateOfApproval) || null,
            jobCard.sManCode || null,
            jobCard.revisionNo || null,
            jobCard.quotationRef || null,
            jobCard.placeOfDelivery || null,
            jobCard.meansOfTransport || null,
            jobCard.meansOfPayment || null,
            jobCard.contactPerson || null,
            jobCard.contactNo || null,
            jobCard.allottedMatCost || null,
            jobCard.jobApproved || null,
            jobCard.approvedBy || null,
            jobCard.commissionAgreed || null,
            currCode,                                  // CURR_CODE
            jobCard.contractAmountGross || null,       // FOR_AMOUNT = Cont.Amt. Frgn Curr
            convertRate,                               // CONVERT_RATE
            jobCard.vatPercent || null,
            jobCard.consultant || null,
          ]);

          // ---------- Step 2: job_panels — update / insert / delete only what changed ----------
          const existingRows = await q(`SELECT SR_NO FROM job_panels WHERE JOB_NO = ?`, [jobNo]);
          const existingSrNos = new Set(existingRows.map((r) => String(r.SR_NO).trim()));

          // 2a. panels taken off the grid — delete one by one so a panel in use can be named
          const removedSrNos = [...existingSrNos].filter((s) => !newSrNos.includes(s));
          const blocked = [];
          for (const srNo of removedSrNos) {
            try {
              await q(`DELETE FROM job_panels WHERE JOB_NO = ? AND SR_NO = ?`, [jobNo, srNo]);
            } catch (e) {
              if (e.code === 'ER_ROW_IS_REFERENCED_2' || e.errno === 1451) blocked.push(srNo);
              else throw e;
            }
          }
          if (blocked.length) {
            const err409 = new Error('panel in use');
            err409.status = 409;
            err409.userMessage =
              `Panel ${blocked.join(', ')} of job ${jobNo} cannot be removed — already used in purchases or other transactions. ` +
              `Put the panel back (same Panel No) and save again. Nothing was saved.`;
            throw err409;
          }

          // 2b. existing panels updated in place (keeps links from purchases etc.), new ones inserted
          for (const p of panels) {
            const srNo = String(p.srNo).trim();
            const vals = [p.panelRef ?? null, p.qty ?? null, p.drawNo ?? null, toMySQLDate(p.deliveryReq), p.remarks ?? null];
            if (existingSrNos.has(srNo)) {
              await q(
                `UPDATE job_panels SET PANEL_REF = ?, QTY = ?, DRAW_NO = ?, DELIVERY_REQ = ?, REMARKS = ?
                  WHERE JOB_NO = ? AND SR_NO = ?`,
                [...vals, jobNo, srNo],
              );
            } else {
              await q(
                `INSERT INTO job_panels (JOB_NO, SR_NO, PANEL_REF, QTY, DRAW_NO, DELIVERY_REQ, REMARKS)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [jobNo, srNo, ...vals],
              );
            }
          }
          console.log(`job_panels ${jobNo}: ${panels.length} kept/added, ${removedSrNos.length} removed`);

          // ---------- Step 3: Commit ----------
          conn.commit((err) => {
            if (err) {
              console.error("Commit Error:", err);
              return conn.rollback(() => {
                conn.release();
                res.status(500).json({ message: "Commit error", error: err });
              });
            }
            conn.release();
            console.log("*** Transaction committed successfully ***");
            res.json({ message: "Job card saved successfully" });
          });

        } catch (queryErr) {
          console.error("Query Error:", queryErr);
          conn.rollback(() => {
            conn.release();
            if (queryErr.userMessage) {
              return res.status(queryErr.status || 400).json({ message: queryErr.userMessage });
            }
            res.status(500).json({ message: queryErr.sqlMessage || "Query error", error: queryErr });
          });
        }
      });
    });

  } catch (err) {
    console.error("Server Error:", err);
    res.status(500).json({ message: "Server error", error: err });
  }
});

// ✅ Returns the next available JOB_NO (plain number, e.g. "1025") for
// pre-filling a new Job Card in ADD mode. CAST(...AS UNSIGNED) guards
// against any stray non-numeric JOB_NO values already in the table.
app.get("/api/jobcard-nextno", function (req, res) {
  const query = `SELECT COALESCE(MAX(CAST(JOB_NO AS UNSIGNED)), 0) + 1 AS nextJobNo FROM job_card`;
  connection.query(query, function (error, result) {
    if (error) {
      console.error("Error fetching next job no:", error);
      return res.status(500).json({ message: "Error fetching next job number" });
    }
    const nextJobNo = result?.[0]?.nextJobNo ?? 1;
    //  console.log("➡️ Next JOB_NO:", nextJobNo);
    res.json({ jobNo: String(nextJobNo) });
  });
});

app.post("/api/save-fpo", async (req, res) => {
  try {
    console.log("save-fpo ==>", req.body);
    const { lpoNet, lpoItems } = req.body;
    if (!lpoNet || !lpoItems || !Array.isArray(lpoItems) || lpoItems.length === 0) {
      return res.status(400).json({ message: "Invalid lpo data format" });
    }
    console.log("FPO Net 1 ==>", lpoNet);
    console.log("FPO Items ==>", lpoItems);
    connection.getConnection((err, conn) => {
      if (err) {
        console.error("Error getting connection:", err);
        return res.status(500).json({ message: "Error getting connection" });
      }

      conn.beginTransaction(async (err) => {
        if (err) {
          console.error("Transaction Error:", err);
          conn.release(); // Release the connection back to the pool
          return res.status(500).json({ message: "Transaction error", error: err });
        }

        try {
          // ✅ Step 1: Insert/Update NGP_NET table
          const netQuery = `
          INSERT INTO fpo_net (FPO_NO,FPO_DATE, SUP_CODE,YR_REF_NO,PAY_TERMS,FPO_NOTES,SMAN_CODE,AMOUNT) 
          VALUES (?, ?, ?, ?,?,?,?,?) 
          ON DUPLICATE KEY UPDATE 
          FPO_DATE= VALUES(FPO_DATE),
          SUP_CODE = VALUES(SUP_CODE),
          YR_REF_NO = VALUES(YR_REF_NO),
          PAY_TERMS = VALUES(PAY_TERMS),
          FPO_NOTES =  VALUES(FPO_NOTES),
          SMAN_CODE = VALUES(SMAN_CODE),
          AMOUNT = VALUES(AMOUNT);
          `;

          await new Promise((resolve, reject) => {
            conn.query(
              netQuery,
              [lpoNet.FpoNo, lpoNet.FpoDt, lpoNet.SupCd, lpoNet.YourRef, lpoNet.Payterms, lpoNet.FpoNotes, lpoNet.SmanCd, lpoNet.Amount],
              (err, result) => {
                if (err) {
                  return reject(err);
                }
                console.log("FPO_NET Insert/Update:", result);
                resolve(result);
              }
            );
          });
          // ✅ Step 2: Insert/Update NGP_ITEMS table
          const itemsQuery = `
              INSERT INTO fpo_items (FPO_NO, SR_NO, MAIN_SR_NO, ITEM_CODE, ITEM_NAME, QTY,UNIT, RATE)
              VALUES ? 
              ON DUPLICATE KEY UPDATE 
              ITEM_CODE = COALESCE(VALUES(ITEM_CODE), ITEM_CODE), 
              ITEM_NAME = COALESCE(VALUES(ITEM_NAME), ITEM_NAME), 
              QTY       = COALESCE(VALUES(QTY), QTY), 
              UNIT      = COALESCE(VALUES(UNIT),UNIT), 
              RATE      = COALESCE(VALUES(RATE), RATE);
            `;
          const values = lpoItems.map(row => [
            row.FPO_NO, row.SR_NO, row.MAIN_SR_NO, row.ITEM_CODE, row.ITEM_NAME,
            row.QTY, row.UNIT, row.RATE
          ]);

          await new Promise((resolve, reject) => {
            conn.query(itemsQuery, [values], (err, result) => {
              if (err) {
                return reject(err);
              }
              console.log("FPO_ITEMS Insert/Update:", result);
              resolve(result);
            });
          });


          conn.commit((err) => {
            if (err) {
              console.error("Commit Error:", err);
              return res.status(500).json({ message: "Commit error", error: err });
            }
            conn.release(); // Release the connection back to the pool
            res.json({ message: "FPO saved successfully!" });
          });

        } catch (error) {
          console.error("Transaction Failed:", error);
          conn.rollback(() => {
            conn.release(); // Release the connection back to the pool
            res.status(500).json({ message: "Transaction failed, rolled back", error });
          });
        };
      });
    });
  } catch (error) {
    console.log("Fpo save - internal error :", error)
    res.status(500).json({ message: "Internal Server Error", error });
  }
});
//
const NGP_GL = {
  TRAN_TYPE: "07",
  VAT_ACC: "142-004-0-002",
  DISC_ACC: "502-001-0-002",
  NARR1_MAX: 60, // set to the width of tran_acc.NARRATION1
};

// "1,234.50" / "" / null → 1234.5 / 0 / 0   (Discount arrives comma-formatted from the screen)
const ngpNum = (v) => {
  const n = Number(String(v ?? "").replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
};
const r2 = (n) => Math.round(n * 100) / 100;

const httpError = (status, message) => Object.assign(new Error(message), { status, userMessage: message });

// ── PJV number series ─────────────────────────────────────────────────────────
// Purchase Invoices and Non-Goods Purchases share ONE voucher series under
// TRAN_TYPE '07' (confirmed: 459 migrated NGP vouchers credit the supplier as 07).
// The next number therefore has to clear every place a PJV number can live.
// (Non-Stock Purchases post to tran_acc 07 on save, so they are covered by the
//  tran_acc term.)
const PJV_NO_WIDTH = 10;
const PJV_LOCK = "pjv_07_vchr_no";

const NEXT_PJV_SQL = `
  SELECT GREATEST(
    (SELECT IFNULL(MAX(CAST(VCHR_NO AS UNSIGNED)), 0)       FROM tran_acc WHERE TRAN_TYPE = '07'),
    (SELECT IFNULL(MAX(CAST(TRIM(PJV_NO) AS UNSIGNED)), 0)  FROM purchase_hdr),
    (SELECT IFNULL(MAX(CAST(PRCH_NO AS UNSIGNED)), 0)       FROM ngp_net)
  ) + 1 AS nextNo`;

const PJV_TAKEN_SQL = `
  SELECT EXISTS(SELECT 1 FROM ngp_net      WHERE PRCH_NO = ?)                        AS ngp,
         EXISTS(SELECT 1 FROM purchase_hdr WHERE TRIM(PJV_NO) = ?)                   AS pinv,
         EXISTS(SELECT 1 FROM tran_acc     WHERE TRAN_TYPE = '07' AND VCHR_NO = ?)   AS gl`;

const padPjv = (n) => String(n).padStart(PJV_NO_WIDTH, "0");

// Provisional number for a new NGP voucher (shown on screen; re-checked on save)
app.get("/api/ngp/next-no", (req, res) => {
  connection.query(NEXT_PJV_SQL, (err, rows) => {
    if (err) {
      console.error("ngp next-no:", err);
      return res.status(500).json({ message: err.sqlMessage || "Could not get next voucher no" });
    }
    res.json({ nextNo: padPjv(rows[0].nextNo) });
  });
});
//
app.get("/api/srv-dup-inv", (req, res) => {
  const invNo = (req.query.invNo || "").toString().trim();
  const supCode = (req.query.supCode || "").toString().trim();
  const srvNo = (req.query.srvNo || "").toString().trim();

  if (!invNo || !supCode) {
    return res.json({ duplicate: false, rows: [] });
  }

  const sql = `
    SELECT SRV_NO, SRV_DATE, INV_NO
    FROM srv_hdr
    WHERE TRIM(INV_NO)   = ?
      AND TRIM(SUP_CODE) = ?
      AND TRIM(SRV_NO)  <> ?
    ORDER BY SRV_DATE DESC
    LIMIT 5
  `;

  connection.query(sql, [invNo, supCode, srvNo], (err, rows) => {
    if (err) {
      console.error("srv-dup-inv error:", err);
      // Fail open: a broken check must never block data entry.
      return res.status(500).json({ duplicate: false, rows: [], error: err.message });
    }
    res.json({ duplicate: rows.length > 0, rows });
  });
});

//// Quote saves
app.post("/api/save-qtNotes", async (req, res) => {
  try {
    console.log("save-Quote-Notes ==>", req.body);
    const noteRows = req.body;
    if (!Array.isArray(noteRows) || noteRows.length === 0) {
      return res.status(400).json({ message: "Invalid Notes data format" });
    }

    const quotNo = noteRows[0].QUOT_NO;

    connection.getConnection((err, conn) => {
      if (err) {
        console.error("Error getting connection:", err);
        return res.status(500).json({ message: "Error getting connection" });
      }

      conn.beginTransaction(async (err) => {
        try {
          if (err) {
            console.error("Qt.Notes.Transaction Error:", err);
            conn.release();
            return res.status(500).json({ message: "Transaction error", error: err });
          }

          // Replace all notes for this quote — the grid always sends the
          // current full set of non-blank rows, not a delta.
          await new Promise((resolve, reject) => {
            conn.query("DELETE FROM quot_notes WHERE QUOT_NO = ?", [quotNo], (err, result) => {
              if (err) return reject(err);
              resolve(result);
            });
          });

          const notesQuery = `
              INSERT INTO quot_notes (QUOT_NO, SR_NO, NOT_ES)
              VALUES ?
            `;
          const values = noteRows.map(row => [
            row.QUOT_NO, row.SR_NO, row.NOT_ES
          ]);

          await new Promise((resolve, reject) => {
            conn.query(notesQuery, [values], (err, result) => {
              if (err) return reject(err);
              console.log("quot_notes Insert:", result);
              resolve(result);
            });
          });

          conn.commit((err) => {
            if (err) {
              console.error("Commit Error:", err);
              conn.rollback(() => conn.release());
              return res.status(500).json({ message: "Commit error", error: err });
            }
            conn.release();
            res.json({ message: "Notes saved successfully!" });
          });

        } catch (error) {
          console.error("Qt.Notes.Transaction Failed:", error);
          conn.rollback(() => {
            conn.release();
            res.status(500).json({ message: "Transaction failed, rolled back", error });
          });
        }
      });
    });
  } catch (error) {
    console.log("Qt.Notes save - internal error:", error);
    res.status(500).json({ message: "Qt.Notes save Internal Server Error", error });
  }
});
//tech details
app.post("/api/save-qtTechDtl", async (req, res) => {
  try {
    console.log("save-Quote-TechDtl ==>", req.body);
    const techRows = req.body;
    if (!Array.isArray(techRows) || techRows.length === 0) {
      return res.status(400).json({ message: "Invalid Tech Detail data format" });
    }

    const quotNo = techRows[0].QUOT_NO;

    connection.getConnection((err, conn) => {
      if (err) {
        console.error("Error getting connection:", err);
        return res.status(500).json({ message: "Error getting connection" });
      }

      conn.beginTransaction(async (err) => {
        try {
          if (err) {
            console.error("Qt.TechDtl.Transaction Error:", err);
            conn.release();
            return res.status(500).json({ message: "Transaction error", error: err });
          }

          await new Promise((resolve, reject) => {
            conn.query("DELETE FROM quot_technical_details WHERE QUOT_NO = ?", [quotNo], (err, result) => {
              if (err) return reject(err);
              resolve(result);
            });
          });

          const techQuery = `
              INSERT INTO quot_technical_details (QUOT_NO, PARA_ID, SR_NO, TECH_DETAIL_LINE)
              VALUES ?
            `;
          const values = techRows.map(row => [
            row.QUOT_NO, row.PARA_ID || null, row.SR_NO, row.TECH_DETAIL_LINE
          ]);

          await new Promise((resolve, reject) => {
            conn.query(techQuery, [values], (err, result) => {
              if (err) return reject(err);
              console.log("quot_technical_details Insert:", result);
              resolve(result);
            });
          });

          conn.commit((err) => {
            if (err) {
              console.error("Commit Error:", err);
              conn.rollback(() => conn.release());
              return res.status(500).json({ message: "Commit error", error: err });
            }
            conn.release();
            res.json({ message: "Tech Dtl saved successfully!" });
          });

        } catch (error) {
          console.error("Qt.TechDtl.Transaction Failed:", error);
          conn.rollback(() => {
            conn.release();
            res.status(500).json({ message: "Transaction failed, rolled back", error });
          });
        }
      });
    });
  } catch (error) {
    console.log("Qt.TechDtl save - internal error:", error);
    res.status(500).json({ message: "Qt.TechDtl save Internal Server Error", error });
  }
});

app.post("/api/save-qtDoc", async (req, res) => {
  try {
    console.log("save-Quote-Doc-Upload ==>", req.body);
    const lpoItems = req.body;
    if (!Array.isArray(lpoItems) || lpoItems.length === 0) {

      return res.status(400).json({ message: "Invalid Document Upload data format" });
    }

    console.log("Qt Doc.Upload Items ==>", lpoItems);
    connection.getConnection((err, conn) => {
      if (err) {
        console.error("Error getting connection:", err);
        return res.status(500).json({ message: "Error getting connection" });
      }

      conn.beginTransaction(async (err) => {
        try {
          if (err) {
            console.error("Qt.Doc.Transaction Error:", err);
            conn.release(); // Release the connection back to the pool
            return res.status(500).json({ message: "Transaction error", error: err });
          }

          // ✅ Step 2: Insert/Update NGP_ITEMS table
          const itemsQuery = `
              INSERT INTO quot_inq_docs (QUOT_NO, SR_NO, INQ_DOC)
              VALUES ? 
              ON DUPLICATE KEY UPDATE 
              INQ_DOC = COALESCE(VALUES(INQ_DOC), INQ_DOC)
            `;
          const values = lpoItems.map(row => [
            row.QUOT_NO, row.SR_NO, row.INQ_DOC
          ]);

          await new Promise((resolve, reject) => {
            conn.query(itemsQuery, [values], (err, result) => {
              if (err) {
                return reject(err);
              }
              console.log("quot_terms_ITEMS Insert/Update:", result);
              resolve(result);
            });
          });


          conn.commit((err) => {
            if (err) {
              console.error("Commit Error:", err);
              return res.status(500).json({ message: "Commit error", error: err });
            }
            conn.release(); // Release the connection back to the pool
            res.json({ message: "Quot Doc. saved successfully!" });
          });

        } catch (error) {
          console.error("Qout.Doc.Transaction Failed:", error);
          conn.rollback(() => {
            conn.release(); // Release the connection back to the pool
            res.status(500).json({ message: "Transaction failed, rolled back", error });
          });
        };
      });
    });
  } catch (error) {
    console.log("QT Doc  save - internal error :", error)
    res.status(500).json({ message: "Qt.Doc. save Internal Server Error", error });
  }
});
app.post("/api/save-qtTermsCond", (req, res) => {
  try {
    // Accept { QUOT_NO, rows } (new) or a plain array (old format)
    let quotNo, rows;
    if (Array.isArray(req.body)) {
      rows = req.body;
      quotNo = rows[0]?.QUOT_NO;
    } else {
      quotNo = req.body?.QUOT_NO;
      rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    }

    if (!quotNo) {
      return res.status(400).json({ message: "QUOT_NO is required" });
    }

    connection.getConnection((err, conn) => {
      if (err) {
        console.error("Error getting connection:", err);
        return res.status(500).json({ message: "Error getting connection" });
      }

      const query = (sql, params) =>
        new Promise((resolve, reject) => {
          conn.query(sql, params, (err, result) => (err ? reject(err) : resolve(result)));
        });

      const fail = (error, message) => {
        console.error(message, error);
        conn.rollback(() => {
          conn.release();
          res.status(500).json({ message, error });
        });
      };

      conn.beginTransaction(async (err) => {
        if (err) {
          conn.release();
          return res.status(500).json({ message: "Transaction error", error: err });
        }

        try {
          // Step 1: remove all existing terms for this quotation
          await query("DELETE FROM quot_terms_cond WHERE QUOT_NO = ?", [quotNo]);

          // Step 2: insert the rows currently in the grid
          if (rows.length) {
            const values = rows.map(row => [
              quotNo, row.SR_NO, row.TERMS_HDR, row.TERMS_DETAILS,
            ]);
            await query(
              "INSERT INTO quot_terms_cond (QUOT_NO, SR_NO, TERMS_HDR, TERMS_DETAILS) VALUES ?",
              [values]
            );
          }

          conn.commit((err) => {
            if (err) return fail(err, "Commit error");
            conn.release();
            res.json({ message: "Terms & Cond. saved successfully!" });
          });
        } catch (error) {
          fail(error, "Transaction failed, rolled back");
        }
      });
    });
  } catch (error) {
    console.log("QT Terms Cond save - internal error:", error);
    res.status(500).json({ message: "Internal Server Error", error });
  }
});

//
app.get("/api/InvStlByVchr/:tranType/:vchrNo", function (req, res) {
  connection.query(
    "select v.STLD_DOC, v.STLD_TYPE, DATE_FORMAT(v.STLD_DATE,'%d/%m/%Y') as STLD_DATE, " +
    " v.STLD_AMT, v.STLD_DBCR, v.ACC_CODE,h.JOB_NO" +
    " from adj_dtl v  LEFT JOIN fab_inv_hdr h " +
    " ON h.INV_NO = v.STLD_DOC where v.source_type = ? and v.source_doc = ?",
    [req.params.tranType, req.params.vchrNo],
    function (err, result) {
      if (err) { throw err; } else { res.json(result); }
    }
  );
});
///
// ---------------------------------------------------------------------------
// Voucher number allocation — server side, under a row lock.
//
// The entry screens still call /api/MaxVchrNo when they open, but that number
// is only a PREVIEW now. It is picked when the screen loads and held in the
// form until the user saves, which can be minutes later, so two users who open
// the same voucher type in that window both compute the same number. Whoever
// saved second used to win: these routes DELETE by (TRAN_TYPE, VCHR_NO) before
// inserting, so the second save silently destroyed the first user's voucher and
// replaced it with its own. No error, both users told "saved successfully".
//
// allocateVchrNo takes the number at SAVE time instead. FOR UPDATE locks the
// rows scanned for this TRAN_TYPE, so a second session blocks until the first
// commits and then reads a maximum that includes the row just written. The gap
// between reading and inserting is microseconds and nothing else can slip into
// it. Numbers stay gapless: a rollback consumes nothing.
//
// It only works on a single connection inside a transaction — called on the
// pool, or with autocommit on, the lock is released immediately and the race
// comes straight back.
// ---------------------------------------------------------------------------
const allocateVchrNo = (conn, tranType) =>
  new Promise((resolve, reject) => {
    conn.query(
      `SELECT COALESCE(MAX(CAST(VCHR_NO AS UNSIGNED)), 0) + 1 AS nextNo
         FROM vouchers
        WHERE TRAN_TYPE = ?`,
      [tranType],
      (err, rows) => {
        if (err) return reject(err);
        const next = Number(rows && rows[0] && rows[0].nextNo);
        if (!Number.isFinite(next) || next < 1) {
          return reject(new Error("allocateVchrNo: bad sequence for " + tranType));
        }
        resolve(String(next).padStart(10, "0"));
      }
    );
  });

//
// ── Settlements already applied by a voucher ───────────────────────────
// Used on EDIT so the Invoice Settlements grid can show what this voucher
// previously settled. adj_dtl is keyed by the SOURCE (paying) voucher.
app.get("/api/adjdtl/:tp/:vchr", (req, res) => {
  const sql =
    "SELECT SOURCE_TYPE, SOURCE_DOC, DATE_FORMAT(SOURCE_DATE,'%d/%m/%y') as SOURCE_DATE, ACC_CODE, " +
    "       STLD_TYPE, STLD_DOC, DATE_FORMAT(STLD_DATE,'%d/%m/%Y') as STLD_DATE, STLD_AMT, MAIN_SR_NO " +
    "FROM adj_dtl WHERE SOURCE_TYPE = ? AND SOURCE_DOC = ? " +
    "ORDER BY MAIN_SR_NO";
  connection.query(sql, [req.params.tp, req.params.vchr], (err, rows) => {
    if (err) {
      console.error("adj_dtl fetch failed:", err);
      return res.status(500).json({ message: "Error reading adj_dtl", error: err });
    }
    res.json(rows);
  });
});
///


app.post("/api/save-gtrn", async (req, res) => {
  try {
    const { netData, itemsData } = req.body; // Extract form data & grid rows from payload

    if (!netData || !itemsData || !Array.isArray(itemsData) || itemsData.length === 0) {
      return res.status(400).json({ message: "Invalid data format" });
    }
    console.log("GOODS TRANSFER=>**", netData);
    // Start transaction
    connection.getConnection((err, conn) => {
      if (err) {
        console.error("Error getting connection:", err);
        return res.status(500).json({ message: "Error getting connection" });
      }

      conn.beginTransaction(async (err) => {
        if (err) {
          console.error("Transaction Error:", err);
          conn.release(); // Release the connection back to the pool
          return res.status(500).json({ message: "Transaction error", error: err });
        }

        try {
          // ✅ Step 1: Insert/Update NGP_NET table
          // console.log("PjvNo, PjvDt==>", netData.PjvNo, netData.PjvDt);
          const netQuery = `
            INSERT INTO gtrn_hdr (GTRN_NO, GTRN_DATE,GTRN_NARRATION, LOC_FROM,LOC_TO) 
            VALUES (?, ?, ?,?,?) 
            ON DUPLICATE KEY UPDATE 
            GTRN_DATE= VALUES(GTRN_DATE),
            GTRN_NARRATION = VALUES(GTRN_NARRATION),
            LOC_FROM = VALUES(LOC_FROM),
            LOC_TO = VALUES(LOC_TO);
          `;

          await new Promise((resolve, reject) => {
            conn.query(
              netQuery,
              [netData.GtrnNo, netData.GtrnDt,
              netData.Narration, netData.LocFrom, netData.LocTo],
              (err, result) => {
                if (err) {
                  return reject(err);
                }
                console.log("gtrn_hdr Insert/Update:", result);
                resolve(result);
              }
            );
          });

          // ✅ Step 2: Insert/Update NGP_ITEMS table
          const itemsQuery = `
            INSERT INTO  gtrn_items (GTRN_NO, SR_NO, ITEM_CODE, LOC_FROM, LOC_TO,QTY)
            VALUES ? 
            ON DUPLICATE KEY UPDATE 
            ITEM_CODE = COALESCE(VALUES(ITEM_CODE), ITEM_CODE), 
            LOC_FROM = VALUES(LOC_FROM),
            LOC_TO = VALUES(LOC_TO),
            QTY = COALESCE(VALUES(QTY), QTY);
            `;

          const values = itemsData.map(row => [
            netData.GtrnNo, row.SR_NO, row.ITEM_CODE, netData.LocFrom, netData.LocTo, row.QTY
          ]);

          await new Promise((resolve, reject) => {
            conn.query(itemsQuery, [values], (err, result) => {
              if (err) {
                return reject(err);
              }
              console.log("GTRN_ITEMS (items) Insert/Update:", result);
              resolve(result);
            });
          });

          // ✅ Commit transaction if everything is successful
          conn.commit((err) => {
            if (err) {
              console.error("Commit Error:", err);
              return res.status(500).json({ message: "Commit error", error: err });
            }
            conn.release(); // Release the connection back to the pool
            res.json({ message: "Data saved successfully!" });
          });

        } catch (error) {
          console.error("Transaction Failed:", error);
          conn.rollback(() => {
            conn.release(); // Release the connection back to the pool
            res.status(500).json({ message: "Transaction failed, rolled back", error });
          });
        }
      });
    });
  } catch (error) {
    console.error("Server Error:", error);
    res.status(500).json({ message: "Internal Server Error", error });
  }
});

// Sample API: Get supplier list from MySQL database
app.get("/api/suplst", function (req, res) {
  console.log("Supplier List Request  (lov)");
  //const tableName= "SUP_MST";
  // Query to fetch supplier data from MySQL database
  connection.query(
    "SELECT SUP_CODE, SUP_NAME, SUP_ADR1, SUP_ADR2, SUP_ADR3, SUP_TEL1, " +
    " SUP_PERS,VAT_REG_NO,CN_CODE , DATE_FORMAT(START_DT , '%d/%m/%Y') AS START_DT " +
    " FROM sup_mst ORDER BY SUP_code",
    function (err, results, fields) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }
      //console.log(results);
      // Return the query result as a JSON response
      res.json(results);
    }
  );
});

// Sample API: Get supplier list from MySQL database
app.get("/api/paymentlov", function (req, res) {
  console.log("Supplier List Request  (lov)");
  //const tableName= "SUP_MST";
  // Query to fetch supplier data from MySQL database
  connection.query(
    "SELECT SUP_CODE, SUP_NAME, SUP_ADR1, SUP_ADR2, SUP_ADR3, SUP_TEL1, " +
    " SUP_PERS,VAT_REG_NO,CN_CODE  " +
    " FROM sup_mst ORDER BY SUP_NAME",
    function (err, results, fields) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }
      //console.log(results);
      // Return the query result as a JSON response
      res.json(results);
    }
  );
});

app.get("/api/cmpdetails", function (req, res) {
  // const tableName= "COMPANY";
  connection.query(
    "SELECT NAME, PLACE, ADDRESS1, ADDRESS2, PHONE, FAX, EMAIL, " +
    "LOGO_FILENAME, INV_LOGO_FILENAME FROM company",

    function (err, results, fields) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }

      // Return the query result as a JSON response
      res.json(results);

    }
  );
});

app.get("/api/SupAgeingInv", function (req, res) {
  const as_at_date = req.query.as_at_date || new Date().toISOString().split("T")[0];
  const p_cus = req.query.p_cus ? req.query.p_cus.trim().toUpperCase() : null;

  connection.query("CALL SP_SUP_AGEING_INV(?, ?)", [as_at_date, p_cus], function (err, results) {
    if (err) {
      console.error("SP_SUP_AGEING_INV:", err);
      return res.status(500).json({ message: err.sqlMessage || err.message });
    }
    res.json(results[0]);
  });
});

app.get("/api/CusAgeingInv", function (req, res) {
  const as_at_date = req.query.as_at_date ||
    new Date().toISOString().split('T')[0];
  const p_sman = req.query.p_sman ? req.query.p_sman.trim().toUpperCase() : null;
  const p_cus = req.query.p_cus ? req.query.p_cus.trim().toUpperCase() : null;

  console.log("CusAgeingInv", { as_at_date, p_sman, p_cus });

  connection.query(
    "CALL SP_CUS_AGEING_INV(?, ?, ?)",
    [as_at_date, p_sman, p_cus],
    function (err, results) {
      if (err) {
        console.error("Error executing query:", err);
        return res.status(500).send("Error executing query.");
      }

      console.log("Query results:", results);

      // SP results come in results[0]
      res.json(results[0]);
    }
  );
});
app.get("/api/custst/:p_cus/:as_on_date", function (req, res) {
  const as_on_date = req.params.as_on_date || new Date().toISOString().split('T')[0];
  const p_cus = req.params.p_cus ? req.params.p_cus.trim().toUpperCase() : null;

  console.log("CustSt ==>", { as_on_date, p_cus });

  let sql = "SELECT a.CUST_CODE, t.TYPE_ABBR as TRAN_TYPE, a.VCHR_NO, DATE_FORMAT(a.DATTE,'%d/%m/%y') AS DATTE," +
    " a.NAR, a.DR_AMT, a.CR_AMT,a.DR_AMT - a.CR_AMT AS INV_BAL, a.BALANCE, a.JOB_NO," +

    // Due date is not stored. Where the invoice carries credit terms it is
    // INV_DATE + CR_DAYS; DO_DATE remains the fallback for invoices with none.
    " CASE WHEN COALESCE(b.CR_DAYS,0) >= 0" +
    "      THEN DATE_FORMAT(DATE_ADD(b.INV_DATE, INTERVAL IFNULL(b.CR_DAYS, 0) DAY),'%d/%m/%y')" +
    "      ELSE '' " +
    " END AS DUE_DATE " +
    " FROM v_cust_outstanding_bill a Left Outer join fab_inv_hdr b on (a.vchr_no = b.Inv_no)    " +
    "   left outer join tran_type t on a.tran_type = t.tran_type WHERE a.DATTE <= ? ";
  let params = [as_on_date];

  // ✅ Only add ACC_CODE filter if p_cus is provided
  if (p_cus) {
    sql += " AND a.CUST_CODE = ?";
    params.push(p_cus);
  }

  console.log("SQL ==>", sql, params);

  connection.query(sql, params, function (err, results) {
    if (err) {
      console.error("Error executing query:", err);
      return res.status(500).send("Error executing query.");
    }
    console.log("Query results count:", results.length);
    res.json(results);
  });
});

app.get("/api/supst/:p_cus/:as_on_date", function (req, res) {
  const as_on_date = req.params.as_on_date || new Date().toISOString().split('T')[0];
  const p_cus = req.params.p_cus ? req.params.p_cus.trim().toUpperCase() : null;

  console.log("SupSt ==>", { as_on_date, p_cus });

  let sql = "SELECT ACC_CODE, TRAN_TYPE, VCHR_NO, DATE_FORMAT(DATTE,'%d/%m/%y') AS DATTE," +
    "  DR_AMT, CR_AMT, BALANCE, NAR" +
    " FROM v_sup_outstanding_bill" +
    " WHERE DATTE <= ?";
  let params = [as_on_date];

  // ✅ Only add ACC_CODE filter if p_cus is provided
  if (p_cus) {
    sql += " AND ACC_CODE = ?";
    params.push(p_cus);
  }

  console.log("SQL ==>", sql, params);

  connection.query(sql, params, function (err, results) {
    if (err) {
      console.error("Error executing query:", err);
      return res.status(500).send("Error executing query.");
    }
    console.log("Query results count:", results.length);
    res.json(results);
  });
});


app.get("/api/InvStlCust/:custcd", function (req, res) {
  console.log("InvStlCust", req.params.custcd);
  connection.query(
    "SELECT  v.CUST_CODE, v.VCHR_NO DOC_NO, v.TRAN_TYPE DOC_TYPE,DATE_FORMAT(v.DATTE,'%d/%m/%Y') DOC_DATE, v.NAR," +
    "v.DR_AMT, v.CR_AMT, v.BALANCE INV_AMT,h.JOB_NO " +
    "FROM v_cust_outstanding_bill  v LEFT JOIN fab_inv_hdr h ON h.INV_NO = v.VCHR_NO WHERE v.CUST_CODE = ?",
    [req.params.custcd],
    function (err, results) {
      if (err) {
        console.error("Error executing query:", err);  // Include the actual error
        return res.status(500).send("Error executing query.");
      }

      // Log the results (optional)
      console.log("Query results InvStlCust:", results);

      // Send the results as JSON
      res.json(results);
    }
  );
});

app.get("/api/InvStlSup/:custcd", function (req, res) {
  // On EDIT the screen passes the voucher being edited (srcType/srcDoc).
  //
  // Leg 1: outstanding bills this voucher did NOT settle — the original query.
  // Leg 2: bills this voucher DID settle, rebuilt from v_sup_unpaid_inv with
  //   the same grouping as v_sup_outstanding_bill but without its
  //   HAVING (SUM(Cr_amt) - SUM(Dr_amt)) <> 0, which is what dropped a bill
  //   settled to zero. DR_AMT comes back net of this voucher (i.e. what OTHER
  //   vouchers settled) and OWN_STL carries its own amount for Cur.Stlmnt.
  //
  // The NOT EXISTS on leg 1 keeps a PARTLY settled bill — still outstanding,
  // so leg 1 would also return it — from appearing twice in the grid.
  //
  // On ADD both params are empty: NOT EXISTS never matches and leg 2's inner
  // join returns nothing, so the result is identical to the old query.
  const srcType = req.query.srcType || "";
  const srcDoc = req.query.srcDoc || "";
  console.log("InvStlSup", req.params.custcd, srcType, srcDoc);

  connection.query(
    "SELECT v.ACC_CODE SUP_CODE, v.VCHR_NO DOC_NO, v.TRAN_TYPE DOC_TYPE, " +
    "       DATE_FORMAT(v.DATTE,'%d/%m/%Y') DOC_DATE, v.NAR, " +
    "       v.DR_AMT, v.CR_AMT, v.BALANCE INV_AMT, 0 OWN_STL, v.DATTE SORT_DT " +
    "FROM v_sup_outstanding_bill v " +
    "WHERE v.ACC_CODE = ? AND v.BALANCE > 0 " +
    "  AND NOT EXISTS (SELECT 1 FROM adj_dtl a " +
    "                   WHERE a.SOURCE_TYPE = ? AND a.SOURCE_DOC = ? " +
    "                     AND a.STLD_DOC = v.VCHR_NO AND a.STLD_TYPE = v.TRAN_TYPE) " +
    "UNION ALL " +
    "SELECT i.Acc_code, i.Vchr_no, i.Tran_type, " +
    "       DATE_FORMAT(i.Datte,'%d/%m/%Y'), MAX(i.nar), " +
    "       SUM(i.Dr_amt) - o.own_stl, SUM(i.Cr_amt), " +
    "       SUM(i.Cr_amt) - SUM(i.Dr_amt) + o.own_stl, o.own_stl, i.Datte " +
    "FROM v_sup_unpaid_inv i " +
    "JOIN (SELECT STLD_DOC, STLD_TYPE, SUM(STLD_AMT) own_stl " +
    "        FROM adj_dtl " +
    "       WHERE SOURCE_TYPE = ? AND SOURCE_DOC = ? " +
    "       GROUP BY STLD_DOC, STLD_TYPE) o " +
    "  ON o.STLD_DOC = i.Vchr_no AND o.STLD_TYPE = i.Tran_type " +
    "WHERE i.Acc_code = ? " +
    "GROUP BY i.Acc_code, i.Tran_type, i.Vchr_no, i.Datte, o.own_stl " +
    "ORDER BY SORT_DT",
    [req.params.custcd, srcType, srcDoc, srcType, srcDoc, req.params.custcd],
    function (err, results) {
      if (err) {
        console.error("Error executing query:", err);
        return res.status(500).send("Error executing query.");
      }
      res.json(results);
    }
  );
});

///
//rest api to get all results
/* connection.query('select SUP_CODE, SUP_NAME, SUP_ADR1, SUP_ADR2, SUP_ADR3,  SUP_TEL1 ,EMAIL from SUP_MST ORDER BY SUP_NAME', function (error, results, fields) {
   if (error) throw error;
   res.end(JSON.stringify(results));
 });
});*/

//rest api to get a single employee data
app.get("/api/supplier/:id", function (req, res) {

  // console.log("Supplier Edit ");
  connection.query(
    "select SUP_CODE, SUP_NAME, SUP_ADR1, SUP_ADR2, SUP_ADR3,  SUP_TEL1 ," +
    "SUP_FAX1,EMAIL,SUP_PERS, CN_CODE ,LPO_LIMIT, CR_LIMIT,CR_PERIOD, VAT_REG_NO FROM sup_mst WHERE SUP_CODE=?",
    [req.params.id],

    function (err, result) {
      if (err) {
        throw error;
      }
      // console.log("Supplier  selected ", result);
      res.json(result);
    }
  );
});
app.get("/api/sup-next-code/:id", function (req, res) {

  console.log("Supplier NextCode ");
  const Name1 = req.params.id[0].trimStart();
  console.log("Supplier NextCode 1st Chr=", Name1);
  connection.query(
    "select Max(Substr(SUP_CODE,3,10))+1 As Sup_Code_Next " +
    " FROM sup_mst WHERE SUBSTR(LTRIM(SUP_NAME),1,1) =?",
    [Name1],

    function (err, result) {
      if (err) {
        throw error;
      }
      console.log("Next Sup code ", result);
      const nextCode = String(result[0]?.Sup_Code_Next || "1").padStart(4, "0");
      const newCode = "1" + Name1 + nextCode;



      console.log("New Sup code ", newCode);
      res.json(newCode);
    }
  );
});
// INSERT /UPDATE SUPPLIER 
app.post("/api/sup-save", async (req, res) => {

  const {
    SUP_CODE, SUP_NAME, SUP_ADR1, SUP_ADR2, SUP_ADR3, SUP_ADR4, SUP_ABBR, SUP_PIN,
    SUP_TEL1, SUP_FAX1, SUP_PERS, CN_CODE, SUP_TEL2, SUP_FAX2, SUP_TLX, SUP_ABR,
    OP_BAL, OP_DBCR, LOCAL_OVR, EMAIL, LPO_LIMIT, VAT_REG_NO, CR_LIMIT, CR_PERIOD
  } = req.body;
  console.log("Supplier  Save ", req.body);
  const sql = `
      INSERT INTO sup_mst 
      (SUP_CODE, SUP_NAME, SUP_ADR1, SUP_ADR2, SUP_ADR3, SUP_ADR4, SUP_ABBR, SUP_PIN, 
      SUP_TEL1, SUP_FAX1, SUP_PERS, CN_CODE, SUP_TEL2, SUP_FAX2, SUP_TLX, SUP_ABR, 
      OP_BAL, OP_DBCR, LOCAL_OVR, EMAIL, LPO_LIMIT, VAT_REG_NO, CR_LIMIT, CR_PERIOD) 
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) 
      ON DUPLICATE KEY UPDATE 
      SUP_NAME = VALUES(SUP_NAME), 
      SUP_ADR1 = VALUES(SUP_ADR1), 
      SUP_ADR2 = VALUES(SUP_ADR2), 
      SUP_ADR3 = VALUES(SUP_ADR3), 
      SUP_ADR4 = VALUES(SUP_ADR4), 
      SUP_ABBR = VALUES(SUP_ABBR), 
      SUP_PIN = VALUES(SUP_PIN), 
      SUP_TEL1 = VALUES(SUP_TEL1), 
      SUP_FAX1 = VALUES(SUP_FAX1), 
      SUP_PERS = VALUES(SUP_PERS), 
      CN_CODE = VALUES(CN_CODE), 
      SUP_TEL2 = VALUES(SUP_TEL2), 
      SUP_FAX2 = VALUES(SUP_FAX2), 
      SUP_TLX = VALUES(SUP_TLX), 
      SUP_ABR = VALUES(SUP_ABR), 
      OP_BAL = VALUES(OP_BAL), 
      OP_DBCR = VALUES(OP_DBCR), 
      LOCAL_OVR = VALUES(LOCAL_OVR), 
      EMAIL = VALUES(EMAIL), 
      LPO_LIMIT = VALUES(LPO_LIMIT), 
      VAT_REG_NO = VALUES(VAT_REG_NO), 
      CR_LIMIT = VALUES(CR_LIMIT), 
      CR_PERIOD = VALUES(CR_PERIOD)
  `;

  const values = [
    SUP_CODE, SUP_NAME, SUP_ADR1, SUP_ADR2, SUP_ADR3, SUP_ADR4, SUP_ABBR, SUP_PIN,
    SUP_TEL1, SUP_FAX1, SUP_PERS, CN_CODE, SUP_TEL2, SUP_FAX2, SUP_TLX, SUP_ABR,
    OP_BAL, OP_DBCR, LOCAL_OVR, EMAIL, LPO_LIMIT, VAT_REG_NO, CR_LIMIT, CR_PERIOD
  ];

  connection.query(sql, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating supplier:", err);
      return res.status(500).json({ error: "Database operation failed" });
    }
    res.status(201).json({ message: "Supplier saved successfully", affectedRows: result.affectedRows });
  });
});
//delete Sup DELETE RECORD
app.delete("/api/supDelete/:id", function (req, res, next) {
  var sql = "DELETE FROM sup_mst WHERE SUP_CODE = ?";
  connection.query(sql, [req.params.id], function (err, result) {
    if (err) throw err;
    console.log("Number of records deleted: " + result.affectedRows);
    conn.close();
  });
});

//main menu
// GET /api/menu
app.get("/api/menu", (req, res) => {
  console.log("Fetching menu items...");

  const menuQuery = `
    SELECT id, menu_group, parent_id, level, sort_order, item_key, label, 
           icon, href, reg_type, is_divider, divider_label, is_active, module_code
    FROM menu_items
    WHERE is_active = 1
    ORDER BY menu_group ASC, sort_order ASC
  `;

  connection.query(menuQuery, (err, result) => {
    if (err) {
      console.error("Database query error (menu):", err);
      return res.status(500).json({ error: "Failed to fetch menu items" });
    }

    if (result && result.length > 0) {
      res.json(result);
    } else {
      res.status(404).json({ message: "No active menu items found" });
    }
  });
});

//rest api for CUSTOMERS
// Fetch a customer by ID


app.get("/api/customers/:id", (req, res) => {
  const { id } = req.params;
  console.log('/api/customers/' + id);
  connection.query("SELECT * FROM cus_mst WHERE CUST_CODE = ?", [id], (err, result) => {
    if (err) return res.status(500).json({ error: err });

    if (result.length > 0) {
      const { START_DT, ...filteredResult } = result[0]; // Remove START_DT from the result
      //  console.log('Customers:', result)
      res.json(filteredResult);
    } else {
      res.status(404).json({ error: "Customer not found" });
    }
  });
});

app.get("/api/cuslst", function (req, res) {
  console.log("Cuslist");
  // const tableName= "cus_mst";
  connection.query(

    "select CUST_CODE, CUST_NAME, CUST_ADR1,CUST_ADR2, CUST_ADR3," +
    "CONTACT_PR, CN_CODE,CUS_ABBR,CUS_ABBR2, CUS_TEL1 ,CUS_TEL2," +
    "CUS_FAX1,CUS_FAX2,CR_LIMIT,PAYMENT_TERMS,SMAN_CODE,CUS_GRADE_CODE," +
    "CUS_LICENSE_FILE,CUS_LICENSE_EXPIRY,CUS_QUOTE_LIMIT,CUS_LIC_EXP_ALLOW," +
    "BLOCK_DO,CR_TERMS,VAT_REG_NO, NATION_CODE, EMAIL , START_DT " +
    " from cus_mst ",
    {},

    function (err, results, fields) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }

      // Return the query result as a JSON response
      //  console.log(results);
      res.json(results);
    }
  );
});

app.get("/api/cuslovdropdown", function (req, res) {
  console.log("CusLOV Dropdown");

  connection.query(
    "select CUST_CODE, LTRIM(CUST_NAME) CUST_NAME, CUST_ADR1" +
    " from cus_mst   ORDER BY LTRIM(CUST_NAME)",

    function (error, results, fields) {
      if (error) throw error;
      res.json(results);

    }
  );
});

app.get("/api/cuslov/:cname", function (req, res) {
  connection.query(
    "select CUST_CODE, LTRIM(CUST_NAME) CUST_NAME, CUST_ADR1" +
    " from cus_mst  WHERE CUST_NAME LIKE :1 ORDER BY LTRIM(CUST_NAME)",
    [req.params.cname === "*" ? "%" : req.params.cname + "%"],

    function (error, results, fields) {
      if (error) console.error("Error executing query: ", err.message);
      return res.status(500).send("Error executing query.");
    },
    res.json(results)

  );
});
//col === "screwdriver" ? " selected " : "")
app.get("/api/customer/:id", function (req, res) {
  console.log("Customer Edit 1", req.params.id);

  const sql = `
    SELECT CUST_CODE, CUST_NAME, CUST_ADR1, CUST_ADR2,PP_EXPIRY, VISA_EXPIRY,CUS_LICENSE_EXPIRY ,PAYMENT_TERMS 
    FROM cus_mst
    WHERE CUST_CODE = ?
  `;

  connection.query(sql, [req.params.id], function (error, results) {
    if (error) {
      console.error("DB Error:", error);
      res.status(500).json({ error: "Internal Server Error" });

    } else {
      console.log(results);
      res.json(results);
    }
  });
});


//

app.get("/api/MaxVchrNo/:Tp", function (req, res) {
  console.log("MaxVchrNo TranType(Tp)", req.params.Tp);
  // var pool = orcl1.getPool();
  // pool.getConnection(function (err, conn) {
  //
  if (req.params.Tp == "SIV") {
    connection.query(
      "select MAX(SIV_NO)   MXVCHR  FROM siv_hdr ",
      [],

      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max SRV", result[0]?.MXVCHR);
          //res.end(JSON.stringify(result.rows));
          const maxValue = String(Number(result[0]?.MXVCHR) + 1).padStart(10, '0');
          res.json({ maxValue });
          // res.json(result);
          // conn.close();
        }
      }
    );
  } else if (req.params.Tp == "SIVCON") {
    connection.query(
      "select MAX(SIV_NO)   MXVCHR  FROM siv_hdr_cons",


      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max SRV", result[0]?.MXVCHR);
          //res.end(JSON.stringify(result.rows));
          const maxValue = String(Number(result[0]?.MXVCHR) + 1).padStart(10, '0');
          res.json({ maxValue });
          // res.json(result);
          // conn.close();
        }
      }
    );

  } else if (req.params.Tp == "SRV") {
    connection.query(
      "select MAX(SRV_NO)   MXVCHR  FROM srv_hdr ",


      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max SRV", result[0]?.MXVCHR);
          //res.end(JSON.stringify(result.rows));
          const maxValue = String(Number(result[0]?.MXVCHR) + 1).padStart(10, '0');
          res.json({ maxValue });
          // res.json(result);
          // conn.close();
        }
      }
    );
  } else if (req.params.Tp == "SRVNS") {
    connection.query(
      "select MAX(SRV_NO)   MXVCHR  FROM srv_hdr_ns ",


      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max SRV", result[0]?.MXVCHR);
          //res.end(JSON.stringify(result.rows));
          const maxValue = String(Number(result[0]?.MXVCHR) + 1).padStart(10, '0');
          res.json({ maxValue });
          // res.json(result);
          // conn.close();
        }
      }
    );
  }
  else if (req.params.Tp == "FABDO") {
    connection.query(
      "select MAX(INV_NO)   MXVCHR  FROM fab_do_hdr ",


      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max Fab Do", result[0]?.MXVCHR);
          //res.end(JSON.stringify(result.rows));
          const maxValue = String(Number(result[0]?.MXVCHR) + 1).padStart(10, '0');
          res.json({ maxValue });
          // res.json(result);
          // conn.close();
        }
      }
    );
  }
  else if (req.params.Tp == "FABINV") {
    connection.query(
      "select MAX(INV_NO)   MXVCHR  FROM fab_inv_hdr ",


      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max Fab Inv.No.", result[0]?.MXVCHR);
          //res.end(JSON.stringify(result.rows));
          const maxValue = String(Number(result[0]?.MXVCHR) + 1).padStart(10, '0');
          res.json({ maxValue });
          // res.json(result);
          // conn.close();
        }
      }
    );
  }
  else if (req.params.Tp == "SADJ") {
    connection.query(
      "SELECT IFNULL(MAX(SUBSTR(VCHR_NO,4,7)), 0) AS MXVCHR FROM stk_adj_hdr",
      [],

      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max SADJ", result);
          res.json(result);
          //      conn.close();
        }
      }
    );
  } else if (req.params.Tp == "PRET") {
    connection.execute(
      "select Lpad(MAX(SUBSTR(VCHR_NO,1,6)+1) ||'RLV1',10,'0') MXVCHR  FROM pret_hdr ",
      [],

      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max PRET", result);
          res.end(JSON.stringify(result.rows));
          // conn.close();
        }
      }
    );
  } else {
    connection.query(
      "SELECT MAX(VCHR_NO) AS MXVCHR FROM tran_acc WHERE TRAN_TYPE = ? AND SUBSTR(VCHR_NO, 1, 1) < 'A' AND YEAR(DATTE) >= 2025",
      [req.params.Tp],

      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Max Vchr (tran_acc):", result);
          res.json(result);
          //  res.end(JSON.stringify(result.rows));
          //  conn.close();
        }
      }
    );
  }
});


// lpoitems
app.get("/api/lpoitemget", function (req, res) {
  console.log(req.params);
  connection.query(
    "select LPO_NO,SR_NO, JOB_NO, ITEM_CODE,ITEM_NAME, PART_NO,QTY, UNIT,JOB_NO," +
    "RATE " +
    "FROM lpo_items ",
    [req.params.id],
    function (error, results, fields) {
      if (error) throw error;
      //console.log(results);
      res.end(JSON.stringify(results));
      conn.close();
      //FROM cus_mst WHERE CUST_CODE=?
    }
  );
});
app.get("/api/invadj/:tp/:vchr", function (req, res) {
  console.log("vouchers", req.params);

  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "select SOURCE_TYPE,SOURCE_DOC,DATE_FORMAT(SOURCE_DATE,'%d/%m/%Y') AS SOURCE_DATE , ACC_CODE,STLD_DOC ,STLD_TYPE, STLD_AMT " +
      "FROM adj_dtl WHERE SOURCE_TYPE = :1 AND SOURCE_DOC =:2 ",
      [req.params.tp, req.params.vchr],
      {
        outFormat: orcl1.OBJECT,
      },
      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Oracle Adj Dtl", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});
app.get("/api/vouchers/:tp/:vchr", function (req, res) {
  console.log("vouchers", req.params);
  connection.query(  //DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') AS
    "select a.TRAN_TYPE,a.VCHR_NO,DATE_FORMAT(a.DATTE, '%d/%m/%Y') AS DATTE, a.CUST_CODE,a.CUR_CODE, a.CONV_RATE, " +
    "a.PAID_TO ,a.NARRATION1,a.PAID_TO, a.ACC_CODE, b.CUST_NAME ,c.ACC_HEAD , a.AMOUNT, a.AMOUNT_FRGN" +
    " FROM vouchers a " +
    " LEFT OUTER JOIN  cus_mst b ON a.CUST_CODE = b.CUST_CODE " +
    " LEFT OUTER JOIN acc_mst c ON a.ACC_CODE = c.ACC_CODE " +
    " WHERE a.TRAN_TYPE = ? AND a.VCHR_NO =?   ",
    [req.params.tp, req.params.vchr],
    function (err, results, fields) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }

      // Return the query result as a JSON response
      console.log(results);
      res.json(results);
    }
  );
});
app.get("/api/payvouchers/:tp/:vchr", function (req, res) {
  console.log("vouchers", req.params);
  connection.query(  //DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') AS
    "select a.TRAN_TYPE,a.VCHR_NO,DATE_FORMAT(a.DATTE, '%d/%m/%Y') AS DATTE, a.CUST_CODE," +
    "a.PAID_TO ,a.NARRATION1,a.PAID_TO, a.ACC_CODE, b.SUP_NAME ,c.ACC_HEAD ," +
    " a.AMOUNT, a.AMOUNT_FRGN,a.VCHR_TYPE,a.CUR_CODE,a.CONV_RATE " +
    " FROM vouchers a " +
    " LEFT OUTER JOIN  sup_mst b ON a.CUST_CODE = b.SUP_CODE " +
    " LEFT OUTER JOIN acc_mst c ON a.ACC_CODE = c.ACC_CODE " +
    " WHERE a.TRAN_TYPE = ? AND a.VCHR_NO =?   ",
    [req.params.tp, req.params.vchr],
    function (err, results, fields) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }

      // Return the query result as a JSON response
      console.log(results);
      res.json(results);
    }
  );
});

app.get('/api/bankRecon/edit/:docNo', async (req, res) => {
  const { docNo } = req.params;

  try {
    // ─── Fetch Header ────────────────────────────────────────────────────
    connection.query(
      `SELECT DOC_NO,BANK_CODE,DATE_FORMAT(CLOS_DT,'%Y-%m-%d') as CLOS_DT,
      STMT_BAL,CHQ_DPST,CHQ_INS,DATE_FORMAT(START_DT,'%Y-%m-%d') AS START_DT 
       FROM bnkrcnl_hdr WHERE DOC_NO = ?`,
      [docNo],
      (err, headerRows) => {
        if (err) {
          console.error('Error fetching header:', err);
          return res.status(500).json({ error: 'Database error', details: err.message });
        }

        if (headerRows.length === 0) {
          return res.status(404).json({ error: 'Document not found' });
        }

        // ─── Fetch Detail ────────────────────────────────────────────────
        connection.query(
          `SELECT DOC_NO,SR_NO,BANK_CODE,VCHR_NO, DATE_FORMAT(DATTE,'%d/%m/%Y') as DATTE,NARRATION,
          CHQ_NO,CHQ_DATE,DEBIT,CREDIT,CLEARED AS IS_CLEARED, 
          DATE_FORMAT(CLOS_DT,'%d/%m/%Y') as CLEARED_DATE
           FROM bnkrcnl_dtl WHERE DOC_NO = ? ORDER BY SR_NO`,
          [docNo],
          (err, detailRows) => {
            if (err) {
              console.error('Error fetching detail:', err);
              return res.status(500).json({ error: 'Database error', details: err.message });
            }

            // ─── Fetch Deposits ──────────────────────────────────────────
            connection.query(
              `SELECT DOC_NO,SR_NO,date_format(DEPOSIT_DATE,'%d/%m/%Y') as DEPOSIT_DATE,
                   CHQ_NO,DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') AS CHQ_DATE,AMOUNT,
                   DATE_FORMAT(CLEARED_DATE,'%d/%m/%Y') AS CLEARED_DATE
                   FROM deposit_notin_ledger WHERE DOC_NO = ? ORDER BY SR_NO`,
              [docNo],
              (err, depositRows) => {
                if (err) {
                  console.error('Error fetching deposits:', err);
                  return res.status(500).json({ error: 'Database error', details: err.message });
                }

                // ─── Fetch Withdrawals ───────────────────────────────────
                connection.query(
                  `SELECT DOC_NO,SR_NO,date_format(WDRAW_DATE,'%d/%m/%Y') as WDRAW_DATE,
                   CHQ_NO,DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') AS CHQ_DATE,AMOUNT,
                   DATE_FORMAT(CLEARED_DATE,'%d/%m/%Y') AS CLEARED_DATE
                   FROM withdrawal_notin_ledger WHERE DOC_NO = ? ORDER BY SR_NO`,
                  [docNo],
                  (err, withdrawalRows) => {
                    if (err) {
                      console.error('Error fetching withdrawals:', err);
                      return res.status(500).json({ error: 'Database error', details: err.message });
                    }

                    // ─── Return all together ─────────────────────────────
                    return res.status(200).json({
                      success: true,
                      header: headerRows[0],
                      ledgerRows: detailRows,
                      depositRows: depositRows,
                      withdrawalRows: withdrawalRows,
                    });
                  }
                );
              }
            );
          }
        );
      }
    );
  } catch (err) {
    console.error('bankRecon fetch error:', err);
    return res.status(500).json({ success: false, message: 'Fetch failed.', error: err.message });
  }
});


app.get("/api/bankRecon/ledger/", function (req, res) {

  const { bankCode, startDate, endDate } = req.query;

  console.log("Bank Reco:", bankCode, startDate, endDate);
  connection.query(
    "select a.TRAN_TYPE AS TRAN_TYPE,a.VCHR_NO AS VCHR_NO ," +
    "DATE_FORMAT(a.DATTE,'%d/%m/%Y') as DATTE, " +
    " a.NARRATION1 AS DETAILS," +
    " a.CHQ_NO as CHQ_NO,DATE_FORMAT(a.CHQ_DATE,'%d/%m/%Y') AS CHQ_DATE, DEBIT,CREDIT FROM v_bank_reco a  " +
    "WHERE  a.ACC_CODE = ? " +
    "AND a.DATTE BETWEEN ? AND ? ORDER BY a.CHQ_DATE",
    [bankCode, startDate, endDate],

    function (err, result) {
      if (err) {
        throw error;
      } else {
        console.log("Bank Reco:", result);
        res.json(result);

      }
    }
  );
});

app.post('/api/bankRecon/save', async (req, res) => {
  const {
    docNo, bankCode, startDate, endDate,
    ledgerRows, depositRows, withdrawalRows,
    stmtBal, chqDpst, chqIns,
  } = req.body;

  // const conn = await connection.getConnection();
  const conn = await connection.promise().getConnection();
  try {
    await conn.beginTransaction();

    // ─── Generate DOC_NO if not provided ────────────────────────────────
    let finalDocNo = docNo;
    if (!finalDocNo) {
      finalDocNo = `BR${Date.now().toString(36).slice(-8)}`.slice(0, 10);
    }

    // ─── Upsert Header (PK: DOC_NO) ─────────────────────────────────────
    await conn.query(
      `INSERT INTO bnkrcnl_hdr
         (DOC_NO, BANK_CODE, START_DT, CLOS_DT, STMT_BAL, CHQ_DPST, CHQ_INS)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         BANK_CODE = VALUES(BANK_CODE),
         START_DT  = VALUES(START_DT),
         CLOS_DT   = VALUES(CLOS_DT),
         STMT_BAL  = VALUES(STMT_BAL),
         CHQ_DPST  = VALUES(CHQ_DPST),
         CHQ_INS   = VALUES(CHQ_INS)`,
      [finalDocNo, bankCode, toMySQLDate(startDate), toMySQLDate(endDate), stmtBal || 0, chqDpst || 0, chqIns || 0]
    );

    // ─── Upsert bnkrcnl_dtl (PK: DOC_NO + SR_NO) ───────────────────────
    const allLedgerRows = ledgerRows || [];
    if (allLedgerRows.length > 0) {
      const ledgerValues = allLedgerRows.map((r, index) => [
        finalDocNo,
        index + 1,        // SR_NO    
        r.BANK_CODE || bankCode,
        r.VCHR_NO || null,
        toMySQLDate(r.DATTE),      // ✅
        r.NARRATION || null,
        r.CLEARED || 'N',
        toMySQLDate(endDate),      // ✅
        r.CHQ_NO || null,
        toMySQLDate(r.CHQ_DATE),   // ✅
        r.DEBIT || 0,
        r.CREDIT || 0,
      ]);

      await conn.query(
        `INSERT INTO bnkrcnl_dtl
       (DOC_NO, SR_NO, BANK_CODE, VCHR_NO, DATTE, NARRATION, CLEARED, CLOS_DT, CHQ_NO, CHQ_DATE, DEBIT, CREDIT)
     VALUES ?
     ON DUPLICATE KEY UPDATE
       BANK_CODE  = VALUES(BANK_CODE),
       VCHR_NO    = VALUES(VCHR_NO),
       DATTE      = VALUES(DATTE),
       NARRATION  = VALUES(NARRATION),
       CLEARED    = VALUES(CLEARED),
       CLOS_DT    = VALUES(CLOS_DT),
       CHQ_NO     = VALUES(CHQ_NO),
       CHQ_DATE   = VALUES(CHQ_DATE),
       DEBIT      = VALUES(DEBIT),
       CREDIT     = VALUES(CREDIT)`,
        [ledgerValues]
      );
    }

    // ─── Upsert deposit_notin_ledger (PK: DOC_NO + SR_NO) ───────────────
    const allDepositRows = depositRows || [];
    if (allDepositRows.length > 0) {
      const depositValues = allDepositRows.map((r, index) => [
        finalDocNo,
        index + 1,
        toMySQLDate(r.DEPOSIT_DATE) || null,
        r.CHQ_NO || null,
        toMySQLDate(r.CHQ_DATE) || null,
        r.AMOUNT || 0,

        toMySQLDate(r.CLEARED_DATE) || null,
      ]);

      await conn.query(
        `INSERT INTO deposit_notin_ledger
           (DOC_NO, SR_NO, DEPOSIT_DATE, CHQ_NO, CHQ_DATE, AMOUNT, CLEARED_DATE)
         VALUES ?
         ON DUPLICATE KEY UPDATE
           DEPOSIT_DATE  = VALUES(DEPOSIT_DATE),
           CHQ_NO        = VALUES(CHQ_NO),
           CHQ_DATE      = VALUES(CHQ_DATE),
           AMOUNT        = VALUES(AMOUNT),
        
           CLEARED_DATE  = VALUES(CLEARED_DATE)`,
        [depositValues]
      );
    }

    // ─── Upsert withdrawal_notin_ledger (PK: DOC_NO + SR_NO) ────────────
    const allWithdrawalRows = withdrawalRows || [];
    if (allWithdrawalRows.length > 0) {
      const withdrawalValues = allWithdrawalRows.map((r, index) => [
        finalDocNo,
        index + 1,
        toMySQLDate(r.WDRAW_DATE) || null,
        r.CHQ_NO || null,
        toMySQLDate(r.CHQ_DATE) || null,
        r.AMOUNT || 0,
        toMySQLDate(r.CLEARED_DATE) || null,
      ]);

      await conn.query(
        `INSERT INTO withdrawal_notin_ledger
           (DOC_NO, SR_NO, WDRAW_DATE, CHQ_NO, CHQ_DATE, AMOUNT, CLEARED_DATE)
         VALUES ?
         ON DUPLICATE KEY UPDATE
           WDRAW_DATE    = VALUES(WDRAW_DATE),
           CHQ_NO        = VALUES(CHQ_NO),
           CHQ_DATE      = VALUES(CHQ_DATE),
           AMOUNT        = VALUES(AMOUNT),
           CLEARED_DATE  = VALUES(CLEARED_DATE)`,
        [withdrawalValues]
      );
    }

    await conn.commit();

    return res.status(200).json({
      success: true,
      docNo: finalDocNo,
      message: 'Bank reconciliation saved successfully.',
    });

  } catch (err) {
    await conn.rollback();
    console.error('bankRecon/save error:', err);
    return res.status(500).json({
      success: false,
      message: 'Save failed.',
      error: err.message,
    });

  } finally {
    conn.release();
  }
});
app.get("/api/bankrecolst", function (req, res) {
  connection.query(
    `SELECT ST_NO AS DOC_NO,
            ACC_HEAD AS BANK_NAME,
            BANK_CODE,
            DATE_FORMAT(FROM_DATE, '%d/%m/%Y') AS FROM_DATE,
            DATE_FORMAT(TO_DATE,   '%d/%m/%Y') AS TO_DATE,
            ST_OP_BAL,
            GL_DR_TOTAL, GL_CR_TOTAL,
            D_NIL_TOTAL, W_NIL_TOTAL,
            ARRIVED_BAL, ST_CL_BAL,
            VARIANCE,    RECO_STATUS,
            DATE_FORMAT(CREATED_AT,'%d/%m/%Y') AS CREATED_AT,  UPDATED_AT,  CREATED_BY
     FROM bank_st_hdr
     JOIN acc_mst ON (acc_code = bank_code)
     ORDER BY ST_NO DESC`,
    function (err, result) {
      if (err) throw err;
      res.json(result);
    }
  );
});
app.get("/api/accled/:acc/:dt1/:dt2", function (req, res) {
  console.log("Accled", req.params);
  console.log("date=", req.params.dt1.substring(4, 16).trim());

  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    /*select tran_acc.ROWID,ROWNUM SR_NO,TRAN_TYPE,VCHR_NO,"+
    "To_char(DATTE,'DD/MM/YYYY') DATTE, TO_CHAR(DATTE,'YY/MM/DD') DTSORT,"+
    " ACC_CODE,AMOUNT, DB_CR, NARRATION1," +
    " NARRATION2, JOB_NO,USERNAME," +
    " DECODE(DB_CR,'D', AMOUNT, 0 ) DEBIT_AMT, DECODE(DB_CR,'C', AMOUNT, 0 ) CREDIT_AMT,  " +
    " b.CHQ_NO, b.CHQ_DATE, 0 BAL FROM tran_acc, V_ALL_CHEQUES b "+
    " WHERE tran_acc.TRAN_TYPE=b.TRAN_TYPE(+) AND tran_acc.VCHR_NO=b.VCHR_NO(+) " +
    " AND tran_acc.ACC_CODE = :1 ORDER BY 6"*/
    conn.execute(
      "select a.ROWID,ROWNUM SR_NO,a.TRAN_TYPE,a.VCHR_NO," +
      "To_char(a.DATTE,'DD/MM/YYYY') DATTE, TO_CHAR(a.DATTE,'YY/MM/DD') DTSORT," +
      "a.ACC_CODE,a.AMOUNT, a.DB_CR, a.NARRATION1," +
      "NARRATION2, JOB_NO,USERNAME,   " +
      " DECODE(DB_CR,'D', a.AMOUNT, 0 ) DEBIT_AMT, DECODE(DB_CR,'C', a.AMOUNT, 0 ) CREDIT_AMT, " +
      " b.CHQ_NO, b.CHQ_DATE, 0 BAL FROM tran_acc a, V_ALL_CHEQUES b  " +
      "WHERE a.TRAN_TYPE=b.TRAN_TYPE(+) AND a.VCHR_NO=b.VCHR_NO(+) " +
      "AND a.ACC_CODE = :1 " +
      "AND a.DATTE BETWEEN TO_DATE(:2,'DD/MM/YY') AND  TO_DATE(:3,'DD/MM/YY') ORDER BY 6",
      [req.params.acc, req.params.dt1, req.params.dt2],
      {
        outFormat: orcl1.OBJECT,
      },
      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Oracle TranAcc Led", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});

app.get("/api/accOpbal", function (req, res) {

  // console.log("date=",req.params.dt1.substring(4, 16).trim());

  const { bankCode, startDate, endDate } = req.query;
  console.log("Accled O/p Bal", bankCode, startDate, endDate);
  connection.query(
    "select SUM(case when a.DB_CR='D' then  a.AMOUNT else a.AMOUNT*(-1) end ) as BALANCE" +
    " FROM tran_acc a  " +
    " WHERE  a.ACC_CODE = ? " +
    " AND a.DATTE < ? ",
    [bankCode, endDate],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("Led. O/P bal ", result);
        res.json(result[0]);

      }
    }
  );
});


app.get("/api/ledopbal/:acc/:dt1", function (req, res) {
  console.log("Accled O/p Bal", req.params);
  // console.log("date=",req.params.dt1.substring(4, 16).trim());

  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "select SUM(DECODE(DB_CR,'D', a.AMOUNT,a.AMOUNT*(-1))) AMOUNT" +
      " FROM tran_acc a  " +
      "WHERE  a.ACC_CODE = :1 " +
      "AND a.DATTE < TO_DATE(:2,'DD/MM/YY') ",
      [req.params.acc, req.params.dt1],
      {
        outFormat: orcl1.OBJECT,
      },
      function (err, result) {
        if (err) {
          throw error;
        } else {
          console.log("Led. O/P bal ", result.rows);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});

app.get("/api/tranacc/:tp/:vchr", function (req, res) {
  console.log("tranacc entered :", req.params);
  connection.query(
    "  SELECT a.SR_NO, a.TRAN_TYPE,a.VCHR_NO, DATE_FORMAT(a.DATTE, '%d/%m/%Y')  DATTE," +
    "   a.ACC_CODE, a.AMOUNT,  a.DB_CR, a.NARRATION1,a.NARRATION2, a.JOB_NO, " +
    "   a.USERNAME,b.AC_HEAD AS ACC_HEAD , " +
    "   CASE WHEN a.DB_CR = 'D' THEN a.AMOUNT ELSE 0 END AS AMOUNT_DR, " +
    "  CASE WHEN a.DB_CR = 'C' THEN a.AMOUNT ELSE 0 END AS AMOUNT_CR " +
    " FROM tran_acc  a " +
    " LEFT JOIN ac_list b ON a.ACC_CODE = b.AC_CODE " +
    " WHERE a.TRAN_TYPE = ? AND a.VCHR_NO = ? ORDER BY lpad(a.SR_NO,4,'0')",
    [req.params.tp, req.params.vchr],
    //LEFT JOIN = ALL ROWS OF LEFT TABLE  (tran_acc Here)
    function (err, result) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      } else {
        console.log(" TranAcc :", result);
        res.json(result);
      }
    }
  );
});


app.get("/api/tranaccCR/:tp/:vchr", function (req, res) {
  console.log("tranacc entered :", req.params);
  connection.query(
    "  SELECT a.SR_NO, a.TRAN_TYPE,a.VCHR_NO, DATE_FORMAT(a.DATTE, '%d/%m/%Y')  DATTE," +
    "   a.ACC_CODE, a.AMOUNT,  a.DB_CR, a.NARRATION1,a.NARRATION2, a.JOB_NO, " +
    "   a.USERNAME,b.AC_HEAD AS ACC_HEAD , " +
    "   CASE WHEN a.DB_CR = 'D' THEN a.AMOUNT ELSE 0 END AS AMOUNT_DR, " +
    "  CASE WHEN a.DB_CR = 'C' THEN a.AMOUNT ELSE 0 END AS AMOUNT_CR " +
    " FROM tran_acc  a " +
    " LEFT JOIN ac_list b ON a.ACC_CODE = b.AC_CODE " +
    " WHERE  a.TRAN_TYPE = ? AND a.VCHR_NO = ? and DB_CR='C' ORDER BY lpad(a.SR_NO,4,'0')",
    [req.params.tp, req.params.vchr],
    //LEFT JOIN = ALL ROWS OF LEFT TABLE  (tran_acc Here)
    function (err, result) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      } else {
        console.log(" TranAcc :", result);
        res.json(result);
      }
    }
  );
});

app.get("/api/tranaccDR/:tp/:vchr", function (req, res) {
  console.log("tranacc", req.params);

  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    //
    conn.execute(
      "select tran_acc.ROWID,ROWNUM SR_NO,TRAN_TYPE,VCHR_NO,DATTE, ACC_CODE,AMOUNT, DB_CR, NARRATION1," +
      "NARRATION2, JOB_NO,USERNAME," +
      "DECODE(DB_CR,'D', AMOUNT, 0 ) DEBIT_AMT, DECODE(DB_CR,'C', AMOUNT, 0 ) CREDIT_AMT,  " +
      "AC_NAME ACC_HEAD FROM tran_acc, ac_list  WHERE ACC_CODE = AC_CODE AND TRAN_TYPE = :1 AND VCHR_NO =:2  and DB_CR='D'",
      [req.params.tp, req.params.vchr],
      {
        outFormat: orcl1.OBJECT,
      },
      function (err, result) {
        if (err) {
          throw error;
        } else {
          //console.log("Oracle gLmST", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});

app.get("/api/pdcrcd/:tp/:vchr", function (req, res) {
  console.log("Cheque", req.params);

  connection.query(
    "select MAIN_SR_NO SR_NO ,TRAN_TYPE,VCHR_NO,DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, CHQ_NO, " +
    " DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') CHQ_DATE, PDC_CODE, " +
    "CHQ_BANK, AMOUNT,  NARRATION DRAWN_BANK " +
    "FROM pdc_rcd WHERE TRAN_TYPE = ? AND VCHR_NO = ? " +
    " UNION " +
    "select MAIN_SR_NO SR_NO ,TRAN_TYPE,VCHR_NO,DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, CHQ_NO, " +
    " DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') CHQ_DATE, PDC_CODE, " +
    "CHQ_BANK, AMOUNT,  NARRATION DRAWN_BANK " +
    "FROM current_chq WHERE TRAN_TYPE = ? AND VCHR_NO = ? ORDER BY CHQ_DATE ",
    [req.params.tp, req.params.vchr, req.params.tp, req.params.vchr],
    function (err, result) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
        //throw error;
      } else {
        console.log("Pdcrcd", result);
        res.json(result);
        //conn.close();
      }
    }
  );
});


app.get("/api/pdcisu/:tp/:vchr", function (req, res) {
  console.log("Cheque", req.params);

  connection.query(
    "select MAIN_SR_NO SR_NO ,TRAN_TYPE,VCHR_NO,DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, CHQ_NO, " +
    " DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') CHQ_DATE, PDC_CODE, " +
    "CHQ_BANK, AMOUNT,  NARRATION DRAWN_BANK " +
    "FROM pdc_isu WHERE TRAN_TYPE = ? AND VCHR_NO = ? " +
    " union " +
    "select MAIN_SR_NO SR_NO ,TRAN_TYPE,VCHR_NO,DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, CHQ_NO, " +
    " DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') CHQ_DATE, PDC_CODE, " +
    "CHQ_BANK, AMOUNT,  NARRATION DRAWN_BANK " +
    " FROM current_chq WHERE TRAN_TYPE = ? AND VCHR_NO = ? " +
    " ORDER BY CHQ_DATE",
    [req.params.tp, req.params.vchr, req.params.tp, req.params.vchr],
    function (err, result) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
        //throw error;
      } else {
        console.log("PdcIsu", result);
        res.json(result);
        //conn.close();
      }
    }
  );
});
app.get("/api/pdcrcdreg/:tp/", function (req, res) {
  console.log("tranacc", req.params);
  const { start_date, end_date } = req.query;
  connection.query(
    "select MAIN_SR_NO SR_NO ,TRAN_TYPE,VCHR_NO,DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, CHQ_NO, " +
    " DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') CHQ_DATE, PDC_CODE, " +
    "CHQ_BANK, AMOUNT,  NARRATION DRAWN_BANK " +
    "FROM pdc_rcd WHERE TRAN_TYPE = ? AND VCHR_NO = ? ORDER BY CHQ_DATE",
    [req.params.tp, req.params.vchr],
    function (err, result) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
        //throw error;
      } else {
        console.log("Pdcrcd", result);
        res.json(result);
        //conn.close();
      }
    }
  );
});
app.get("/api/lpoMaxNo", function (req, res) {

  connection.query(
    "select MAX(LPO_NO) MXLPO FROM lpo_net",

    function (err, result) {
      if (err) {
        console.error("Error fetching max LPO No:", err);
        return res.status(500).json({ message: "Error fetching max LPO No" });
      }

      const currentMax = result[0]?.MXLPO;
      const nextLpoNo = (currentMax === null || currentMax === undefined)
        ? 1
        : Number(currentMax) + 1;

      console.log("Next Lpo ", nextLpoNo);
      res.json({ maxValue: nextLpoNo });
    }
  );
});
app.post("/api/lpoHdrUpd", function (req, res, next) {
  Pmode = "INSERT";
  let lpo = req.body;
  console.log("Entered lpoHdrUpd SERVER");
  console.log("lpoHdrUpd **", req.body);
  let sql =
    "INSERT INTO lpo_net (LPO_NO,LPO_DATE,SUP_CODE,AMOUNT) VALUES " +
    "('" +
    lpo.lpono +
    "','" +
    lpo.lpodate.substring(0, 10) +
    "','" +
    lpo.supcode +
    "'," +
    100 +
    ")";
  connection.query(sql, function (error, results, fields) {
    if (error) throw error;
    res.end(JSON.stringify(results));
    conn.close();
  });
});
app.get("/api/fpoMaxNo", function (req, res) {

  connection.query(
    "select MAX(FPO_NO) MXLPO FROM fpo_net",

    function (err, result) {
      if (err) {
        console.error("Error fetching max LPO No:", err);
        return res.status(500).json({ message: "Error fetching max LPO No" });
      }

      const currentMax = result[0]?.MXLPO;
      const nextLpoNo = (currentMax === null || currentMax === undefined)
        ? 1
        : Number(currentMax) + 1;

      console.log("Next Lpo ", nextLpoNo);
      res.json({ maxValue: nextLpoNo });
    }
  );
});

app.get("/api/Rplnlst", function (req, res) {
  console.log("Report Line List ");

  //const tableName= "RPLN_MST";
  connection.query(
    "select REPORT_LN, RP_HEAD,PRIMARY_GROUP from rpln_mst ORDER BY PRIMARY_GROUP,REPORT_LN",
    {},

    function (err, results, fields) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }

      // Return the query result as a JSON response
      res.json(results);
    }
  );
});
app.get("/api/RplnMst/:id", function (req, res) {
  //const RplnData = req.body;
  console.log("Report Line Get ", req.params.id);

  //const tableName= "RPLN_MST";
  connection.query(
    "select REPORT_LN, RP_HEAD ,PRIMARY_GROUP from rpln_mst WHERE REPORT_LN = ?",
    [req.params.id],

    function (err, results) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }

      // Return the query result as a JSON response
      console.log('RPLN_MST ', results);
      res.json(results);

    }
  );
});
app.post("/api/save-rpln", (req, res) => {
  const data = req.body; // Receive data from frontend
  console.log("Save-Report Liner");
  if (!data || Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No data provided" });
  }

  // Extract keys and values from the request body
  const columns = Object.keys(data).join(", ");
  const values = Object.values(data);
  const updateClause = Object.keys(data)
    .map((key) => `${key} = VALUES(${key})`)
    .join(", ");

  // MySQL Query with ON DUPLICATE KEY UPDATE
  const query = `INSERT INTO rpln_mst (${columns}) VALUES (${values.map(() => "?").join(", ")}) 
                 ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating Main Group:", err);
      return res.status(500).json({ error: "Database error (RPLN_MST)" });
    }
    res.json({ message: "Main Group inserted/updated successfully", result });
  });
});
app.get("/api/Gllst", function (req, res) {
  console.log("Gl List ");
  // const tableName= "gl_mst";
  connection.query(
    "select REPORT_LN, GL_CODE, GL_HEAD from gl_mst ORDER BY REPORT_LN,GL_CODE",
    {},

    function (err, results, fields) {
      if (err) {
        console.error("Error executing query: ", err.message);
        return res.status(500).send("Error executing query.");
      }

      // Return the query result as a JSON response
      // res.json({tableName, data:results});
      res.json(results);
    }
  );
});

app.get("/api/banklst", function (req, res) {
  console.log("Bank List ");
  // const tableName= "bank_mst";

  connection.query(
    "select BANK_CODE,BANK_NAME from bank_mst ORDER BY BANK_NAME",

    function (err, result) {
      if (err) {
        throw error;
      } else {
        console.log("Bank Mst", result);
        res.json(result);
      }
    }
  );
});
app.get("/api/bankonlylst", function (req, res) {
  console.log("Bank List ");
  // const tableName= "bank_mst";

  connection.query(
    "select BANK_CODE,BANK_NAME from bank_mst WHERE CASH='B' and PDC_IND ='N' ORDER BY BANK_CODE",

    function (err, result) {
      if (err) {
        throw error;
      } else {
        console.log("Bank Mst", result);
        res.json(result);
      }
    }
  );
});

app.get("/api/Aclist/:id", function (req, res) {
  console.log("Aclist ");
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "select AC_CODE, AC_NAME" + " FROM ac_list WHERE AC_CODE=:1",
      [req.params.id],
      {
        outFormat: orcl1.OBJECT,
      },
      function (error, result) {
        if (error) {
          throw error;
        } else {
          console.log("Oracle  - Rcvd Code check", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});
app.get("/api/Aclist", function (req, res) {
  console.log("Aclist ");

  connnection.execute(
    "select AC_CODE, AC_NAME" + " FROM ac_list  ORDER BY AC_NAME",
    {},

    function (error, results, fields) {
      if (error) {
        throw error;
      }
      res.json(results);

    }
  );
});
app.get("/api/Accsubcatlist", function (req, res) {
  console.log("AccSubCat ");

  connection.query(
    "select REPORT_LN, GL_CODE, SUB_CAT_CODE, SUB_CAT_DESC FROM acc_sub_cat  ORDER BY 1,2,3 ",
    {},

    function (error, results) {
      if (error) {
        throw error;
      }
      res.json(results);

    }
  );
});

//update gl_mst
app.put("/api/glmst/:id", function (req, res, next) {
  let bank1 = req.body;

  console.log("GL Edit ");
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "UPDATE gl_mst SET GL_HEAD=:1, GL_CODE=:2 ," +
      " REPORT_LN =:3" +
      " where REPORT_LN=:4 and GL_CODE =:5",
      [
        bank1.glhead,
        bank1.glcode,
        bank1.reportln,
        bank1.reportln,
        bank1.glcode,
      ],
      {
        outFormat: orcl1.OBJECT,
        autoCommit: true,
      },
      function (error, results) {
        if (error) throw error;
        res.end(JSON.stringify(results));
        conn.close();
      }
    );
  });
});



app.get("/api/acclist", function (req, res) {
  console.log("Acc mst List ");
  //const tableName= "ACC_MST";
  connection.query(
    " SELECT A.REPORT_LN, A.GL_CODE, B.GL_HEAD, A.ACC_CODE, A.ACC_HEAD " +
    " FROM acc_mst A " +
    " LEFT OUTER JOIN gl_mst B ON A.REPORT_LN = B.REPORT_LN AND A.GL_CODE = B.GL_CODE " +
    " ORDER BY A.REPORT_LN, A.GL_CODE, A.ACC_CODE ",
    {},
    function (err, results, fields) {
      if (err) {
        throw err;
      }
      console.log(results);
      res.json(results);
      //  res.json({tableName, data:results});
    }
  )
});
app.get("/api/purNsDrCode/:id", (req, res) => {
  const jobNo = req.params.id;

  // Example SQL Query execution:
  connection.query(
    "SELECT ACC_CODE AS DR_CODE FROM job_expenses_link WHERE JOB_NO = ? LIMIT 1",
    [jobNo],


    function (error, result) {
      if (error) {
        throw error;
      } else {
        console.log(" job_expense_link", result);
        res.json(result);

      }
    }

  );
});



app.get("/api/accmst/:id", function (req, res) {
  console.log("GL Code Edit ", req.params.id);

  connection.query(
    "select  ACC_CODE, ACC_HEAD,REPORT_LN, GL_CODE, OP_BAL, OP_DBCR" +
    " FROM acc_mst WHERE ACC_CODE=?",
    [req.params.id],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        //  console.log(" Accmst edt", result);
        res.json(result);

      }
    }
  );
});

app.post("/api/save-accmst", (req, res) => {
  const data = req.body; // Receive data from frontend
  console.log("Save-Accmst");
  if (!data || Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No data provided" });
  }

  // Extract keys and values from the request body
  const columns = Object.keys(data).join(", ");
  const values = Object.values(data);
  const updateClause = Object.keys(data)
    .map((key) => `${key} = VALUES(${key})`)
    .join(", ");

  // MySQL Query with ON DUPLICATE KEY UPDATE
  const query = `INSERT INTO acc_mst (${columns}) VALUES (${values.map(() => "?").join(", ")}) 
                   ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating Accounts Master:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.json({ message: "G/L A/c Code inserted/updated successfully", result });
  });
});

app.put("/api/bankmst/:id", function (req, res, next) {
  let bank1 = req.body;
  console.log("bank edt", bank1);

  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    // console.log("Tran type Update on Server *1 " + req.params.id + " * 1st ");
    conn.execute(
      "UPDATE bank_mst SET BANK_NAME=:1 " + " where BANK_CODE=:2 ",
      [bank1.bankname, bank1.bankcode],
      {
        outFormat: orcl1.OBJECT,
        autoCommit: true,
      },
      function (error, results) {
        if (error) throw error;
        res.end(JSON.stringify(results));
        conn.close();
      }
    );
  });
});

app.get("/api/nationmst/:id", function (req, res) {
  console.log("nation_mst Id", req.params.id);
  connection.query(
    "select NATION_CODE, NATION_NAME ,NATIONALITY, CUR_CODE, CUR_NAME,DHS_CONV_RATE" +
    " FROM nation_mst WHERE NATION_CODE= ?",
    [req.params.id],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        console.log(" - Nation mst", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/currencymst/:id", function (req, res) {
  console.log("nation_mst Id", req.params.id);
  connection.query(
    "select NATION_CODE, NATION_NAME ,NATIONALITY, CUR_CODE, CUR_NAME,DHS_CONV_RATE" +
    " FROM nation_mst WHERE CUR_CODE= ?",
    [req.params.id],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        console.log(" - Nation mst", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/currencylov", function (req, res) {
  console.log("Currency List");
  connection.query(
    "select CUR_CODE, CUR_NAME,DHS_CONV_RATE" +
    " FROM nation_mst  WHERE CUR_CODE IS NOT NULL order by CUR_CODE",
    [],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        console.log(" Currency List ", result);
        res.json(result);

      }
    }
  );
});
app.post("/api/save-nationmst", (req, res) => {
  const data = req.body; // Receive data from frontend
  console.log("Save-Nations");
  if (!data || Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No data provided" });
  }

  // Extract keys and values from the request body
  const columns = Object.keys(data).join(", ");
  const values = Object.values(data);
  const updateClause = Object.keys(data)
    .map((key) => `${key} = VALUES(${key})`)
    .join(", ");

  // MySQL Query with ON DUPLICATE KEY UPDATE
  const query = `INSERT INTO nation_mst (${columns}) VALUES (${values.map(() => "?").join(", ")}) 
                   ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating Nation Master:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.json({ message: "Nations inserted/updated successfully", result });
  });
});


app.get("/api/trantypelst", function (req, res) {
  // const tableName= "TRAN_TYPE";

  connection.query(
    "select TRAN_TYPE,TYPE_DES, TYPE_ABBR, DATE_FORMAT(CLOSED_PERIOD,'%d/%m/%Y') as CLOSED_PERIOD ,NL_ENABLED  from tran_type ORDER BY TRAN_TYPE",
    [],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        console.log(" Tran.Type ", result);
        res.json(result);

      }
    });

});
app.get("/api/trantypent/:id", function (req, res) {
  console.log("Tran.Type Edit ");

  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "select TRAN_TYPE, TYPE_DES, TYPE_ABBR" +
      " FROM tran_type WHERE TRAN_TYPE=:id",
      [req.params.id],
      {
        outFormat: orcl1.OBJECT,
      },
      function (error, result) {
        if (error) {
          throw error;
        } else {
          console.log("Oracle  - Trans Type edt", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});
//update gl_mst
app.put("/api/trantypent/:id", function (req, res, next) {
  let bank1 = req.body;

  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "UPDATE TRAN_TYPE SET TYPE_DES=:1, TRAN_TYPE=:2 ," +
      " TYPE_ABBR =:3" +
      " where TRAN_TYPE=:4 ",
      [bank1.typedes, bank1.trantype, bank1.typeabbr, bank1.trantype],
      {
        outFormat: orcl1.OBJECT,
        autoCommit: true,
      },
      function (error, results) {
        if (error) throw error;
        res.end(JSON.stringify(results));
        conn.close();
      }
    );
  });
});

app.get("/api/nationlst", function (req, res) {
  console.log("Nation List ");
  // const tableName= "NATION_MST";
  connection.query(
    "select NATION_CODE,NATION_NAME, CUR_CODE," +
    " CUR_NAME, round(DHS_CONV_RATE,4) DHS_CONV_RATE from nation_mst ORDER BY NATION_CODE",
    {},

    function (err, results, fields) {
      if (err) {
        throw err;
      }
      //    console.log("Nation_mst :", results);
      res.json(results)

    }

  );
});

app.get("/api/loclist", function (req, res) {
  //console.log('Loc.List ');

  connection.query(
    "select LOC_CODE,LOC_NAME, LOC_NAME from loc_mst ORDER BY LOC_CODE",
    [],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle gLmST", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/locent/:id", function (req, res) {
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "select LOC_CODE, LOC_NAME " + " FROM loc_mst WHERE LOC_CODE=:id",
      [req.params.id],
      {
        outFormat: orcl1.OBJECT,
      },
      function (error, result) {
        if (error) {
          throw error;
        } else {
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});
app.post("/api/locent", function (req, res) {
  //insert
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    let sql = "INSERT INTO loc_mst (LOC_CODE, LOC_NAME) VALUES (:1,:2) ";

    //console.log(sql);
    conn.execute(
      sql,
      {
        1: req.body.loccode,
        2: req.body.locname,
      },
      {
        outFormat: orcl1.OBJECT,
        autoCommit: true,
      },
      function (error, result) {
        if (error) {
          throw error;
        } else {
          //console.log("Oracle  -Loc insert success", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});

app.put("/api/locent/:id", function (req, res) {
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "UPDATE loc_mst SET LOC_NAME = :1 " + " WHERE LOC_CODE=:2",
      [req.body.locname, req.body.loccode],
      {
        outFormat: orcl1.OBJECT,
        autoCommit: true,
      },
      function (error, result) {
        if (error) {
          throw error;
        } else {
          console.log("Oracle  -Loc edit success", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});
app.delete("/api/locdel/:id", function (req, res) {
  // console.log("Oracle  -Loc delete entered");
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    let sql = "DELETE FROM loc_mst WHERE LOC_CODE= :1 ";

    conn.execute(
      sql,
      {
        1: req.params.id,
      },
      {
        outFormat: orcl1.OBJECT,
        autoCommit: true,
      },
      function (error, result) {
        if (error) {
          throw error;
        } else {
          // console.log("Oracle  -Loc delete success", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});
app.get("/api/Vatlst", function (req, res) {
  //console.log('Salesman List ');
  //const tableName = 'VAT_MST';
  connection.query(
    "select VAT_REG_NO,VAT_PERC" +
    " from vat_mst ORDER BY 1",
    {},

    function (err, results, fields) {
      if (err) {
        throw err;
      }
      //  console.log("Oracle on t", result);
      res.json(results);
      //res.json({tableName, data:results});
    }
  );
});
app.get("/api/vatmst/:id", function (req, res) {

  connection.query(
    "select * FROM vat_mst WHERE VAT_REG_NO=? ",
    [req.params.id],

    function (error, results) {
      if (error) throw error;
      res.json(results);


    }
  );
});

app.post("/api/save-mst", (req, res) => {
  // console.log("Full Request Body:", req.body); // Debugging

  const { TABLE_NAME, ...data } = req.body;  // Extract TABLE_NAME separately

  if (!TABLE_NAME) {
    return res.status(400).json({ error: "TABLE_NAME is required" });
  }

  if (!data || Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No data provided" });
  }

  const columns = Object.keys(data).join(", ");
  const values = Object.values(data);
  const updateClause = Object.keys(data)
    .map((key) => `${key} = VALUES(${key})`)
    .join(", ");

  const query = `INSERT INTO ${TABLE_NAME} (${columns}) VALUES (${values.map(() => "?").join(", ")}) 
                 ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating record:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.json({ message: "Record inserted/updated successfully", result });
  });
});

app.get("/api/Smanlst", function (req, res) {
  //console.log('Salesman List ');
  // const tableName = 'SMAN_MST';
  connection.query(
    "select * from sman_mst ORDER BY SMAN_CODE",

    function (err, results, fields) {
      if (err) {
        throw err;
      }
      console.log("SmanMst", results);
      res.json(results);
      //res.json({tableName, data:results});
    }
  );
});

app.get("/api/smanmst/:id", function (req, res) {

  connection.query(
    "select SMAN_CODE, SMAN_NAME ,SMAN_MOBILE,SMAN_DESIGNATION,SMAN_EMAIL,SIGN_FILENAME, USER_NAME, LOGIN_USER," +
    "SMAN_ACTIVE FROM sman_mst WHERE SMAN_CODE=? ",
    [req.params.id],

    function (error, results) {
      if (error) throw error;
      res.json(results);

      console.log(results);
    }
  );
});
app.post("/api/save-smanmst", (req, res) => {
  const data = req.body; // Receive data from frontend
  console.log("Save-Sman_mst");
  if (!data || Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No data provided" });
  }

  // Extract keys and values from the request body
  const columns = Object.keys(data).join(", ");
  const values = Object.values(data);
  const updateClause = Object.keys(data)
    .map((key) => `${key} = VALUES(${key})`)
    .join(", ");

  // MySQL Query with ON DUPLICATE KEY UPDATE
  const query = `INSERT INTO sman_mst (${columns}) VALUES (${values.map(() => "?").join(", ")}) 
                   ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating Sman Master:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.json({ message: "Sales-Man inserted/updated successfully", result });
  });
})

app.get("/api/salesBankDtl", function (req, res) {

  connection.query(
    "select Distinct BANK_CODE, BANK_DETAILS  " +
    "  from sales_bank_dtl  ORDER BY  1",
    [req.params.id],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("QtTermEntQt", result);
        res.json(result);

      }
    }
  );
})


app.get("/api/qttrmlst", function (req, res) {

  connection.query(
    "select SR_NO, TERMS_HDR, TERMS_DETAILS" +
    "  from quot_terms_cond_mst ORDER BY SR_NO",

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle vatMst", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/qtTechDtl/:id", function (req, res) {

  connection.query(
    "select Distinct SR_NO, PARA_ID, TECH_DETAIL_LINE" +
    "  from quot_technical_details WHERE QUOT_NO = ? ORDER BY  SR_NO",
    [req.params.id],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("QtTermEntQt", result);
        res.json(result);

      }
    }
  );
})
app.get("/api/qtTermEntQt/:id", function (req, res) {

  connection.query(
    "select Distinct SR_NO, TERMS_HDR, TERMS_DETAILS" +
    "  from quot_terms_cond WHERE QUOT_NO = ? ORDER BY  SR_NO",
    [req.params.id],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("QtTermEntQt", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/quotnotes/:id", function (req, res) {

  connection.query(
    "select Distinct SR_NO, NOT_ES" +
    "  from quot_notes WHERE QUOT_NO = ? ORDER BY  SR_NO",
    [req.params.id],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("QuotNotes", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/qtDocUpload/:id", function (req, res) {

  connection.query(
    "select Distinct QUOT_NO,SR_NO, INQ_DOC" +
    "  from quot_inq_docs WHERE QUOT_NO = ? ORDER BY  SR_NO",
    [req.params.id],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("QtTermEntQt", result);
        res.json(result);

      }
    }
  );
});
//"LPO_NO", "LPO_DATE", "SUP_CODE", "CANCELLED", "REQ_NO","APPROVED_BY"
app.get("/api/quotetrment/:id", function (req, res) {
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    conn.execute(
      "select SR_NO,  TERMS_HDR, TERMS_DETAILS" +
      "  from quot_terms_cond_mst " +
      " WHERE sr_no=:id",
      [req.params.id],
      {
        outFormat: orcl1.OBJECT,
      },
      function (error, result) {
        if (error) {
          throw error;
        } else {
          //   console.log("Oracle-Sinq Loc", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});
//
app.get("/api/lpolst/:dys", function (req, res) {
  console.log("LpoList");
  const dys = Number(req.params.dys) || 0;

  connection.query(
    // Pending Qty per LPO = sum over its lines of (Qty − Rcvd), never below 0
    // per line. Rcvd is matched per LPO line on LPO No + Sr No (numeric, so
    // '1' = '0001'), plus Item Code when the LPO line has one — the same rule
    // as /lpo-rcvd on the LPO screen and /lpo-pending-items. Blank-item lines
    // are included. Numbers compared trimmed (old LPO numbers are space-padded).
    `SELECT a.LPO_NO, DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') AS LPO_DATE, a.JOB_NO, a.SUP_CODE, a.LPO_TYPE,
            b.SUP_NAME, a.PLACE_DLV, a.PAY_TERMS, a.DELIVERY_REQ, a.AMOUNT, a.ATTN, a.CANCELLED,
            a.REQ_NO, a.SMAN_CODE, a.NARRATION,
                  a.CREATED_BY, +
    DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON, +
    a.LAST_EDITED_BY, +
     DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON , +  
            IFNULL(p.TOT_LPO_QTY, 0)  AS TOT_LPO_QTY,
            IFNULL(p.TOT_RCVD_QTY, 0) AS TOT_RCVD_QTY,
            IFNULL(p.PENDING_QTY, 0)  AS PENDING_QTY
      
       FROM lpo_net a
       LEFT JOIN sup_mst b ON a.SUP_CODE = b.SUP_CODE
       LEFT JOIN (
            -- 2) one row per LPO: total pending across its lines

            SELECT l.LPO_NO,SUM(l.QTY)              AS TOT_LPO_QTY,
                   SUM(l.RCVD)                      AS TOT_RCVD_QTY,
                   SUM(GREATEST(l.QTY - l.RCVD, 0)) AS PENDING_QTY
              FROM (
                    -- 1) one row per LPO line with its received qty
                    SELECT o.LPO_NO, o.SR_NO, o.ITEM_CODE, o.QTY,
                           IFNULL(SUM(r.RCVD), 0) AS RCVD
                      FROM (
                            SELECT TRIM(i.LPO_NO)                AS LPO_NO,
                                   (i.SR_NO + 0)                 AS SR_NO,
                                   TRIM(IFNULL(i.ITEM_CODE, '')) AS ITEM_CODE,
                                   SUM(IFNULL(i.QTY, 0))         AS QTY
                              FROM lpo_items i
                              JOIN lpo_net n ON n.LPO_NO = i.LPO_NO
                             WHERE n.LPO_DATE >= CURDATE() - INTERVAL ? DAY
                               AND n.JOB_NO IS NULL
                             GROUP BY TRIM(i.LPO_NO), (i.SR_NO + 0),
                                      TRIM(IFNULL(i.ITEM_CODE, ''))
                           ) o
                      LEFT JOIN (
                            SELECT TRIM(h.PO_NO)                 AS PO_NO,
                                   (s.SR_NO + 0)                 AS SR_NO,
                                   TRIM(IFNULL(s.ITEM_CODE, '')) AS ITEM_CODE,
                                   SUM(ABS(IFNULL(s.QTY, 0)))    AS RCVD
                              FROM srv_items s
                              JOIN srv_hdr h ON h.SRV_NO = s.SRV_NO
                             WHERE h.SRV_DATE >= CURDATE() - INTERVAL ? DAY
                             GROUP BY TRIM(h.PO_NO), (s.SR_NO + 0),
                                      TRIM(IFNULL(s.ITEM_CODE, ''))
                           ) r
                        ON r.PO_NO = o.LPO_NO
                       AND r.SR_NO = o.SR_NO
                       AND (o.ITEM_CODE = '' OR r.ITEM_CODE = o.ITEM_CODE)
                     GROUP BY o.LPO_NO, o.SR_NO, o.ITEM_CODE, o.QTY
                   ) l
             GROUP BY l.LPO_NO
       ) p ON p.LPO_NO = TRIM(a.LPO_NO)
      WHERE a.LPO_DATE >= CURDATE() - INTERVAL ? DAY
      ORDER BY a.LPO_NO DESC`,
    [dys, dys, dys],
    function (err, results) {
      if (err) {
        console.error("lpolst failed:", err);
        return res.status(500).json({ message: err.sqlMessage || "Query failed" });
      }
      res.json(results);
    }
  );
});

//with Pending LPO
app.get("/api/lpolstns/:dys", function (req, res) {
  console.log("LpoList Non-Stock");

  connection.query(
    "SELECT a.LPO_NO, DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') AS LPO_DATE, a.JOB_NO,a.SUP_CODE, a.LPO_TYPE," +
    "b.SUP_NAME,a.PLACE_DLV,a.PAY_TERMS, a.DELIVERY_REQ,a.AMOUNT, a.ATTN, a.CANCELLED, a.REQ_NO, a.SMAN_CODE, a.NARRATION " +
    "FROM lpo_net a " +
    "LEFT OUTER JOIN sup_mst b ON (a.SUP_CODE = b.SUP_CODE) " +
    "WHERE a.LPO_TYPE ='N' and a.LPO_DATE >= CURDATE() - INTERVAL ? DAY " +
    "ORDER BY a.LPO_NO DESC",
    [req.params.dys], // Passing the :dys parameter as a placeholder
    function (err, results) {
      if (err) {
        throw err;
      }
      //console.log(res.json(results));
      res.json(results);

    }
  );
});

app.get("/api/lporeg", function (req, res) {

  const { start_date, end_date } = req.query; // Retrieve query parameters

  if (!start_date || !end_date) {
    return res.status(400).json({ error: "Missing start_date or end_date" });
  }

  console.log(" lporeg: Received start_date:", start_date);
  console.log(" lporeg: Received end_date:", end_date);


  connection.query(
    "SELECT a.LPO_NO, DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') AS LPO_DATE, a.JOB_NO,a.SUP_CODE, " +
    "b.SUP_NAME, a.AMOUNT, a.ATTN, a.PAY_TERMS, a.PLACE_DLV,a.DELIVERY_REQ,a.CANCELLED, a.REQ_NO, a.SMAN_CODE, a.NARRATION " +
    "FROM lpo_net a " +
    "JOIN sup_mst b ON a.SUP_CODE = b.SUP_CODE " +
    "WHERE a.LPO_DATE >= ? AND a.LPO_DATE <= ?" +
    "ORDER BY a.LPO_NO ASC",
    [start_date, end_date], // Passing the :dys parameter as a placeholder
    function (err, results, fields) {
      if (err) {
        throw err;
      }
      res.json(results);
    }
  );
});

app.get("/api/jobpanels", function (req, res) {
  //[req.params.dys],
  connection.query(
    "select a.JOB_NO,a.SR_NO, a.PANEL_REF,a.QTY" +
    "  from job_panels a ORDER BY a.JOB_NO DESC,a.SR_NO",

    // a.START_DATE >= SYSDATE - 1800 and
    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log(" job panels", result);
        //  res.end(JSON.stringify(result.rows));
        res.json(result);
      }
    }
  );
});


app.get("/api/jobpanels/:jbNo", function (req, res) {
  //[req.params.dys],
  console.log('Job No -panel ', req.params.jbNo)
  connection.query(
    "	SELECT SR_NO,	PANEL_REF,	QTY,	DRAW_NO,	DELIVERY_REQ,	REMARKS,	COST_MAT,	COST_CONS," +
    "	LABOUR_CHARGES,	TRANSPORT_EXP,	OTHER_EXP,	CNSU_STOCK,	START_DATE,	END_DATE,	AMOUNT," +
    "	UNIT_RATE FROM job_panels where job_no = ? Order by Sr_no", [req.params.jbNo],

    // a.START_DATE >= SYSDATE - 1800 and
    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log(" job panels -1  ==", result);
        //  res.end(JSON.stringify(result.rows));
        res.json(result);
      }
    }
  );
});
app.get("/api/cust-contact/:custCode", function (req, res) {
  connection.query(
    "SELECT CUST_CODE, CUST_NAME, CONTACT_PR ,PAYMENT_TERMS FROM cus_mst WHERE CUST_CODE = ?",
    [req.params.custCode],
    function (err, rows) {
      if (err) { console.error("cust-contact:", err); return res.status(500).json({ message: err.message }); }
      res.json(rows[0] || {});
    }
  );
});

app.get("/api/joblist/:custCd?", function (req, res) {
  const { custCd } = req.params;

  let query = `SELECT 
    a.JOB_NO,
    DATE_FORMAT(a.START_DATE, '%d/%m/%Y') AS START_DATE,
    a.CUST_CODE,
    b.CUST_NAME,
    a.CONTACT_PER,
    a.PLACE_OF_DLV,
    a.CONTRACT_AMT,
    a.CONSULTANT,
    a.CANCEL_IND,
    a.PROJ_NAME,
    a.APPROVED_BY,
    a.LPO_NO,
    DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') AS LPO_DATE,
    f.InvAmt AS TOT_INV_AMT,
    IFNULL(a.CONTRACT_AMT, 0) - IFNULL(f.InvAmt, 0) AS BAL_TO_invoice
  FROM job_card a
  JOIN cus_mst b ON a.CUST_CODE = b.CUST_CODE
  LEFT JOIN (
    SELECT job_no, SUM(NET_AMT) AS InvAmt
    FROM fab_inv_hdr
    GROUP BY job_no
  ) f ON f.job_no = a.JOB_NO`;

  const params = [];
  if (custCd) {
    query += ` WHERE a.CUST_CODE = ?`;
    params.push(custCd);
  }
  query += ` ORDER BY a.JOB_NO DESC`;

  connection.query(query, params, function (err, result) {
    if (err) {
      console.error("Error fetching joblist:", err);
      return res.status(500).json({ error: err.message });
    }
    //  console.log("JOBLST", custCd ? `(filtered: ${custCd})` : "(all)", result.length, "rows");
    res.json(result);
  });
});


//

app.get("/api/joblistQuote/:jobNo", function (req, res) {
  //[req.params.dys],
  connection.query(
    "select a.JOB_NO,DATE_FORMAT(a.START_DATE,'%d/%m/%Y') START_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.CONTRACT_AMT,QUOT_REF, a.PROJ_NAME, a.APPROVED_BY ,a.LPO_NO ," +
    " date_format(a.LPO_DATE,'%d/%m/%Y') LPO_DATE from job_card a, cus_mst b where  " +
    " a.CUST_CODE = b.CUST_CODE  AND  a.JOB_NO = ? ORDER BY a.JOB_NO DESC", [req.params.jobNo],

    // a.START_DATE >= SYSDATE - 1800 and
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log(" JOBLST", result);
        //  res.end(JSON.stringify(result.rows));
        res.json(result);
      }
    }
  );
});

//
app.get("/api/fpolst/:dys", function (req, res) {
  connection.query(
    "select DISTINCT a.FPO_NO,DATE_FORMAT(a.FPO_DATE,'%d/%m/%Y') FPO_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.AMOUNT, a.YR_REF_NO, a.PAY_TERMS,a.CANCELLED, a.REQ_NO, a.PREPARED_BY,a.FPO_NOTES, " +
    "a.CREATED_BY, " +
    " DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON, " +
    " a.LAST_EDITED_BY," +
    " DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from fpo_net a left outer join  sup_mst b ON b.SUP_CODE = a.SUP_CODE  " +
    "  WHERE  a.FPO_DATE >= CURDATE() - INTERVAL ? DAY ORDER BY a.FPO_NO DESC",

    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle FPOLST", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/fporeg", function (req, res) {
  const { start_date, end_date } = req.query;
  connection.query(
    "select a.FPO_NO,DATE_FORMAT(a.FPO_DATE,'%d/%m/%Y') FPO_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.AMOUNT, a.YR_REF_NO,a.PAY_TERMS,c.CUR_NAME, a.CANCELLED, a.REQ_NO, a.PREPARED_BY" +
    " from fpo_net a left outer join  sup_mst b ON b.SUP_CODE = a.SUP_CODE  " +
    "LEFT OUTER JOIN nation_mst c on c.CUR_CODE = a.CURR_ENCY " +
    "  WHERE  a.FPO_DATE >= ? AND a.FPO_DATE <= ?  ORDER BY a.FPO_NO ASC",

    [start_date, end_date],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle FPOLST", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/fponet/:fpoNo", function (req, res) {
  //const { fpoNo } = req.query;
  console.log('Fpo No:', req.params.fpoNo);
  connection.query(
    "select a.FPO_NO,DATE_FORMAT(a.FPO_DATE,'%d/%m/%Y') FPO_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.AMOUNT, a.CURR_ENCY, a.PAY_TERMS ,a.FPO_NOTES, a.SMAN_CODE  " +
    " from fpo_net a LEFT OUTER JOIN  sup_mst b ON b.SUP_CODE = a.SUP_CODE  " +
    "  WHERE  a.FPO_NO = ?  ",
    [req.params.fpoNo],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //  console.log("Fpo_Net", result);
        res.json(result);
      }
    }
  );
});
app.get("/api/fpoitems/:fpoNo", function (req, res) {
  //const { fpoNo } = req.query;
  connection.query(
    "select a.FPO_NO,DATE_FORMAT(a.FPO_DATE,'%d/%m/%Y') FPO_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.SR_NO,a.QTY, a.UNIT,a.RATE,a.LOC_CODE,a.ITEM_CODE, a.ITEM_NAME " +
    " from fpo_items a left outer join  sup_mst b ON b.SUP_CODE = a.SUP_CODE  " +
    "  WHERE  a.FPO_NO = ?   ORDER BY a.SR_NO ASC",
    [req.params.fpoNo],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        // console.log("Fpo_items ==>>>", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/pinvfrgnlst/:dys", function (req, res) {
  connection.query(
    "SELECT a.PJV_NO, DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') PJV_DATE, " +
    "a.PO_NO, a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE, a.SUP_CODE,b.SUP_NAME,  " +
    "a.DISCOUNT, a.RND_OFF, a.VAT_AMOUNT, a.INV_AMOUNT_FRGN , a.CURR_CODE, a.CONV_RATE " +
    " FROM pur_frgn_hdr a left outer join sup_mst b ON a.SUP_CODE = b.SUP_CODE " +
    "WHERE a.PJV_DATE >= CURDATE() - INTERVAL ? DAY ORDER BY a.PJV_NO DESC",
    [req.params.dys],  // Ensure the parameter is correctly passed as an array

    function (err, result) {
      if (err) {
        console.error("Database Query Error:", err);
        res.status(500).json({ error: "Database query failed" });
      } else {
        // console.error("Foreign Pur Inv",result);
        res.json(result);
      }
    }
  );
});

app.get("/api/srvlst/:dys", function (req, res) {

  connection.query(
    "select a.SRV_NO,DATE_FORMAT(a.SRV_DATE,'%d/%m/%Y') SRV_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.NARRATION, a.po_no as LPO_NO, c.PJV_NO,a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS INV_DATE, a.INV_AMOUNT, " +
    " a.CREATED_BY," +
    " DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " a.LAST_EDITED_BY," +
    " DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from srv_hdr a LEFT OUTER JOIN  sup_mst b  ON (a.SUP_CODE = b.SUP_CODE) " +
    " LEFT OUTER JOIN  purchase_hdr c on (a.srv_no = c.srv_no) " +
    " where COALESCE(a.PUR_TYPE, 'L') <> 'O' " +            // NULL PUR_TYPE = local SRV
    "   and a.SRV_DATE >= CURDATE() - INTERVAL ? DAY " +
    " ORDER BY a.SRV_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        console.error("srvlst:", err);                       // throw err here would crash the backend
        return res.status(500).json({ message: err.sqlMessage || err.message });
      }
      res.json(result);
    }
  );
});

app.get("/api/srvlstfp/:dys", function (req, res) {

  connection.query(
    "select a.SRV_NO,DATE_FORMAT(a.SRV_DATE,'%d/%m/%Y') SRV_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.NARRATION, a.po_no as LPO_NO, c.PJV_NO,a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS INV_DATE, a.INV_AMOUNT " +
    " from srv_hdr a LEFT OUTER JOIN  sup_mst b  ON (a.SUP_CODE = b.SUP_CODE) " +
    " LEFT OUTER JOIN  purchase_hdr c on (a.srv_no = c.srv_no) " +
    " where a.PUR_TYPE ='O' and   a.SRV_DATE  >= CURDATE() - INTERVAL ? DAY and " +
    " a.SUP_CODE = b.SUP_CODE ORDER BY a.SRV_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("srv list", result);
        res.json(result);
      }
    }
  );
});

app.get("/api/srvhdr/:srv", function (req, res) {
  connection.query(
    "SELECT a.SRV_NO, DATE_FORMAT(a.SRV_DATE,'%d/%m/%y') SRV_DATE, a.SUP_CODE," +
    "       b.SUP_NAME, a.NARRATION, a.PO_NO AS LPO_NO, a.INV_NO, a.INV_DATE, a.INV_AMOUNT," +
    "       a.CURR_CODE, a.CONVERT_RATE," +
    "       a.INV_AMT_FC, a.FREIGHT_FC as FREIGHT_FOB, a.INV_AMT_LOCAL, a.EXP_AMOUNT, a.EFF_RATE" +
    "  FROM srv_hdr a, sup_mst b" +
    " WHERE a.SUP_CODE = b.SUP_CODE AND a.SRV_NO = ?",
    [req.params.srv],
    function (err, result) {
      if (err) {
        // a bad request must not take the whole server down (was: throw err)
        console.error("srvhdr:", err);
        return res.status(500).json({ error: err.sqlMessage || err.message });
      }
      res.json(result);
    }
  );
});
app.get("/api/srvitems/:srv", function (req, res) {

  connection.query(
    "select a.SRV_NO,DATE_FORMAT(a.SRV_DATE,'%d/%m/%y') AS SRV_DATE, a.LOC_CODE," +
    "a.ITEM_CODE, b.ITEM_NAME1, a.QTY, a.SR_NO, a.COST as RATE, a.COST_FC as COST_FC,a.SRV_UNIT as UOM" +
    " from srv_items a left outer join  item_mst b on (a.ITEM_CODE =b.ITEM_CODE) where  a.SRV_NO= ? ORDER by a.Sr_no ",
    [req.params.srv],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log(" SRVItems", result);
        res.json(result)

      }
    }
  );
});

app.get("/api/sivlst/:dys", function (req, res) {
  connection.query(
    "select a.SIV_NO, DATE_FORMAT(a.SIV_DATE,'%d/%m/%y') as SIV_DATE, a.SIV_TYPE, a.COST_CODE," +
    " b.CUST_NAME, a.NARRATION, a.JOB_NO, a.PANEL_NO, a.TOTAL_COST," +
    " a.CREATED_BY," +
    " DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " a.LAST_EDITED_BY," +
    " DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from siv_hdr a " +
    " left outer join job_card j on (a.JOB_NO = j.JOB_NO) " +
    " left outer join cus_mst b  on (j.CUST_CODE = b.CUST_CODE) " +
    " where a.SIV_DATE >= CURDATE() - INTERVAL ? DAY " +
    "   and COALESCE(a.SIV_TYPE, '') <> 'B' " +       // old SIVs have SIV_TYPE NULL — keep them
    " ORDER BY a.SIV_NO DESC",
    [Number(req.params.dys) || 0],
    function (err, result) {
      if (err) {
        console.error("sivlst error:", err);
        return res.status(500).json({ error: err.message });
      }
      res.json(result);
    }
  );
});

app.get("/api/sivlstboq/:dys", function (req, res) {
  connection.query(
    "select a.SIV_NO, DATE_FORMAT(a.SIV_DATE,'%d/%m/%y') as SIV_DATE, a.SIV_TYPE, a.COST_CODE," +
    " COALESCE(c.CUST_NAME, b.CUST_NAME) as CUST_NAME," +
    " a.JOB_NO, a.PANEL_NO, a.PANEL_QTY, a.NARRATION, a.TOTAL_COST," +
    " a.CREATED_BY," +
    " DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " a.LAST_EDITED_BY," +
    " DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from siv_hdr a " +
    " left outer join job_card j on (a.JOB_NO = j.JOB_NO) " +
    " left outer join cus_mst b  on (j.CUST_CODE = b.CUST_CODE) " +   // customer via job
    " left outer join cus_mst c  on (a.CUST_CODE = c.CUST_CODE) " +   // customer from BOQ scan
    " where a.SIV_DATE >= CURDATE() - INTERVAL ? DAY " +
    "   and a.SIV_TYPE = 'B' " +                                     // BOQ-scanned SIVs only
    " ORDER BY a.SIV_NO DESC",
    [Number(req.params.dys) || 0],
    function (err, result) {
      if (err) {
        console.error("sivlstboq error:", err);
        return res.status(500).json({ error: err.message });
      }
      res.json(result);
    }
  );
});
//
app.get("/api/sivhdr/:siv", function (req, res) {

  connection.execute(
    "select a.SIV_NO,DATE_FORMAT(a.SIV_DATE,'%d/%m/%y') SIV_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.NARRATION, a.JOB_NO, a.PANEL_NO" +
    " from siv_hdr a left join  cus_mst b  on (a.CUST_CODE =b.CUST_CODE) where  a.SIV_NO= ? ",
    [req.params.siv],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        // console.log("Oracle SIVHDR Read", result.rows);
        res.json(result);
      }
    }
  );
});

app.get("/api/sivitems/:siv", (req, res) => {
  connection.execute(
    `SELECT a.SIV_NO,
            DATE_FORMAT(h.SIV_DATE, '%d/%m/%Y')              AS SIV_DATE,
            a.LOC_CODE,
            a.ITEM_CODE,
            i.ITEM_NAME1,
            a.QTY,
            a.SR_NO,
            IFNULL(AVGCOST('01', a.ITEM_CODE, h.SIV_DATE), 0) AS STD_COST
       FROM siv_items a
       JOIN siv_hdr   h ON h.SIV_NO    = a.SIV_NO
  LEFT JOIN item_mst  i ON i.ITEM_CODE = a.ITEM_CODE
      WHERE a.SIV_NO = ?
   ORDER BY CAST(a.SR_NO AS UNSIGNED)`,
    [req.params.siv],
    (err, result) => {
      if (err) {
        console.error("sivitems error:", err);
        return res.status(500).json({ error: err.sqlMessage || err.message });
      }
      res.json(result);
    }
  );
});

app.get("/api/sivitemsjob/:job", function (req, res) {

  //console.log('SIV Items. ');

  connection.execute(
    "select a.SIV_NO,DATE_FORMAT(a.SIV_DATE,'%d/%m/%y') AS SIV_DATE, a.LOC_CODE,a.SR_NO," +
    " a.ITEM_CODE, b.ITEM_NAME1, a.QTY, a.SR_NO, a.STD_COST, a.JOB_NO ,a.PANEL_NO " +
    " from siv_items a left outer join  item_mst b on  a.ITEM_CODE = b.ITEM_CODE where " +
    " a.JOB_NO = ? ORDER by a.SIV_NO,a.SR_NO",
    [req.params.job],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        // console.log("Oracle SRVItems", result.rows);
        res.json(result);
        // conn.close();
      }
    }
  );

});


app.get("/api/sadjlst", function (req, res) {
  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d/%m/%y') AS VCHR_DATE," +
    "  a.NARRATION" +
    " from stk_adj_hdr a ORDER BY a.VCHR_NO ",
    [],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        // console.log("Oracle SIVHDR Read", result.rows);
        res.json(result);

      }
    }
  );
});

app.get("/api/sadjhdr/:siv", function (req, res) {
  console.log('sadjhdr', req.params.siv);

  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') VCHR_DATE," +
    "  a.NARRATION" +
    " from stk_adj_hdr a WHERE a.VCHR_NO=  ? ",
    [req.params.siv],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //  console.log("STK_HDR Read", result);
        res.json(result);
      }
    }
  );
});

app.get("/api/sadjitems/:srv", function (req, res) {

  //console.log('SADJ Items. ');

  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') VCHR_DATE, a.LOC_CODE," +
    "a.ITEM_CODE, b.ITEM_NAME1, a.QTY, a.SR_NO, a.STD_COST,a.NARRATION " +
    " from stk_adj a left outer join item_mst b ON a.ITEM_CODE =b.ITEM_CODE WHERE  a.VCHR_NO= ? ORDER by a.SR_NO",
    [req.params.srv],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        // console.log("Oracle SRVItems", result.rows);
        res.json(result);

      }
    }
  );
});

app.get("/api/invlst/:dys", function (req, res) {

  connection.query(
    "select a.INV_NO,DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.ADDL_CUST_NAME, c.SMAN_NAME  SMAN_CODE, a.CAN_CEL,a.DISCOUNT,a.AMOUNT" +
    " from net_sales a  " +
    " Left join sman_mst c ON a.SMAN_CODE = c.SMAN_CODE " +
    " left outer join cus_mst b  ON a.CUST_CODE = b.CUST_CODE where  a.INV_DATE >= CURDATE() -INTERVAL ? DAY  " +
    "   ORDER BY a.INV_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle LPOLST", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/jobsalreg", function (req, res) {


  const { start_date, end_date } = req.query;
  console.log('JOBSALREG == param ', start_date, end_date);
  connection.query(
    "select a.INV_NO,DATE_FORMAT(a.INV_DATE, '%d/%m/%Y') INV_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.CASH_CUST_NAME,a.JOB_NO, a.DO_NO,  INV_CANCELLED ," +
    "a.LPO_NO,DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') LPO_DATE,a.NET_AMT AMOUNT, a.INV_UPLOAD_FILE," +
    " a.CONTRACT_AMT_PERCENT,a.INV_ACK,a.QUOT_NO ,a.CURR_CODE, a.CONVERT_RATE " +
    " from fab_inv_hdr a left outer join cus_mst b ON  a.CUST_CODE = b.CUST_CODE where  a.INV_DATE BETWEEN ? AND ? ",
    [start_date, end_date],

    function (err, result) {
      if (err) {
        console.error("Error executing query:", err);
        res.status(500).json({ error: "Query execution error" });
      } else {
        //  console.log("FABINVHDR =", result)
        res.json(result);
      }

    });
}
);


app.get("/api/invitem/:id", function (req, res) {

  //[req.params.po]
  //
  connection.query(
    "select INV_NO,SR_NO ,'' AS ITEM_CODE, INV_ITEM_DESC ITEM_DES1 , INV_QTY, INV_UNIT ,INV_RATE , VAT_PERC ," +
    " round(Inv_qty*Inv_rate,2) AMOUNT" +
    " FROM fab_inv_dtl  WHERE INV_NO = ? " +
    " and  INV_QTY||INV_RATE IS NOT NULL order by sr_no",
    [req.params.id],

    function (error, results) {
      if (error) throw error;
      res.json(results)
      // conn.close();
      //  console.log(results);
    }
  );
});

app.get("/api/quotlst/:dys", function (req, res) {
  connection.query(
    "select a.QUOT_NO,DATE_FORMAT(a.QUOT_DATE, '%d/%m/%Y') AS QUOT_DATE, a.CUST_CODE," +
    " a.PROJECT_NAME,a.SUBJECT, a.YOUR_REF,a.INQ_NO," +
    " a.ATTN,b.CUST_NAME, a.DETAILS, a.NARRATION, a.ENGG_CODE SMAN_CODE,c.ENG_NAME, " +
    " a.CANCELLED ,a.PAYMENT_TERMS,a.AMOUNT, j.JOB_NO" +
    " from quot_hdr a  " +
    " left outer join cus_mst b on a.cust_code = b.cust_code " +
    " left outer join eng_mst c on  a.engg_code = c.eng_code  " +
    " left outer join (select QUOT_REF, " +
    "                         GROUP_CONCAT(JOB_NO ORDER BY JOB_NO SEPARATOR ', ') JOB_NO " +
    "                    from job_card " +
    "                   where QUOT_REF is not null " +
    "                     and IFNULL(CANCEL_IND,'N') <> 'Y' " +
    "                   group by QUOT_REF) j on j.QUOT_REF = a.QUOT_NO " +
    " where  a.QUOT_DATE >= CURDATE() - INTERVAL ? DAY ORDER BY Substr(a.QUOT_NO,1,10) DESC ",
    [req.params.dys],
    function (err, results, fields) {
      if (err) {
        throw err;
      } else {
        res.json(results);
      }
    }
  );
});
app.get("/api/quothdr/:id", function (req, res) {

  const sql = `
    SELECT 
      a.QUOT_NO,
      DATE_FORMAT(a.QUOT_DATE,'%d/%m/%Y') AS QUOT_DATE,
      a.CUST_CODE,
      a.ATTN,
      a.NARRATION,
      c.CUST_NAME,
      a.PROJECT_NAME,
      a.SUBJECT,
      a.YOUR_REF,
      a.PAYMENT_TERMS ,
      a.ENGG_CODE AS SMAN_CODE,
      a.DETAILS,
      b.SMAN_NAME,c.CUS_QUOTE_LIMIT,
      a.TEL_NO,a.BOTTOM_LN,
      a.FAX_NO,a.CURR_CODE,
      a.INQ_NO,a.REV_NO,a.QUOT_APPROVED,a.QUOT_APPROVED_BY,a.QUOT_LIMIT_APPROVED_BY,
      a.AMOUNT,a.DISCOUNT,a.ROUND_OFF,a.VAT_PERC,a.VAT_AMOUNT

    from quot_hdr a
    left join sman_mst b on a.engg_code = b.sman_code
    left join cus_mst c on a.cust_code = c.cust_code
    WHERE a.QUOT_NO = ?
  `;

  connection.execute(sql, [req.params.id], (error, results) => {
    if (error) {
      console.error('Error executing query:', error);
      return res.status(500).json({ error: 'Database error' });
    }

    res.json(results);
  });
});



app.get("/api/quotitem/:id", function (req, res) {

  connection.query(
    "select QUOT_NO,  DATE_FORMAT(QUOT_DATE,'%d/%m/%Y')  QUOT_DATE ,SR_NO , ITEM_CODE, ITEM_NAME , QTY, UNIT ,RATE ," +
    " round(qty*rate,2) AMOUNT" +
    " FROM quot_item  WHERE QUOT_NO = ? " +
    "  order by LPAD(SR_NO, 4, '0')",
    [req.params.id],

    function (error, results) {
      if (error) throw error;
      // console.log('quotitem', results);
      //   console.log('quotitem', req.params.id);
      res.json(results);

    }
  );
});


app.get("/api/sinqlst/:dys", function (req, res) {
  // var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    // console.log('sinq List. ');

    conn.execute(
      "select a.INQ_NO, To_char(a.INQ_DATE,'DD/MM/RRRR') INQ_DATE," +
      "a.QUOTE_NO,To_char(a.QUOTE_DATE,'DD/MM/RRRR') QUOT_DATE, a.CUST_CODE," +
      " b.CUST_NAME, a.SUBJECT, a.INQ_NO, a.ENGG_CODE, a.INQ_TYPE " +
      " from sales_inquiry a, cus_mst b where  a.INQ_DATE >= SYSDATE - :dys and " +
      " a.CUST_CODE = b.CUST_CODE(+) ORDER BY a.INQ_NO DESC",
      [req.params.dys],
      {
        outFormat: orcl1.OBJECT,
      },
      function (err, result) {
        if (err) {
          throw err;
        } else {
          //console.log("Oracle LPOLST", result);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});

app.get("/api/invlist/:dys", function (req, res) {
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    // console.log('INV.List. ');

    conn.execute(
      "select a.INV_NO,To_char(a.INV_DATE,'DD/MM/RRRR') INV_DATE, a.CUST_CODE," +
      " b.CUST_NAME, a.ADDL_CUST_NAME, a.DO_NO, a.SMAN_CODE, a.CAN_CEL ,a.LPO_NO,a.AMOUNT" +
      " from net_sales a, cus_mst b where  a.INV_DATE >= SYSDATE - :dys and " +
      " a.CUST_CODE = b.CUST_CODE(+) ORDER BY a.INV_NO DESC",
      [req.params.dys],
      {
        outFormat: orcl1.OBJECT,
      },
      function (err, result) {
        if (err) {
          throw err;
        } else {
          //   console.log("Oracle INVLST", result.rows);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});
app.get("/api/fabinvlist/:dys", function (req, res) {


  connection.query(
    "select a.INV_NO,DATE_FORMAT(a.INV_DATE, '%d/%m/%Y') INV_DATE, a.CUST_CODE,a.CR_DAYS," +
    " b.CUST_NAME, a.CASH_CUST_NAME,a.JOB_NO, a.DO_NO,  a.PAYMENT_TERMS, a.DISCOUNT, a.VAT_PERC, " +
    "  a.DO_NO,a.LPO_DATE, INV_CANCELLED ,a.CURR_CODE, " +
    " a.LPO_NO,a.NET_AMT AMOUNT, a.INV_UPLOAD_FILE," +
    " a.CONTRACT_AMT_PERCENT,a.INV_ACK,b.NATION_CODE ," +
    " a.CREATED_BY," +
    " DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " a.LAST_EDITED_BY," +
    " DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from fab_inv_hdr a    " +
    " left outer join cus_mst b on b.cust_code = a.cust_code " +
    "  ORDER BY a.INV_NO DESC",
    [req.params.dys],
    //where  a.INV_DATE >= CURDATE() - INTERVAL ? DAY 
    function (err, results, fields) {
      if (err) {
        console.error("Error executing query:", err);
        res.status(500).json({ error: "Query execution error" });
      } else {
        res.json(results);
      }

    }
  );
});


app.get("/api/fabinvjob/:job", function (req, res) {
  console.log('FAB INV HDR== param ', req.params.job);
  connection.query(
    "select a.INV_NO,a.INV_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.CASH_CUST_NAME,a.JOB_NO, a.DO_NO,  INV_CANCELLED ,PROJECT_DETAIL," +
    "a.LPO_NO,DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') LPO_DATE,a.NET_AMT , a.INV_UPLOAD_FILE, b.CONTACT_PR," +
    " a.CONTRACT_AMT_PERCENT,a.INV_ACK,a.QUOT_NO ,a.CURR_CODE, a.CONVERT_RATE ,a.CR_DAYS,a.BANK_CODE " +
    " from fab_inv_hdr a left outer join cus_mst b ON  a.CUST_CODE = b.CUST_CODE where  a.JOB_NO =?  ",
    [req.params.job],

    function (err, result) {
      if (err) {
        console.error("Error executing query:", err);
        res.status(500).json({ error: "Query execution error" });
      } else {
        /// console.log("FABINVHDR =", result)
        res.json(result);
      }

    });
}
);

app.get("/api/fabinvhdr/:inv", function (req, res) {
  console.log('FAB INV HDR== param ', req.params.inv);
  connection.query(
    "select a.INV_NO, a.INV_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.CASH_CUST_NAME, a.JOB_NO, a.DO_NO, a.INV_CANCELLED, a.PROJECT_DETAIL," +
    " a.LPO_NO, DATE_FORMAT(a.LPO_DATE, '%d/%m/%Y') LPO_DATE, a.NET_AMT AMOUNT, a.INV_UPLOAD_FILE," +
    " a.CONTRACT_AMT_PERCENT, a.INV_ACK, a.QUOT_NO, a.CURR_CODE, a.CONVERT_RATE," +
    " a.CR_DAYS, a.CR_DAYS CR_LIMIT_DAYS," +          // ChgFld reads CR_LIMIT_DAYS
    " a.BANK_CODE, a.DO_DATE, a.PAYMENT_TERMS," +
    " a.RCP_TYPE, a.COMMI_AMT," +                     // ChgFld sets both; were never selected
    " a.VAT_PERC, a.VAT_AMOUNT, a.DISCOUNT" +         // Totals band
    " from fab_inv_hdr a left outer join cus_mst b ON a.CUST_CODE = b.CUST_CODE where a.INV_NO = ?",
    [req.params.inv],
    function (err, result) {
      if (err) {
        console.error("Error executing query:", err);
        res.status(500).json({ error: "Query execution error" });
      } else {
        // console.log("FABINVHDR =", result);
        res.json(result);
      }
    });
});


//  " (a.INV_QTY *a.INV_RATE) * a.DIS_COUNT/100  AS DISC_AMT , " +
app.get("/api/fabinvitems/:vchr", function (req, res) {
  console.log('Fab_INv_dtl.', req.params.vchr);
  connection.query(
    "select a.INV_NO,DATE_FORMAT(a.INV_DATE, '%d/%m/%Y') INV_DATE," +
    " a.PANEL_NO,a.INV_ITEM_DESC , a.VAT_PERC, a.DIS_COUNT AS DISC_AMT,  " +
    " a.INV_QTY, a.INV_RATE ,a.INV_UNIT,a.SR_NO, (a.INV_QTY *a.INV_RATE) AMOUNT" +
    " from fab_inv_dtl a where a.Inv_no = ?" +
    "  ORDER BY a.SR_NO",
    [req.params.vchr],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //     console.log("FAB_INV_ITEMS", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/sretlst/:dys", function (req, res) {
  connection.query(
    "select a.SRET_NO,DATE_FORMAT(a.SRET_DATE,'%d/%m/%Y') SRET_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.NARRATION1, a.INV_NO, a.SMAN_CODE, a.AMOUNT" +
    " from sret_hdr a left outer join cus_mst b  ON a.CUST_CODE = b.CUST_CODE " +
    " where  a.SRET_DATE >= CURDATE() - INTERVAL ? DAY " +
    " ORDER BY a.SRET_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        // console.log("Oracle SRET LST", result.rows);
        res.json(result);

      }
    }
  );
});
app.get("/api/srethdr/:vchr", function (req, res) {
  console.log("SRet.Note  req:=", req.params.vchr);
  connection.query(

    "select a.SRET_NO,DATE_FORMAT(a.SRET_DATE,'%d/%m/%Y') SRET_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.NARRATION1, a.INV_NO,h.INV_DATE,a.JOB_NO, a.SMAN_CODE, a.AMOUNT ,a.DISCOUNT, DR_CODE,c.ACC_HEAD FROM  sret_hdr a " +
    " left outer join  fab_inv_hdr h  on a.inv_no = h.inv_no" +
    " left outer join cus_mst b on a.cust_code = b.cust_code" +
    " left outer join acc_mst c on a.dr_code =c.acc_code " +
    " WHERE    a.SRET_NO = ? ",

    [req.params.vchr],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("Sal.Ret.Hdr ", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/sretitems/:vchr", function (req, res) {
  console.log("SRet.Note  req:=", req.params.vchr);
  connection.query(

    `SELECT i.*,
       COALESCE(
         (SELECT MAX(d.INV_ITEM_DESC)
            FROM fab_inv_dtl d
           WHERE d.INV_NO   = h.INV_NO
             AND d.PANEL_NO = i.ITEM_CODE),
         m.ITEM_NAME1, ''
       ) AS ITEM_DES1,
       (SELECT MAX(d.INV_UNIT)
          FROM fab_inv_dtl d
         WHERE d.INV_NO   = h.INV_NO
           AND d.PANEL_NO = i.ITEM_CODE) AS INV_UNIT
  FROM sret_items i
  JOIN sret_hdr  h ON h.SRET_NO  = i.SRET_NO
  LEFT JOIN item_mst m ON m.ITEM_CODE = i.ITEM_CODE
 WHERE i.SRET_NO = ?
 ORDER BY i.SR_NO`,
    [req.params.vchr],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("Sal.Ret.Items ", result);
        res.json(result);

      }
    }
  );
});


app.get("/api/salretreg", function (req, res) {
  const { start_date, end_date } = req.query;
  connection.query(
    "select a.SRET_NO,DATE_FORMAT(a.SRET_DATE,'%d/%m/%Y') SRET_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.NARRATION1, a.INV_NO, a.SMAN_CODE, a.AMOUNT" +
    " from sret_hdr a left outer join cus_mst b ON a.CUST_CODE = b.CUST_CODE where  a.SRET_DATE BETWEEN ? AND ?  " +
    "  ORDER BY a.SRET_NO DESC",
    [start_date, end_date],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        // console.log("Oracle SRET LST", result.rows);
        res.json(result);

      }
    }
  );
});
app.get("/api/crntlst/:dys", function (req, res) {

  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') VCHR_DATE, a.CUST_CODE," +
    " COALESCE(b.CUST_NAME,'Invalid Customer') AS CUST_NAME, a.NARRATION, a.DEBIT_AC,a.VAT_AMT,  a.AMOUNT" +
    " from crnote_hdr a left outer join cus_mst b ON b.CUST_CODE = a.CUST_CODE" +
    " WHERE  a.VCHR_DATE >= CURDATE() - INTERVAL ? DAY  " +
    "  ORDER BY a.VCHR_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle Cr.Note LST", result.rows);
        res.json(result);

      }
    }
  );
});


app.get("/api/crnotereg", function (req, res) {

  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') VCHR_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.NARRATION, a.DEBIT_AC,a.VAT_AMT,  a.AMOUNT" +
    " from crnote_hdr a left outer join cus_mst b ON b.CUST_CODE = a.CUST_CODE" +
    " WHERE  a.VCHR_DATE between ? and ? " +
    "  ORDER BY a.VCHR_NO DESC",
    [req.query.start_date, req.query.end_date],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle Cr.Note LST", result.rows);
        res.json(result);

      }
    }
  );
});
app.get("/api/crntHdr/:vchr", function (req, res) {
  console.log(" Cr.Note  req:=", req.params.vchr);
  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') VCHR_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.NARRATION, a.DEBIT_AC,a.SMAN_CODE,a.VAT_AMT,  a.AMOUNT " +
    " from crnote_hdr a left outer join cus_mst b ON b.CUST_CODE = a.CUST_CODE " +
    " WHERE  a.VCHR_NO = ? ",

    [req.params.vchr],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("Oracle Cr.Note ", result);
        res.json(result);

      }
    }
  );
});


app.get("/api/drawingReg", function (req, res) {
  const { start_date, end_date } = req.query;
  const query = `
        SELECT 
           a.srno_row_id,
            a.SL_NO,
            DATE_FORMAT(a.DRAW_DATE, '%d/%m/%Y')     AS DRAW_DATE,
            a.CLIENT_NAME,
            a.PROJECT_NAME,
            a.QUOTE_REF,
            COALESCE(NULLIF(TRIM(a.JOB_NO), ''), b.JOB_NO) AS JOB_NO,
            a.COMPUTER_LOCATION,
            a.DRAWN_NAME,
            a.PANEL_REF,
            a.DRAWING_NO,
            DATE_FORMAT(a.DATE_OF_SUBM, '%d/%m/%Y')  AS DATE_OF_SUBM,
            a.EXT_REV,
            DATE_FORMAT(a.APPROVAL_DATE, '%d/%m/%Y') AS APPROVAL_DATE
        FROM drawing_register a
        LEFT JOIN job_card  b on a.QUOTE_REF = b.QUOT_REF 
        ORDER BY  SL_NO DESC;
    `;

  connection.query(query, function (error, result) {
    if (error) {
      console.error("Drawing register error:", error);
      res.status(500).json({ error: "Database query failed" });
    } else {
      //console.log("Drawing register:", result);
      res.json(result);
    }
  });
});

app.get("/api/getDrawReg/:id", function (req, res) {
  console.log("getDrawReg is called");
  // const { drawNo } = req.query;
  const drawNo = decodeURIComponent(req.query.drawNo)
  const query = `
        SELECT 
            SL_NO,
            DATE_FORMAT(DRAW_DATE, '%Y-%m-%d')     AS DRAW_DATE,
            CLIENT_NAME,
            PROJECT_NAME,
            QUOTE_REF,
            COMPUTER_LOCATION,
            DRAWN_NAME,
            PANEL_REF,
            DRAWING_NO,
            DATE_FORMAT(DATE_OF_SUBM, '%Y-%m-%d')  AS DATE_OF_SUBM,
            EXT_REV,
            JOB_NO,
            DATE_FORMAT(APPROVAL_DATE, '%Y-%m-%d') AS APPROVAL_DATE
        FROM drawing_register
        WHERE DRAWING_NO = ?
        ORDER BY DRAW_DATE DESC, SL_NO;
    `;

  connection.query(query, [req.params.id], function (error, result) {
    if (error) {
      console.error("Drawing register Id retreival error:", error);
      res.status(500).json({ error: "Database query failed" });
    } else {
      console.log("Drawing register for ID :", result);
      res.json(result);
    }
  });
});

app.get("/api/drntlst/:dys", function (req, res) {

  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') VCHR_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.NARRATION, a.CREDIT_AC,  a.AMOUNT" +
    " from drnote_hdr a left outer join cus_mst b ON b.CUST_CODE = a.CUST_CODE" +
    " WHERE  a.VCHR_DATE >= CURDATE() - INTERVAL ? DAY  " +
    "  ORDER BY a.VCHR_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle Cr.Note LST", result.rows);
        res.json(result);

      }
    }
  );
});


app.get("/api/drnotereg", function (req, res) {

  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') VCHR_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.NARRATION, a.CREDIT_AC,  a.AMOUNT" +
    " from drnote_hdr a left outer join cus_mst b ON b.CUST_CODE = a.CUST_CODE" +
    " WHERE  a.VCHR_DATE between ? and ? " +
    "  ORDER BY a.VCHR_NO DESC",
    [req.query.start_date, req.query.end_date],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle Cr.Note LST", result.rows);
        res.json(result);

      }
    }
  );
});
app.get("/api/pinvlst/:dys", function (req, res) {

  connection.query(
    "select a.PJV_NO,DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') PJV_DATE, a.SUP_CODE," +
    " a.PO_NO,a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE , a.NARRATION, " +
    "  a.SRV_NO,b.SUP_NAME, a.INV_AMOUNT, a.VAT_PERC,  a.DISCOUNT,a.RND_OFF," +
    " a.CREATED_BY,DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " a.LAST_EDITED_BY,DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from purchase_hdr a, sup_mst b where  a.PJV_DATE >= CURDATE() - INTERVAL ? DAY and " +
    " a.SUP_CODE = b.SUP_CODE ORDER BY a.PJV_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        result = result.map((row) => ({
          ...row,
          INV_AMOUNT: row.INV_AMOUNT ? parseFloat(row.INV_AMOUNT) : 0, // Ensure it's a number
        }));
        //console.log(" Purchase LC LST", result);
        res.json(result);


      }
    }
  );
});

app.get("/api/ngpnet/:vch", function (req, res) {
  connection.query(
    "select a.PRCH_NO,DATE_FORMAT(a.PRCH_DATE,'%Y-%m-%d') PRCH_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.AMOUNT, a.DISCOUNT,a.LPO_NO,a.INV_NO, a.INV_DATE,a.NARRATION ,a.COURIER_CHG " +
    " from ngp_net a left outer join  sup_mst b on b.sup_code = a.SUP_CODE  WHERE  a.PRCH_NO =?  ",
    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        res.json(result);
        console.log("NGP_NET", result)
      }
    }
  );
});
app.get("/api/ngpitems/:vch", function (req, res) {
  connection.query(
    "select a.PRCH_NO,a.SR_NO, a.ACC_CODE," +
    " b.ACC_HEAD, a.NARRATION , COALESCE(a.JOB_NO, 'N/A') AS JOB_NO,a.VAT_PERC, a.AMOUNT" +
    " from ngp_items a left outer join  acc_mst b on b.ACC_CODE = a.ACC_CODE  WHERE  a.PRCH_NO =?  " +
    " AND a.ACC_CODE IS NOT NULL " +
    " ORDER BY a.SR_NO",
    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        result = result.map((row) => ({
          ...row,
          AMOUNT: row.AMOUNT ? parseFloat(row.AMOUNT) : 0, // Ensure it's a number
        }));
        res.json(result);
        console.log("NGP_ITEMS", result)
      }
    }
  );
});

app.get("/api/purchaseHdr/:vch", function (req, res) {
  connection.query(
    "select a.PJV_NO,DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') PJV_DATE, a.SUP_CODE, a.SRV_NO, " +
    " b.SUP_NAME, COALESCE(a.INV_AMOUNT, 0) AS INV_AMOUNT , COALESCE(a.DISCOUNT,0) AS DISCOUNT ,a.PO_NO,a.INV_NO, " +
    " DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE ,a.NARRATION ,COALESCE(a.VAT_AMOUNT,0) AS VAT_AMOUNT,a.RND_OFF ,a.COURIER_CHG" +
    " from purchase_hdr a left outer join  sup_mst b on b.sup_code = a.SUP_CODE  WHERE  a.PJV_NO =?  ",

    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("Purchase header", result.rows);
        res.json(result);
        console.log("PURCHASE_HDR", result)
      }
    }
  );
});

//Non-Stock
app.get("/api/purchnsHdr/:vch", function (req, res) {
  connection.query(
    "select a.PJV_NO, DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') PJV_DATE, a.SUP_CODE, a.DR_CODE, " +
    " b.SUP_NAME, COALESCE(a.INV_NET_AMT, 0) AS INV_AMOUNT, COALESCE(a.INV_NET_AMT, 0) AS INV_NET_AMT, " +
    " COALESCE(a.INV_GRS_AMT, 0) AS INV_GRS_AMT, COALESCE(a.DISC_PER, 0) AS DISC_PER, " +
    " COALESCE(a.DISCOUNT, 0) AS DISCOUNT, a.LPO_NO, a.INV_NO, " +
    " DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE, a.NARRATION, " +
    " COALESCE(a.VAT_PERC, 5) AS VAT_PERC, COALESCE(a.VAT_AMOUNT, 0) AS VAT_AMOUNT, " +
    " COALESCE(a.RND_OFF, 0) AS RND_OFF, COALESCE(a.COURIER_CHG, 0) AS COURIER_CHG " +
    " from purchase_hdr_ns a left outer join sup_mst b on b.sup_code = a.SUP_CODE WHERE a.PJV_NO = ? ",
    [req.params.vch],
    function (err, result) {
      if (err) {
        // throw inside a query callback crashes the whole API — answer with an error instead
        console.warn("purchnsHdr error:", err.message);
        return res.status(500).json({ message: err.sqlMessage || err.message });
      }
      res.json(result);
    }
  );
});
//
app.get("/api/itemArticleNo/:itemCode", function (req, res) {
  console.log("ITEM ARTICLE_NO == param ", req.params.itemCode);
  connection.query(
    "select ITEM_CODE, ARTICLE_CODE AS ARTICLE_NO from item_mst where ITEM_CODE = ? limit 1",
    [req.params.itemCode],
    function (err, result) {
      if (err) {
        console.error("Error executing query:", err);
        res.status(500).json({ error: "Query execution error" });
      } else {
        // Return a single object (not an array) — the frontend reads
        // res.data.ARTICLE_NO directly. Unknown code => empty string, so
        // the caller just leaves the Part No cell blank.
        const row = result && result[0] ? result[0] : {};
        console.log("ITEM ARTICLE_NO =", row);
        res.json({ ARTICLE_NO: row.ARTICLE_NO || "" });
      }
    }
  );
});

// ─────────────────────────────────────────────────────────────────────────
//  ItemMst.tsx supporting routes — add these to HayatDb.js alongside the
//  other app.get routes (e.g. next to /api/catlst and /api/itemmst-list).
//
//  NOTE: table names are lowercase throughout — MySQL on the Linux VPS runs
//  with lower_case_table_names=0, so `ITEM_SUBCAT` / `ITEM_MST` would fail
//  there even though they work on Windows.
// ─────────────────────────────────────────────────────────────────────────


// ── 1. Sub-Category LOV, scoped to one CAT_CODE ──────────────────────────
// item_subcat.SUB_CAT_CODE is only unique *within* a category, so the LOV
// must be filtered — an unscoped list would show duplicate codes with
// different meanings. Returns [{ CAT_CODE, SUB_CAT_CODE, SUB_CAT_NAME }, ...]
app.get("/api/subcatlst/:catCode", function (req, res) {
  console.log("SUB CAT LIST == catCode ", req.params.catCode);
  connection.query(
    "select CAT_CODE, SUB_CAT_CODE, SUB_CAT_NAME from item_subcat " +
    " where CAT_CODE = ? order by CAT_CODE,SUB_CAT_CODE",
    [req.params.catCode],
    function (err, result) {
      if (err) {
        console.error("Error executing query:", err);
        res.status(500).json({ error: "Query execution error" });
      } else {
        console.log("SUB CAT LIST rows =", result ? result.length : 0);
        res.json(result || []);
      }
    }
  );
});


// ── 2. Next ITEM_CODE for a CAT_CODE + SUB_CAT_CODE pair ─────────────────
// ITEM_CODE structure is CAT_CODE + SUB_CAT_CODE + 4-digit running number,
// e.g. ABB + 34 + 0004 => "ABB340004".
//
// The running number is derived from the numeric tail of existing codes with
// the same prefix (not from a count) so gaps left by deleted items don't
// cause a collision. Numbering is done here rather than in the browser so two
// users adding items in the same category can't derive the same code.
//
// CAST(...) is used instead of MAX() on the raw string because a plain string
// MAX would order "0010" below "9" incorrectly once the tail width varies.
app.get("/api/nextItemCode/:catCode/:subCatCode", function (req, res) {
  const catCode = (req.params.catCode || "").trim();
  const subCatCode = (req.params.subCatCode || "").trim();
  const prefix = catCode + subCatCode;

  console.log("NEXT ITEM CODE == prefix ", prefix);

  if (!catCode || !subCatCode) {
    return res.status(400).json({ error: "catCode and subCatCode are required" });
  }

  connection.query(
    "select ifnull(max(cast(substring(ITEM_CODE, ?) as unsigned)), 0) + 1 as NEXT_NO " +
    "  from item_mst " +
    " where ITEM_CODE like ? " +
    "   and substring(ITEM_CODE, ?) regexp '^[0-9]+$'",
    [prefix.length + 1, prefix + "%", prefix.length + 1],
    function (err, result) {
      if (err) {
        console.error("Error executing query:", err);
        res.status(500).json({ error: "Query execution error" });
      } else {
        const nextNo = (result && result[0] && result[0].NEXT_NO) || 1;
        // 4-digit zero-padded tail, matching the existing ABB340004 pattern.
        const itemCode = prefix + String(nextNo).padStart(4, "0");
        console.log("NEXT ITEM CODE =", itemCode);
        res.json({ ITEM_CODE: itemCode, NEXT_NO: nextNo, PREFIX: prefix });
      }
    }
  );
});

app.get("/api/purchaseitems/:vch", function (req, res) {
  connection.query(
    "select a.PJV_NO,a.SRV_NO,a.SR_NO, a.ACC_CODE," +
    "  a.ITEM_CODE, c.ITEM_NAME1 as ITEM_NAME ,' ' AS JOB_NO, " +
    " a.QTY, a.COST , ROUND( COALESCE(a.QTY,0) * COALESCE(a.COST,0) ,2) AS AMOUNT " +
    " from purchase_items a  " +
    " LEFT OUTER JOIN item_mst c ON c.ITEM_CODE = a.ITEM_CODE" +
    " WHERE  a.PJV_NO =?  " +
    " ORDER BY a.SR_NO",
    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        result = result.map((row) => ({
          ...row,
          //     QTY: row.QTY ? parseFloat(row.QTY) : 0, // Ensure it's a number
          //    COST: row.COST ? parseFloat(row.COST) : 0, // Ensure it's a number
          AMOUNT: row.AMOUNT ? parseFloat(row.AMOUNT) : 0,
        }));
        res.json(result);
        console.log("PURCHASE_ITEMS", result, req.params.vch)
      }
    }
  );
});

app.get("/api/purchaseitemsns/:vch", function (req, res) {
  connection.query(
    "select a.PJV_NO,a.SR_NO, a.PANEL_NO,a.ITEM_UNIT, " +
    "  a.ITEM_CODE,a.SUP_ITEM_DESC,a.PART_NO, c.ITEM_NAME1 as ITEM_NAME , a.JOB_NO, " +
    " a.QTY, a.UNIT_COST , a.VAT_PERC, a.DISCOUNT ,a.DR_CODE  " +
    " from purchase_items_ns a  " +
    " LEFT OUTER JOIN item_mst c ON c.ITEM_CODE = a.ITEM_CODE" +
    " WHERE  a.PJV_NO =?  " +
    " ORDER BY a.SR_NO",
    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        result = result.map((row) => ({
          ...row,
          //     QTY: row.QTY ? parseFloat(row.QTY) : 0, // Ensure it's a number
          //    COST: row.COST ? parseFloat(row.COST) : 0, // Ensure it's a number
          AMOUNT: row.AMOUNT ? parseFloat(row.AMOUNT) : 0,
        }));
        res.json(result);
        console.log("PURCHASE_ITEMS", result, req.params.vch)
      }
    }
  );
});
app.get("/api/purchaseItemsJob/:Job", function (req, res) {
  connection.query(
    "select a.SRV_NO,a.SR_NO, a.ACC_CODE," +
    " b.ACC_HEAD,  a.ITEM_CODE, c.ITEM_NAME1 as ITEM_NAME1 ,p.LPO_NO,COALESCE(l.JOB_NO, 'N/A') AS JOB_NO, " +
    " a.QTY, a.COST , ROUND( COALESCE(a.QTY,0) * COALESCE(a.COST,0) ,2) AS AMOUNT " +
    " from purchase_items a  " +
    "    left outer join purchase_hdr p on a.SRV_NO = p.PJV_NO " +
    "    left outer join lpo_net l on p.LPO_NO = l.LPO_NO " +
    "   left outer join acc_mst b on b.ACC_CODE = a.ACC_CODE " +
    "    LEFT OUTER JOIN item_mst c ON c.ITEM_CODE = a.ITEM_CODE" +
    " WHERE  l.JOB_NO = ?  " +
    " ORDER BY a.SR_NO",
    [req.params.Job],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        result = result.map((row) => ({
          ...row,
          //     QTY: row.QTY ? parseFloat(row.QTY) : 0, // Ensure it's a number
          //    COST: row.COST ? parseFloat(row.COST) : 0, // Ensure it's a number
          AMOUNT: row.AMOUNT ? parseFloat(row.AMOUNT) : 0,
        }));
        res.json(result);
        console.log("PURCHASE_ITEMS", result, req.params.vch)
      }
    }
  );
});
app.get("/api/grtnitemsjob/:Job", function (req, res) {
  connection.query(
    "select a.SRV_NO,DATE_FORMAT(b.SRV_DATE,'%d/%m/%y') AS SRV_DATE ,a.LOC_CODE ," +
    " a.PROD_CODE AS ITEM_CODE, c.ITEM_NAME1 as ITEM_NAME1 ,COALESCE(b.JOB_NO, 'N/A') AS JOB_NO, " +
    " a.QTY, a.UNIT_COST COST, ROUND( COALESCE(a.QTY,0) * COALESCE(a.UNIT_COST,0) ,2) AS AMOUNT " +
    " from goods_rtn_items a   " +
    " LEFT OUTER JOIN item_mst c ON a.PROD_CODE = c.ITEM_CODE " +
    ", goods_rtn_hdr b" +
    " WHERE  b.JOB_NO = ? and a.SRV_NO =b.SRV_NO  " +
    " ORDER BY a.SRV_NO",
    [req.params.Job],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        result = result.map((row) => ({
          ...row,
          //     QTY: row.QTY ? parseFloat(row.QTY) : 0, // Ensure it's a number
          //    COST: row.COST ? parseFloat(row.COST) : 0, // Ensure it's a number
          AMOUNT: row.AMOUNT ? parseFloat(row.AMOUNT) : 0,
        }));
        res.json(result);
        console.log("PURCHASE_ITEMS", result, req.params.vch)
      }
    }
  );
});


app.get("/api/variationsjob/:Job", function (req, res) {
  connection.query(
    "select a.VAR_DESC,DATE_FORMAT(a.VAR_DATE,'%d/%m/%y') AS VAR_DATE , a.AMOUNT " +
    " from job_variations a   " +
    " WHERE  a.JOB_NO = ?   " +
    " ORDER BY a.VAR_DATE",
    [req.params.Job],

    function (err, result) {
      if (err) {
        throw err;
      } else {

        res.json(result);
        console.log("JOB VARIATIONS", result, req.params.vch)
      }
    }
  );
});
//for Job List
app.get("/api/variations-totals", function (req, res) {
  connection.query(
    "SELECT JOB_NO, SUM(AMOUNT) AS VARIATION_AMT " +
    "FROM job_variations " +
    "GROUP BY JOB_NO",
    function (err, result) {
      if (err) throw err;
      res.json(result);
      console.log("VARIATION TOTALS", result);
    }
  );
});
// last Inv list -jobs
app.get("/api/lastinv-all", function (req, res) {
  connection.query(
    "SELECT JOB_NO, MAX(INV_NO) AS INV_NO " +
    "FROM fab_inv_hdr " +
    "GROUP BY JOB_NO",
    function (err, result) {
      if (err) throw err;
      res.json(result);
    }
  );
});
// last Inv list -jobs
app.get("/api/lastdo-all", function (req, res) {
  connection.query(
    "SELECT JOB_NO, MAX(INV_NO) AS DO_NO " +
    "FROM fab_do_hdr " +
    "GROUP BY JOB_NO",
    function (err, result) {
      if (err) throw err;
      res.json(result);
    }
  );
});
/// Received per job, in the receipt's currency (vouchers.AMOUNT_FRGN), counting only the part of
// each R.V. settled against the job's (non-cancelled) invoices — adj_dtl.STLD_AMT, as in
// JobFinancePanel. The settled part is converted with the R.V.'s own rate (AMOUNT_FRGN / AMOUNT).
// (Before: the full AMOUNT_FRGN of every R.V. that touched the job — an R.V. paying several jobs
//  was counted in full on each.)
// Received per job: the part of each receipt settled against the job's (non-cancelled) invoices.
// Sales returns (SOURCE_TYPE '08') are left out: the Job List deducts them in its own column.
app.get("/api/jobRcp-all", function (req, res) {
  connection.query(
    `SELECT x.JOB_NO,
            ROUND(SUM(CASE WHEN v.AMOUNT IS NULL OR v.AMOUNT = 0 OR v.AMOUNT_FRGN IS NULL
                           THEN a.STLD_AMT
                           ELSE a.STLD_AMT * v.AMOUNT_FRGN / v.AMOUNT END), 2) AS RCP_AMT
       FROM (SELECT DISTINCT f.JOB_NO, f.INV_NO
               FROM fab_inv_hdr f
              WHERE COALESCE(f.INV_CANCELLED, 'N') <> 'Y') x
       JOIN adj_dtl a
         ON a.STLD_DOC  = x.INV_NO
        AND a.STLD_TYPE = '06'
        AND COALESCE(a.SOURCE_TYPE, '') <> '08'
       LEFT JOIN vouchers v
         ON v.TRAN_TYPE = a.SOURCE_TYPE
        AND v.VCHR_NO   = a.SOURCE_DOC
      GROUP BY x.JOB_NO`,
    function (err, result) {
      if (err) {
        console.error("jobRcp-all:", err);
        return res.status(500).json({ error: err.message });
      }
      res.json(result);
    }
  );
});
app.get("/api/expaccjob/:Job", function (req, res) {
  connection.query(
    "select a.EXP_CODE,a.ACC_CODE , b.ACC_HEAD " +
    " from job_expenses_link a   " +
    " LEFT OUTER JOIN acc_mst b ON a.ACC_CODE = b.ACC_CODE " +
    " WHERE  a.JOB_NO = ?   " +
    " ORDER BY a.EXP_CODE",
    [req.params.Job],

    function (err, result) {
      if (err) {
        throw err;
      } else {

        res.json(result);
        console.log("JOB LINKED ACCOUNTS", result, req.params.vch)
      }
    }
  );
});

app.get("/api/getMaxDoc/:table/:field", async (req, res) => {
  const { table, field } = req.params;

  try {
    /*  const pool = mysqlPromise.createPool({
        host: dbIp,
        user: "root",
        password: "Digital@65",
        database: "hayat",
      });*/

    const [rows] = await connection.promise().query(`CALL get_max_docno(?, ?)`, [table.toLowerCase(), field]);
    const result = rows[0][0].max_value;
    switch (table) {
      case "PRET_HDR":
        {
          res.json({ maxValue: String(Number(result.substring(0, 6)) + 1).padStart(6, "0") + 'RLV1' });
          console.log("maxDoc=", result);
          break;
        }
      case "CRNOTE_HDR":
        {
          res.json({ maxValue: 'CR' + String(Number(result.substring(2, 10)) + 1).padStart(8, "0") });
          console.log("maxDoc CRNOTE_HDR =", result.substring(2, 10));
          break;
        }
      default: {
        res.json({ maxValue: String(Number(result) + 1).padStart(10, "0") });
        console.log("maxDoc (default)=", result);
        break;
      }
    }
  } catch (err) {
    console.error("Error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/purfrgnhdr/:vch", function (req, res) {
  connection.query(
    "select a.PJV_NO,DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') PJV_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.ACC_CODE,a.INV_AMOUNT_FRGN, a.INV_AMOUNT_LOCAL,a.CURR_CODE, a.CONV_RATE," +
    " a.DISCOUNT,a.PO_NO,a.SRV_NO,a.INV_NO, " +
    " DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE ,a.NARRATION ,a.VAT_AMOUNT " +
    " from pur_frgn_hdr a left outer join  sup_mst b on b.sup_code = a.SUP_CODE  WHERE  a.PJV_NO =?  ",

    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        res.json(result);
        //  console.log("PURCHASE_HDR", result)
      }
    }
  );
});
app.get("/api/gittypesfp/:vch", function (req, res) {
  connection.query(
    `SELECT a.GIT_TYPE AS expCode, b.TYPE_DES AS expHead, a.ACC_CODE, a.AMOUNT as amount
     FROM lcst_trn a , git_types b where a.GIT_TYPE= b.TYPE_CODE
     AND VCHR_NO = ? 
  
     UNION ALL
  
     SELECT TYPE_CODE AS expCode, TYPE_DES AS expHead, '' AS ACC_CODE, NULL  
     FROM git_types g
     WHERE NOT EXISTS (
         SELECT 1 FROM lcst_trn t WHERE t.VCHR_NO = ? AND t.GIT_TYPE = g.TYPE_CODE
     )
  
     ORDER BY expCode`,
    [req.params.vch, req.params.vch],  // Pass the parameter twice
    function (err, result) {
      if (err) {
        throw err;
      } else {
        res.json(result);
        //  console.log("Git Types", result);
      }
    }
  );
});
app.get("/api/purfrgnitems/:vch", function (req, res) {
  connection.query(
    "select a.PJV_NO, CAST(a.SR_NO AS CHAR) AS SR_NO, " +
    "  a.ITEM_CODE, c.ITEM_NAME1 as ITEM_NAME , " +
    " a.QTY, COALESCE(a.COST_FC,0) COST_FC, a.UNIT_COST,ROUND( COALESCE(a.QTY,0) * COALESCE(a.UNIT_COST,0) ,2) AS AMOUNT " +
    " from pur_frgn_items a " +
    " left outer join item_mst c on c.item_code = a.item_code" +
    " WHERE  a.PJV_NO =?  " +
    " ORDER BY a.SR_NO",
    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        result = result.map((row) => ({
          ...row,
          //     QTY: row.QTY ? parseFloat(row.QTY) : 0, // Ensure it's a number
          //    COST: row.COST ? parseFloat(row.COST) : 0, // Ensure it's a number
          AMOUNT: row.AMOUNT ? parseFloat(row.AMOUNT) : 0,
        }));
        res.json(result);
        //   console.log("PUR_FRGN_ITEMS", result, req.params.vch)
      }
    }
  );
});

app.get("/api/tranaccNext/:vch", function (req, res) {
  connection.query(
    "select a.PJV_NO,DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') PJV_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.ACC_CODE,a.INV_AMOUNT_FRGN, a.INV_AMOUNT_LOCAL,a.CURR_CODE, a.CONV_RATE," +
    " a.DISCOUNT,a.PO_NO,a.INV_NO, " +
    " DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE ,a.NARRATION ,a.VAT_AMOUNT " +
    " from pur_frgn_hdr a left outer join  sup_mst b on b.sup_code = a.SUP_CODE  WHERE  a.PJV_NO =?  ",

    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Purchase LC LST", result.rows);
        res.json(result);
        console.log("tran_acc", result)
      }
    }
  );
});
app.get("/api/prethdr/:vch", function (req, res) {
  connection.query(
    "select a.VCHR_NO, DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') as VCHR_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.INV_AMOUNT, a.PJV_NO, a.INV_NO," +
    " DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') as INV_DATE," +
    " a.NARRATION, a.DISCOUNT, a.VAT_PERC, a.VAT_AMOUNT" +
    " from pret_hdr a left outer join sup_mst b ON a.SUP_CODE = b.SUP_CODE" +
    " where a.VCHR_NO = ?",
    [req.params.vch],
    function (err, result) {
      if (err) {
        console.error("prethdr:", err);
        return res.status(500).json({ message: err.sqlMessage || "Query error" });
      }
      res.json(result);
    }
  );
});
app.get("/api/nstklst/:dys", function (req, res) {
  connection.query(
    "select a.PJV_NO,DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') PJV_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.INV_NET_AMT, a.LPO_NO,a.DR_CODE,a.INV_NO,DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE,a.NARRATION ," +
    // Every job on the purchase's lines, e.g. '3878, 3901' (14-Dec-2026)
    " (SELECT GROUP_CONCAT(DISTINCT i.JOB_NO ORDER BY i.JOB_NO SEPARATOR ', ')" +
    "    FROM purchase_items_ns i" +
    "   WHERE i.PJV_NO = a.PJV_NO" +
    "     AND i.JOB_NO IS NOT NULL AND i.JOB_NO <> '') AS JOB_NO," +
    " a.CREATED_BY,DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " a.LAST_EDITED_BY,DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from purchase_hdr_ns a left outer join sup_mst b on b.SUP_CODE = a.SUP_CODE  " +
    " where  a.PJV_DATE >= CURDATE() - INTERVAL ? DAY   " +
    " ORDER BY a.PJV_NO DESC",

    [req.params.dys],

    function (err, result) {
      if (err) {
        console.error("nstklst error:", err);
        return res.status(500).json({ error: err.message });
      }
      res.json(result);
    }
  );
});



app.get("/api/ngplst/:dys", function (req, res) {
  connection.query(
    "select a.PRCH_NO,DATE_FORMAT(a.PRCH_DATE,'%d/%m/%Y') PRCH_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.AMOUNT, a.LPO_NO,a.JOB_NO,a.INV_NO,DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') INV_DATE,a.NARRATION , " +
    " a.CREATED_BY,DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " a.LAST_EDITED_BY,DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from ngp_net a left outer join sup_mst b on b.SUP_CODE = a.SUP_CODE  " +
    " where  a.PRCH_DATE >= CURDATE() - INTERVAL ? DAY   " +
    " ORDER BY a.PRCH_NO DESC",

    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //  console.log("Oracle Purchase LC LST", result.rows);
        res.json(result)
      }
    }
  );
});

app.get("/api/pretlst/:dys", function (req, res) {


  connection.query(
    "select a.VCHR_NO, DATE_FORMAT(a.VCHR_DATE,'%d/%m/%Y') VCHR_DATE," +
    "a.PJV_NO,DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') PJV_DATE, a.SUP_CODE," +
    " b.SUP_NAME, a.INV_AMOUNT,  VAT_PERC,NARRATION ,DISCOUNT," +
    " a.CREATED_BY, " +
    " DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON, " +
    " a.LAST_EDITED_BY," +
    " DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    " from pret_hdr a left outer join sup_mst b ON  a.SUP_CODE = b.SUP_CODE " +
    " where  a.VCHR_DATE >= CURDATE() - INTERVAL ? DAY " +
    " ORDER BY a.VCHR_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Oracle Pret  LST", result.rows);
        res.json(result);

      }
    }
  );
});

app.get("/api/nextQuotNo", function (req, res) {
  connection.query(
    "SELECT (MAX(CAST(LEFT(a.QUOT_NO, 10) AS UNSIGNED)) + 1) AS NextQt " +
    "FROM quot_hdr a",
    function (err, results) {
      if (err) {
        console.error("nextQuotNo error:", err);
        return res.status(500).json({ message: "Failed to get next quote number" });
      }
      const nextQt = results[0].NextQt || 1; // empty table -> MAX is NULL -> default to 1
      const strQt = String(nextQt).padStart(10, "0");
      console.log("Next Quot No:", nextQt, "Str Quote =>", strQt);

      res.json({ strQt, maxValue: nextQt });
    }
  );
});


app.get("/api/nextPjvNo", function (req, res) {
  // Prefix from frontend: SP, NS, NG, FP ... ; defaults to "00" if not passed
  let prefix = String(req.query.prefix || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{2}$/.test(prefix)) prefix = "00";

  connection.query(
    "SELECT COALESCE(MAX(CAST(SUBSTR(a.PJV_NO, 3, 8) AS UNSIGNED)), 0) + 1 AS NextPjv " +
    "  FROM V_PURCHASE_FULL a ",
    function (err, results) {
      if (err) {
        console.error("nextPjvNo error:", err);
        return res.status(500).json({ error: "Could not generate next PJV No." });
      }
      const nextNo = prefix + String(results[0].NextPjv).padStart(8, "0");
      console.log("Next PJV No. =>", nextNo);
      res.json(nextNo);
    }
  );
});

app.get("/api/nextdo", function (req, res) {
  connection.query(
    "select (Max(a.INV_NO)+1) AS NextDo " +
    " from fab_do_hdr a ",
    function (err, results, fields) {
      if (err) {
        throw err;
      } else {
        console.log("Next  DO No.", results[0].NextDo)
        const strDo = String(results[0].NextDo).trim();
        console.log('Str D/O =>', strDo.padStart(10, 0));

        //padStart(10, '0'));
        //.padStart(10, '0')
        res.json(strDo.padStart(10, 0));

      }
    }
  );
});


app.get("/api/dolist/:dys", function (req, res) {
  connection.query(
    "select a.INV_NO DO_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') DO_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.JOB_NO, a.DO_NO INV_NO, a.DO_APPROVED, a.QUOT_NO ,a.PROJECT_DETAIL," +
    " a.LPO_NO, DATE_FORMAT(a.LPO_DATE,'%d/%m/%Y') AS LPO_DATE, a.CONTACT_PERSON ," +
    " a.CREATED_BY," +
    " DATE_FORMAT(a.CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " a.LAST_EDITED_BY," +
    " DATE_FORMAT(a.LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +

    " from fab_do_hdr a LEFT OUTER JOIN cus_mst b  ON (a.CUST_CODE = b.CUST_CODE) " +

    " where  a.INV_DATE >= CURDATE() - INTERVAL ? DAY  " +
    "  ORDER BY a.INV_NO DESC",
    [req.params.dys],

    function (err, results, fields) {
      if (err) {
        throw err;
      } else {
        //    console.log("Oracle DO LST", result.rows);
        res.json(results);

      }
    }
  );
});

app.get("/api/dolistcust/:cus", function (req, res) {
  connection.query(
    "select a.INV_NO , DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') DO_DATE, a.CUST_CODE," +
    " b.CUST_NAME, a.JOB_NO, a.DO_NO, a.DO_APPROVED, a.QUOT_NO ," +
    " a.LPO_NO, DATE_FORMAT(a.LPO_DATE,'%d%m%Y') AS LPO_DATE, a.CONTACT_PERSON " +
    " from fab_do_hdr a LEFT OUTER JOIN cus_mst b  ON (a.CUST_CODE = b.CUST_CODE) " +
    " where  a.CUST_CODE >= ?  " +
    "  ORDER BY a.INV_NO DESC",
    [req.params.cus],

    function (err, results, fields) {
      if (err) {
        throw err;
      } else {
        //    console.log("Oracle DO LST", result.rows);
        res.json(results);

      }
    }
  );
});

app.get("/api/fabdohdr/:doNo", function (req, res) {
  console.log("DO_HDR", req.params.doNo);
  connection.query(
    "SELECT a.INV_NO ,a.DO_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS DO_DATE, a.CUST_CODE, " +
    "b.CUST_NAME, a.JOB_NO,  a.DO_APPROVED, a.QUOT_NO, a.LPO_NO,a.CONTACT_PERSON, a.PROJECT_DETAIL," +
    "DATE_FORMAT(a.LPO_DATE,'%d/%m/%Y') AS LPO_DATE  " +
    "FROM fab_do_hdr a " +
    "left outer join cus_mst b on a.cust_code = b.cust_code " +
    "WHERE a.INV_NO = ?",
    [req.params.doNo],   // <-- Missing comma before!
    (err, results) => {
      if (err) {
        console.error(err);
        res.status(500).send("Database error");
        return;
      }
      console.log(results);
      res.json(results);
    }
  );
});

app.get("/api/jobdoreg", function (req, res) {
  const { start_date, end_date } = req.query;

  console.log("DO_REG", start_date);
  connection.query(
    "SELECT a.INV_NO AS DO_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS DO_DATE, a.CUST_CODE, " +
    "b.CUST_NAME, a.JOB_NO, a.DO_NO, a.PAYMENT_TERMS, a.QUOT_NO, a.LPO_NO,a.CONTACT_PERSON, " +
    "DATE_FORMAT(a.LPO_DATE,'%d/%m/%Y') AS LPO_DATE , a.PRINTED_BY " +
    "from fab_do_hdr a " +
    "left outer join cus_mst b on a.cust_code = b.cust_code " +
    "WHERE a.INV_DATE BETWEEN ? AND ? ORDER BY INV_DATE, INV_NO",
    [start_date, end_date],   // <-- Missing comma before!
    (err, results) => {
      if (err) {
        console.error(err);
        res.status(500).send("Database error");
        return;
      }
      console.log(results);
      res.json(results);
    }
  );
});
app.get("/api/fabdoitems/:doNo", function (req, res) {
  console.log("DO_DO_DTL", req.params.doNo);
  connection.query(
    "SELECT a.INV_NO DO_NO, DATE_FORMAT(a.INV_DATE,'%d%m%Y') AS DO_DATE,  " +
    " a.SR_NO,  a.ITEM_CODE, a.PANEL_NO, a.INV_ITEM_DESC AS ITEM_DESC ,a.INV_QTY AS QTY ,a.INV_UNIT as UNIT  " +
    "from fab_do_dtl a " +
    "WHERE a.INV_NO = ? order by a.sr_no",
    [req.params.doNo],
    (err, results) => {
      if (err) {
        console.error(err);
        res.status(500).send("Database error");
        return;
      }
      res.json(results);
    }
  );
});
app.get("/api/pretitems/:vchr", function (req, res) {


  connection.query(
    "select a.VCHR_NO,DATE_FORMAT(a.VCHR_DATE,'%d%m%Y') VCHR_DATE," +
    " a.ITEM_CODE, b.ITEM_NAME1 as ITEM_NAME,a.QTY, a.COST ,a.SR_NO, (a.QTY * a.COST) AMOUNT" +
    " from pret_items a" +
    " left outer join item_mst b  on  a.item_code = b.item_code " +
    " where  a.vchr_no = ? " +
    "  ORDER BY a.SR_NO",
    [req.params.vchr],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log(" Pret_items ", result);
        res.json(result);
        // conn.close();
      }
    }
  );
});

app.get("/api/netsales/:vchr", function (req, res) {
  var pool = orcl1.getPool();
  pool.getConnection(function (err, conn) {
    //console.log('Sales Invoice Net_Sales ');

    conn.execute(
      "select a.INV_NO,a.INV_DATE," +
      " a.CUST_CODE, a.LPO_NO, a.ADDL_CUST_NAME, a.AMOUNT, a.DISCOUNT, a.ROUND_OFF, " +
      " a.CURR_ENCY, a.VAT_PERC, a.VAT_AMOUNT, a.SMAN_CODE, a.DISC_PER " +
      " from net_sales a where a.INV_NO = :vchr",
      [req.params.vchr],
      {
        outFormat: orcl1.OBJECT,
      },
      function (err, result) {
        if (err) {
          throw err;
        } else {
          //   console.log("Oracle Sinv Netsales ", result.rows);
          res.end(JSON.stringify(result.rows));
          conn.close();
        }
      }
    );
  });
});


app.get("/api/itemsal", function (req, res) {
  // console.log('Sales Invoice Items ');
  const { ItemCd, start_date, end_date } = req.query;
  console.log(ItemCd, start_date, end_date);

  const invFilter = ItemCd
    ? (`AND ITEM_CODE = ?`)
    : "";
  const params = ItemCd
    ? [start_date, end_date, ItemCd]
    : [start_date, end_date];

  connection.query(
    "SELECT t.* , n.CUST_CODE, c.CUST_NAME, i.ITEM_NAME1 FROM (" +
    "  SELECT a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS INV_DATE," +
    "  a.ITEM_CODE, a.ITEM_DES1, a.INV_QTY, a.INV_UNIT,a.INV_RATE," +
    "  COALESCE(a.SR_NO, ROW_NUMBER() OVER (ORDER BY a.INV_NO)) AS SR_NO," +
    "  COALESCE(a.INV_QTY,0) * COALESCE(a.INV_RATE,0) AS AMOUNT" +
    "  FROM invoice a  " +
    " WHERE a.INV_DATE between ? and ? " +
    ` ${invFilter} ` +
    " ) t left outer join net_sales n on (t.inv_no= n.INV_NO) " +
    "  LEFT outer join cus_mst c on (c.CUST_CODE =n.CUST_CODE) " +
    "  LEFT outer join item_mst i on (i.ITEM_CODE = t.ITEM_CODE) ORDER BY SR_NO",
    params,

    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("Invoice Items ", result);
        res.json(result);
      }

    }
  );
});

app.get("/api/itempur", function (req, res) {
  // console.log('Sales Invoice Items ');
  const { ItemCd, start_date, end_date } = req.query;
  console.log(ItemCd, start_date, end_date);


  const query =
    "SELECT t.*, DATE_FORMAT(n.PJV_DATE,'%d/%m/%Y') AS PRCH_DATE, n.SUP_CODE, c.SUP_NAME, i.ITEM_NAME1 " +
    "FROM (" +
    "  SELECT a.SRV_NO as PRCH_NO, " +
    "  a.ITEM_CODE, a.QTY, a.ITEM_UNIT, a.COST, " +
    "  COALESCE(a.SR_NO, ROW_NUMBER() OVER (ORDER BY a.SRV_NO)) AS SR_NO, " +
    "  COALESCE(a.QTY,0) * COALESCE(a.COST,0) AS AMOUNT " +
    "  FROM purchase_items a " +
    (ItemCd ? "WHERE a.ITEM_CODE = ? " : "") +
    ") t " +
    "LEFT OUTER JOIN purchase_hdr n ON (t.PRCH_NO = n.PJV_NO) " +
    "LEFT OUTER JOIN sup_mst c ON (c.SUP_CODE = n.SUP_CODE) " +
    "LEFT OUTER JOIN item_mst i ON (i.ITEM_CODE = t.ITEM_CODE) " +
    "WHERE n.PJV_DATE BETWEEN ? AND ? " +
    "ORDER BY t.SR_NO";

  // Build params conditionally
  const params = ItemCd
    ? [ItemCd, start_date, end_date]
    : [start_date, end_date];
  connection.query(query, params, function (err, result) {
    if (err) {
      throw err;
    } else {
      console.log("Purchase Items ", result);
      res.json(result);
    }
  });
});

app.get("/api/custsal", function (req, res) {
  // console.log('Sales Invoice Items ');
  const { ItemCd, start_date, end_date } = req.query;

  console.log('custsal==>', ItemCd, start_date, end_date);
  const invFilter = ItemCd
    ? (`AND CUST_CODE = ?`)
    : "";
  const params = ItemCd
    ? [start_date, end_date, ItemCd, start_date, end_date, ItemCd]
    : [start_date, end_date, start_date, end_date];

  connection.query(
    "SELECT t.* ,  c.CUST_NAME,j.PROJ_NAME,j.CONTACT_PER ,j.DESIGNER ,j.PLACE_OF_DLV ,j.MEANS_PAYMENTS, " +
    " j.MEANS_TRANSPORT FROM (" +
    "  SELECT a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS INV_DATE," +
    "  a.CUST_CODE,  '' AS JOB_NO, a.LPO_NO, '' AS QUOT_NO,'' AS CONTRACT_AMT_PERCENT, a.AMOUNT" +
    "  FROM net_sales a  " +
    " WHERE a.INV_DATE between ? and ? " +
    `${invFilter} ` +
    " UNION ALL " +
    "  SELECT a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS INV_DATE," +
    "  a.CUST_CODE,   a.JOB_NO, a.LPO_NO,  a.QUOT_NO, a.CONTRACT_AMT_PERCENT,a.NET_AMT AS AMOUNT " +
    "  FROM fab_inv_hdr a  " +
    " WHERE  a.INV_DATE between ? and ? " +
    `${invFilter} ` +
    " ) t    LEFT outer join cus_mst c on (c.CUST_CODE =t.CUST_CODE) " +
    " LEFT OUTER JOIN job_card j on (j.JOB_NO = t.JOB_NO) " +
    "  ORDER BY 1",
    params,

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //   console.log("Cust.Sales ", result);
        res.json(result);
      }

    }
  );
});


app.get("/api/jobsal", function (req, res) {
  // console.log('Sales Invoice Items ');
  const { ItemCd, start_date, end_date } = req.query;

  console.log('custsal==>', ItemCd, start_date, end_date);
  const invFilter = ItemCd
    ? (`AND JOB_NO = ?`)
    : "";
  const params = ItemCd
    ? [start_date, end_date, ItemCd, start_date, end_date, ItemCd]
    : [start_date, end_date, start_date, end_date];

  connection.query(
    "SELECT t.* ,  c.CUST_NAME,j.PROJ_NAME,j.CONTACT_PER ,j.DESIGNER ,j.PLACE_OF_DLV ,j.MEANS_PAYMENTS, " +
    " j.MEANS_TRANSPORT ,n.CUR_NAME ,s.SMAN_NAME FROM (" +
    "  SELECT a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS INV_DATE," +
    "  a.CUST_CODE,  a.CURR_CODE, a.JOB_NO, a.LPO_NO,  a.DO_NO, a.CONTRACT_AMT_PERCENT,a.NET_AMT AS AMOUNT " +
    "  FROM fab_inv_hdr a  " +
    " WHERE  a.INV_DATE between ? and ? " +
    `${invFilter} ` +
    " ) t    LEFT outer join cus_mst c on (c.CUST_CODE =t.CUST_CODE) " +
    " LEFT OUTER JOIN job_card j on (j.JOB_NO = t.JOB_NO) " +
    " LEFT OUTER JOIN nation_mst n on (n.CUR_CODE= t.CURR_CODE) " +
    " LEFT OUTER JOIN sman_mst s on (s.SMAN_CODE= j.SMAN_CODE) " +
    "  ORDER BY 1",
    params,

    function (err, result) {
      if (err) {
        throw err;
      } else {
        // console.log("Cust.Sales ", result);
        res.json(result);
      }

    }
  );
});

// groupBy parameter: "SUP"  = group by Supplier then Item
//                   "ITEM" = group by Item then Supplier

app.get("/api/purchaseReport", (req, res) => {
  const { groupBy = "SUP", groupType = "SUM", start_date, end_date, ItemCd } = req.query;
  if (!start_date || !end_date) {
    return res.status(400).json({ error: "start_date and end_date are required" });
  }

  const bySup = String(groupBy).toUpperCase() !== "ITEM";      // SUP = Party wise, ITEM = Item wise
  const detail = String(groupType).toUpperCase() === "DTL";    // SUM = Summary, DTL = Detailed

  const keyCols = bySup
    ? "v.SUP_CODE, v.SUP_NAME, v.ITEM_CODE, v.ITEM_NAME"
    : "v.ITEM_CODE, v.ITEM_NAME, v.SUP_CODE, v.SUP_NAME";

  let selectCols, groupCols, orderCols;
  if (detail) {
    selectCols = `v.PJV_NO, DATE_FORMAT(v.PJV_DATE,'%d/%m/%Y') AS PJV_DATE, ${keyCols}, v.ITEM_UNIT`;
    groupCols = `v.PJV_NO, v.PJV_DATE, ${keyCols}, v.ITEM_UNIT, v.QTY, v.COST`;
    orderCols = `${bySup ? "v.SUP_CODE" : "v.ITEM_CODE"}, v.PJV_DATE, v.PJV_NO, ${bySup ? "v.ITEM_CODE" : "v.SUP_CODE"}`;
  } else {
    selectCols = keyCols;
    groupCols = keyCols;
    orderCols = keyCols;
  }

  // Code box on the parameter screen: supplier code when Party wise, item code when Item wise
  const code = String(ItemCd || "").trim();
  const codeFilter = code ? (bySup ? " AND v.SUP_CODE = ?" : " AND v.ITEM_CODE = ?") : "";
  const params = code ? [start_date, end_date, code] : [start_date, end_date];

  const sql =
    `SELECT ${selectCols},
            SUM(v.QTY) AS TOTAL_QTY, MAX(v.COST) AS COST, SUM(AMOUNT) AS AMOUNT,SUM(DISC_AMT) AS TOTAL_DISC, SUM(VAT_AMOUNT) AS VAT_AMOUNT,  SUM(v.NET_AMOUNT) AS TOTAL_AMOUNT
       FROM v_purchase_details v
      WHERE v.PJV_DATE >= ? AND v.PJV_DATE < DATE_ADD(?, INTERVAL 1 DAY)${codeFilter}
      GROUP BY ${groupCols}
      ORDER BY ${orderCols}`;

  connection.query(sql, params, (err, rows) => {
    if (err) {
      console.error("purchaseReport:", err.sqlMessage || err.message, "\n", sql, params);
      return res.status(500).json({ error: err.sqlMessage || err.message });
    }
    console.log(`purchaseReport ${bySup ? "SUP" : "ITEM"}/${detail ? "DTL" : "SUM"} ${start_date}..${end_date} ${code || "(all)"}: ${rows.length} rows`);
    res.json(rows);
  });
});
app.get("/api/suppur", function (req, res) {
  const { ItemCd, start_date, end_date } = req.query;
  const query =
    "SELECT t.*, c.SUP_NAME, COALESCE(g.GROSS_AMT, 0) AS GROSS_AMT, " +
    // VAT on the line total (gross) after discount
    "  ROUND((COALESCE(g.GROSS_AMT, 0) - COALESCE(t.DISCOUNT, 0)) * COALESCE(t.VAT_PERC, 0) / 100, 2) AS VAT_AMOUNT " +
    "FROM (" +
    "  SELECT a.PJV_NO, DATE_FORMAT(a.PJV_DATE,'%d/%m/%Y') AS PJV_DATE," +
    "  a.SUP_CODE, a.PO_NO, a.INV_NO, DATE_FORMAT(a.INV_DATE,'%d/%m/%Y') AS INV_DATE, a.INV_AMOUNT as AMOUNT," +
    "  a.DISCOUNT, a.VAT_PERC, a.RND_OFF " +
    "  FROM purchase_hdr a " +
    "  WHERE a.PJV_DATE BETWEEN ? AND ? " +
    (ItemCd ? "AND a.SUP_CODE = ? " : "") +
    ") t " +
    "LEFT OUTER JOIN sup_mst c ON (c.SUP_CODE = t.SUP_CODE) " +
    // line total per PJV, summed once per PJV before the join
    "LEFT OUTER JOIN (" +
    "  SELECT PJV_NO, ROUND(SUM(COALESCE(QTY,0) * COALESCE(COST,0)), 2) AS GROSS_AMT " +
    "  FROM purchase_items GROUP BY PJV_NO" +
    ") g ON (g.PJV_NO = t.PJV_NO) " +
    "ORDER BY t.PJV_NO";

  const params = ItemCd
    ? [start_date, end_date, ItemCd]
    : [start_date, end_date];

  connection.query(query, params, function (err, result) {
    if (err) {
      // a thrown error here would crash the whole API process
      console.error("Sup.Purchase failed:", err);
      return res.status(500).json({ message: err.sqlMessage || "Supplier purchase query failed" });
    }
    res.json(result);
  });
});
app.get("/api/supdueinv", function (req, res) {
  const { end_date } = req.query;
  console.log('end_date=', end_date);
  // Option A — Use end_date from frontend (flexible)
  const query = `
    SELECT 
      a.ACC_CODE, 
      a.VCHR_NO, 
      a.TRAN_TYPE, 
      DATE_FORMAT(a.DATTE,'%d/%m/%Y') AS DATTE, 
      b.SUP_NAME,
      a.DR_AMT, 
      a.CR_AMT,
      a.BALANCE,
      b.CR_PERIOD,
      DATEDIFF(?, a.DATTE) AS OVERDUE_DAYS
    FROM v_sup_outstanding_bill a  
    JOIN sup_mst b ON a.ACC_CODE = b.SUP_CODE
    WHERE DATEDIFF(?, a.DATTE) > b.CR_PERIOD
    ORDER BY a.DATTE 
  `;

  const params = [end_date, end_date];  // ✅ passed twice for both DATEDIFF usages

  connection.query(query, params, function (err, result) {
    if (err) {
      console.error("Sup Overdue Bills Error:", err);
      return res.status(500).json({ error: "Database error", details: err.message }); // ✅ proper error handling
    }
    console.log("Sup.Overdue Bills", result);
    res.json(result);
  });
});


app.get("/api/sadjlst/:dys", function (req, res) {
  connection.query(
    "select a.VCHR_NO,To_char(a.VCHR_DATE,'DD/MM/RRRR') VCHR_DATE," +
    " a.NARRATION " +
    " from stk_adj_hdr a where  a.VCHR_DATE >= SYSDATE - :dys " +
    "  ORDER BY a.VCHR_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle LPOLST", result);
        res.json(result)

      }
    }
  );

});

app.get("/api/gtrnlst/:dys", function (req, res) {
  connection.query(
    "select a.GTRN_NO,DATE_FORMAT(a.GTRN_DATE,'%d/%m/%Y') GTRN_DATE," +
    " a.GTRN_NARRATION  AS NARRATION,LOC_FROM,LOC_TO" +
    " from gtrn_hdr a where  a.GTRN_DATE >= CURDATE() -INTERVAL ? DAY " +
    "  ORDER BY a.GTRN_NO DESC",
    [req.params.dys],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("gtrn list===>>", result);
        res.json(result)
        //  conn.close();
      }
    }
  );
});
app.get("/api/gtrnhdr/:Vch", function (req, res) {
  connection.query(
    "select a.GTRN_NO,DATE_FORMAT(a.GTRN_DATE,'%d/%m/%Y') GTRN_DATE," +
    " a.GTRN_NARRATION  AS NARRATION,LOC_FROM, LOC_TO " +
    " from gtrn_hdr a where  a.GTRN_NO =? " +
    "  ORDER BY a.GTRN_NO DESC",
    [req.params.Vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        console.log("gtrn lHdr===>>", result);
        res.json(result)
        //  conn.close();
      }
    }
  );
});

app.get("/api/gtrnitems/:vch", function (req, res) {
  connection.query(
    "select a.GTRN_NO,DATE_FORMAT(a.GTRN_DATE,'%d/%m/%Y') GTRN_DATE," +
    " a.LOC_FROM, a.LOC_TO ,a.ITEM_CODE, a.QTY,a.SR_NO, a.UNIT_COST,' ' as UOM " +
    " from gtrn_items a where  a.GTRN_NO =?  " +
    "  ORDER BY a.SR_NO  DESC",
    [req.params.vch],

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle LPOLST", result);
        res.json(result)
        //  conn.close();
      }
    }
  );
});



app.get("/api/catlst", function (req, res) {
  connection.query(

    "select CAT_CODE, CAT_NAME" + " from cat_mst order by CAT_CODE",
    {},

    function (error, results, fields) {
      if (error) throw error;
      res.json(results);

      //console.log(results);
    }
  );
});


app.get("/api/catmst/:id", function (req, res) {

  connection.query(
    "select CAT_CODE, CAT_NAME " + "FROM cat_mst WHERE CAT_CODE=?",
    [req.params.id],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        //console.log("Oracle-LocMst ", result);
        res.json(result);

      }
    }
  );
});

//Save to cat_mst
app.post("/api/save-catmst", (req, res) => {
  const data = req.body; // Receive data from frontend
  console.log("Save-Cat_mst");
  if (!data || Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No data provided" });
  }

  // Extract keys and values from the request body
  const columns = Object.keys(data).join(", ");
  const values = Object.values(data);
  const updateClause = Object.keys(data)
    .map((key) => `${key} = VALUES(${key})`)
    .join(", ");

  // MySQL Query with ON DUPLICATE KEY UPDATE
  const query = `INSERT INTO cat_mst (${columns}) VALUES (${values.map(() => "?").join(", ")}) 
                   ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating catg.Master:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.json({ message: "Catg. Code inserted/updated successfully", result });
  });
})
app.get("/api/itmsubcat/:cat/:scat", function (req, res) {
  console.log("itmscatent entered" + req.params.cat + " - " + req.params.scat);

  connection.query(
    "select a.CAT_CODE,b.CAT_NAME, a.SUB_CAT_CODE, a.SUB_CAT_NAME " +
    "FROM item_subcat a, CAT_MST b WHERE a.cat_code = b.cat_code and a.CAT_CODE=? AND a.SUB_CAT_CODE =?",
    [req.params.cat, req.params.scat],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        console.log("ITEM_SUBCAT ", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/sinqtypelst", function (req, res) {
  // console.log('Sales Enq.Type. ');

  connection.query(
    "select INQ_TYPE_CODE,INQ_TYPE_DESC" +
    "  from inq_type_mst ORDER BY INQ_TYPE_CODE",

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle SmanMst", result);
        res.json(result);
        //  conn.close();
      }
    }
  );
});

app.get("/api/sinqtype/:id", function (req, res) {
  connection.query(
    "select INQ_TYPE_CODE, INQ_TYPE_DESC " +
    "FROM inq_type_mst WHERE INQ_TYPE_CODE=?",
    [req.params.id],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        // console.log("Oracle-Sinq Type", result);
        res.json(result)

      }
    }
  );
});
app.post("/api/save-sinqstat", (req, res) => {
  const data = req.body; // Receive data from frontend
  console.log("Save-J inq_type_mst");
  if (!data || Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No data provided" });
  }

  // Extract keys and values from the request body
  const columns = Object.keys(data).join(", ");
  const values = Object.values(data);
  const updateClause = Object.keys(data)
    .map((key) => `${key} = VALUES(${key})`)
    .join(", ");

  // MySQL Query with ON DUPLICATE KEY UPDATE
  const query = `INSERT INTO inq_type_mst (${columns}) VALUES (${values.map(() => "?").join(", ")}) 
                   ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating Inq Type Master Master:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.json({ message: "Inq Type Master  inserted/updated successfully", result });
  });
})
//delete Cus DELETE RECORD
app.delete("/api/cusDelete/:id", function (req, res, next) {
  var sql = "DELETE FROM cus_mst WHERE CUST_CODE = ?";
  connection.query(sql, [req.params.id], function (err, result) {
    if (err) throw err;
    //  console.log("Number of records deleted: " + result.affectedRows);
  });
});
//Cmp Name
app.get("/api/cmpname", function (req, res) {
  connection.query(
    "select NAME, PLACE " + " FROM company ",
    [],

    function (error, results) {
      if (error) throw error;
      res.json(results);

    }
  );
});


// Item Master
app.get("/api/itemlst/:catg", function (req, res) {
  console.log("ITEMLST 11");

  connection.query(
    "select LOC_CODE, ITEM_CODE , ITEM_NAME1 , CL_STOCK, ITEM_UNIT, CAT_CODE, SUB_CAT, BRAND" +
    " FROM item_mst  WHERE CAT_CODE like ? AND ITEM_NAME1 <>'.' order by ITEM_NAME1",
    [req.params.catg],

    //Decode(:catg,'null','%', :catg)
    function (error, results) {
      if (error) throw error;
      res.json(results);
    }
  );
});

app.get("/api/itmlst", function (req, res) {
  //console.log(catg)
  //const tableName= 'ITEM_MST';
  connection.query(
    "select LOC_CODE, ITEM_CODE , ITEM_NAME1,ARTICLE_CODE,OP_STOCK, CL_STOCK, ITEM_UNIT, CAT_CODE, SUB_CAT, BRAND, cl_stock," +
    "COST_PRICE, ITEM_DATE, SUP_CODE,SALES_ACCOUNT  FROM item_mst  order by cat_code, sub_cat,item_code",
    [],

    //Decode(:catg,'null','%', :catg)
    function (error, results) {
      if (error) throw error;
      res.json(results);
      //res.json({tableName, data:results});

    }
  );
});

app.get("/api/itm-lst-cons", function (req, res) {
  //console.log(catg)
  //const tableName= 'ITEM_MST';
  connection.query(
    "select LOC_CODE, ITEM_CODE , ITEM_NAME1,ARTICLE_CODE,OP_STOCK, CL_STOCK, ITEM_UNIT, CAT_CODE, SUB_CAT, BRAND, cl_stock," +
    "COST_PRICE, ITEM_DATE, SUP_CODE,SALES_ACCOUNT  FROM item_mst_cons  order by cat_code, sub_cat,item_code",
    [],

    //Decode(:catg,'null','%', :catg)
    function (error, results) {
      if (error) throw error;
      res.json(results);
      //res.json({tableName, data:results});

    }
  );
});


app.get("/api/items/:id", function (req, res) {

  connection.query(
    "select  ITEM_CODE, ITEM_NAME1,LOC_CODE, CAT_CODE, SUB_CAT, OP_STOCK,OP_RATE, CL_STOCK, " +
    "ITEM_UNIT,  COST_PRICE, SALE_PRICE , REORD_QTY, REORD_LVL ,MAX_LEVEL,ITEM_PACK, " +
    " ITEM_PACK_FACTOR,SUP_CODE, SALES_ACCOUNT,BRAND,ARTICLE_CODE " +
    " FROM item_mst WHERE ITEM_CODE= ?",
    [req.params.id],

    function (error, results) {
      if (error) throw error;
      res.json(results);

      console.log(results);
    }
  );
});
app.get("/api/stkval/:reptp", async function (req, res) {
  const endDt = req.query.end_date;
  const catCode = req.query.ItemCat || null;  // ✅ optional filter
  const repType = req.params.reptp;
  console.log('api = stkval  **** enddate =', endDt, ' cat_code =', catCode, 'repType=', repType);

  try {
    // Step 1: Get items with stock
    const stockSql = `
  SELECT 
    a.LOC_CODE,
    a.ITEM_CODE,
    a.ITEM_NAME1,
    a.ITEM_UNIT,
    a.CAT_CODE,
    IFNULL(a.OP_STOCK, 0) + IFNULL(SUM(s.qty), 0) AS CL_STOCK
  FROM item_mst AS a
  LEFT JOIN stock_trans AS s
         ON s.item_code = a.item_code
        AND s.TRAN_DATE < DATE_ADD(?, INTERVAL 1 DAY)   -- change TRAN_DATE to your view's date column
  WHERE (? IS NULL OR a.CAT_CODE = ?)
  GROUP BY a.LOC_CODE, a.ITEM_CODE, a.ITEM_NAME1, a.ITEM_UNIT, a.CAT_CODE, a.OP_STOCK
  HAVING CL_STOCK <> 0
  ORDER BY a.ITEM_NAME1
`;

    const [stockResults] = await connection.promise().query(stockSql, [endDt, catCode, catCode]);


    if (!stockResults.length) return res.json([]);
    if (repType === "STKVAL") {
      // Step 2: Call avgcost only for filtered items that have stock
      const costSql = `
      SELECT 
        item_code,
        loc_code,
        avgcost(loc_code, item_code, ?) AS unit_cost
      FROM item_mst
      WHERE item_code IN (?)
      AND (? IS NULL OR CAT_CODE = ?)        -- ✅ optional cat_code filter
    `;

      const itemCodes = [...new Set(stockResults.map((r) => r.ITEM_CODE))];
      const [costResults] = await connection.promise().query(costSql, [endDt, itemCodes, catCode, catCode]);

      // Step 3: Merge in JS
      const costMap = {};
      costResults.forEach((r) => {
        costMap[`${r.loc_code}_${r.item_code}`] = r.unit_cost;
      });

      const finalData = stockResults.map((row) => {
        const unitCost = costMap[`${row.LOC_CODE}_${row.ITEM_CODE}`] || 0;
        return {
          ...row,
          UNIT_COST: unitCost,
          AMOUNT: Math.round(row.CL_STOCK * unitCost * 100) / 100,
        };
      });

      res.json(finalData);
    } else {
      res.json(stockResults);
    }
  } catch (error) {
    console.error("Error in /api/stkval:", error);
    res.status(500).json({ error: error.message });
  }
});
app.get("/api/stkledOp/:id/:stdt", (req, res) => {
  const { id, stdt } = req.params;

  connection.query(
    `SELECT IFNULL(SUM(qty), 0)        AS OPBAL,
            IFNULL(AVGCOST('01', ?, ?), 0) AS AVGCOST
       FROM stock_trans
      WHERE ITEM_CODE = ?
        AND DOC_DATE  < ?`,
    [id, stdt, id, stdt],
    (error, results) => {
      if (error) {
        console.error("stkledOp error:", error);
        return res.status(500).json({ error: error.sqlMessage || error.message });
      }
      res.json(results[0]);   // { OPBAL, AVGCOST }
    }
  );
});
app.get("/api/stkled/:id/:stdt/:enddt", function (req, res) {
  connection.query(
    `SELECT s.DOC_NO,
            DATE_FORMAT(s.DOC_DATE, '%d/%m/%Y') AS DOC_DATE,
            s.LOC_CODE, s.ITEM_CODE, s.JOB_NO,
            s.STOCK_TRAN_TYPE, s.SUP_CODE,
            COALESCE(NULLIF(TRIM(s.SUP_CODE), ''), jc.CUST_CODE, '') AS PARTY_CODE,
            COALESCE(sm.SUP_NAME, cm.CUST_NAME, jcm.CUST_NAME, '')   AS PARTY_NAME,
            s.NARRATION, s.SORT_ORD,
            CASE WHEN s.QTY >  0 THEN s.QTY ELSE 0 END AS QTY_IN,
            CASE WHEN s.QTY <= 0 THEN s.QTY ELSE 0 END AS QTY_OUT,
            CASE WHEN s.QTY <= 0 THEN AVGCOST(s.LOC_CODE, s.ITEM_CODE, s.DOC_DATE)
                 ELSE s.STD_COST END AS STD_COST
       FROM stock_trans s
       LEFT JOIN sup_mst sm  ON sm.SUP_CODE   = s.SUP_CODE
       LEFT JOIN cus_mst cm  ON cm.CUST_CODE  = s.SUP_CODE
       -- Store issues: no party on the document, so take the job's customer
       LEFT JOIN job_card jc ON jc.JOB_NO     = s.JOB_NO
                            AND NULLIF(TRIM(s.SUP_CODE), '') IS NULL
       LEFT JOIN cus_mst jcm ON jcm.CUST_CODE = jc.CUST_CODE
      WHERE s.ITEM_CODE = ?
        AND s.DOC_DATE BETWEEN ? AND ?
      ORDER BY s.DOC_DATE, s.SORT_ORD`,
    [req.params.id, req.params.stdt, req.params.enddt],
    function (error, results) {
      if (error) {
        console.error("stkled error:", error);
        return res.status(500).json({ error: error.sqlMessage || error.message });
      }
      res.json(results);
    }
  );
});

// item_mst columns (per DESC item_mst). Keys not in this list are ignored,
// so screen-only fields (e.g. SUP_NAME on ItemEnt) never reach the SQL.
// ITEM_DATE is left out on purpose: the table default (CURRENT_TIMESTAMP)
// fills it on insert, and a save never overwrites the original creation date.
const ITEM_MST_COLS = new Set([
  "LOC_CODE", "ITEM_CODE", "CAT_CODE", "SUB_CAT", "BRAND", "BAR_CODE", "DIV_CODE",
  "ITEM_NAME1", "ITEM_NAME2", "ITEM_UNIT", "ITEM_PACK", "OP_STOCK", "OP_RATE",
  "CL_STOCK", "COST_PRICE", "COST_FC", "SALE_PRICE", "SALE_PRICE2", "SALE_PRICE3",
  "SALE_PRICE4", "SALE_PRICE5", "REORD_LVL", "REORD_QTY", "MAX_LEVEL", "COUNTER_NO",
  "USER_NAME", "LAST_COST", "ITEM_PACK_FACTOR", "PICT_FILENAME", "SUP_CODE",
  "SALES_ACCOUNT", "SIZE_GROUP", "ARTICLE_CODE", "RACK_NO", "EXPIRY_DATE", "ITEM_TYPE",
]);
const ITEM_MST_KEYS = new Set(["LOC_CODE", "ITEM_CODE"]);   // PK — not in UPDATE clause
const ITEM_MST_DATES = new Set(["EXPIRY_DATE"]);

const pad2 = (n) => String(n).padStart(2, "0");
// ISO string (or anything Date can parse) -> 'YYYY-MM-DD HH:MM:SS'.
// Uses local time, matching how mysql2 read the value in the first place.
const toMysqlDateTime = (v) => {
  if (v === "" || v == null) return null;
  const d = new Date(v);
  if (isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

app.post("/api/save-itemmst", (req, res) => {
  const data = req.body || {};
  console.log("Save-Items");

  const keys = Object.keys(data).filter((k) => ITEM_MST_COLS.has(k));
  if (!keys.includes("LOC_CODE") || !keys.includes("ITEM_CODE")) {
    return res.status(400).json({ error: "LOC_CODE and ITEM_CODE are required" });
  }

  const values = keys.map((k) => {
    const v = data[k];
    if (ITEM_MST_DATES.has(k)) return toMysqlDateTime(v);
    return v === "" ? null : v;      // '' into a decimal column also fails in strict mode
  });

  const updateCols = keys.filter((k) => !ITEM_MST_KEYS.has(k));
  const updateClause = updateCols.length
    ? updateCols.map((k) => `${k} = VALUES(${k})`).join(", ")
    : "ITEM_CODE = ITEM_CODE";

  const query = `INSERT INTO item_mst (${keys.join(", ")})
                 VALUES (${keys.map(() => "?").join(", ")})
                 ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating Item Master:", err);
      return res.status(500).json({ error: "Database error", detail: err.sqlMessage });
    }
    res.json({ message: "Item inserted/updated successfully", result });
  });
});

app.get("/api/itmscatlst", function (req, res) {
  //tableName ='ITEM_SUBCAT';
  connection.query(
    "select a.CAT_CODE, b.CAT_NAME, a.SUB_CAT_CODE, a.SUB_CAT_NAME" +
    " from item_subcat a LEFT OUTER JOIN cat_mst b ON b.CAT_CODE = a.CAT_CODE",

    {},

    function (error, results, fields) {
      if (error) throw error;
      res.json(results);
      // res.json({tableName, data:results});
      //  console.log(results.rows);

      //console.log(results);
    }
  );
});

app.get("/api/lpoitems/:po", function (req, res) {
  console.log("LPO No=");
  console.log(req.params.po);

  connection.query(
    "select a.LPO_NO,a.JOB_NO,a.SR_NO,a.MAIN_SR_NO,a.JOB_NO,a.ITEM_CODE , a.ITEM_NAME ,COALESCE(a.PART_NO, b.ARTICLE_CODE) AS PART_NO, a.QTY, a.UNIT ,a.RATE ," +
    " round(a.qty*a.rate,2) AMOUNT" +
    " FROM lpo_items a  " +
    " Left Outer join item_mst b on a.ITEM_CODE = b.ITEM_CODE " +
    " WHERE a.LPO_NO =? " +
    " order by a.sr_no",
    [req.params.po],

    function (error, results) {
      if (error) throw error;
      res.json(results);
      console.log('Lpo_items 11==>', results);
    }
  );
});
app.get("/api/lpohdr/:po", function (req, res) {
  connection.query(
    "select a.LPO_NO,DATE_FORMAT(a.LPO_DATE,'%d/%m/%Y') LPO_DATE,a.SUP_CODE ," +
    " a.AMOUNT, a.VAT_PERC, a.VAT_AMOUNT,a.NARRATION, " +
    "a.REQ_NO,a.PLACE_DLV , a.ATTN ,a.DATE_REQ ,a.SMAN_CODE, a.SUPP_REF_NO , a.PAY_TERMS  , a.DELIVERY_REQ ," +
    " a.LPO_APPROVED,  a.PREPARED_BY, " +
    " a.APPROVED_BY,  " +
    " a.ACCOUNTS_DEPT, a.DISCOUNT  " +
    " FROM lpo_net a " +

    " WHERE LPO_NO =?",
    [req.params.po],
    function (error, results, fields) {
      if (error) throw error;
      console.log('LPOP Net:', results);
      res.json(results);
    }
  );
});

//lpoNet
app.get("/api/lponet/:po", function (req, res) {
  console.log('LPO NET == param [', req.params.po, '] len=', (req.params.po || '').length);
  connection.query(
    "select a.LPO_NO,DATE_FORMAT(a.LPO_DATE,'%d/%m/%Y') LPO_DATE,a.SUP_CODE ,b.SUP_NAME ," +
    " a.AMOUNT, a.VAT_PERC, a.VAT_AMOUNT,a.NARRATION, " +
    "a.REQ_NO,a.PLACE_DLV , a.ATTN ,a.DATE_REQ ,a.SMAN_CODE, a.SUPP_REF_NO , a.PAY_TERMS  , a.DELIVERY_REQ ," +
    " a.LPO_APPROVED,  a.PREPARED_BY, c.SMAN_NAME AS PREPARED_BY_NAME, " +
    " a.APPROVED_BY, e.SMAN_NAME AS APPROVED_BY_NAME, " +
    " a.ACCOUNTS_DEPT, d.SMAN_NAME AS ACCOUNTS_DEPT_NAME, a.DISCOUNT ,a.LPO_TYPE " +
    " FROM lpo_net a " +
    " LEFT OUTER JOIN sup_mst b on (a.SUP_CODE=b.SUP_CODE)" +
    " LEFT OUTER JOIN sman_mst c on (a.PREPARED_BY=c.SMAN_CODE)" +
    " LEFT OUTER JOIN sman_mst d on (a.ACCOUNTS_DEPT=d.SMAN_CODE)" +
    " LEFT OUTER JOIN sman_mst e on (a.APPROVED_BY=e.SMAN_CODE)" +
    " WHERE TRIM(LPO_NO) =TRIM(?)",
    [req.params.po],
    function (error, results, fields) {
      if (error) throw error;
      // console.log('LPOP Net:',results);
      res.json(results);
    }
  );
});
//lastprice
app.get("/api/lastprice/:supCode/:itemCode", function (req, res) {
  const { excludeLpoNo, uptoDate } = req.query;

  const conditions = [
    "ph.SUP_CODE = ?",
    "pi.ITEM_CODE = ?",
    "(ph.CAN_CEL IS NULL OR ph.CAN_CEL <> 'Y')"
  ];
  const params = [req.params.supCode, req.params.itemCode];

  if (excludeLpoNo) {
    conditions.push("(ph.LPO_NO IS NULL OR ph.LPO_NO <> ?)");
    params.push(excludeLpoNo);
  }
  if (uptoDate) {
    conditions.push("ph.PJV_DATE <= ?");
    params.push(uptoDate);
  }

  connection.query(
    "SELECT pi.COST AS LAST_COST " +
    "FROM purchase_items pi " +
    "JOIN purchase_hdr ph ON pi.SRV_NO = ph.PJV_NO " +
    "WHERE " + conditions.join(" AND ") + " " +
    "ORDER BY ph.PJV_DATE DESC, pi.srno_row_id DESC " +
    "LIMIT 1",
    params,
    function (error, results, fields) {
      if (error) throw error;
      res.json({ LAST_COST: results.length ? results[0].LAST_COST : null });
    }
  );
});
//lastpricehistory
app.get("/api/lastpricehistory/:itemCode", function (req, res) {
  connection.query(
    "SELECT ph.PJV_NO, DATE_FORMAT(ph.PJV_DATE,'%d/%m/%Y') PJV_DATE, " +
    "       ph.SUP_CODE, s.SUP_NAME, pi.COST " +
    "FROM purchase_items pi " +
    "JOIN purchase_hdr ph ON pi.PJV_NO = ph.PJV_NO " +
    "LEFT OUTER JOIN sup_mst s ON ph.SUP_CODE = s.SUP_CODE " +
    "WHERE pi.ITEM_CODE = ? " +
    "  AND (ph.CAN_CEL IS NULL OR ph.CAN_CEL <> 'Y') " +
    "ORDER BY ph.PJV_DATE DESC, pi.srno_row_id DESC " +
    "LIMIT 50",
    [req.params.itemCode],
    function (error, results, fields) {
      if (error) throw error;
      res.json(results);
    }
  );
});
app.put("/api/updateInvoice", (req, res) => {
  const updatedRows = req.body;
  console.log("Entered  updateInvoice");
  console.log(req.body);
  console.log("---------------");
  if (!updatedRows) {
    console.log("UpdatedRows null");
    return res.status(400).json({ message: "Missing data in request body" });
  }
  updatedRows.forEach((updatedRow) => {
    const index = data.findIndex((row) => row.id === updatedRow.id);
    conolse.log("data.Index=", index);
    if (index !== -1) {
      data[index] = { ...data[index], ...updatedRow };
    }
  });

  res.json({ message: "Data updated successfully" });
});


app.get("/api/jobcard/:jobNo", function (req, res) {
  // console.log("Job list ");
  const query = `
            SELECT 
                JOB_NO,
                PROJ_NAME,
                START_DATE,
                CUST_CODE,
                LPO_NO,
                LPO_DATE,
                CONTRACT_AMT,
                DESIGNER,
                DURATION,
                COMMISSION_DATE,
                PLACE_OF_DLV,
                MEANS_TRANSPORT,
                MEANS_PAYMENTS,
                CONTACT_PER,
                CONTACT_NO,
                ALLOTTED_MAT_COST,
                COMMISSION_AMT,
                CLOSED_DATE,
                QUOT_REF,
                REVISION_NO,
                VAT_PERC,
                CONSULTANT,
                SMAN_CODE,
                DATE_OF_APPROVAL,REVENUE_AC
            FROM job_card
            WHERE JOB_NO = ?
        `;
  connection.query(query, [req.params.jobNo],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        //  console.log("Job Card", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/jobanalysis", function (req, res) {
  // console.log("Job list ");
  const { start_date, end_date } = req.query;
  const query = `SELECT 
    a.JOB_NO,
    DATE_FORMAT(b.START_DATE, '%d/%m/%y') AS START_DATE,
    a.PROJ_NAME,
    b.CONTRACT_AMT + ROUND(b.CONTRACT_AMT * IFNULL(b.VAT_PERC, 0) / 100, 2) AS CONTRACT_AMOUNT,
    c.CUST_NAME,
    a.SALES,
     b.CONTRACT_AMT + ROUND(b.CONTRACT_AMT * IFNULL(b.VAT_PERC, 0) / 100, 2) - IFNULL(a.SALES, 0) AS BALTOINV,
    a.MATERIAL,
    a.LABOUR,
    a.OTHERS,
    (COALESCE(a.MATERIAL,0)+ COALESCE(a.LABOUR,0)+ COALESCE(a.OTHERS,0)) TOTAL_COST,
    a.PROFIT,
    COALESCE(x.AMT, 0) AS COLLECTION,
    a.SALES - COALESCE(x.AMT, 0) AS OUTSTANDING,
    COALESCE(a.MATERIAL, 0) + COALESCE(a.LABOUR, 0) + COALESCE(a.OTHERS, 0) AS EXPENSES
FROM v_job_profit_analysis_table AS a
JOIN job_card AS b ON a.job_no = b.job_no
LEFT OUTER JOIN cus_mst c ON b.CUST_CODE = c.CUST_CODE
LEFT JOIN (
    SELECT 
        b.JOB_NO,
        SUM(l.stld_amt) AS AMT
    FROM adj_dtl l
    LEFT JOIN fab_inv_hdr b ON l.stld_doc = b.inv_no
    WHERE l.stld_type IN ('06')
    GROUP BY b.JOB_NO
) AS x ON x.JOB_NO = a.JOB_NO
WHERE b.start_date BETWEEN ? AND ?
ORDER BY a.job_no DESC;
        `;
  connection.query(query, [start_date, end_date],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        //   console.log("Job profit analysis :", result);
        res.json(result);

      }
    }
  );
});


app.get("/api/jobreg", function (req, res) {
  // console.log("Job list ");
  const { start_date, end_date } = req.query;
  const query = `
            SELECT 
                JOB_NO,
                PROJ_NAME,
                DATE_FORMAT(START_DATE,'%d/%m/%y') AS START_DATE,
                job_card.CUST_CODE,
                CUST_NAME,
                LPO_NO,
                DATE_FORMAT(LPO_DATE,'%d/%m/%y')  AS LPO_DATE,
                CONTRACT_AMT,
                DESIGNER,
                DURATION,
                COMMISSION_DATE,
                PLACE_OF_DLV,
                MEANS_TRANSPORT,
                MEANS_PAYMENTS,
                CONTACT_PER,
                CONTACT_NO,
                ALLOTTED_MAT_COST,
                COMMISSION_AMT,
                CLOSED_DATE,
                QUOT_REF,
                REVISION_NO,
                VAT_PERC,
                CONSULTANT,
                job_card.SMAN_CODE,
                DATE_OF_APPROVAL
            FROM job_card left outer join cus_mst on (JOB_CARD.cust_code = cus_mst.CUST_CODE)
            where job_card.start_date between  ? and ?
            order by job_no desc
        `;
  connection.query(query, [start_date, end_date],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        //   console.log("Job Card", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/joblst", function (req, res) {
  // console.log("Job list ");

  connection.query(
    `select  a.JOB_NO, a.PROJ_NAME, DATE_FORMAT(a.START_DATE,'d%m%Y') AS START_DATE, a.LPO_NO,a.QUOT_REF,
    DATE_FORMAT(a.LPO_DATE,'d%m%Y') AS LPO_DATE ,a.CUST_CODE, a.MEANS_PAYMENTS, a.CONTACT_PER, a.MEANS_TRANSPORT ,
     a.PLACE_OF_DLV , a.SMAN_CODE FROM job_card as a  ORDER BY a.JOB_NO DESC;`,

    function (error, result) {
      if (error) {
        throw error;
      } else {
        //   console.log("joblst==>", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/jobstatlst", function (req, res) {
  connection.query(
    "select STAT_CODE, STAT_DESC" + " FROM job_status_mst  ORDER BY STAT_CODE ",
    {},

    function (error, result) {
      if (error) {
        throw error;
      } else {
        //   console.log("Oracle  -Aclist", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/jobstatmst/:id", function (req, res) {
  connection.query(
    "select STAT_CODE, STAT_DESC  FROM job_status_mst  where STAT_CODE =? ",
    [req.params.id],

    function (error, result) {
      if (error) {
        throw error;
      } else {
        //   console.log("Oracle  -Aclist", result);
        res.json(result);

      }
    }
  );
});
app.post("/api/save-jobstat", (req, res) => {
  const data = req.body; // Receive data from frontend
  console.log("Save-Job_stat_mst");
  if (!data || Object.keys(data).length === 0) {
    return res.status(400).json({ error: "No data provided" });
  }

  // Extract keys and values from the request body
  const columns = Object.keys(data).join(", ");
  const values = Object.values(data);
  const updateClause = Object.keys(data)
    .map((key) => `${key} = VALUES(${key})`)
    .join(", ");

  // MySQL Query with ON DUPLICATE KEY UPDATE
  const query = `INSERT INTO job_status_mst (${columns}) VALUES (${values.map(() => "?").join(", ")}) 
                 ON DUPLICATE KEY UPDATE ${updateClause}`;

  connection.query(query, values, (err, result) => {
    if (err) {
      console.error("Error inserting/updating Job Status Master:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.json({ message: "Job Status  inserted/updated successfully", result });
  });
})
app.get("/api/pdc-rcd/:custCode", function (req, res) {
  connection.query(
    "SELECT CHQ_NO, CHQ_DATE, AMOUNT, REALISED" +
    " FROM pdc_rcd WHERE CUST_CODE = ? AND REALISED <> 'Y'",
    [req.params.custCode],
    function (error, result) {
      if (error) {
        console.error("PDC query error:", error);
        return res.status(500).json({ error: "Database error" });
      }
      console.log("PDC rows:", result);
      res.json(result);
    }
  );
});
//app.get('/LedOp/:acode/:stdt', function (req, res) {
app.get('/api/ledBal/:acode/:stdt', function (req, res) {
  const acCode = req.params.acode;
  const stDt = req.params.stdt;

  console.log('Leddsp O/P Bal ', acCode, stDt);
  connection.query("SELECT " +
    "SUM(CASE WHEN db_cr = 'D' THEN AMOUNT ELSE AMOUNT * -1 END) AS BAL " + // ← removed comma
    "FROM tran_acc WHERE ACC_CODE = ? AND DATTE <= ?",
    [acCode, stDt],
    function (error, result) {
      if (error) {
        console.log("Ledger  bal.data select error", error);
        res.status(500).send("Server error - select st. for ledger OP Bal");
      } else {
        console.log(result);
        res.json(result);
      }
    });
}
);

app.get('/api/LedOp/:acode/:stdt', function (req, res) {
  const acCode = req.params.acode;
  const stDt = req.params.stdt;

  console.log('Leddsp O/P Bal ', acCode, stDt);
  connection.query("SELECT " +
    "SUM(CASE WHEN db_cr = 'D' THEN AMOUNT ELSE AMOUNT * -1 END) AS OPBAL " + // ← removed comma
    "FROM tran_acc WHERE ACC_CODE = ? AND DATTE < ?",
    [acCode, stDt],
    function (error, result) {
      if (error) {
        console.log("Ledger O/P bal.data select error", error);
        res.status(500).send("Server error - select st. for ledger OP Bal");
      } else {
        console.log(result);
        res.json(result);
      }
    });
}
);
app.get('/api/Leddsp/:acode/:stdt/:enddt', function (req, res) {
  const acCode = req.params.acode;
  const stDt = req.params.stdt;
  const endDt = req.params.enddt;
  console.log('Leddsp', acCode, stDt, endDt);

  connection.query(
    "SELECT a.SR_NO, a.TRAN_TYPE, t.TYPE_ABBR, a.VCHR_NO, " +
    " DATE_FORMAT(a.DATTE,'%d/%m/%Y') DATTE, a.JOB_NO, jc.PROJ_NAME, " +
    " a.NARRATION1, a.NARRATION2, a.REF_NO," +
    " CASE WHEN a.db_cr='D' THEN a.AMOUNT ELSE 0 END AS AMOUNT_DR, " +
    " CASE WHEN a.db_cr='C' THEN a.AMOUNT ELSE 0 END AS AMOUNT_CR " +
    " FROM tran_acc a " +
    " LEFT JOIN tran_type t ON a.TRAN_TYPE = t.TRAN_TYPE " +
    // LEFT JOIN: lines with no job (or a job not in job_card) must stay,
    // otherwise the running balance would skip them.
    " LEFT JOIN job_card jc ON jc.JOB_NO = a.JOB_NO " +
    " WHERE a.ACC_CODE = ? AND a.DATTE BETWEEN ? AND ? " +
    " ORDER BY DATE_FORMAT(a.DATTE,'%Y/%m/%d'), a.TRAN_TYPE, a.VCHR_NO ",
    [acCode, stDt, endDt],
    function (error, result) {
      if (error) {
        console.log("Ledger data select error", error);
        res.status(500).send("Server error - select st. for ledger");
      } else {
        res.json(result);
      }
    }
  );
});
app.get('/api/Tbal/:dt', function (req, res) {
  console.log('Tbal query =', req.query); // Should log: { RegType: 'TBAL', endDate: '2025-06-13' }

  const endDate = req.params.dt;

  if (!endDate) {
    return res.status(400).send("Missing required parameter: endDate");
  }

  connection.query('CALL GetTbalDetail(?)', [endDate], function (error, result) {
    if (error) {
      console.error(error);
      res.status(500).send("Server Error");
    } else {
      res.json(result[0]); // Only return the result set
    }
  });
});
app.get('/api/PandL/:dt', function (req, res) {
  console.log('P&L params =', req.params); // Should log: { RegType: 'TBAL', endDate: '2025-06-13' }

  const endDate = req.params.dt;

  if (!endDate) {
    return res.status(400).send("Missing required parameter: endDate");
  }

  connection.query('CALL GetPL(?)', [endDate], function (error, result1) {
    if (error) {
      console.error(error);
      res.status(500).send("Server Error , Error in populating Pl_output table ");
    } else {
      connection.query('Select * from V_pandL order by PlCat,MainSort', function (error, result) {
        if (error) {
          console.error(error);
          res.status(500).send("Server Error V_pandL");
        } else {

          res.json(result); // Only return the result set
        }
      });

    }
  });
});
app.get('/api/Blsht/:dt', function (req, res) {
  console.log('BLSHT params =', req.params); // Should log: { RegType: 'TBAL', endDate: '2025-06-13' }

  const endDate = req.params.dt;

  if (!endDate) {
    return res.status(400).send("Missing required parameter: endDate");
  }

  connection.query('CALL GetBs(?)', [endDate], function (error, result1) {
    if (error) {
      console.error(error);
      res.status(500).send("Server Error , Error in populating Bl_output table ");
    } else {
      connection.query('Select * from V_balsht order by PlCat,MainSort', function (error, result) {
        if (error) {
          console.error(error);
          res.status(500).send("Server Error V_pandL");
        } else {

          res.json(result); // Only return the result set
        }
      });

    }
  });
});


app.get('/api/supbal', function (req, res) {
  //  const acCode = req.params.acode;
  const { end_date } = req.query;

  console.log('Sup.Leddsp  Bal ', end_date);
  connection.query(
    "SELECT SUP_CODE, SUP_NAME, BALANCE, " +
    "CASE WHEN BALANCE > 0 THEN BALANCE ELSE 0 END AS DR_BALANCE, " +
    "CASE WHEN BALANCE < 0 THEN ABS(BALANCE) ELSE 0 END AS CR_BALANCE " +
    "FROM ( " +
    "  SELECT b.SUP_CODE, b.SUP_NAME, " +
    "  SUM(CASE WHEN db_cr = 'D' THEN AMOUNT ELSE AMOUNT * -1 END) AS BALANCE " +
    "  FROM tran_acc a JOIN sup_mst b ON a.ACC_CODE = b.SUP_CODE " +
    "  WHERE DATTE <= ? " +
    "  GROUP BY b.SUP_CODE, b.SUP_NAME " +
    ") AS summary ORDER BY SUP_CODE",
    [end_date],

    function (error, result) {
      if (error) {
        console.log("Sup.Bal Select error", error);
        res.status(500).send("Server error - select Sup.Bal");
      } else {
        console.log(result);
        res.json(result);
      }
    });
}
);

app.get('/api/cusbal', function (req, res) {
  //  const acCode = req.params.acode;
  const { end_date } = req.query;

  console.log('Cust.Leddsp  Bal ', end_date);
  connection.query(
    "SELECT CUST_CODE, CUST_NAME, BALANCE, " +
    "CASE WHEN BALANCE > 0 THEN BALANCE ELSE 0 END AS DR_BALANCE, " +
    "CASE WHEN BALANCE < 0 THEN ABS(BALANCE) ELSE 0 END AS CR_BALANCE " +
    "FROM ( " +
    "  SELECT b.CUST_CODE, b.CUST_NAME, " +
    "  SUM(CASE WHEN db_cr = 'D' THEN AMOUNT ELSE AMOUNT * -1 END) AS BALANCE " +
    "  FROM tran_acc a JOIN cus_mst b ON a.ACC_CODE = b.CUST_CODE " +
    "  WHERE DATTE <= ? " +
    "  GROUP BY b.CUST_CODE, b.CUST_NAME " +
    ") AS summary ORDER BY CUST_CODE",
    [end_date],

    function (error, result) {
      if (error) {
        console.log("Sup.Bal Select error", error);
        res.status(500).send("Server error - select Sup.Bal");
      } else {
        console.log(result);
        res.json(result);
      }
    });
}
);

app.get("/api/tranlst", function (req, res) {
  const { ItemCd, start_date, end_date } = req.query; // <-- ✅ Extract from query string

  console.log('params =', req.params);       // { tranId: 'something' }
  console.log('query  =', req.query);        // { start_date: '2024-01-01', end_date: '2024-01-31' }

  connection.query(
    "SELECT TRAN_TYPE, VCHR_NO, DATE_FORMAT(DATTE,'%d/%m/%Y') AS DATTE, ACC_CODE,AC_HEAD , AMOUNT," +
    "IF(DB_CR='D', AMOUNT, 0) AS DR_AMOUNT, " +
    "IF(DB_CR='C', AMOUNT, 0) AS CR_AMOUNT, " +
    "DB_CR, NARRATION1, NARRATION2, JOB_NO " +
    "FROM tran_acc " +
    " JOIN  ac_list   on AC_CODE = ACC_CODE " +
    " WHERE TRAN_TYPE = ? AND DATTE BETWEEN ? AND ? " +
    " ORDER BY VCHR_NO , db_cr desc",
    [ItemCd, start_date, end_date],
    function (error, result) {
      if (error) {
        throw error;
      } else {
        res.json(result);
      }
    }
  );

});
app.get("/api/trnprn/:tranId/:Vchr", function (req, res) {
  const { VchrNo } = req.query; // <-- ✅ Extract from query string

  console.log('params =', req.params);       // { tranId: 'something' }
  console.log('query  =', req.query);        // { start_date: '2024-01-01', end_date: '2024-01-31' }

  connection.query(
    "SELECT a.TRAN_TYPE, a.VCHR_NO, DATE_FORMAT(a.DATTE,'%d/%m/%Y') AS DATTE, a.ACC_CODE,b.AC_HEAD, a.AMOUNT," +
    "IF(a.DB_CR='D', a.AMOUNT, 0) AS DR_AMOUNT, " +
    "IF(a.DB_CR='C', a.AMOUNT, 0) AS CR_AMOUNT, " +
    "a.DB_CR, a.NARRATION1, a.NARRATION2, a.JOB_NO " +
    "FROM tran_acc a, ac_list b WHERE a.TRAN_TYPE = ? AND a.VCHR_NO = ? " +
    "  and a.ACC_CODE = b.AC_CODE ORDER BY a.SR_NO ",
    [req.params.tranId, req.params.Vchr],
    function (error, result) {
      if (error) {
        throw error;
      } else {
        res.json(result);
      }
    }
  );

});


app.get('/api/JobLeddsp/:jobNo/:stdt/:enddt', function (req, res) {
  const jobNo = req.params.jobNo;
  const stDt = req.params.stdt;
  const endDt = req.params.enddt;
  console.log('Leddsp', jobNo, stDt, endDt);
  connection.query("select DOC_TYPE AS TRAN_TYPE ,DOC_NO AS VCHR_NO, DATE_FORMAT(DOC_DATE,'%d/%m/%Y') AS DATTE,JOB_NO, NARRATION1, CUST_CODE, " +
    " ITEM_DESC, QTY, UNIT_RATE, " +
    "  INCOME AS AMOUNT_DR ," +
    " EXPENSES AS AMOUNT_CR FROM v_job_ledger WHERE JOB_NO = ? AND " +
    " DOC_DATE BETWEEN ? AND ? ORDER BY DATE_FORMAT(DOC_DATE,'%Y/%m/%d'), DOC_TYPE ,DOC_NO ", [jobNo, stDt, endDt],
    function (error, result) {
      if (error) {
        console.log(" Job Ledger data select error", error);
        res.status(500).send("Server error - select st. for Job-ledger");
      } else {
        console.log(result);
        res.json(result);
      }

    }
  );
});


//
app.get("/api/pcashlst/:id", function (req, res) {
  console.log('Petty cash ');
  connection.query(
    "SELECT VCHR_NO, DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, BATCH_NO, BATCH_SR, PAY_VCHR_NO, PAY_VCHR_DATE, " +
    "AMOUNT, ACC_CODE_CR, DE_CR, RG_PTYPE, NARRATION , " +
    " CREATED_BY," +
    " DATE_FORMAT(CREATED_ON,     '%Y-%m-%d %H:%i:%s') AS CREATED_ON," +
    " LAST_EDITED_BY," +
    " DATE_FORMAT(LAST_EDITED_ON, '%Y-%m-%d %H:%i:%s') AS LAST_EDITED_ON " +
    "FROM pcashexp_hdr  order by vchr_no desc",
    function (error, result) {
      if (error) {
        //  throw error;
        console.error("Error fetching data:", error);
        return res.status(500).json({ message: "Database error", error });
      } else {
        console.log("Pcashexp_hdr ==>", result);
        res.json(result);

      }
    }
  )
});
app.get("/api/pdcrcdreg", function (req, res) {

  connection.query(
    "select TRAN_TYPE,VCHR_NO,DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, CHQ_NO, " +
    " DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') CHQ_DATE, PDC_CODE, CUST_CODE, " +
    "CHQ_BANK, AMOUNT,  NARRATION " +
    "FROM pdc_rcd  where  chq_date BETWEEN ? AND ? ORDER BY CHQ_DATE",
    [req.query.start_date, req.query.end_date],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle gLmST", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/pdcrcdlst/:dys", function (req, res) {

  connection.query(
    "select TRAN_TYPE,VCHR_NO,DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, CHQ_NO, " +
    " DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') CHQ_DATE, PDC_CODE, CUST_CODE, " +
    "CHQ_BANK, AMOUNT,  NARRATION ,JV_NO_RLZ,JV_DATE_RLZ, REALISED " +
    "FROM pdc_rcd  where  chq_date >= CURDATE() - INTERVAL ? DAY ORDER BY CHQ_DATE",
    [req.params.dys],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle gLmST", result);
        res.json(result);

      }
    }
  );
});

app.get("/api/pdcRcdBal/:cus", function (req, res) {

  connection.query(
    "select CUST_CODE, SUM(AMOUNT)  AS BAL " +
    " FROM pdc_rcd  where  CUST_CODE = ? and  REALISED='Y' ",
    [req.query.cus],
    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle gLmST", result);
        res.json(result);

      }
    }
  );
});
app.get("/api/pdcisulst/:dys", function (req, res) {

  connection.query(
    "select TRAN_TYPE,VCHR_NO,DATE_FORMAT(VCHR_DATE,'%d/%m/%Y') VCHR_DATE, CHQ_NO, " +
    " DATE_FORMAT(CHQ_DATE,'%d/%m/%Y') CHQ_DATE, PDC_CODE, SUP_CODE, " +
    "CHQ_BANK, AMOUNT,  NARRATION, JV_NO_RLZ,JV_DATE_RLZ, REALISED " +
    "FROM pdc_isu ORDER BY CHQ_DATE",

    function (err, result) {
      if (err) {
        throw err;
      } else {
        //console.log("Oracle gLmST", result);
        res.json(result);

      }
    }
  );
});
//
//  Cheque print layout setup
// GET saved layout for a bank (returns {} if not yet calibrated → UI uses defaults)
app.get("/api/chq_layout/:bankCode", function (req, res) {
  connection.query(
    "SELECT * FROM chq_print_layout WHERE BANK_CODE = ?",
    [req.params.bankCode],
    function (err, rows) {
      if (err) { console.error("chq_layout GET:", err); return res.status(500).json({ error: err.message }); }
      res.json(rows[0] || {});
    }
  );
});

// PUT (upsert) layout for a bank
app.put("/api/chq_layout/:bankCode", function (req, res) {
  const b = req.body || {};
  const f = (o, k, d) => (o && o[k] != null ? o[k] : d);   // nested {x,y} → value
  const vals = [
    req.params.bankCode,
    b.PAGE_W ?? 203, b.PAGE_H ?? 90, b.FONT_PT ?? 10, b.WORDS_MAXW ?? 150,
    f(b.date, "x", 158), f(b.date, "y", 22),
    f(b.payee, "x", 36), f(b.payee, "y", 40),
    f(b.words1, "x", 26), f(b.words1, "y", 51),
    f(b.words2, "x", 12), f(b.words2, "y", 59),
    f(b.figures, "x", 188), f(b.figures, "y", 58),
    (req.user && req.user.username) || "system",
  ];
  connection.query(
    `INSERT INTO chq_print_layout
       (BANK_CODE, PAGE_W, PAGE_H, FONT_PT, WORDS_MAXW,
        DATE_X, DATE_Y, PAYEE_X, PAYEE_Y, WORDS1_X, WORDS1_Y,
        WORDS2_X, WORDS2_Y, FIGURES_X, FIGURES_Y, UPDATED_BY)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE
       PAGE_W=VALUES(PAGE_W), PAGE_H=VALUES(PAGE_H), FONT_PT=VALUES(FONT_PT),
       WORDS_MAXW=VALUES(WORDS_MAXW),
       DATE_X=VALUES(DATE_X), DATE_Y=VALUES(DATE_Y),
       PAYEE_X=VALUES(PAYEE_X), PAYEE_Y=VALUES(PAYEE_Y),
       WORDS1_X=VALUES(WORDS1_X), WORDS1_Y=VALUES(WORDS1_Y),
       WORDS2_X=VALUES(WORDS2_X), WORDS2_Y=VALUES(WORDS2_Y),
       FIGURES_X=VALUES(FIGURES_X), FIGURES_Y=VALUES(FIGURES_Y),
       UPDATED_BY=VALUES(UPDATED_BY)`,
    vals,
    function (err) {
      if (err) { console.error("chq_layout PUT:", err); return res.status(500).json({ error: err.message }); }
      res.json({ success: true });
    }
  );
});

app.get("/api/jobpanel/:jobNo/:ssrNo", function (req, res) {
  const { jobNo, ssrNo } = req.params;
  // TRIM on both sides: job/panel codes in the migrated Oracle data are often
  // space-padded CHAR columns, so a plain = comparison misses.
  const sql = `
    SELECT *
      FROM job_panels
     WHERE TRIM(JOB_NO) = TRIM(?)
       AND TRIM(SR_NO) = TRIM(?)
     LIMIT 1
  `;
  connection.query(sql, [jobNo, ssrNo], function (err, rows) {
    if (err) {
      console.error("jobpanel lookup failed:", err.message);
      return res.status(500).json({ message: err.message });
    }
    if (!rows || rows.length === 0) {
      return res.status(404).json({ message: `Panel ${ssrNo} not found on job ${jobNo}` });
    }
    res.json(rows[0]);
  });
});

// ---------------------------------------------------------------------------
// Panels LOV, scoped to a job.
//
// The screen now passes dataFilter={formik.values.JobNo} to the PANELS
// ModalLov. Whether that reaches the database depends on how your PANELS row in
// column_metadata_lov is written — if its query has no placeholder for the
// filter, the value is accepted and ignored, and the list still shows every
// panel of every job. Check with:
//
//   SELECT * FROM column_metadata_lov WHERE LOV_HDR = 'PANELS';
//
// The query there needs a bind spot for the filter, e.g.
//
//   SELECT SSR_NO AS code, PANEL_REF AS label
//     FROM job_panels
//    WHERE TRIM(JOB_NO) = TRIM(?)
//    ORDER BY SSR_NO
//
// If your metadata-driven LOV can't take a parameter, this standalone route is
// the fallback — point ModalLov at it for PANELS specifically:
// ---------------------------------------------------------------------------

app.get("/api/panels/:jobNo", function (req, res) {
  const sql = `
    SELECT *
      FROM job_panels
     WHERE TRIM(JOB_NO) = TRIM(?)
     ORDER BY SR_NO
  `;
  connection.query(sql, [req.params.jobNo], function (err, rows) {
    if (err) {
      console.error("panels lov failed:", err.message);
      return res.status(500).json({ message: err.message });
    }
    res.json(rows || []);
  });
});
//───────────────────────────────────────────────────────────────────────────── */
// ===========================================================================
// 3. ALREADY INVOICED QTY  — the route the new column needs
// ===========================================================================
// Paste into HayatDb.js. JOB_NO lives on the header, so this joins.
// Returns { ALREADY_INV_QTY: n } — the screen tolerates a 404 and shows 0.

app.get("/api/fabinv-already-qty/:jobNo/:panelNo", function (req, res) {
  const { jobNo, panelNo } = req.params;
  const excludeInv = req.query.excludeInv || null;

  // excludeInv keeps the invoice being edited out of its own "already
  // invoiced" figure — otherwise reopening a saved invoice shows its own
  // quantities as previously billed.
  const sql = `
    SELECT COALESCE(SUM(d.INV_QTY), 0) AS ALREADY_INV_QTY
      FROM fab_inv_dtl d
      JOIN fab_inv_hdr h ON h.INV_NO = d.INV_NO
     WHERE TRIM(h.JOB_NO)   = TRIM(?)
       AND TRIM(d.PANEL_NO) = TRIM(?)
       AND (h.INV_CANCELLED IS NULL OR h.INV_CANCELLED <> 'Y')
       AND (? IS NULL OR d.INV_NO <> ?)
  `;
  connection.query(sql, [jobNo, panelNo, excludeInv, excludeInv], function (err, rows) {
    if (err) {
      console.error("fabinv-already-qty failed:", err.message);
      return res.status(500).json({ message: err.message });
    }
    res.json({ ALREADY_INV_QTY: Number(rows?.[0]?.ALREADY_INV_QTY || 0) });
  });
});
app.get("/api/fabdo-prjrefs/:custCode", (req, res) => {
  const custCode = String(req.params.custCode || "").trim();
  if (!custCode) return res.json([]);

  const sql = `
    SELECT TRIM(PROJECT_DETAIL) AS PROJECT_DETAIL
      FROM fab_do_hdr
     WHERE CUST_CODE = ?
       AND PROJECT_DETAIL IS NOT NULL
       AND TRIM(PROJECT_DETAIL) <> ''
     GROUP BY TRIM(PROJECT_DETAIL)
     ORDER BY MAX(INV_DATE) DESC, MAX(INV_NO) DESC
     LIMIT 300`;

  connection.query(sql, [custCode], (err, rows) => {
    if (err) {
      console.error("fabdo-prjrefs failed:", err);
      return res.status(500).json({ message: "Could not load project refs", error: err.sqlMessage || err.message });
    }
    console.log("PROJECT DETAILS", rows)
    res.json(rows);
  });
});

app.get('/api/quot-lov', (req, res) => {
  const q = String(req.query.q || '').trim();
  const like = `%${q}%`;

  const sql = `
            SELECT h.QUOT_NO,
                   DATE_FORMAT(h.QUOT_DATE, '%d/%m/%Y') AS QUOT_DATE,
                   h.CUST_CODE,
                   c.CUST_NAME,
                   h.AMOUNT
              FROM quot_hdr h
              LEFT JOIN cus_mst c ON c.CUST_CODE = h.CUST_CODE
             WHERE (? = '' OR h.QUOT_NO LIKE ? OR c.CUST_NAME LIKE ?)
             ORDER BY h.QUOT_DATE DESC, h.QUOT_NO DESC
             LIMIT 500`;

  connection.query(sql, [q, like, like], (err, rows) => {
    if (err) {
      console.error('quot-lov error:', err);
      return res.status(500).json({ message: 'Query error' });
    }
    res.json(rows);
  });
});

//Jv Routes
const jvRoutes = require('./JvExcelEntryRoutes');
app.use('/api/jv', jvRoutes);

//RV Routes
const rvXlRoutes = require('./rv_excel_api');
const rvBuildRoute = require('./build_rv_excel');
app.use('/api', rvXlRoutes);
app.use('/api', rvBuildRoute);

//PV Excel
//const pvXlRoutes=require('./pv_excel_api.js');
//app.use('/api',pvXlRoutes);
//const pvBuildRoutes = require('./build_pv_excel');
//app.use('/api',pvBuildRoutes);

//
const pvXlRoutes = require('./pv_excel_api');
const pvBuildRoute = require('./build_pv_excel');
app.use(pvXlRoutes);              // routes already include /api/
app.use('/api', pvBuildRoute);    // exposes POST /api/build-pv-excel
//
const bnkRecoRoutes = require('./bankRecoRoutes');
app.use("/api/", bnkRecoRoutes);

//
//const payChqApi = require("./routes/pay_chq_batch_api");
const payChqApi = require("./pay_chq_batch_api");
app.use("/pdc_batch", payChqApi);
app.use("/pay_chq", payChqApi.chqRouter);

//
const chequeScanRoutes = require("./ChequeScanRoutes");
app.use("/ai", authMiddleware, chequeScanRoutes);
//
const glSuggestApi = require('./gl_suggest_api')(connection);
app.use('/api/gl-suggest', authMiddleware, glSuggestApi);
//
const rcpChqApi = require("./rcp_chq_batch_api");
app.use("/api/rcp_batch", rcpChqApi);

//app.use('/api', require('./boqTemplateRoute'));
// HayatDb.js — one line to add:
const boqTplRoute = require('./boqTemplateRoute')(connection);
app.use('/api', boqTplRoute);
//BoQ Save/Retrive routes
const boqRoutes = require('./boqRoutes')(connection);
app.use('/api', boqRoutes);
//Doc Attach Save/Retrive routes
const docAttachRoutes = require('./docAttachRoute')(connection);

//bank1_lov_api.js — Serves the "primary bank" list (bank_mst rows where
//  ACC_INDICATOR = 'BANK1') for the lovmetadata-driven LOV picker.
app.use('/api', docAttachRoutes);
const bank1LovApi = require('./bank1_lov_api')(connection);
app.use('/api', bank1LovApi);
//
const pinvNsScanRoutes = require('./pinv_ns_scan_api')(connection);
app.use('/api/ai', pinvNsScanRoutes);   // → POST /api/ai/pinv_ns_scan
//
const pinvNsRoutes = require('./routes/pinv_ns_api')(connection);
app.use('/api', pinvNsRoutes);
//
const fabInvPrint = require('./routes/fabInvPrint_route');
app.use('/api', fabInvPrint);
//
const analyticsRoutes = require('./routes/analyticsRoutes')(connection);
app.use('/api/analytics', analyticsRoutes);
//
const acPeriodRoute = require('./routes/ac_period_api')(connection);
app.use('/api/ac-period', acPeriodRoute);
//
const { startAuditArchiver } = require('./utils/auditArchiver');
startAuditArchiver(connection);   // auto cron inside same HayatDb process
//
app.use('/api/audit', require('./routes/audit_api')(connection));
//NL Dispatcher
const nlDispatch = require('./routes/nlDispatchRoutes')(connection);
app.use('/api/nl-dispatch', nlDispatch);

///const nlDispatch = require('./routes/nlDispatchRoutes')(connection);
const agentRoutes = require('./routes/agentRoutes')(connection);
app.use('/api/agent', authMiddleware, agentRoutes);

const faRoutes = require('./routes/fa_routes')(connection);
app.use('/api', faRoutes);

const faDepRoutes = require("./routes/fa_dep_run_api")(connection);
app.use('/api', faDepRoutes);
//
const faTransferRoutes = require('./routes/fa_asset_transfer_api')(connection);
app.use('/api/fa-transfer', faTransferRoutes);
//
const faDisposalRoutes = require('./routes/fa_disposal_api')(connection);
app.use('/api/fa-disposal', faDisposalRoutes);

const ledgerDrillRoutes = require('./LedgerDrillRoutes')(connection);
app.use(ledgerDrillRoutes);
//
app.use(require('./FabInvSuggestRoutes')(connection))

app.use('/api/srno-sync', require('./routes/srnoSyncRoutes')(connection));
//
//app.use('/api/pdc-rcd-reversal', require('./routes/pdcRcdReversalRoutes')(connection));
//
app.use('/api/pdc-isu-reversal', require('./routes/pdcIsuReversalRoutes')(connection));
//
app.use('/api', require('./routes/itemTransactionCheckRoutes')(connection));
//
app.use('/api', require('./routes/tranTypeRoutes')(connection));
//
app.use('/api', require('./routes/salesInquiryRoutes')(connection));
//
app.use('/api', require('./routes/lovRoutes')(connection));
//
//const lpoSaveRoutes = require('./LpoSaveRoutes')(connection);
//app.use('/api', lpoSaveRoutes);
//
const quotTermsCondRoutes = require('./QuotTermsCondRoutes')(connection);
app.use('/api', quotTermsCondRoutes);

//app.use('/api', require('./routes/itemmst-routes')(connection));
app.use(require('./routes/itemmst-routes')(connection));
//
app.use('/api', require('./routes/itemHistoryRoutes')(connection));
//srvlov routes
const srvLovRoutes = require("./routes/SrvLovRoutes")(connection);
app.use("/api", srvLovRoutes);
//
const drawingRegisterRoutes = require("./routes/drawingRegisterRoutes")(connection);
app.use("/api", drawingRegisterRoutes);
//
const pfInvoiceRoutes = require("./routes/pfInvoiceRoutes")(connection);
app.use("/api", pfInvoiceRoutes);
//bankMstRoutes
const bankMstRoutes = require("./routes/bankMstRoutes")(connection);
app.use("/api", bankMstRoutes);
//salesBankDtlRoutes
const salesBankDtlRoutes = require("./routes/salesBankDtlRoutes")(connection);
app.use("/api", salesBankDtlRoutes);
//sinqLovRoutes
const sinqLovRoutes = require("./routes/sinqLovRoutes")(connection);
app.use("/api", sinqLovRoutes);
//fabInvJvRoutes
const fabInvJvRoutes = require("./routes/fabInvJvRoutes")(connection);
app.use("/api", fabInvJvRoutes);
const sivconRoutes = require("./routes/sivcon_routes")(connection);
app.use("/api", sivconRoutes);
//
const srvNsRoutes = require("./routes/srvNsroutes")(connection);
app.use("/api", srvNsRoutes);
//
const accMstRoutes = require("./routes/acc_mst_routes")(connection);
app.use("/api", accMstRoutes);
//
//const salesRegisterVat = require('./routes/SalesRegisterVat')(connection);
const salesRegisterVat = require('./routes/salesRegisterVat')(connection);
app.use('/api', salesRegisterVat);
//
const despatchNote = require('./routes/despatchNoteRoutes');
app.use('/api', despatchNote(connection));
//
const quotRevision = require('./routes/quotRevisionRoutes');
app.use('/api', quotRevision(connection));
//
const userMgmt = require('./routes/userMgmtRoutes');
app.use('/api', authMiddleware, userMgmt(connection));
//
const purchNsJvRoutes = require("./routes/purchNsJvRoutes")(connection);
app.use("/api", purchNsJvRoutes);
//
const jobPanelLovRoutes = require("./routes/jobPanelLovRoutes")(connection);
app.use("/api", jobPanelLovRoutes);
//
const saveJvRouter = require('./routes/save-jv');
app.use('/api', saveJvRouter(connection));
//// near the other route requires, at the top
const jobExpLinkRoutes = require('./routes/jobExpLinkRoutes');

// near the other app.use("/api", ...) registrations
app.use("/api", jobExpLinkRoutes(connection));

const pdcRcdReversal = require("./routes/pdc-rcd-reversal");
app.use("/api/pdc-rcd-reversal", authMiddleware, pdcRcdReversal(connection));
//
const pdcRcdRegister = require("./routes/pdc-rcd-register");
app.use("/api/pdc-rcd-register", authMiddleware, pdcRcdRegister(connection));

const ledgerRowSettlements = require("./routes/ledger-row-settlements");
app.use("/api/ledger-row-settlements", authMiddleware, ledgerRowSettlements(connection));

const fabInvForSret = require("./routes/fabInvForSret");
app.use("/api", fabInvForSret(connection));
//
const saveCurrentChq = require("./routes/saveCurrentChq");
app.use("/api", saveCurrentChq(connection));

const currentChqRoutes = require("./routes/CurrentChqRoutes");
app.use("/api", currentChqRoutes(connection));

//  const voiceTranscribe = require("./routes/voiceTranscribe");
//    app.use("/api", voiceTranscribe());

//     // ... your JWT middleware ...
app.use("/api", voiceRoutes.secure());
//
app.use("/api/currencymst", require("./routes/currencyMstRoutes")(connection));
//
const invSettleRoutes = require("./routes/invSettle");
app.use("/api", authMiddleware, invSettleRoutes(connection));
//
const stmtRunRoutes = require("./routes/stmtRun");
app.use("/api", authMiddleware, stmtRunRoutes(connection));
//
app.use("/api", require("./routes/statementMail")(connection))
//
//const statementRunRoutes = require("./routes/statementRunRoutes");
//app.use("/api", statementRunRoutes(connection));

//
const savePayment = require("./routes/savePayment");
app.use("/api", savePayment(connection));
//
const voucherDelete = require("./routes/voucherDelete");
app.use("/api", voucherDelete(connection));
//
const glAuditRoutes = require("./routes/glAuditRoutes");
app.use("/api", glAuditRoutes(connection));
//
app.use("/api", require("./routes/ageingLov")(connection));
//
const columnMetadataUtilRoutes = require("./routes/columnMetadataUtilRoutes");
app.use("/api", columnMetadataUtilRoutes(connection));
//
const pvPrintRoutes = require("./routes/pvPrintRoutes");
app.use("/api", pvPrintRoutes(connection));
//
app.use("/api", require("./routes/ledgerAiRoutes")(connection));
//
const stkAdjRoutes = require("./routes/stkAdjRoutes");
app.use("/api", stkAdjRoutes(connection));
//
const voucherChequeRoutes = require("./routes/voucherChequeRoutes");
app.use("/api", authMiddleware, voucherChequeRoutes(connection));
//
const fabInvDoRoutes = require("./routes/fabInvDoRoutes");
app.use("/api", fabInvDoRoutes(connection));
//
app.use("/api", require("./routes/crnote")(connection));
//drnote
app.use("/api", require("./routes/drnote")(connection));
//
const trnVouchersRoute = require("./routes/trn-vouchers");
app.use("/api", trnVouchersRoute(connection));
//
app.use("/api", authMiddleware, require("./routes/ledgerEntryLines")(connection));

//
app.use("/api", authMiddleware, require("./routes/TrialBalanceRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/ProfitLossRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/BalanceSheetRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/tbAudit")(connection));
//fabdo-prjrefs-route
//app.use("/api",authMiddleware,require("./routes/fabdo-prjrefs-route")(connection))
const vatPurchaseReport = require("./routes/vatPurchaseReport");
app.use("/api", vatPurchaseReport(connection));

//invoice Items
//app.use("/api", require("./routes/saveInvItems")(connection));
//
// app.use("/api", require("./routes/invHdrLovs")(connection));
//
app.use("/api", require("./routes/pdcRcdJvLines")(connection));
//
//app.use("/api", require("./routes/sinvSave")(connection));
// final  invoice route
app.use("/api", require("./routes/sinvRoutes")(connection));
//
const salesOrderApi = require("./routes/salesOrderApi");
app.use("/api", salesOrderApi(connection));
//
const trdDo = require('./routes/trddo')(connection);
app.use('/api', trdDo);
//
const saveRcpRoutes = require('./routes/saveRcpRoutes');
app.use('/api', saveRcpRoutes(connection, { allocateVchrNo }));
//
const saveFabInv = require('./routes/saveFabInv');
app.use('/api', saveFabInv(connection));
//
const salesVatRecon = require("./routes/salesVatRecon");
app.use("/api", salesVatRecon(connection));
//
app.use("/api", require("./routes/navAssistApi")(connection));
//
app.use("/api", require("./routes/customerCodeApi")(connection));

//
app.use("/api", require("./routes/pvListApi")(connection));
app.use("/api", require("./routes/rvListApi")(connection));
app.use("/api", require("./routes/jvListApi")(connection));
//
app.use("/api", require("./routes/purVatRecon")(connection));
//
app.use("/api", authMiddleware, require("./routes/cusAgeingExtra")(connection));
//
const cusVarTraceRoutes = require("./routes/cusVarTrace");
app.use("/api", authMiddleware, cusVarTraceRoutes(connection));
//
app.use("/api", require("./routes/partySnapshotRoutes")(connection));
//
const roleMgmtApi = require("./routes/roleMgmtApi");
app.use("/api", roleMgmtApi(connection));

const sivStock = require("./routes/sivStock");
app.use("/api", sivStock(connection));

app.use("/api", require("./routes/pvScanApi")(connection));

app.use("/api", authMiddleware, require("./routes/supPayAnalysis")(connection));
//
app.use("/api", authMiddleware, require("./routes/cusRcptAnalysis")(connection));
//
const pcashApi = require("./routes/pcashApi");
app.use("/api", pcashApi(connection));
//
const pdcRcdApi = require("./routes/pdcRcdApi");
app.use("/api", pdcRcdApi(connection));

const pdcIsuApi = require("./routes/pdcIsuApi");
app.use("/api", pdcIsuApi(connection));
//
const pdcIsuJvLinesRoutes = require("./routes/pdcIsuJvLinesRoutes");
app.use("/api/pdc-isu-reversal", pdcIsuJvLinesRoutes(connection));
// 
const accTxnAnalysis = require("./routes/accTxnAnalysis");
app.use("/api", accTxnAnalysis(connection));
//
const docModuleApi = require("./routes/docModuleApi");
app.use("/api", docModuleApi(connection));
//
const jobFinance = require('./routes/jobFinance');
app.use('/api', jobFinance(connection));
//
const custOutBal = require('./routes/custOutBal');
app.use('/api', custOutBal(connection));
//
const lpoSaveApi = require("./routes/lpoSaveApi");
app.use("/api", lpoSaveApi(connection));
//
const purchaseLocalApi = require("./routes/purchaseLocalApi");
app.use("/api", purchaseLocalApi(connection));
//
const ngpSaveApi = require("./routes/ngpSaveApi");
app.use("/api", ngpSaveApi(connection));
//
const pretSaveApi = require("./routes/pretSaveApi");
app.use("/api", pretSaveApi(connection));
//
const fabDoSaveApi = require("./routes/fabDoSaveApi");
app.use("/api", fabDoSaveApi(connection));
//
const quotSaveApi = require("./routes/quotSaveApi");
app.use("/api", quotSaveApi(connection));
//
app.use(require("./routes/cusMstRoutes")(connection));
//
app.use(require("./routes/fabDoInvLov")(connection));
//
const saveSivRoutes = require('./routes/saveSivRoutes');
app.use('/api', saveSivRoutes(connection));
//
const saveSrvRoutes = require('./routes/saveSrvRoutes');
app.use('/api', saveSrvRoutes(connection));
//
const saveSretRoutes = require('./routes/saveSretRoutes');
//app.use('/api', saveSretRoutes(connection, { postToTranAcc }));
app.use('/api', saveSretRoutes(connection));
//  Invoice
app.use("/api", require("./routes/jobContractValue")(connection));
// Rv - View mode settlement display
app.use("/api", require("./routes/stlFigures")(connection));
//
app.use("/api", require("./routes/jobVariations")(connection));
//
app.use("/api", require("./routes/sivItemInfo")(connection));
//
app.use("/api", require("./routes/jobPanelMatCost")(connection));
//
const bankRecoLinesRoutes = require("./routes/bankRecoLinesRoutes");
app.use("/api", bankRecoLinesRoutes(connection));
//
const wacTraceApi = require("./routes/wacTraceApi");
app.use("/api", wacTraceApi(connection));
//
const nsItemQuery = require("./routes/nsItemQuery");
app.use("/api", nsItemQuery(connection));
//
const quotRevisionApi = require("./routes/quotRevisionApi");
app.use("/api", quotRevisionApi(connection));
// Below panel for drawing Reg
const drawRegPanelsApi = require("./routes/drawRegPanelsApi");
app.use("/api", drawRegPanelsApi(connection));
//
const drawRegAiScanApi = require("./routes/drawRegAiScanApi");
app.use("/api", drawRegAiScanApi(connection));
//
const sinqAiScanApi = require("./routes/sinqAiScanApi");
app.use("/api", sinqAiScanApi(connection));
//
app.use("/api", require("./routes/gridNumericFieldsApi")(connection));
//
app.use("/api", require("./routes/avgCostApi")(connection));
//
const pjvListApi = require("./routes/pjvListApi");
app.use("/api", pjvListApi(connection));
//
const lpoRcvdApi = require("./routes/lpoRcvdApi");
app.use("/api", lpoRcvdApi(connection));
//
const drawRegDeleteApi = require("./routes/drawRegDeleteApi");
app.use("/api", drawRegDeleteApi(connection));
//
const lpoPendingItemsApi = require("./routes/lpoPendingItemsApi");
app.use("/api", lpoPendingItemsApi(connection));
//
const invReceiptsRoutes = require("./routes/invReceipts");
app.use("/api", authMiddleware, invReceiptsRoutes(connection));
// 
const invPaymentsRoutes = require("./routes/invPayments");
app.use("/api", authMiddleware, invPaymentsRoutes(connection));
//
app.use("/api", require("./routes/payStatus")(connection));
//
app.use("/api", require("./routes/stockRecalApi")(connection));
//

app.use("/api", require("./routes/empMstApi")(connection));
//
app.use("/api", require("./routes/holidayMstApi")(connection));
//
app.use("/api", require("./routes/shiftMstApi")(connection));
//
app.use("/api", require("./routes/allowDedMstApi")(connection));
//
app.use("/api", require("./routes/salretLovApi")(connection));
//
app.use("/api", require("./routes/quotCopyRoutes")(connection));
//
const empCatgMst = require("./routes/empCatgMst");
app.use("/api", empCatgMst(connection));
//
const tsJobAllocApi = require('./routes/tsJobAllocApi');
app.use('/api', tsJobAllocApi(connection));
//
const empAllowDedApi = require('./routes/empAllowDedApi');
app.use('/api', empAllowDedApi(connection));
//
const salRevApi = require('./routes/salRevApi');
app.use('/api', salRevApi(connection));
//
const empLookupsApi = require('./routes/empLookupsApi');
app.use('/api', empLookupsApi(connection));
//
const salaryJvApi = require('./routes/salaryJvApi');
app.use('/api', salaryJvApi(connection));
//
app.use("/api", require("./routes/salaryRegister")(connection));
//
app.use("/api", require("./routes/attendanceRegister")(connection));
//
app.use("/api", require("./routes/otRegister")(connection));
//
app.use("/api", require("./routes/jobHoursRegister")(connection));
//
app.use("/api", require("./routes/periodLockApi")(connection));
//
const empDocsApi = require("./routes/empDocsApi");
app.use("/api", empDocsApi(connection));
//
const tradeMstApi = require("./routes/tradeMstApi");
app.use("/api", tradeMstApi(connection));
//
const deptMstApi = require("./routes/deptMstApi");
app.use("/api", deptMstApi(connection));
//
const empExtApi = require("./routes/empExtApi");
app.use("/api", empExtApi(connection));
//
const dashApi = require("./routes/dashApi");
app.use("/api", dashApi(connection));
//
const hrReportsApi = require("./routes/hrReportsApi");
app.use("/api", hrReportsApi(connection));
//
app.use("/api", require("./routes/leaveApi")(connection));
//
const acPeriodApi = require("./routes/acPeriodApi");
app.use("/api", acPeriodApi(connection));
//
const salSchemeApi = require('./routes/salSchemeApi');
app.use('/api', salSchemeApi(connection));
//
app.use('/api', require('./routes/vchrAuditApi')(connection));
//
app.use("/api", authMiddleware, require("./routes/jobCommissionRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/chqDupRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/contraRegRoutes")(connection));
//
app.use("/api", require("./routes/eosbProvApi")(connection));
//

app.use("/api", require("./routes/auditApi")(connection));
//
//const leaveApi = require("./routes/leaveApi");             // already there
const leaveSalPayApi = require("./routes/leaveSalPayApi");  // new

//app.use("/api", leaveApi(connection));                     // already there
app.use("/api", leaveSalPayApi(connection));
//
const payrollPeriodApi = require('./routes/payrollPeriodApi');
app.use('/api', payrollPeriodApi(connection));
//
const leaveTypeApi = require('./routes/leaveTypeApi');
app.use('/api', leaveTypeApi(connection));
//
app.use('/api', authMiddleware, require('./routes/fabDoQuotItems')(connection));
//
app.use('/api', require('./routes/payslipLabelApi')(connection));
//
app.use("/api", authMiddleware, require("./routes/ledgerSettle")(connection));
//
app.use("/api", authMiddleware, require("./routes/sivJobPanels")(connection));
//
app.use("/api", require("./routes/inqConversionApi")(connection))
//
app.use("/api", require("./routes/quotConversionApi")(connection));
//
app.use("/api", require("./routes/salesCollectionApi")(connection));
//
const mgmtSalaryApi = require('./routes/mgmtSalaryApi');
app.use('/api', mgmtSalaryApi(connection));
//
//const payslipGate = require('./routes/payslipGate');
//app.use('/api', authMiddleware, payslipGate(connection, { JWT_SECRET }));
const timeSheetApi = require('./routes/timeSheetApi');
//app.use('/api', timeSheetApi(connection));
//
const tsRouter = timeSheetApi(connection);
app.use('/api', tsRouter);
const payslipGate = require('./routes/payslipGate');
app.use('/api', authMiddleware, payslipGate(connection, { JWT_SECRET, payslipsFor: tsRouter.payslipsFor }));
//
const srvDetailRoutes = require('./routes/srvDetailRoutes');
app.use('/api', srvDetailRoutes(connection));
//
const sivDetailRoutes = require('./routes/sivDetailRoutes');
app.use('/api', sivDetailRoutes(connection));
//
const exceptionCenterRoutes = require('./routes/exceptionCenterRoutes');
const stockAgeingRoutes = require('./routes/stockAgeingRoutes');
app.use('/api', exceptionCenterRoutes(connection));
app.use('/api', stockAgeingRoutes(connection));
//
const reorderRoutes = require('./routes/reorderRoutes');
app.use('/api', reorderRoutes(connection));
//
const docFlowRoutes = require('./routes/docFlowRoutes');
app.use('/api', docFlowRoutes(connection));

//
app.use("/api", authMiddleware, require("./routes/jobSalesIncenAcRoutes")(connection));
//
app.use("/api", require("./routes/docFlowPanelsApi")(connection));
//
const sivBoqScanApi = require("./routes/sivBoqScanApi");
app.use("/api", sivBoqScanApi(connection));
//
app.use("/api", require("./routes/subCatMstRoutes")(connection));
// 
const saveSivBoqRoutes = require('./routes/saveSivBoqRoutes');
app.use('/api', saveSivBoqRoutes(connection));
//
const sivSalesExcRoutes = require("./routes/sivSalesExcRoutes");
app.use("/api", sivSalesExcRoutes(connection));
//
app.use("/api", require("./routes/pinvFrgnSrvApi")(connection));
//
const saveFrgnPurchRoutes = require('./routes/saveFrgnPurchRoutes');
app.use('/api', saveFrgnPurchRoutes(connection));
//
app.use("/api", require("./routes/pinvChecksRoutes")(connection));
//
app.use("/api", require("./routes/fpoExtraRoutes")(connection));
//
const ticketLedgerApi = require("./routes/ticketLedgerApi");
app.use("/api", ticketLedgerApi(connection));
//
const ticketIssueApi = require("./routes/ticketIssueApi");
app.use("/api", ticketIssueApi(connection));
//
app.use(require("./routes/cusEinvReviewRoutes")(connection));
//
app.use(require("./routes/cusEinvLinkRoutes")(connection));
//
app.use(require("./routes/einvFabInvRoutes")(connection));
//
app.use("/api", require("./routes/tranAccQueryRoutes")(connection));
//
//
app.use("/api", authMiddleware, require("./routes/homeTilesApi")(connection));
//
const quotCostEstRoutes = require("./routes/quotCostEstRoutes");
app.use("/api", quotCostEstRoutes(connection));
//
const empDocFilesApi = require("./routes/empDocFilesApi");
app.use("/api", empDocFilesApi(connection));
//
//app.use("/api/emp-ls-prov", require("./routes/empLsProvApi"));
app.use("/api/emp-ls-prov", require("./routes/empLsProvApi")(connection));
//
app.use("/api", require("./routes/leaveSalLedgerApi")(connection));
//
gitTypesApi = require("./routes/gitTypesApi"); app.use("/api", gitTypesApi(connection));
// 
const glLovApi = require("./routes/glLovApi");
app.use("/api", glLovApi(connection));
//
app.use("/api", require("./routes/dashFlipRoutes")(connection));
//
const consInvoiceRoutes = require("./routes/consInvoice");
app.use("/api", consInvoiceRoutes(connection));
//
const offerLetterApi = require("./routes/offerLetterApi");
app.use("/api", offerLetterApi(connection));
//
app.use("/api", require("./routes/jobPanelInvQuot")(connection));
//
app.use("/api", authMiddleware, require("./routes/jobLedgerApi")(connection));
//
app.use("/api", require("./routes/physStkApi")(connection));
//
app.use("/api", require("./routes/jobPanelDocs")(connection));
//
app.use("/api", require("./routes/bankStEntry")(connection));
//
app.use("/api", require("./routes/accruedOtApi")(connection));
//
app.use("/api", authMiddleware, require("./routes/bankStPrintApi")(connection));
//
app.use("/api", authMiddleware, require("./routes/fabDoList")(connection));
//
app.use("/api", require("./routes/fabInvQuotApi")(connection));
//
const expForecastRoutes = require('./routes/expForecastRoutes');
app.use('/api', expForecastRoutes(connection));
//
const pretNsApi = require("./routes/pretNsApi");
app.use("/api", pretNsApi(connection));
//
const lpoEmailApi = require("./routes/lpoEmailApi");
app.use("/api", lpoEmailApi(connection));
//
const jobSretApi = require("./routes/jobSretApi");
app.use("/api", jobSretApi(connection));
//
const cusCfDaysApi = require("./routes/cusCfDaysApi");
app.use("/api", cusCfDaysApi(connection));
//
app.use("/api", require("./routes/cusAvgPayApi")(connection));
//
app.use("/api", require("./routes/supCfDaysApi")(connection));
//
app.use("/api", require("./routes/budgetVsActualApi")(connection));
//
app.use("/api", require("./routes/payPropApi")(connection));
//
app.use("/api", require("./routes/collFollowupApi")(connection));
//
app.use("/api", require("./routes/bgApi")(connection));
//
app.use("/api", require("./routes/cashFlowApi")(connection));
//
const stlApi = require("./routes/stlApi");
app.use("/api", stlApi(connection));
//
const vat201Api = require("./routes/vat201Api");
app.use("/api", vat201Api(connection));
//
app.use('/api', require('./routes/pvApprovalApi')(connection));
//
const corpTaxApi = require("./routes/corpTaxApi");
app.use("/api", corpTaxApi(connection));
//
app.use("/api", require("./routes/approvalRightsApi")(connection));
//
app.use("/api", require("./routes/kpiCardApi")(connection));
//
app.use("/api", require("./routes/kpiCardApi")(connection));
//
app.use("/api", require("./routes/collOsInvApi")(connection));
//
const packingListApi = require("./routes/packingListApi");
app.use("/api", packingListApi(connection));
//
const empFilesApi = require("./routes/empFilesApi");
app.use("/api", empFilesApi(connection));
//
const exportInvApi = require("./routes/exportInvApi");
app.use("/api", exportInvApi(connection));
//
const ngpRetApi = require("./routes/ngpRetApi");
app.use("/api", ngpRetApi(connection));
//
app.use("/api", authMiddleware, require("./routes/pvMiniLedger")(connection));
//
app.use("/api", require("./routes/phoneApprovalApi")(connection));
//
app.use("/api", authMiddleware, require("./routes/stockValuationRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/panelProdRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/serviceRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/askRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/compDocsRoutes")(connection));
//
app.use("/api", require("./routes/chqTrackApi")(connection));
//
app.use("/api", authMiddleware, require("./routes/vehMstRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/purReqRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/companySettingsRoutes")(connection));
//
app.use("/api", require("./routes/retentionRoutes")(connection));
//
app.use("/api", require("./routes/recurJvRoutes")(connection));
//
app.use("/api", require("./routes/chqReturnRoutes")(connection));
//
app.use("/api", require("./routes/copperRateRoutes")(connection));
//
app.use("/api", require("./routes/yearEndRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/supEnqRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/accBrowApi")(connection));
//
app.use("/api", authMiddleware, require("./routes/acLedgerMobApi")(connection));
//
app.use("/api", authMiddleware, require("./routes/ownerWeeklyApi")(connection));
//
app.use("/api", authMiddleware, require("./routes/fcOtherExpApi")(connection));

//
app.use("/api", authMiddleware, require("./routes/doSignApi")(connection));
//
app.use("/api", require("./routes/rvRealisedRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/yearEndCheckRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/jobClosingRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/supplierPerformanceRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/masterCheckRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/qualityRoutes")(connection));
//
app.use("/api", authMiddleware, require("./routes/quotFollowRoutes")(connection));
//
const rcpOnAccSettle = require("./routes/rcpOnAccSettle");
app.use("/api", authMiddleware, rcpOnAccSettle(connection));
//

// 