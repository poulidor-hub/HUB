# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests des émetteurs SSE `snapshot_progress` et `audit_updated` (Task 6 du
plan temps réel Hub — docs/superpowers/plans/2026-12-19-temps-reel-hub.md).

Convention du dépôt (cf. test_sse_realtime_events.py) : l'infra d'émission
est capturée en remplaçant les fonctions du module SOURCE app.routes.events
(les sites d'émission font un import LOCAL de send_to_admins, pattern
health_checker.py:466 — l'attribut du module est résolu à l'appel).

Couvert (payloads épinglés au plan) :
- snapshot_progress  ADMINS {status: idle|running|done|failed,
  progress_percent, duration_human} — émis par snapshot_engine à chaque
  commit de progression (début, étapes, verdict) avec throttle ≥ 2 s
  (les étapes rapprochées sont ABANDONNÉES, les verdicts toujours émis) ;
- audit_updated      ADMINS {action: new_errors, count} — émis à l'écriture
  de nouvelles entrées d'erreurs (site unique : _log_error_to_db),
  l'acquittement gardant son event `errors_acknowledged` existant.
"""

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from starlette.requests import Request

import app.main as main_mod
import app.snapshot_engine as snapshot_engine
from app.models import ErrorLog, HubSnapshot
from tests.conftest import get_auth_header


# ===== Capture de l'infra d'émission (filet sur le module source) =====


@pytest.fixture
def sse_events(monkeypatch):
    """Capture TOUTE émission SSE des deux canaux (broadcast + admins).

    Même convention que la fixture `sse_events` de test_sse_realtime_events.py :
    patcher app.routes.events couvre tous les appelants (import local résolu
    à l'appel).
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


@pytest.fixture(autouse=True)
def reset_snapshot_throttle(monkeypatch):
    """Fenêtre de throttle remise à zéro entre tests (module global) : chaque
    test part d'un état « dernière émission ancienne » ; les tests du throttle
    la manipulent explicitement."""
    monkeypatch.setattr(snapshot_engine, "_last_snapshot_emit_mono", 0.0)


@pytest.fixture
def fast_snapshot(monkeypatch, tmp_path):
    """create_snapshot sans I/O réelle : collecteurs et pipeline de chiffrement
    mockés — le moteur traverse ses VRAIES transitions de progression
    (début, étapes 10→90, verdict), seuls les effets de bord lourds sont
    neutralisés (pattern des fixtures dirs/fake_docker de
    test_sse_realtime_events.py)."""
    async def _stats(*_a, **_k):
        return {"size_bytes": 10, "duration_ms": 1}

    monkeypatch.setattr(snapshot_engine, "run_pg_dump", _stats)
    monkeypatch.setattr(snapshot_engine, "run_files_tar", _stats)
    monkeypatch.setattr(snapshot_engine, "run_apps_code_tar", _stats)
    monkeypatch.setattr(snapshot_engine, "run_app_backups", _stats)
    monkeypatch.setattr(snapshot_engine, "run_docker_config", _stats)

    def _fake_encrypt(input_path, output_path):
        # La vraie chaîne produit l'archive puis le .enc ; l'appelant unlink
        # l'archive et copy2 le .enc — les deux fichiers doivent exister.
        input_path.write_bytes(b"fake-archive-test")
        output_path.write_bytes(b"fake-ciphertext-test")

    monkeypatch.setattr(snapshot_engine, "_assemble_and_compress", lambda *_a: 2048)
    monkeypatch.setattr(snapshot_engine, "_encrypt_file", _fake_encrypt)
    monkeypatch.setattr(snapshot_engine, "_sha256_file", lambda *_a: "ab" * 32)

    async def _config(_db):
        return {"s3_endpoint": "", "s3_access_key": "",
                "snapshot_retention_max": 7, "snapshot_retention_min_age_hours": 24}

    async def _retention(_db, *_a, **_k):
        return None

    # apply_retention est importé LOCALEMENT dans create_snapshot : le patch
    # porte sur le module source, pas sur snapshot_engine.
    monkeypatch.setattr(snapshot_engine, "get_snapshot_config", _config)
    monkeypatch.setattr("app.snapshot_retention.apply_retention", _retention)
    monkeypatch.setattr(snapshot_engine, "SNAPSHOT_STORAGE_DIR", tmp_path)
    # Espace disque : jamais dépendant de la machine de test.
    monkeypatch.setattr(
        snapshot_engine.shutil, "disk_usage",
        lambda *_a: type("U", (), {"free": 10 * 1024 ** 3})(),
    )


# ===== snapshot_progress — ciblage admins + payload épinglé =====


@pytest.mark.asyncio
async def test_snapshot_emet_running_puis_done_aux_admins(
    async_session, sse_events, fast_snapshot,
):
    """Un snapshot complet : `running` au démarrage puis `done` au verdict,
    ciblé admins JAMAIS broadcast ; payload {status, progress_percent,
    duration_human} (épinglé au plan)."""
    sid = await snapshot_engine.create_snapshot(async_session)

    emissions = _emissions(sse_events, "snapshot_progress")
    assert emissions, "aucune émission snapshot_progress"
    assert all(ch == "admins" for ch, _ in emissions), \
        f"ciblage non admins : {emissions}"
    broadcasts = [d for (ch, t, d) in sse_events
                  if t == "snapshot_progress" and ch == "broadcast"]
    assert broadcasts == [], "snapshot_progress ne doit JAMAIS être broadcasté"

    canal, opening = emissions[0]
    assert canal == "admins"
    assert opening["status"] == "running"
    assert opening["progress_percent"] == 0
    assert isinstance(opening["duration_human"], str)

    canal, verdict = emissions[-1]
    assert canal == "admins"
    assert verdict["status"] == "done"
    assert verdict["progress_percent"] == 100
    assert isinstance(verdict["duration_human"], str) and verdict["duration_human"]

    # Payload épinglé : exactement ces trois clés, ni plus ni moins.
    for _, data in emissions:
        assert set(data.keys()) == {"status", "progress_percent", "duration_human"}

    row = (await async_session.execute(
        select(HubSnapshot).where(HubSnapshot.snapshot_id == sid)
    )).scalar_one()
    assert row.status == "success"


@pytest.mark.asyncio
async def test_snapshot_throttle_etapes_rapprochees_abandonnees(
    async_session, sse_events, fast_snapshot,
):
    """Snapshot d'exécution (toutes les étapes en < 2 s) : seules l'ouverture
    (running) et le verdict (done) sont émis — throttle ≥ 2 s, jamais de
    martèlement ; le verdict contourne le throttle (un verdict perdu
    figerait le suivi front)."""
    await snapshot_engine.create_snapshot(async_session)

    emissions = _emissions(sse_events, "snapshot_progress")
    assert [d["status"] for _, d in emissions] == ["running", "done"], \
        f"throttle non respecté : {[d['progress_percent'] for _, d in emissions]}"


@pytest.mark.asyncio
async def test_snapshot_chaque_etape_espacee_est_emise(
    async_session, sse_events, fast_snapshot, monkeypatch,
):
    """Fenêtre de throttle expirée à chaque étape (désarmée pour le test) :
    chaque changement RÉEL de progression émet — début, 7 étapes
    (upload 95 : S3 non configuré), verdict."""
    monkeypatch.setattr(snapshot_engine, "SNAPSHOT_EMIT_MIN_INTERVAL_S", 0.0)

    await snapshot_engine.create_snapshot(async_session)

    emissions = _emissions(sse_events, "snapshot_progress")
    percents = [d["progress_percent"] for _, d in emissions]
    assert percents == [0, 10, 20, 30, 40, 70, 80, 90, 100]
    statuses = [d["status"] for _, d in emissions]
    assert statuses[0] == "running"
    assert statuses[-1] == "done"
    assert all(s == "running" for s in statuses[1:-1])


@pytest.mark.asyncio
async def test_snapshot_echec_emet_failed_aux_admins(
    async_session, sse_events, fast_snapshot, monkeypatch,
):
    """Snapshot en échec : `failed` est TOUJOURS émis (verdict), avec la
    progression atteinte au moment de la panne."""
    async def _boom(*_a, **_k):
        raise RuntimeError("disque plein test")

    monkeypatch.setattr(snapshot_engine, "run_files_tar", _boom)

    with pytest.raises(snapshot_engine.SnapshotCreationError):
        await snapshot_engine.create_snapshot(async_session)

    emissions = _emissions(sse_events, "snapshot_progress")
    assert emissions[0][1]["status"] == "running"
    canal, verdict = emissions[-1]
    assert canal == "admins"
    assert verdict["status"] == "failed"
    # La progression est committée AVANT l'appel du collector : la panne
    # pendant files_tar laisse l'étape « files_tar » (20 %) committée.
    assert verdict["progress_percent"] == 20
    assert isinstance(verdict["duration_human"], str)


@pytest.mark.asyncio
async def test_snapshot_panne_sse_ne_casse_pas_le_snapshot(
    async_session, fast_snapshot, monkeypatch,
):
    """Best-effort : une panne SSE ne fait JAMAIS échouer un snapshot
    (l'émission est dans le chemin critique du moteur)."""
    async def broken_admins(event_type, data=None):
        raise RuntimeError("sse down test")

    monkeypatch.setattr("app.routes.events.send_to_admins", broken_admins)

    sid = await snapshot_engine.create_snapshot(async_session)  # ne doit PAS lever

    row = (await async_session.execute(
        select(HubSnapshot).where(HubSnapshot.snapshot_id == sid)
    )).scalar_one()
    assert row.status == "success"


# ===== audit_updated — ciblage admins, hors acquittement =====


def _fake_request(path="/api/test-sse-audit") -> Request:
    """Request minimal pour _log_error_to_db (state/contexte dérivés du
    scope ; le helper avale tout contexte absent)."""
    return Request({
        "type": "http", "method": "POST", "path": path,
        "headers": [], "query_string": b"",
        "client": ("192.0.2.77", 54321),
    })


@pytest.mark.asyncio
async def test_log_erreur_emet_audit_updated_aux_admins(sse_events):
    """_log_error_to_db — site UNIQUE d'insertion ErrorLog : après le commit
    de la ligne, `audit_updated` {action: new_errors, count} ciblé admins."""
    await main_mod._log_error_to_db(_fake_request(), 500, "server_error",
                                    "boom test sse audit")

    assert _emissions(sse_events, "audit_updated") == [
        ("admins", {"action": "new_errors", "count": 1}),
    ]


@pytest.mark.asyncio
async def test_erreur_http_reelle_emet_audit_updated(
    client: AsyncClient, sse_events,
):
    """Bout en bout : un 404 API (logué par le handler d'exceptions) déclenche
    l'émission — un seul event, une seule entrée."""
    r = await client.get("/api/inconnu-pour-test-sse-audit")
    assert r.status_code == 404, r.text

    assert _emissions(sse_events, "audit_updated") == [
        ("admins", {"action": "new_errors", "count": 1}),
    ]


@pytest.mark.asyncio
async def test_panne_sse_ne_casse_ni_reponse_ni_journalisation(
    client: AsyncClient, async_session, sse_events, monkeypatch,
):
    """Best-effort : une panne SSE ne change ni la réponse HTTP ni l'écriture
    de la ligne d'erreur."""
    async def broken_admins(event_type, data=None):
        raise RuntimeError("sse down test")

    monkeypatch.setattr("app.routes.events.send_to_admins", broken_admins)

    r = await client.get("/api/inconnu-sse-down")
    assert r.status_code == 404

    total = (await async_session.execute(
        select(func.count(ErrorLog.id)).where(
            ErrorLog.request_path == "/api/inconnu-sse-down")
    )).scalar()
    assert total == 1, "la ligne d'erreur doit être écrite malgré la panne SSE"


@pytest.mark.asyncio
async def test_ack_emet_errors_acknowledged_pas_audit_updated(
    client: AsyncClient, admin_token: str, monkeypatch,
):
    """L'acquittement garde son event `errors_acknowledged` (intouché) et
    n'émet PAS `audit_updated` (réservé aux NOUVELLES entrées)."""
    captured = []

    async def fake_admins(event_type, data=None):
        captured.append((event_type, data))
        return 1

    # routes/audit.py importe send_to_admins au niveau module (contrairement
    # aux émetteurs de cette tâche, qui font un import local) : le filet
    # porte sur CE binding — et sur app.routes.events par précaution.
    monkeypatch.setattr("app.routes.audit.send_to_admins", fake_admins)
    monkeypatch.setattr("app.routes.events.send_to_admins", fake_admins)

    r = await client.post("/api/audit/errors/acknowledge",
                          headers=get_auth_header(admin_token))
    assert r.status_code == 200, r.text

    assert [t for (t, _d) in captured] == ["errors_acknowledged"], \
        "l'ack n'émet que errors_acknowledged — jamais audit_updated"
