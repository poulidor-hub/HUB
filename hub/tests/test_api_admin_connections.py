# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/connections — instantané des connexions par canal.

Classement des personnes (VPN / Local / Externe), flux par application,
lecture tolérante du service hôte pour les préfixes locaux (cache 60 s),
fermeture des segments inactifs avant l'instantané (comme /sessions/active).
"""
from sqlalchemy import select

from app.auth import get_settings
from app.models import AppUsageSegment
from app.routes import connections
from app.routes.connections import (
    build_connections_snapshot,
    classify_lane,
    local_network,
)
from app.usage_tracking import touch_app_presence
from tests.conftest import get_auth_header
from tests.presence_helpers import open_segment


def test_lane_vpn_peer_wins_over_local_ip():
    assert classify_lane("192.168.1.32", True, "10.8.0.0/24", ["192.0.2.0/24"]) == "vpn"

def test_lane_by_vpn_subnet():
    assert classify_lane("10.8.0.9", False, "10.8.0.0/24", []) == "vpn"

def test_lane_local_with_prefixes():
    assert classify_lane("192.168.1.45", False, "10.8.0.0/24", ["192.0.2.0/24"]) == "local"

def test_lane_external():
    assert classify_lane("203.0.113.7", False, "10.8.0.0/24", ["192.0.2.0/24"]) == "external"
    assert classify_lane(None, False, "10.8.0.0/24", []) == "external"

def test_local_network_ipv4_literal_and_hostname():
    assert local_network("192.0.2.10") == (["192.0.2.0/24"], True)
    assert local_network("hub.example.lan") == ([], False)

async def test_snapshot_counts(async_session, test_user):
    session, _ = await open_segment(async_session, test_user, "app-alpha", seen_minutes_ago=1)
    await touch_app_presence(async_session, session, "compta-gestion")
    segs = list((await async_session.execute(select(AppUsageSegment))).scalars())
    snap = build_connections_snapshot(
        sessions=[session], open_segments=segs,
        usernames={test_user.id: test_user.username},
        apps={"app-alpha": {"name": "App alpha", "is_workshop": False},
              "compta-gestion": {"name": "Compta", "is_workshop": False}},
        services=[], peers=[{"user_id": 9999, "username": "a.martin", "name": "Laptop",
                             "vpn_ip": "10.8.0.2", "connected": True, "last_handshake_ts": None,
                             "transfer_rx": None, "transfer_tx": None}],
        vpn_subnet="10.8.0.0/24", local_prefixes=["192.0.2.0/24"],
        local_network_known=True, idle_minutes=20)
    assert snap["totals"] == {"online": 1, "flows": 2, "apps_active": 2}
    assert snap["lanes"][0]["users"][0]["vpn_only"] is True        # peer sans session
    assert snap["apps"][0] == {"slug": "compta-gestion", "name": "Compta", "is_workshop": False,
                               "lanes": {"vpn": 0, "local": 0, "external": 1}}

async def test_route_requires_admin(client, user_token):
    resp = await client.get("/api/admin/connections", headers=get_auth_header(user_token))
    assert resp.status_code == 403

async def test_route_hub_host_hostname_local_unknown(client, admin_token, monkeypatch):
    monkeypatch.setattr(get_settings(), "hub_host", "hub.example.lan")
    monkeypatch.setattr(connections, "_host_prefixes_cache", None)
    async def unavailable(path): return {"available": False, "reason": "unreachable", "data": None}
    monkeypatch.setattr(connections, "proxy_host_tolerant", unavailable)
    body = (await client.get("/api/admin/connections", headers=get_auth_header(admin_token))).json()
    assert body["local_network_known"] is False
    assert body["lanes"][1]["state"] == "unavailable"

async def test_route_closes_idle_segments_first(client, admin_token, async_session, admin_user):
    await open_segment(async_session, admin_user, "app-alpha", seen_minutes_ago=25)
    resp = await client.get("/api/admin/connections", headers=get_auth_header(admin_token))
    assert resp.json()["idle_segments_closed"] == 1
