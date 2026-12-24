# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Ouverture/clôture des segments d'usage par application.

Branché sur le cycle de vie des sessions UserSession :
- présence dans une app (update_session_activity) -> ouverture d'un segment par (session, app)
- déconnexion SSE de l'app (handle_app_disconnect) -> clôture 'disconnect'
- logout (end_session)                    -> clôture 'logout'
- timeout (cleanup_stale_sessions)        -> clôture 'timeout'
- révocation admin (revoke_session)       -> clôture 'forced'
"""
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import select, and_
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AppUsageSegment, UserSession, utcnow

# Raisons UserSession -> raisons AppUsageSegment
SEGMENT_REASON_MAP = {
    "explicit": "logout",
    "timeout": "timeout",
    "token_revoked": "forced",
    "browser_closed": "logout",
    "sse_disconnect": "timeout",
}

# Garde d'écriture de la preuve de présence : on ne réécrit pas last_seen_at
# plus souvent qu'une fois par minute (une preuve = un UPDATE de moins).
SEGMENT_SEEN_MIN_INTERVAL_S = 60


async def _get_open_segment(
    db: AsyncSession, session_id: int, app_slug: Optional[str] = None
) -> Optional[AppUsageSegment]:
    conditions = [
        AppUsageSegment.session_id == session_id,
        AppUsageSegment.ended_at == None,  # noqa: E711
    ]
    if app_slug is not None:
        conditions.append(AppUsageSegment.app_slug == app_slug)
    result = await db.execute(
        select(AppUsageSegment).where(and_(*conditions))
        .order_by(AppUsageSegment.started_at.desc()).limit(1)
    )
    return result.scalar_one_or_none()


async def close_open_segments(
    db: AsyncSession, session_id: int, ended_at: datetime, end_reason: str
) -> int:
    """Clôture tous les segments ouverts d'une session.

    Usage parallèle : N segments ouverts par (session, app) est le cas normal ;
    ceux encore ouverts à la fermeture de session (leur connexion SSE n'a pas
    signalé de départ) sont clos ici d'un coup."""
    result = await db.execute(
        select(AppUsageSegment).where(
            and_(
                AppUsageSegment.session_id == session_id,
                AppUsageSegment.ended_at == None,  # noqa: E711
            )
        )
        # Filet anti-deadlock : ordre déterministe des UPDATE multi-lignes
        .order_by(AppUsageSegment.id)
    )
    segments = result.scalars().all()
    for seg in segments:
        # Clamp défensif : jamais de ended_at antérieur au started_at
        seg.ended_at = max(ended_at, seg.started_at)
        seg.end_reason = end_reason
    return len(segments)


async def close_app_segment(
    db: AsyncSession, session_id: int, app_slug: str, ended_at: datetime, end_reason: str
) -> int:
    """Ferme le(s) segment(s) ouverts d'un couple (session, app) uniquement."""
    result = await db.execute(
        select(AppUsageSegment).where(and_(
            AppUsageSegment.session_id == session_id,
            AppUsageSegment.app_slug == app_slug,
            AppUsageSegment.ended_at == None,  # noqa: E711
        ))
        # Filet anti-deadlock : ordre déterministe des UPDATE multi-lignes
        .order_by(AppUsageSegment.id)
    )
    segments = result.scalars().all()
    for seg in segments:
        seg.ended_at = max(ended_at, seg.started_at)
        seg.end_reason = end_reason
    return len(segments)


async def touch_app_presence(
    db: AsyncSession, session: UserSession, app_slug: str, now: Optional[datetime] = None
) -> bool:
    """Présence dans une app : ouvre un segment par couple (session, app).
    Les segments des autres apps restent ouverts (usage parallèle multi-onglets) ;
    ils sont fermés par leur propre connexion SSE ou à la fermeture de session.
    `last_seen_at` (preuve de présence) est posé à l'ouverture, puis réécrit
    uniquement si l'écart depuis la dernière preuve atteint
    SEGMENT_SEEN_MIN_INTERVAL_S (60 s) — un segment sans preuve fraîche est
    fermé 'idle' par close_idle_app_segments.
    Returns: True si un segment a été ouvert (présence nouvelle)."""
    now = now or utcnow()
    open_seg = await _get_open_segment(db, session.id, app_slug)
    if open_seg is not None:
        # Garde d'écriture : pas de réécriture de la preuve à chaque appel
        if (
            open_seg.last_seen_at is None
            or (now - open_seg.last_seen_at).total_seconds() >= SEGMENT_SEEN_MIN_INTERVAL_S
        ):
            open_seg.last_seen_at = now
        return False
    db.add(AppUsageSegment(
        session_id=session.id,
        user_id=session.user_id,
        app_slug=app_slug,
        started_at=now,
        last_seen_at=now,
    ))
    return True


async def touch_app_presence_for_user(
    db: AsyncSession, user_id: int, app_slug: str, now: Optional[datetime] = None
) -> bool:
    """Présence dans une app pour un utilisateur : cherche sa session ouverte
    (dernier login_at, logout_at IS NULL) et délègue à touch_app_presence.
    Sans session ouverte : renvoie False sans rien créer — un rafraîchissement
    OIDC ne crée JAMAIS de session."""
    result = await db.execute(
        select(UserSession).where(
            and_(
                UserSession.user_id == user_id,
                UserSession.logout_at == None,  # noqa: E711
            )
        ).order_by(UserSession.login_at.desc())
        .limit(1)
    )
    session = result.scalar_one_or_none()
    if session is None:
        return False
    return await touch_app_presence(db, session, app_slug, now=now)


async def close_idle_app_segments(
    db: AsyncSession, idle_minutes: int, now: Optional[datetime] = None
) -> int:
    """Ferme les segments d'usage ouverts sans preuve de présence depuis
    idle_minutes (session encore ouverte) : end_reason='idle',
    ended_at=max(last_seen_at + idle, started_at) (clamp défensif).
    Anti-deadlock : verrou de ligne de session (lock_session_for_close) AVANT
    les écritures, segments traités par (session_id, id) croissants.
    Ne commit pas (la transaction appartient à l'appelant).
    Returns: le nombre de segments fermés."""
    # Import local (comme events.py) : audit.py importe usage_tracking
    from app.routes.audit import lock_session_for_close

    now = now or utcnow()
    idle = timedelta(minutes=idle_minutes)
    result = await db.execute(
        select(AppUsageSegment)
        .join(UserSession, AppUsageSegment.session_id == UserSession.id)
        .where(and_(
            AppUsageSegment.ended_at == None,  # noqa: E711
            UserSession.logout_at == None,  # noqa: E711
            AppUsageSegment.last_seen_at < now - idle,
        ))
        # Filet anti-deadlock : ordre déterministe des UPDATE multi-lignes
        .order_by(AppUsageSegment.session_id, AppUsageSegment.id)
    )
    segments = result.scalars().all()

    closed = 0
    session_state: dict = {}  # session_id -> session encore ouverte sous verrou
    for seg in segments:
        if seg.session_id not in session_state:
            session = await lock_session_for_close(db, seg.session_id)
            session_state[seg.session_id] = (
                session is not None and session.logout_at is None
            )
        if not session_state[seg.session_id]:
            continue  # fermée entre-temps par un writer concurrent
        seg.ended_at = max(seg.last_seen_at + idle, seg.started_at)
        seg.end_reason = "idle"
        closed += 1
    return closed


async def close_segments_for_session(
    db: AsyncSession,
    session: UserSession,
    end_reason: str,
    ended_at: Optional[datetime] = None,
) -> None:
    """Clôture le segment ouvert d'une session à sa fermeture."""
    await close_open_segments(db, session.id, ended_at or utcnow(), end_reason)
