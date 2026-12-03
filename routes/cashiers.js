"use strict";
// Caissiers : un commerçant autorise des employés (par e-mail de leur compte OMNIPAY) à encaisser en son nom.
// Le caissier crée des demandes de paiement (lien/QR) pour le commerçant ; il ne voit NI solde, NI retraits, NI historique complet.
//   POST /api/cashiers {email,label}        (commerçant) ajoute un caissier
//   GET  /api/cashiers                      (commerçant) liste
//   DELETE /api/cashiers/:id                (commerçant) retire
//   GET  /api/cashiers/me                   (caissier)   commerces où je suis caissier
//   POST /api/cashiers/charge {ownerId,amount,reference}  (caissier) crée le lien de paiement
//   GET  /api/cashiers/recent?ownerId=      (caissier)   mes 15 derniers encaissements demandés
const crypto = require("crypto");
const express = require("express");
const { neon } = require("@neondatabase/serverless");
const { requireAuth } = require("../authMiddleware");
const mw = require("../lib/merchantWebhook.js");
const router = express.Router();
const sql = () => neon(process.env.DATABASE_URL);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newToken = () => Array.from(crypto.randomBytes(10), (b) => ALPHA[b % ALPHA.length]).join("");
const clean = (v, n) => String(v == null ? "" : v).replace(/[<>]/g, "").trim().slice(0, n);
const DAY_MAX = () => Number(process.env.CASHIER_DAY_MAX_XOF || 300000);
const ONE_MAX = () => Number(process.env.GUEST_PAY_MAX_XOF || 500000);

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    const q = sql();
    await q`CREATE TABLE IF NOT EXISTS business_cashiers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL, cashier_id uuid NOT NULL, label varchar(60),
      active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (owner_id, cashier_id))`;
    await q`ALTER TABLE pay_requests ADD COLUMN IF NOT EXISTS created_by uuid`;
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
const uid = (req) => req.user && req.user.userId;
const fail = (res, tag, e) => { console.error(tag, e.message); res.status(500).json({ error: "Erreur serveur." }); };

router.post("/", requireAuth, async (req, res) => {
  try {
    await ensure(); await mw.ensureCols();
    const email = clean(req.body && req.body.email, 120).toLowerCase(), label = clean(req.body && req.body.label, 60);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "E-mail invalide." });
    const q = sql(), u = (await q`SELECT id FROM users WHERE lower(email) = ${email}`)[0];
    if (!u) return res.status(404).json({ error: "Aucun compte OMNIPAY avec cet e-mail. Votre caissier doit d'abord créer son compte." });
    if (String(u.id) === String(uid(req))) return res.status(400).json({ error: "Vous ne pouvez pas être votre propre caissier." });
    const n = (await q`SELECT count(*)::int AS n FROM business_cashiers WHERE owner_id = ${uid(req)}::uuid AND active`)[0].n;
    if (n >= 10) return res.status(429).json({ error: "10 caissiers maximum." });
    await q`INSERT INTO business_cashiers (owner_id, cashier_id, label) VALUES (${uid(req)}::uuid, ${u.id}::uuid, ${label || null})
      ON CONFLICT (owner_id, cashier_id) DO UPDATE SET active = true, label = COALESCE(EXCLUDED.label, business_cashiers.label)`;
    res.status(201).json({ ok: true });
  } catch (e) { fail(res, "CASHIER_ADD", e); }
});
router.get("/", requireAuth, async (req, res) => {
  try {
    await ensure();
    const rows = await sql()`SELECT c.id, c.label, c.created_at, u.email, u.first_name FROM business_cashiers c JOIN users u ON u.id = c.cashier_id
      WHERE c.owner_id = ${uid(req)}::uuid AND c.active ORDER BY c.created_at DESC`;
    res.json({ cashiers: rows, dayMax: DAY_MAX() });
  } catch (e) { fail(res, "CASHIER_LIST", e); }
});
router.delete("/:id", requireAuth, async (req, res) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide." });
    await ensure();
    await sql()`UPDATE business_cashiers SET active = false WHERE id = ${req.params.id}::uuid AND owner_id = ${uid(req)}::uuid`;
    res.json({ ok: true });
  } catch (e) { fail(res, "CASHIER_DEL", e); }
});
router.get("/me", requireAuth, async (req, res) => {
  try {
    await ensure();
    const rows = await sql()`SELECT c.owner_id AS "ownerId", COALESCE(NULLIF(c.label, ''), u.first_name, 'Commerce') AS name
      FROM business_cashiers c JOIN users u ON u.id = c.owner_id WHERE c.cashier_id = ${uid(req)}::uuid AND c.active`;
    res.json({ owners: rows, dayMax: DAY_MAX() });
  } catch (e) { fail(res, "CASHIER_ME", e); }
});
async function isCashier(owner, me) {
  return (await sql()`SELECT 1 FROM business_cashiers WHERE owner_id = ${owner}::uuid AND cashier_id = ${me}::uuid AND active`).length > 0;
}
router.post("/charge", requireAuth, async (req, res) => {
  try {
    await ensure(); await mw.ensureCols();
    const b = req.body || {}, owner = String(b.ownerId || ""), amount = Math.floor(Number(b.amount)), reference = clean(b.reference, 60) || null;
    if (!UUID.test(owner) || !(await isCashier(owner, uid(req)))) return res.status(403).json({ error: "Vous n'êtes pas caissier de ce commerce." });
    if (!Number.isFinite(amount) || amount < 100 || amount > ONE_MAX()) return res.status(400).json({ error: `Montant entre 100 et ${ONE_MAX()} FCFA.` });
    const q = sql(), base = (process.env.PUBLIC_BASE_URL || "https://www.omnipay-bj.com").replace(/\/$/, "");
    const used = Number((await q`SELECT COALESCE(SUM(amount),0)::bigint AS s FROM pay_requests WHERE created_by = ${uid(req)}::uuid AND owner_id = ${owner}::uuid AND created_at >= date_trunc('day', now())`)[0].s);
    if (used + amount > DAY_MAX()) return res.status(429).json({ error: `Plafond journalier du caissier atteint (${DAY_MAX()} FCFA).` });
    if (reference) {
      const ex = (await q`SELECT token FROM pay_requests WHERE owner_id = ${owner}::uuid AND reference = ${reference}`)[0];
      if (ex) return res.json({ token: ex.token, link: `${base}/pay.html?t=${ex.token}`, existing: true, amount });
    }
    for (let i = 0; i < 5; i++) {
      const token = newToken();
      const r = await q`INSERT INTO pay_requests (token, owner_id, amount, note, expires_at, reference, created_by)
        VALUES (${token}, ${owner}::uuid, ${amount}, 'Caisse', ${new Date(Date.now() + 2 * 3600e3).toISOString()}::timestamptz, ${reference}, ${uid(req)}::uuid)
        ON CONFLICT DO NOTHING RETURNING token`;
      if (r.length) return res.status(201).json({ token: r[0].token, link: `${base}/pay.html?t=${r[0].token}`, amount });
    }
    res.status(500).json({ error: "Erreur serveur." });
  } catch (e) { fail(res, "CASHIER_CHARGE", e); }
});
router.get("/recent", requireAuth, async (req, res) => {
  try {
    await ensure();
    const owner = String(req.query.ownerId || "");
    if (!UUID.test(owner) || !(await isCashier(owner, uid(req)))) return res.status(403).json({ error: "Accès refusé." });
    const rows = await sql()`SELECT token, amount, reference, status, created_at, paid_at FROM pay_requests
      WHERE created_by = ${uid(req)}::uuid AND owner_id = ${owner}::uuid ORDER BY created_at DESC LIMIT 15`;
    res.json({ items: rows });
  } catch (e) { fail(res, "CASHIER_RECENT", e); }
});
module.exports = router;
