# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Fermeture des segments d'usage sans preuve de présence (app_idle_minutes)."""
from datetime import timedelta

from sqlalchemy import select

from app.models import AppUsageSegment, UserSession, utcnow
from app.usage_tracking import (
    close_idle_app_segments, touch_app_presence, touch_app_presence_for_user,
)
from tests.presence_helpers import open_segment


async def test_touch_refreshes_last_seen_after_interval(async_session, test_user):
    session, seg_id = await open_segment(async_session, test_user, "a", seen_minutes_ago=5)
    await touch_app_presence(async_session, session, "a")
    seg = await async_session.get(AppUsageSegment, seg_id)
    assert (utcnow() - seg.last_seen_at).total_seconds() < 5

async def test_touch_does_not_rewrite_within_interval(async_session, test_user):
    session, seg_id = await open_segment(async_session, test_user, "a", seen_minutes_ago=0.2)
    before = (await async_session.get(AppUsageSegment, seg_id)).last_seen_at
    await touch_app_presence(async_session, session, "a")
    assert (await async_session.get(AppUsageSegment, seg_id)).last_seen_at == before

async def test_touch_for_user_without_session_creates_nothing(async_session, test_user):
    assert await touch_app_presence_for_user(async_session, test_user.id, "a") is False
    assert not (await async_session.execute(select(AppUsageSegment))).scalars().all()
    assert not (await async_session.execute(select(UserSession))).scalars().all()

async def test_idle_segment_closed_with_reason_idle(async_session, test_user):
    await open_segment(async_session, test_user, "a", seen_minutes_ago=25)
    assert await close_idle_app_segments(async_session, 20) == 1
    seg = (await async_session.execute(select(AppUsageSegment))).scalar_one()
    assert seg.end_reason == "idle" and seg.ended_at is not None

async def test_live_segment_not_closed(async_session, test_user):
    await open_segment(async_session, test_user, "a", seen_minutes_ago=5)
    assert await close_idle_app_segments(async_session, 20) == 0

async def test_ended_at_never_before_started_at(async_session, test_user):
    await open_segment(async_session, test_user, "a", seen_minutes_ago=25)
    seg = (await async_session.execute(select(AppUsageSegment))).scalar_one()
    seg.started_at = seg.last_seen_at + timedelta(minutes=30)   # départ dans le futur : clamp
    await async_session.commit()
    await close_idle_app_segments(async_session, 20)
    seg = (await async_session.execute(select(AppUsageSegment))).scalar_one()
    assert seg.ended_at >= seg.started_at
