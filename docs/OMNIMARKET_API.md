## Accès : contrat obligatoire

Une clé API ne fonctionne qu'après **signature du contrat** (application OMNIPAY > API) puis **validation par OMNIPAY** (OMNICHECK > Contrats API).
Avant validation, l'API répond `403` avec `code` = `contract_required`, `contract_pending`, `contract_suspended` ou `contract_rejected`.
Chaque contrat a un **plafond journalier** (défaut 2 000 000 FCFA, variable `API_DEFAULT_DAY_CAP_XOF`) : au-delà, `429` avec `code: "daily_cap"`.
Une demande sans montant compte pour le montant maximum dans ce plafond.

# Payer avec OMNIPAY (MTN / Moov / Celtiis) sur OMNIMARKET

1. Dans OMNIPAY : créer une clé API (`opk_live_…`, affichée une seule fois). La garder côté serveur OMNIMARKET, jamais dans le navigateur.
2. À chaque commande : `POST https://www.omnipay-bj.com/api/v1/payment-requests`
   en-tête `Authorization: Bearer opk_live_…`, corps JSON :
   `{ "amount": 15000, "reference": "CMD-1042", "note": "Commande 1042", "callbackUrl": "https://omnimarket.../webhooks/omnipay", "returnUrl": "https://omnimarket.../merci?cmd=1042", "hours": 24 }`
   Réponse : `{ token, link, ... }` -> rediriger le client vers `link`. Même `reference` = même demande (pas de doublon).
3. Le client se connecte à OMNIPAY, paie avec son solde (alimenté par MTN, Moov ou Celtiis), puis est renvoyé sur `returnUrl`.
4. OMNIPAY appelle `callbackUrl` (POST JSON, 4 essais) : `{ event: "payment.completed", token, reference, amount, currency: "XOF", paidAt, receiptRef }`.
   Vérifier la signature : en-têtes `X-Omnipay-Timestamp` et `X-Omnipay-Signature` ;
   signature = HMAC-SHA256, clé = SHA-256 (hex) de la clé API, message = `timestamp + "." + corps brut`.
5. Avant de livrer, relire `GET /api/v1/payment-requests/:token` (statut `paid`) : le webhook n'est qu'un signal.
