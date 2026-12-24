# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/network/counters — compteurs réseau cumulés.

Lecture « Débits » du cockpit admin (§7.3 de la spec, cadence 2 s) :
compteurs réseau cumulés des conteneurs (API Docker,
``stats?stream=0&one-shot=1`` — le mode sans one_shot prend ~1 s par
conteneur) et des interfaces de l'hôte (service hôte, lecture tolérante).

Conduite tolérante, comme /connections : une source indisponible
(Docker absent, service hôte injoignable ou ancien) dégrade la réponse
(sources.* "unavailable", interfaces null), jamais une erreur pour
l'administrateur.
"""
import asyncio

from fastapi import APIRouter, Depends

from app.docker_meta import container_app_slug, list_running_containers
from app.auth import get_current_admin
from app.models import User, utcnow
from app.routes.apps import _network_bytes_from_stats
from app.routes.updates import proxy_host_tolerant

router = APIRouter(prefix="/api/admin/network", tags=["network"])

# Un conteneur du Hub (services internes du parc : hub-api, hub-frontend,
# hub-wireguard…) — convention de nommage du parc.
_HUB_CONTAINER_PREFIX = "hub-"


async def collect_container_counters(
    containers,
    stats_fn,
    max_concurrency: int = 8,
    timeout_s: float = 3.0,
) -> dict:
    """Compteurs cumulés des conteneurs, ``stats_fn`` en parallèle borné.

    ``stats_fn(container, *, stream, one_shot)`` est une coroutine exécutée
    sous sémaphore (8 par défaut) et sous ``asyncio.wait_for`` (3 s par
    défaut) ; collect l'appelle TOUJOURS avec stream=False, one_shot=True
    (le mode sans one_shot prend ~1 s par conteneur). Un échec (timeout,
    erreur SDK, compteur illisible) compte dans ``errors`` et omet le
    conteneur — jamais d'exception remontée à la route.

    Retourne ``{"containers": [{"id", "name", "app_slug", "hub",
    "rx_bytes", "tx_bytes"}], "errors": int}`` (ordre d'entrée conservé).
    """
    semaphore = asyncio.Semaphore(max_concurrency)

    async def _one(container):
        async with semaphore:
            raw = await asyncio.wait_for(
                stats_fn(container, stream=False, one_shot=True),
                timeout=timeout_s,
            )
        rx_bytes, tx_bytes = _network_bytes_from_stats(raw)
        return {
            "id": container.id,
            "name": container.name,
            "app_slug": container_app_slug(container),
            "hub": container.name.startswith(_HUB_CONTAINER_PREFIX),
            "rx_bytes": rx_bytes,
            "tx_bytes": tx_bytes,
        }

    results = await asyncio.gather(
        *(_one(c) for c in containers), return_exceptions=True
    )
    counters = [r for r in results if not isinstance(r, BaseException)]
    errors = len(results) - len(counters)
    return {"containers": counters, "errors": errors}


@router.get("/counters")
async def get_network_counters(
    _: User = Depends(get_current_admin),
):
    """Compteurs réseau cumulés (conteneurs + interfaces hôte).

    Conteneurs : API Docker via ``list_running_containers`` (client absent
    ou liste en échec ⇒ []) — stats one-shot en parallèle borné (8, 3 s).
    Interfaces : service hôte ``/interfaces``, lecture tolérante (§10) ;
    un conteneur en échec est omis et compté dans ``errors``, jamais une
    erreur HTTP."""
    # Partie hôte — lecture tolérante, jamais une erreur
    interfaces = None
    host_state = "unavailable"
    verdict = await proxy_host_tolerant("/interfaces")
    if verdict.get("available"):
        data = verdict.get("data") or {}
        interfaces = data.get("interfaces")
        host_state = "ok"

    # Partie conteneurs — Docker absent (liste vide/illisible) ⇒ dégradé
    containers = list_running_containers()
    docker_state = "ok" if containers else "unavailable"
    counters = await collect_container_counters(
        containers,
        lambda c, stream, one_shot: asyncio.to_thread(
            c.stats, stream=stream, one_shot=one_shot
        ),
    )

    return {
        "sampled_at": utcnow().isoformat(),
        "containers": counters["containers"],
        "errors": counters["errors"],
        "interfaces": interfaces,
        "sources": {"docker": docker_state, "host": host_state},
    }
