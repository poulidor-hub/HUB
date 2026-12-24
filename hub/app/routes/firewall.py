# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/firewall/ports — ports publiés par Docker.

Onglet « Firewall » de l'outil « Accès & routage » (§8 de la spec) : vue
technique en lecture seule des liaisons hôtes↔conteneurs (API Docker,
``container.ports``), synthèse « toutes interfaces vs IP précise » et
ports du Hub (réglages) pour repérer d'un coup d'œil ce qui est exposé.

Conduite tolérante : Docker absent ⇒ liste vide, la route répond 200
(aucun accès shell, aucune écriture — lecture seule).
"""
from fastapi import APIRouter, Depends

from app.auth import get_current_admin, get_settings
from app.docker_meta import container_app_slug, list_running_containers
from app.host_firewall import published_ports
from app.models import User

router = APIRouter(prefix="/api/admin/firewall", tags=["firewall"])


@router.get("/ports")
async def get_firewall_ports(
    _: User = Depends(get_current_admin),
):
    """Ports publiés par Docker + ports du Hub (réglages).

    Conteneurs via ``list_running_containers`` (client absent ou liste en
    échec ⇒ [] : Docker indisponible se voit à la synthèse vide, jamais
    une erreur) ; mappings/summary calculés par ``published_ports``
    (pur). ``hub_ports`` porte les réglages ``hub_api_port``,
    ``hub_frontend_port``, ``hub_https_port``, ``hub_https_enabled`` pour
    rapprocher les liaisons vues des services attendus du Hub."""
    containers = list_running_containers()
    result = published_ports(containers)
    settings = get_settings()
    return {
        "mappings": result["mappings"],
        "summary": result["summary"],
        "hub_ports": {
            "api": settings.hub_api_port,
            "frontend": settings.hub_frontend_port,
            "https": settings.hub_https_port,
            "https_enabled": settings.hub_https_enabled,
        },
    }
