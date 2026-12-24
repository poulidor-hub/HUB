# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Tests du balayage de présence (presence_sweep) — volet correction de présence."""
from datetime import timedelta

from sqlalchemy import select

import app.routes.events as events
from app.models import AppUsageSegment, utcnow
from app.routes.audit import start_session
from app.usage_tracking import touch_app_presence


async def test_sweep_refreshes_all_live_pairs(async_session, test_user, monkeypatch):
    session = await start_session(async_session, test_user.id)
    for app in ("a", "b"):
        await touch_app_presence(async_session, session, app)
    for seg in (await async_session.execute(select(AppUsageSegment))).scalars():
        seg.last_seen_at = utcnow() - timedelta(minutes=19)   # sous le seuil, à rafraîchir
    await async_session.commit()
    monkeypatch.setattr(events, "_app_connections", {(test_user.id, "a"): set(), (test_user.id, "b"): set()})
    monkeypatch.setattr(events, "_last_seen", {test_user.id: 0})
    out = await events.presence_sweep(async_session)
    assert out["refreshed"] == 2
    ages = [(utcnow() - s.last_seen_at).total_seconds() for s in
            (await async_session.execute(select(AppUsageSegment))).scalars()]
    assert max(ages) < 60            # les DEUX flux rafraîchis, pas seulement le dernier

async def test_sweep_keeps_all_live_pairs(async_session, test_user, monkeypatch):
    session = await start_session(async_session, test_user.id)
    for app in ("a", "b"):
        await touch_app_presence(async_session, session, app)
    for seg in (await async_session.execute(select(AppUsageSegment))).scalars():
        seg.last_seen_at = utcnow() - timedelta(minutes=40)   # au-delà du seuil
    await async_session.commit()
    monkeypatch.setattr(events, "_app_connections", {(test_user.id, "a"): set(), (test_user.id, "b"): set()})
    monkeypatch.setattr(events, "_last_seen", {test_user.id: 0})
    out = await events.presence_sweep(async_session)
    assert out["segments_closed"] == 0
    assert all(s.ended_at is None for s in (await async_session.execute(select(AppUsageSegment))).scalars())

async def test_sweep_closes_idle_non_live_segment(async_session, test_user, monkeypatch):
    session = await start_session(async_session, test_user.id)
    await touch_app_presence(async_session, session, "vikunja")
    seg = (await async_session.execute(select(AppUsageSegment))).scalar_one()
    seg.last_seen_at = utcnow() - timedelta(minutes=25)
    await async_session.commit()
    monkeypatch.setattr(events, "_app_connections", {})
    out = await events.presence_sweep(async_session)
    assert out["segments_closed"] == 1
