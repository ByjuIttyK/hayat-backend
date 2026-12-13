/* lib/mailer.js — one SMTP sender for the whole API, settings in table mail_settings (ID = 1).
   npm install nodemailer          (once, in hayatApi)
   Usage:  const mailer = require("../lib/mailer")(connection);
           await mailer.send({ to, cc, subject, html });          → throws if not configured / refused
           mailer.isReady()                                       → Promise<boolean>                    */
const nodemailer = require("nodemailer");

module.exports = function makeMailer(connection) {
  const q = (sql, p) => new Promise((ok, ko) => connection.query(sql, p, (e, r) => (e ? ko(e) : ok(r))));
  let cache = null, cacheAt = 0;

  async function settings() {
    if (cache && Date.now() - cacheAt < 60000) return cache;
    const [s] = await q("SELECT * FROM mail_settings WHERE ID = 1", []);
    cache = s || null; cacheAt = Date.now();
    return cache;
  }
  const forget = () => { cache = null; };

  async function isReady() {
    const s = await settings();
    return !!(s && s.SMTP_HOST && s.MAIL_FROM);
  }

  async function send({ to, cc, subject, html }) {
    const s = await settings();
    if (!s || !s.SMTP_HOST || !s.MAIL_FROM) throw new Error("Email is not set up — fill in Mail settings (SMTP) first.");
    if (!to || (Array.isArray(to) && !to.length)) throw new Error("No recipient address.");
    const tx = nodemailer.createTransport({
      host: s.SMTP_HOST, port: Number(s.SMTP_PORT) || 587, secure: s.SMTP_SECURE === "Y",
      auth: s.SMTP_USER ? { user: s.SMTP_USER, pass: s.SMTP_PASS || "" } : undefined,
    });
    return tx.sendMail({ from: s.MAIL_FROM, to, cc: cc && cc.length ? cc : undefined, subject, html });
  }

  return { send, isReady, settings, forget };
};
