# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests — règle anti-bruit du cycle auth (error_type « auth_cycle »).

Task 1 du chantier « filtre anti-bruit cycle auth »
(docs/DESIGN_LOGS_BRUIT_AUTH.md) :
1. `is_auth_cycle_noise` — règle pure (chemin × message, match exact) :
   couverture positive sur les 3 chemins self-service et négative sur les
   signaux de sécurité (« Token révoqué », « Utilisateur non trouvé », …)
   qui ne doivent JAMAIS être classés en bruit.
2. `is_ignored_probe_path` — la sonde /api/version est ignorée (match exact,
   pas de préfixe).
3. Marquage dans `http_exception_handler` : un 401 de cycle auth reçoit
   error_type="auth_cycle" (l'insertion DB reste inconditionnelle — aucune
   perte d'audit), hors règle il reste "authentication" ; les 404 de la
   sonde /api/version ne sont plus loggés.
"""
import base64

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.error_noise import is_auth_cycle_noise, is_ignored_probe_path
from app.models import ErrorLog


# Chemins self-service du cycle auth (cf. app/error_noise.py)
AUTH_CYCLE_PATHS = ("/api/auth/me", "/api/auth/token", "/api/auth/token/refresh")

# Messages de cycle auth valables sur les 3 chemins
AUTH_CYCLE_MESSAGES = (
    "Token expiré",
    "Token invalide",
    "Refresh token invalide ou expiré",
    "Not authenticated",
)


async def _error_logs(async_session) -> list[ErrorLog]:
    result = await async_session.execute(select(ErrorLog))
    return list(result.scalars().all())


def _forged_signature_token() -> str:
    """JWT bien formé (3 segments base64url, header/payload réels) mais
    signature invalide : verify_token → 401 « Token invalide » — le cas
    nominal du cycle auth (token expiré rejoué après refresh)."""
    from app.auth import create_access_token

    token, _, _ = create_access_token(username="probe", apps={})
    header, payload, _signature = token.split(".")
    fake_sig = base64.urlsafe_b64encode(b"forged-signature").decode().rstrip("=")
    return f"{header}.{payload}.{fake_sig}"


class TestIsAuthCycleNoise:
    @pytest.mark.parametrize("path", AUTH_CYCLE_PATHS)
    @pytest.mark.parametrize("message", AUTH_CYCLE_MESSAGES)
    def test_positive_cycle_auth_messages(self, path, message):
        """4 messages de cycle × 3 chemins self-service = bruit."""
        assert is_auth_cycle_noise(path, message) is True

    def test_non_authentifie_only_on_me(self):
        """« Non authentifié » : bruit sur /api/auth/me UNIQUEMENT."""
        assert is_auth_cycle_noise("/api/auth/me", "Non authentifié") is True
        assert is_auth_cycle_noise("/api/auth/token", "Non authentifié") is False
        assert is_auth_cycle_noise("/api/auth/token/refresh", "Non authentifié") is False

    @pytest.mark.parametrize("path", AUTH_CYCLE_PATHS)
    @pytest.mark.parametrize("message", (
        "Token révoqué",
        "Utilisateur non trouvé",
        "Identifiants service account invalides",
        "Service account désactivé",
        "{'reason_key': 'x'}",  # detail structuré dict-like (porte hub-app.yaml)
    ))
    def test_negative_security_signals(self, path, message):
        """Signaux de sécurité et details structurés : JAMAIS du bruit."""
        assert is_auth_cycle_noise(path, message) is False

    @pytest.mark.parametrize("path", ("/api/users", "/api/events/stream"))
    @pytest.mark.parametrize("message", AUTH_CYCLE_MESSAGES)
    def test_negative_other_paths(self, path, message):
        """Tout chemin hors self-service auth reste hors règle (même message)."""
        assert is_auth_cycle_noise(path, message) is False


class TestIsIgnoredProbePath:
    def test_exact_version_path(self):
        assert is_ignored_probe_path("/api/version") is True

    @pytest.mark.parametrize("path", ("/api/version/xyz", "/api/versionxyz", "/api/apps/version"))
    def test_no_prefix_match(self, path):
        """Match EXACT : pas de préfixe, pas de sous-chemin."""
        assert is_ignored_probe_path(path) is False


class TestHandlerMarksAuthCycle:
    async def test_me_invalid_signature_marked_auth_cycle(
        self, client: AsyncClient, async_session
    ):
        """401 « Token invalide » sur /api/auth/me → error_type="auth_cycle".

        L'insertion DB reste inconditionnelle (aucune perte d'audit)."""
        resp = await client.get(
            "/api/auth/me",
            headers={"Authorization": f"Bearer {_forged_signature_token()}"},
        )
        assert resp.status_code == 401

        logs = await _error_logs(async_session)
        assert len(logs) == 1
        log = logs[0]
        assert log.error_code == 401
        assert log.error_type == "auth_cycle"
        assert log.request_path == "/api/auth/me"

    async def test_users_invalid_signature_stays_authentication(
        self, client: AsyncClient, async_session
    ):
        """Même token hors self-service auth (/api/users/) → "authentication".

        Garde-fou : le marquage ne déborde JAMAIS sur les autres chemins.
        (Route réelle : @router.get("/") sous préfixe /api/users — sans slash
        final, FastAPI répond 307 redirect et lève aucune HTTPException.)"""
        resp = await client.get(
            "/api/users/",
            headers={"Authorization": f"Bearer {_forged_signature_token()}"},
        )
        assert resp.status_code == 401

        logs = await _error_logs(async_session)
        assert len(logs) == 1
        assert logs[0].error_code == 401
        assert logs[0].error_type == "authentication"
        assert logs[0].request_path == "/api/users/"

    async def test_version_probe_not_logged(self, client: AsyncClient, async_session):
        """404 sonde /api/version : aucune ligne ErrorLog (exclusion en dur)."""
        resp = await client.get("/api/version")
        assert resp.status_code == 404

        logs = await _error_logs(async_session)
        assert logs == []

    async def test_other_api_404_still_logged(self, client: AsyncClient, async_session):
        """404 API quelconque : toujours loggé en "not_found" (match exact de
        la sonde — pas de préfixe /api/version*)."""
        resp = await client.get("/api/inexistant-autre")
        assert resp.status_code == 404

        logs = await _error_logs(async_session)
        assert len(logs) == 1
        assert logs[0].error_type == "not_found"

    # --- Non-émission SSE audit_updated pour le bruit (review I1) ---

    @staticmethod
    def _sse_counter():
        """Fake send_to_admins compteur : [(event_type, data), …]."""
        calls: list[tuple[str, dict | None]] = []

        async def _count_send_to_admins(event_type: str, data=None):
            calls.append((event_type, data))
            return 0

        return calls, _count_send_to_admins

    async def test_auth_cycle_emits_no_audit_updated_sse(
        self, client: AsyncClient, async_session, monkeypatch
    ):
        """Bruit auth_cycle (/api/auth/me, token invalide) : AUCUN audit_updated
        émis — le badge admin ne s'allume plus pour du bruit (design §2).

        L'insertion DB reste inconditionnelle (assertée par le test du dessus) ;
        seule la notification SSE temps réel est supprimée. Le patch vise la
        SOURCE (app.routes.events.send_to_admins) : l'import local de
        _log_error_to_db résout à l'appel, il voit donc le fake."""
        calls, fake = self._sse_counter()
        monkeypatch.setattr("app.routes.events.send_to_admins", fake)

        resp = await client.get(
            "/api/auth/me",
            headers={"Authorization": f"Bearer {_forged_signature_token()}"},
        )
        assert resp.status_code == 401

        # La ligne est bien tracée (marquée bruit), mais rien n'est émis.
        logs = await _error_logs(async_session)
        assert len(logs) == 1
        assert logs[0].error_type == "auth_cycle"
        assert len(calls) == 0

    async def test_non_noise_401_still_emits_audit_updated_sse(
        self, client: AsyncClient, async_session, monkeypatch
    ):
        """Contre-test : un 401 HORS règle (/api/users/ → "authentication")
        émet toujours audit_updated (le vrai signal ne doit pas être tu)."""
        calls, fake = self._sse_counter()
        monkeypatch.setattr("app.routes.events.send_to_admins", fake)

        resp = await client.get(
            "/api/users/",
            headers={"Authorization": f"Bearer {_forged_signature_token()}"},
        )
        assert resp.status_code == 401

        logs = await _error_logs(async_session)
        assert len(logs) == 1
        assert logs[0].error_type == "authentication"
        assert len(calls) == 1
        event_type, data = calls[0]
        assert event_type == "audit_updated"
        assert data == {"action": "new_errors", "count": 1}
