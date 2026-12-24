# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests de la cadence du heartbeat SSE (/api/events/stream).

Contexte (août 2026) : Firefox 154 coupe une connexion SSE active environ
25-29 s après le dernier octet reçu (reproduit en labo headless, profil
vierge, indépendamment de nginx/hub-api). Avec un heartbeat de 30 s, la
connexion mourait entre deux pings — déconnexions toutes les ~55 s observées
en production. Le heartbeat doit rester strictement inférieur à ce seuil.

Note harness : on pilote l'app en ASGI brut (scope/receive/send) plutôt
qu'avec httpx ASGITransport, car le receive() de httpx renvoie
http.disconnect dès que le body de requête est épuisé — un GET sans body
voit donc une « déconnexion » immédiate remonter dans is_disconnected(),
ce qui tue le générateur artificiellement.
"""
import asyncio
import contextlib

import pytest

from app.main import app
from app.routes.auth import generate_beacon_token
from app.routes.events import close_all_sse_connections, reset_shutdown_event

# Fenêtre de test : le premier ping doit arriver en moins de 22 s
# (heartbeat sain ≤ 20 s ; seuil de coupure Firefox ~25-29 s).
FIRST_PING_TIMEOUT_S = 22


def _http_scope(path_qs: str) -> dict:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path_qs.split("?", 1)[0],
        "raw_path": path_qs.split("?", 1)[0].encode(),
        "query_string": path_qs.split("?", 1)[1].encode(),
        "root_path": "",
        "headers": [(b"host", b"testserver")],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }


async def _collecter_premier_ping(path_qs: str, timeout_s: float) -> bool:
    """Conduit l'app en ASGI brut avec un client toujours connecté
    (receive() bloque indéfiniment, comme un vrai navigateur) et attend
    le premier chunk body contenant un ping."""
    loop = asyncio.get_running_loop()
    got_ping = loop.create_future()
    status_holder = {}

    async def receive():
        # Client jamais déconnecté : aucune frame http.disconnect,
        # l'attente est levée par l'annulation (is_disconnected).
        await asyncio.Event().wait()
        return {"type": "http.disconnect"}

    async def send(message):
        if message["type"] == "http.response.start":
            status_holder["status"] = message["status"]
        elif message["type"] == "http.response.body":
            body = message.get("body", b"")
            if b'"ping"' in body and not got_ping.done():
                got_ping.set_result(True)

    task = loop.create_task(app(_http_scope(path_qs), receive, send))
    try:
        await asyncio.wait_for(got_ping, timeout=timeout_s)
        return True
    except asyncio.TimeoutError:
        return False
    finally:
        # Déconnexion coopérative : même chemin que le shutdown du serveur
        # (close_all_sse_connections pousse un message shutdown) — le
        # générateur sort proprement entre deux heartbeats. Un task.cancel()
        # pendant un heartbeat DB en vol wedge la connexion aiosqlite
        # (StaticPool partagé) et fait hang le teardown (drop_all) de la
        # fixture async_engine.
        await close_all_sse_connections()
        try:
            await asyncio.wait_for(task, timeout=5)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        reset_shutdown_event()


class TestSSEHeartbeatCadence:
    """Le heartbeat SSE doit battre plus vite que le seuil de coupure Firefox."""

    @pytest.mark.asyncio
    @pytest.mark.slow
    async def test_premier_ping_sous_22s(self):
        """
        Un client SSE authentifié (beacon_token) doit recevoir un premier
        ping en moins de 22 s, sinon Firefox tue la connexion entre deux
        pings (~25-29 s après le dernier octet reçu).
        """
        # user_id factice : beacon HMAC valide, aucune ligne de session en DB
        user_id = 999999
        beacon = generate_beacon_token(user_id)
        path_qs = f"/api/events/stream?user_id={user_id}&beacon_token={beacon}"

        ping_recu = await _collecter_premier_ping(path_qs, FIRST_PING_TIMEOUT_S)

        assert ping_recu, (
            "Aucun ping SSE reçu en 22 s : le heartbeat est trop espacé. "
            "Firefox coupe la connexion ~25-29 s après le dernier octet reçu. "
            "Vérifier asyncio.wait_for(queue.get(), timeout=...) dans "
            "app/routes/events.py."
        )


# ── Arrêt du flux et connexion SQLite unique du test ─────────────────────────
#
# Régression du 24/12/2026 : test_sse_app_param.py::test_stream_with_app_opens_segment
# échouait par intermittence sous charge (sqlite3.ProgrammingError: Cannot
# operate on a closed database — 1 passage complet sur 2).
#
# Mécanisme : la connexion SSE démarre le health checker (routes/events.py →
# start_cleanup_task), qui ouvre ses propres sessions ; à la fermeture du
# flux, stop_health_checker() l'arrête par Task.cancel(). Une tâche
# SQLAlchemy async annulée PENDANT un aller-retour base invalide SA
# connexion (CancelledError compte pour une déconnexion, par conception) :
# sans effet sur un pool réel, fatal sur le StaticPool des tests — connexion
# SQLite unique, que la session du test utilise ensuite. Sous charge, le
# cycle de 10 s du checker dérive jusqu'à l'arrêt du flux (15 s) et
# l'annulation tombe en vol.


def _ralentir_requete_health_checker(monkeypatch, duree: float) -> None:
    """Allonge, DANS LE THREAD SQLite (jamais la boucle d'événements),
    l'aller-retour base du health checker (sa lecture des apps actives) :
    sans la boucle périodique inactive (conftest), l'arrêt du flux le trouve
    forcément en vol."""
    import time

    import aiosqlite.core as aiosqlite_core

    original = aiosqlite_core.Connection._execute

    async def _execute(self, fn, *args, **kwargs):
        sql = args[0] if args else ""
        if (getattr(fn, "__name__", "") == "execute"
                and isinstance(sql, str)
                and "applications" in sql and "is_unmanaged" in sql):
            def lent(*a, **k):
                time.sleep(duree)
                return fn(*a, **k)

            return await original(self, lent, *args, **kwargs)
        return await original(self, fn, *args, **kwargs)

    monkeypatch.setattr(aiosqlite_core.Connection, "_execute", _execute)


@pytest.mark.asyncio
async def test_arret_flux_ne_referme_pas_la_connexion_du_test(
        async_engine, async_session, test_user, test_app, monkeypatch):
    """L'arrêt du flux coïncide avec un cycle du health checker (intervalles
    raccourcis, requête du checker allongée dans le thread SQLite) : la
    session du test doit toujours pouvoir lire après la fermeture — la
    boucle périodique est inactive en test (conftest :
    _health_checker_loop_idle), l'annulation ne touche plus la base."""
    from sqlalchemy import select

    from app import health_checker
    from app.models import AppUsageSegment
    from app.routes import events as sse_events
    from tests.test_usage_segments import _make_session

    monkeypatch.setattr(sse_events, "HEARTBEAT_INTERVAL_S", 0.30)
    monkeypatch.setattr(health_checker, "HEALTH_CHECK_INTERVAL", 0.02)
    _ralentir_requete_health_checker(monkeypatch, 0.12)
    await _make_session(async_session, test_user)
    sse_events._last_seen.pop(test_user.id, None)
    sse_events._last_app_slug.pop(test_user.id, None)
    beacon = generate_beacon_token(test_user.id)
    path_qs = (f"/api/events/stream?user_id={test_user.id}"
               f"&beacon_token={beacon}&app=test-app")

    assert await _collecter_premier_ping(path_qs, timeout_s=6)

    # Le flux est fermé (le health checker a été arrêté) : la connexion du
    # test doit être intacte.
    segs = (await async_session.execute(select(AppUsageSegment))).scalars().all()
    assert any(s.app_slug == "test-app" and s.ended_at is None for s in segs)
