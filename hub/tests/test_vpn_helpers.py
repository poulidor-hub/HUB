# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Tests des aides VPN publiques (routes/vpn.py).

Aides destinées aux vues admin « Connexions » / « Firewall » :

- get_vpn_subnet : réglage vpn_subnet, défaut 10.8.0.0/24 ;
- load_vpn_peers : la liste construite par GET /peers (mêmes champs),
  testée ici SANS conteneur WireGuard (état absent ⇒ peer non connecté) ;
- exec_in_wireguard : enveloppe publique de _docker_exec(_WG_CONTAINER, cmd).
"""
from app.models import AppSetting, VpnPeer
from app.routes import vpn


async def test_get_vpn_subnet_default(async_session):
    """Aucun réglage vpn_subnet ⇒ défaut 10.8.0.0/24."""
    assert await vpn.get_vpn_subnet(async_session) == "10.8.0.0/24"


async def test_get_vpn_subnet_setting(async_session):
    """Réglage vpn_subnet présent ⇒ sa valeur (10.9.0.0/24)."""
    async_session.add(AppSetting(key="vpn_subnet", value="10.9.0.0/24"))
    await async_session.commit()
    assert await vpn.get_vpn_subnet(async_session) == "10.9.0.0/24"


async def test_load_vpn_peers_without_wg(async_session, test_user,
                                         monkeypatch):
    """Conteneur WireGuard absent (_wg_status ⇒ None) ⇒ peers listés,
    connecté=False, username résolu depuis la relation user."""
    monkeypatch.setattr(vpn, "_wg_status", lambda: None)
    # private_key : nullable=False sans défaut côté modèle — requis au
    # flush (absent du snippet du brief, sinon IntegrityError).
    async_session.add(VpnPeer(user_id=test_user.id, name="Laptop",
                              vpn_ip="10.8.0.2/32", public_key="k" * 44,
                              private_key="k" * 44, enabled=True))
    await async_session.commit()
    [peer] = await vpn.load_vpn_peers(async_session)
    assert peer["connected"] is False and peer["username"] == \
        test_user.username


def test_exec_in_wireguard_delegates(monkeypatch):
    """exec_in_wireguard délègue à _docker_exec avec _WG_CONTAINER."""
    calls = []
    monkeypatch.setattr(vpn, "_docker_exec",
                        lambda c, cmd: calls.append((c, cmd)) or (0, "ok"))
    assert vpn.exec_in_wireguard(["wg", "show"]) == (0, "ok")
    assert calls == [(vpn._WG_CONTAINER, ["wg", "show"])]
