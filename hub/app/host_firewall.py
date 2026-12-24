# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Ports publiés par Docker et règles iptables — lectures du panneau « Firewall ».

Analyse des liaisons hôtes↔conteneurs de ``container.ports`` (forme
l'API Docker : ``{"8000/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8000"}]
| None}``) : une liste de mappings et une synthèse (ports hôtes distincts,
liaisons sur toutes les interfaces vs sur une IP précise). Aucun accès
Docker ici : la route fournit les conteneurs (list_running_containers),
la fonction est pure et testable hors démon.

S'y ajoutent la lecture brute des règles iptables de l'hôte, exécutée
dans le conteneur VPN (hub-wireguard) via la fonction d'exec que la
route fournit : script combiné à liste fixe de commandes (lecture
seule), découpage en sections, verdict tolérant — tout échec devient
un ``{available: False}``, jamais une exception remontée à la route.
"""
from datetime import datetime, timezone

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


# ===== Règles iptables lues via le conteneur VPN (§8 « Firewall ») =====

# Paires (nom de section, commande) exécutées dans hub-wireguard : liste
# FIXE en lecture seule — aucun argument libre, aucune écriture iptables
# (-A/-I/-D/-F, iptables-restore exclus par construction).
FIREWALL_READ_SECTIONS: tuple[tuple[str, str], ...] = (
    ("iptables_save", "iptables-save -c"),
    ("ip6tables_save", "ip6tables-save -c"),
    ("docker_user", "iptables -nvL DOCKER-USER --line-numbers"),
    ("input", "iptables -nvL INPUT --line-numbers"),
    ("policies", "iptables -S"),
    ("nat_docker", "iptables -t nat -S DOCKER"),
    ("listen", "ss -Hlntu"),
    ("ip_forward", "cat /proc/sys/net/ipv4/ip_forward"),
    ("kernel", "uname -r"),
    ("iptables_version", "iptables --version"),
)

# Séparateur des sections dans la sortie du script combiné : la commande
# d'une section est précédée de l'écho de marque+nom.
SECTION_MARKER = "@@poulidor-section@@"

# Indices d'un conteneur VPN absent ou arrêté (client Docker Python) :
# présents dans le message d'exception comme dans une sortie d'erreur.
_CONTAINER_GONE_HINTS = ("No such container", "is not running")


def build_read_command() -> list[str]:
    """Commande unique à exécuter dans le conteneur VPN — ``sh -c`` du
    script enchaînant chaque section (écho du marque+nom, puis commande).

    La liste est fixe (FIREWALL_READ_SECTIONS) : le script est reconstruit
    à l'identique à chaque appel, aucune donnée externe n'y entre.
    """
    script = "".join(
        f"echo {SECTION_MARKER}{name}; {command}; "
        for name, command in FIREWALL_READ_SECTIONS
    )
    return ["sh", "-c", script]


def parse_sections(output: str) -> dict[str, str]:
    """Texte de chaque section, dépouillé — PUR.

    Découpe la sortie sur SECTION_MARKER : nom de section en tête de
    fragment, corps jusqu'à la marque suivante, débarrassé des sauts de
    ligne d'encadrement (le contenu interne — avertissements compris —
    reste brut). Une section déclarée mais absente de la sortie vaut "".
    """
    found: dict[str, str] = {}
    for chunk in output.split(SECTION_MARKER)[1:]:
        name, _, body = chunk.partition("\n")
        found[name.strip()] = body.strip()
    return {name: found.get(name, "") for name, _ in FIREWALL_READ_SECTIONS}


def read_rules(exec_fn) -> dict:
    """Lecture des règles iptables via le conteneur VPN — NE LÈVE JAMAIS.

    ``exec_fn`` a le contrat d'``exec_in_wireguard`` (routeur VPN) : une
    liste de mots, un tuple (code, sortie), une exception si l'API Docker
    ou le conteneur est indisponible. Tout échec devient un verdict :

    - conteneur absent ou arrêté — exception ou sortie portant
      « No such container » / « is not running » — ⇒ reason
      ``vpn-container-stopped`` ;
    - tout autre échec (code ≠ 0, commande absente…) ⇒ ``exec-failed``.

    Succès : ``sections`` porte les sorties brutes telles quelles (le
    front les échappe — jamais analysées côté serveur) ; ``facts`` n'en
    extrait que les trois scalaires affichables (ip_forward en entier,
    kernel, version d'iptables). ``sampled_at`` date l'échantillon
    (ISO 8601 UTC). La route l'appelle dans un thread avec délai : un
    dépassement se dégrade en ``exec-failed`` de son côté.
    """
    verdict = {
        "available": False,
        "reason": None,
        "sampled_at": datetime.now(timezone.utc).isoformat(),
        "source": "vpn-container",
        "sections": {},
        "facts": {"ip_forward": None, "kernel": None, "iptables_version": None},
    }
    try:
        code, output = exec_fn(build_read_command())
    except Exception as exc:  # tout échec d'exécution devient un verdict
        verdict["reason"] = (
            "vpn-container-stopped"
            if any(hint in str(exc) for hint in _CONTAINER_GONE_HINTS)
            else "exec-failed"
        )
        return verdict
    if code != 0:
        verdict["reason"] = (
            "vpn-container-stopped"
            if any(hint in output for hint in _CONTAINER_GONE_HINTS)
            else "exec-failed"
        )
        return verdict
    sections = parse_sections(output)
    ip_forward = None
    try:
        ip_forward = int(sections["ip_forward"].splitlines()[0])
    except (ValueError, IndexError):
        pass
    verdict.update(
        available=True,
        sections=sections,
        facts={
            "ip_forward": ip_forward,
            "kernel": sections["kernel"] or None,
            "iptables_version": sections["iptables_version"] or None,
        },
    )
    return verdict
