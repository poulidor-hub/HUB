# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests de l'émetteur SSE `update_job_changed` (Task 5 du plan temps réel
Hub — docs/superpowers/plans/2026-12-19-temps-reel-hub.md).

Convention du dépôt (cf. test_workshop_sse_events.py) : l'infra d'émission
est capturée en remplaçant les fonctions du module SOURCE app.routes.events
(update_engine.emit_update_job_changed fait un import LOCAL de
send_to_user/send_to_admins, pattern health_checker.py:466 — l'attribut du
module est résolu à l'appel).

Transitions couvertes (transitions RÉELLES du code) :
- soumission (routes/updates.py `_submit_and_track`, 202 du POST /jobs) ;
- actions passthrough réussies (approve/recheck/resume/cancel —
  routes/updates.py `_run_job_action` : état FRAIS de la vue moteur) ;
- transitions moteur détectées par le miroir (`sync_once`) : découverte
  d'un job (CLI), changement d'état — entrée en awaiting_approval /
  blocked_host_step / verdict (succeeded, failed, rolled_back,
  rollback_failed, cancelled) — et changement d'ÉTAPE à état constant ;
- un passage du miroir SANS changement (état + étape identiques) et un
  moteur injoignable n'émettent RIEN.

Payload épinglé au plan :
{job_id, subject, state, step, terminal, is_awaiting_approval,
 verdict_summary, submitted_by} — ciblé SOUMETTEUR (send_to_user,
 résolu du `triggered_by` du miroir) + ADMINS (send_to_admins).
"""

import respx
import pytest
from sqlalchemy import select

import app.routes.updates as updates_routes
from app.models import UpdateJob, User
from app.update_engine import EngineClient, update_job_changed_payload, \
    update_job_changed_payload_from_row
from app.update_jobs_mirror import (
    submitter_user_id,
    sync_once,
)

ENGINE_HOST = "http://test-engine:8778"
TOKEN = "token-secret-123"
JOB_ID = "20261219-100000-app-exemple-app-t5"


@pytest.fixture
def sse_events(monkeypatch):
    """Capture TOUTE émission SSE des trois canaux (broadcast + user +
    admins). Même convention que la fixture `sse_events` de
    test_workshop_sse_events.py : patcher app.routes.events couvre tous
    les appelants (import local résolu à l'appel)."""
    captured = []

    async def fake_broadcast(event_type, data=None):
        captured.append(("broadcast", None, event_type, data))

    async def fake_user(user_id, event_type, data=None):
        captured.append(("user", user_id, event_type, data))

    async def fake_admins(event_type, data=None):
        captured.append(("admins", None, event_type, data))
        return 1

    monkeypatch.setattr("app.routes.events.broadcast_event", fake_broadcast)
    monkeypatch.setattr("app.routes.events.send_to_user", fake_user)
    monkeypatch.setattr("app.routes.events.send_to_admins", fake_admins)
    return captured


def _upd(captured):
    """Filtre les captures pour update_job_changed :
    [(canal, cible, payload)]."""
    return [(ch, target, d) for (ch, target, t, d) in captured
            if t == "update_job_changed"]


def _upd_admins(captured):
    """Les payloads arrivant aux ADMIN (fan-out send_to_admins)."""
    return [d for (ch, _t, d) in _upd(captured) if ch == "admins"]


def _upd_users(captured):
    """Les émissions ciblées soumetteur : [(user_id, payload)]."""
    return [(t, d) for (ch, t, d) in _upd(captured) if ch == "user"]


def _client() -> EngineClient:
    return EngineClient(ENGINE_HOST, TOKEN)


def _view(**overrides) -> dict:
    """Une vue compacte du moteur (GET /jobs?compact=1)."""
    view = {
        "id": JOB_ID,
        "kind": "app",
        "subject": "exemple-app",
        "state": "running",
        "step": "switch",
        "request": {"mode": "update"},
        "plan": None,
        "verdict": None,
        "versions": {"from": "1.0.0", "to": "1.1.0"},
        "timings": {},
        "switch_started": True,
        "created_at": "2026-12-19T10:00:00+00:00",
        "updated_at": "2026-12-19T10:01:00+00:00",
    }
    view.update(overrides)
    return view


def _mock_jobs(mock, views: list[dict]):
    return mock.get(f"{ENGINE_HOST}/jobs").respond(200, json={"jobs": views})


async def _user(async_session, username, *, is_admin=True) -> User:
    user = User(username=username, email=f"{username}@hub.test",
                hashed_password="test", is_active=True, is_admin=is_admin)
    async_session.add(user)
    await async_session.commit()
    await async_session.refresh(user)
    async_session.expunge(user)
    return user


async def _ui_job(async_session, *, job_id=JOB_ID, state="queued",
                  step=None, username="adminui", kind="app",
                  subject="exemple-app") -> UpdateJob:
    """Une ligne du miroir déjà présente (job soumis via l'UI, son admin
    en `triggered_by`) — le miroir la retrouve au tour suivant."""
    row = UpdateJob(id=job_id, kind=kind, subject=subject, state=state,
                    step=step, origin="ui", triggered_by=username)
    async_session.add(row)
    await async_session.commit()
    async_session.expunge(row)
    return row


# ===== Payload épinglé =====


def test_payload_is_pinned_to_the_plan_contract():
    """Payload ÉPINGLÉ au plan : exactement {job_id, subject, state, step,
    terminal, is_awaiting_approval, verdict_summary, submitted_by} —
    terminal et is_awaiting_approval déduits de l'état, verdict_summary
    porté par verdict.reason."""
    payload = update_job_changed_payload(
        job_id=JOB_ID, subject="exemple-app", state="awaiting_approval",
        step="plan", verdict=None, submitted_by="adminui")
    assert set(payload.keys()) == {
        "job_id", "subject", "state", "step", "terminal",
        "is_awaiting_approval", "verdict_summary", "submitted_by"}
    assert payload == {
        "job_id": JOB_ID, "subject": "exemple-app",
        "state": "awaiting_approval", "step": "plan",
        "terminal": False, "is_awaiting_approval": True,
        "verdict_summary": None, "submitted_by": "adminui"}


def test_payload_terminal_and_verdict_summary_by_state():
    """Verdicts du moteur : succeeded/failed/rolled_back/rollback_failed/
    cancelled ⇒ terminal=True ; verdict_summary = verdict.reason."""
    for state in ("succeeded", "failed", "rolled_back",
                  "rollback_failed", "cancelled"):
        payload = update_job_changed_payload(
            job_id=JOB_ID, subject="exemple-app", state=state, step=None,
            verdict={"reason": "motif test"}, submitted_by="adminui")
        assert payload["terminal"] is True, state
        assert payload["is_awaiting_approval"] is False
        assert payload["verdict_summary"] == "motif test"
    # État actif sans verdict lisible : résumé None, non terminal.
    active = update_job_changed_payload(
        job_id=JOB_ID, subject="exemple-app", state="running", step="build",
        verdict=None, submitted_by=None)
    assert active["terminal"] is False
    assert active["verdict_summary"] is None
    assert active["submitted_by"] is None  # job CLI : pas de soumetteur


def test_payload_from_row_maps_triggered_by():
    """Le déclencheur du miroir (`triggered_by`) alimente `submitted_by` :
    c'est le champ exact porté par la ligne (jamais écrasé par _apply_view)."""
    row = UpdateJob(id=JOB_ID, kind="app", subject="exemple-app",
                    state="succeeded", step=None, origin="ui",
                    triggered_by="adminui",
                    verdict={"reason": "ok"})
    payload = update_job_changed_payload_from_row(row)
    assert payload["submitted_by"] == "adminui"
    assert payload["terminal"] is True
    assert payload["verdict_summary"] == "ok"


# ===== Miroir : transitions moteur (sync_once) =====


@pytest.mark.asyncio
async def test_mirror_discovery_emits_to_admins(async_session, sse_events):
    """Première vue d'un job inconnu (CLI) : découverte = transition —
    émission aux admins, submitted_by None (pas de soumetteur connu)."""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view()])
        await sync_once(_client(), async_session)

    emissions = _upd(sse_events)
    assert len(_upd_admins(sse_events)) == 1, "UNE émission aux admins"
    assert _upd_users(sse_events) == [], \
        "job CLI : aucun soumetteur connu, admins seuls"
    payload = _upd_admins(sse_events)[0]
    assert payload["job_id"] == JOB_ID
    assert payload["state"] == "running"
    assert payload["terminal"] is False
    assert payload["submitted_by"] is None


@pytest.mark.asyncio
async def test_mirror_state_change_targets_submitter_and_admins(
        async_session, sse_events):
    """Changement d'état d'un job UI : le soumetteur (`triggered_by`)
    reçoit l'event via send_to_user ET les admins via send_to_admins —
    même payload, submitted_by = le username du miroir."""
    user = await _user(async_session, "adminui", is_admin=False)
    await _ui_job(async_session, state="queued", username="adminui")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="running", step="build")])
        await sync_once(_client(), async_session)

    assert len(_upd_admins(sse_events)) == 1
    payload = _upd_admins(sse_events)[0]
    assert payload["state"] == "running"
    assert payload["submitted_by"] == "adminui"
    assert _upd_users(sse_events) == [(user.id, payload)], \
        "le soumetteur reçoit le MÊME payload par son id"


@pytest.mark.asyncio
async def test_mirror_awaiting_approval_emits_flag(async_session, sse_events):
    """Entrée en attente d'approbation : is_awaiting_approval=True porté
    par l'event (la carte « Plan en attente » du front en vit)."""
    await _user(async_session, "adminui")
    await _ui_job(async_session, state="queued", username="adminui")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="awaiting_approval", step="plan",
                                plan={"steps": []})])
        await sync_once(_client(), async_session)

    emissions = _upd(sse_events)
    assert len(_upd_admins(sse_events)) == 1, "l'entrée en attente est une transition"
    payload = _upd_admins(sse_events)[0]
    assert payload["state"] == "awaiting_approval"
    assert payload["is_awaiting_approval"] is True
    assert payload["terminal"] is False


@pytest.mark.asyncio
async def test_mirror_blocked_host_step_emits(async_session, sse_events):
    """Entrée dans blocked_host_step : transition émise (l'attente d'une
    action hôte lève le plafond de suivi côté front)."""
    await _user(async_session, "adminui")
    await _ui_job(async_session, state="running", username="adminui")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="blocked_host_step", step="host")])
        await sync_once(_client(), async_session)

    assert len(_upd_admins(sse_events)) == 1
    assert _upd_admins(sse_events)[0]["state"] == "blocked_host_step"


@pytest.mark.asyncio
async def test_mirror_verdict_emits_terminal(async_session, sse_events):
    """Verdict success (running → succeeded) : terminal=True, résumé du
    verdict — l'event remplace le coup de poll qui découvrait le verdict."""
    await _user(async_session, "adminui")
    await _ui_job(async_session, state="running", username="adminui")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="succeeded", step=None,
                                verdict={"reason": "ok"})])
        await sync_once(_client(), async_session)

    emissions = _upd(sse_events)
    assert len(_upd_admins(sse_events)) == 1, "le verdict est une transition"
    payload = _upd_admins(sse_events)[0]
    assert payload["state"] == "succeeded"
    assert payload["terminal"] is True
    assert payload["verdict_summary"] == "ok"


@pytest.mark.asyncio
async def test_mirror_step_change_emits_within_same_state(
        async_session, sse_events):
    """Changement d'ÉTAPE à état constant (running/switch →
    running/healthcheck) : transition émise (le journal du front avance)."""
    await _user(async_session, "adminui")
    await _ui_job(async_session, state="running", step="switch",
                  username="adminui")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="running", step="healthcheck")])
        await sync_once(_client(), async_session)

    assert len(_upd_admins(sse_events)) == 1, "l'étape est une transition"
    assert _upd_admins(sse_events)[0]["step"] == "healthcheck"
    assert _upd_admins(sse_events)[0]["state"] == "running"


@pytest.mark.asyncio
async def test_mirror_quiet_pass_emits_nothing(async_session, sse_events):
    """Un passage SANS changement (état + étape identiques) n'émet RIEN :
    l'event n'est pas un battement de poll."""
    await _user(async_session, "adminui")
    await _ui_job(async_session, state="running", step="switch",
                  username="adminui")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="running", step="switch")])
        await sync_once(_client(), async_session)
        assert _upd(sse_events) == [], "aucun changement ⇒ aucune émission"
        await sync_once(_client(), async_session)
        assert _upd(sse_events) == [], \
            "le second passage identique n'émet pas davantage"


@pytest.mark.asyncio
async def test_mirror_unreachable_emits_nothing(async_session, sse_events):
    """Moteur injoignable (EngineError) : état inconnu — aucune ligne
    modifiée, AUCUNE émission (on ne diffuse pas ce qu'on ne sait pas)."""
    await _ui_job(async_session, state="queued", username="adminui")
    with respx.mock(assert_all_called=False) as mock:
        mock.get(f"{ENGINE_HOST}/jobs").respond(503)
        await sync_once(_client(), async_session)
    assert _upd(sse_events) == []


@pytest.mark.asyncio
async def test_emission_failure_never_breaks_mirror(async_session,
                                                    monkeypatch):
    """Best-effort : une panne SSE ne fait JAMAIS échouer le passage du
    miroir (la ligne est committée, l'audit et les notifications intacts)."""
    await _user(async_session, "adminui")
    await _ui_job(async_session, state="running", username="adminui")

    async def broken(event_type, data=None):
        raise RuntimeError("sse down test")

    monkeypatch.setattr("app.routes.events.send_to_admins", broken)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="succeeded", verdict={"reason": "ok"})])
        result = await sync_once(_client(), async_session)  # ne doit PAS lever

    assert result["finished"] == [JOB_ID]
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "succeeded"


# ===== Routes : soumission et actions passthrough =====


class _FakeEngine:
    """Moteur simulé : le POST est joué par le test (patron des proxys)."""

    def __init__(self, responses):
        self._responses = list(responses)
        self.calls = []

    async def create_job(self, kind, subject, *, dry_run=False,
                         auto_approve=False, request=None):
        self.calls.append(("create_job", kind, subject))
        return self._responses.pop(0)

    async def approve(self, job_id, values):
        self.calls.append(("approve", job_id))
        return self._responses.pop(0)


@pytest.mark.asyncio
async def test_submit_emits_immediately(async_session, sse_events,
                                        monkeypatch):
    """Soumission 202 : l'event part IMMÉDIATEMENT depuis la route (sans
    attendre le tour du miroir), soumetteur = l'admin qui soumet."""
    admin = await _user(async_session, "submitadmin")
    fake = _FakeEngine([(202, {"job": _view(state="queued", step=None)})])
    monkeypatch.setattr(updates_routes, "_engine_for_request", lambda: fake)

    view = await updates_routes._submit_and_track(
        None, admin, async_session, "exemple-app",
        {"mode": "update"}, details_fmt="app {slug} dry_run=False job {job_id}")

    assert view.id == JOB_ID
    assert len(_upd_admins(sse_events)) == 1, "UNE émission à la soumission"
    payload = _upd_admins(sse_events)[0]
    assert payload["job_id"] == JOB_ID
    assert payload["state"] == "queued"
    assert payload["submitted_by"] == "submitadmin"
    assert _upd_users(sse_events) == [(admin.id, payload)], \
        "le soumetteur est visé en plus des admins"


@pytest.mark.asyncio
async def test_submit_refused_by_engine_emits_nothing(
        async_session, sse_events, monkeypatch):
    """409 du moteur (« un job est déjà en cours ») : ni miroir ni audit —
    et AUCUNE émission (la soumission n'a pas eu lieu)."""
    admin = await _user(async_session, "submitadmin")
    fake = _FakeEngine([(409, {"detail": "un job est déjà en cours"})])
    monkeypatch.setattr(updates_routes, "_engine_for_request", lambda: fake)

    await updates_routes._submit_and_track(
        None, admin, async_session, "exemple-app",
        {"mode": "update"}, details_fmt="app {slug} dry_run=False job {job_id}")

    assert _upd(sse_events) == []


@pytest.mark.asyncio
async def test_approve_action_emits_fresh_state(async_session, sse_events,
                                                monkeypatch):
    """Approbation passthrough réussie : l'event porte l'état FRAIS de la
    vue moteur (running), le soumetteur D'ORIGINE (triggered_by du miroir,
    ici distinct de l'admin qui approuve) est visé en plus des admins."""
    submitter = await _user(async_session, "adminui")
    actor = await _user(async_session, "approver")
    await _ui_job(async_session, state="awaiting_approval", step="plan",
                  username="adminui")
    fake = _FakeEngine([(202, {"job": _view(state="running",
                                            step="switch")})])
    monkeypatch.setattr(updates_routes, "_engine_for_request", lambda: fake)

    response = await updates_routes._run_job_action(
        None, actor, async_session, JOB_ID, "update_job_approved",
        lambda engine: engine.approve(JOB_ID, {}))

    assert response.status_code == 202
    assert len(_upd_admins(sse_events)) == 1
    payload = _upd_admins(sse_events)[0]
    assert payload["state"] == "running", "l'état FRAIS de la vue moteur"
    assert payload["is_awaiting_approval"] is False
    assert payload["submitted_by"] == "adminui"
    assert _upd_users(sse_events) == [(submitter.id, payload)], \
        "le soumetteur d'origine, pas l'admin qui approuve"


@pytest.mark.asyncio
async def test_action_refused_emits_nothing(async_session, sse_events,
                                            monkeypatch):
    """409 (état entre-temps changé) : passthrough sans émission — rien
    n'a transitionné côté moteur."""
    await _user(async_session, "adminui")
    await _ui_job(async_session, state="awaiting_approval", step="plan",
                  username="adminui")
    fake = _FakeEngine([(409, {"detail": "état entre-temps changé"})])
    monkeypatch.setattr(updates_routes, "_engine_for_request", lambda: fake)

    response = await updates_routes._run_job_action(
        None, None, async_session, JOB_ID, "update_job_approved",
        lambda engine: engine.approve(JOB_ID, {}))

    assert response.status_code == 409
    assert _upd(sse_events) == []


# ===== Ciblage : résolution du soumetteur =====


@pytest.mark.asyncio
async def test_submitter_user_id_resolution(async_session):
    """`triggered_by` → id du soumetteur ; inconnu (job CLI, admin
    renommé) ou absent ⇒ None SANS lever — les admins restent visés."""
    user = await _user(async_session, "adminui")
    assert await submitter_user_id(async_session, "adminui") == user.id
    assert await submitter_user_id(async_session, "inconnu") is None
    assert await submitter_user_id(async_session, None) is None


# ===== Hygiène : best-effort de la route (panne SSE) =====


@pytest.mark.asyncio
async def test_submit_survives_sse_outage(async_session, monkeypatch):
    """Une panne d'émission ne masque jamais le 202 : la vue du miroir est
    rendue, la ligne et l'audit commités."""
    admin = await _user(async_session, "submitadmin")

    async def broken(event_type, data=None):
        raise RuntimeError("sse down test")

    monkeypatch.setattr("app.routes.events.send_to_admins", broken)
    fake = _FakeEngine([(202, {"job": _view(state="queued", step=None)})])
    monkeypatch.setattr(updates_routes, "_engine_for_request", lambda: fake)

    view = await updates_routes._submit_and_track(
        None, admin, async_session, "exemple-app",
        {"mode": "update"}, details_fmt="app {slug} dry_run=False job {job_id}")
    assert view.id == JOB_ID
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row is not None and row.triggered_by == "submitadmin"
