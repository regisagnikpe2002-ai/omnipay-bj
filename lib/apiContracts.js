"use strict";
// Contrat d'accès API : une clé ne fonctionne qu'après validation par l'administrateur (OMNICHECK).
const { neon } = require("@neondatabase/serverless");
const sql = () => neon(process.env.DATABASE_URL);
const DEFAULT_CAP = () => Number(process.env.API_DEFAULT_DAY_CAP_XOF || 2000000);
let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await sql()`CREATE TABLE IF NOT EXISTS api_contracts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL UNIQUE,
      company varchar(120) NOT NULL, ifu varchar(40), contact_name varchar(120), phone varchar(30), site varchar(200),
      status varchar(12) NOT NULL DEFAULT 'pending', day_cap_xof integer, note varchar(300),
      accepted_at timestamptz NOT NULL DEFAULT now(), validated_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now())`;
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
// état d'un utilisateur : null (aucun contrat) ou la ligne
async function get(userId) {
  await ensure();
  return (await sql()`SELECT * FROM api_contracts WHERE user_id = ${userId}::uuid`)[0] || null;
}
const capOf = (c) => (c && c.day_cap_xof != null ? Number(c.day_cap_xof) : DEFAULT_CAP());
module.exports = { ensure, get, capOf, DEFAULT_CAP };
