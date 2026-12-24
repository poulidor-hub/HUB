# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/network/counters — compteurs réseau cumulés.

Compteurs conteneurs (API Docker, stats one-shot, 8 en parallèle, 3 s) et
interfaces de l'hôte (service hôte, lecture tolérante). Toute source
indisponible dégrade la réponse (sources.* "unavailable"), jamais une
erreur pour l'administrateur.
"""
import asyncio

from app.auth import create_access_token
from app.routes import network_counters as nc
from tests.conftest import get_auth_header


class _C:
    def __init__(self, name, env=(), labels=None):
        self.id, self.name = "id-" + name, name
        self.labels = labels or {}
        self.attrs = {"Config": {"Env": list(env)}}


async def test_container_app_slug_env_then_label():
    assert nc.container_app_slug(_C("a-api", env=["APP_SLUG=a"])) == "a"
    assert nc.container_app_slug(_C("b-api", labels={"hub.slug": "b"})) == "b"
    assert nc.container_app_slug(_C("c-api")) is None


async def test_collect_uses_one_shot():
    seen = []

    async def stats_fn(c, **kw):
        seen.append(kw)
        return {"networks": {"eth0": {"rx_bytes": 10, "tx_bytes": 20}}}

    out = await nc.collect_container_counters([_C("x-api", env=["APP_SLUG=x"])], stats_fn)
    assert out == {"containers": [{"id": "id-x-api", "name": "x-api", "app_slug": "x",
                                   "hub": False, "rx_bytes": 10, "tx_bytes": 20}], "errors": 0}
    assert seen and all(k == {"stream": False, "one_shot": True} for k in seen)


async def test_collect_counts_failures():
    async def stats_fn(c, **kw):
        raise asyncio.TimeoutError
    assert await nc.collect_container_counters([_C("x-api")], stats_fn) == {"containers": [], "errors": 1}


async def test_counters_host_unavailable(client, admin_token, monkeypatch):
    async def unavailable(path):
        return {"available": False, "reason": "host-error", "data": None}
    monkeypatch.setattr(nc, "proxy_host_tolerant", unavailable)
    monkeypatch.setattr(nc, "list_running_containers", lambda: [])
    body = (await client.get("/api/admin/network/counters",
                             headers=get_auth_header(admin_token))).json()
    assert body["sources"]["host"] == "unavailable" and body["interfaces"] is None


async def test_counters_requires_admin(client, user_token):
    resp = await client.get("/api/admin/network/counters", headers=get_auth_header(user_token))
    assert resp.status_code == 403
