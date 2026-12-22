# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests d'intégration — filtre anti-bruit du cycle auth sur les endpoints audit.

Task 2 du plan 2026-12-22-error-logs-auth-noise : les vues et endpoints des
logs d'erreurs HTTP masquent par défaut le bruit bénin du cycle auth
(error_type = "auth_cycle", marqué par app/error_noise.py — Task 1) tout en le
laissant TRACÉ en base (paramètre exclude_noise=false pour tout revoir) :

1. GET /api/audit/errors : total, lignes, noise_count et écho exclude_noise.
2. GET /api/audit/errors/stats : total, by_type et noise_count filtrés.
3. GET /api/audit/errors/new-count : le badge exclut le bruit (avec ET sans since).
4. GET /api/audit/export/errors : l'export CSV filtre pareil.
"""
import csv
import io
from datetime import timedelta

import pytest
from sqlalchemy import event

from app.models import ErrorLog, utcnow


@pytest.fixture(autouse=True)
def _sqlite_date_trunc(async_engine):
    """Équivalent SQLite de ``date_trunc('hour', ...)`` (fonction PostgreSQL).

    GET /api/audit/errors/stats agrège par heure via date_trunc — indisponible
    sous la SQLite de test (endpoint jamais couvert jusqu'ici). On enregistre
    une UDF qui tronque à l'heure ; l'endpoint sérialise indifféremment le
    datetime PostgreSQL ou la chaîne SQLite. Prod (PostgreSQL) inchangée.
    """
    def _date_trunc(fmt, value):
        if value is None:
            return None
        # "2026-12-22 02:31:40.123456" → "2026-12-22 02:00:00"
        return f"{value[:13]}:00:00"

    def _register(dbapi_conn, _record=None, _proxy=None):
        dbapi_conn.create_function("date_trunc", 2, _date_trunc)

    # « checkout » plutôt que « connect » : la fixture async_engine ouvre déjà
    # sa connexion de setup (create_all) avant nous — « connect » ne tirerait
    # plus, « checkout » s'applique à chaque emprunt, connexions comprises.
    event.listen(async_engine.sync_engine.pool, "checkout", _register)
    yield
    event.remove(async_engine.sync_engine.pool, "checkout", _register)


@pytest.fixture
async def seeded_noise_errors(async_session):
    """2 lignes de bruit auth_cycle (401 sur /api/auth/me) + 3 erreurs de signal (403, 500, 404)."""
    now = utcnow()
    rows = [
        ErrorLog(error_code=401, error_type="auth_cycle", error_message="Token expiré",
                 request_path="/api/auth/me", created_at=now - timedelta(minutes=1)),
        ErrorLog(error_code=401, error_type="auth_cycle", error_message="Token expiré",
                 request_path="/api/auth/me", created_at=now - timedelta(minutes=2)),
        ErrorLog(error_code=403, error_type="authorization",
                 request_path="/api/admin/users", created_at=now - timedelta(minutes=3)),
        ErrorLog(error_code=500, error_type="internal",
                 request_path="/api/apps", created_at=now - timedelta(minutes=4)),
        ErrorLog(error_code=404, error_type="http_exception",
                 request_path="/api/inconnu", created_at=now - timedelta(minutes=5)),
    ]
    async_session.add_all(rows)
    await async_session.commit()


async def _get(client, admin_token, url):
    return await client.get(url, headers={"Authorization": f"Bearer {admin_token}"})


@pytest.mark.asyncio
async def test_errors_default_excludes_noise(client, admin_token, seeded_noise_errors):
    """Défaut : le bruit auth_cycle est masqué mais compté dans noise_count."""
    resp = await _get(client, admin_token, "/api/audit/errors")
    assert resp.status_code == 200
    data = resp.json()

    assert data["total"] == 3
    assert all(e["error_type"] != "auth_cycle" for e in data["errors"])
    assert data["noise_count"] == 2
    assert data["exclude_noise"] is True


@pytest.mark.asyncio
async def test_errors_exclude_noise_false_shows_everything(client, admin_token, seeded_noise_errors):
    """exclude_noise=false : tout revient, y compris le bruit."""
    resp = await _get(client, admin_token, "/api/audit/errors?exclude_noise=false")
    assert resp.status_code == 200
    data = resp.json()

    assert data["total"] == 5
    assert data["exclude_noise"] is False
    types = {e["error_type"] for e in data["errors"]}
    assert "auth_cycle" in types


@pytest.mark.asyncio
async def test_errors_noise_count_ignores_error_type_filter(client, admin_token, seeded_noise_errors):
    """Ruling Task 2 : noise_count ignore le filtre error_type.

    error_type=authorization (défaut exclude_noise) : la liste ne rend que
    la 403 (total = 1) mais noise_count reste à 2 — le compteur de bruit ne
    reçoit JAMAIS le filtre error_type (sinon l'UI afficherait un bandeau
    « bruit masqué » à 0 et Type = auth_cycle + toggle off donnerait une
    table vide sans compteur). Ce test verrouille le ruling : il rougit si
    quelqu'un propage error_type au noise_query de GET /api/audit/errors.
    """
    resp = await _get(client, admin_token, "/api/audit/errors?error_type=authorization")
    assert resp.status_code == 200
    data = resp.json()

    assert data["total"] == 1
    assert [e["error_code"] for e in data["errors"]] == [403]
    assert data["noise_count"] == 2


@pytest.mark.asyncio
async def test_stats_default_excludes_noise(client, admin_token, seeded_noise_errors):
    """Stats : total et by_type hors bruit, noise_count compté à part."""
    resp = await _get(client, admin_token, "/api/audit/errors/stats")
    assert resp.status_code == 200
    data = resp.json()

    assert data["total"] == 3
    assert data["noise_count"] == 2
    assert all(entry["type"] != "auth_cycle" for entry in data["by_type"])


@pytest.mark.asyncio
async def test_stats_exclude_noise_false_shows_everything(client, admin_token, seeded_noise_errors):
    resp = await _get(client, admin_token, "/api/audit/errors/stats?exclude_noise=false")
    assert resp.status_code == 200
    data = resp.json()

    assert data["total"] == 5
    assert any(entry["type"] == "auth_cycle" and entry["count"] == 2 for entry in data["by_type"])


@pytest.mark.asyncio
async def test_new_count_excludes_noise_without_since(client, admin_token, seeded_noise_errors):
    """Badge « nouvelles erreurs » sans since : le bruit n'est pas compté."""
    resp = await _get(client, admin_token, "/api/audit/errors/new-count")
    assert resp.status_code == 200
    assert resp.json()["count"] == 3


@pytest.mark.asyncio
async def test_new_count_excludes_noise_with_since(client, admin_token, seeded_noise_errors):
    now = utcnow()
    since = (now - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    resp = await _get(client, admin_token, f"/api/audit/errors/new-count?since={since}")
    assert resp.status_code == 200
    assert resp.json()["count"] == 3


@pytest.mark.asyncio
async def test_new_count_exclude_noise_false_shows_everything(client, admin_token, seeded_noise_errors):
    now = utcnow()
    since = (now - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    resp = await _get(
        client, admin_token,
        f"/api/audit/errors/new-count?since={since}&exclude_noise=false",
    )
    assert resp.status_code == 200
    assert resp.json()["count"] == 5


@pytest.mark.asyncio
async def test_export_default_excludes_noise(client, admin_token, seeded_noise_errors):
    """Export CSV : 3 lignes de données hors bruit par défaut."""
    resp = await _get(client, admin_token, "/api/audit/export/errors")
    assert resp.status_code == 200
    rows = list(csv.reader(io.StringIO(resp.text), delimiter=";"))
    assert len(rows) == 4  # 1 en-tête + 3 données
    assert all(row[3] != "auth_cycle" for row in rows[1:])


@pytest.mark.asyncio
async def test_export_exclude_noise_false_shows_everything(client, admin_token, seeded_noise_errors):
    resp = await _get(client, admin_token, "/api/audit/export/errors?exclude_noise=false")
    assert resp.status_code == 200
    rows = list(csv.reader(io.StringIO(resp.text), delimiter=";"))
    assert len(rows) == 6  # 1 en-tête + 5 données
    assert any(row[3] == "auth_cycle" for row in rows[1:])
