// routes/doSignApi.js - signed delivery orders, photographed on the driver's phone   25-Dec-2026
//
// The D/O print carries a QR code. It holds a random code kept in do_sign, so nobody can open another D/O by
// guessing its number. The phone page (/m/do/<code>) needs no login: it shows only the D/O number, date and
// customer, and it can only add photos.
//
// Without login, HayatDb.js ABOVE app.use("/api", authMiddleware), beside scanPairApi:
//   app.use("/api", require("./routes/doSignApi").phone(connection));
//     GET  /api/do-sign/p/:code
//     POST /api/do-sign/p/:code      { receivedBy, images: ["data:image/jpeg;base64,..."] }
// With login, together with the other routes:
//   app.use("/api", authMiddleware, require("./routes/doSignApi")(connection));
//     GET  /api/do-sign/qr?type=M|T&no=&origin=      QR picture for the print
//     GET  /api/do-sign/list?type=&from=&to=         D/Os of the period with their status
//     GET  /api/do-sign/files?type=&no=              attached copies of one D/O
//     POST /api/do-sign/office  { type, no, receivedBy, images }   copy scanned in the office (PDF also)
//     POST /api/do-sign/clear   { type, no }                       back to "not signed"; the files stay
//
// The copies go to doc_attachments, so they also show in the Upload window of the D/O if it uses the same module code.
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const QRCode = require("qrcode");

// ---- settings ----
const KIND = {
  M: { name: "Manufacturing", module: "FABDO",  table: "fab_do_hdr", no: "INV_NO", date: "INV_DATE", job: "JOB_NO", cancel: "INV_CANCELLED" },
  T: { name: "Trading",       module: "TRDGDO", table: "do_hdr",     no: "DO_NO",  date: "DO_DATE",  job: "",       cancel: "" },
};
const UPLOADS = path.join(__dirname, "..", "uploads");      // <MODULE>/<REF_NO>/<file>, as docAttachRoute.js
const MAX_FILES = 6;                      // in one sending
const MAX_PER_DO = 30;                    // from phones, for one D/O
const MAX_BYTES = 7 * 1024 * 1024;        // one file
const UAE_HOURS = 4;

class UserError extends Error { constructor(m, code = 400) { super(m); this.status = code; } }
const s = (v) => String(v ?? "").trim();
const stamp = () => new Date(Date.now() + UAE_HOURS * 3600e3).toISOString().slice(0, 19).replace("T", " ");
const userOf = (req) => s(req.user && (req.user.username || req.user.USER_NAME)) || "unknown";
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));

function tools(connection) {
  const db = connection.promise();
  const q = async (sql, par) => (await db.query(sql, par))[0];

  const kindOf = (t) => { const k = KIND[s(t)]; if (!k) throw new UserError("D/O type is not valid"); return k; };

  // the number on the screen may or may not carry its leading zeros
  async function findDo(type, no) {
    const k = kindOf(type), n = s(no);
    if (!/^[\w-]{1,10}$/.test(n)) throw new UserError("D/O number is not valid");
    const rows = await q(
      `SELECT ${k.no} AS NO, DATE_FORMAT(${k.date}, '%d/%m/%Y') AS DT, CUST_CODE${k.cancel ? `, ${k.cancel} AS CAN` : ""} FROM ${k.table} WHERE ${k.no} IN (?)`,
      [[...new Set([n, /^\d+$/.test(n) ? n.padStart(10, "0") : n])]]);
    const r = rows.find((x) => s(x.NO) === n) || rows[0];
    if (!r) throw new UserError(`D/O ${n} is not found`, 404);
    return { type: s(type), k, no: s(r.NO), date: r.DT || "", cust: s(r.CUST_CODE), cancelled: s(r.CAN) === "Y" };
  }
  const custNames = async (codes) => {
    const list = [...new Set(codes.filter(Boolean))];
    return new Map(list.length ? (await q("SELECT CUST_CODE, CUST_NAME FROM cus_mst WHERE CUST_CODE IN (?)", [list])).map((c) => [s(c.CUST_CODE), s(c.CUST_NAME)]) : []);
  };

  // what a file really is, from its first bytes and not from what the sender says
  function readFile(src, pdfOk) {
    const b64 = s(src).replace(/^data:[^,]*,/, "");
    if (!b64 || b64.length > MAX_BYTES * 1.4) throw new UserError(b64 ? "The file is too large" : "The file is empty");
    const buf = Buffer.from(b64, "base64");
    if (buf.length > MAX_BYTES) throw new UserError("The file is too large");
    if (buf.length > 100 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { buf, ext: "jpg", mime: "image/jpeg" };
    if (buf.length > 100 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { buf, ext: "png", mime: "image/png" };
    if (pdfOk && buf.subarray(0, 5).toString("latin1") === "%PDF-") return { buf, ext: "pdf", mime: "application/pdf" };
    throw new UserError(pdfOk ? "Only photos and PDF files can be attached" : "This is not a photo");
  }

  /** Attaches the copies and marks the D/O as signed. Sending the same photo twice adds it once. */
  async function attach(d, images, receivedBy, by, fromPhone) {
    if (d.cancelled) throw new UserError(`D/O ${d.no} is cancelled`, 409);
    if (!Array.isArray(images) || !images.length) throw new UserError("Take a photo first");
    if (images.length > MAX_FILES) throw new UserError(`Send up to ${MAX_FILES} photos at a time`);
    const files = images.map((i) => readFile(i, !fromPhone));
    const name = s(receivedBy).replace(/[\u0000-\u001f<>]/g, "").slice(0, 60);
    const have = await q("SELECT STORED_NAME FROM doc_attachments WHERE MODULE = ? AND REF_NO = ?", [d.k.module, d.no]);
    const known = new Set(have.map((r) => r.STORED_NAME));
    if (fromPhone && have.length + files.length > MAX_PER_DO) throw new UserError("This D/O already has many photos. Ask the office", 409);
    const dir = path.join(UPLOADS, d.k.module, d.no);
    await fs.promises.mkdir(dir, { recursive: true });
    let n = have.length, added = 0;
    for (const f of files) {
      const stored = `${crypto.createHash("sha256").update(f.buf).digest("hex").slice(0, 36)}.${f.ext}`;
      if (known.has(stored)) continue;
      known.add(stored);
      await fs.promises.writeFile(path.join(dir, stored), f.buf);
      await q(
        `INSERT INTO doc_attachments (MODULE, REF_NO, FILE_NAME, STORED_NAME, FILE_EXT, FILE_SIZE, MIME_TYPE, REMARKS, UPLOADED_BY) VALUES (?,?,?,?,?,?,?,?,?)`,
        [d.k.module, d.no, `Signed-DO-${d.no}-${++n}.${f.ext}`, stored, f.ext, f.buf.length, f.mime, `Signed D/O${name ? `, received by ${name}` : ""}`.slice(0, 90), by]);
      added++;
    }
    await token(d);                       // a D/O printed before this feature has no row yet
    // a second sending keeps the first signing time
    await q(`UPDATE do_sign SET SIGNED_BY = IF(SIGNED_ON IS NULL, ?, SIGNED_BY), RECEIVED_BY = COALESCE(NULLIF(?, ''), RECEIVED_BY),
                                SIGNED_ON = COALESCE(SIGNED_ON, ?) WHERE DO_TYPE = ? AND DO_NO = ?`, [by.slice(0, 30), name, stamp(), d.type, d.no]);
    return added;
  }

  /** The code of a D/O: made at the first print, the same at every later print. */
  async function token(d) {
    await q("INSERT IGNORE INTO do_sign (DO_TYPE, DO_NO, TOKEN) VALUES (?, ?, ?)", [d.type, d.no, crypto.randomBytes(15).toString("base64url")]);
    return (await q("SELECT TOKEN FROM do_sign WHERE DO_TYPE = ? AND DO_NO = ?", [d.type, d.no]))[0].TOKEN;
  }

  const wrap = (f) => async (req, res) => {
    try { res.set("Cache-Control", "no-store"); res.json(await f(req)); }
    catch (e) {
      if (e instanceof UserError) return res.status(e.status).json({ error: e.message });
      console.error("do-sign:", e.sqlMessage || e.message);
      res.status(500).json({ error: e.code === "ER_NO_SUCH_TABLE" && /do_sign/.test(e.sqlMessage || "") ? "Table do_sign is missing. Run do_sign.sql" : "Server error. Please try again" });
    }
  };
  return { q, kindOf, findDo, custNames, attach, token, wrap };
}

// ---------- with login ----------
module.exports = function (connection) {
  const router = express.Router();
  const { q, kindOf, findDo, custNames, attach, token, wrap } = tools(connection);

  router.get("/do-sign/qr", wrap(async (req) => {
    const d = await findDo(req.query.type, req.query.no);
    if (d.cancelled) return { qr: "" };
    const site = s(process.env.SCAN_APP_URL) || s(req.query.origin);
    if (!/^https?:\/\/[^\s]+$/.test(site)) throw new UserError("Site address is missing");
    const url = `${site.replace(/\/+$/, "")}/m/do/${await token(d)}`;
    return { url, qr: await QRCode.toDataURL(url, { margin: 0, width: 320, errorCorrectionLevel: "M" }) };
  }));

  router.get("/do-sign/list", wrap(async (req) => {
    const type = s(req.query.type), k = kindOf(type), from = s(req.query.from), to = s(req.query.to);
    if (!isDate(from) || !isDate(to) || from > to) throw new UserError("The period is not valid");
    const rows = await q(
      `SELECT ${k.no} AS NO, DATE_FORMAT(${k.date}, '%Y-%m-%d') AS DT, CUST_CODE, ${k.job || "''"} AS JOB FROM ${k.table}
        WHERE ${k.date} BETWEEN ? AND ?${k.cancel ? ` AND IFNULL(${k.cancel}, 'N') <> 'Y'` : ""} ORDER BY ${k.date} DESC, ${k.no} DESC`, [from, `${to} 23:59:59`]);
    // looked up separately: the new table is never joined to the old ones, their collations may differ
    const nos = rows.map((r) => s(r.NO));
    const [names, signs] = await Promise.all([custNames(rows.map((r) => s(r.CUST_CODE))),
      nos.length ? q("SELECT DO_NO, DATE_FORMAT(SIGNED_ON, '%d/%m/%Y %H:%i') AS S, SIGNED_BY, RECEIVED_BY FROM do_sign WHERE DO_TYPE = ? AND DO_NO IN (?)", [type, nos]) : []]);
    const by = new Map(signs.map((x) => [s(x.DO_NO), x]));
    const today = stamp().slice(0, 10);
    return rows.map((r) => {
      const x = by.get(s(r.NO)) || {};
      return { no: s(r.NO), date: r.DT, cust: names.get(s(r.CUST_CODE)) || s(r.CUST_CODE), job: s(r.JOB),
        signedOn: x.S || "", signedBy: s(x.SIGNED_BY), receivedBy: s(x.RECEIVED_BY), days: Math.max(0, Math.round((Date.parse(today) - Date.parse(r.DT)) / 864e5)) };
    });
  }));

  router.get("/do-sign/files", wrap(async (req) => {
    const d = await findDo(req.query.type, req.query.no);
    return q("SELECT ID, FILE_NAME, FILE_EXT, MIME_TYPE, REMARKS, UPLOADED_BY FROM doc_attachments WHERE MODULE = ? AND REF_NO = ? ORDER BY ID", [d.k.module, d.no]);
  }));

  router.post("/do-sign/office", wrap(async (req) => {
    const b = req.body || {}, d = await findDo(b.type, b.no);
    return { ok: true, added: await attach(d, b.images, b.receivedBy, userOf(req), false) };
  }));

  router.post("/do-sign/clear", wrap(async (req) => {
    const b = req.body || {}, d = await findDo(b.type, b.no);
    await q("UPDATE do_sign SET SIGNED_ON = NULL, SIGNED_BY = NULL, RECEIVED_BY = NULL WHERE DO_TYPE = ? AND DO_NO = ?", [d.type, d.no]);
    console.log(`do-sign: ${d.type} ${d.no} set back to not signed by ${userOf(req)}`);
    return { ok: true };
  }));

  return router;
};

// ---------- without login: the driver's phone ----------
module.exports.phone = function (connection) {
  const router = express.Router();
  const { q, findDo, custNames, attach, wrap } = tools(connection);

  // slows down anyone trying codes: 30 wrong ones in 10 minutes from one address
  const wrong = new Map();
  setInterval(() => wrong.clear(), 10 * 60e3).unref();

  async function open(req) {
    const ip = s(req.headers["x-real-ip"]) || req.ip, code = s(req.params.code);
    if ((wrong.get(ip) || 0) >= 30) throw new UserError("Too many tries. Please wait 10 minutes", 429);
    const [r] = /^[\w-]{20}$/.test(code)
      ? await q("SELECT DO_TYPE, DO_NO, TOKEN, DATE_FORMAT(SIGNED_ON, '%d/%m/%Y %H:%i') AS S FROM do_sign WHERE TOKEN = ?", [code]) : [];
    if (!r || r.TOKEN !== code) {          // the column compares without case, the code must match exactly
      wrong.set(ip, (wrong.get(ip) || 0) + 1);
      throw new UserError("This QR code is not valid. Ask the office to print the D/O again", 404);
    }
    return { d: await findDo(r.DO_TYPE, r.DO_NO), signedOn: r.S || "" };
  }

  router.get("/do-sign/p/:code", wrap(async (req) => {
    const { d, signedOn } = await open(req);
    if (d.cancelled) throw new UserError(`D/O ${d.no} is cancelled`, 409);
    return { no: d.no, date: d.date, cust: (await custNames([d.cust])).get(d.cust) || "", signedOn };
  }));

  router.post("/do-sign/p/:code", wrap(async (req) => {
    const { d } = await open(req);
    await attach(d, req.body && req.body.images, req.body && req.body.receivedBy, "DRIVER", true);
    return { ok: true };
  }));

  return router;
};
