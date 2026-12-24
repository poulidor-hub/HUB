# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

from datetime import timedelta
from sqlalchemy import select
from app.models import AppUsageSegment, utcnow
from app.routes.audit import start_session
from app.usage_tracking import touch_app_presence


async def open_segment(async_session, user, app_slug, *, seen_minutes_ago):
    """Ouvre une session et un segment d'usage ; fixe la dernière preuve de présence."""
    session = await start_session(async_session, user.id)
    await touch_app_presence(async_session, session, app_slug)
    seg = (await async_session.execute(select(AppUsageSegment))).scalar_one()
    seg.last_seen_at = utcnow() - timedelta(minutes=seen_minutes_ago)
    await async_session.commit()
    return session, seg.id
