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
