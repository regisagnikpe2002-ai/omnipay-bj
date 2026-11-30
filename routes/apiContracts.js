"use strict";
// OMNICHECK : validation des contrats API (accès admin : x-admin-key + garde adminShield sur /api/omnicheck).
const crypto = require("crypto");
const express = require("express");
const { neon } = require("@neondatabase/serverless");
const ac = require("../lib/apiContracts.js");
const router = express.Router();
const sql = () => neon(process.env.DATABASE_URL);
function admin(req, res, next) {
  const k = String(req.headers["x-admin-key"] || ""), a = String(process.env.ADMIN_KEY || "");
  const ok = a && k.length === a.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(a));
  if (!ok) return res.status(401).json({ error: "Accès refusé." });
  next();
}
router.get("/", admin, async (req, res) => {
  try {
    await ac.ensure();
    const rows = await sql()`SELECT c.id, c.company, c.ifu, c.contact_name, c.phone, c.site, c.status, c.day_cap_xof, c.note, c.accepted_at, c.validated_at, u.email, u.kyc_status, (SELECT coalesce(sum(t.amount),0)::float FROM transactions t JOIN wallets w ON w.id = t.wallet_id WHERE w.user_id = c.user_id AND t.type = 'deposit' AND t.status = 'completed') AS deposited,
      (SELECT count(*)::int FROM api_keys k WHERE k.user_id = c.user_id AND k.revoked_at IS NULL) AS keys
      FROM api_contracts c LEFT JOIN users u ON u.id = c.user_id ORDER BY (c.status = 'pending') DESC, c.accepted_at DESC LIMIT 100`;
    res.json({ defaultCapXof: ac.DEFAULT_CAP(), contracts: rows });
  } catch (e) { console.error("API_CONTRACTS_LIST", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});
router.post("/:id", admin, express.json(), async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide." });
    const act = String(req.body?.action || ""), st = { approve: "approved", reject: "rejected", suspend: "suspended" }[act];
    if (!st) return res.status(400).json({ error: "Action inconnue." });
    const cap = req.body?.dayCapXof == null || req.body.dayCapXof === "" ? null : Math.floor(Number(req.body.dayCapXof));
    if (cap !== null && (!Number.isFinite(cap) || cap < 0 || cap > 100000000)) return res.status(400).json({ error: "Plafond invalide." });
    if (st === "approved" && req.body?.force !== true) {
      const v = (await sql()`SELECT u.kyc_status, EXISTS (SELECT 1 FROM transactions t JOIN wallets w ON w.id = t.wallet_id WHERE w.user_id = c.user_id AND t.type = 'deposit' AND t.status = 'completed') AS dep
        FROM api_contracts c JOIN users u ON u.id = c.user_id WHERE c.id = ${req.params.id}::uuid`)[0];
      if (v && (v.kyc_status !== "verified" || !v.dep)) return res.status(409).json({ error: "Validation refusée : " + (!v.dep ? "aucun dépôt terminé. " : "") + (v.kyc_status !== "verified" ? "identité non vérifiée (KYC). " : "") + "Vérifiez d'abord le client, ou forcez.", needForce: true });
    }
    const note = String(req.body?.note || "").replace(/[<>]/g, "").slice(0, 300) || null;
    await ac.ensure();
    const r = await sql()`UPDATE api_contracts SET status = ${st}, day_cap_xof = COALESCE(${cap}::int, day_cap_xof), note = ${note},
      validated_at = CASE WHEN ${st} = 'approved' THEN now() ELSE validated_at END, updated_at = now() WHERE id = ${req.params.id}::uuid RETURNING id, status, day_cap_xof`;
    if (!r.length) return res.status(404).json({ error: "Contrat introuvable." });
    res.json({ ok: true, status: r[0].status, dayCapXof: r[0].day_cap_xof });
  } catch (e) { console.error("API_CONTRACTS_SET", e.message); res.status(500).json({ error: "Erreur serveur." }); }
});
module.exports = router;
