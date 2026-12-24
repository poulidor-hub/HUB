# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/firewall/host — état de l'hôte via le service hôte.

Onglet « Firewall » (§8 de la spec) : lecture tolérante de l'état hôte
(service hôte non privilégié, via proxy_host_tolerant) — la valeur du
proxy est renvoyée telle quelle : succès {available: True, data: {...}}
ou échec {available: False, reason, data: None} en 200, jamais une
erreur (service ancien ou injoignable ⇒ dégradation affichable).
"""
from app.routes import firewall
from tests.conftest import get_auth_header


async def test_route_host_available(client, admin_token, monkeypatch):
    async def ok(path):
        assert path == "/host-state"
        return {"available": True, "reason": None,
                "data": {"units": {"ufw": {"enabled": "enabled", "active": "active"}}}}
    monkeypatch.setattr(firewall, "proxy_host_tolerant", ok)
    body = (await client.get("/api/admin/firewall/host", headers=get_auth_header(admin_token))).json()
    assert body["available"] is True and body["data"]["units"]["ufw"]["active"] == "active"


async def test_route_host_unavailable(client, admin_token, monkeypatch):
    async def old(path):
        return {"available": False, "reason": "host-error", "data": None}
    monkeypatch.setattr(firewall, "proxy_host_tolerant", old)
    resp = await client.get("/api/admin/firewall/host", headers=get_auth_header(admin_token))
    assert resp.status_code == 200 and resp.json() == {"available": False, "reason": "host-error", "data": None}


async def test_route_host_requires_admin(client, user_token):
    resp = await client.get("/api/admin/firewall/host", headers=get_auth_header(user_token))
    assert resp.status_code == 403
