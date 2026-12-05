#!/usr/bin/env bash
# Test RÉEL FedaPay depuis le terminal (500 F par défaut). Usage :
#   export FEDAPAY_SECRET_KEY='sk_live_...'     # ne jamais le coller dans un chat
#   bash scripts/test-fedapay.sh 01XXXXXXXX mtn_benin 500
# Opérateurs (mode) à essayer : mtn_benin, moov_benin, celtiis_bj
set -u
PHONE="${1:?numéro béninois sans +229}"; MODE="${2:-mtn_benin}"; AMT="${3:-500}"
KEY="${FEDAPAY_SECRET_KEY:?définir FEDAPAY_SECRET_KEY}"
BASE="https://api.fedapay.com/v1"; [[ "$KEY" == sk_sandbox_* ]] && BASE="https://sandbox-api.fedapay.com/v1"
H=(-H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -H "Accept: application/json")
echo "== 1) création de la transaction ($AMT F)"
R=$(curl -s -w '\nHTTP %{http_code}' "${H[@]}" -X POST "$BASE/transactions" -d "{\"description\":\"Test OMNIPAY\",\"amount\":$AMT,\"currency\":{\"iso\":\"XOF\"},\"customer\":{\"firstname\":\"Test\",\"lastname\":\"Omnipay\",\"phone_number\":{\"number\":\"$PHONE\",\"country\":\"bj\"}}}")
echo "$R"
ID=$(echo "$R" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2); [ -z "$ID" ] && { echo "Pas d'identifiant : copiez le message ci-dessus."; exit 1; }
echo "== 2) jeton"; T=$(curl -s "${H[@]}" -X POST "$BASE/transactions/$ID/token"); echo "$T"
TOK=$(echo "$T" | grep -o '"token":"[^"]*"' | head -1 | cut -d'"' -f4)
echo "== 3) demande sur le téléphone (mode $MODE)"
curl -s -w '\nHTTP %{http_code}\n' "${H[@]}" -X POST "$BASE/transactions/$MODE" -d "{\"token\":\"$TOK\",\"phone_number\":{\"number\":\"$PHONE\",\"country\":\"bj\"}}"
echo "== 4) statut (après avoir validé sur le téléphone)"; sleep 25
curl -s "${H[@]}" "$BASE/transactions/$ID" | grep -o '"status":"[^"]*"' | head -1
