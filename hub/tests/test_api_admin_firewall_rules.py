# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/firewall/rules — règles iptables via le conteneur VPN.

Onglet « Firewall » (§8 de la spec) : lecture brute des règles iptables
réelles de l'hôte, exécutée dans le conteneur hub-wireguard (aucun accès
shell direct, aucune écriture — liste de commandes fixe). Conduite
tolérante : conteneur arrêté, exec en échec ou délai dépassé ⇒ verdict
{available: False} en 200, jamais une erreur.
"""
from app.host_firewall import (FIREWALL_READ_SECTIONS, SECTION_MARKER, build_read_command,
                               parse_sections, read_rules)
from tests.conftest import get_auth_header

SAMPLE = (
    f"{SECTION_MARKER}iptables_save\n*nat\n-A DOCKER -d 10.0.0.1\n"
    f"{SECTION_MARKER}docker_user\n# Warning: iptables-legacy tables present\n"
    "Chain DOCKER-USER (1 references)\n1 6388 2056K ACCEPT all -- wg0 *\n"
    f"{SECTION_MARKER}policies\n-P INPUT ACCEPT\n-A INPUT -i lo -j ACCEPT\n"
    f"{SECTION_MARKER}ip_forward\n1\n{SECTION_MARKER}kernel\n7.0.0-44-generic\n"
    f"{SECTION_MARKER}iptables_version\niptables v1.8.13 (nf_tables)\n"
)


def test_build_read_command_lists_every_section():
    cmd = build_read_command()
    assert cmd[:2] == ["sh", "-c"]
    for name, command in FIREWALL_READ_SECTIONS:
        assert f"echo {SECTION_MARKER}{name}; {command};" in cmd[2]


def test_parse_sections_keeps_warnings_and_empty_sections():
    got = parse_sections(SAMPLE)
    assert "iptables-legacy" in got["docker_user"]                    # l'avertissement reste
    assert got["policies"] == "-P INPUT ACCEPT\n-A INPUT -i lo -j ACCEPT"
    assert got["nat_docker"] == ""                                    # absente


def test_read_rules_available_with_facts():
    out = read_rules(lambda cmd: (0, SAMPLE))
    assert out["available"] is True and out["reason"] is None
    assert out["source"] == "vpn-container"
    assert out["facts"] == {"ip_forward": 1, "kernel": "7.0.0-44-generic",
                            "iptables_version": "iptables v1.8.13 (nf_tables)"}


def test_read_rules_container_stopped():
    def gone(cmd):
        raise RuntimeError("404 Client Error: No such container: hub-wireguard")
    out = read_rules(gone)
    assert out["available"] is False and out["reason"] == "vpn-container-stopped"


def test_read_rules_exec_failed():
    out = read_rules(lambda cmd: (127, "sh: iptables-save: not found"))
    assert out["available"] is False and out["reason"] == "exec-failed"


async def test_route_rules_requires_admin(client, user_token):
    resp = await client.get("/api/admin/firewall/rules", headers=get_auth_header(user_token))
    assert resp.status_code == 403


async def test_route_rules_stopped_is_200(client, admin_token, monkeypatch):
    from app.routes import firewall
    def gone(cmd):
        raise RuntimeError("No such container")
    monkeypatch.setattr(firewall, "read_rules", lambda fn: read_rules(gone))
    resp = await client.get("/api/admin/firewall/rules", headers=get_auth_header(admin_token))
    assert resp.status_code == 200
    assert resp.json()["reason"] == "vpn-container-stopped"
