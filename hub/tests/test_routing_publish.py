# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Chantier B Task 3 — publication (swap atomique + reloads + rollback).

publish() est async, ouvre SA propre session (async_session_maker patché vers la
SQLite de test par le conftest) et ne touche jamais la session de l'appelant :
les endpoints font leur commit MÉTIER puis appellent regenerate().
Le client Docker est injectable (_get_docker_client) pour les tests.
"""

import pytest

import app.routing_service as rs
from app.config import get_settings
from app.models import Application, AppSetting, RoutedService


@pytest.fixture
def dirs(tmp_path, settings):
    """Redirige les dossiers de publication + certs vers tmp_path (CA fraîche,
    clé RSA 2048 pour la vitesse des tests). RESTAURATION du singleton à la fin
    (sinon fuite inter-tests : certs_dir pointe un tmp purgé)."""
    import pki

    s = get_settings()
    saved = (s.routing_dns_dir, s.routing_gateway_dir, s.certs_dir, s.pki_key_size)
    s.routing_dns_dir = str(tmp_path / "dns")
    s.routing_gateway_dir = str(tmp_path / "gateway")
    s.certs_dir = str(tmp_path / "certs")
    s.pki_key_size = 2048
    pki.settings = s  # resync singleton (cf. certs_tmp, test_pki_wildcard)
    pki.init_ca(force=True)
    yield s
    s.routing_dns_dir, s.routing_gateway_dir, s.certs_dir, s.pki_key_size = saved
    pki.settings = s


@pytest.fixture
def fake_docker(monkeypatch):
    """Remplace le client Docker : enregistre les reloads, résultat pilotable."""
    calls: list[tuple[str, str]] = []
    result = {"exit_code": 0, "output": b""}

    class FakeContainers:
        def get(self, name):
            container = type("C", (), {})()

            def exec_run(cmd, **kw):
                calls.append((name, cmd))
                return result["exit_code"], result["output"]

            container.exec_run = exec_run
            # Contrat _reload_containers (attente par condition sur l'état,
            # cf. test_routing_reload) : conteneur « running » + reload() no-op.
            container.status = "running"
            container.reload = lambda: None
            return container

    class FakeClient:
        containers = FakeContainers()

    monkeypatch.setattr(rs, "_get_docker_client", lambda: FakeClient())
    return calls, result


async def _seed(session, zone: str = "hub.example.lan"):
    session.add(AppSetting(key="hub_dns_zone", value=zone))
    session.add(Application(name="Mon App", slug="mon-app", api_url="http://192.0.2.10:9001",
                            frontend_url="http://192.0.2.10:4201", dns_name="mon-app"))
    await session.commit()


@pytest.mark.asyncio
async def test_publish_writes_files_and_reloads(async_session, dirs, fake_docker):
    calls, _ = fake_docker
    await _seed(async_session)

    await rs.publish()

    import pathlib
    zone = pathlib.Path(dirs.routing_dns_dir, "hub.hosts").read_text()
    assert "mon-app.hub.example.lan" in zone
    vhost = pathlib.Path(dirs.routing_gateway_dir, "mon-app.conf").read_text()
    assert "server_name mon-app.hub.example.lan;" in vhost
    # reloads : dnsmasq HUP + nginx reload
    assert ("hub-dns", "kill -HUP 1") in calls
    assert ("hub-frontend", "nginx -s reload") in calls
    # pas d'erreur persistée
    err = await async_session.get(AppSetting, "routing_last_error")
    assert err is None or (err.value or "") == ""


@pytest.mark.asyncio
async def test_publish_rolls_back_on_failed_reload(async_session, dirs, fake_docker):
    calls, result = fake_docker
    result["exit_code"] = 1  # le reload nginx échoue
    await _seed(async_session)

    # un contenu précédent existe : il doit être restauré
    import pathlib
    gw = pathlib.Path(dirs.routing_gateway_dir)
    gw.mkdir(parents=True)
    (gw / "previous.conf").write_text("# ancien vhost")

    with pytest.raises(rs.RoutingPublishError):
        await rs.publish()

    # rollback : le contenu précédent est de retour, pas de fichier du nouveau vhost
    assert (gw / "previous.conf").read_text() == "# ancien vhost"
    assert not (gw / "mon-app.conf").exists()
    # last_error persisté (lisible depuis une session fraîche)
    err = await async_session.get(AppSetting, "routing_last_error")
    assert err is not None and "nginx" in (err.value or "").lower() or err.value


@pytest.mark.asyncio
async def test_publish_clears_error_on_success_after_failure(async_session, dirs, fake_docker):
    calls, result = fake_docker
    await _seed(async_session)
    result["exit_code"] = 1
    with pytest.raises(rs.RoutingPublishError):
        await rs.publish()
    result["exit_code"] = 0
    await rs.publish()
    err = await async_session.get(AppSetting, "routing_last_error")
    assert err is not None and (err.value or "") == ""


@pytest.mark.asyncio
async def test_publish_with_empty_zone_keeps_empty_hub_hosts(async_session, dirs, fake_docker):
    calls, _ = fake_docker
    import pathlib
    await _seed(async_session, zone="hub.example.lan")
    await rs.publish()
    # puis zone vidée → hub.hosts TOUJOURS présent mais vide (dnsmasq.conf
    # référence addn-hosts inconditionnellement) ; plus aucun vhost généré
    row = await async_session.get(AppSetting, "hub_dns_zone")
    row.value = ""
    await async_session.commit()
    await rs.publish()
    assert [f.name for f in pathlib.Path(dirs.routing_dns_dir).glob("*")] == ["hub.hosts"]
    assert pathlib.Path(dirs.routing_dns_dir, "hub.hosts").read_text() == ""
    assert list(pathlib.Path(dirs.routing_gateway_dir).glob("*")) == []


@pytest.mark.asyncio
async def test_publish_failure_before_swap_sets_last_error(
        client, admin_token, async_session, dirs, fake_docker, monkeypatch):
    """Review I7 : un échec AVANT le swap (wildcard, CA absente) alimente
    routing_last_error et lève RoutingPublishError."""
    await _seed(async_session)
    import pki as pki_mod

    def _boom(*a, **k):
        raise FileNotFoundError("CA absente simulée (review I7)")

    monkeypatch.setattr(pki_mod, "ensure_wildcard_cert", _boom)
    with pytest.raises(rs.RoutingPublishError):
        await rs.publish()
    err = await async_session.get(AppSetting, "routing_last_error")
    assert err is not None and "CA absente" in (err.value or "")
