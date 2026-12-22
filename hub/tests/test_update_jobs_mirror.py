# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Tests du miroir des jobs du moteur de mise à jour (app/update_jobs_mirror.py).

La source de vérité d'un job est le journal de l'hôte ; le miroir en recopie
chaque vue (GET /jobs?compact=1, démon simulé sous respx — patron
test_update_engine.py) dans la table `update_jobs`, que l'UI relit sans
jamais parler au moteur :

- upsert : première vue d'un job inconnu → ligne `origin="cli"` ; la ligne
  d'un job soumis depuis l'UI (origin="ui", tâche 7) garde son origine ;
- horodatages ISO *aware* du moteur (`datetime.now(timezone.utc)
  .isoformat()`, suffixe +00:00) → datetime naïf UTC (asyncpg refuse un
  aware sur TIMESTAMP WITHOUT TIME ZONE) ;
- started_at / finished_at ne sont pas dans la vue : déduits de updated_at
  à la première vue hors file et à celle du verdict, jamais écrasés ;
- verdict terminal → audit `update_job_finished` UNE fois par job ;
- verdict terminal OU entrée dans blocked_host_step → UNE notification aux
  admins actifs par job (drapeau `notified`) : UserMessage système persisté
  (flush AVANT la diffusion SSE, pattern github_token_monitor) ; exceptions
  attrapées — la notification ne casse jamais le miroir ;
- restore_point / rollback_tags rendus par le moteur : miroirés (le retour
  manuel, tâche 3, les lit) ;
- jobs `kind=rollback` (retour manuel, tâche 1) : miroirés COMME LES
  AUTRES — subject = le composant, plan = le manifeste du point de
  restauration stocké tel quel, origin/triggered_by jamais écrasés, request
  lu sans en asserter la forme ; un rollback n'altère jamais
  `last_deployment` (routes/apps.py filtre kind="app") ;
- moteur injoignable ou hors contrat (EngineUnreachable / EngineError) →
  état inconnu : aucune ligne modifiée, {"unreachable": True}.
"""
from datetime import datetime, timedelta, timezone

import httpx
import respx
from sqlalchemy import select

from app import database as db_module
from app import update_jobs_mirror as mirror_module
from app.models import AuditLog, UpdateJob, User, UserMessage
from app.update_engine import EngineClient
from app.update_jobs_mirror import (
    _approval_transition,
    _notifying_transition,
    job_from_view,
    poll_delay,
    sync_once,
    verdict_notification,
)

ENGINE_HOST = "http://test-engine:8778"
TOKEN = "token-secret-123"

JOB_ID = "20261209-073000-app-exemple-app-ab12"

# Un retour manuel (livraison 4, tâche 3) : le job kind="rollback" soumis
# pour le sujet, avec le job d'origine en `restore_of`.
ROLLBACK_ID = "20261209-100000-rollback-exemple-app-rb01"

# Le manifeste du point de restauration : le `plan` rendu par le moteur
# pour un retour manuel (le contenu du manifest.json du point conservé).
MANIFEST = {
    "job": JOB_ID,
    "subject": "exemple-app",
    "version": "1.1.0",
    "images": ["exemple-app:1.0.0", "exemple-app:rollback-ab12"],
}

# Horodatages : à gauche l'ISO *aware* que le moteur écrit, à droite
# l'équivalent naïf UTC attendu dans le miroir (l'horloge du Hub).
ISO_T0 = "2026-12-09T07:30:00+00:00"
ISO_T1 = "2026-12-09T07:31:00+00:00"
ISO_T2 = "2026-12-09T07:32:00+00:00"
T0 = datetime(2026, 12, 9, 7, 30, 0)
T1 = datetime(2026, 12, 9, 7, 31, 0)
T2 = datetime(2026, 12, 9, 7, 32, 0)


def _client() -> EngineClient:
    return EngineClient(ENGINE_HOST, TOKEN)


def _view(**overrides) -> dict:
    """Une vue compacte du moteur (GET /jobs?compact=1, sans log_tail ni
    started_at/finished_at : la vue n'en porte pas)."""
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
        "created_at": ISO_T0,
        "updated_at": ISO_T1,
    }
    view.update(overrides)
    return view


def _mock_jobs(mock, views: list[dict]):
    return mock.get(f"{ENGINE_HOST}/jobs").respond(200, json={"jobs": views})


def _rollback_view(**overrides) -> dict:
    """La vue compacte d'un retour manuel de « exemple-app » (tâche 1) :
    `subject` reste le composant ; la demande stockée porte EN PLUS
    l'identité de l'origine (ajoutée par le démon) — sa forme exacte n'est
    JAMAIS assumée par le miroir, ici sans `mode`."""
    view = _view(
        id=ROLLBACK_ID, kind="rollback", subject="exemple-app",
        state="running", step="rollback",
        request={"restore_of": JOB_ID,
                 "origin": {"compose_project": "exemple-app"}},
        plan=MANIFEST,
        versions={"from": "1.1.0", "to": "1.0.0"},
    )
    view.update(overrides)
    return view


async def _audits(async_session) -> list:
    result = await async_session.execute(
        select(AuditLog).where(AuditLog.action == "update_job_finished")
        .order_by(AuditLog.id))
    return list(result.scalars().all())


# ── job_from_view (pur) ─────────────────────────────────────────────────────


def test_job_from_view_converts_aware_timestamps():
    """Horodatages ISO *aware* du moteur → datetime naïf UTC : asyncpg
    refuse un aware sur une colonne TIMESTAMP (DataError). started_at et
    finished_at sont déduits de updated_at, absents de la vue."""
    row = job_from_view(_view(
        created_at="2026-12-09T09:30:00+02:00",   # décalage non UTC : 07:30 UTC
        updated_at="2026-12-09T07:31:00Z",        # suffixe Z : 07:31 UTC
        state="succeeded",
        verdict={"reason": "ok"},
    ))
    assert row["created_at"] == T0
    assert row["updated_at"] == T1
    assert row["created_at"].tzinfo is None
    assert row["updated_at"].tzinfo is None
    # Vue dans un état terminal : début et fin datés des vues correspondantes.
    assert row["started_at"] == T1
    assert row["finished_at"] == T1
    assert row["mode"] == "update"  # request.mode de la vue
    # Vue sans `request` : mode inconnu, pas d'erreur.
    bare = job_from_view({"id": JOB_ID, "kind": "hub", "subject": "hub",
                          "state": "queued"})
    assert bare["mode"] is None
    assert bare["started_at"] is None  # encore en file : pas de début
    assert bare["finished_at"] is None


def test_job_from_view_maps_restore_point_and_rollback_tags():
    """Le chemin du manifeste du point de restauration et les étiquettes de
    retour arrière rendus par le moteur sont miroirés (le retour manuel,
    tâche 3, les lit dans la ligne) ; absents de la vue (moteur antérieur à
    la livraison 4) → None, jamais d'erreur."""
    row = job_from_view(_view(
        state="succeeded", step=None, verdict={"reason": "ok"},
        restore_point="/var/lib/hubctl/restore/"
                      "20261209-073000-app-exemple-app-ab12/manifest.json",
        rollback_tags=["exemple-app:1.0.0", "exemple-app:rollback-ab12"],
    ))
    assert row["restore_point"].endswith("manifest.json")
    assert row["rollback_tags"] == ["exemple-app:1.0.0", "exemple-app:rollback-ab12"]
    bare = job_from_view(_view())
    assert bare["restore_point"] is None
    assert bare["rollback_tags"] is None


# ── verdict_notification (pur) ──────────────────────────────────────────────


class _Row:
    """Une ligne du miroir minimale pour la fonction pure (aucune base)."""

    def __init__(self, **overrides):
        self.id = JOB_ID
        self.kind = "app"
        self.subject = "exemple-app"
        self.state = "succeeded"
        self.mode = "update"
        self.verdict = {"reason": "ok"}
        self.versions = {"from": "1.0.0", "to": "1.1.0"}
        self.__dict__.update(overrides)


def test_verdict_notification_wording_per_verdict():
    """Rédactions sobres par verdict (livraison 4 — présentées en revue) :
    réussite → info (le vocabulaire des messages n'a pas de « success » :
    VALID_PRIORITIES = info|warning|urgent, routes/messages.py) ; échec et
    retour arrière raté → urgent avec le remède rendu par la vue ; retour
    arrière et étape hôte → warning ; annulation → info. À défaut de remède
    dans la vue, le même secours que la vue atelier (« sudo ./install.sh »).
    Un état hors vocabulaire reste muet (None)."""
    ok = verdict_notification(_Row(), {})
    assert ok["priority"] == "info"
    assert ok["title"] == "Mise à jour de « exemple-app » réussie"
    assert "1.1.0" in ok["body"]

    installed = verdict_notification(_Row(mode="install"), {})
    assert installed["priority"] == "info"
    assert installed["title"] == "Installation de « exemple-app » réussie"

    failed = verdict_notification(
        _Row(state="failed", verdict={"reason": "échec du build"}),
        {"remedy": "relancez le job après correction"})
    assert failed["priority"] == "urgent"
    assert "échec du build" in failed["body"]
    assert "relancez le job après correction" in failed["body"]

    rollback_failed = verdict_notification(
        _Row(state="rollback_failed", verdict={"reason": "volume manquant"}),
        {"remedy": "restaurez le point manuellement"})
    assert rollback_failed["priority"] == "urgent"
    assert "volume manquant" in rollback_failed["body"]
    assert "restaurez le point manuellement" in rollback_failed["body"]

    rolled_back = verdict_notification(
        _Row(state="rolled_back", verdict={"reason": "santé ko"}), {})
    assert rolled_back["priority"] == "warning"

    # Un retour MANUEL du Hub (kind="rollback", subject="hub") se nomme
    # « du Hub » comme un job kind=hub — le libellé suit le SUJET, jamais
    # le kind (livraison 5) : le titre disait « pour « hub » » avec le
    # sujet brut, le body parlait de « l'application ».
    hub_rolled_back = verdict_notification(
        _Row(kind="rollback", subject="hub", state="rolled_back"), {})
    assert hub_rolled_back["priority"] == "warning"
    assert hub_rolled_back["title"] == "Retour arrière du Hub effectué"
    assert ("le Hub a été restauré dans son état précédent"
            in hub_rolled_back["body"])

    hub_rollback_failed = verdict_notification(
        _Row(kind="rollback", subject="hub", state="rollback_failed"), {})
    assert hub_rollback_failed["priority"] == "urgent"
    assert hub_rollback_failed["title"] == "Retour arrière du Hub en échec"

    cancelled = verdict_notification(_Row(state="cancelled", verdict={}), {})
    assert cancelled["priority"] == "info"

    blocked = verdict_notification(
        _Row(state="blocked_host_step", verdict=None),
        {"remedy": "sudo ./install.sh --unit exemple.service"})
    assert blocked["priority"] == "warning"
    assert "sudo ./install.sh --unit exemple.service" in blocked["body"]

    fallback = verdict_notification(
        _Row(state="blocked_host_step", verdict=None), {})
    assert fallback["priority"] == "warning"
    assert "sudo ./install.sh" in fallback["body"]

    assert verdict_notification(_Row(state="running", verdict=None), {}) is None


def test_verdict_notification_titles_truncated_and_hub_named():
    """Titre tronqué à 200 (pattern alert_checker) ; un job du Hub se nomme
    « Hub » et pointe la vue Hub, une app la vue des applications."""
    assert len(verdict_notification(_Row(subject="x" * 300), {})["title"]) == 200

    hub = verdict_notification(_Row(kind="hub", subject="hub"), {})
    assert "Hub" in hub["title"]
    assert hub["action_url"] == "/admin-hub"
    app_notification = verdict_notification(_Row(), {})
    assert app_notification["action_url"] == "/admin-apps"
    # Un retour manuel de sujet hub (kind=rollback) pointe la vue Hub —
    # le lien suit le sujet, jamais le kind (revue finale) : le fixer sur
    # /admin-apps (« Voir l'application ») pour un sujet sans fiche était
    # un cul-de-sac de plus du retour hub.
    hub_rollback = verdict_notification(_Row(kind="rollback", subject="hub",
                                             verdict={"reason": "ok"}), {})
    assert hub_rollback["action_url"] == "/admin-hub"
    assert hub_rollback["action_label"] == "Voir le Hub"
    # Un retour manuel d'app reste sur la vue des applications.
    app_rollback = verdict_notification(_Row(kind="rollback", verdict=None),
                                        {})
    assert app_rollback["action_url"] == "/admin-apps"


def test_notifying_transitions():
    """Les transitions qui qualifient une notification : tout verdict
    terminal depuis un état non terminal, et l'entrée dans
    blocked_host_step (état ACTIF, détectée contre l'état en base — même
    mécanique que l'audit). Le séjour dans blocked_host_step, sa sortie et
    les transitions entre états actifs ne notifient pas ; une ligne déjà
    terminale (relue au poll suivant) non plus."""
    assert _notifying_transition("running", "succeeded")
    assert _notifying_transition("queued", "failed")
    assert _notifying_transition(None, "succeeded")   # job découvert déjà verdicté
    assert _notifying_transition("running", "blocked_host_step")
    assert _notifying_transition("awaiting_approval", "blocked_host_step")
    assert not _notifying_transition("blocked_host_step", "blocked_host_step")  # séjour
    assert not _notifying_transition("blocked_host_step", "running")  # sortie
    assert not _notifying_transition("running", "rolling_back")
    assert not _notifying_transition("succeeded", "failed")  # déjà terminal


# ── sync_once ───────────────────────────────────────────────────────────────


async def test_mirror_skips_a_stateless_view_without_losing_the_pass(
        async_session, caplog):
    """Vue moteur sans `state` (hors contrat — le moteur n'écrit jamais ça) :
    IGNORÉE explicitement (warning, aucune ligne à état vide — la colonne est
    NOT NULL et un état vide ne serait ni actif ni terminal), le tour reste
    intact : pas d'exception, les vues saines du même passage sont miroirées,
    le commit a lieu. (Fix mineurs 09/12 : l'INSERT échouait et perdait le
    tour.)"""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [{"id": "20261209-090000-app-sansetat-e01c"},   # sans state ni kind
                          _view()])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": []}, "seule la vue saine compte"
    assert await async_session.get(
        UpdateJob, "20261209-090000-app-sansetat-e01c") is None, \
        "aucune ligne à état vide dans le miroir"
    assert await async_session.get(UpdateJob, JOB_ID) is not None
    assert any("hors contrat" in record.getMessage()
               for record in caplog.records), "l'écart est journalisé"


async def test_mirror_upserts_views(async_session):
    """Création puis mise à jour d'état : la vue est recopiée colonne par
    colonne, horodatages convertis, started_at posé à la première vue hors
    file, finished_at à celle du verdict."""
    with respx.mock(assert_all_called=False) as mock:
        route = _mock_jobs(mock, [_view()])
        result = await sync_once(_client(), async_session)
    assert route.calls.last.request.url.params["compact"] == "1"
    assert result == {"upserted": 1, "finished": []}

    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.kind == "app"
    assert row.subject == "exemple-app"
    assert row.state == "running"
    assert row.step == "switch"
    assert row.mode == "update"
    assert row.switch_started is True
    assert row.versions == {"from": "1.0.0", "to": "1.1.0"}
    assert row.created_at == T0
    assert row.updated_at == T1
    assert row.started_at == T1   # première vue dans un état ≠ queued
    assert row.finished_at is None

    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="failed", verdict={"reason": "échec du step switch"},
                                updated_at=ISO_T2)])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": [JOB_ID]}
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "failed"
    assert row.verdict == {"reason": "échec du step switch"}
    assert row.started_at == T1   # ne bouge jamais une fois posé
    assert row.finished_at == T2


async def test_mirror_discovers_cli_job(async_session):
    """Première vue d'un job inconnu du miroir : ligne créée, origin="cli"
    (soumis hors UI — hubctl direct sur l'hôte)."""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="queued", step=None, switch_started=False)])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": []}
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.origin == "cli"
    assert row.state == "queued"
    assert row.started_at is None


async def test_mirror_keeps_ui_origin_for_submitted_job(async_session):
    """Job soumis depuis l'UI (proxy, tâche 7) : la ligne origin="ui" existe
    déjà, le miroir ne l'écrase pas — ni son triggered_by."""
    async_session.add(UpdateJob(
        id=JOB_ID, kind="app", subject="exemple-app", state="queued",
        origin="ui", triggered_by="admin"))
    await async_session.commit()

    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view()])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": []}
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.origin == "ui"
    assert row.triggered_by == "admin"
    # Le reste de la vue est bien appliqué.
    assert row.state == "running"


async def test_mirror_audits_verdict_once(async_session):
    """Une seule ligne d'audit `update_job_finished` par job : émise à la
    transition vers l'état terminal, jamais re-émise au poll suivant."""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view()])
        await sync_once(_client(), async_session)
    assert await _audits(async_session) == []

    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="failed", verdict={"reason": "échec du step switch"},
                                updated_at=ISO_T2)])
        result = await sync_once(_client(), async_session)
    assert result["finished"] == [JOB_ID]
    audits = await _audits(async_session)
    assert len(audits) == 1
    assert audits[0].target == "exemple-app"
    assert audits[0].details == "app failed échec du step switch"
    assert audits[0].user_id is None  # action système, pas un admin

    # Poll suivant, même vue terminale : verdict déjà reflété, pas de
    # seconde ligne.
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="failed", verdict={"reason": "échec du step switch"},
                                updated_at=ISO_T2)])
        result = await sync_once(_client(), async_session)
    assert result["finished"] == []
    assert len(await _audits(async_session)) == 1


async def test_mirror_keeps_rows_when_engine_unreachable(async_session):
    """Moteur injoignable (ou réponse hors contrat) : l'état du moteur est
    inconnu — aucune ligne modifiée, aucun audit, {"unreachable": True}."""
    async_session.add(UpdateJob(
        id=JOB_ID, kind="app", subject="exemple-app", state="running",
        origin="ui", triggered_by="admin"))
    await async_session.commit()

    with respx.mock(assert_all_called=False) as mock:
        mock.route(host="test-engine").mock(
            side_effect=httpx.ConnectError("Connection refused"))
        result = await sync_once(_client(), async_session)
    assert result == {"unreachable": True}
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "running"   # inchangée
    assert await _audits(async_session) == []

    # Réponse hors contrat (502) : EngineError — même renonciation.
    with respx.mock(assert_all_called=False) as mock:
        mock.get(f"{ENGINE_HOST}/jobs").respond(502, json={"detail": "boom"})
        result = await sync_once(_client(), async_session)
    assert result == {"unreachable": True}
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "running"
    assert await _audits(async_session) == []


async def test_mirror_resumes_after_restart_and_audits_verdict(async_session):
    """Reprise après redémarrage : des lignes actives en base (le Hub était
    arrêté pendant la bascule), un nouveau processus relance le miroir, le
    moteur rend le verdict — la transition est détectée et auditée une fois."""
    # Avant l'arrêt : le miroir connaissait la bascule en cours.
    async_session.add(UpdateJob(
        id=JOB_ID, kind="app", subject="exemple-app", state="running",
        step="switch", origin="cli", started_at=T1))
    await async_session.commit()

    # Nouveau processus : sessions neuves, le moteur a rendu le verdict
    # pendant l'indisponibilité du Hub.
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="succeeded", verdict={"reason": "bascule réussie"},
                                step=None, updated_at=ISO_T2)])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": [JOB_ID]}
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "succeeded"
    assert row.started_at == T1   # conservé : posé avant le redémarrage
    assert row.finished_at == T2
    audits = await _audits(async_session)
    assert len(audits) == 1
    assert audits[0].details == "app succeeded bascule réussie"


async def test_rollback_job_mirrored(async_session):
    """Un job kind="rollback" (retour manuel, tâche 1) est miroiré COMME
    LES AUTRES — aucune distinction : `subject` reste le composant, le
    `plan` (le manifeste du point de restauration rendu par le moteur) est
    stocké tel quel, `origin`/`triggered_by` posés à la soumission (202 du
    proxy, tâche 3) ne sont jamais écrasés, et l'audit et la notification
    de verdict suivent le chemin commun. La demande d'un rollback d'app
    porte en plus l'identité de l'origine (ajoutée par le démon) : la vue
    est lue sans JAMAIS asserter la forme de `request` — `mode` absent →
    colonne vide, rien n'est inventé."""
    await _admin(async_session, "admin")
    # Le 202 de POST /apps/{slug}/rollback a déjà posé la ligne miroir.
    async_session.add(UpdateJob(
        id=ROLLBACK_ID, kind="rollback", subject="exemple-app",
        state="queued", origin="ui", triggered_by="admin"))
    await async_session.commit()

    with respx.mock(assert_all_called=False) as mock:
        route = _mock_jobs(mock, [_rollback_view()])
        result = await sync_once(_client(), async_session)
    assert route.calls.last.request.url.params["compact"] == "1"
    assert result == {"upserted": 1, "finished": []}
    row = await async_session.get(UpdateJob, ROLLBACK_ID)
    assert row.kind == "rollback"
    assert row.subject == "exemple-app"  # le composant, conservé tel quel
    assert row.plan == MANIFEST          # le manifeste, stocké tel quel
    assert row.origin == "ui"            # jamais écrasé par le miroir
    assert row.triggered_by == "admin"
    assert row.mode is None              # request lu sans en asserter la forme
    assert row.versions == {"from": "1.1.0", "to": "1.0.0"}
    assert row.started_at == T1          # déductions communes (vue ≠ queued)

    # Verdict du chemin manuel (tâche 1) : les états terminaux existants.
    final = _rollback_view(
        state="rolled_back", step=None,
        verdict={"reason": "rolled_back",
                 "detail": "retour manuel depuis la mise à jour " + JOB_ID,
                 "from_version": "1.1.0", "to_version": "1.0.0"},
        restore_point=f"/var/lib/hubctl/restore/{JOB_ID}/manifest.json",
        rollback_tags=["exemple-app:1.0.0", "exemple-app:rollback-ab12"],
        updated_at=ISO_T2,
    )
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [final])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": [ROLLBACK_ID]}
    row = await async_session.get(UpdateJob, ROLLBACK_ID)
    assert row.state == "rolled_back"
    assert row.restore_point.endswith("manifest.json")
    assert row.rollback_tags == ["exemple-app:1.0.0", "exemple-app:rollback-ab12"]
    assert row.finished_at == T2

    # Le chemin commun : l'audit une fois, la notification « comme les
    # autres » (rolled_back → warning, la vue des applications en lien).
    audits = await _audits(async_session)
    assert len(audits) == 1
    assert audits[0].target == "exemple-app"
    # Format commun <kind> <state> <reason> : kind="rollback" et
    # state=reason="rolled_back" — redondant à lire, jamais spécialisé.
    assert audits[0].details == "rollback rolled_back rolled_back"
    msgs = await _messages(async_session)
    assert len(msgs) == 1
    assert msgs[0].priority == "warning"
    assert "Retour arrière" in msgs[0].title
    assert msgs[0].action_url == "/admin-apps"


async def test_rollback_does_not_alter_last_deployment(async_session):
    """Un retour manuel (kind="rollback") est HORS `last_deployment` :
    `_load_last_deployments` (routes/apps.py) ne retient que le dernier job
    kind="app" TERMINAL du sujet — le champ reflète la dernière MISE À
    JOUR, jamais un rollback (contrat front inchangé). Le filtre `kind`
    est le garant : les mêmes lignes soumises kind="app" DEVIENDRAIENT le
    dernier déploiement affiché « failed » — le test épingle le filtre
    lui-même."""
    from app.routes.apps import _load_last_deployments

    base = datetime(2026, 12, 9, 8, 0, 0)

    async def _job(subject, kind, state, offset, jid):
        async_session.add(UpdateJob(
            id=jid, kind=kind, subject=subject, state=state,
            created_at=base + offset, updated_at=base + offset,
            finished_at=base + offset))

    # appf : mise à jour réussie (08h) puis retour manuel réussi (09h,
    # PLUS RÉCENT — état rolled_back du chemin manuel, tâche 1) : le
    # dernier déploiement reste la mise à jour réussie.
    await _job("appf", "app", "succeeded", timedelta(0),
               "20261209-080000-app-appf-af01")
    await _job("appf", "rollback", "rolled_back", timedelta(hours=1),
               "20261209-090000-rollback-appf-af02")
    # apph : retour manuel EN ÉCHEC (rollback_failed) — hors filtre aussi.
    await _job("apph", "app", "succeeded", timedelta(0),
               "20261209-080000-app-apph-ah01")
    await _job("apph", "rollback", "rollback_failed", timedelta(hours=1),
               "20261209-090000-rollback-apph-ah02")
    # appg : les MÊMES lignes qu'appf, le retour soumis kind="app" — il
    # DEVIENDRAIT le dernier déploiement affiché « failed » : seul le
    # filtre `kind` tient le rollback hors du champ.
    await _job("appg", "app", "succeeded", timedelta(0),
               "20261209-080000-app-appg-ag01")
    await _job("appg", "app", "rolled_back", timedelta(hours=1),
               "20261209-090000-app-appg-ag02")
    await async_session.commit()

    last = await _load_last_deployments(async_session)
    assert last["appf"] == {"status": "success", "finished_at": base,
                            "job_id": "20261209-080000-app-appf-af01"}
    assert last["apph"] == {"status": "success", "finished_at": base,
                            "job_id": "20261209-080000-app-apph-ah01"}
    assert last["appg"] == {"status": "failed",
                            "finished_at": base + timedelta(hours=1),
                            "job_id": "20261209-090000-app-appg-ag02"}


# ── Notifications de verdict (livraison 4, tâche 2) ─────────────────────────


async def _admin(async_session, username, *, is_admin=True, is_active=True) -> User:
    """Un utilisateur de test (même forme que la fixture admin_user)."""
    user = User(username=username, email=f"{username}@hub.test",
                hashed_password="test", is_active=is_active, is_admin=is_admin)
    async_session.add(user)
    await async_session.commit()
    await async_session.refresh(user)
    return user


async def _messages(async_session) -> list[UserMessage]:
    result = await async_session.execute(select(UserMessage).order_by(UserMessage.id))
    return list(result.scalars().all())


async def test_verdict_notification_emitted_once(async_session):
    """Verdict terminal : UNE notification par admin actif — jamais re-émise
    au poll suivant (drapeau `notified` posé à la transition, comme l'audit)."""
    admin = await _admin(async_session, "admin")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view()])
        await sync_once(_client(), async_session)
    assert await _messages(async_session) == []

    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="failed", verdict={"reason": "échec du step switch"},
                                updated_at=ISO_T2)])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": [JOB_ID]}
    msgs = await _messages(async_session)
    assert len(msgs) == 1
    assert msgs[0].target_user_id == admin.id
    assert msgs[0].priority == "urgent"
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.notified is True

    # Poll suivant, même vue terminale : aucune notification de plus.
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="failed", verdict={"reason": "échec du step switch"},
                                updated_at=ISO_T2)])
        await sync_once(_client(), async_session)
    assert len(await _messages(async_session)) == 1


async def test_notification_payload_and_admins(async_session, monkeypatch):
    """Un UserMessage système par admin ACTIF uniquement (ni les simples
    utilisateurs, ni les admins désactivés), aux champs conformes au payload
    pur de `verdict_notification` — et l'id PERSISTÉ qui part dans le SSE
    (pattern github_token_monitor : db.add + flush AVANT la diffusion,
    incident 09/11/2026 : sans id persisté le front retombe sur un id
    inventé et rappelle /read avec)."""
    admin = await _admin(async_session, "admin")
    await _admin(async_session, "lecteur", is_admin=False)
    await _admin(async_session, "fantome", is_active=False)

    sse: list[tuple[int, dict]] = []

    async def _capture(user_id, message_data):
        sse.append((user_id, message_data))

    monkeypatch.setattr("app.routes.messages._send_user_message_sse", _capture)

    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view()])
        await sync_once(_client(), async_session)

    final_view = _view(state="succeeded", step=None,
                       verdict={"reason": "bascule réussie"}, updated_at=ISO_T2)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [final_view])
        await sync_once(_client(), async_session)

    msgs = await _messages(async_session)
    assert [m.target_user_id for m in msgs] == [admin.id]
    msg = msgs[0]
    row = await async_session.get(UpdateJob, JOB_ID)
    payload = verdict_notification(row, final_view)
    assert msg.sender_type == "system"
    assert (msg.priority, msg.title, msg.body) == \
        (payload["priority"], payload["title"], payload["body"])
    assert (msg.action_url, msg.action_label) == \
        (payload["action_url"], payload["action_label"])
    # SSE : une seule diffusion, à l'admin, avec l'id du message persisté.
    assert len(sse) == 1
    assert sse[0][0] == admin.id
    assert sse[0][1]["id"] == msg.id


async def test_blocked_host_step_notifies_with_remedy(async_session):
    """Entrée dans blocked_host_step (état ACTIF — détection contre l'état
    en base, même mécanique que l'audit) : les admins sont alertés avec le
    remède rendu par la vue. Le séjour dans l'état et le verdict ultérieur
    ne notifient pas une seconde fois : une seule notification par job
    (drapeau `notified`, cf. plan)."""
    await _admin(async_session, "admin")
    blocked = _view(state="blocked_host_step", step="host_steps",
                    switch_started=False, verdict=None,
                    remedy="sudo ./install.sh --unit exemple.service")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [blocked])
        await sync_once(_client(), async_session)

    msgs = await _messages(async_session)
    assert len(msgs) == 1
    assert msgs[0].priority == "warning"
    assert "sudo ./install.sh --unit exemple.service" in msgs[0].body
    assert "Recontrôler" in msgs[0].body
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "blocked_host_step"
    assert row.notified is True

    # Séjour dans l'état : aucun doublon au poll suivant.
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [blocked])
        await sync_once(_client(), async_session)
    assert len(await _messages(async_session)) == 1

    # Verdict ensuite : le drapeau est déjà posé — une seule notification
    # par job (conséquence du plan, présentée en revue).
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="succeeded", step=None, verdict=None,
                                updated_at=ISO_T2)])
        await sync_once(_client(), async_session)
    assert len(await _messages(async_session)) == 1


async def test_notification_failure_does_not_break_mirror(async_session, monkeypatch):
    """La notification ne casse JAMAIS le miroir : une erreur au cœur de la
    notification (SSE, base — ici le helper lui-même explose) laisse
    sync_once se terminer, la ligne à jour et le commit entier."""
    await _admin(async_session, "admin")

    async def boom(db, notification):
        raise RuntimeError("diffusion impossible")

    monkeypatch.setattr("app.update_jobs_mirror._notify_update_job_status", boom)

    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view()])
        await sync_once(_client(), async_session)

    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="failed", verdict={"reason": "échec du step switch"},
                                updated_at=ISO_T2)])
        result = await sync_once(_client(), async_session)  # ne lève PAS

    assert result == {"upserted": 1, "finished": [JOB_ID]}
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "failed"
    assert row.notified is True  # marquée tentée : jamais de double envoi
    assert await _messages(async_session) == []
    # Le commit est passé : la ligne est relue par une session neuve.
    async with db_module.async_session_maker() as reader:
        reread = await reader.get(UpdateJob, JOB_ID)
        assert reread.state == "failed"
        assert reread.notified is True


async def test_sse_failure_keeps_messages_persisted(async_session, monkeypatch):
    """Une diffusion SSE perdue n'entame ni les messages déjà persistés ni
    le miroir (exceptions SSE avalées dans le helper, comme chez le
    moniteur du token GitHub)."""
    await _admin(async_session, "admin")

    async def boom(user_id, message_data):
        raise RuntimeError("SSE down")

    monkeypatch.setattr("app.routes.messages._send_user_message_sse", boom)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="failed", verdict={"reason": "échec"},
                                updated_at=ISO_T2)])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": [JOB_ID]}
    assert len(await _messages(async_session)) == 1


# ── Notifications d'attente d'approbation (plans d'approbation) ─────────────


def test_approval_transitions():
    """Entrée en attente notifiable : depuis tout état ≠ awaiting_approval
    (y compris job inconnu du miroir, prev=None) ; rester en attente ou la
    quitter vers un verdict ne l'est pas."""
    # Ruling du contrôleur (18/12/2026, Task 2) : le plan source portait
    # « running → awaiting_approval is False », contredit par cette docstring
    # et par l'implémentation prescrite (2 artefacts sur 3). La ligne suit la
    # docstring : un job OBSERVÉ en attente depuis `running` est notifié
    # (robustesse face aux vues moteur incohérentes — sinon jamais notifié),
    # l'unicité restant garantie par le drapeau `approval_notified`.
    assert _approval_transition("queued", "awaiting_approval") is True
    assert _approval_transition(None, "awaiting_approval") is True
    assert _approval_transition("awaiting_approval", "awaiting_approval") is False
    assert _approval_transition("running", "awaiting_approval") is True
    assert _approval_transition("awaiting_approval", "cancelled") is False


async def test_approval_notification_emitted_once(async_session):
    """queued → awaiting_approval : UNE notification par admin actif —
    drapeau dédié `approval_notified`, jamais de doublon au poll suivant ;
    le drapeau `notified` du verdict reste libre (même mécanique que le
    verdict, pattern test_verdict_notification_emitted_once)."""
    admin = await _admin(async_session, "admin")
    waiting = _view(state="awaiting_approval", step=None,
                    switch_started=False, verdict=None)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [waiting])
        await sync_once(_client(), async_session)
    msgs = await _messages(async_session)
    assert len(msgs) == 1
    assert msgs[0].target_user_id == admin.id
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.approval_notified is True
    assert row.notified is False

    # Poll suivant, même vue : aucune notification de plus.
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [waiting])
        await sync_once(_client(), async_session)
    assert len(await _messages(async_session)) == 1


async def test_verdict_notified_after_approval_notified(async_session):
    """queued → awaiting_approval → succeeded : DEUX UserMessage (l'attente
    puis le verdict) — les drapeaux sont indépendants (Review Focus 2)."""
    await _admin(async_session, "admin")
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="awaiting_approval", step=None,
                                switch_started=False, verdict=None)])
        await sync_once(_client(), async_session)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="succeeded", step=None,
                                verdict={"reason": "bascule réussie"},
                                updated_at=ISO_T2)])
        result = await sync_once(_client(), async_session)
    assert result == {"upserted": 1, "finished": [JOB_ID]}
    msgs = await _messages(async_session)
    assert [m.priority for m in msgs] == ["warning", "info"]
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.notified is True
    assert row.approval_notified is True


async def test_approval_notification_payload(async_session):
    """Vue job hub awaiting_approval (versions {"from": "0.50.7",
    "to": "0.50.8"}) → titre « Plan de mise à jour du Hub en attente
    d'approbation », body avec les deux versions, le soumetteur connu
    (« Soumis par admin. » — job soumis depuis l'UI, triggered_by seedé
    comme les tests voisins) et la consigne, dans CET ORDRE, priorité
    warning, lien fixe vers le centre de mises à jour (rédactions
    VERBATIM — épinglées par ce test)."""
    await _admin(async_session, "admin")
    # Job soumis depuis l'UI : la ligne existe déjà avec son triggered_by
    # (le miroir ne l'écrase jamais — pattern
    # test_mirror_keeps_ui_origin_for_submitted_job).
    async_session.add(UpdateJob(
        id=JOB_ID, kind="hub", subject="hub", state="queued",
        origin="ui", triggered_by="admin"))
    await async_session.commit()
    hub_waiting = _view(kind="hub", subject="hub", state="awaiting_approval",
                        step=None, switch_started=False, verdict=None,
                        versions={"from": "0.50.7", "to": "0.50.8"})
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [hub_waiting])
        await sync_once(_client(), async_session)
    msgs = await _messages(async_session)
    assert len(msgs) == 1
    msg = msgs[0]
    assert msg.sender_type == "system"
    assert msg.priority == "warning"
    assert msg.title == "Plan de mise à jour du Hub en attente d'approbation"
    assert "0.50.7" in msg.body
    assert "0.50.8" in msg.body
    assert "Soumis par admin" in msg.body
    # Ordre de rédaction : versions, puis soumetteur, puis l'invitation.
    assert msg.body.index("0.50.8") < msg.body.index("Soumis par admin") \
        < msg.body.index("Ouvrez Mises à jour")
    assert "approuvez ou refusez" in msg.body
    assert msg.action_url == "/admin-hub#admin/updates"
    assert msg.action_label == "Voir les mises à jour"


async def test_cli_job_discovered_awaiting_notifies(async_session):
    """Première vue du miroir = awaiting_approval (job soumis hors UI :
    hubctl direct) : notifiée dès la découverte (prev=None) ; `triggered_by`
    absent d'une ligne CLI — le body ne dit jamais « soumis par »."""
    await _admin(async_session, "admin")
    cli_view = _view(id="20261218-090000-app-cli-job-c001",
                     state="awaiting_approval", step=None,
                     switch_started=False, verdict=None)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [cli_view])
        await sync_once(_client(), async_session)
    msgs = await _messages(async_session)
    assert len(msgs) == 1
    row = await async_session.get(UpdateJob, "20261218-090000-app-cli-job-c001")
    assert row.origin == "cli"
    assert row.triggered_by is None
    assert row.approval_notified is True
    assert "soumis par" not in msgs[0].body
    assert msgs[0].title == "Plan de mise à jour de « exemple-app » en attente d'approbation"


# ── Refus dérivé + horodatage d'attente (plans d'approbation) ───────────────


async def test_refused_marked_on_manual_cancel(async_session):
    """queued → awaiting_approval → cancelled (vue error="annulé") :
    `refused` True — un cancel humain pendant l'attente est un refus."""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="queued", step=None,
                                switch_started=False)])
        await sync_once(_client(), async_session)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="awaiting_approval", step=None,
                                switch_started=False, verdict=None)])
        await sync_once(_client(), async_session)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="cancelled", step=None, verdict=None,
                                error="annulé", updated_at=ISO_T2)])
        await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.refused is True


async def test_expired_not_refused(async_session):
    """awaiting_approval → cancelled avec error="expiré après 24 h
    d'attente" : `refused` False (Review Focus 3) — l'expiration du délai
    d'attente n'est pas un refus, seul le cancel humain l'est."""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="awaiting_approval", step=None,
                                switch_started=False, verdict=None)])
        await sync_once(_client(), async_session)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="cancelled", step=None, verdict=None,
                                error="expiré après 24 h d'attente",
                                updated_at=ISO_T2)])
        await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.refused is False


async def test_refused_without_error_field(async_session):
    """awaiting_approval → cancelled SANS champ error (moteur ancien) :
    `refused` True — sans marque lisible dans le journal, le cancel est
    tenu pour humain."""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="awaiting_approval", step=None,
                                switch_started=False, verdict=None)])
        await sync_once(_client(), async_session)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="cancelled", step=None, verdict=None,
                                updated_at=ISO_T2)])
        await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.refused is True


async def test_cancel_before_plan_not_refused(async_session):
    """queued → cancelled (error="annulé") : `refused` False — le refus ne
    se dérive que d'un cancel PENDANT l'attente d'approbation, jamais d'une
    annulation encore en file."""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="queued", step=None,
                                switch_started=False)])
        await sync_once(_client(), async_session)
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="cancelled", step=None, verdict=None,
                                error="annulé", updated_at=ISO_T2)])
        await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.refused is False


async def test_awaiting_since_captured_from_engine_view(async_session):
    """Vue awaiting_approval portant updated_at=T1 : `awaiting_since` == T1
    — l'updated_at de la vue qui bascule (le gel du journal pendant
    l'attente en fait la date d'entrée). Une vue suivante (running, T2) ne
    l'écrase pas : posé UNE fois, à l'entrée."""
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="awaiting_approval", step=None,
                                switch_started=False, verdict=None,
                                updated_at=ISO_T1)])
        await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.awaiting_since == T1
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(updated_at=ISO_T2)])
        await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.awaiting_since == T1


# ── Cadence ─────────────────────────────────────────────────────────────────


def test_poll_delay_active_and_idle(settings):
    """Cadence : rapprochée tant qu'un job miroiré est non terminal
    (suivi d'une bascule en cours), distendue sinon (découverte d'un job
    soumis au CLI)."""
    assert poll_delay(True, settings) == settings.update_engine_poll_active_s
    assert poll_delay(False, settings) == settings.update_engine_poll_idle_s


# ── Schéma du miroir (migration 080) ────────────────────────────────────────


def test_update_job_approval_columns_at_table_end():
    """Migration 080 : les colonnes d'approbation naissent en BOUT de table
    (ALTER SQLite) — l'ordre create_all doit égaler l'ordre des ALTER."""
    names = list(UpdateJob.__table__.columns.keys())
    assert names[-3:] == ["approval_notified", "refused", "awaiting_since"]


# ── Réconciliation des morts-vivants (jobs disparus du moteur) ──────────────
#
# Le moteur expire lui-même les attentes de plus de 24 h (`_JOB_EXPIRE_AFTER`,
# update_serve._expire_waited_jobs) : le job passe `cancelled` puis son
# journal peut disparaître du disque (sujet supprimé, purge manuelle…). Une
# fois le job absent du listing, `sync_once` ne le voit JAMAIS plus : la
# ligne du miroir restait `awaiting_approval` pour toujours — invidable
# (l'approbation renvoie 404 « job inconnu »). La réconciliation conclut ces
# lignes avec la sémantique exacte d'une expiration observée : `cancelled`,
# `refused=False` (une expiration n'est pas un refus humain), verdict
# `expired`, audit + notification UNE fois — et n'y touche JAMAIS tant que
# le job est récent (marge de 2 h sur l'expiration moteur : le moteur peut
# encore conclure lui-même) ou actif (`running` etc. : le moteur les
# rattrape par `recover_jobs`, conclure ici serait inventer un verdict).


def _stale_awaiting_row(now: datetime, **overrides) -> UpdateJob:
    """Une ligne du miroir en attente d'approbation, plus vieille que le
    seuil de réconciliation (le moteur expire au bout de 24 h)."""
    old = now - timedelta(seconds=mirror_module.RECONCILE_AFTER_SECONDS
                          + timedelta(hours=4).total_seconds())
    fields = dict(
        id=JOB_ID, kind="app", subject="exemple-app",
        state="awaiting_approval", origin="ui", triggered_by="admin",
        created_at=old, updated_at=old,
        plan={"versions": {"from": "1.0.0", "to": "1.1.0"}},
        awaiting_since=old,
    )
    fields.update(overrides)
    return UpdateJob(**fields)


async def test_mirror_reconciles_stale_awaiting_job_missing_from_engine(
        async_session):
    """Job d'attente stale absent du listing moteur → conclu `cancelled`
    avec la sémantique d'expiration : `refused=False`, verdict `expired`,
    `finished_at` daté, audit `update_job_finished` et notification UNE
    fois, compté dans `finished` du passage."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    async_session.add(_stale_awaiting_row(now))
    await async_session.commit()
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [])   # le moteur ne connaît plus ce job
        result = await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "cancelled", "la ligne est conclu comme expirée"
    assert row.refused is False, "une expiration n'est pas un refus humain"
    assert row.finished_at is not None
    assert row.verdict is not None and row.verdict.get("reason") == "expired"
    assert result["finished"] == [JOB_ID]
    audits = await _audits(async_session)
    assert len(audits) == 1, "audit update_job_finished UNE fois"
    assert row.notified is True, "le verdict est notifié comme une expiration"


async def test_mirror_keeps_recent_awaiting_job_missing_from_engine(
        async_session):
    """Job d'attente RÉCENT absent du listing : JAMAIS réconcilié — le
    moteur peut encore le conclure lui-même (l'expiration ne frappe qu'à
    24 h) et un listing tronqué peut le cacher ; conclure ici tuerait un
    job vivant."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    recent = now - timedelta(hours=1)
    async_session.add(UpdateJob(
        id=JOB_ID, kind="app", subject="exemple-app",
        state="awaiting_approval", origin="ui", triggered_by="admin",
        created_at=recent, updated_at=recent,
        plan={"versions": {"from": "1.0.0", "to": "1.1.0"}},
        awaiting_since=recent))
    await async_session.commit()
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [])
        result = await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "awaiting_approval", "un job récent n'est pas touché"
    assert result["finished"] == []


async def test_mirror_never_reconciles_active_running_job_missing_from_engine(
        async_session):
    """Un état ACTIF (`running`) absent du listing n'est jamais conclu ici :
    le moteur le rattrape par `recover_jobs` (reprise après coupure) — la
    réconciliation ne vise que les états d'attente que le moteur expire."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    async_session.add(_stale_awaiting_row(now, state="running", step="switch",
                                          plan=None, awaiting_since=None))
    await async_session.commit()
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [])
        result = await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "running", "un job actif n'est jamais réconcilié"
    assert result["finished"] == []


async def test_mirror_reconciles_only_jobs_absent_from_listing(async_session):
    """Un job stale MAIS listé par le moteur reste la propriété du moteur :
    la réconciliation ne conclut que ce que le moteur ne liste plus."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    async_session.add(_stale_awaiting_row(now))
    await async_session.commit()
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [_view(state="awaiting_approval", step=None,
                                verdict=None)])
        result = await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "awaiting_approval", "un job listé n'est pas touché"
    assert result["finished"] == []


async def test_mirror_reconciles_stale_interrupted_job_missing_from_engine(
        async_session):
    """Tous les états d'attente que le moteur expire sont réconciliables :
    `interrupted` (reprise après coupure jamais demandée) suivi."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    async_session.add(_stale_awaiting_row(now, state="interrupted",
                                          awaiting_since=None))
    await async_session.commit()
    with respx.mock(assert_all_called=False) as mock:
        _mock_jobs(mock, [])
        result = await sync_once(_client(), async_session)
    row = await async_session.get(UpdateJob, JOB_ID)
    assert row.state == "cancelled"
    assert row.refused is False
    assert result["finished"] == [JOB_ID]
