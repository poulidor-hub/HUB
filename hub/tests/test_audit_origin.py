# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Traçabilité d'origine hub-mcp dans l'audit du Hub (chantier 1, groupe B).

Couvre, par tâches successives dans ce fichier :
1. Colonne `audit_logs.origin` (migration 079) : présence ORM, écriture/relecture,
   NULL pour les writers qui ne la renseignent pas (mint M2M partagé, etc.).
2. Capture du header `X-Hub-Via` sanitisée en middleware (`request.state.hub_via`,
   `sanitise_via`).
3. Entrée `action="mcp_request"` écrite par le middleware pour toute requête
   portant X-Hub-Via (toutes méthodes), avec acteur résolu et statut réponse.
4. Persistance de l'origine par `log_action` (writers sémantiques).
5. Exposition API : champ `origin`, filtre `?origin=` (match exact / `none`
   pour « sans origine »), colonne « Origine » de l'export CSV.
"""
import csv
import io
import pytest
from sqlalchemy import select

from app.main import sanitise_via
from app.models import AuditLog


# =============================================================================
# 1. Colonne origin (migration 079 — le schéma des tests vient de create_all)
# =============================================================================


@pytest.mark.asyncio
async def test_audit_log_accepts_origin(async_session):
    """Une entrée avec origin='hub-mcp' et une sans : les deux relues telles quelles."""
    with_origin = AuditLog(action="mcp_request", target="GET /api/apps/", origin="hub-mcp")
    without_origin = AuditLog(action="login", target="testuser")
    async_session.add(with_origin)
    async_session.add(without_origin)
    await async_session.commit()

    result = await async_session.execute(select(AuditLog).order_by(AuditLog.id))
    logs = list(result.scalars().all())

    assert len(logs) == 2
    by_action = {log.action: log for log in logs}
    assert by_action["mcp_request"].origin == "hub-mcp"
    # Pas de backfill, pas de default : les writers muets restent à NULL.
    assert by_action["login"].origin is None


# =============================================================================
# 2. Capture X-Hub-Via sanitisée en middleware (sanitise_via + request.state)
# =============================================================================


def test_sanitise_via_accepts_hub_mcp():
    assert sanitise_via("hub-mcp") == "hub-mcp"


def test_sanitise_via_accepts_charset_complet():
    """Toute la classe autorisée [a-zA-Z0-9._-] passe, aux bornes de longueur."""
    assert sanitise_via("Hub.MCP-proxy_01") == "Hub.MCP-proxy_01"
    assert sanitise_via("a" * 50) == "a" * 50  # borne haute exacte
    assert sanitise_via("a") == "a"  # borne basse


def test_sanitise_via_rejects_and_truncates():
    assert sanitise_via("a" * 80) == "a" * 50  # tronqué à la taille de la colonne
    assert sanitise_via("bad value!") is None  # espace/! interdits
    assert sanitise_via(None) is None
    assert sanitise_via("") is None


@pytest.mark.asyncio
async def test_middleware_sets_hub_via(client):
    """Toute requête portant X-Hub-Via traverse le middleware sans heurt ; la
    valeur capturée est vérifiée indirectement en section 3 (entrée mcp_request)."""
    resp = await client.get("/api/health", headers={"X-Hub-Via": "hub-mcp"})
    assert resp.status_code == 200
    # Header falsifié : sanitisé à l'entrée (aucun crash, aucune fuite du brut).
    resp = await client.get("/api/health", headers={"X-Hub-Via": "x" * 100 + "!"})
    assert resp.status_code == 200
    # Absent : la vie continue sans origine.
    resp = await client.get("/api/health")
    assert resp.status_code == 200


# =============================================================================
# 3. Entrée mcp_request écrite par le middleware (toute requête X-Hub-Via)
# =============================================================================


async def _mcp_request_rows(async_session) -> list[AuditLog]:
    result = await async_session.execute(
        select(AuditLog).where(AuditLog.action == "mcp_request")
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_mcp_request_logged_with_origin(client, async_session, admin_token, admin_user):
    """GET /api/apps/ avec X-Hub-Via : 1 entrée mcp_request, origin, cible, acteur."""
    resp = await client.get(
        "/api/apps/",
        headers={"X-Hub-Via": "hub-mcp", "Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200

    rows = await _mcp_request_rows(async_session)
    assert len(rows) == 1
    row = rows[0]
    assert row.origin == "hub-mcp"
    assert row.target.startswith("GET /api/apps")
    assert row.request_method == "GET"
    assert row.request_path == "/api/apps/"
    assert row.response_status == 200
    assert row.duration_ms is not None
    # Acteur résolu depuis le Bearer (décodage signature, sans rejet d'exp.)
    assert row.user_id == admin_user.id
    assert row.service_account_id is None


@pytest.mark.asyncio
async def test_no_hub_via_means_no_mcp_request_row(client, async_session, admin_token):
    """Sans X-Hub-Via : aucune entrée mcp_request (accès direct au Hub)."""
    resp = await client.get(
        "/api/apps/",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200
    assert await _mcp_request_rows(async_session) == []


@pytest.mark.asyncio
async def test_mcp_request_logged_on_error_status(client, async_session):
    """Le statut réponse (erreur comprise) est tracé, jamais leveur de 500."""
    resp = await client.get("/api/inexistant", headers={"X-Hub-Via": "hub-mcp"})
    assert resp.status_code == 404

    rows = await _mcp_request_rows(async_session)
    assert len(rows) == 1
    assert rows[0].response_status == 404
    assert rows[0].target == "GET /api/inexistant"


@pytest.mark.asyncio
async def test_forged_via_sanitised(client, async_session, admin_token):
    """X-Hub-Via falsifié : tronqué à 50, jamais le brut ni un rejet dur."""
    resp = await client.get(
        "/api/apps/",
        headers={"X-Hub-Via": "x" * 100 + "!", "Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200

    rows = await _mcp_request_rows(async_session)
    assert len(rows) == 1
    assert rows[0].origin == "x" * 50


# -----------------------------------------------------------------------------
# 3bis. Exception non gérée du handler : l'entrée mcp_request reste écrite
# (review finale chantier 1 — une requête hub-mcp qui crash ne doit pas être
# aveugle à son origine ; le handler 500 tourne dans ServerErrorMiddleware,
# HORS middleware : sans rattrapage, l'audit ne s'exécuterait jamais).
# -----------------------------------------------------------------------------


@pytest.fixture
def route_qui_leve():
    """Route de test qui lève toujours : ajoutée au router le temps du test,
    retirée ensuite (aucune trace dans l'app réelle ni dans les autres tests)."""
    from fastapi.routing import APIRoute

    from app.main import app as hub_app

    async def _boom():
        raise RuntimeError("boom c1")

    route = APIRoute(
        "/api/__test_boom__", _boom, methods=["GET"], include_in_schema=False
    )
    hub_app.router.routes.append(route)
    try:
        yield "/api/__test_boom__"
    finally:
        hub_app.router.routes.remove(route)


@pytest.mark.asyncio
async def test_mcp_request_logged_on_unhandled_exception(
    client, async_session, route_qui_leve
):
    """Handler qui lève + X-Hub-Via : 1 entrée mcp_request avec le statut 500
    réel, bien que call_next n'ait jamais retourné de réponse."""
    with pytest.raises(RuntimeError, match="boom c1"):
        await client.get(route_qui_leve, headers={"X-Hub-Via": "hub-mcp"})

    rows = await _mcp_request_rows(async_session)
    assert len(rows) == 1
    assert rows[0].response_status == 500
    assert rows[0].origin == "hub-mcp"
    assert rows[0].request_path == route_qui_leve


@pytest.mark.asyncio
async def test_unhandled_exception_without_via_writes_no_row(
    client, async_session, route_qui_leve
):
    """Sans X-Hub-Via : un handler qui lève ne produit PAS d'entrée
    mcp_request (le chemin d'exception n'écrit que pour les requêtes marquées)."""
    with pytest.raises(RuntimeError, match="boom c1"):
        await client.get(route_qui_leve)
    assert await _mcp_request_rows(async_session) == []


@pytest.mark.asyncio
async def test_unhandled_exception_client_still_gets_standard_500(
    client, async_session, route_qui_leve
):
    """La réponse client reste un 500 standard : l'exception n'est JAMAIS
    avalée par l'audit. Vérifié avec un transport ASGI qui renvoie la réponse
    d'erreur (raise_app_exceptions=False) au lieu de re-lever côté client."""
    from httpx import ASGITransport, AsyncClient

    from app.main import app as hub_app

    transport = ASGITransport(app=hub_app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://test") as raw:
        resp = await raw.get(route_qui_leve, headers={"X-Hub-Via": "hub-mcp"})
    assert resp.status_code == 500

    rows = await _mcp_request_rows(async_session)
    assert len(rows) == 1
    assert rows[0].response_status == 500


# =============================================================================
# 4. log_action persiste l'origine (writers sémantiques via request)
# =============================================================================


async def _login_entries(async_session) -> list[AuditLog]:
    result = await async_session.execute(
        select(AuditLog).where(AuditLog.action == "login")
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_log_action_persists_origin_on_semantic_entry(client, async_session, test_user):
    """Login password avec X-Hub-Via : l'entrée sémantique login porte origin."""
    resp = await client.post(
        "/api/auth/token",
        data={"grant_type": "password", "username": "testuser", "password": "testpass123"},
        headers={"X-Hub-Via": "hub-mcp"},
    )
    assert resp.status_code == 200

    entries = await _login_entries(async_session)
    assert len(entries) == 1
    assert entries[0].origin == "hub-mcp"

    # Effet bord assumé (chantier 1) : la requête a AUSSI produit l'entrée
    # technique du middleware (2 entrées au total pour ce login).
    assert len(await _mcp_request_rows(async_session)) == 1


@pytest.mark.asyncio
async def test_log_action_without_via_keeps_origin_null(client, async_session, test_user):
    """Sans X-Hub-Via : l'entrée sémantique ne porte PAS d'origine."""
    resp = await client.post(
        "/api/auth/token",
        data={"grant_type": "password", "username": "testuser", "password": "testpass123"},
    )
    assert resp.status_code == 200

    entries = await _login_entries(async_session)
    assert len(entries) == 1
    assert entries[0].origin is None
    assert await _mcp_request_rows(async_session) == []


@pytest.mark.asyncio
async def test_direct_writer_keeps_origin_null(async_session):
    """Writer en construction directe (mint M2M partagé, pas de request) :
    ne casse pas, origin reste NULL — volontairement inchangé (chantier 1)."""
    mint_entry = AuditLog(
        action="service_account_login",
        target="SA partagé",
        ip_address="10.0.0.9",
        user_agent="hub-mcp-tests/1.0",
    )
    async_session.add(mint_entry)
    await async_session.commit()
    await async_session.refresh(mint_entry)
    assert mint_entry.origin is None


# =============================================================================
# 5. API audit : champ origin, filtre ?origin=, colonne CSV
# =============================================================================


async def _seed_origin_logs(async_session):
    """2 entrées origin='hub-mcp' (actions distinctes) + 1 sans origine."""
    seeded = [
        AuditLog(action="mcp_request", target="GET /api/apps/", origin="hub-mcp"),
        AuditLog(action="login", target="testuser", origin="hub-mcp"),
        AuditLog(action="access_app", target="test-app", origin=None),
    ]
    async_session.add_all(seeded)
    await async_session.commit()
    for entry in seeded:
        await async_session.refresh(entry)
    return seeded


@pytest.mark.asyncio
async def test_api_logs_return_origin(client, async_session, admin_token):
    """Chaque entrée du payload expose son champ origin (tel quel, NULL inclus)."""
    seeded = await _seed_origin_logs(async_session)
    resp = await client.get(
        "/api/audit/logs?days=30",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200
    logs = resp.json()["logs"]
    by_id = {log["id"]: log for log in logs}
    for entry in seeded:
        assert by_id[entry.id]["origin"] == entry.origin


@pytest.mark.asyncio
async def test_api_logs_filter_by_origin(client, async_session, admin_token):
    """?origin=hub-mcp : match exact, seules ces entrées sont retournées."""
    await _seed_origin_logs(async_session)
    resp = await client.get(
        "/api/audit/logs?days=30&origin=hub-mcp",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["total_count"] == 2
    assert {log["action"] for log in body["logs"]} == {"mcp_request", "login"}
    assert all(log["origin"] == "hub-mcp" for log in body["logs"])


@pytest.mark.asyncio
async def test_api_logs_filter_origin_null(client, async_session, admin_token):
    """?origin=none (param dédié « sans origine ») : que les entrées à NULL."""
    await _seed_origin_logs(async_session)
    resp = await client.get(
        "/api/audit/logs?days=30&origin=none",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["total_count"] == 1
    assert body["logs"][0]["action"] == "access_app"
    assert body["logs"][0]["origin"] is None


@pytest.mark.asyncio
async def test_csv_export_contains_origin_column(client, async_session, admin_token):
    """Export CSV : colonne « Origine » entre Utilisateur et Action ;
    valeur vide pour une entrée sans origine."""
    seeded = await _seed_origin_logs(async_session)
    resp = await client.get(
        "/api/audit/export/logs?days=30",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200

    rows = list(csv.reader(io.StringIO(resp.text), delimiter=";"))
    header = rows[0]
    assert header[1] == "Utilisateur"
    assert header[2] == "Origine"
    assert header[3] == "Action"

    origins_in_data = {row[2] for row in rows[1:]}
    assert "hub-mcp" in origins_in_data
    assert "" in origins_in_data  # entrée sans origine → cellule vide
