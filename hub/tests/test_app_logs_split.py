# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Contrat logs « split 30/70 » — AppLogsResponse.lines est une LISTE de lignes.

Avant : lines était la chaîne brute (le front splittait lui-même). Après :
decode → slice 10 000 derniers caractères → splitlines() côté backend
(routes/apps_health.py get_app_logs). Le front consomme data.lines directement
(Array.isArray — admin-app-detail.js). Le fake conteneur est neutre (slug
app-alpha, jamais un vrai nom d'app du parc).
"""
from datetime import datetime, timezone
from unittest.mock import patch

from app.models import Application
from app.routes import apps_health


class _FakeContainer:
    """Conteneur docker-py minimal : ne répond qu'à logs()/name."""

    def __init__(self, payload: bytes, name: str = "app-alpha-api-1"):
        self._payload = payload
        self.name = name

    def logs(self, tail=100, stdout=True, stderr=True):
        return self._payload


class _ScannerOff:
    """docker_scanner éteint : la route passe par find_containers_for_app."""

    is_available = False
    client = None


async def _make_app(async_session, slug: str = "app-alpha") -> None:
    async_session.add(Application(
        name="App Alpha",
        slug=slug,
        description="Fixture neutre",
        icon="bi-box",
        color="#0d6efd",
        api_url="http://app-alpha-api:9001",
        frontend_url="http://app-alpha:4201",
        callback_url=None,
        is_active=True,
        requires_auth=True,
        created_at=datetime.now(timezone.utc),
    ))
    await async_session.commit()


async def test_lines_is_list_of_strings(client, admin_token, async_session):
    """Contrat principal : lines est une liste, une entrée par ligne."""
    await _make_app(async_session)
    payload = b"ligne-un\nligne-deux\nligne-trois\n"
    with patch.object(apps_health, "docker_scanner", _ScannerOff()), \
         patch.object(apps_health, "find_containers_for_app",
                      lambda slug: [_FakeContainer(payload)]):
        resp = await client.get(
            "/api/apps/app-alpha/logs",
            headers={"Authorization": f"Bearer {admin_token}"},
        )

    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert isinstance(data["lines"], list)
    assert all(isinstance(line, str) for line in data["lines"])
    assert data["lines"] == ["ligne-un", "ligne-deux", "ligne-trois"]


async def test_lines_truncated_to_last_10000_chars(client, admin_token, async_session):
    """Fenêtre conservée : les 10 000 DERNIERS caractères, puis splitlines.

    Le dépassement est volontairement en tête (9 500 x) : garder « les
    derniers » doit préserver l'intégralité du corps numéroté de la fin,
    jamais le début du flux.
    """
    await _make_app(async_session)
    head = "x" * 9500 + "\n"
    body = "".join(f"l{i}\n" for i in range(400))  # total > 10 000 caractères
    payload = (head + body).encode("utf-8")
    with patch.object(apps_health, "docker_scanner", _ScannerOff()), \
         patch.object(apps_health, "find_containers_for_app",
                      lambda slug: [_FakeContainer(payload)]):
        resp = await client.get(
            "/api/apps/app-alpha/logs",
            headers={"Authorization": f"Bearer {admin_token}"},
        )

    assert resp.status_code == 200
    lines = resp.json()["lines"]
    assert isinstance(lines, list)
    # Le corps (fin du flux) est intégralement préservé → fenêtre « derniers »
    assert lines[1:] == [f"l{i}" for i in range(400)]
    # Le dépassement a été rogné en tête : première ligne = x tronqués, sans « l »
    assert lines[0] and set(lines[0]) == {"x"}
    # Fenêtre bornée à 10 000 caractères (hors séparateurs devenus splitlines)
    assert sum(len(line) for line in lines) <= 10000


async def test_lines_handles_crlf_and_no_trailing_newline(client, admin_token, async_session):
    """CRLF et dernière ligne sans \\n : splitlines ne laisse pas de \\r traînant."""
    await _make_app(async_session)
    payload = b"crlf-1\r\ncrlf-2\r\nderniere"
    with patch.object(apps_health, "docker_scanner", _ScannerOff()), \
         patch.object(apps_health, "find_containers_for_app",
                      lambda slug: [_FakeContainer(payload)]):
        resp = await client.get(
            "/api/apps/app-alpha/logs",
            headers={"Authorization": f"Bearer {admin_token}"},
        )

    assert resp.status_code == 200
    assert resp.json()["lines"] == ["crlf-1", "crlf-2", "derniere"]
