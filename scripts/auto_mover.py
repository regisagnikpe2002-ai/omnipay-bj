#!/usr/bin/env python3
"""OMNIPAY — automatisation des mouvements d'argent (à planifier : Render > Cron Job, ex. toutes les 15 minutes).
Par défaut : ESSAI À BLANC (rien n'est envoyé). Ajouter --live pour envoyer pour de bon.
Variables : OMNIPAY_BASE (défaut https://www.omnipay-bj.com), AUTOMOVE_TOKEN (le même que dans le service web).
Usage : python3 scripts/auto_mover.py [--live] [--only sweep|payroll|funds]
Le serveur applique les mêmes contrôles que pour un client (limites, portail de sécurité, plafonds, pause OMNICHECK) et refuse tout si AUTOMOVE n'est pas « on ».
"""
import argparse, json, os, sys, time
import requests

BASE = os.environ.get("OMNIPAY_BASE", "https://www.omnipay-bj.com").rstrip("/")
TOKEN = os.environ.get("AUTOMOVE_TOKEN", "")


def call(step, live):
    for attempt in range(3):
        try:
            r = requests.post(f"{BASE}/api/automove/{step}", json={"live": bool(live)}, headers={"X-Automove-Token": TOKEN}, timeout=120)
            return r.status_code, (r.json() if r.content else {})
        except requests.RequestException as e:
            if attempt == 2:
                return 0, {"error": str(e)[:100]}
            time.sleep(5 * (attempt + 1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--live", action="store_true", help="envoyer pour de bon (sinon essai à blanc)")
    ap.add_argument("--only", choices=["sweep", "payroll", "funds"])
    a = ap.parse_args()
    if len(TOKEN) < 24:
        print("AUTOMOVE_TOKEN manquant ou trop court (24 caractères minimum).", file=sys.stderr); return 2
    bad = 0
    for step in ([a.only] if a.only else ["sweep", "payroll", "funds"]):
        code, d = call(step, a.live)
        print(f"[{step}] HTTP {code} " + json.dumps(d, ensure_ascii=False))
        if code != 200 or d.get("ok") is False:
            bad += 1
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
