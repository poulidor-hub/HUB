# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Métadonnées conteneurs partagées (vues admin Connexions / Firewall).

Petits lecteurs de l'API Docker autorisée, extraits de la fiche
applicative (routes/apps.py) pour être consommés hors du routeur apps :
slug applicatif d'un conteneur et liste des conteneurs en cours. Lecture
seule ; toute panne Docker rend une liste vide, jamais une exception.
"""
import logging

from app.docker_scanner import docker_scanner

logger = logging.getLogger(__name__)


def container_app_slug(container) -> str | None:
    """Slug applicatif d'un conteneur — les deux premières méthodes de la
    fiche applicative (routes/apps.py) :

    1. la variable d'environnement ``APP_SLUG`` (attrs Docker) ;
    2. le label ``hub.slug`` ;
    sinon ``None`` (conteneur hors parc). Attrs/labels exotiques (mock de
    test, démon atypique) ⇒ ``None``, jamais d'exception."""
    try:
        env_list = container.attrs.get("Config", {}).get("Env", []) or []
        for entry in env_list:
            if "=" in entry:
                key, value = entry.split("=", 1)
                if key == "APP_SLUG" and value:
                    return value
    except Exception:  # noqa: BLE001 — attrs absents ou malformés
        pass
    try:
        labels = container.labels or {}
    except Exception:  # noqa: BLE001
        return None
    return labels.get("hub.slug") or None


def list_running_containers() -> list:
    """Conteneurs en cours — ``docker_scanner.client.containers.list()``.

    Client absent (Docker SDK non connecté) ou liste en échec ⇒ ``[]`` :
    NE LÈVE JAMAIS — la source Docker est une information de cockpit,
    l'appelant dégrade (sources.docker "unavailable")."""
    try:
        client = docker_scanner.client
    except Exception as e:  # noqa: BLE001 — la propriété ne lève pas en
        # principe (retry interne), garde défensive symétrique
        logger.warning(f"Docker SDK indisponible: {e}")
        return []
    if client is None:
        return []
    try:
        return client.containers.list()
    except Exception as e:  # noqa: BLE001 — démon arrêté, socket fermé…
        logger.warning(f"Liste des conteneurs en échec: {e}")
        return []
