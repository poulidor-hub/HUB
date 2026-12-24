# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/connections — instantané des connexions par canal.

Classement des personnes (VPN / Local / Externe), flux par application,
lecture tolérante du service hôte pour les préfixes locaux (cache 60 s),
fermeture des segments inactifs avant l'instantané (comme /sessions/active).
"""
from sqlalchemy import select

from app.auth import get_settings
from app.models import AppSetting, AppUsageSegment, VpnPeer
from app.routes import connections, vpn
from app.routes.connections import (
    build_connections_snapshot,
    classify_lane,
    local_network,
)
from app.routes.vpn import load_vpn_peers
from app.usage_tracking import touch_app_presence
from tests.conftest import get_auth_header
from tests.presence_helpers import open_segment


def test_lane_vpn_peer_wins_over_local_ip():
    assert classify_lane("192.0.2.32", True, "10.8.0.0/24", ["192.0.2.0/24"]) == "vpn"

def test_lane_by_vpn_subnet():
    assert classify_lane("10.8.0.9", False, "10.8.0.0/24", []) == "vpn"

def test_lane_local_with_prefixes():
    assert classify_lane("192.0.2.45", False, "10.8.0.0/24", ["192.0.2.0/24"]) == "local"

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
    # applications utilisées d'abord (personnes décroissantes), puis par slug : « app-alpha » < « compta-gestion »
    assert snap["apps"][0] == {"slug": "app-alpha", "name": "App alpha", "is_workshop": False,
                               "lanes": {"vpn": 0, "local": 0, "external": 1}}
    assert snap["apps"][1] == {"slug": "compta-gestion", "name": "Compta", "is_workshop": False,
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

async def test_lane_vpn_disabled_when_setting_off(client, admin_token, async_session):
    """Réglage vpn_enabled=false (écrit par PUT /vpn/toggle OFF) : lane VPN
    « disabled » — l'état vient du réglage, prioritaire même si wg était
    lisible (§13 : trois états distincts ok | disabled | unavailable)."""
    async_session.add(AppSetting(key="vpn_enabled", value="false"))
    await async_session.commit()
    body = (await client.get("/api/admin/connections", headers=get_auth_header(admin_token))).json()
    assert body["lanes"][0]["state"] == "disabled"

async def test_lane_vpn_unavailable_when_wg_unreadable(
    client, admin_token, async_session, test_user, monkeypatch
):
    """VPN activé mais tunnel illisible (_wg_status ⇒ None, conteneur arrêté
    ou conf absente) : lane VPN « unavailable » — les peers de la base
    restent listés, simplement non connectés (connected=False)."""
    async_session.add(AppSetting(key="vpn_enabled", value="true"))
    # private_key : nullable=False côté modèle — requis au flush.
    async_session.add(VpnPeer(user_id=test_user.id, name="Laptop",
                              vpn_ip="10.8.0.2/32", public_key="k" * 44,
                              private_key="k" * 44, enabled=True))
    await async_session.commit()
    monkeypatch.setattr(vpn, "_wg_status", lambda: None)
    body = (await client.get("/api/admin/connections", headers=get_auth_header(admin_token))).json()
    assert body["lanes"][0]["state"] == "unavailable"
    # La liste consommée par la route garde le peer en base, non connecté.
    [peer] = await load_vpn_peers(async_session)
    assert peer["connected"] is False and peer["name"] == "Laptop"
