"use strict";
// OMNIPAY — PAIEMENT INVITÉ (sans compte) : le client d'OMNIMARKET paie un lien de paiement directement par Mobile Money (MTN / Moov / Celtiis).
//   GET  /api/guestpay/:token          -> bénéficiaire (masqué), montant, frais, total
//   POST /api/guestpay/:token/start    {phone, provider, amount?} -> demande de paiement sur le téléphone du client ; renvoie {ref}
//   GET  /api/guestpay/status/:ref     -> {status: pending|paid|failed}
// Le canal technique reste invisible. Le crédit du marchand n'a lieu QUE si le prestataire confirme (statut relu, montant et référence vérifiés) : un seul ordre SQL atomique, jamais de double crédit.
// Frais payés par le client en plus du montant : max(GUEST_FEE_MIN_XOF=50, GUEST_FEE_PCT=2 % du montant). Le marchand reçoit exactement le montant demandé.
const crypto = require("crypto");
const express = require("express");
const { neon } = require("@neondatabase/serverless");
const fp = require("../providers/fedapay.js");
const mw = require("../lib/merchantWebhook.js");

const router = express.Router();
const sql = () => neon(process.env.DATABASE_URL);
const MIN = 100, TOKEN_RE = /^[A-HJ-NP-Z2-9]{10}$/, REF_RE = /^[0-9a-f-]{36}$/i;
const MAX = () => Number(process.env.GUEST_PAY_MAX_XOF || process.env.PAY_MAX_XOF || 500000);
const feeOf = (a) => Math.max(Number(process.env.GUEST_FEE_MIN_XOF) || 50, Math.ceil(a * (Number(process.env.GUEST_FEE_PCT) >= 0 && process.env.GUEST_FEE_PCT !== undefined && process.env.GUEST_FEE_PCT !== "" ? Number(process.env.GUEST_FEE_PCT) : 2) / 100));
const enabled = () => fp.ready() && fp.env() === "live" && String(process.env.GUEST_PAY || "on").toLowerCase() !== "off";
const maskName = (f, l) => [f ? String(f).slice(0, 1).toUpperCase() + "***" : "", l ? String(l).slice(0, 1).toUpperCase() + "." : ""].filter(Boolean).join(" ") || "Commerçant OMNIPAY";
const refOf = (id) => "OMP-R" + String(id).replace(/-/g, "").slice(0, 10).toUpperCase();

let tbl = null;
function ensure() {
  if (!tbl) tbl = (async () => {
    await mw.ensureCols();
    await sql()`CREATE TABLE IF NOT EXISTS guest_payments (ref uuid PRIMARY KEY DEFAULT gen_random_uuid(), token varchar(10) NOT NULL, owner_id uuid NOT NULL, amount integer NOT NULL, fee integer NOT NULL, total integer NOT NULL,
      operator varchar(10) NOT NULL, phone_tail varchar(4), feda_id text, status varchar(10) NOT NULL DEFAULT 'pending', detail varchar(120), created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz)`;
    await sql()`CREATE INDEX IF NOT EXISTS guest_payments_pending ON guest_payments (status, created_at)`;
  })().catch((e) => { tbl = null; throw e; });
  return tbl;
}
const hits = new Map();
const limited = (ip) => { const k = String(ip), now = Date.now(), h = (hits.get(k) || []).filter((t) => now - t < 900000); h.push(now); hits.set(k, h); if (hits.size > 5000) hits.clear(); return h.length > 8; };

router.get("/status/:ref", async (req, res) => {
  try {
    if (!REF_RE.test(req.params.ref)) return res.status(400).json({ error: "Référence invalide." });
    await ensure();
    const r = await settle(req.params.ref);
    const g = (await sql()`SELECT p.return_url FROM guest_payments g JOIN pay_requests p ON p.token = g.token WHERE g.ref = ${req.params.ref}::uuid`)[0];
    res.json({ status: r.status, returnUrl: g && g.return_url || null });
  } catch (e) { console.error("GUEST_ST", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

router.get("/:token", async (req, res) => {
  try {
    await ensure();
    const t = String(req.params.token || "").toUpperCase();
    if (!TOKEN_RE.test(t)) return res.status(400).json({ error: "Lien de paiement invalide." });
    const r = (await sql()`SELECT p.amount, p.note, p.status, p.expires_at, u.first_name, u.last_name FROM pay_requests p JOIN users u ON u.id = p.owner_id WHERE p.token = ${t}`)[0];
    if (!r) return res.status(404).json({ error: "Lien de paiement introuvable." });
    const expired = r.expires_at && new Date(r.expires_at) <= new Date();
    const state = r.status !== "open" ? r.status : expired ? "expired" : "open";
    res.json({ to: maskName(r.first_name, r.last_name), amount: r.amount, note: r.note, state, guest: enabled(), fee: r.amount ? feeOf(r.amount) : null, total: r.amount ? r.amount + feeOf(r.amount) : null, min: MIN, max: MAX() });
  } catch (e) { console.error("GUEST_VIEW", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

router.post("/:token/start", async (req, res) => {
  try {
    if (!enabled()) return res.status(503).json({ error: "Le paiement par Mobile Money n'est pas disponible pour le moment." });
    if (limited(req.ip)) return res.status(429).json({ error: "Trop d'essais. Réessayez dans quelques minutes." });
    await ensure();
    const t = String(req.params.token || "").toUpperCase();
    if (!TOKEN_RE.test(t)) return res.status(400).json({ error: "Lien de paiement invalide." });
    const op = String(req.body?.provider || "").toLowerCase();
    if (!["mtn", "moov", "celtiis"].includes(op)) return res.status(400).json({ error: "Choisissez MTN, Moov ou Celtiis." });
    const digits = String(req.body?.phone || "").replace(/\D/g, ""), num = (digits.startsWith("229") ? digits.slice(3) : digits);
    if (!/^(01)?\d{8}$/.test(num)) return res.status(400).json({ error: "Numéro invalide (8 chiffres)." });
    const q = sql();
    const p = (await q`SELECT amount, owner_id, status, expires_at FROM pay_requests WHERE token = ${t}`)[0];
    if (!p) return res.status(404).json({ error: "Lien de paiement introuvable." });
    if (p.status !== "open" || (p.expires_at && new Date(p.expires_at) <= new Date())) return res.status(409).json({ error: "Cette demande est expirée ou déjà réglée." });
    const amount = p.amount != null ? p.amount : Math.floor(Number(req.body?.amount));
    if (!Number.isFinite(amount) || amount < MIN || amount > MAX()) return res.status(400).json({ error: `Montant entre ${MIN} et ${MAX()} FCFA.` });
    const tail = num.slice(-4), fee = feeOf(amount), total = amount + fee;
    // Double clic : même lien, même numéro, moins de 3 minutes -> on renvoie la tentative en cours (jamais deux demandes).
    const dup = (await q`SELECT ref FROM guest_payments WHERE token = ${t} AND phone_tail = ${tail} AND operator = ${op} AND total = ${total} AND status = 'pending' AND created_at > now() - interval '3 minutes' ORDER BY created_at DESC LIMIT 1`)[0];
    if (dup) return res.json({ ref: dup.ref, total, fee, message: "Validez le paiement sur votre téléphone." });
    const ref = crypto.randomUUID();
    await q`INSERT INTO guest_payments (ref, token, owner_id, amount, fee, total, operator, phone_tail) VALUES (${ref}::uuid, ${t}, ${p.owner_id}::uuid, ${amount}, ${fee}, ${total}, ${op}, ${tail})`;
    const c = await fp.collect({ ref, operator: op, phone: num, amount: total, name: { f: "Client", l: "OMNIMARKET" } });
    if (c.status === "refused" || c.status === "unavailable") {
      await q`UPDATE guest_payments SET status = 'failed', detail = ${String(c.detail || "").slice(0, 120)} WHERE ref = ${ref}::uuid`;
      console.error("GUEST_REFUSED", op, String(c.detail || "").slice(0, 100));
      return res.status(400).json({ error: "La demande a été refusée (numéro, montant ou service indisponible)." });
    }
    if (c.id) await q`UPDATE guest_payments SET feda_id = ${String(c.id)} WHERE ref = ${ref}::uuid`;
    res.json({ ref, total, fee, message: "Validez le paiement sur votre téléphone (code secret)." });
  } catch (e) { console.error("GUEST_START", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

async function settle(ref) {
  const q = sql();
  const g = (await q`SELECT status, feda_id, total, (now() - created_at) > interval '30 minutes' AS old FROM guest_payments WHERE ref = ${ref}::uuid`)[0];
  if (!g) return { status: "unknown" };
  if (g.status !== "pending") return { status: g.status };
  if (!g.feda_id) { if (g.old) { await q`UPDATE guest_payments SET status = 'failed', detail = 'NO_TRANSACTION' WHERE ref = ${ref}::uuid AND status = 'pending'`; return { status: "failed" }; } return { status: "pending" }; }
  let d; try { d = await fp.collectStatus(g.feda_id); } catch (_) { return { status: "pending" }; }
  if (d.status === "failed") { await q`UPDATE guest_payments SET status = 'failed', detail = ${String(d.raw || "").slice(0, 60)} WHERE ref = ${ref}::uuid AND status = 'pending'`; return { status: "failed" }; }
  if (d.status !== "completed") return { status: "pending" };
  // Garde-fous : référence, devise et montant exacts, sinon on ne crédite pas (alerte).
  if (d.reference !== String(ref) || (d.currency && String(d.currency).toUpperCase() !== "XOF") || Number(d.amount) !== Number(g.total)) { console.error("GUEST_MISMATCH", ref); return { status: "pending" }; }
  const rows = await q`
    WITH g AS (UPDATE guest_payments SET status = 'paid', paid_at = now() WHERE ref = ${ref}::uuid AND status = 'pending' AND EXISTS (SELECT 1 FROM wallets w WHERE w.user_id = guest_payments.owner_id) RETURNING token, owner_id, amount, ref, operator),
    r AS (UPDATE pay_requests SET status = CASE WHEN pay_requests.amount IS NULL THEN pay_requests.status ELSE 'paid' END, paid_at = now(), pay_count = pay_count + 1 FROM g WHERE pay_requests.token = g.token RETURNING 1),
    w AS (UPDATE wallets SET balance = balance + g.amount, updated_at = now() FROM g WHERE wallets.user_id = g.owner_id RETURNING wallets.id, wallets.balance, g.amount, g.ref, g.token, g.operator),
    t AS (INSERT INTO transactions (wallet_id, type, amount, balance_after, status, provider, idempotency_key, metadata)
          SELECT w.id, 'transfer_in', w.amount, w.balance, 'completed', 'internal', 'guest-' || w.ref::text, jsonb_build_object('payRequest', w.token, 'guest', true, 'operator', w.operator) FROM w RETURNING id)
    SELECT t.id AS tx_id, (SELECT token FROM g) AS token, (SELECT amount FROM g) AS amount FROM t`;
  if (rows.length) { try { mw.notify(rows[0].token, { amount: rows[0].amount, receiptRef: refOf(rows[0].tx_id) }); } catch (_) {} return { status: "paid" }; }
  const now = (await q`SELECT status FROM guest_payments WHERE ref = ${ref}::uuid`)[0];
  return { status: now ? now.status : "pending" };
}

// Filet : si le client ferme la page, on règle quand même les paiements en attente (toutes les 60 s).
let timer = null;
async function tick() {
  await ensure();
  const rows = await sql()`SELECT ref FROM guest_payments WHERE status = 'pending' AND created_at > now() - interval '3 days' ORDER BY created_at LIMIT 40`;
  for (const r of rows) { try { await settle(r.ref); } catch (e) { console.error("GUEST_TICK", e.message); } }
}
function start() { if (timer || !process.env.DATABASE_URL || !fp.ready() || String(process.env.GUEST_PAY || "on").toLowerCase() === "off") return; timer = setInterval(() => { tick().catch((e) => console.error("GUEST_WATCH", e.message)); }, 60000); if (timer.unref) timer.unref(); console.log("[GUESTPAY] suivi des paiements invités actif (toutes les 60 s)"); }
start();
module.exports = router;
