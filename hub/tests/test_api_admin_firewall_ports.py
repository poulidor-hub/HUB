# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/firewall/ports — ports publiés par Docker.

Vue technique en lecture seule du panneau « Firewall » : liaisons
hôtes↔conteneurs lues dans container.ports (API Docker), synthèse
(tous interfaces vs IP précise) et ports du Hub (réglages).
"""
from app.host_firewall import published_ports
from tests.conftest import get_auth_header


class _P:
    def __init__(self, name, ports, env=()):
        self.name, self.ports, self.labels = name, ports, {}
        self.attrs = {"Config": {"Env": list(env)}}


def test_published_ports_counts_and_bindings():
    out = published_ports([
        _P("hub-api", {"8000/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8000"}]}),
        _P("demo-app-api", {"8000/tcp": [{"HostIp": "0.0.0.0", "HostPort": "9001"}]},
           env=["APP_SLUG=demo-app"]),
        _P("x", {"443/tcp": [{"HostIp": "127.0.0.1", "HostPort": "444"}]}),
    ])
    assert out["summary"] == {"ports": 3, "mappings": 3, "all_interfaces": 2, "specific_ip": 1}
    assert out["mappings"][1] == {"container": "demo-app-api", "app_slug": "demo-app",
                                  "hub": False, "host_ip": "0.0.0.0", "host_port": 9001,
                                  "container_port": 8000, "proto": "tcp"}
    assert out["mappings"][2]["host_ip"] == "127.0.0.1" and out["mappings"][2]["hub"] is False


def test_published_ports_empty():
    assert published_ports([]) == {"mappings": [], "summary": {"ports": 0, "mappings": 0,
                                                              "all_interfaces": 0, "specific_ip": 0}}


async def test_route_ports_requires_admin(client, user_token):
    resp = await client.get("/api/admin/firewall/ports", headers=get_auth_header(user_token))
    assert resp.status_code == 403


async def test_route_ports_shape(client, admin_token, monkeypatch):
    from app.routes import firewall
    monkeypatch.setattr(firewall, "list_running_containers",
                        lambda: [_P("hub-api", {"8000/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8000"}]})])
    body = (await client.get("/api/admin/firewall/ports", headers=get_auth_header(admin_token))).json()
    assert set(body["hub_ports"]) == {"api", "frontend", "https", "https_enabled"}
    assert body["summary"]["mappings"] == 1 and body["mappings"][0]["hub"] is True
