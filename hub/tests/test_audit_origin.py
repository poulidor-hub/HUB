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
