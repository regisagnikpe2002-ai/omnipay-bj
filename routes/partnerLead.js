"use strict";
// Formulaire « Devenir partenaire » : validation, anti-spam (champ piège), puis e-mail à l'administrateur.
const express = require("express");
const router = express.Router();
const { sendMail } = require("../lib/mailer");

const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clean = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n);
const TYPES = ["Banque", "Agrégateur", "Commerçant", "Développeur", "Autre"];

router.post("/", async (req, res) => {
  try {
    const b = req.body || {};
    if (clean(b.website, 50)) return res.json({ ok: true }); // champ piège rempli : on ignore sans bruit
    const d = {
      type: clean(b.type, 20), nom: clean(b.nom, 100), entreprise: clean(b.entreprise, 120), tel: clean(b.tel, 30),
      email: clean(b.email, 120), ville: clean(b.ville, 100), message: clean(b.message, 1500),
    };
    if (!TYPES.includes(d.type) || !d.nom || !d.entreprise || !d.tel || !d.email || !d.ville || !d.message) return res.status(400).json({ error: "Veuillez remplir tous les champs." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(d.email)) return res.status(400).json({ error: "Adresse e-mail invalide." });
    if (!/^[+0-9 ().-]{8,30}$/.test(d.tel)) return res.status(400).json({ error: "Numéro de téléphone invalide." });
    if (b.consent !== true && b.consent !== "true" && b.consent !== "on") return res.status(400).json({ error: "Veuillez accepter d'être recontacté." });

    const rows = [["Type", d.type], ["Nom", d.nom], ["Entreprise", d.entreprise], ["Téléphone / WhatsApp", d.tel], ["E-mail", d.email], ["Ville / Pays", d.ville], ["Message", d.message]]
      .map(([k, v]) => `<tr><td style="padding:6px 12px;font-weight:700;vertical-align:top">${k}</td><td style="padding:6px 12px">${esc(v).replace(/\n/g, "<br>")}</td></tr>`).join("");
    const to = process.env.PARTNER_LEAD_TO || process.env.ADMIN_NOTIFY_EMAIL || process.env.EMAIL_USER || process.env.SMTP_USER;
    const sent = await sendMail(to, "Nouvelle demande de partenariat : " + d.entreprise, `<table style="font-family:Arial,sans-serif;font-size:14px;border-collapse:collapse">${rows}</table>`);
    console.log("[partenaire] demande reçue :", d.type, "-", d.entreprise, "- e-mail envoyé :", sent);
    if (!sent) return res.status(503).json({ error: "Service momentanément indisponible. Écrivez-nous directement par e-mail." });
    res.json({ ok: true });
  } catch (e) {
    console.error("[partenaire]", e.message);
    res.status(500).json({ error: "Une erreur est survenue. Réessayez plus tard." });
  }
});
module.exports = router;
