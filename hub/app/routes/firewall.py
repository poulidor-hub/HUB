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
import asyncio
from datetime import datetime, timezone

from fastapi import APIRouter, Depends

from app.auth import get_current_admin, get_settings
from app.docker_meta import container_app_slug, list_running_containers
from app.host_firewall import published_ports, read_rules
from app.models import User
from app.routes.updates import proxy_host_tolerant
from app.routes.vpn import exec_in_wireguard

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


@router.get("/rules")
async def get_firewall_rules(_: User = Depends(get_current_admin)):
    """Règles iptables réelles, lues via le conteneur VPN (§8 « Firewall »).

    ``read_rules`` exécute dans hub-wireguard un script combiné à liste
    fixe (lecture seule — cf. FIREWALL_READ_SECTIONS) ; docker-py étant
    bloquant, l'appel tourne dans un thread sous ``wait_for`` (10 s) :
    un conteneur lent ne retient jamais la page. Tout échec — conteneur
    arrêté, exec en erreur, délai dépassé (dégradé en ``exec-failed``) —
    répond 200 ``{available: False}`` ; les sorties brutes des sections
    sont renvoyées telles quelles (le front les échappe).
    """
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(read_rules, exec_in_wireguard), timeout=10.0
        )
    except asyncio.TimeoutError:
        return {
            "available": False,
            "reason": "exec-failed",
            "sampled_at": datetime.now(timezone.utc).isoformat(),
            "source": "vpn-container",
            "sections": {},
            "facts": {"ip_forward": None, "kernel": None, "iptables_version": None},
        }


@router.get("/host")
async def get_firewall_host(_: User = Depends(get_current_admin)):
    """État de l'hôte via le service hôte non privilégié (§8 « Firewall »).

    Proxy GET ``/host-state`` tolérant (``proxy_host_tolerant`` — ne lève
    jamais) : la valeur est renvoyée telle quelle, succès
    ``{available: True, reason: None, data: {...}}`` ou échec traduit en
    200 ``{available: False, reason, data: None}`` (``unreachable`` /
    ``token-missing`` / ``host-error`` — un 502 d'un service hôte ancien
    ou d'une réponse invalide est déjà verbalisé côté proxy). Unités
    systemd, services et binaires : information de cockpit, le front
    dégrade sur ``available: False``.
    """
    return await proxy_host_tolerant("/host-state")
