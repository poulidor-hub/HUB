# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests des 5 émetteurs SSE temps réel (Task 2 du plan temps réel Hub —
docs/superpowers/plans/2026-12-19-temps-reel-hub.md).

Convention du dépôt : l'infra d'émission est capturée en remplaçant les
fonctions du module SOURCE app.routes.events (les sites d'émission font un
import LOCAL de broadcast_event / send_to_admins, pattern health_checker.py:466
— l'attribut du module est résolu à l'appel, un patch côté appelant ne prendrait
pas ; cf. fixture `broadcasts` de test_settings.py).

Événements couverts (payloads épinglés au plan) :
- routing_updated         broadcast {action: mutated|published, zone?}
- deps_freshness_changed  broadcast {source_slug, target_slug}
                          (> 10 paires au push → une seule {batch: true})
- app_groups_updated      broadcast {action: created|updated|deleted, group_id}
- manifest_scan_updated   broadcast {status: running|done|errors, scanned?, errors?}
- vpn_changed             ADMINS {action: toggled|peer_added|peer_deleted|peer_toggled}
"""

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from unittest.mock import AsyncMock

import app.manifest_scan as manifest_scan
import app.routes.routing as routing_mod
import app.routing_service as rs
from app.auth import create_access_token
from app.hub_app_manifest import ManifestCheckResult
from app.models import (
    AppDependency,
    AppSetting,
    Application,
    GithubRepoCache,
    RoutedService,
    VpnPeer,
)
from tests.conftest import get_auth_header

ZONE = "hub.example.lan"
# Faux matériel cryptographique SANS entropie (jamais une vraie clé, pas
# même une fausse base64 — gitleaks) : les endpoints VPN ne valident pas le
# format des clés en test, et _regenerate_and_sync tolère un syncconf qui
# échoue (conteneur absent en test).
_FAKE_PRIVKEY = "test-only-fake-privkey-not-a-real-key"
_FAKE_PUBKEY = "test-only-fake-pubkey-not-a-real-key"


# ===== Capture de l'infra d'émission (filet sur le module source) =====


@pytest.fixture
def sse_events(monkeypatch):
    """Capture TOUTE émission SSE des deux canaux (broadcast + admins).

    Chaque entrée : ('broadcast'|'admins', type, payload). Les sites d'émission
    importent localement depuis app.routes.events : patcher CE module couvre
    tous les appelants (même sémantique que la fixture broadcasts de
    test_settings.py).
    """
    captured = []

    async def fake_broadcast(event_type, data=None):
        captured.append(("broadcast", event_type, data))

    async def fake_admins(event_type, data=None):
        captured.append(("admins", event_type, data))
        return 1

    monkeypatch.setattr("app.routes.events.broadcast_event", fake_broadcast)
    monkeypatch.setattr("app.routes.events.send_to_admins", fake_admins)
    return captured


def _emissions(captured, event_type):
    """Filtre les captures pour un type d'événement : [(canal, payload)]."""
    return [(sender, data) for (sender, etype, data) in captured if etype == event_type]


# ===== routing_updated — mutations (routes/routing.py) =====


@pytest.fixture
def quiet_regenerate(monkeypatch):
    """Neutralise regenerate() importé dans routing.py : ces tests ciblent le
    site d'émission de la mutation, pas la publication réelle (couverte par
    test_routing_publish.py et test_publish_emet_routing_published ci-dessous).
    """
    async def noop():
        pass

    monkeypatch.setattr(routing_mod, "regenerate", noop)


async def _seed_zone(db: AsyncSession, zone: str = ZONE):
    row = await db.get(AppSetting, "hub_dns_zone")
    if row is None:
        db.add(AppSetting(key="hub_dns_zone", value=zone))
    else:
        row.value = zone
    await db.commit()


async def _seed_app(db: AsyncSession, slug="mon-app") -> Application:
    app_row = Application(
        name="Mon App", slug=slug, api_url="http://192.0.2.10:9001",
        frontend_url="http://192.0.2.10:4201", dns_name=slug,
    )
    db.add(app_row)
    await db.commit()
    await db.refresh(app_row)
    return app_row


@pytest.mark.asyncio
async def test_put_zone_emet_routing_updated(
    client: AsyncClient, admin_token: str, sse_events, quiet_regenerate,
):
    """PUT /zone : broadcast {action: mutated, zone}."""
    r = await client.put(
        "/api/routing/zone", json={"zone": ZONE}, headers=get_auth_header(admin_token),
    )
    assert r.status_code == 200, r.text
    assert _emissions(sse_events, "routing_updated") == [
        ("broadcast", {"action": "mutated", "zone": ZONE}),
    ]


@pytest.mark.asyncio
async def test_put_app_dns_name_emet_routing_updated(
    client: AsyncClient, admin_token: str, async_session, sse_events, quiet_regenerate,
):
    """PUT /apps/{slug} : broadcast {action: mutated, zone} (zone vide si non
    configurée → la clé est omise, payload épinglé `zone?`)."""
    await _seed_app(async_session)
    r = await client.put(
        "/api/routing/apps/mon-app", json={"dns_name": "mon-app"},
        headers=get_auth_header(admin_token),
    )
    assert r.status_code == 200, r.text
    emissions = _emissions(sse_events, "routing_updated")
    assert len(emissions) == 1
    canal, data = emissions[0]
    assert canal == "broadcast"
    assert data == {"action": "mutated"} or data.get("zone", "") == ""


@pytest.mark.asyncio
async def test_service_mutations_emettent_routing_updated(
    client: AsyncClient, admin_token: str, async_session, sse_events, quiet_regenerate,
):
    """POST / PUT / DELETE /services : un broadcast {action: mutated, zone}
    chacun (zone/dns/services/ports — audit plan Task 2)."""
    await _seed_zone(async_session)
    auth = get_auth_header(admin_token)

    r = await client.post(
        "/api/routing/services",
        json={"name": "Grafana", "dns_name": "grafana." + ZONE,
              "target_url": "http://192.0.2.10:3000", "is_enabled": True},
        headers=auth,
    )
    assert r.status_code == 200, r.text
    svc_id = r.json()["id"]
    assert _emissions(sse_events, "routing_updated") == [
        ("broadcast", {"action": "mutated", "zone": ZONE}),
    ]

    sse_events.clear()
    r = await client.put(
        f"/api/routing/services/{svc_id}",
        json={"name": "Grafana2", "dns_name": "grafana." + ZONE,
              "target_url": "http://192.0.2.10:3001", "is_enabled": False},
        headers=auth,
    )
    assert r.status_code == 200, r.text
    assert _emissions(sse_events, "routing_updated") == [
        ("broadcast", {"action": "mutated", "zone": ZONE}),
    ]

    sse_events.clear()
    r = await client.delete(f"/api/routing/services/{svc_id}", headers=auth)
    assert r.status_code == 200, r.text
    assert _emissions(sse_events, "routing_updated") == [
        ("broadcast", {"action": "mutated", "zone": ZONE}),
    ]


# ===== routing_updated — fin de publish() (routing_service.py) =====


@pytest.fixture
def dirs(tmp_path, settings):
    """Redirige les dossiers de publication + certs vers tmp_path (CA fraîche,
    RSA 2048 pour la vitesse). Pattern test_routing_publish.dirs."""
    import pki

    s = settings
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
    """Remplace le client Docker : enregistre les reloads. Pattern
    test_routing_publish.fake_docker."""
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


@pytest.mark.asyncio
async def test_publish_emet_routing_published(async_session, sse_events, dirs, fake_docker):
    """Fin de publish() en succès : broadcast {action: published, zone} —
    UNE seule émission (la mutation a déjà émis « mutated » de son côté)."""
    await _seed_zone(async_session)
    await _seed_app(async_session)

    await rs.publish()

    assert _emissions(sse_events, "routing_updated") == [
        ("broadcast", {"action": "published", "zone": ZONE}),
    ]


@pytest.mark.asyncio
async def test_publish_en_echec_n_emet_pas_published(async_session, sse_events, dirs, fake_docker):
    """publish() en échec (rollback) : AUCUN « published » — l'état publié n'a
    pas changé, le front resynchronisera à la prochaine mutation réussie."""
    calls, result = fake_docker
    result["exit_code"] = 1  # reload nginx échoue → rollback
    await _seed_zone(async_session)
    await _seed_app(async_session)

    with pytest.raises(rs.RoutingPublishError):
        await rs.publish()

    assert _emissions(sse_events, "routing_updated") == []


# ===== deps_freshness_changed — sync-report + push deps (routes/apps.py) =====


def _sa_headers(service_account) -> dict:
    """Mint un token service account (pattern test_app_dependencies.py)."""
    token, _, _ = create_access_token(
        username=service_account.client_id,
        apps={service_account.applications[0].slug: "service"}
        if service_account.applications else {},
        is_service_account=True,
    )
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_sync_report_emet_deps_freshness(
    client: AsyncClient, test_app, service_account, async_session, sse_events,
):
    """sync-report sur une paire existante : broadcast {source_slug, target_slug}
    APRÈS la maj de last_sync_at."""
    dep = AppDependency(source_slug=test_app.slug, target_slug="MON_APP")
    async_session.add(dep)
    await async_session.commit()

    r = await client.post(
        "/api/apps/sync-report",
        json={"target": "MON_APP"},
        headers={**_sa_headers(service_account), "X-Slug": test_app.slug},
    )
    assert r.status_code == 200, r.text

    assert _emissions(sse_events, "deps_freshness_changed") == [
        ("broadcast", {"source_slug": test_app.slug, "target_slug": "MON_APP"}),
    ]


@pytest.mark.asyncio
async def test_sync_report_orphelin_emet_deps_freshness(
    client: AsyncClient, test_app, service_account, sse_events,
):
    """sync-report avec création de ligne orpheline : même émission (la
    fraîcheur de la paire vient de changer côté vue dépendances)."""
    r = await client.post(
        "/api/apps/sync-report",
        json={"target": "FutureApp"},
        headers={**_sa_headers(service_account), "X-Slug": test_app.slug},
    )
    assert r.status_code == 200, r.text

    assert _emissions(sse_events, "deps_freshness_changed") == [
        ("broadcast", {"source_slug": test_app.slug, "target_slug": "FutureApp"}),
    ]


@pytest.mark.asyncio
async def test_push_deps_emet_une_emission_par_paire(
    client: AsyncClient, test_app, service_account, async_session, sse_events,
):
    """Push deps ≤ 10 paires : une émission {source_slug, target_slug} par
    paire écrite (auto-dépendance exclue)."""
    body = {"depends_on": [{"slug": "alpha"}, {"slug": "beta", "note": "n"}]}
    r = await client.post(
        "/api/apps/dependencies",
        json=body,
        headers={**_sa_headers(service_account), "X-Slug": test_app.slug},
    )
    assert r.status_code == 200, r.text

    assert _emissions(sse_events, "deps_freshness_changed") == [
        ("broadcast", {"source_slug": test_app.slug, "target_slug": "alpha"}),
        ("broadcast", {"source_slug": test_app.slug, "target_slug": "beta"}),
    ]


@pytest.mark.asyncio
async def test_push_deps_plus_de_10_paires_coalesce_batch(
    client: AsyncClient, test_app, service_account, sse_events,
):
    """Push deps > 10 paires : UNE SEULE émission coalescée {batch: true}
    (évite 50 broadcasts d'affilée à l'import d'un graphe complet)."""
    body = {"depends_on": [{"slug": f"app-{i:02d}"} for i in range(11)]}
    r = await client.post(
        "/api/apps/dependencies",
        json=body,
        headers={**_sa_headers(service_account), "X-Slug": test_app.slug},
    )
    assert r.status_code == 200, r.text

    assert _emissions(sse_events, "deps_freshness_changed") == [
        ("broadcast", {"batch": True}),
    ]


# ===== app_groups_updated — CRUD groupes (routes/app_groups.py) =====


@pytest.mark.asyncio
async def test_create_group_emet_app_groups_updated(
    client: AsyncClient, admin_token: str, sse_events,
):
    r = await client.post(
        "/api/app-groups/", json={"name": "Bureautique"},
        headers=get_auth_header(admin_token),
    )
    assert r.status_code == 201, r.text
    group_id = r.json()["id"]
    assert _emissions(sse_events, "app_groups_updated") == [
        ("broadcast", {"action": "created", "group_id": group_id}),
    ]


@pytest.mark.asyncio
async def test_update_group_emet_app_groups_updated(
    client: AsyncClient, admin_token: str, sse_events,
):
    group_id = (await client.post(
        "/api/app-groups/", json={"name": "Groupe A"},
        headers=get_auth_header(admin_token),
    )).json()["id"]

    sse_events.clear()
    r = await client.patch(
        f"/api/app-groups/{group_id}", json={"color": "#fd7e14"},
        headers=get_auth_header(admin_token),
    )
    assert r.status_code == 200, r.text
    assert _emissions(sse_events, "app_groups_updated") == [
        ("broadcast", {"action": "updated", "group_id": group_id}),
    ]


@pytest.mark.asyncio
async def test_delete_group_emet_app_groups_updated(
    client: AsyncClient, admin_token: str, sse_events,
):
    group_id = (await client.post(
        "/api/app-groups/", json={"name": "Groupe B"},
        headers=get_auth_header(admin_token),
    )).json()["id"]

    sse_events.clear()
    r = await client.delete(
        f"/api/app-groups/{group_id}", headers=get_auth_header(admin_token),
    )
    assert r.status_code == 204, r.text
    assert _emissions(sse_events, "app_groups_updated") == [
        ("broadcast", {"action": "deleted", "group_id": group_id}),
    ]


# ===== manifest_scan_updated — début/fin du scan (manifest_scan.py) =====


def _seed_scan_cache(async_session, repo_id: int, name: str):
    async_session.add(GithubRepoCache(
        repo_id=repo_id, name=name, full_name=f"MYCOMPANY/{name}",
        owner="MYCOMPANY",
        html_url=f"https://github.com/MYCOMPANY/{name}",
        clone_url=f"https://github.com/MYCOMPANY/{name}.git",
        default_branch="main",
    ))


@pytest.mark.asyncio
async def test_scan_emet_running_puis_done(async_session, sse_events, monkeypatch):
    """Scan de 2 repos : {status: running} au démarrage puis
    {status: done, scanned, errors} à la fin."""
    _seed_scan_cache(async_session, 301, "scan-a")
    _seed_scan_cache(async_session, 302, "scan-b")
    await async_session.commit()
    monkeypatch.setattr(
        manifest_scan, "check_manifest",
        AsyncMock(return_value=ManifestCheckResult(valid=True)),
    )

    await manifest_scan.run_manifest_scan([301, 302])

    emissions = _emissions(sse_events, "manifest_scan_updated")
    assert emissions[0] == ("broadcast", {"status": "running"})
    assert emissions[-1] == ("broadcast", {"status": "done", "scanned": 2, "errors": 0})
    assert len(emissions) == 2  # début + fin, pas un event par item


@pytest.mark.asyncio
async def test_scan_emet_errors_si_inconnus(async_session, sse_events, monkeypatch):
    """Scan avec items non vérifiables (valid=None, ex. panne réseau) :
    l'émission finale porte status=errors + le compteur."""
    _seed_scan_cache(async_session, 303, "scan-flaky")
    await async_session.commit()
    monkeypatch.setattr(
        manifest_scan, "check_manifest",
        AsyncMock(return_value=ManifestCheckResult(valid=None, reason_key=None)),
    )

    await manifest_scan.run_manifest_scan([303])

    emissions = _emissions(sse_events, "manifest_scan_updated")
    assert emissions[0] == ("broadcast", {"status": "running"})
    assert emissions[-1] == ("broadcast", {"status": "errors", "scanned": 1, "errors": 1})


# ===== vpn_changed — ciblé admins, mutations uniquement (routes/vpn.py) =====


@pytest.fixture
def vpn_temp_dir(monkeypatch):
    """wg0.conf écrit dans un tmp (pattern test_vpn.vpn_temp_dir)."""
    import os
    import tempfile

    with tempfile.TemporaryDirectory() as tmpdir:
        os.makedirs(os.path.join(tmpdir, "wg_confs"), exist_ok=True)
        monkeypatch.setenv("VPN_CONFIG_DIR", tmpdir)
        from app.config import get_settings
        monkeypatch.setattr(get_settings(), "vpn_config_dir", tmpdir)
        yield tmpdir


@pytest.fixture
def mock_keypair(monkeypatch):
    """Mock wg genkey/pubkey (pattern test_vpn.mock_keypair)."""
    import app.routes.vpn as vpn_mod
    original_run = vpn_mod.subprocess.run

    def fake_run(cmd, *args, **kwargs):
        if isinstance(cmd, list) and len(cmd) >= 1 and cmd[0] == "wg":
            if "genkey" in cmd:
                class FakeResult:
                    returncode = 0
                    stdout = _FAKE_PRIVKEY + "\n"
                    stderr = ""
                return FakeResult()
            if "pubkey" in cmd:
                class FakeResult:
                    returncode = 0
                    stdout = _FAKE_PUBKEY + "\n"
                    stderr = ""
                return FakeResult()
        return original_run(cmd, *args, **kwargs)

    monkeypatch.setattr(vpn_mod.subprocess, "run", fake_run)
    return fake_run


async def _seed_vpn_server(db: AsyncSession, *, initialized: bool = True):
    settings = {
        "vpn_enabled": "false",
        "vpn_endpoint": "203.0.113.10",
        "vpn_listen_port": "51820",
        "vpn_subnet": "10.8.0.0/24",
    }
    if initialized:
        settings["vpn_server_private_key"] = _FAKE_PRIVKEY
        settings["vpn_server_public_key"] = _FAKE_PUBKEY
    for key, value in settings.items():
        result = await db.execute(select(AppSetting).where(AppSetting.key == key))
        existing = result.scalar_one_or_none()
        if existing:
            existing.value = value
        else:
            db.add(AppSetting(key=key, value=value))
    await db.commit()


@pytest.mark.asyncio
async def test_toggle_vpn_emet_vpn_changed_aux_admins(
    client: AsyncClient, admin_token: str, sse_events, monkeypatch,
):
    """PUT /toggle : send_to_admins {action: toggled} — JAMAIS broadcast."""
    import app.routes.vpn as vpn_mod
    monkeypatch.setattr(vpn_mod, "_stop_wireguard_container", lambda: True)
    monkeypatch.setattr(vpn_mod, "_ensure_wireguard_container_running", lambda: True)

    r = await client.put(
        "/api/vpn/toggle", json={"enabled": True}, headers=get_auth_header(admin_token),
    )
    assert r.status_code == 200, r.text

    assert _emissions(sse_events, "vpn_changed") == [("admins", {"action": "toggled"})]
    assert _emissions(sse_events, "vpn_changed") != [
        ("broadcast", {"action": "toggled"}),
    ], "vpn_changed est un événement CIBLÉ admins (Review Focus 2), pas un broadcast"


@pytest.mark.asyncio
async def test_create_peer_emet_vpn_changed_aux_admins(
    client: AsyncClient, admin_token: str, admin_user, async_session,
    sse_events, vpn_temp_dir, mock_keypair,
):
    await _seed_vpn_server(async_session, initialized=True)
    r = await client.post(
        "/api/vpn/peers",
        json={"user_id": admin_user.id, "name": "Laptop"},
        headers=get_auth_header(admin_token),
    )
    assert r.status_code == 200, r.text

    assert _emissions(sse_events, "vpn_changed") == [("admins", {"action": "peer_added"})]


@pytest.mark.asyncio
async def test_delete_peer_emet_vpn_changed_aux_admins(
    client: AsyncClient, admin_token: str, admin_user, async_session,
    sse_events, vpn_temp_dir,
):
    await _seed_vpn_server(async_session, initialized=True)
    peer = VpnPeer(
        user_id=admin_user.id, name="Vieux peer",
        public_key=_FAKE_PUBKEY, private_key=_FAKE_PRIVKEY,
        vpn_ip="10.8.0.2", enabled=True,
    )
    async_session.add(peer)
    await async_session.commit()
    await async_session.refresh(peer)

    r = await client.delete(
        f"/api/vpn/peers/{peer.id}", headers=get_auth_header(admin_token),
    )
    assert r.status_code == 200, r.text

    assert _emissions(sse_events, "vpn_changed") == [("admins", {"action": "peer_deleted"})]


@pytest.mark.asyncio
async def test_toggle_peer_emet_vpn_changed_aux_admins(
    client: AsyncClient, admin_token: str, admin_user, async_session,
    sse_events, vpn_temp_dir,
):
    await _seed_vpn_server(async_session, initialized=True)
    peer = VpnPeer(
        user_id=admin_user.id, name="Peer toggle",
        public_key=_FAKE_PUBKEY, private_key=_FAKE_PRIVKEY,
        vpn_ip="10.8.0.3", enabled=True,
    )
    async_session.add(peer)
    await async_session.commit()
    await async_session.refresh(peer)

    r = await client.put(
        f"/api/vpn/peers/{peer.id}/toggle", headers=get_auth_header(admin_token),
    )
    assert r.status_code == 200, r.text

    assert _emissions(sse_events, "vpn_changed") == [("admins", {"action": "peer_toggled"})]


@pytest.mark.asyncio
async def test_vpn_lectures_n_emettent_pas(
    client: AsyncClient, admin_token: str, async_session, sse_events,
):
    """vpn_changed = mutations UNIQUEMENT (payloads épinglés) : les lectures
    (status, peers) n'émettent rien."""
    await _seed_vpn_server(async_session, initialized=True)
    auth = get_auth_header(admin_token)

    await client.get("/api/vpn/status", headers=auth)
    await client.get("/api/vpn/peers", headers=auth)
    await client.get("/api/vpn/server-config", headers=auth)

    assert _emissions(sse_events, "vpn_changed") == []
