"use strict";
// OMNIPAY — PLATEFORME DÉVELOPPEUR : encaissement DIRECT AU COMMERÇANT.
// Le commerçant connecte SON compte FedaPay (clé secrète chiffrée ici). OMNIPAY crée la transaction chez FedaPay avec cette clé : l'argent va du client
// au compte FedaPay du commerçant. OMNIPAY ne crédite AUCUN solde OMNIPAY et ne détient pas les fonds de ces paiements.
// Session (tableau de bord) : POST/GET/DELETE /connection. Clé API (Authorization: Bearer omp_live_… | omp_test_…) : /v1/charges.
// Mode test : paiements simulés, aucun argent, aucun appel FedaPay. Webhooks : même signature que /business (OMNIPAY-Signature).
const crypto = require("crypto");
const express = require("express");
const { neon } = require("@neondatabase/serverless");
const { requireAuth } = require("../authMiddleware");

const router = express.Router();
const sql = () => neon(process.env.DATABASE_URL);
const clean = (v, n) => String(v == null ? "" : v).replace(/[<>]/g, "").trim().slice(0, n);
const UUID = /^[0-9a-f-]{36}$/i;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const base = () => (process.env.PUBLIC_BASE_URL || "https://www.omnipay-bj.com").replace(/\/$/, "");
const kek = () => crypto.createHash("sha256").update(String(process.env.PLATFORM_KEY || process.env.JWT_SECRET || "")).digest();
const enc = (t) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", kek(), iv), b = Buffer.concat([c.update(t, "utf8"), c.final()]); return [iv, c.getAuthTag(), b].map((x) => x.toString("base64")).join("."); };
const dec = (s) => { const [iv, tag, b] = String(s).split(".").map((x) => Buffer.from(x, "base64")), d = crypto.createDecipheriv("aes-256-gcm", kek(), iv); d.setAuthTag(tag); return Buffer.concat([d.update(b), d.final()]).toString("utf8"); };
const api = (env) => (env === "sandbox" ? "https://sandbox-api.fedapay.com/v1" : "https://api.fedapay.com/v1");

let ready = false;
async function ensure() {
  if (ready) return;
  if (!process.env.PLATFORM_KEY && !process.env.JWT_SECRET) throw new Error("PLATFORM_KEY manquant");
  const q = sql();
  await q`CREATE TABLE IF NOT EXISTS pf_connections (user_id uuid PRIMARY KEY, secret_enc text NOT NULL, env varchar(8) NOT NULL, last4 varchar(4) NOT NULL, hook_token varchar(40) NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now())`;
  await q`CREATE TABLE IF NOT EXISTS pf_charges (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id uuid NOT NULL, mode varchar(4) NOT NULL, amount integer NOT NULL, description varchar(120), reference varchar(60),
    status varchar(10) NOT NULL DEFAULT 'pending', fedapay_id varchar(30), payment_url text, created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz)`;
  await q`CREATE TABLE IF NOT EXISTS pf_payouts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id uuid NOT NULL, mode varchar(4) NOT NULL, amount integer NOT NULL, operator varchar(10) NOT NULL, phone varchar(20) NOT NULL,
    reference varchar(60) NOT NULL, description varchar(120), status varchar(10) NOT NULL DEFAULT 'creating', fedapay_id varchar(30), detail varchar(160), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`;
  await q`CREATE TABLE IF NOT EXISTS pf_payees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, name varchar(60) NOT NULL, operator varchar(10) NOT NULL, phone varchar(20) NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`;
  await q`CREATE UNIQUE INDEX IF NOT EXISTS pf_pay_ref ON pf_payouts (merchant_id, mode, reference)`;
  await q`CREATE UNIQUE INDEX IF NOT EXISTS pf_ref ON pf_charges (merchant_id, mode, reference) WHERE reference IS NOT NULL`;
  ready = true;
}
async function fp(env, secret, method, path, body) {
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(api(env) + path, { method, signal: ctl.signal, headers: { authorization: "Bearer " + secret, "content-type": "application/json", accept: "application/json" }, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch (_) {}
    return { status: r.status, data };
  } finally { clearTimeout(to); }
}
const one = (d, k) => (d && (d["v1/" + k] || d[k])) || null;
const errText = (d) => String((d && (d.message || (d.errors && JSON.stringify(d.errors)))) || "refus").slice(0, 160);
const pub = (c) => ({ id: c.id, mode: c.mode, amount: c.amount, currency: "XOF", description: c.description, reference: c.reference, status: c.status, paymentUrl: c.payment_url, createdAt: c.created_at, paidAt: c.paid_at });

async function fire(merchantId, event, c) {
  try {
    const [pr] = await sql()`SELECT webhook_url, webhook_secret FROM biz_profile WHERE user_id = ${merchantId}::uuid`;
    if (!pr || !pr.webhook_url || !pr.webhook_secret) return;
    const deliver = require("./business")._deliver;
    for (let n = 1; n <= 3; n++) { const st = await deliver(pr.webhook_url, pr.webhook_secret, event, pub(c)); if (st === "ok" || String(st).startsWith("refusé")) break; await new Promise((r) => setTimeout(r, n === 1 ? 5000 : 30000)); }
  } catch (e) { console.error("PF_HOOK", e.message); }
}
const mapStatus = (s) => { s = String(s || "").toLowerCase(); return s === "approved" || s === "transferred" ? "paid" : ["declined", "canceled", "cancelled", "refunded"].includes(s) ? "failed" : "pending"; };

async function conn(uid) { const r = await sql()`SELECT * FROM pf_connections WHERE user_id = ${uid}::uuid`; return r[0] || null; }
// Interroge FedaPay (clé du marchand) et met à jour le paiement ; déclenche le webhook au changement.
async function refresh(c) {
  if (c.mode !== "live" || c.status !== "pending" || !c.fedapay_id) return c;
  const k = await conn(c.merchant_id); if (!k) return c;
  const r = await fp(k.env, dec(k.secret_enc), "GET", "/transactions/" + encodeURIComponent(c.fedapay_id));
  if (r.status >= 300) return c;
  const st = mapStatus((one(r.data, "transaction") || {}).status);
  if (st === "pending") return c;
  const u = await sql()`UPDATE pf_charges SET status = ${st}, paid_at = CASE WHEN ${st} = 'paid' THEN now() ELSE paid_at END WHERE id = ${c.id}::uuid AND status = 'pending' RETURNING *`;
  if (u.length) { fire(c.merchant_id, st === "paid" ? "charge.paid" : "charge.failed", u[0]); return u[0]; }
  return c;
}

// ---------- Tableau de bord (session) ----------
router.get("/connection", requireAuth, async (req, res) => {
  try { await ensure(); const k = await conn(req.user.userId);
    res.json({ connected: !!k, env: k ? k.env : null, last4: k ? k.last4 : null, hookUrl: k ? base() + "/api/platform/hook/" + k.hook_token : null }); }
  catch (e) { console.error("PF_CONN", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.post("/connection", requireAuth, async (req, res) => {
  try { await ensure(); const b = req.body || {}, secret = String(b.secretKey || "").trim(), env = b.env === "sandbox" ? "sandbox" : "live";
    if (!/^sk_(live|sandbox)_[A-Za-z0-9_\-]{10,120}$/.test(secret)) return res.status(400).json({ error: "Clé secrète FedaPay invalide (elle commence par sk_live_ ou sk_sandbox_)." });
    if ((env === "live") !== secret.startsWith("sk_live_")) return res.status(400).json({ error: "La clé ne correspond pas à l'environnement choisi." });
    const t = await fp(env, secret, "GET", "/transactions?per_page=1");
    if (t.status === 401 || t.status === 403) return res.status(400).json({ error: "FedaPay a refusé cette clé." });
    if (t.status >= 300) return res.status(502).json({ error: "FedaPay est injoignable pour le moment." });
    const hook = crypto.randomBytes(20).toString("hex");
    await sql()`INSERT INTO pf_connections (user_id, secret_enc, env, last4, hook_token) VALUES (${req.user.userId}::uuid, ${enc(secret)}, ${env}, ${secret.slice(-4)}, ${hook})
      ON CONFLICT (user_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, env = EXCLUDED.env, last4 = EXCLUDED.last4`;
    res.json({ ok: true, env, last4: secret.slice(-4) }); }
  catch (e) { console.error("PF_CONN_SET", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.delete("/connection", requireAuth, async (req, res) => {
  try { await ensure(); await sql()`DELETE FROM pf_connections WHERE user_id = ${req.user.userId}::uuid`; res.json({ ok: true }); }
  catch (e) { console.error("PF_CONN_DEL", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.get("/charges", requireAuth, async (req, res) => {
  try { await ensure(); const r = await sql()`SELECT * FROM pf_charges WHERE merchant_id = ${req.user.userId}::uuid ORDER BY created_at DESC LIMIT 50`; res.json({ charges: r.map(pub) }); }
  catch (e) { console.error("PF_LIST", e.message); res.status(500).json({ error: "Erreur." }); }
});

// ---------- API par clé ----------
async function keyAuth(req, res, next) {
  try { await ensure(); const m = /^Bearer\s+(omp_(live|test)_[A-Za-z0-9]{32})$/.exec(String(req.headers.authorization || ""));
    if (!m) return res.status(401).json({ error: "Clé API manquante ou invalide." });
    const r = await sql()`UPDATE biz_keys SET last_used = now() WHERE secret_hash = ${sha(m[1])} AND revoked = false RETURNING user_id, mode`;
    if (!r.length) return res.status(401).json({ error: "Clé API invalide ou révoquée." });
    req.biz = { uid: r[0].user_id, mode: r[0].mode }; next(); }
  catch (e) { console.error("PF_AUTH", e.message); res.status(500).json({ error: "Erreur." }); }
}
const createH = async (req, res) => {
  try { const b = req.body || {}, amount = Math.floor(Number(b.amount)), ref = b.reference ? clean(b.reference, 60) : null, desc = clean(b.description, 120) || null, q = sql();
    if (!Number.isFinite(amount) || amount < 100 || amount > 1000000) return res.status(400).json({ error: "amount : entier entre 100 et 1 000 000 (FCFA)." });
    if (ref) { const ex = await q`SELECT * FROM pf_charges WHERE merchant_id = ${req.biz.uid}::uuid AND mode = ${req.biz.mode} AND reference = ${ref}`; if (ex.length) return res.status(200).json({ charge: pub(await refresh(ex[0])) }); }
    if (req.biz.mode === "test") {
      const r = await q`INSERT INTO pf_charges (merchant_id, mode, amount, description, reference, payment_url) VALUES (${req.biz.uid}::uuid, 'test', ${amount}, ${desc}, ${ref}, NULL) RETURNING *`;
      return res.status(201).json({ charge: pub(r[0]), note: "Mode test : aucun argent. Simulez le résultat avec POST /api/platform/v1/charges/:id/simulate {\"outcome\":\"paid\"|\"failed\"}." }); }
    const k = await conn(req.biz.uid); if (!k) return res.status(409).json({ error: "Connectez d'abord votre compte FedaPay (tableau de bord > Connexion FedaPay)." });
    const secret = dec(k.secret_enc), ph = String((b.customer && b.customer.phone) || "").replace(/\D/g, "").replace(/^229/, "");
    const body = { description: desc || "Paiement", amount, currency: { iso: "XOF" }, callback_url: clean(b.returnUrl, 300) || undefined, merchant_reference: ref || undefined,
      customer: ph.length >= 8 ? { firstname: clean(b.customer && b.customer.name, 40) || "Client", lastname: "-", phone_number: { number: ph, country: "bj" } } : undefined };
    const t = await fp(k.env, secret, "POST", "/transactions", body);
    if (t.status >= 400 && t.status < 500) return res.status(502).json({ error: "FedaPay a refusé la création : " + errText(t.data) });
    const tx = one(t.data, "transaction"); if (t.status >= 300 || !tx || tx.id == null) return res.status(502).json({ error: "FedaPay : réponse incertaine, réessayez." });
    const tk = await fp(k.env, secret, "POST", "/transactions/" + encodeURIComponent(tx.id) + "/token");
    const url = tk.data && (tk.data.url || (one(tk.data, "token") || {}).url); if (tk.status >= 300 || !url) return res.status(502).json({ error: "FedaPay : lien de paiement non obtenu." });
    const r = await q`INSERT INTO pf_charges (merchant_id, mode, amount, description, reference, fedapay_id, payment_url) VALUES (${req.biz.uid}::uuid, 'live', ${amount}, ${desc}, ${ref}, ${String(tx.id)}, ${url}) RETURNING *`;
    res.status(201).json({ charge: pub(r[0]) }); }
  catch (e) { console.error("PF_CREATE", e.message); res.status(500).json({ error: "Erreur." }); }
};
router.post("/v1/charges", keyAuth, createH);
// Depuis la console (session) : mode réel si FedaPay est connecté, sinon test.
router.post("/charges", requireAuth, async (req, res) => { try { await ensure(); req.biz = { uid: req.user.userId, mode: (await conn(req.user.userId)) ? "live" : "test" }; return createH(req, res); } catch (e) { console.error("PF_SESS", e.message); res.status(500).json({ error: "Erreur." }); } });
router.get("/v1/charges/:id", keyAuth, async (req, res) => {
  try { if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide." });
    const r = await sql()`SELECT * FROM pf_charges WHERE id = ${req.params.id}::uuid AND merchant_id = ${req.biz.uid}::uuid AND mode = ${req.biz.mode}`;
    if (!r.length) return res.status(404).json({ error: "Paiement introuvable." });
    res.json({ charge: pub(await refresh(r[0])) }); }
  catch (e) { console.error("PF_GET", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.post("/v1/charges/:id/simulate", keyAuth, async (req, res) => {
  try { if (req.biz.mode !== "test") return res.status(403).json({ error: "Simulation réservée aux clés omp_test_." });
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide." });
    const st = (req.body || {}).outcome === "failed" ? "failed" : "paid";
    const u = await sql()`UPDATE pf_charges SET status = ${st}, paid_at = CASE WHEN ${st} = 'paid' THEN now() ELSE NULL END WHERE id = ${req.params.id}::uuid AND merchant_id = ${req.biz.uid}::uuid AND mode = 'test' AND status = 'pending' RETURNING *`;
    if (!u.length) return res.status(409).json({ error: "Paiement introuvable ou déjà conclu." });
    fire(req.biz.uid, st === "paid" ? "charge.paid" : "charge.failed", u[0]); res.json({ charge: pub(u[0]) }); }
  catch (e) { console.error("PF_SIM", e.message); res.status(500).json({ error: "Erreur." }); }
});
// ---------- Envoi d'argent (payout) : depuis le compte FedaPay du marchand, jamais depuis un solde OMNIPAY ----------
// Clé réelle uniquement, référence obligatoire et unique (anti double paiement), plafond PF_PAYOUT_MAX (défaut 100000 F). Une création incertaine n'est JAMAIS rejouée.
const pubP = (p) => ({ id: p.id, mode: p.mode, amount: p.amount, currency: "XOF", operator: p.operator, reference: p.reference, status: p.status, detail: p.detail, createdAt: p.created_at });
const pMap = (s) => { s = String(s || "").toLowerCase(); return s === "sent" ? "sent" : ["failed", "canceled", "cancelled"].includes(s) ? "failed" : "pending"; };
async function refreshP(p) {
  if (p.mode !== "live" || !["pending", "started"].includes(p.status) || !p.fedapay_id) return p;
  const k = await conn(p.merchant_id); if (!k) return p;
  const r = await fp(k.env, dec(k.secret_enc), "GET", "/payouts/" + encodeURIComponent(p.fedapay_id)); if (r.status >= 300) return p;
  const o = one(r.data, "payout") || (r.data && Array.isArray(r.data["v1/payouts"]) ? r.data["v1/payouts"][0] : null) || {}, st = pMap(o.status); if (st === "pending") return p;
  const u = await sql()`UPDATE pf_payouts SET status = ${st}, updated_at = now() WHERE id = ${p.id}::uuid AND status IN ('pending','started') RETURNING *`;
  if (u.length) { fireP(p.merchant_id, st === "sent" ? "payout.sent" : "payout.failed", u[0]); return u[0]; } return p;
}
async function fireP(merchantId, event, p) {
  try { const [pr] = await sql()`SELECT webhook_url, webhook_secret FROM biz_profile WHERE user_id = ${merchantId}::uuid`; if (!pr || !pr.webhook_url || !pr.webhook_secret) return;
    const deliver = require("./business")._deliver; for (let n = 1; n <= 3; n++) { const st = await deliver(pr.webhook_url, pr.webhook_secret, event, pubP(p)); if (st === "ok" || String(st).startsWith("refusé")) break; await new Promise((r) => setTimeout(r, n === 1 ? 5000 : 30000)); } }
  catch (e) { console.error("PF_PHOOK", e.message); }
}
const payH = async (req, res) => {
  try { const b = req.body || {}, amount = Math.floor(Number(b.amount)), op = String(b.operator || "").toLowerCase(), ph = String(b.phone || "").replace(/\D/g, "").replace(/^(00)?229/, ""), ref = clean(b.reference, 60), desc = clean(b.description, 120) || null, q = sql();
    const max = Number(process.env.PF_PAYOUT_MAX) > 0 ? Number(process.env.PF_PAYOUT_MAX) : 100000;
    if (!ref) return res.status(400).json({ error: "reference obligatoire (unique) : elle empêche les doubles paiements." });
    if (!Number.isFinite(amount) || amount < 100 || amount > max) return res.status(400).json({ error: `amount : entier entre 100 et ${max} FCFA.` });
    if (!["mtn", "moov", "celtiis"].includes(op)) return res.status(400).json({ error: "operator : mtn, moov ou celtiis." });
    if (ph.length < 8 || ph.length > 12) return res.status(400).json({ error: "phone invalide." });
    const ex = await q`SELECT * FROM pf_payouts WHERE merchant_id = ${req.biz.uid}::uuid AND mode = ${req.biz.mode} AND reference = ${ref}`; if (ex.length) return res.status(200).json({ payout: pubP(await refreshP(ex[0])) });
    if (req.biz.mode === "test") { const r = await q`INSERT INTO pf_payouts (merchant_id, mode, amount, operator, phone, reference, description, status) VALUES (${req.biz.uid}::uuid, 'test', ${amount}, ${op}, ${ph}, ${ref}, ${desc}, 'sent') RETURNING *`;
      return res.status(201).json({ payout: pubP(r[0]), note: "Mode test : aucun argent envoyé." }); }
    const k = await conn(req.biz.uid); if (!k) return res.status(409).json({ error: "Connectez d'abord votre compte FedaPay." });
    const ins = await q`INSERT INTO pf_payouts (merchant_id, mode, amount, operator, phone, reference, description) VALUES (${req.biz.uid}::uuid, 'live', ${amount}, ${op}, ${ph}, ${ref}, ${desc}) ON CONFLICT DO NOTHING RETURNING *`;
    if (!ins.length) return res.status(409).json({ error: "Cette référence est déjà en cours de traitement." });
    const row = ins[0], secret = dec(k.secret_enc), setS = async (st, d, fid) => (await q`UPDATE pf_payouts SET status = ${st}, detail = ${d}, fedapay_id = COALESCE(${fid || null}, fedapay_id), updated_at = now() WHERE id = ${row.id}::uuid RETURNING *`)[0];
    let c; try { c = await fp(k.env, secret, "POST", "/payouts", { amount, currency: { iso: "XOF" }, mode: require("../providers/fedapay").modeFor(op), merchant_reference: row.id, description: desc || "Paiement",
      customer: { firstname: "Bénéficiaire", lastname: "-", phone_number: { number: ph, country: "bj" } } }); } catch (e) { return res.status(202).json({ payout: pubP(await setS("unknown", "création incertaine : vérifiez chez FedaPay, aucun renvoi automatique")) }); }
    if (c.status >= 400 && c.status < 500) return res.status(502).json({ payout: pubP(await setS("failed", "FedaPay refuse : " + errText(c.data))) });
    const o = one(c.data, "payout") || (c.data && Array.isArray(c.data["v1/payouts"]) ? c.data["v1/payouts"][0] : null), fid = o && o.id != null ? String(o.id) : null;
    if (c.status >= 300 || !fid) return res.status(202).json({ payout: pubP(await setS("unknown", "création incertaine : vérifiez chez FedaPay, aucun renvoi automatique")) });
    let s2; try { s2 = await fp(k.env, secret, "PUT", "/payouts/start", [{ id: Number(fid) }]); } catch (e) { s2 = { status: 599 }; }
    if (s2.status >= 400 && s2.status < 500) return res.status(502).json({ payout: pubP(await setS("failed", "démarrage refusé : " + errText(s2.data), fid)) });
    res.status(201).json({ payout: pubP(await setS(s2.status >= 300 ? "unknown" : "started", s2.status >= 300 ? "démarrage incertain : le statut sera relu" : null, fid)) }); }
  catch (e) { console.error("PF_PAYOUT", e.message); res.status(500).json({ error: "Erreur." }); }
};
router.post("/v1/payouts", keyAuth, payH);

// ---------- Console (session) : prestataires, paiement d'un prestataire, statistiques, export ----------
const curMode = async (uid) => ((await conn(uid)) ? "live" : "test");
router.get("/payees", requireAuth, async (req, res) => {
  try { await ensure(); const r = await sql()`SELECT id, name, operator, phone FROM pf_payees WHERE user_id = ${req.user.userId}::uuid ORDER BY created_at DESC LIMIT 200`; res.json({ payees: r }); }
  catch (e) { console.error("PF_PAYEES", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.post("/payees", requireAuth, async (req, res) => {
  try { await ensure(); const b = req.body || {}, name = clean(b.name, 60), op = String(b.operator || "").toLowerCase(), ph = String(b.phone || "").replace(/\D/g, "").replace(/^(00)?229/, "");
    if (!name) return res.status(400).json({ error: "Nom obligatoire." }); if (!["mtn", "moov", "celtiis"].includes(op)) return res.status(400).json({ error: "Opérateur : mtn, moov ou celtiis." });
    if (ph.length < 8 || ph.length > 12) return res.status(400).json({ error: "Numéro invalide (numéro béninois)." });
    const n = await sql()`SELECT count(*)::int AS n FROM pf_payees WHERE user_id = ${req.user.userId}::uuid`; if (n[0].n >= 200) return res.status(400).json({ error: "200 prestataires maximum." });
    const r = await sql()`INSERT INTO pf_payees (user_id, name, operator, phone) VALUES (${req.user.userId}::uuid, ${name}, ${op}, ${ph}) RETURNING id, name, operator, phone`; res.status(201).json({ payee: r[0] }); }
  catch (e) { console.error("PF_PAYEE_ADD", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.delete("/payees/:id", requireAuth, async (req, res) => {
  try { await ensure(); if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide." }); await sql()`DELETE FROM pf_payees WHERE id = ${req.params.id}::uuid AND user_id = ${req.user.userId}::uuid`; res.json({ ok: true }); }
  catch (e) { console.error("PF_PAYEE_DEL", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.post("/payouts", requireAuth, async (req, res) => {
  try { await ensure(); const b = req.body || {}; if (!UUID.test(String(b.payeeId || ""))) return res.status(400).json({ error: "Prestataire invalide." });
    const [pe] = await sql()`SELECT name, operator, phone FROM pf_payees WHERE id = ${b.payeeId}::uuid AND user_id = ${req.user.userId}::uuid`; if (!pe) return res.status(404).json({ error: "Prestataire introuvable." });
    req.biz = { uid: req.user.userId, mode: await curMode(req.user.userId) };
    req.body = { amount: b.amount, operator: pe.operator, phone: pe.phone, description: "Paiement " + pe.name, reference: clean(b.reference, 60) || "c-" + crypto.randomBytes(8).toString("hex") };
    return payH(req, res); }
  catch (e) { console.error("PF_PSESS", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.get("/payouts", requireAuth, async (req, res) => {
  try { await ensure(); const r = await sql()`SELECT * FROM pf_payouts WHERE merchant_id = ${req.user.userId}::uuid ORDER BY created_at DESC LIMIT 50`; res.json({ payouts: r.map((x) => ({ ...pubP(x), phone: x.phone })) }); }
  catch (e) { console.error("PF_PLIST", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.get("/stats", requireAuth, async (req, res) => {
  try { await ensure(); const days = [1, 7, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7, uid = req.user.userId, mode = await curMode(uid), q = sql();
    const i = await q`SELECT to_char(date_trunc('day', paid_at AT TIME ZONE 'Africa/Porto-Novo'), 'YYYY-MM-DD') AS d, sum(amount)::int AS v FROM pf_charges WHERE merchant_id = ${uid}::uuid AND mode = ${mode} AND status = 'paid' AND paid_at > now() - (${days} || ' days')::interval GROUP BY 1`;
    const o = await q`SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'Africa/Porto-Novo'), 'YYYY-MM-DD') AS d, sum(amount)::int AS v FROM pf_payouts WHERE merchant_id = ${uid}::uuid AND mode = ${mode} AND status IN ('sent','started') AND created_at > now() - (${days} || ' days')::interval GROUP BY 1`;
    const mi = Object.fromEntries(i.map((x) => [x.d, x.v])), mo = Object.fromEntries(o.map((x) => [x.d, x.v])), series = [];
    for (let k = Math.max(days, 1) - 1; k >= 0; k--) { const d = new Date(Date.now() + 3600000 - k * 86400000).toISOString().slice(0, 10); series.push({ d, in: mi[d] || 0, out: mo[d] || 0 }); }
    const tin = series.reduce((a, x) => a + x.in, 0), tout = series.reduce((a, x) => a + x.out, 0); res.json({ mode, days, in: tin, out: tout, net: tin - tout, series }); }
  catch (e) { console.error("PF_STATS", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.get("/export.csv", requireAuth, async (req, res) => {
  try { await ensure(); const uid = req.user.userId, q = sql(), esc = (v) => { v = String(v == null ? "" : v); if (/^[=+\-@]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
    const a = await q`SELECT created_at, 'encaissement' AS t, mode, amount, status, reference, description FROM pf_charges WHERE merchant_id = ${uid}::uuid`, b = await q`SELECT created_at, 'envoi' AS t, mode, amount, status, reference, description FROM pf_payouts WHERE merchant_id = ${uid}::uuid`;
    const rows = [...a, ...b].sort((x, y) => new Date(y.created_at) - new Date(x.created_at));
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="omnipay-transactions.csv"' });
    res.send("\ufeffdate,type,mode,montant_fcfa,statut,reference,description\n" + rows.map((r) => [new Date(r.created_at).toISOString(), r.t, r.mode, r.amount, r.status, r.reference, r.description].map(esc).join(",")).join("\n")); }
  catch (e) { console.error("PF_CSV", e.message); res.status(500).json({ error: "Erreur." }); }
});
router.get("/v1/payouts/:id", keyAuth, async (req, res) => {
  try { if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide." });
    const r = await sql()`SELECT * FROM pf_payouts WHERE id = ${req.params.id}::uuid AND merchant_id = ${req.biz.uid}::uuid AND mode = ${req.biz.mode}`;
    if (!r.length) return res.status(404).json({ error: "Envoi introuvable." }); res.json({ payout: pubP(await refreshP(r[0])) }); }
  catch (e) { console.error("PF_PGET", e.message); res.status(500).json({ error: "Erreur." }); }
});
// FedaPay prévient : on ne se fie PAS au contenu reçu, on relit la transaction chez FedaPay avec la clé du marchand.
router.post("/hook/:token", async (req, res) => {
  try { await ensure(); const t = String(req.params.token || ""); if (!/^[0-9a-f]{40}$/.test(t)) return res.status(400).end();
    const k = (await sql()`SELECT user_id FROM pf_connections WHERE hook_token = ${t}`)[0]; if (!k) return res.status(404).end();
    const e = req.body || {}, id = String((e.entity && e.entity.id) || (e.object && e.object.id) || "");
    if (id) { const c = (await sql()`SELECT * FROM pf_charges WHERE merchant_id = ${k.user_id}::uuid AND fedapay_id = ${id}`)[0]; if (c) await refresh(c); }
    res.json({ ok: true }); }
  catch (e) { console.error("PF_HOOKIN", e.message); res.status(500).end(); }
});
module.exports = router;
