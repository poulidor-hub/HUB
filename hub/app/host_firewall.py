# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Ports publiés par Docker — lecture pure pour le panneau « Firewall ».

Analyse des liaisons hôtes↔conteneurs de ``container.ports`` (forme
l'API Docker : ``{"8000/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8000"}]
| None}``) : une liste de mappings et une synthèse (ports hôtes distincts,
liaisons sur toutes les interfaces vs sur une IP précise). Aucun accès
Docker ici : la route fournit les conteneurs (list_running_containers),
la fonction est pure et testable hors démon.
"""
from app.docker_meta import container_app_slug

# Liaison « toutes les interfaces » : IPv4 any, IPv6 any, graphie Docker
# exotique (réseau macvlan/host).
_ALL_INTERFACE_IPS = {"0.0.0.0", "::", "*"}


def published_ports(containers) -> dict:
    """Ports publiés par les conteneurs, mappings + synthèse — PUR.

    ``{"mappings": [{"container", "app_slug", "hub", "host_ip",
    "host_port", "container_port", "proto"}], "summary": {"ports",
    "mappings", "all_interfaces", "specific_ip"}}``.

    Tri : regroupement par conteneur (ordre de la liste Docker — le Hub et
    ses services internes devant), liaisons d'un conteneur triées par
    host_port. ``ports`` compte les ports hôtes distincts ;
    ``all_interfaces`` les liaisons sur 0.0.0.0, :: ou * ; ``specific_ip``
    les autres. Port exposé non publié (liste None), HostPort absent ou
    non numérique : ignorés, jamais d'exception."""
    mappings = []
    for container in containers:
        name = container.name
        is_hub = name.startswith("hub-")
        slug = container_app_slug(container)
        published = getattr(container, "ports", None) or {}
        # Liaisons du conteneur, triées par host_port avant l'ajout :
        # les mappings restent groupés par conteneur (ordre d'entrée)
        entries = []
        for port_key, bindings in published.items():
            if not bindings:
                continue  # port exposé, non publié
            spec, _, proto = str(port_key).partition("/")
            proto = proto or "tcp"
            try:
                container_port = int(spec)
            except ValueError:
                continue
            for binding in bindings:
                if not isinstance(binding, dict):
                    continue
                try:
                    host_port = int(binding.get("HostPort"))
                except (TypeError, ValueError):
                    continue
                host_ip = binding.get("HostIp") or ""
                entries.append((host_port, container_port, proto, host_ip))
        entries.sort(key=lambda e: e[0])
        for host_port, container_port, proto, host_ip in entries:
            mappings.append({
                "container": name,
                "app_slug": slug,
                "hub": is_hub,
                "host_ip": host_ip,
                "host_port": host_port,
                "container_port": container_port,
                "proto": proto,
            })

    all_interfaces = sum(
        1 for m in mappings if m["host_ip"] in _ALL_INTERFACE_IPS
    )
    return {
        "mappings": mappings,
        "summary": {
            "ports": len({m["host_port"] for m in mappings}),
            "mappings": len(mappings),
            "all_interfaces": all_interfaces,
            "specific_ip": len(mappings) - all_interfaces,
        },
    }
