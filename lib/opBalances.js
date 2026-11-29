// Soldes par opérateur (MTN / Moov / Celtiis). wallets.balance reste le TOTAL ; l'« ancien solde » = total − somme des soldes opérateurs.
// Un dépôt par opérateur alimente le solde de cet opérateur ; un retrait vers X puise d'abord dans le solde X, puis dans l'ancien solde,
// jamais dans le solde d'un autre opérateur.
const { neon } = require("@neondatabase/serverless");
const sql = () => neon(process.env.DATABASE_URL);
let ready = false;
async function ensure() {
  if (ready) return;
  await sql()`CREATE TABLE IF NOT EXISTS wallet_op_balances (
    wallet_id uuid NOT NULL, operator varchar(10) NOT NULL, balance numeric(18,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (wallet_id, operator))`;
  ready = true;
}
const OPS = ["mtn", "moov", "celtiis"];
async function balances(userId) {
  await ensure();
  const w = (await sql()`SELECT id, balance::float AS balance FROM wallets WHERE user_id = ${userId}::uuid`)[0];
  if (!w) return { total: 0, legacy: 0, operators: { mtn: 0, moov: 0, celtiis: 0 } };
  const rows = await sql()`SELECT operator, balance::float AS balance FROM wallet_op_balances WHERE wallet_id = ${w.id}`;
  const operators = { mtn: 0, moov: 0, celtiis: 0 };
  for (const r of rows) if (r.operator in operators) operators[r.operator] = r.balance;
  const sum = OPS.reduce((t, o) => t + operators[o], 0);
  return { total: w.balance, legacy: Math.max(0, Math.round((w.balance - sum) * 100) / 100), operators };
}
module.exports = { ensure, balances, OPS };
