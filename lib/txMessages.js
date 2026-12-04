"use strict";
// Messages clients après une opération (reçu e-mail avec logo et insigne OM + SMS court), envoyés par Brevo.
// Jamais bloquant : une erreur d'envoi ne touche pas l'opération. Un seul message par opération et par type (table tx_messages).
// Réglages : TX_EMAIL=off coupe l'e-mail ; TX_SMS=off coupe le SMS (par défaut : actifs si Brevo est configuré).
const { neon } = require("@neondatabase/serverless");
const { sendMail } = require("./mailer");

const sql = () => neon(process.env.DATABASE_URL);
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const on = (k) => !["off", "false", "0", "no"].includes(String(process.env[k] || "on").toLowerCase());
const F = (n) => Math.round(Number(n) || 0).toLocaleString("fr-FR").replace(/[  ]/g, " ") + " F";
const base = () => String(process.env.PUBLIC_BASE_URL || "https://www.omnipay-bj.com").replace(/\/+$/, "");
const OP = { mtn: "MTN", moov: "Moov", celtiis: "Celtiis" };
const KINDS = {
  deposit: { title: "Dépôt reçu", sms: (a, b) => `OMNIPAY : dépôt de ${a} reçu. Solde : ${b}.`, color: "#12372a" },
  withdrawal_ok: { title: "Retrait effectué", sms: (a, b) => `OMNIPAY : retrait de ${a} effectué. Solde : ${b}.`, color: "#12372a" },
  withdrawal_failed: { title: "Retrait non abouti", sms: (a, b) => `OMNIPAY : retrait de ${a} non abouti. Vos fonds sont remis sur votre solde (${b}).`, color: "#8a6414" },
};

function receiptHtml(k, d) {
  const row = (l, v) => v ? `<tr><td style="padding:8px 0;color:#55605a;font-size:13px">${esc(l)}</td><td style="padding:8px 0;text-align:right;font-weight:600;font-size:14px">${esc(v)}</td></tr>` : "";
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:auto;background:#fbfaf6;padding:20px;color:#17221d">
<div style="text-align:center;padding-bottom:12px"><img src="${base()}/logo-mail.png" alt="OMNIPAY" height="44" style="height:44px"></div>
<div style="background:#fff;border:1px solid #e3dfd2;border-radius:16px;padding:22px">
<div style="margin-bottom:6px"><span style="display:inline-block;background:#12372a;color:#e8c068;font-weight:700;font-size:12px;padding:4px 10px;border-radius:99px">OM ${esc(d.omId || "")}</span></div>
<h2 style="margin:8px 0 2px;font-size:20px;color:${k.color}">${esc(k.title)}</h2>
<div style="font-size:30px;font-weight:700;margin:6px 0 14px">${esc(F(d.amount))}</div>
<table style="width:100%;border-collapse:collapse;border-top:1px solid #eeeadc">${row("Opérateur", d.operator)}${row("Référence", d.ref)}${row("Date", d.date)}${row("Nouveau solde", F(d.balance))}</table>
</div>
<p style="color:#55605a;font-size:12px;text-align:center;margin:14px 0 0">Ce message est un reçu automatique OMNIPAY. Ne partagez jamais vos codes.</p></div>`;
}

async function send(txId, kindKey) {
  try {
    if (!process.env.DATABASE_URL || !KINDS[kindKey]) return;
    const q = sql(), k = KINDS[kindKey];
    await q`CREATE TABLE IF NOT EXISTS tx_messages (tx_id uuid NOT NULL, kind varchar(24) NOT NULL, sent_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tx_id, kind))`;
    const first = await q`INSERT INTO tx_messages (tx_id, kind) VALUES (${txId}::uuid, ${kindKey}) ON CONFLICT DO NOTHING RETURNING tx_id`;
    if (!first.length) return; // déjà envoyé
    const [t] = await q`SELECT t.amount::float AS amount, t.provider_ref AS ref, t.created_at, coalesce(t.metadata->>'provider','') AS op, w.balance::float AS balance, u.email, u.phone, coalesce(u.first_name,'') AS fn
      FROM transactions t JOIN wallets w ON w.id = t.wallet_id JOIN users u ON u.id = w.user_id WHERE t.id = ${txId}::uuid`;
    if (!t) return;
    let omId = ""; try { const r = await q`SELECT a.code FROM account_ids a JOIN wallets w ON w.user_id = a.user_id JOIN transactions t ON t.wallet_id = w.id WHERE t.id = ${txId}::uuid LIMIT 1`; omId = r.length ? r[0].code : ""; } catch (_) { /* table absente */ }
    const d = { amount: t.amount, balance: t.balance, ref: String(t.ref || "").slice(0, 8).toUpperCase(), operator: OP[t.op] || "", omId, date: new Date(t.created_at).toLocaleString("fr-FR", { timeZone: "Africa/Porto-Novo", dateStyle: "short", timeStyle: "short" }) };
    if (on("TX_EMAIL") && t.email) await sendMail(t.email, `OMNIPAY : ${k.title} (${F(d.amount)})`, receiptHtml(k, d));
    if (on("TX_SMS")) {
      const otp = require("../routes/otp");
      const tel = otp._smsOn() ? otp._e164(t.phone || "") : null;
      if (tel) await otp._sendSms(tel, k.sms(F(d.amount), F(d.balance)) + (omId ? ` ID ${omId}.` : "")).catch((e) => console.error("TX_SMS", e.message));
    }
  } catch (e) { console.error("TX_MESSAGE", e.message); }
}

const depositByRef = async (ref) => { try { const r = await sql()`SELECT id FROM transactions WHERE provider_ref = ${ref} AND type = 'deposit' AND status = 'completed' LIMIT 1`; if (r.length) await send(r[0].id, "deposit"); } catch (e) { console.error("TX_MESSAGE", e.message); } };
module.exports = { send, depositByRef };
