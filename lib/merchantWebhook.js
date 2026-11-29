"use strict";
// OMNIPAY — webhook marchand (OMNIMARKET et autres sites). Le site marchand donne callbackUrl à la création de la demande de paiement ;
// quand le client a payé, OMNIPAY envoie un POST JSON signé. Le webhook n'est qu'un SIGNAL : le site doit relire GET /api/v1/payment-requests/:token avant de livrer.
// Signature : en-tête X-Omnipay-Signature = HMAC-SHA256(clé = SHA-256 de la clé API opk_live_…, message = `${timestamp}.${corps}`), en hexadécimal ; X-Omnipay-Timestamp en secondes.
const crypto = require("crypto");
const { neon } = require("@neondatabase/serverless");
const sql = () => neon(process.env.DATABASE_URL);

let cols = null;
function ensureCols() {
  if (!cols) cols = (async () => {
    const q = sql();
    await q`ALTER TABLE pay_requests ADD COLUMN IF NOT EXISTS reference varchar(60)`;
    await q`ALTER TABLE pay_requests ADD COLUMN IF NOT EXISTS callback_url varchar(300)`;
    await q`ALTER TABLE pay_requests ADD COLUMN IF NOT EXISTS return_url varchar(300)`;
    await q`ALTER TABLE pay_requests ADD COLUMN IF NOT EXISTS webhook_key varchar(64)`;
    await q`ALTER TABLE pay_requests ADD COLUMN IF NOT EXISTS webhook_status varchar(12)`;
    await q`CREATE UNIQUE INDEX IF NOT EXISTS pay_requests_owner_ref ON pay_requests (owner_id, reference) WHERE reference IS NOT NULL`;
  })().catch((e) => { cols = null; throw e; });
  return cols;
}
// https uniquement, jamais d'adresse interne (anti-SSRF).
function safeUrl(u) {
  try {
    const x = new URL(String(u || "")); if (x.protocol !== "https:" || x.username || x.password) return null;
    const h = x.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^[\d.]+$/.test(h) || h.includes(":") || !h.includes(".")) return null;
    return x.toString().slice(0, 300);
  } catch (_) { return null; }
}
const sign = (keyHash, ts, body) => crypto.createHmac("sha256", keyHash).update(`${ts}.${body}`).digest("hex");

async function deliver(token, extra) {
  await ensureCols();
  const [r] = await sql()`SELECT token, reference, amount, callback_url, webhook_key, paid_at FROM pay_requests WHERE token = ${token}`;
  if (!r || !r.callback_url || !r.webhook_key) return;
  const body = JSON.stringify({ event: "payment.completed", token: r.token, reference: r.reference, amount: Number((extra && extra.amount) || r.amount), currency: "XOF", paidAt: r.paid_at, receiptRef: extra && extra.receiptRef || null });
  for (let i = 0; i < 4; i++) {
    try {
      const ts = Math.floor(Date.now() / 1000), ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 10000);
      const res = await fetch(r.callback_url, { method: "POST", redirect: "manual", signal: ctl.signal, headers: { "content-type": "application/json", "x-omnipay-timestamp": String(ts), "x-omnipay-signature": sign(r.webhook_key, ts, body) }, body });
      clearTimeout(to);
      if (res.status >= 200 && res.status < 300) { await sql()`UPDATE pay_requests SET webhook_status = 'delivered' WHERE token = ${token}`; return; }
    } catch (_) {}
    await new Promise((ok) => setTimeout(ok, [5000, 30000, 120000][i] || 1));
  }
  await sql()`UPDATE pay_requests SET webhook_status = 'failed' WHERE token = ${token}`.catch(() => {});
}
// Appel « tire et oublie » : ne bloque jamais le paiement.
const notify = (token, extra) => { deliver(token, extra).catch((e) => console.error("MERCHANT_WEBHOOK", e.message)); };
module.exports = { ensureCols, safeUrl, notify, sign };
