"""Client Python OMNIPAY pour OMNIMARKET (serveur uniquement : la clé API ne doit JAMAIS être dans le navigateur).
Dépendance : requests.  Variables d'environnement : OMNIPAY_API_KEY (opk_live_...), OMNIPAY_BASE (défaut https://www.omnipay-bj.com)
"""
import hashlib, hmac, os, time
import requests

BASE = os.environ.get("OMNIPAY_BASE", "https://www.omnipay-bj.com").rstrip("/")
API_KEY = os.environ.get("OMNIPAY_API_KEY", "")


def _h():
    return {"Authorization": "Bearer " + API_KEY, "Content-Type": "application/json"}


def create_payment(amount, reference, note="", callback_url=None, return_url=None, hours=24):
    """Crée (ou retrouve, si la même reference existe) une demande de paiement. Rediriger le client vers ['link']."""
    body = {"amount": int(amount), "reference": reference, "note": note, "hours": hours}
    if callback_url: body["callbackUrl"] = callback_url
    if return_url: body["returnUrl"] = return_url
    r = requests.post(BASE + "/api/v1/payment-requests", json=body, headers=_h(), timeout=20)
    r.raise_for_status()
    return r.json()


def get_payment(token):
    """Relire le statut (open / paid / expired / cancelled). À faire AVANT de livrer la commande."""
    r = requests.get(f"{BASE}/api/v1/payment-requests/{token}", headers=_h(), timeout=20)
    r.raise_for_status()
    return r.json()


def verify_webhook(raw_body: bytes, headers, api_key=None, max_age=600):
    """Vérifie la signature d'un webhook. raw_body = corps BRUT reçu (bytes). Retourne True/False."""
    key_hash = hashlib.sha256((api_key or API_KEY).encode()).hexdigest()
    ts = headers.get("X-Omnipay-Timestamp", ""); sig = headers.get("X-Omnipay-Signature", "")
    if not ts.isdigit() or abs(time.time() - int(ts)) > max_age:
        return False
    expected = hmac.new(key_hash.encode(), f"{ts}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, sig)

# Exemple Flask :
#   @app.post("/webhooks/omnipay")
#   def hook():
#       if not verify_webhook(request.get_data(), request.headers): return "", 401
#       p = get_payment(request.get_json()["token"])
#       if p["status"] == "paid": marquer_commande_payee(p["reference"])
#       return "", 200
