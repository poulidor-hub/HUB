# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests de l'émetteur SSE `workshop_op_changed` (Task 4 du plan temps réel
Hub — docs/superpowers/plans/2026-12-19-temps-reel-hub.md).

Convention du dépôt (cf. test_sse_realtime_events.py) : l'infra d'émission
est capturée en remplaçant les fonctions du module SOURCE app.routes.events
(workshop_service fait un import LOCAL de send_to_admins, pattern
health_checker.py:466 — l'attribut du module est résolu à l'appel).

Transitions couvertes (transitions RÉELLES du code, via les points de
passage uniques `_update_op` / `start_workshop_operation`) :
- création de l'opération (status DB `pending`)        → `started`
- prise en charge par le dispatch (`running`)          → `running`
- changement d'étape (`_step`, statut reste `running`) → `running` + step
- verdict (`success`)                                  → `done`
- verdict (`failed`, échec ou annulation)              → `failed`

Payload épinglé au plan : {slug, operation, status, current_step} —
ciblage ADMINS uniquement (jamais broadcast).
"""

import asyncio

import pytest
from sqlalchemy import select

import app.workshop_service as ws
from app.models import WorkshopOperation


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


def _ws_emissions(captured):
    """Filtre les captures pour workshop_op_changed : [(canal, payload)]."""
    return [(ch, d) for (ch, t, d) in captured if t == "workshop_op_changed"]


async def _new_op(async_session, slug="wssse", operation="ship",
                  status="pending") -> WorkshopOperation:
    op = WorkshopOperation(app_slug=slug, operation=operation,
                           status=status, triggered_by="admin")
    async_session.add(op)
    await async_session.commit()
    await async_session.refresh(op)
    # Évince l'objet de l'identity map : les écritures de fond (_update_op)
    # passent par une autre session (maker patché) — sans expunge, une relecture
    # rendrait l'instance en cache sans relire la ligne (pattern _mk_op de
    # test_workshop_service).
    async_session.expunge(op)
    return op


# ===== Payload épinglé : mapping des statuts DB vers le contrat SSE =====


@pytest.mark.asyncio
async def test_start_operation_emits_started_to_admins(async_session, sse_events,
                                                       monkeypatch):
    """Création de l'opération (status DB pending) → `started`, ciblé admins."""
    async def fake_run(op_id, slug, operation, ref=None):
        return None

    monkeypatch.setattr(ws, "_run_workshop_operation", fake_run)
    await ws.start_workshop_operation("wssse", "ship", "admin")
    await asyncio.sleep(0)  # laisse la tâche de fond (no-op) se terminer

    emissions = _ws_emissions(sse_events)
    assert ("admins", {"slug": "wssse", "operation": "ship",
                       "status": "started", "current_step": None}) in emissions


@pytest.mark.asyncio
async def test_running_transition_emits_running(async_session, sse_events):
    """Prise en charge par le dispatch (`_update_op status='running'`)."""
    op = await _new_op(async_session)
    await ws._update_op(op.id, status="running")

    emissions = _ws_emissions(sse_events)
    assert ("admins", {"slug": "wssse", "operation": "ship",
                       "status": "running", "current_step": None}) in emissions


@pytest.mark.asyncio
async def test_step_transition_emits_running_with_step(async_session, sse_events):
    """Changement d'étape (`_step`) : statut reste `running`, step porté."""
    op = await _new_op(async_session, status="running")
    await ws._step(op.id, "build", "Rebuild de l'atelier")

    emissions = _ws_emissions(sse_events)
    assert ("admins", {"slug": "wssse", "operation": "ship",
                       "status": "running", "current_step": "build"}) in emissions


@pytest.mark.asyncio
async def test_success_transition_maps_done(async_session, sse_events):
    """Verdict succès (status DB `success`, current_step='done') → `done`."""
    op = await _new_op(async_session, status="running")
    await ws._update_op(op.id, status="success", current_step="done")

    emissions = _ws_emissions(sse_events)
    assert ("admins", {"slug": "wssse", "operation": "ship",
                       "status": "done", "current_step": "done"}) in emissions


@pytest.mark.asyncio
async def test_failed_transition_maps_failed(async_session, sse_events):
    """Verdict échec via `_fail` (status DB `failed`) → `failed`."""
    op = await _new_op(async_session, status="running")
    await ws._step(op.id, "build")
    await ws._fail(op.id, RuntimeError("boom test"))

    emissions = _ws_emissions(sse_events)
    assert ("admins", {"slug": "wssse", "operation": "ship",
                       "status": "failed", "current_step": "build"}) in emissions


@pytest.mark.asyncio
async def test_cancelled_transition_emits_failed(async_session, sse_events):
    """Annulation (CancelledError → status='failed', step='annulé') → `failed`."""
    op = await _new_op(async_session, status="running")
    await ws._update_op(op.id, status="failed", current_step="annulé")

    emissions = _ws_emissions(sse_events)
    assert ("admins", {"slug": "wssse", "operation": "ship",
                       "status": "failed", "current_step": "annulé"}) in emissions


# ===== Ciblage + hygiène d'émission =====


@pytest.mark.asyncio
async def test_emissions_are_admin_targeted_only(async_session, sse_events):
    """AUCUNE émission workshop_op_changed en broadcast : admins uniquement
    (Review Focus 2)."""
    op = await _new_op(async_session)
    await ws._update_op(op.id, status="running")
    await ws._step(op.id, "build")
    await ws._update_op(op.id, status="success", current_step="done")

    emissions = _ws_emissions(sse_events)
    assert emissions, "au moins une émission attendue"
    assert all(ch == "admins" for ch, _ in emissions), \
        f"ciblage non admins : {emissions}"
    broadcasts = [d for (ch, t, d) in sse_events
                  if t == "workshop_op_changed" and ch == "broadcast"]
    assert broadcasts == []


@pytest.mark.asyncio
async def test_logs_only_update_emits_nothing(async_session, sse_events):
    """Une mise à jour de LOGS seuls (warning mtime, journal) n'émet PAS :
    l'émission est réservée aux transitions (statut / étape)."""
    op = await _new_op(async_session)
    await ws._update_op(op.id, logs="⚠ warning sans transition\n")

    assert _ws_emissions(sse_events) == []


@pytest.mark.asyncio
async def test_emission_failure_does_not_break_operation(async_session, monkeypatch):
    """Best-effort : une panne SSE ne fait JAMAIS échouer l'opération
    (l'émission est dans le chemin critique du dispatch)."""
    async def broken_admins(event_type, data=None):
        raise RuntimeError("sse down test")

    monkeypatch.setattr("app.routes.events.send_to_admins", broken_admins)

    op = await _new_op(async_session)
    await ws._update_op(op.id, status="running")  # ne doit PAS lever

    # Le statut est bien committé malgré la panne d'émission.
    row = (await async_session.execute(
        select(WorkshopOperation).where(WorkshopOperation.id == op.id)
    )).scalar_one()
    assert row.status == "running"
