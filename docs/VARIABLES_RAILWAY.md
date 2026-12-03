# Variables Railway : OMNIPAY (FedaPay + SMS)

| Variable | Obligatoire | Valeur / où la trouver |
|---|---|---|
| DATABASE_URL | Oui | Neon > ton projet > Connection string (commence par postgresql://) |
| JWT_ACCESS_SECRET | Oui | Texte aléatoire 64 caractères que tu inventes (connexion des clients) |
| JWT_REFRESH_SECRET | Oui | Autre texte aléatoire 64 caractères, différent du précédent |
| JWT_SECRET | Oui | Autre texte aléatoire 64 caractères |
| OTP_SECRET | Oui | Texte aléatoire de 32 caractères minimum |
| ADMIN_KEY | Oui | Mot de passe d'OMNICHECK, que tu choisis (long) |
| ADMIN_SESSION_SECRET | Oui | Texte aléatoire de 32 caractères minimum |
| ADMIN_TOTP_SECRET | Si double authentification | Clé de l'appli d'authentification (déjà utilisée sur Render) |
| PUBLIC_BASE_URL | Oui | https://omnipay-bj-production.up.railway.app (puis https://www.omnipay-bj.com) |
| FEDAPAY_SECRET_KEY | Oui | FedaPay > Développeurs > Clés API > Clé secrète LIVE (sk_live_…) |
| FEDAPAY_ENV | Oui | live |
| FEDAPAY_DEPOSITS | Recommandé | on |
| BREVO_API_KEY | Oui (e-mail + SMS) | Brevo > SMTP et API > Clés API (nouvelle clé, l'ancienne a fuité) |
| MAIL_FROM | Oui | "OMNIPAY" <adresse validée chez Brevo> |
| SMS_PROVIDER | SMS | brevo |
| SMS_SENDER | SMS | OMNIPAY (11 caractères max) |
| OTP_CHANNELS | SMS | sms |
| SMS_COUNTRY_CODE | Non | 229 (valeur par défaut) |
| PORT | Non | Railway le met seul |

Générer un secret : `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

À supprimer : SMTP_*, FOURNISSEUR_SMS (mal nommée), TWILIO_* (inutiles avec Brevo).
Les anciens soldes ne dépendent d'aucune de ces variables, mais DATABASE_URL doit être la même base Neon.
