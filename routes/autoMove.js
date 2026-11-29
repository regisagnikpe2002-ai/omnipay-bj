"use strict";
// OMNIPAY — AUTOMATISATION DES MOUVEMENTS D'ARGENT (pilotée par scripts/auto_mover.py, planifié sur Render).
// Trois actions, TOUTES désactivées par défaut (AUTOMOVE=on pour activer) :
//   POST /api/automove/sweep    relance les retraits en attente (même moteur que le suivi de 60 s)
//   POST /api/automove/payroll  paie les salaires dus (jour de paie atteint, pas encore payés ce mois) du compte AUTOMOVE_USER_EMAIL
//   POST /api/automove/funds    déplace l'excédent du portefeuille AUTOMOVE_USER_EMAIL vers SON numéro AUTOMOVE_SWEEP_OPERATOR / AUTOMOVE_SWEEP_PHONE (réglés dans Render, jamais dans la requête)
// Sécurité : en-tête X-Automove-Token = AUTOMOVE_TOKEN (≥ 24 caractères, comparaison à temps constant) ; dryRun par défaut (rien n'est envoyé sans {"live":true}) ;
// chaque retrait passe par le MÊME code que le client (limites, portail de sécurité, plafonds, pause OMNICHECK) : seul le code OTP est remplacé par le jeton ;
// plafonds : AUTOMOVE_PAYROLL_MAX_XOF (par exécution, défaut 500000), AUTOMOVE_SWEEP_MAX_XOF (par jour, défaut 100000), AUTOMOVE_SWEEP_KEEP_XOF (solde conservé, défaut 20000) ; journal automove_log ; une seule exécution par employé et par mois, un seul déplacement de fonds par jour.
const crypto = require("crypto");
const express = require("express");
const { neon } = require("@neondatabase/serverless");
const router = express.Router();
const sql = () => neon(process.env.DATABASE_URL);
const on = () => ["on", "true", "1", "yes"].includes(String(process.env.AUTOMOVE || "off").toLowerCase());
const num = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v >= 0 ? v : d; };

function tokenOk(req) {
  const t = String(process.env.AUTOMOVE_TOKEN || ""), g = String(req.headers["x-automove-token"] || "");
  if (t.length < 24 || !g) return false;
  const a = crypto.createHash("sha256").update(t).digest(), b = crypto.createHash("sha256").update(g).digest();
  return crypto.timingSafeEqual(a, b);
}
function gateway(req, res, next) {
  if (!on()) return res.status(503).json({ error: "Automatisation désactivée (AUTOMOVE=off)." });
  if (!tokenOk(req)) return res.status(401).json({ error: "Jeton invalide." });
  next();
}
let tbl = null;
const ensure = () => (tbl = tbl || sql()`CREATE TABLE IF NOT EXISTS automove_log (key text PRIMARY KEY, kind varchar(12) NOT NULL, user_id uuid, amount numeric(18,0), status varchar(12) NOT NULL DEFAULT 'started', detail varchar(160), created_at timestamptz NOT NULL DEFAULT now())`.catch((e) => { tbl = null; throw e; }));
const owner = async () => { const e = String(process.env.AUTOMOVE_USER_EMAIL || "").trim().toLowerCase(); if (!e) return null; return (await sql()`SELECT id FROM users WHERE lower(email) = ${e}`)[0] || null; };

// Appelle le code de retrait du client (mêmes contrôles) sans passer par HTTP.
async function withdraw(userId, body) {
  const wo = require("./walletOps.js");
  return new Promise((resolve) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(d) { resolve({ s: this.code, d }); return this; } };
    Promise.resolve(wo.withdrawHandler({ user: { userId }, body, headers: {}, ip: "automove" }, res)).catch((e) => resolve({ s: 500, d: { error: String(e.message).slice(0, 100) } }));
  });
}

router.post("/sweep", gateway, async (req, res) => {
  try { res.json({ ok: true, ...(await require("./walletOps.js").sweepPending()) }); } catch (e) { console.error("AUTOMOVE_SWEEP", e.message); res.status(500).json({ error: "Erreur." }); }
});

router.post("/payroll", gateway, async (req, res) => {
  try {
    await ensure(); const live = req.body && req.body.live === true, me = await owner();
    if (!me) return res.status(412).json({ error: "AUTOMOVE_USER_EMAIL absent ou inconnu." });
    const q = sql(), cap = num("AUTOMOVE_PAYROLL_MAX_XOF", 500000);
    const due = await q`SELECT id, name, operator, phone, amount::int AS amount FROM biz_employees WHERE merchant_id = ${me.id}::uuid AND pay_day IS NOT NULL
      AND pay_day <= extract(day FROM now() AT TIME ZONE 'Africa/Porto-Novo')::int AND (last_paid IS NULL OR date_trunc('month', last_paid) < date_trunc('month', (now() AT TIME ZONE 'Africa/Porto-Novo')::date)) ORDER BY pay_day, name`;
    const month = (await q`SELECT to_char(now() AT TIME ZONE 'Africa/Porto-Novo', 'YYYY-MM') AS m`)[0].m;
    const out = { live, due: due.length, paid: 0, failed: 0, skipped: 0, totalXof: 0, items: [] };
    for (const e of due) {
      const item = { name: e.name, amount: e.amount };
      if (out.totalXof + e.amount > cap) { item.result = "plafond d'exécution atteint"; out.skipped++; out.items.push(item); continue; }
      if (!live) { item.result = "à payer (essai à blanc)"; out.totalXof += e.amount; out.items.push(item); continue; }
      const key = `payroll:${e.id}:${month}`;
      const ins = await q`INSERT INTO automove_log (key, kind, user_id, amount) VALUES (${key}, 'payroll', ${me.id}::uuid, ${e.amount}) ON CONFLICT (key) DO NOTHING RETURNING key`;
      if (!ins.length) { item.result = "déjà traité ce mois"; out.skipped++; out.items.push(item); continue; }
      const r = await withdraw(me.id, { amount: e.amount, operator: e.operator, phone: e.phone });
      if (r.s === 200) {
        await q`UPDATE biz_employees SET last_paid = (now() AT TIME ZONE 'Africa/Porto-Novo')::date WHERE id = ${e.id}::uuid`;
        await q`UPDATE automove_log SET status = 'done', detail = ${String(r.d.message || "").slice(0, 150)} WHERE key = ${key}`;
        item.result = "retrait créé : " + String(r.d.message || "").slice(0, 80); out.paid++; out.totalXof += e.amount;
      } else {
        await q`DELETE FROM automove_log WHERE key = ${key}`; // échec net (solde, contrôle…) : sera retenté à la prochaine exécution
        item.result = "refusé : " + String((r.d && r.d.error) || r.s).slice(0, 100); out.failed++;
      }
      out.items.push(item);
      await new Promise((ok) => setTimeout(ok, 500));
    }
    res.json({ ok: true, ...out });
  } catch (e) { console.error("AUTOMOVE_PAYROLL", e.message); res.status(500).json({ error: "Erreur." }); }
});

router.post("/funds", gateway, async (req, res) => {
  try {
    await ensure(); const live = req.body && req.body.live === true, me = await owner();
    if (!me) return res.status(412).json({ error: "AUTOMOVE_USER_EMAIL absent ou inconnu." });
    const op = String(process.env.AUTOMOVE_SWEEP_OPERATOR || "").toLowerCase(), phone = String(process.env.AUTOMOVE_SWEEP_PHONE || "").replace(/[^\d+]/g, "");
    if (!["mtn", "moov", "celtiis"].includes(op) || phone.length < 8) return res.status(412).json({ error: "AUTOMOVE_SWEEP_OPERATOR / AUTOMOVE_SWEEP_PHONE non réglés." });
    const q = sql(), keep = num("AUTOMOVE_SWEEP_KEEP_XOF", 20000), cap = num("AUTOMOVE_SWEEP_MAX_XOF", 100000), fee = 50;
    const bal = Number((await q`SELECT balance FROM wallets WHERE user_id = ${me.id}::uuid`)[0]?.balance || 0);
    const amount = Math.floor(Math.min(bal - keep - fee, cap));
    if (!(amount >= 100)) return res.json({ ok: true, live, moved: 0, note: `Rien à déplacer (solde ${bal}, conservé ${keep}).` });
    if (!live) return res.json({ ok: true, live, moved: 0, wouldMove: amount, note: "essai à blanc" });
    const day = (await q`SELECT to_char(now() AT TIME ZONE 'Africa/Porto-Novo', 'YYYY-MM-DD') AS d`)[0].d, key = "funds:" + day;
    const ins = await q`INSERT INTO automove_log (key, kind, user_id, amount) VALUES (${key}, 'funds', ${me.id}::uuid, ${amount}) ON CONFLICT (key) DO NOTHING RETURNING key`;
    if (!ins.length) return res.json({ ok: true, live, moved: 0, note: "Déjà déplacé aujourd'hui." });
    const r = await withdraw(me.id, { amount, operator: op, phone });
    if (r.s === 200) { await q`UPDATE automove_log SET status = 'done', detail = ${String(r.d.message || "").slice(0, 150)} WHERE key = ${key}`; return res.json({ ok: true, live, moved: amount, note: r.d.message }); }
    await q`DELETE FROM automove_log WHERE key = ${key}`;
    res.json({ ok: false, live, moved: 0, note: "refusé : " + String((r.d && r.d.error) || r.s).slice(0, 100) });
  } catch (e) { console.error("AUTOMOVE_FUNDS", e.message); res.status(500).json({ error: "Erreur." }); }
});
module.exports = router;
