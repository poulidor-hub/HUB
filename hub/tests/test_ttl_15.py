# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests du TTL access token « parc » (chantier c2 — tokens courts).

Chantier c2 (17/12/2026) : le défaut `Settings.access_token_expire_minutes`
passe de 480 (8 h) à 15 minutes, aligné sur le TTL OIDC externe. Ces tests
verrouillent :

1. Le défaut CODE à 15, isolé de l'environnement (`monkeypatch.delenv` pour
   la variable de processus ET `_env_file=None` pour le fichier `.env`) —
   le `.env` est gitigné et sa bascule est une opération controller, jamais
   un merge ; le test ne doit donc JAMAIS dépendre de sa valeur.
2. La durée effective d'un token de login : `exp − iat == 900` secondes.

Les sources committées (config.py, .env.example, docker-compose.yml,
install.sh) doivent rester alignées — cf. commentaire de config.py.
"""
import pytest
from httpx import AsyncClient

from app.config import Settings
from app.models import User
from tests.test_api_auth import decode_jwt_payload


def test_ttl_parc_est_15_minutes(monkeypatch):
    """Défaut CODE = 15 minutes, isolé de l'environnement (.env gitigné)."""
    monkeypatch.delenv("ACCESS_TOKEN_EXPIRE_MINUTES", raising=False)
    # _env_file=None : neutralise aussi le fichier .env (pattern de
    # test_security_config) — sinon la copie locale de test ferait passer
    # le test même avec un défaut code différent.
    assert Settings(_env_file=None).access_token_expire_minutes == 15


@pytest.mark.asyncio
async def test_login_token_dure_900s(client: AsyncClient, test_user: User):
    """Un token de login porte exp − iat == 900 s (15 min)."""
    response = await client.post(
        "/api/auth/token",
        data={
            "grant_type": "password",
            "username": "testuser",
            "password": "testpass123"
        }
    )

    assert response.status_code == 200, response.text
    payload = decode_jwt_payload(response.json()["access_token"])
    ttl_s = payload["exp"] - payload["iat"]
    assert ttl_s == 15 * 60, f"TTL login {ttl_s}s != 900s"
