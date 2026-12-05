"use strict";

/**
 * OMNIPAY — server.js (V2.0)
 * Ce fichier ne touche PAS à la base de données : aucune migration, aucune
 * suppression. Clients, transactions et commissions restent intacts.
 */

require("dotenv").config();

// Clés API regroupées dans OMNIPAY_API_KEYS (une seule variable Render) : à charger AVANT tout le reste.
try { require("./lib/apiKeys").install(); } catch (err) { console.error("apiKeys non chargé :", err.message); }

// Mode DÉMO (APP_MODE=demo) : bloque toute connexion sortante vers un service réel. Sans effet en mode live.
try { require("./lib/demoGuard").install(); } catch (err) { console.error("demoGuard non chargé :", err.message); }

const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();

// Render est derrière un proxy : nécessaire pour lire la vraie IP du client.
app.set("trust proxy", 1);

// =========================
// Middlewares
// =========================

app.use(cors());

// Indique au site s'il est en mode démo (bandeau « DÉMO » affiché sur chaque écran).
app.get("/api/mode", (req, res) => res.json({ mode: require("./lib/appMode").isDemo() ? "demo" : "live" }));

// OMNIGIFT : la photo de la carte (compressée) dépasse la limite JSON par défaut ; limite relevée pour cette seule route.
app.use("/api/omnigift/sell", express.json({ limit: "1mb" }));
// rawBody conservé : nécessaire à la vérification des webhooks (Binance Pay, PayDunya).
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);
app.use(express.urlencoded({ extended: true }));

// =========================
// Limitation de débit (protège connexion et envoi d'OTP)
// Seuils volontairement larges : beaucoup d'utilisateurs mobiles partagent la même IP.
// =========================

let rateLimit = null;
try {
  rateLimit = require("express-rate-limit").rateLimit;
} catch (err) {
  console.warn("express-rate-limit indisponible :", err.message);
}

function limiter(max, message) {
  if (!rateLimit) return (req, res, next) => next();
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: message },
  });
}

// Garde des accès administrateur : liste d'IP, double authentification (TOTP), anti-force brute (voir lib/adminShield.js)
try { app.use(require("./lib/adminShield")()); } catch (err) { console.error("adminShield non chargé :", err.message); }

app.use("/auth/login", limiter(100, "Trop de tentatives de connexion. Réessayez dans quelques minutes."));
app.use("/auth/register", limiter(60, "Trop de tentatives d'inscription. Réessayez dans quelques minutes."));
app.use("/api/id/lookup", limiter(120, "Trop de recherches. Réessayez dans quelques minutes."));
app.use("/api/email-otp/request", limiter(30, "Trop de demandes de code. Réessayez dans quelques minutes."));
app.use("/api/platform", limiter(120, "Trop de requêtes."));
app.use("/api/partner-lead", limiter(10, "Trop de demandes. Réessayez dans quelques minutes."));

// =========================
// Fichiers statiques (dossier public/)
// =========================

app.get("/sw.js", (req, res) => { res.set("Cache-Control", "no-cache"); res.set("Service-Worker-Allowed", "/"); res.type("application/javascript"); res.sendFile(path.join(__dirname, "public", "sw.js")); });
// Anciens tableaux de bord : un seul affichage, l'application principale.
app.get(["/dashboard", "/dashboard.html", "/dashboard-v2.html", "/dashboard-v3.html"], (req, res) => res.redirect(302, "/"));
app.use(express.static(path.join(__dirname, "public"), { index: false, setHeaders: (res, f) => { if (/\.(html|js|css|json)$/i.test(f)) res.set("Cache-Control", "no-cache"); } }));   // toujours la dernière version

app.get(["/partenaires", "/partenaire"], (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(__dirname, "public", "partenaires.html")); });
// Racine = plateforme développeur. L'application grand public reste servie (non promue) sur /app, et sur / pour les liens de paiement (?bp=) et la PWA installée.
app.get("/", (req, res) => {
  res.set("Cache-Control", "no-cache");
  const appUse = req.query.bp || req.query.source === "pwa" || req.query.app !== undefined;
  res.sendFile(path.join(__dirname, "public", appUse ? "index.html" : "developers.html"));
});
app.get("/app", (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(__dirname, "public", "index.html")); });
app.get(["/omnishop", "/shop"], (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(__dirname, "public", "omnishop.html")); });
app.get(["/console", "/dashboard-pro"], (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(__dirname, "public", "console.html")); });
app.get(["/docs", "/documentation"], (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(__dirname, "public", "docs.html")); });



// =========================
// Santé et statut
// =========================

app.get("/healthz", (req, res) => res.status(200).send("ok"));

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    application: "OMNIPAY",
    status: "ONLINE",
    version: "2.0",
    message: "Votre quotidien financier tout-en-un",
  });
});

// =========================
// Routes (chargées avec un message d'erreur explicite si l'une échoue)
// =========================

function mount(urlPath, modulePath, label) {
  try {
    app.use(urlPath, require(modulePath));
    console.log(`[routes] ${label} chargées (${urlPath})`);
  } catch (err) {
    console.error(`[routes] ${label} NON chargées :`, err.message);
  }
}

// Routes à chemin précis AVANT les routes montées sur /api
try { app.use(require("./routes/otp").guard); } catch (e) { console.error("[otp] garde NON chargée :", e.message); }
try { app.use(require("./lib/firstDepositGate")); } catch (e) { console.error("[gate] verrou premier dépôt NON chargé :", e.message); }
mount("/api/v1", "./routes/coreApi", "API OMNIPAY v1 (clés API)");
mount("/api/notify", "./routes/notify", "Notifications");
mount("/api/business", "./routes/business", "Business");
mount("/api/flows", "./routes/flows", "Entrées/sorties");
mount("/api/pulse", "./routes/pulse", "Vérification dépôts/retraits");
mount("/api/termcode", "./routes/termcode", "Codes cash (dépôt/retrait espèces)");
mount("/api/company", "./routes/company", "Espace entreprise");
mount("/api/subs", "./routes/subscriptions", "Abonnements TV (Canal+)");
mount("/api/omniwallet", "./routes/omniwallet", "OMNIWALLET");
mount("/api/otp", "./routes/otp", "OTP e-mail + SMS");
mount("/api/reserve", "./routes/reserve", "Fonds de réserve");
mount("/api/fedapay/deposit", "./routes/fedapayDeposit", "FedaPay (dépôts)");
mount("/api/payments", "./routes/payments", "Payment Router OMNIPAY (point d'entrée unique)");
mount("/api/profile", "./routes/profilePhoto", "Photo de profil");
mount("/api/fedapay", "./routes/fedapay", "FedaPay (transferts sortants)");
mount("/auth", "./routes/auth", "Auth");
mount("/auth", "./routes/passwordReset", "Mot de passe oublié");
// walletOps remplace /wallet/withdraw et /wallet/deposit/callback (versions atomiques) ; le reste de /wallet est inchangé.
mount("/", "./routes/walletOps", "Opérations portefeuille V2");
mount("/wallet", "./routes/wallet", "Wallet");
mount("/api/omnicheck", "./routes/omnicheck", "OMNICHECK");
mount("/api/omnicheck/contracts", "./routes/apiContracts", "Contrats API");
mount("/api/omnicheck/reserve-fund", "./routes/reserveFund", "Fonds de réserve OMNIPAY");
mount("/api/manual", "./routes/manualPayments", "Paiements manuels");
mount("/api/email-otp", "./routes/emailOtp", "OTP e-mail");
mount("/api/email-diag", "./routes/emailDiag", "Diagnostic e-mail (admin)");
mount("/api/fund", "./routes/fundManager", "Gestionnaire de fonds et risque (admin)");
mount("/api/markets", "./routes/markets", "Marchés crypto (lecture seule)");
mount("/api/challenges", "./routes/challenges", "Défis clients");
mount("/api/goals", "./routes/goals", "Objectif du mois (admin)");
mount("/api/orders", "./routes/orders", "Ordres de paiement (IA rédige, marchands exécutent)");
mount("/api/admin", "./routes/adminDash", "Tableau de bord admin");
mount("/api/ledger", "./routes/ledger", "Ledger central");
mount("/api/schema-inspect", "./routes/schemaInspect", "Inspection schéma READ-ONLY");
mount("/api/services", "./routes/servicesCatalog", "Catalogue des services (lecture seule)");
mount("/api/compliance", "./routes/compliance", "Conformité");
mount("/api", "./routes/accountIds", "Identifiants et reçus");
mount("/api/coingate", "./routes/coingate", "CoinGate");
mount("/api/binance-pay", "./routes/binancePay", "Binance Pay");
mount("/api/treasury", "./routes/treasury", "Trésorerie (PI-SPI + MetaMask)");
mount("/api/treasury-accounts", "./routes/treasuryAccounts", "Trésoreries externes OMNIPAY");
mount("/api/omnicash", "./routes/omnicash", "OMNICASH (agents)");
mount("/api/momo", "./routes/momo", "MTN MoMo (dépôts et suivi des retraits)");
mount("/api/channels", "./routes/channels", "Canaux entrants indépendants (PI-SPI, Mobile Money)");
mount("/api/platform", "./routes/platform", "Plateforme développeur");
mount("/api/partner-lead", "./routes/partnerLead", "Formulaire partenaire");
mount("/api/pispi", "./routes/pispiBridge", "Brancheur PI-SPI (crédit automatique plafonné)");
mount("/api/activity", "./routes/activity", "Clients et activité (admin, lecture seule)");
mount("/api/vn", "./routes/virtualNumbers", "Numéros virtuels (SMS)");
mount("/api/exchange", "./routes/exchange", "OMNICHANGE (portefeuille crypto)");
mount("/api/cryptowallets", "./routes/cryptoWallets", "OMNIWALLET : 10 adresses crypto par client");
mount("/api/cards", "./routes/cards", "Cartes virtuelles OMNIPAY");
mount("/api/recon", "./routes/reconcile", "Réconciliation (fonds suspendus)");
mount("/api/daily", "./routes/daily", "Du jour (cartes quotidiennes)");
mount("/api/omnitrade", "./routes/omnitrade", "OMNITRADE (bourse des produits locaux)");
mount("/api/keys", "./routes/keysStatus", "État des clés API (admin)");
mount("/api/pawapay", "./routes/pawapay", "PawaPay (Mobile Money MTN et Moov)");
mount("/api/p2p", "./routes/p2p", "Binance P2P (lecture)");
mount("/api/cashin", "./routes/feexpayCashin", "Encaissement mobile (adresse neutre, le prestataire reste invisible)");
mount("/api/feexpay", "./routes/feexpayHook", "Webhooks prestataire (signature vérifiée, statut relu avant tout crédit)");
mount("/api/omnigift", "./routes/omnigift", "OMNIGIFT (cartes cadeaux)");
mount("/api/olatounde", "./routes/olatounde", "OLATOUNDE (assistante client)");
mount("/api/p2pdesk", "./routes/p2pdesk", "Bureau P2P (garde-fou libération)");
mount("/api/linked", "./routes/linkedAccounts", "Comptes reliés (retraits vers vos comptes)");
mount("/api/cashdesk", "./routes/cashdesk", "Bureau Cash OMNIXPAY (retraits espèces sous séquestre)");
mount("/api/automove", "./routes/autoMove", "Automatisation des mouvements (paie, relance, fonds)");
mount("/api/guestpay", "./routes/guestPay", "Paiement invité par Mobile Money (sans compte)");
mount("/api/cashiers", "./routes/cashiers", "Caissiers (encaisser pour un commerce, sans voir le solde)");
mount("/api/pay", "./routes/payRequests", "Demandes de paiement par QR/lien (usage unique, expiration)");
mount("/api/web3", "./routes/web3", "Web3");
mount("/api", "./routes/binance", "Binance");

// =========================
// Erreurs
// =========================

app.use((req, res) => {
  res.status(404).json({ success: false, message: "Route introuvable" });
});

app.use((err, req, res, next) => {
  console.error("ERREUR_SERVEUR", err && err.message ? err.message : err);
  if (res.headersSent) return next(err);
  res.status(500).json({ success: false, message: "Erreur serveur" });
});

process.on("unhandledRejection", (reason) => {
  console.error("UNHANDLED_REJECTION", reason && reason.message ? reason.message : reason);
});
process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT_EXCEPTION", err && err.stack ? err.stack : err);
});

// =========================
// Démarrage
// =========================

const PORT = process.env.PORT || 3000;

console.log("PAYDUNYA_MASTER_KEY:", !!process.env.PAYDUNYA_MASTER_KEY);
console.log("PAYDUNYA_PRIVATE_KEY:", !!process.env.PAYDUNYA_PRIVATE_KEY);
console.log("PAYDUNYA_TOKEN:", !!process.env.PAYDUNYA_TOKEN);
console.log("PAYDUNYA_PUBLIC_KEY:", !!process.env.PAYDUNYA_PUBLIC_KEY);
console.log("PAYDUNYA_MODE:", process.env.PAYDUNYA_MODE);
console.log("ADMIN_KEY:", !!process.env.ADMIN_KEY);
console.log("DATABASE_URL:", !!process.env.DATABASE_URL);

app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("OMNIPAY BACKEND V2.0 DEMARRE");
  console.log(`PORT : ${PORT}`);
  console.log("================================");
  try { require("./routes/ledger").startScheduler(); } catch (err) { console.error("[LEDGER] non démarré :", err.message); }
  try { require("./routes/compliance").startScheduler(); } catch (err) { console.error("[CONFORMITÉ] non démarré :", err.message); }
  try { require("./routes/treasury").startScheduler(); } catch (err) { console.error("[TRÉSORERIE] non démarré :", err.message); }
  try { require("./routes/momo").startScheduler(); } catch (err) { console.error("[MOMO] non démarré :", err.message); }
  try { require("./routes/omnicheck").startScheduler(); } catch (err) { console.error("[OMNICHECK] non démarré :", err.message); }
});
