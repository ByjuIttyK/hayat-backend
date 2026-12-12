// routes/lpoEmailApi.js — e-mail an LPO PDF to the supplier
//
// Register in HayatDb.js:
//   const lpoEmailApi = require("./routes/lpoEmailApi");
//   app.use("/api", lpoEmailApi(connection));
//
// Needs:  npm i nodemailer multer        (skip any already installed)
// .env:
//   SMTP_HOST=smtp.office365.com         (or smtp.gmail.com, mail.yourdomain.com …)
//   SMTP_PORT=587                        (465 = SSL)
//   SMTP_USER=lpo@alhayat.ae             (the mailbox the server logs in as)
//   SMTP_PASS=********                   (app password for Office 365 / Gmail)
//   SMTP_FROM=lpo@alhayat.ae             (optional — defaults to SMTP_USER)
//   SMTP_SEND_AS=0                       (1 = put the staff member's own address in From;
//                                         only if the mail server allows "send as")
//
// Endpoints
//   GET  /api/lpo-email/:lpoNo   defaults for the popup: supplier e-mail, staff list
//                                (sman_mst with an SMAN_EMAIL), last mail sent for this LPO
//   POST /api/lpo-email/:lpoNo   multipart: pdf (file) + smanCode, to, cc, subject, body, copyMe
//                                sends the mail and stores it on lpo_net (MAIL_* columns)

const express = require("express");
const multer = require("multer");
const nodemailer = require("nodemailer");

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const s = (v) => String(v ?? "").trim();
const splitList = (v) => s(v).split(/[;,]/).map((x) => x.trim()).filter(Boolean);

let transporter = null;
function getTransport() {
  if (transporter) return transporter;
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_SECURE } = process.env;
  if (!SMTP_HOST) throw Object.assign(new Error("E-mail is not set up on the server (SMTP_HOST missing in .env)."), { status: 500 });
  const port = Number(SMTP_PORT || 587);
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port,
    secure: SMTP_SECURE === "1" || port === 465,
    auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
  });
  return transporter;
}

module.exports = function (connection) {
  const router = express.Router();
  const db = typeof connection.promise === "function" ? connection.promise() : connection;

  /** The supplier's e-mail, from whichever sup_mst column holds it (EMAIL, E_MAIL, SUP_EMAIL …). */
  async function supplierEmail(supCode) {
    if (!supCode) return { email: "", name: "" };
    const [rows] = await db.query(`SELECT * FROM sup_mst WHERE SUP_CODE = ?`, [supCode]);
    if (!rows.length) return { email: "", name: "" };
    const r = rows[0];
    const key = Object.keys(r).find((k) => /e_?mail/i.test(k) && s(r[k]));
    return { email: key ? s(r[key]) : "", name: s(r.SUP_NAME) };
  }

  async function staffList() {
    const [rows] = await db.query(
      `SELECT SMAN_CODE, SMAN_NAME, SMAN_EMAIL, SMAN_DESIGNATION, SMAN_MOBILE, LOGIN_USER, USER_NAME
         FROM sman_mst
        WHERE COALESCE(SMAN_ACTIVE,'Y') <> 'N'
          AND SMAN_EMAIL IS NOT NULL AND TRIM(SMAN_EMAIL) <> ''
        ORDER BY SMAN_NAME`);
    return rows.map((r) => ({
      SMAN_CODE: s(r.SMAN_CODE), SMAN_NAME: s(r.SMAN_NAME), SMAN_EMAIL: s(r.SMAN_EMAIL),
      SMAN_DESIGNATION: s(r.SMAN_DESIGNATION), SMAN_MOBILE: s(r.SMAN_MOBILE),
      LOGIN_USER: s(r.LOGIN_USER || r.USER_NAME).toLowerCase(),
    }));
  }

  // ── Defaults for the popup ───────────────────────────────────────────────
  router.get("/lpo-email/:lpoNo", async (req, res) => {
    const lpoNo = s(req.params.lpoNo);
    try {
      const [h] = await db.query(
        `SELECT LPO_NO, DATE_FORMAT(LPO_DATE,'%d/%m/%Y') AS LPO_DATE, SUP_CODE, SMAN_CODE, PREPARED_BY,
                MAIL_SMAN_CODE, MAIL_FROM, MAIL_TO, MAIL_CC, MAIL_SUBJECT, MAIL_BODY,
                DATE_FORMAT(MAIL_SENT_ON,'%d/%m/%Y %H:%i') AS MAIL_SENT_ON, MAIL_SENT_BY, MAIL_COUNT
           FROM lpo_net WHERE LPO_NO = ?`, [lpoNo]);
      if (!h.length) return res.status(404).json({ message: `LPO ${lpoNo} not found — save it first.` });
      const lpo = h[0];
      const [sup, staff, comp] = await Promise.all([
        supplierEmail(s(lpo.SUP_CODE)),
        staffList(),
        db.query(`SELECT NAME FROM company LIMIT 1`).then(([r]) => s(r[0]?.NAME)).catch(() => ""),
      ]);
      // Sender: the one used last time, else the logged-in user's staff record,
      // else Prepared By, else the LPO's salesman.
      const me = s(req.user?.username || req.user?.USER_NAME).toLowerCase();
      const pick = [s(lpo.MAIL_SMAN_CODE), staff.find((x) => me && x.LOGIN_USER === me)?.SMAN_CODE,
        s(lpo.PREPARED_BY), s(lpo.SMAN_CODE)].find((c) => c && staff.some((x) => x.SMAN_CODE === c)) || "";
      res.json({
        lpo, company: comp, supName: sup.name, supEmail: sup.email,
        staff, defaultSman: pick,
        smtpReady: !!process.env.SMTP_HOST,
      });
    } catch (e) {
      console.error("lpo-email get", e);
      res.status(500).json({ message: e.sqlMessage || e.message });
    }
  });

  // ── Send ─────────────────────────────────────────────────────────────────
  router.post("/lpo-email/:lpoNo", upload.single("pdf"), async (req, res) => {
    const lpoNo = s(req.params.lpoNo);
    const b = req.body || {};
    try {
      if (!req.file || !req.file.buffer?.length) throw Object.assign(new Error("The LPO PDF did not reach the server."), { status: 400 });
      const to = splitList(b.to);
      const cc = splitList(b.cc);
      const bad = [...to, ...cc].filter((x) => !EMAIL_RE.test(x));
      if (!to.length) throw Object.assign(new Error("Enter the supplier's e-mail address (To)."), { status: 400 });
      if (bad.length) throw Object.assign(new Error(`Not a valid e-mail address: ${bad.join(", ")}`), { status: 400 });
      const subject = s(b.subject).slice(0, 200);
      if (!subject) throw Object.assign(new Error("Enter a subject."), { status: 400 });

      // Sender comes from sman_mst on the server — never trusted from the screen.
      const [st] = await db.query(`SELECT SMAN_CODE, SMAN_NAME, SMAN_EMAIL FROM sman_mst WHERE SMAN_CODE = ?`, [s(b.smanCode)]);
      const sman = st[0];
      if (!sman || !EMAIL_RE.test(s(sman.SMAN_EMAIL))) {
        throw Object.assign(new Error("Select a sender who has an e-mail address in the staff master."), { status: 400 });
      }
      const [h] = await db.query(`SELECT LPO_NO FROM lpo_net WHERE LPO_NO = ?`, [lpoNo]);
      if (!h.length) throw Object.assign(new Error(`LPO ${lpoNo} not found — save it first.`), { status: 404 });

      const smanEmail = s(sman.SMAN_EMAIL);
      const smanName = s(sman.SMAN_NAME) || smanEmail;
      const mailbox = s(process.env.SMTP_FROM || process.env.SMTP_USER);
      const from = process.env.SMTP_SEND_AS === "1" || !mailbox
        ? `"${smanName}" <${smanEmail}>`
        : `"${smanName}" <${mailbox}>`;
      if (b.copyMe === "1" && !cc.includes(smanEmail)) cc.push(smanEmail);

      const text = s(b.body);
      const info = await getTransport().sendMail({
        from,
        replyTo: `"${smanName}" <${smanEmail}>`,   // supplier's reply goes to the staff member
        to: to.join(", "),
        cc: cc.length ? cc.join(", ") : undefined,
        subject,
        text,
        html: text ? `<div style="font-family:Arial,sans-serif;font-size:13px;white-space:pre-wrap">${text
          .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>` : undefined,
        attachments: [{
          filename: s(b.fileName) || `LPO-${lpoNo}.pdf`,
          content: req.file.buffer,
          contentType: "application/pdf",
        }],
      });

      const user = s(req.user?.username || req.user?.USER_NAME || "system").slice(0, 30);
      await db.query(
        `UPDATE lpo_net
            SET MAIL_SMAN_CODE = ?, MAIL_FROM = ?, MAIL_TO = ?, MAIL_CC = ?, MAIL_SUBJECT = ?, MAIL_BODY = ?,
                MAIL_SENT_ON = NOW(), MAIL_SENT_BY = ?, MAIL_COUNT = COALESCE(MAIL_COUNT,0) + 1
          WHERE LPO_NO = ?`,
        [s(sman.SMAN_CODE), smanEmail.slice(0, 100), to.join(", ").slice(0, 300), cc.join(", ").slice(0, 300) || null,
          subject, text || null, user, lpoNo]);

      res.json({ ok: true, messageId: info.messageId, message: `LPO ${lpoNo} e-mailed to ${to.join(", ")}` });
    } catch (e) {
      if (!e.status) console.error("lpo-email send", e);
      // SMTP errors carry e.response, e.g. "535 Authentication unsuccessful"
      res.status(e.status || 500).json({ message: e.response || e.sqlMessage || e.message || "E-mail could not be sent" });
    }
  });

  return router;
};
