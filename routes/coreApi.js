"use strict";
// OMNIPAY — API v1 (clés API pour les commerçants et partenaires). AJOUT SEUL : aucun solde n'est modifié ici.
// Sécurité volontaire : une clé API peut LIRE le solde et l'historique et CRÉER des demandes de paiement (le client paie lui-même).
// Une clé ne peut PAS envoyer d'argent, ni retirer, ni changer de réglage. La clé complète n'est montrée qu'une fois ;
// seule son empreinte SHA-256 est conservée. Création/révocation de clé : connexion + code de confirmation (OTP).
const crypto = require("crypto");
const express = require("express");
const { neon } = require("@neondatabase/serverless");
const { requireAuth } = require("../authMiddleware");

const router = express.Router();
const sql = () => neon(process.env.DATABASE_URL);
const MAX_KEYS = 5, MIN = 100;
const MAX = () => Number(process.env.PAY_MAX_XOF || 1000000);
const RATE = Number(process.env.API_V1_RATE_PER_MIN || 60);
const B62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const TOKEN_RE = /^[A-HJ-NP-Z2-9]{10}$/;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const clean = (v, n) => String(v == null ? "" : v).replace(/[<>]/g, "").trim().slice(0, n);
const refOf = (id) => "OMP-R" + String(id).replace(/-/g, "").slice(0, 10).toUpperCase();
const newKey = () => "opk_live_" + Array.from(crypto.randomBytes(40), (b) => B62[b % 62]).join("");
const newToken = () => Array.from(crypto.randomBytes(10), (b) => ALPHA[b % ALPHA.length]).join("");
const mw = require("../lib/merchantWebhook.js");
const ac = require("../lib/apiContracts.js");
const KEY_RE = /^opk_live_[A-Za-z0-9]{40}$/;

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    const q = sql();
    await q`CREATE TABLE IF NOT EXISTS api_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, name varchar(40) NOT NULL,
      prefix varchar(16) NOT NULL, last4 varchar(4) NOT NULL, key_hash varchar(64) NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz, revoked_at timestamptz)`;
    // même définition que routes/payRequests.js : sans effet si la table existe déjà
    await q`CREATE TABLE IF NOT EXISTS pay_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token varchar(10) NOT NULL UNIQUE, owner_id uuid NOT NULL,
      amount integer, note varchar(60), status varchar(12) NOT NULL DEFAULT 'open', expires_at timestamptz,
      paid_by uuid, paid_at timestamptz, pay_count integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now())`;
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// ---- gestion des clés (connexion client) ----
router.post("/keys", requireAuth, async (req, res) => {
  try {
    await ensure();
    const name = clean(req.body?.name, 40);
    if (name.length < 2) return res.status(400).json({ error: "Donnez un nom à la clé (2 caractères minimum)." });
    const q = sql();
    const n = (await q`SELECT count(*)::int AS n FROM api_keys WHERE user_id = ${req.user.userId}::uuid AND revoked_at IS NULL`)[0].n;
    if (n >= MAX_KEYS) return res.status(429).json({ error: `Maximum ${MAX_KEYS} clés actives. Révoquez-en une.` });
    const key = newKey();
    const r = await q`INSERT INTO api_keys (user_id, name, prefix, last4, key_hash)
      VALUES (${req.user.userId}::uuid, ${name}, ${key.slice(0, 12)}, ${key.slice(-4)}, ${sha(key)}) RETURNING id, created_at`;
    res.status(201).json({ id: r[0].id, name, key, createdAt: r[0].created_at,
      warning: "Copiez cette clé maintenant : elle ne sera plus jamais affichée en entier." });
  } catch (e) { console.error("API_KEY_NEW", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

router.get("/keys", requireAuth, async (req, res) => {
  try {
    await ensure();
    const rows = await sql()`SELECT id, name, prefix, last4, created_at, last_used_at, revoked_at FROM api_keys
      WHERE user_id = ${req.user.userId}::uuid ORDER BY created_at DESC LIMIT 20`;
    res.json({ keys: rows.map((k) => ({ id: k.id, name: k.name, hint: `${k.prefix}…${k.last4}`, createdAt: k.created_at, lastUsedAt: k.last_used_at, revoked: !!k.revoked_at })) });
  } catch (e) { console.error("API_KEY_LIST", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

router.delete("/keys/:id", requireAuth, async (req, res) => {
  try {
    await ensure();
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide." });
    const r = await sql()`UPDATE api_keys SET revoked_at = now() WHERE id = ${req.params.id}::uuid AND user_id = ${req.user.userId}::uuid AND revoked_at IS NULL RETURNING id`;
    if (!r.length) return res.status(404).json({ error: "Clé introuvable ou déjà révoquée." });
    res.json({ ok: true });
  } catch (e) { console.error("API_KEY_DEL", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

// ---- contrat d'accès (la clé ne marche qu'après validation par l'administrateur) ----
router.post("/contract", requireAuth, async (req, res) => {
  try {
    await ac.ensure();
    const b = req.body || {}, company = clean(b.company, 120), ifu = clean(b.ifu, 40), contact = clean(b.contactName, 120), phone = clean(b.phone, 30), site = clean(b.site, 200);
    if (company.length < 2 || contact.length < 2 || phone.length < 8) return res.status(400).json({ error: "Indiquez l'entreprise, le responsable et un téléphone." });
    if (b.accept !== true) return res.status(400).json({ error: "Vous devez accepter les conditions du contrat." });
    const fd = await require("../lib/firstDepositGate.js").status(String(req.user.userId));
    if (!fd.unlocked) return res.status(403).json({ firstDepositRequired: true, min: fd.min, error: `Faites d'abord votre premier dépôt (minimum ${fd.min} FCFA) : il active votre compte et prouve votre identité.` });
    const ex = await ac.get(req.user.userId);
    if (ex && ex.status === "approved") return res.status(409).json({ error: "Contrat déjà validé." });
    if (ex && ex.status === "suspended") return res.status(403).json({ error: "Contrat suspendu. Contactez OMNIPAY." });
    await sql()`INSERT INTO api_contracts (user_id, company, ifu, contact_name, phone, site, status)
      VALUES (${req.user.userId}::uuid, ${company}, ${ifu || null}, ${contact}, ${phone}, ${site || null}, 'pending')
      ON CONFLICT (user_id) DO UPDATE SET company = EXCLUDED.company, ifu = EXCLUDED.ifu, contact_name = EXCLUDED.contact_name,
        phone = EXCLUDED.phone, site = EXCLUDED.site, status = 'pending', note = NULL, accepted_at = now(), updated_at = now()`;
    res.status(201).json({ status: "pending", message: "Contrat reçu. Vos clés fonctionneront dès que OMNIPAY l'aura validé." });
  } catch (e) { console.error("API_CONTRACT", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});
router.get("/contract", requireAuth, async (req, res) => {
  try {
    const c = await ac.get(req.user.userId);
    if (!c) return res.json({ status: "none" });
    res.json({ status: c.status, company: c.company, dayCapXof: ac.capOf(c), note: c.note || null, validatedAt: c.validated_at });
  } catch (e) { console.error("API_CONTRACT_GET", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});


// ---- tableau de bord marchand (connexion client, lecture seule) ----
router.get("/dashboard", requireAuth, async (req, res) => {
  try {
    await mw.ensureCols();
    const q = sql(), uid = req.user.userId;
    let g = [];
    try {
      g = await q`SELECT g.ref::text AS id, g.amount, g.operator AS channel, g.paid_at AS at, g.token, p.reference, p.note
        FROM guest_payments g LEFT JOIN pay_requests p ON p.token = g.token
        WHERE g.owner_id = ${uid}::uuid AND g.status = 'paid' AND g.paid_at > now() - interval '90 days' ORDER BY g.paid_at DESC LIMIT 300`;
    } catch (e) { /* table absente : aucun paiement invité */ }
    const w = await q`SELECT id::text AS id, amount, paid_at AS at, token, reference, note FROM pay_requests
      WHERE owner_id = ${uid}::uuid AND status = 'paid' AND paid_by IS NOT NULL AND amount IS NOT NULL AND paid_at > now() - interval '90 days' ORDER BY paid_at DESC LIMIT 300`;
    const pend = (await q`SELECT count(*)::int AS n, COALESCE(sum(amount),0)::bigint AS s FROM pay_requests WHERE owner_id = ${uid}::uuid AND status = 'open' AND amount IS NOT NULL AND (expires_at IS NULL OR expires_at > now())`)[0];
    const bal = (await q`SELECT balance FROM wallets WHERE user_id = ${uid}::uuid`)[0];
    const list = g.map((x) => ({ id: x.id, amount: Number(x.amount), channel: String(x.channel || "").toLowerCase(), at: x.at, reference: x.reference || null, note: x.note || null, status: "paid" }))
      .concat(w.map((x) => ({ id: x.id, amount: Number(x.amount), channel: "omnipay", at: x.at, reference: x.reference || null, note: x.note || null, status: "paid" })))
      .sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 300);
    const now = new Date(), d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()), m0 = new Date(now.getFullYear(), now.getMonth(), 1);
    const sum = (f) => list.filter(f).reduce((t, x) => t + x.amount, 0), cnt = (f) => list.filter(f).length;
    const days = [];
    for (let i = 6; i >= 0; i--) { const a = new Date(d0.getTime() - i * 864e5), b = new Date(a.getTime() + 864e5); days.push({ date: a.toISOString().slice(0, 10), amount: sum((x) => new Date(x.at) >= a && new Date(x.at) < b) }); }
    res.json({ balance: bal ? Number(bal.balance) : 0, today: { amount: sum((x) => new Date(x.at) >= d0), count: cnt((x) => new Date(x.at) >= d0) },
      month: { amount: sum((x) => new Date(x.at) >= m0), count: cnt((x) => new Date(x.at) >= m0) }, pending: { count: pend.n, amount: Number(pend.s) }, days, payments: list.slice(0, 100) });
  } catch (e) { console.error("API_DASH", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

// ---- authentification par clé API ----
const hits = new Map();
function limited(id) {
  const m = Math.floor(Date.now() / 60000), h = hits.get(id);
  if (!h || h.m !== m) { hits.set(id, { m, n: 1 }); if (hits.size > 5000) hits.clear(); return false; }
  return ++h.n > RATE;
}
async function keyAuth(req, res, next) {
  try {
    const raw = String(req.headers["x-api-key"] || (/^Bearer (.+)$/i.exec(req.headers.authorization || "") || [])[1] || "").trim();
    if (!KEY_RE.test(raw)) return res.status(401).json({ error: "Clé API manquante ou invalide.", code: "invalid_key" });
    await ensure();
    const r = await sql()`SELECT id, user_id FROM api_keys WHERE key_hash = ${sha(raw)} AND revoked_at IS NULL`;
    if (!r.length) return res.status(401).json({ error: "Clé API manquante ou invalide.", code: "invalid_key" });
    if (limited(r[0].id)) return res.status(429).json({ error: `Limite : ${RATE} requêtes par minute.`, code: "rate_limited" });
    const ct = await ac.get(r[0].user_id);
    if (!ct || ct.status !== "approved") {
      const code = !ct ? "contract_required" : ct.status === "pending" ? "contract_pending" : "contract_" + ct.status;
      const msg = { contract_required: "Signez d'abord le contrat API dans l'application.", contract_pending: "Contrat en cours de validation par OMNIPAY." }[code] || "Accès API non autorisé par OMNIPAY.";
      return res.status(403).json({ error: msg, code });
    }
    req.apiUser = r[0].user_id; req.apiKeyHash = sha(raw); req.apiCap = ac.capOf(ct);
    sql()`UPDATE api_keys SET last_used_at = now() WHERE id = ${r[0].id}::uuid AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`.catch(() => {});
    next();
  } catch (e) { console.error("API_V1_AUTH", e.message); res.status(500).json({ error: "Erreur serveur." }); }
}

router.get("/", (req, res) => res.json({ name: "OMNIPAY API", version: "v1", currency: "XOF", auth: "Authorization: Bearer opk_live_…  (ou en-tête x-api-key)",
  endpoints: ["GET /api/v1/balance", "GET /api/v1/transactions?limit=20", "POST /api/v1/payment-requests {amount,note,hours,reference,callbackUrl,returnUrl}", "GET /api/v1/payment-requests/:token"],
  limits: { requestsPerMinute: RATE, minAmount: MIN, maxAmount: MAX() }, note: "Une clé ne peut pas envoyer ni retirer de l'argent." }));

router.get("/balance", keyAuth, async (req, res) => {
  try {
    const w = (await sql()`SELECT balance, currency, updated_at FROM wallets WHERE user_id = ${req.apiUser}::uuid`)[0];
    if (!w) return res.status(404).json({ error: "Portefeuille introuvable." });
    res.json({ currency: w.currency || "XOF", balance: Number(w.balance), updatedAt: w.updated_at });
  } catch (e) { console.error("API_V1_BAL", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

router.get("/transactions", keyAuth, async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, Math.floor(Number(req.query.limit)) || 20));
    const before = req.query.before && !isNaN(Date.parse(req.query.before)) ? new Date(req.query.before).toISOString() : null;
    const rows = await sql()`SELECT t.id, t.type, t.amount, t.status, t.provider, t.created_at FROM transactions t
      JOIN wallets w ON w.id = t.wallet_id WHERE w.user_id = ${req.apiUser}::uuid AND (${before}::timestamptz IS NULL OR t.created_at < ${before}::timestamptz)
      ORDER BY t.created_at DESC LIMIT ${limit}`;
    res.json({ transactions: rows.map((t) => ({ id: t.id, reference: refOf(t.id), type: t.type, amount: Number(t.amount), status: t.status, provider: t.provider, createdAt: t.created_at })),
      next: rows.length === limit ? rows[rows.length - 1].created_at : null });
  } catch (e) { console.error("API_V1_TX", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

router.post("/payment-requests", keyAuth, async (req, res) => {
  try {
    await mw.ensureCols();
    const raw = req.body?.amount;
    const amount = raw == null || raw === "" ? null : Math.floor(Number(raw));
    if (amount !== null && (!Number.isFinite(amount) || amount < MIN || amount > MAX())) return res.status(400).json({ error: `Montant entre ${MIN} et ${MAX()} FCFA.` });
    const hours = Math.min(168, Math.max(1, Math.floor(Number(req.body?.hours)) || 24));
    const note = clean(req.body?.note, 60) || null;
    const reference = clean(req.body?.reference, 60) || null;
    const callbackUrl = req.body?.callbackUrl ? mw.safeUrl(req.body.callbackUrl) : null;
    if (req.body?.callbackUrl && !callbackUrl) return res.status(400).json({ error: "callbackUrl doit être une adresse https publique." });
    const returnUrl = req.body?.returnUrl ? mw.safeUrl(req.body.returnUrl) : null;
    if (req.body?.returnUrl && !returnUrl) return res.status(400).json({ error: "returnUrl doit être une adresse https publique." });
    const q = sql(), base = (process.env.PUBLIC_BASE_URL || "https://www.omnipay-bj.com").replace(/\/$/, "");
    // Même référence (n° de commande) = même demande : jamais de doublon si OMNIMARKET relance l'appel.
    if (reference) {
      const ex = (await q`SELECT token, amount, note, expires_at, status FROM pay_requests WHERE owner_id = ${req.apiUser}::uuid AND reference = ${reference}`)[0];
      if (ex) return res.status(200).json({ token: ex.token, reference, amount: ex.amount, note: ex.note, status: ex.status, expiresAt: ex.expires_at, link: `${base}/pay.html?t=${ex.token}`, existing: true });
    }
    const used = Number((await q`SELECT COALESCE(SUM(COALESCE(amount, ${MAX()})),0)::bigint AS s FROM pay_requests WHERE owner_id = ${req.apiUser}::uuid AND created_at >= date_trunc('day', now())`)[0].s);
    if (used + (amount == null ? MAX() : amount) > req.apiCap) return res.status(429).json({ error: `Plafond journalier de ${req.apiCap} FCFA atteint pour votre contrat.`, code: "daily_cap" });
    const open = (await q`SELECT count(*)::int AS n FROM pay_requests WHERE owner_id = ${req.apiUser}::uuid AND status = 'open' AND (expires_at IS NULL OR expires_at > now())`)[0].n;
    if (open >= 30) return res.status(429).json({ error: "Trop de demandes ouvertes (30)." });
    for (let i = 0; i < 5; i++) {
      const token = newToken();
      const r = await q`INSERT INTO pay_requests (token, owner_id, amount, note, expires_at, reference, callback_url, return_url, webhook_key)
        VALUES (${token}, ${req.apiUser}::uuid, ${amount}, ${note}, ${new Date(Date.now() + hours * 3600e3).toISOString()}::timestamptz, ${reference}, ${callbackUrl}, ${returnUrl}, ${callbackUrl ? req.apiKeyHash : null})
        ON CONFLICT DO NOTHING RETURNING token, expires_at`;
      if (r.length) return res.status(201).json({ token: r[0].token, reference, amount, note, expiresAt: r[0].expires_at, link: `${base}/pay.html?t=${r[0].token}` });
    }
    res.status(500).json({ error: "Erreur serveur." });
  } catch (e) { console.error("API_V1_PR", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

router.get("/payment-requests/:token", keyAuth, async (req, res) => {
  try {
    if (!TOKEN_RE.test(req.params.token)) return res.status(400).json({ error: "Jeton invalide." });
    await mw.ensureCols();
    const r = (await sql()`SELECT token, reference, webhook_status, amount, note, status, expires_at, paid_at, pay_count,
      (status = 'open' AND expires_at IS NOT NULL AND expires_at <= now()) AS expired
      FROM pay_requests WHERE token = ${req.params.token} AND owner_id = ${req.apiUser}::uuid`)[0];
    if (!r) return res.status(404).json({ error: "Demande introuvable." });
    res.json({ token: r.token, reference: r.reference, webhookStatus: r.webhook_status, amount: r.amount, note: r.note, status: r.expired ? "expired" : r.status, expiresAt: r.expires_at, paidAt: r.paid_at, payCount: r.pay_count });
  } catch (e) { console.error("API_V1_PRG", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});

module.exports = router;
