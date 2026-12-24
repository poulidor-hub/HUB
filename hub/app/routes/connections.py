# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Route GET /api/admin/connections — instantané des connexions par canal.

Onglet « Connexions » de l'outil « Accès & routage » (cockpit admin) :
par canal (VPN / Local / Externe), les personnes en ligne et les
applications qu'elles utilisent, plus les sites externes routés. Lecture
seule ; toute source indisponible dégrade la réponse, jamais une erreur
pour l'administrateur (§10 de la spec).

Le classement utilise l'IP enregistrée à l'ouverture de la session (§7.2) ;
un appareil dont un peer VPN est vivant (handshake récent) est classé VPN
en temps réel, règle la plus spécifique. Les préfixes « réseau local »
viennent du service hôte (cache 60 s) ; repli : le /24 du hub_host
configuré quand c'est un littéral IPv4 — sinon canal Local « indisponible »
et sessions rangées dans Externe (mention « réseau local inconnu »).
Jamais get_server_ip() (§4).
"""
import ipaddress
import time

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import get_current_admin, get_settings
from app.database import get_db
from app.models import (
    AppUsageSegment,
    Application,
    RoutedService,
    User,
    UserSession,
    utcnow,
)
from app.routes.audit import cleanup_stale_sessions
from app.routes.updates import proxy_host_tolerant
from app.routes.vpn import get_vpn_subnet, load_vpn_peers, vpn_lane_state
from app.usage_tracking import close_idle_app_segments

router = APIRouter(prefix="/api/admin/connections", tags=["connections"])

# Ordre des canaux (§7.2) : règle la plus spécifique d'abord.
LANE_KEYS = ("vpn", "local", "external")
LANE_LABELS = {"vpn": "VPN", "local": "Local", "external": "Externe"}

# Cache des préfixes locaux lus du service hôte : (time.monotonic(), [préfixes])
# — TTL 60 s (cadence du schéma : 10 s ; la lecture hôte ne suit pas chaque
# relevé). Remis à None ou périmé ⇒ relecture au prochain appel.
_host_prefixes_cache: tuple[float, list[str]] | None = None
_HOST_PREFIXES_TTL_S = 60.0


def classify_lane(
    ip: str | None,
    has_live_vpn_peer: bool,
    vpn_subnet: str,
    local_prefixes: list[str],
) -> str:
    """Canal d'une personne (§7.2) : « vpn » si peer vivant ou ip ∈
    vpn_subnet ; « local » si ip ∈ un préfixe local ; sinon « external ».
    IP nulle ou invalide → « external » (jamais d'exception : une adresse
    exotique ne doit pas faire échouer l'instantané)."""
    if has_live_vpn_peer:
        return "vpn"
    try:
        addr = ipaddress.ip_address(ip)
    except (TypeError, ValueError):
        return "external"
    try:
        if addr in ipaddress.ip_network(vpn_subnet):
            return "vpn"
    except ValueError:
        pass
    for prefix in local_prefixes or []:
        try:
            if addr in ipaddress.ip_network(prefix):
                return "local"
        except ValueError:
            continue
    return "external"


def local_network(hub_host: str | None) -> tuple[list[str], bool]:
    """Repli « réseau local » : le /24 du hub_host configuré quand c'est un
    littéral IPv4 — (["a.b.c.d/24"], True) ; ([], False) sinon (hostname,
    IPv6, vide) : le canal Local sera « indisponible »."""
    if not hub_host:
        return [], False
    try:
        addr = ipaddress.ip_address(hub_host)
    except ValueError:
        return [], False
    if addr.version != 4:
        return [], False
    return [str(ipaddress.ip_network(f"{addr}/24", strict=False))], True


async def _host_prefixes() -> tuple[list[str], bool]:
    """Préfixes du réseau local de l'hôte, lus du service hôte
    (proxy_host_tolerant("/interfaces"), cache TTL 60 s — cf.
    _host_prefixes_cache).

    La réponse du service donne prefixes par interface physique
    {<interface>: [préfixes]} : aplaties en une liste triée dédupliquée.
    Service injoignable, ancien, ou sans préfixes ⇒ repli local_network()
    sur le hub_host configuré — jamais d'exception (NE LÈVE PAS).
    """
    global _host_prefixes_cache
    now = time.monotonic()
    cached = _host_prefixes_cache
    if cached is not None and now - cached[0] < _HOST_PREFIXES_TTL_S:
        return cached[1], True
    verdict = await proxy_host_tolerant("/interfaces")
    data = verdict.get("data") or {}
    groups = data.get("prefixes") or {}
    prefixes = sorted(
        {p for group in groups.values() for p in (group or [])}
    )
    if verdict.get("available") and prefixes:
        _host_prefixes_cache = (now, prefixes)
        return prefixes, True
    return local_network(get_settings().hub_host)


def build_connections_snapshot(
    sessions,
    open_segments,
    usernames: dict[int, str],
    apps: dict[str, dict],
    services: list[dict],
    peers: list[dict],
    vpn_subnet: str,
    local_prefixes: list[str],
    local_network_known: bool,
    idle_minutes: int,
    vpn_lane_state: str = "ok",
) -> dict:
    """Instantané « Connexions » (§7, forme §10 plus idle_minutes) — PUR :
    aucun accès base ni chargement paresseux, la route fournit les données
    brutes (lignes UserSession / AppUsageSegment, colonnes lues : id,
    user_id, ip_address, login_at, last_activity_at / session_id, user_id,
    app_slug).

    peers : dicts de load_vpn_peers, toujours listés depuis la base
    (tunnel illisible ⇒ connected=False ; [] = VPN actif sans peer).
    L'état de la lane VPN (§13 : trois états distincts ok | disabled |
    unavailable) est décidé par la route via vpn_lane_state(db) — réglage
    vpn_enabled puis lisibilité du tunnel — et reçu en vpn_lane_state ;
    il ne se déduit PAS d'une liste (vide ≠ désactivé). Le classement par
    IP reste actif quel que soit l'état. Un peer connecté dont
    l'utilisateur n'a pas de session ouverte apparaît avec vpn_only=True
    et ne compte pas dans « online ».
    Un « flux » = un segment d'usage ouvert (couple personne × application).
    """
    # Peers VPN vivants, premier peer connecté par utilisateur
    live_peer_by_user: dict[int, dict] = {}
    for peer in peers:
        if peer.get("connected") and peer["user_id"] not in live_peer_by_user:
            live_peer_by_user[peer["user_id"]] = peer

    # Segments ouverts : slugs d'apps par utilisateur
    app_slugs_by_user: dict[int, set] = {}
    flows = 0
    for seg in open_segments:
        flows += 1
        app_slugs_by_user.setdefault(seg.user_id, set()).add(seg.app_slug)

    # Sessions → personnes agrégées par canal (l'utilisateur prime : un peer
    # vivant le classe VPN quels que soient les réseaux de ses sessions)
    lane_users: dict[str, dict[int, dict]] = {key: {} for key in LANE_KEYS}
    session_user_ids = {s.user_id for s in sessions}
    for session in sessions:
        peer = live_peer_by_user.get(session.user_id)
        lane_key = (
            "vpn"
            if peer
            else classify_lane(
                session.ip_address, False, vpn_subnet, local_prefixes
            )
        )
        bucket = lane_users[lane_key]
        if session.user_id not in bucket:
            if peer:
                entry = {
                    "user_id": session.user_id,
                    "username": peer.get("username")
                    or usernames.get(session.user_id)
                    or "—",
                    "device": peer.get("name"),
                    "ip": peer.get("vpn_ip"),
                    "apps": sorted(app_slugs_by_user.get(session.user_id, ())),
                    "vpn_only": False,
                    "last_handshake_ts": peer.get("last_handshake_ts"),
                }
            else:
                entry = {
                    "user_id": session.user_id,
                    "username": usernames.get(session.user_id) or "—",
                    "device": None,
                    "ip": session.ip_address,
                    "apps": sorted(app_slugs_by_user.get(session.user_id, ())),
                    "vpn_only": False,
                    "last_handshake_ts": None,
                }
            bucket[session.user_id] = entry

    # Peers connectés sans session ouverte : « VPN seul », hors « online »
    for user_id, peer in live_peer_by_user.items():
        if user_id in session_user_ids:
            continue
        lane_users["vpn"][user_id] = {
            "user_id": user_id,
            "username": peer.get("username") or usernames.get(user_id) or "—",
            "device": peer.get("name"),
            "ip": peer.get("vpn_ip"),
            "apps": [],
            "vpn_only": True,
            "last_handshake_ts": peer.get("last_handshake_ts"),
        }

    lanes = []
    for key in LANE_KEYS:
        state = "ok"
        if key == "vpn":
            # État fourni par la route (vpn_lane_state(db), §13) : le canal
            # reste visible et le classement par IP inchangé même désactivé.
            state = vpn_lane_state
        elif key == "local" and not local_network_known:
            state = "unavailable"
        lanes.append({
            "key": key,
            "label": LANE_LABELS[key],
            "state": state,
            "users": sorted(
                lane_users[key].values(),
                key=lambda u: (u["username"], u["user_id"]),
            ),
        })

    # Applications : personnes par (application × canal), les utilisées en
    # premier d'abord (traits du schéma §7.3 : regroupement de personnes)
    app_lanes: dict[str, dict[str, int]] = {
        slug: {"vpn": 0, "local": 0, "external": 0} for slug in apps
    }
    for key in LANE_KEYS:
        for entry in lane_users[key].values():
            for slug in entry["apps"]:
                counters = app_lanes.get(slug)
                if counters is not None:
                    counters[key] += 1
    apps_out = [
        {
            "slug": slug,
            "name": meta.get("name") or slug,
            "is_workshop": bool(meta.get("is_workshop")),
            "lanes": dict(counters),
        }
        for slug, meta in apps.items()
    ]
    apps_out.sort(key=lambda a: (-sum(a["lanes"].values()), a["slug"]))

    # Sites externes routés (pointillés du schéma : usage non enregistré)
    services_out = [
        {
            "name": s.get("name"),
            "dns_name": s.get("dns_name"),
            "target_url": s.get("target_url"),
            "is_enabled": bool(s.get("is_enabled")),
        }
        for s in services
    ]
    services_out.sort(key=lambda s: (s.get("name") or "", s.get("dns_name") or ""))

    return {
        "generated_at": utcnow().isoformat(),
        "idle_minutes": idle_minutes,
        "local_network_known": local_network_known,
        "lanes": lanes,
        "apps": apps_out,
        "services": services_out,
        "totals": {
            "online": len(session_user_ids),
            "flows": flows,
            "apps_active": len({
                slug for slugs in app_slugs_by_user.values() for slug in slugs
            }),
        },
    }


@router.get("")
async def get_connections(
    _: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
):
    """Instantané des connexions par canal et par application (§10).

    Corrections de fraîcheur d'abord — comme /sessions/active : nettoyage
    des sessions expirées puis fermeture des segments sans preuve de
    présence depuis app_idle_minutes (get_db ne commit pas : la fermeture
    doit persister). Toute source indisponible dégrade la réponse, jamais
    une erreur : 200 avec lanes « disabled »/« unavailable »."""
    await cleanup_stale_sessions(db)
    idle_closed = await close_idle_app_segments(db, get_settings().app_idle_minutes)
    if idle_closed:
        await db.commit()

    # Données brutes : build_connections_snapshot ne fait aucun accès base
    sessions = (
        await db.execute(
            select(UserSession).where(UserSession.logout_at == None)  # noqa: E711
        )
    ).scalars().all()
    open_segments = (
        await db.execute(
            select(AppUsageSegment).where(AppUsageSegment.ended_at == None)  # noqa: E711
        )
    ).scalars().all()
    usernames = dict(
        (await db.execute(select(User.id, User.username))).all()
    )
    apps = {
        app.slug: {"name": app.name, "is_workshop": bool(app.is_workshop)}
        for app in (await db.execute(select(Application))).scalars()
    }
    services = [
        {
            "name": s.name,
            "dns_name": s.dns_name,
            "target_url": s.target_url,
            "is_enabled": s.is_enabled,
        }
        for s in (await db.execute(select(RoutedService))).scalars()
    ]

    vpn_subnet = await get_vpn_subnet(db)
    # État du canal VPN (§13) dérivé d'un vrai signal — réglage vpn_enabled
    # d'abord (« disabled »), puis lisibilité du tunnel (« unavailable » si
    # wg illisible). vpn_lane_state ne lève pas : les peers restent listés
    # depuis la base, simplement non connectés si wg est illisible — le
    # canal et le classement par IP restent visibles dans tous les états.
    vpn_lane = await vpn_lane_state(db)
    peers: list[dict] = await load_vpn_peers(db)

    local_prefixes, local_network_known = await _host_prefixes()

    snapshot = build_connections_snapshot(
        sessions=sessions,
        open_segments=open_segments,
        usernames=usernames,
        apps=apps,
        services=services,
        peers=peers,
        vpn_subnet=vpn_subnet,
        local_prefixes=local_prefixes,
        local_network_known=local_network_known,
        idle_minutes=get_settings().app_idle_minutes,
        vpn_lane_state=vpn_lane,
    )
    snapshot["idle_segments_closed"] = idle_closed
    return snapshot
